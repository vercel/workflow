// Design notes for `resumeHook()`: `./durable-hook-resume.md` (the current
// design) and `./resilient-hook-resume.md` (the earlier one it superseded).
import type { Span } from '@opentelemetry/api';
import {
  EntityConflictError,
  ERROR_SLUGS,
  HookForceClaimedError,
  HookNotFoundError,
  HookResumeConflictError,
  RunExpiredError,
  WorkflowRuntimeError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  HOOK_RESUME_DEDUP_VERSION,
  type HookResumeContext,
  HookSchema,
  isLegacySpecVersion,
  isTerminalWorkflowRunStatus,
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_COMPRESSION,
  type WorkflowInvokePayload,
  type WorkflowRunWithoutData,
  type World,
  type Event as WorldEvent,
  type Hook as WorldHook,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { getCompressionMode, getRunCapabilities } from '../capabilities.js';
import { importKey } from '../encryption.js';
import { runtimeLogger } from '../logger.js';
import { decodeRunPublicKey } from '../sealed-box.js';
import { deriveRunPayloadKeys } from '../serialization/encryption.js';
import { serialize as serializeStepValue } from '../serialization/step.js';
import {
  dehydrateStepReturnValue,
  hydrateStepArguments,
  type PayloadKey,
  SerializationFormat,
  sealTo,
} from '../serialization.js';
import { contextStorage } from '../step/context-storage.js';
import { WEBHOOK_RESPONSE_WRITABLE } from '../symbols.js';
import * as Attribute from '../telemetry/semantic-conventions.js';
import { linkToTraceCarrier, trace } from '../telemetry.js';
import { getWorldLazy } from './get-world-lazy.js';
import { getWorkflowQueueName } from './helpers.js';
import { publishHookWakeWithRetry } from './hook-wake.js';
import { HookInvocationResultSchema } from './invocations.js';
import { specVersionForRunWrite } from './run-spec-version.js';
import { safeWaitUntil, waitedUntil } from './wait-until.js';

/** Monotonic ULID factory for per-call resume idempotency keys. */
const generateResumeId = monotonicFactory();

/**
 * Hex SHA-256 of the serialized resume payload bytes. Computed once by the
 * producer and sent with its durable `hook_received` write so transport and
 * slot retries converge through the server's `(runId, resumeId)` constraint.
 */
async function computeResumePayloadDigest(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (const b of view) {
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Options for {@link resumeHook}.
 */
export interface ResumeHookOptions {
  /**
   * Names this resume. Calls for the same hook's run with the same key and
   * the same payload record one `hook_received`: later calls resolve without
   * delivering again, with `deduplicated: true`. The same key with a
   * different payload throws `HookResumeConflictError`.
   */
  idempotencyKey?: string;
  /** Encryption key to write the payload with, instead of the run's own. */
  encryptionKey?: PayloadKey;
}

const SEAL_TARGET_BRAND = Symbol.for('workflow.serialization.sealTarget');
const RUN_KEYS_BRAND = Symbol.for('workflow.serialization.runKeys');

/**
 * Splits `resumeHook()`'s third argument. It used to be a positional
 * {@link PayloadKey}: a `CryptoKey` (a class instance), or a `SealTarget` /
 * `RunPayloadKeys` (plain objects carrying a registered-symbol brand). An
 * options object is a plain object without either brand.
 */
function readResumeHookOptions(
  arg: ResumeHookOptions | PayloadKey | undefined
): ResumeHookOptions {
  if (arg === undefined || arg === null) return {};
  if (typeof arg !== 'object') {
    throw new WorkflowRuntimeError(
      'resumeHook() third argument must be an options object'
    );
  }
  const proto = Object.getPrototypeOf(arg);
  const plain = proto === Object.prototype || proto === null;
  if (!plain || SEAL_TARGET_BRAND in arg || RUN_KEYS_BRAND in arg) {
    return { encryptionKey: arg as PayloadKey };
  }
  return arg as ResumeHookOptions;
}

/** A caller's key and its payload, checked once per `resumeHook()` call. */
interface KeyedResumeInput {
  key: string;
  /** SHA-256 of the payload serialized without encryption or compression. */
  payloadDigest: Uint8Array;
}

/**
 * The identity of a keyed resume of one hook. `resumeId` is
 * `rk_<key tag>_<payload tag>`: the key half (`prefix`) finds an earlier
 * resume under the same key, and the payload half tells a repeat (same
 * payload) from a conflict (different payload).
 *
 * The payload half compares the payload serialized WITHOUT encryption or
 * compression. The bytes the World stores cannot be compared across calls:
 * encryption draws a fresh nonce (or a fresh ephemeral key when sealing) on
 * every call, and world-postgres checks a write's digest against those bytes.
 * It is an HMAC keyed by the caller's key, not a bare hash: `resumeId` is
 * stored in clear, and a bare hash of a small payload could be confirmed by
 * guessing it without the run's encryption key.
 *
 * Both halves bind the hook, so a key is scoped to one hook of the run.
 */
interface KeyedResume {
  key: string;
  prefix: string;
  resumeId: string;
}

const IDEMPOTENCY_KEY_NAMESPACE = 'workflow.resumeHook.idempotencyKey.v1';

/**
 * Hex characters kept from each HMAC half of a keyed `resumeId`. Worlds cap
 * `resumeId` at 64 URL-safe bytes (the world-vercel v4 wire contract), so
 * `rk_` + two halves + `_` must fit: 3 + 28 + 1 + 28 = 60. 112 bits per half.
 */
export const KEYED_RESUME_TAG_HEX_LENGTH = 28;

async function readKeyedResumeInput(
  key: unknown,
  payload: unknown
): Promise<KeyedResumeInput> {
  if (typeof key !== 'string' || key.length === 0) {
    throw new WorkflowRuntimeError(
      'resumeHook() idempotencyKey must be a non-empty string'
    );
  }
  let plain: Uint8Array;
  try {
    plain = (await serializeStepValue(payload, undefined, {
      global: globalThis,
    })) as Uint8Array;
  } catch (cause) {
    throw new WorkflowRuntimeError(
      'resumeHook() with an idempotencyKey needs a payload it can compare across calls; streams and Request objects cannot be compared',
      { cause }
    );
  }
  const payloadDigest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', plain)
  );
  return { key, payloadDigest };
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

async function keyedResumeFor(
  input: KeyedResumeInput,
  hookId: string
): Promise<KeyedResume> {
  const secret = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      `${IDEMPOTENCY_KEY_NAMESPACE}\0${hookId}\0${input.key}`
    )
  );
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    secret,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sign = async (label: string, data: Uint8Array) => {
    const message = new Uint8Array(label.length + data.length);
    message.set(new TextEncoder().encode(label), 0);
    message.set(data, label.length);
    return toHex(await crypto.subtle.sign('HMAC', hmacKey, message)).slice(
      0,
      KEYED_RESUME_TAG_HEX_LENGTH
    );
  };
  const prefix = `rk_${await sign('key', new Uint8Array())}_`;
  const payloadTag = await sign('payload', input.payloadDigest);
  return { key: input.key, prefix, resumeId: `${prefix}${payloadTag}` };
}

/**
 * The `hook_received` this hook's run recorded under the key, if any. Worlds
 * that deduplicate resumes return `resumeId` on listed events (see
 * `WorldCapabilities.hookResumeDedup`).
 */
async function findKeyedResume(
  world: World,
  hook: ResumableHook,
  keyed: KeyedResume
): Promise<WorldEvent | undefined> {
  let cursor: string | null = null;
  do {
    const page = await world.events.listByCorrelationId({
      runId: hook.runId,
      correlationId: hook.hookId,
      resolveData: 'none',
      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    const found = page.data.find(
      (event) =>
        event.eventType === 'hook_received' &&
        typeof event.resumeId === 'string' &&
        event.resumeId.startsWith(keyed.prefix)
    );
    if (found) return found;
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return undefined;
}

/** A keyed resume reached a hook whose World cannot deduplicate resumes. */
function keyWithoutDedupError(token: string, cause?: unknown) {
  return new WorkflowRuntimeError(
    `resumeHook() was given an idempotencyKey, but the World cannot deduplicate resumes of hook "${token}"; nothing was delivered`,
    cause === undefined ? undefined : { cause }
  );
}

/**
 * A World's answer to a `hook_received` whose resumeId it already holds with
 * different bytes or digest (world-local: EntityConflictError; world-postgres
 * and the invoke mailbox: 409/422).
 */
function isResumeIdentityConflict(err: unknown): boolean {
  return (
    EntityConflictError.is(err) ||
    (WorkflowWorldError.is(err) && (err.status === 409 || err.status === 422))
  );
}

/**
 * Answers a keyed resume that found an earlier one: the same payload is a
 * repeat, anything else a conflict.
 */
function assertSameKeyedResume(
  hook: ResumableHook,
  keyed: KeyedResume,
  existing: WorldEvent
): void {
  if (existing.resumeId !== keyed.resumeId) {
    throw new HookResumeConflictError(hook.token, keyed.key);
  }
}

/**
 * A hook record with its serialized `metadata` omitted: everything a resume
 * actually reads. Resuming never looks at metadata, so the resume path accepts
 * both a raw {@link WorldHook} straight out of a World and a {@link Hook}
 * whose `metadata` is a Promise.
 */
type ResumableHook = Omit<WorldHook, 'metadata'>;

/** Validates a hook carried across requests without user metadata or live capabilities. */
const HookResumeHandleSchema = HookSchema.omit({
  metadata: true,
  resumeCapabilities: true,
});

/**
 * A hook as returned by {@link getHookByToken} and {@link resumeHook}: the
 * World's {@link WorldHook} record with its user-defined `metadata` hydrated
 * lazily.
 *
 * `metadata` is a getter that returns a Promise — the same shape as
 * `Run.returnValue` — so looking a hook up by token costs exactly one read.
 * Hydrating metadata is a decrypting READ that needs the owning run's payload
 * keys, and resolving those can cost a run fetch plus a `run-key` API round
 * trip (~350ms). Deferring that to first access keeps the lookup fast for the
 * many callers that only need `runId`/`token` — most importantly hook
 * resumption, which never reads metadata at all.
 *
 * The promise is memoized: hydration (and the key resolution behind it) runs at
 * most once per hook object. Awaiting it on a hook that stored no metadata
 * resolves `undefined` and performs no I/O.
 *
 * Like `Run.returnValue`, the accessor is non-enumerable, so it is absent from
 * `{ ...hook }` and `JSON.stringify(hook)` — read it explicitly and include the
 * awaited value if you need to forward it.
 *
 * @example
 *
 * ```ts
 * const hook = await getHookByToken(token);
 * console.log(hook.runId); // no metadata work
 * const metadata = (await hook.metadata) as { allowedUserId?: string } | undefined;
 * ```
 */
export interface Hook extends ResumableHook {
  /**
   * The hook's user-defined metadata, hydrated on first access and memoized.
   * Resolves `undefined` when the hook carries no metadata.
   */
  readonly metadata: Promise<unknown>;
}

/**
 * A by-token hook lookup: the hook itself plus access to the payload keys that
 * hydrating its `metadata` resolved, if anything ever awaited it.
 */
interface HookLookup {
  hook: Hook;
  /**
   * The read-side payload keys resolved while hydrating `metadata`, or
   * `undefined` when `metadata` was never awaited, the hook stored none, or the
   * run has no key (encryption disabled). Lets `resumeWebhook` — the one caller
   * that must read metadata — reuse that key for the payload WRITE instead of
   * paying a second `run-key` round trip. Only meaningful after awaiting
   * `hook.metadata`.
   */
  metadataEncryptionKey(): PayloadKey | undefined;
}

/**
 * The resume context for a hook plus where it came from. `run` is present only
 * on the fallback path (pre-`resumeContext` hooks), where it also carries the
 * run's mutable status for the terminal-run check. Key resolution is kept
 * separate so callers can gate it behind that check.
 */
interface HookResumeInfo {
  resumeContext: HookResumeContext;
  source: 'hook' | 'run_fallback';
  run?: WorkflowRunWithoutData;
}

/**
 * Derive a resume context from a run's metadata (fallback for
 * pre-`resumeContext` hooks). Nothing here reads the run's payloads.
 */
function resumeContextFromRun(run: WorkflowRunWithoutData): HookResumeContext {
  const coreVersion = run.executionContext?.workflowCoreVersion;
  const traceCarrier = run.executionContext?.traceCarrier;
  const hookResumeInputVersion = run.executionContext?.hookResumeInputVersion;
  const nodeVersion = run.executionContext?.nodeVersion;
  return {
    deploymentId: run.deploymentId,
    workflowName: run.workflowName,
    runSpecVersion: run.specVersion,
    workflowCoreVersion:
      typeof coreVersion === 'string' ? coreVersion : undefined,
    nodeVersion: typeof nodeVersion === 'string' ? nodeVersion : undefined,
    traceCarrier:
      traceCarrier && typeof traceCarrier === 'object'
        ? (traceCarrier as HookResumeContext['traceCarrier'])
        : undefined,
    encryptionPublicKey: run.encryptionPublicKey,
    hookResumeInputVersion:
      typeof hookResumeInputVersion === 'number'
        ? hookResumeInputVersion
        : undefined,
  };
}

/**
 * Resolve resume context for a hook. Uses the stored `resumeContext` when
 * present (fast path, no run read); otherwise fetches the run and synthesizes
 * it. Does NOT resolve the encryption key; callers do that separately. Only
 * the fallback path can gate key work behind a local terminal-run check (it
 * has the fetched run); the fast path's stored context carries no status, so
 * seal/serialization work may run before the receiving side rejects
 * `hook_received` for an ended run.
 */
async function resolveHookResumeInfo(
  hook: ResumableHook,
  world?: World
): Promise<HookResumeInfo> {
  if (hook.resumeContext) {
    return { resumeContext: hook.resumeContext, source: 'hook' };
  }
  // Metadata only: the resume context, the terminal-status check, and the key
  // lookup need none of the run's input or output, and the default
  // `resolveData` ('all') would make the World resolve both (#4645).
  const run = await (world ?? (await getWorldLazy())).runs.get(hook.runId, {
    resolveData: 'none',
  });
  return {
    resumeContext: resumeContextFromRun(run),
    source: 'run_fallback',
    run,
  };
}

/**
 * Resolve the run's symmetric key for a payload WRITE, as a bare `CryptoKey`
 * (`importKey`): the `encr` write fallback used when the run published no
 * public key to seal to. Writing needs only the AES key, not the read-side
 * keypair. Both paths resolve it by `runId` + the resume context's
 * `deploymentId`; on the fallback path that context came from the run's
 * metadata, so no payload is ever read for the key.
 */
async function resolveHookEncryptionKey(
  hook: ResumableHook,
  info: HookResumeInfo,
  world: World
): Promise<Awaited<ReturnType<typeof importKey>> | undefined> {
  const rawKey = await world.getEncryptionKeyForRun?.(hook.runId, {
    deploymentId: info.resumeContext.deploymentId,
  });
  return rawKey ? await importKey(rawKey) : undefined;
}

/** Whether `metadata` on this record is already the lazy Promise accessor. */
function hasLazyMetadata(hook: ResumableHook): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(hook, 'metadata');
  return descriptor !== undefined && typeof descriptor.get === 'function';
}

/**
 * Wraps a raw hook record from a World in a {@link Hook},
 * replacing its serialized `metadata` with a memoized Promise getter that
 * hydrates on first access.
 *
 * Nothing here touches the network: the wrap is a property definition. All of
 * the cost — resolving the run's payload keys and decrypting — moves inside the
 * getter, so a lookup that never reads metadata pays for exactly one
 * `hooks.getByToken`.
 *
 * The getter is defined in place on the record the World returned (the same
 * object the eager path used to mutate), so no copy is made.
 */
function withLazyMetadata(raw: WorldHook): HookLookup {
  const serialized = raw.metadata;
  let hydrated: Promise<unknown> | undefined;
  let encryptionKey: PayloadKey | undefined;

  // Hydrating metadata is a decrypting READ, so it derives the full
  // RunPayloadKeys (which open sealed `encp` metadata, not just symmetric
  // `encr`) rather than the bare write key the resume path uses.
  const hydrate = async (): Promise<unknown> => {
    const world = await getWorldLazy();
    const info = await resolveHookResumeInfo(raw);
    // Resolved by runId + deploymentId on both paths: the fast path reads no
    // run, and the fallback path read only the run's metadata.
    const rawKey = await world.getEncryptionKeyForRun?.(raw.runId, {
      deploymentId: info.resumeContext.deploymentId,
    });
    encryptionKey = rawKey ? await deriveRunPayloadKeys(rawKey) : undefined;
    return await hydrateStepArguments(
      serialized as any,
      raw.runId,
      encryptionKey
    );
  };

  const hook = raw as unknown as Hook;
  Object.defineProperty(hook, 'metadata', {
    // A hook with no metadata resolves `undefined` without any I/O, so callers
    // can await unconditionally. Memoized either way: metadata is fixed at
    // hook-creation time, so hydration runs at most once per hook object.
    get: () =>
      (hydrated ??=
        typeof serialized === 'undefined'
          ? Promise.resolve(undefined)
          : hydrate()),
    // Non-enumerable, matching `Run.returnValue` (a prototype getter, so it is
    // absent from an instance's own keys). Spreading or `JSON.stringify`-ing a
    // hook therefore cannot trigger hydration nobody asked for — which would
    // otherwise leave a floating rejection when the run key is unreachable, and
    // an unconsumed rejected Promise crashes Node as an unhandledRejection.
    enumerable: false,
    configurable: true,
  });

  return { hook, metadataEncryptionKey: () => encryptionKey };
}

/**
 * Normalizes any hook record the resume path accepted into a
 * {@link Hook} to return to the caller. Idempotent: a hook that
 * already carries the lazy accessor (one that came from `getHookByToken`) is
 * returned as-is rather than double-wrapped, which would hand
 * `hydrateStepArguments` a Promise.
 */
function asLazyMetadataHook(hook: ResumableHook): Hook {
  return hasLazyMetadata(hook)
    ? (hook as Hook)
    : withLazyMetadata(hook as WorldHook).hook;
}

/**
 * Get the hook by token to find the associated workflow run.
 *
 * This is a single read. The returned hook's `metadata` is a getter that
 * resolves a Promise (see {@link Hook}), so the run fetch and
 * `run-key` round trip that hydrating it can require are only paid by callers
 * that actually await it:
 *
 * ```ts
 * const hook = await getHookByToken(token);
 * const metadata = await hook.metadata;
 * ```
 *
 * A Hook kept by minimum retention remains available here after its run ends,
 * but cannot be resumed.
 *
 * @param token - The unique token identifying the hook
 */
export async function getHookByToken(token: string): Promise<Hook> {
  const world = await getWorldLazy();
  return withLazyMetadata(await world.hooks.getByToken(token)).hook;
}

/**
 * `world.hooks.getByToken`, recording what the lookup found on the
 * `hook.resume` span. A start Hook (`start(workflow, args, { hook })`) is an
 * ordinary Hook here: it resolves from the moment its run is admitted.
 */
async function lookupByToken(
  world: Awaited<ReturnType<typeof getWorldLazy>>,
  token: string,
  /** The `hook.resume` span, which records the lookup's result. */
  span?: Span,
  /** Whether this lookup follows a takeover of the token mid-resume. */
  redirected = false
): Promise<ResumableHook> {
  try {
    const hook = await world.hooks.getByToken(token);
    span?.setAttributes(
      Attribute.HookLookupResult(redirected ? 'redirected' : 'found')
    );
    return hook;
  } catch (error) {
    recordLookupFailure(span, error);
    throw error;
  }
}

/** Records a by-token lookup's `not_found` answer on `span`. */
function recordLookupFailure(span: Span | undefined, error: unknown): void {
  if (HookNotFoundError.is(error)) {
    span?.setAttributes(Attribute.HookLookupResult('not_found'));
  }
}

/**
 * The result of {@link resumeHook}: a {@link Hook} augmented
 * with an optional resilience signal.
 *
 * `resilientResume` is retained for source compatibility and is never set.
 * `resumeHook()` now requires the durable `hook_received` write and workflow
 * wake to both succeed before it resolves. Treat the result as a plain
 * {@link Hook}.
 */
export type ResumedHook = Hook & {
  resilientResume?: boolean;
  /**
   * `true` when this call was given an `idempotencyKey` that the run had
   * already recorded with the same payload, so it delivered nothing new.
   */
  deduplicated?: boolean;
};

function markDeduplicated(hook: ResumableHook, span?: Span): ResumedHook {
  span?.setAttributes({ 'workflow.hook.resume_deduplicated': true });
  const resumed = asLazyMetadataHook(hook) as ResumedHook;
  resumed.deduplicated = true;
  return resumed;
}

/**
 * Resumes a workflow run by sending a payload to a hook identified by its token.
 *
 * This function is called externally (e.g., from an API route or server action)
 * to send data to a hook and resume the associated workflow run.
 *
 * On an invoke-capable World, the serialized input is delivered to the run's
 * executor, which inspects it, writes `hook_received`, then responds. Resolving
 * means the executor accepted and persisted it, not that user code consumed it.
 * Other Worlds write the event here and then await queue acceptance of its wake.
 * On the existing path, a failure after the event write may leave a committed
 * event whose wake was not accepted. On the invoke path, a transport failure
 * leaves the executor's outcome unknown; do not retry by directly writing an
 * event. Event and response persistence may be separate backend operations.
 *
 * Pass a Hook object to skip the token lookup when its resumeContext and the
 * World support guarded delivery. A definite refusal falls back to a fresh
 * lookup; an uncertain write is never re-sent. Cached resumeCapabilities are
 * never trusted. Hooks without resumeContext keep the run-fallback path.
 *
 * @param tokenOrHook - A token, or a Hook targeting that specific hook (and
 *   its force-claim successor), not an unrelated later owner of the token.
 * @param payload - The data payload to send to the hook
 * @param options - {@link ResumeHookOptions}. An encryption key passed here
 *   directly (the earlier signature) is still accepted.
 * @returns Promise resolving to the {@link ResumedHook}
 * @throws {HookNotFoundError} If the Hook does not exist or its run has ended
 * @throws {HookResumeConflictError} If the run already recorded a different
 *   payload under `options.idempotencyKey`
 *
 * @example
 *
 * ```ts
 * // In an API route
 * import { resumeHook } from '@workflow/core/runtime';
 *
 * export async function POST(request: Request) {
 *   const { token, data } = await request.json();
 *
 *   try {
 *     const hook = await resumeHook(token, data);
 *     return Response.json({ runId: hook.runId });
 *   } catch (error) {
 *     return new Response('Hook not found', { status: 404 });
 *   }
 * }
 * ```
 */
export async function resumeHook<T = any>(
  tokenOrHook: string | ResumableHook,
  payload: T,
  options?: ResumeHookOptions | PayloadKey
): Promise<ResumedHook> {
  const resumeRequestedAtMs = Date.now();
  const { idempotencyKey, encryptionKey } = readResumeHookOptions(options);
  // Caller-supplied hooks never attest live capabilities. Resolved handles
  // instead require an endpoint whose write contract enforces deduplication;
  // older servers and the kill switch reject that route before writing.
  //
  // T0 of the hook-resume TTR window is taken HERE, at the public entry point,
  // rather than inside the implementation; see the parameter's doc comment.
  return resumeHookImpl(
    tokenOrHook,
    payload,
    encryptionKey,
    false,
    resumeRequestedAtMs,
    false,
    undefined,
    idempotencyKey
  );
}

/**
 * Internal implementation of {@link resumeHook}. NOT exported: the
 * `hookFreshlyLookedUp` attestation must never be reachable by public callers
 * (see the wrapper above).
 *
 * @param hookFreshlyLookedUp - Attests that a supplied Hook object was fetched
 *   by token during THIS resume, so its response-only `resumeCapabilities`
 *   reflects the live backend and may be trusted for the dynamic-dedup gate.
 *   A token string is always fetched fresh here, so it is implicitly fresh.
 * @param resumeRequestedAtMs - T0 of the hook-resume TTR window (see
 *   runtime/resume-latency.ts), stamped by the PUBLIC entry point the caller
 *   used. It is a parameter rather than a local because `resumeWebhook` does
 *   real work before it gets here (the by-token lookup, the run-key
 *   resolution that hydrates hook metadata, and the `respondWith` setup) and
 *   stamping locally would silently exclude all of it, so the two entry points
 *   would report the same metric over different windows.
 * @param webhookOnly - Set by `resumeWebhook`: every hook the resume reaches,
 *   including one it is redirected to, must be a webhook; see
 *   `notFoundReasons`.
 */
/**
 * How many times one `resumeHook()` follows a token to a new owner before
 * giving up. Two hops cover a chain of takeovers landing while the resume is
 * in flight; a token that keeps moving past that is contention the caller
 * should see rather than wait out.
 */
const MAX_FORCE_CLAIM_REDIRECTS = 3;

/**
 * Why a `HookNotFoundError` thrown by {@link resumeHookAttempt} must not be
 * re-resolved by the redirect loop:
 *
 * - `lookup`: the attempt's own by-token lookup found nothing. Looking the
 *   same token up again straight away is the same question, so the miss is
 *   answered once, as it always was, instead of costing every caller of an
 *   unknown or expired token a second lookup.
 * - `not-webhook`: `resumeWebhook()` reached a hook that is not a webhook.
 *   That is final: the public webhook endpoint never delivers to a
 *   `createHook()` hook, whichever lookup (first or after a redirect) found
 *   it, and answering not-found keeps it from confirming the token exists.
 */
// per-copy-ok: an entry is written by `resumeHookAttempt` and read by the
// redirect loop in `resumeHookImpl` around one error object thrown between
// them, always within this module copy.
const notFoundReasons = new WeakMap<object, 'lookup' | 'not-webhook'>();

/**
 * {@link resumeHook} against an explicit World rather than the process's
 * configured one, for SDK internals that act on a World they were handed
 * (e.g. `cancelRun(world, …)` resuming a parent's child-run completion hook).
 *
 * @internal
 */
export async function resumeHookOnWorld<T = any>(
  world: World,
  token: string,
  payload: T
): Promise<ResumedHook> {
  return resumeHookImpl(
    token,
    payload,
    undefined,
    false,
    Date.now(),
    false,
    world
  );
}

async function resumeHookImpl<T = any>(
  tokenOrHook: string | ResumableHook,
  payload: T,
  encryptionKeyOverride: PayloadKey | undefined,
  hookFreshlyLookedUp: boolean,
  resumeRequestedAtMs: number,
  webhookOnly = false,
  worldOverride?: World,
  idempotencyKey?: string
): Promise<ResumedHook> {
  return resumeHookOnce(
    tokenOrHook,
    payload,
    encryptionKeyOverride,
    hookFreshlyLookedUp,
    resumeRequestedAtMs,
    webhookOnly,
    worldOverride,
    idempotencyKey
  );
}

async function resumeHookOnce<T = any>(
  tokenOrHook: string | ResumableHook,
  payload: T,
  encryptionKeyOverride: PayloadKey | undefined,
  hookFreshlyLookedUp: boolean,
  resumeRequestedAtMs: number,
  webhookOnly: boolean,
  worldOverride: World | undefined,
  idempotencyKey: string | undefined
): Promise<ResumedHook> {
  // Validated (and the payload compared) before anything is looked up or
  // written.
  const keyedInput =
    idempotencyKey === undefined
      ? undefined
      : await readKeyedResumeInput(idempotencyKey, payload);
  return await waitedUntil(() => {
    return trace('hook.resume', async (span) => {
      const world = worldOverride ?? (await getWorldLazy());
      const token =
        typeof tokenOrHook === 'string' ? tokenOrHook : tokenOrHook.token;

      // The hook's token can change hands while this resume is in flight
      // (`createHook({ experimental_force: true })` in another run). The
      // World then refuses the write to the old owner with
      // `HookForceClaimedError` — never a silent drop — and the token, looked
      // up again, names the new owner. Follow it: the same logical resume,
      // re-encoded for the new run (its encryption key differs), with the
      // same dedup semantics. A terminal-run / not-found rejection is
      // re-resolved too, because a finished run that retained its token can be
      // taken over without any row being written for it to refuse with.
      //
      // A `Request` payload (resumeWebhook) streams its body to the World, so
      // the attempt that serialized it has consumed it. It is NOT cloned up
      // front: `Request.clone()` tees the body and buffers the unread copy
      // for the length of the payload, on every webhook delivery, for a
      // redirect that only ever happens to a token some run is force-claiming
      // — a cost users who never opt in must not pay. So a consumed Request
      // that turns out to need a redirect fails with a clear, retryable error
      // instead: nothing was delivered anywhere, and the sender's retry (the
      // norm for webhooks) looks the token up fresh and lands on the new
      // owner. A Request whose body was not read yet (the attempt failed
      // before serializing, e.g. on a finished run's terminal check) is
      // re-sent as is.
      let target: string | ResumableHook = tokenOrHook;
      let fresh = hookFreshlyLookedUp;
      // `resumeWebhook` resolved this key for the run it first looked up. A
      // redirect targets a different run with different payload keys, so the
      // override is dropped on the way and the attempt resolves the new
      // owner's key itself; a Request payload re-encrypted with the victim's
      // key would be unreadable to the new owner.
      let keyOverride = encryptionKeyOverride;
      let redirects = 0;
      // After a `hook-force-claimed` the World has completed the transfer, so
      // the token names the new owner — but a World whose lookup index lags
      // its writes by a few milliseconds (world-local's files) can still
      // answer not-found on the very next lookup. Bounded re-lookups, so a
      // redirect is never lost to that lag; the budget is spent only right
      // after a redirect.
      let lookupsAfterRedirect = 0;
      const MAX_LOOKUPS_AFTER_REDIRECT = 5;
      // One logical resume, one resumeId, whichever run it ends up in. The
      // per-run (runId, resumeId) claim then dedups a retry of the redirected
      // write exactly as it dedups a retry of a plain one. A caller's key
      // replaces it in each attempt with an id derived from the key and the
      // hook (see `keyedResumeFor`), so separate calls share it.
      const resumeId = generateResumeId();
      const routeState = { resolvedFallback: false };
      const assertResendable = (cause: unknown): void => {
        if (
          payload instanceof Request &&
          payload.body !== null &&
          payload.bodyUsed
        ) {
          span?.setAttributes({
            'workflow.hook.resume_redirect_unresendable': true,
          });
          throw new WorkflowRuntimeError(
            `Hook token "${token}" changed owner while this webhook request was being delivered; a request body can be sent only once and it was not delivered anywhere — retry the request, which will reach the token's new owner`,
            { cause }
          );
        }
      };
      for (;;) {
        try {
          return await resumeHookAttempt(
            world,
            span,
            target,
            payload,
            keyOverride,
            fresh,
            resumeRequestedAtMs,
            resumeId,
            webhookOnly,
            redirects > 0,
            routeState,
            keyedInput
          );
        } catch (err) {
          if (
            err !== null &&
            typeof err === 'object' &&
            notFoundReasons.get(err) === 'not-webhook'
          ) {
            throw err;
          }
          if (redirects >= MAX_FORCE_CLAIM_REDIRECTS) {
            if (HookForceClaimedError.is(err)) {
              // Every hop found the token already moved on again. Nothing was
              // written anywhere, so the caller can simply retry; make that
              // legible instead of surfacing the victim-side error type.
              span?.setAttributes({
                'workflow.hook.resume_redirects_exhausted': true,
              });
              throw new WorkflowRuntimeError(
                `Hook token "${token}" changed owner ${redirects} times while this resume was in flight; nothing was delivered — retry the resume`,
                { cause: err }
              );
            }
            throw err;
          }
          if (HookForceClaimedError.is(err)) {
            // The old owner's World completed the transfer before answering,
            // so a fresh lookup names the claimer.
            assertResendable(err);
            redirects++;
            span?.setAttributes({
              'workflow.hook.resume_redirects': redirects,
              'workflow.hook.resume_redirect_to_run': err.claimedByRunId,
            });
            target = token;
            fresh = true;
            keyOverride = undefined;
            lookupsAfterRedirect = 0;
            continue;
          }
          if (
            HookNotFoundError.is(err) &&
            redirects > 0 &&
            typeof target === 'string' &&
            lookupsAfterRedirect < MAX_LOOKUPS_AFTER_REDIRECT
          ) {
            assertResendable(err);
            lookupsAfterRedirect++;
            await new Promise((resolve) => setTimeout(resolve, 50));
            continue;
          }
          if (
            HookNotFoundError.is(err) &&
            notFoundReasons.get(err) !== 'lookup'
          ) {
            // A finished run that retained its token can be taken over
            // without any row being written for it to refuse with, and an
            // executor answering an invocation reports a taken-over hook the
            // same way, so a not-found from the attempt is re-resolved —
            // after a redirect too, within the redirect budget, since the
            // token can move again while the resume is in flight. The
            // re-resolved hook must carry evidence of a takeover: for a
            // token target any `claimedFrom` (the resume is for whoever holds
            // the token); for a Hook object, a `claimedFrom` naming THAT
            // hook. A token that a run disposed and another run then
            // registered normally is the ordinary handoff, as is a stale Hook
            // whose token later moved between two other runs: a resume aimed
            // at the old hook stays the HookNotFoundError it always was
            // rather than landing in a run that never asked for it. A miss on
            // the attempt's own lookup is not re-resolved (see
            // `notFoundReasons`).
            const attemptedHookId =
              typeof target === 'string' ? undefined : target.hookId;
            let relocated: ResumableHook | undefined;
            try {
              relocated = await world.hooks.getByToken(token);
            } catch (lookupError) {
              recordLookupFailure(span, lookupError);
              if (!HookNotFoundError.is(lookupError)) {
                runtimeLogger.warn(
                  'Hook resume: re-resolving the token after a not-found failed; surfacing the original error',
                  {
                    token,
                    error:
                      lookupError instanceof Error
                        ? lookupError.message
                        : String(lookupError),
                  }
                );
              }
            }
            if (
              relocated?.claimedFrom !== undefined &&
              relocated.hookId !== attemptedHookId &&
              (attemptedHookId === undefined ||
                relocated.claimedFrom.hookId === attemptedHookId) &&
              !(webhookOnly && relocated.isWebhook === false)
            ) {
              assertResendable(err);
              redirects++;
              span?.setAttributes({
                ...Attribute.HookLookupResult('redirected'),
                'workflow.hook.resume_redirects': redirects,
                'workflow.hook.resume_redirect_to_run': relocated.runId,
              });
              target = relocated;
              fresh = true;
              keyOverride = undefined;
              continue;
            }
          }
          throw err;
        }
      }
    });
  });
}

/**
 * Publishes the workflow wake for a durable `hook_received` (the second half
 * of the sequential dispatch in {@link resumeHookAttempt}).
 */
async function publishResumeWake(
  world: World,
  span: Span | undefined,
  hook: ResumableHook,
  resumeContext: HookResumeContext,
  committedEventId: string | undefined,
  resumeId: string | undefined,
  resumeRequestedAtMs: number
): Promise<void> {
  const queueName = getWorkflowQueueName(resumeContext.workflowName);
  // `specVersion` picks the queue transport, so an unknown version takes
  // the legacy one every deployment reads. The routing hint on the payload
  // is left off instead: a guessed version would route the wake to the
  // wrong orchestrator, and without one the runtime reads the run.
  const queueOptions = {
    deploymentId: resumeContext.deploymentId,
    specVersion: resumeContext.runSpecVersion ?? SPEC_VERSION_LEGACY,
  };

  // Stamped AFTER the write resolves (entry-time attributes cannot tell
  // an attempted resume from a committed one): together with
  // HookWakePublished below, this is what makes a stranded resume — a
  // committed event whose wake never went out or was never delivered —
  // queryable from traces. See the alerting note on HookWakePublished.
  span?.setAttributes(Attribute.HookResumeCommitted(true));

  // T1 of the TTR window. Stamped immediately before the publish so
  // `producer_prep` covers exactly the work above it (hook lookup, key
  // resolution, serialization, and the awaited hook_received write,
  // which is genuinely serial here).
  const queuePublishRequestedAtMs = Date.now();
  await publishHookWakeWithRetry(
    () =>
      world.queue(
        queueName,
        {
          runId: hook.runId,
          ...(resumeContext.runSpecVersion !== undefined && {
            runSpecVersion: resumeContext.runSpecVersion,
          }),
          traceCarrier: resumeContext.traceCarrier ?? undefined,
          ...(committedEventId !== undefined && {
            wakeEventId: committedEventId,
          }),
          hookResumeTiming: {
            resumeRequestedAtMs,
            queuePublishRequestedAtMs,
            strategy: 'sequential',
          },
        } satisfies WorkflowInvokePayload,
        {
          ...queueOptions,
          // A spec 9 wake carries no idempotency key: a key could be
          // absorbed by an orchestrator delivery that is already exiting
          // and lose the wakeup, and a duplicate wake from a retried
          // publish only costs a cheap delivery. An older run replays in
          // full on every delivery, so its retried publishes whose
          // response was lost dedupe on the resume (claim-less writes have
          // no resumeId and keep the previous behavior).
          ...(resumeId &&
            queueOptions.specVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR && {
              idempotencyKey: `hook-${resumeId}`,
            }),
        }
      ),
    world.isDeploymentUnavailableError?.bind(world)
  );
  span?.setAttributes(Attribute.HookWakePublished(true));
}

async function resumeHookAttempt<T = any>(
  world: Awaited<ReturnType<typeof getWorldLazy>>,
  span: Span | undefined,
  tokenOrHook: string | ResumableHook,
  payload: T,
  encryptionKeyOverride: PayloadKey | undefined,
  hookFreshlyLookedUp: boolean,
  resumeRequestedAtMs: number,
  logicalResumeId: string,
  webhookOnly: boolean,
  /** Whether a takeover redirected this resume to the token's new owner. */
  redirected = false,
  routeState = { resolvedFallback: false },
  keyedInput?: KeyedResumeInput
): Promise<ResumedHook> {
  try {
    const suppliedToken = typeof tokenOrHook === 'string';
    let hook: ResumableHook;
    if (suppliedToken) {
      try {
        hook = await lookupByToken(world, tokenOrHook, span, redirected);
      } catch (lookupError) {
        if (HookNotFoundError.is(lookupError)) {
          notFoundReasons.set(lookupError, 'lookup');
        }
        throw lookupError;
      }
    } else {
      hook = hookFreshlyLookedUp
        ? tokenOrHook
        : HookResumeHandleSchema.parse(tokenOrHook);
      if (!hookFreshlyLookedUp) {
        // Validation omits user metadata so it cannot hydrate it. Preserve
        // its descriptor without reading it: in-process Hooks carry a lazy
        // getter, while raw World hooks can still carry serialized metadata.
        const metadata = Object.getOwnPropertyDescriptor(
          tokenOrHook,
          'metadata'
        );
        if (metadata) {
          Object.defineProperty(hook, 'metadata', {
            ...metadata,
            configurable: true,
          });
        }
      }
    }
    // `resumeWebhook()` checked the hook it looked up; a redirect lands on a
    // different hook, and one taken over by `createHook({ experimental_force
    // })` is never a webhook. Same answer as the entry-point check.
    if (webhookOnly && hook.isWebhook === false) {
      const notWebhook = new HookNotFoundError(hook.token);
      notFoundReasons.set(notWebhook, 'not-webhook');
      throw notWebhook;
    }
    // The dynamic, response-only `resumeCapabilities` may only be trusted
    // when it came from a by-token lookup performed during this resume.
    const hookResumeCapabilitiesAreFresh = suppliedToken || hookFreshlyLookedUp;

    const info = await resolveHookResumeInfo(hook, world);
    const { resumeContext } = info;

    span?.setAttributes({
      ...Attribute.HookToken(hook.token),
      ...Attribute.HookId(hook.hookId),
      ...Attribute.WorkflowRunId(hook.runId),
      'workflow.hook.resume_context_source': info.source,
    });

    // The stored `resumeContext` intentionally omits the run's mutable
    // status, so this early client-side rejection only runs on the
    // fallback path (which fetched the run). On the fast path the terminal
    // check happens server-side: `hook_received` against an ended run is
    // rejected, which the catch around `world.events.create` below re-keys
    // to HookNotFoundError: same public contract, no run pre-fetch.
    if (info.run && isTerminalWorkflowRunStatus(info.run.status)) {
      throw new HookNotFoundError(hook.token);
    }

    const keyed = keyedInput
      ? await keyedResumeFor(keyedInput, hook.hookId)
      : undefined;
    if (keyed) logicalResumeId = keyed.resumeId;

    // Whether the backend deduplicates `(runId, resumeId)`; see the dispatch
    // comment below.
    const resolvedHandle =
      !hookResumeCapabilitiesAreFresh &&
      hook.resumeContext !== undefined &&
      world.capabilities?.resolvedHookResume === true;
    const backendDedupSupported =
      resolvedHandle ||
      (hookResumeCapabilitiesAreFresh
        ? (hook.resumeCapabilities?.hookResumeDedupVersion ?? 0)
        : 0) >= HOOK_RESUME_DEDUP_VERSION ||
      world.capabilities?.hookResumeDedup === true;
    const v1Compat = isLegacySpecVersion(hook.specVersion);
    const invokePath = world.capabilities?.invoke === true && !v1Compat;

    // A keyed resume is delivered at most once per run, which only a World
    // that deduplicates resumes can keep. Refuse before writing anything
    // rather than deliver without that guarantee. The invoke path's executor
    // attaches the resumeId only on the static capability.
    if (keyed) {
      const keyedDedup = invokePath
        ? world.capabilities?.hookResumeDedup === true
        : backendDedupSupported;
      if (!keyedDedup || v1Compat) {
        throw keyWithoutDedupError(hook.token);
      }
      const existing = await findKeyedResume(world, hook, keyed);
      if (existing) {
        assertSameKeyedResume(hook, keyed, existing);
        // Already recorded. Wake the run again in case the earlier call
        // stopped between its write and its wake; a spare wake is cheap.
        if (!invokePath) {
          await publishResumeWake(
            world,
            span,
            hook,
            resumeContext,
            existing.eventId,
            keyed.resumeId,
            resumeRequestedAtMs
          );
        }
        return markDeduplicated(hook, span);
      }
    }

    // Check the target run's capabilities to ensure we encode the
    // payload in a format the run's deployment can decode. For example,
    // runs created before encryption support was added cannot decode
    // the 'encr' serialization format, and runs created before
    // byte-stream framing support cannot decode framed byte streams.
    const capabilities = getRunCapabilities(
      resumeContext.workflowCoreVersion,
      resumeContext.nodeVersion
    );

    // Resolve how to encrypt the payload for the target run (a WRITE).
    //
    // Preferred path: seal to the run's published X25519 public key, which
    // the stored `resumeContext` carries inline. On the fast path this is
    // the whole win: no run read AND no `getEncryptionKeyForRun`, whose
    // ~350ms `run-key` API round trip dominates cross-deployment hook
    // resumption latency. (On the fallback path the key is synthesized
    // from the fetched run, which also carries it.)
    //
    // Sealing also drops privilege: the resumer ends up able to write a
    // payload for the run without being able to read anything of the
    // run's, where fetching the symmetric key grants both.
    //
    // Deliberately NOT gated on `capabilities.supportedFormats` the way
    // the symmetric fallback below gates `encr`: presence of the public key
    // is itself the gate. A run only carries one if the runtime that
    // created it could also open a sealed payload, and runs are pinned to
    // their creating deployment, so presence is a more reliable attestation
    // than a version compare, and it stays correct even when package
    // versions drift.
    let payloadKey: PayloadKey | undefined;
    const runPublicKey = encryptionKeyOverride
      ? // The caller already holds a key (resumeWebhook resolved one to
        // hydrate hook metadata), so sealing would add an ECDH for no
        // saved round trip. Reuse what it resolved.
        undefined
      : decodeRunPublicKey(resumeContext.encryptionPublicKey);

    if (runPublicKey) {
      payloadKey = sealTo(runPublicKey);
    } else {
      // Symmetric `encr` write fallback: needs only the AES key
      // (a bare CryptoKey via `resolveHookEncryptionKey`), not the
      // read-side RunPayloadKeys.
      let encryptionKey =
        encryptionKeyOverride ??
        (await resolveHookEncryptionKey(hook, info, world));
      if (!capabilities.supportedFormats.has(SerializationFormat.ENCRYPTED)) {
        encryptionKey = undefined;
      }
      payloadKey = encryptionKey;
    }

    // Compress only when the target run and its deployment support the
    // compression formats introduced with spec version 5, and only with a
    // codec the run's runtime decodes: the writer may run a newer Node.js
    // than the deployment the run is pinned to.
    const compression =
      (resumeContext.runSpecVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION
        ? getCompressionMode(capabilities)
        : false;

    // Dehydrate the payload for storage
    const ops: Promise<any>[] = [];
    const readbackOps: Promise<any>[] = [];
    const dehydratedPayload = await dehydrateStepReturnValue(
      payload,
      hook.runId,
      payloadKey,
      ops,
      globalThis,
      v1Compat,
      capabilities.framedByteStreams,
      compression,
      undefined,
      readbackOps,
      // resumeContext.workflowCoreVersion describes the run's starting client,
      // which may differ from its pinned deployment. Keep abort packets raw
      // until the resume context can attest the receiving runtime separately.
      false
    );
    // A hook_received event is not durable while its payload still points
    // at stream uploads in flight. Finish those before committing the
    // event — but ONLY the producer-push ops in `ops`. A dehydrated
    // WritableStream lands in `readbackOps` instead: it is a server-stream
    // READER that resolves only once the woken workflow writes into it (a
    // manual webhook's `responseWritable` is the canonical case), so
    // awaiting it here would deadlock the resume against its own wake.
    //
    // A rejection with `undefined` is an expected artifact of the webhook
    // bundle and was historically ignored by the background flush. Keep
    // that tolerance now that the flush is awaited inline.
    await Promise.all(
      ops.map((op) =>
        op.catch((error) => {
          if (error !== undefined) throw error;
        })
      )
    );
    // Readback pipes (notably a manual webhook response writable) can only
    // finish after the workflow wakes and writes to them. Keep them alive,
    // but never place them in the durability barrier above.
    safeWaitUntil(Promise.all(readbackOps), (err) => {
      if (err === undefined) return;
      runtimeLogger.warn('Background readback of hook payload failed', {
        workflowRunId: hook.runId,
        hookId: hook.hookId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // A step that resumes a hook of its own run puts an event in the log
    // that the workflow must consume before the step's outcome (see
    // `StepContext.ownRunWrites`). Counted before either transport sends the
    // resume: the event can be in the log although this resume then throws,
    // when the answer is lost or the wake that follows the commit is
    // refused, and the run's executor commits it before `invoke` answers.
    const stepContext = contextStorage.getStore();
    if (
      stepContext?.ownRunWrites &&
      hook.runId === stepContext.workflowMetadata.workflowRunId
    ) {
      stepContext.ownRunWrites.count++;
    }

    if (
      world.capabilities?.invoke === true &&
      !v1Compat &&
      dehydratedPayload instanceof Uint8Array
    ) {
      if (!world.invoke) {
        throw new WorkflowRuntimeError(
          'World advertises invoke without implementing it'
        );
      }
      span?.setAttributes({ 'workflow.hook.resume_strategy': 'invoke' });
      let invoked: unknown;
      try {
        invoked = await world.invoke(
          hook.runId,
          {
            type: 'hook_resume',
            version: 1,
            hookId: hook.hookId,
            token: hook.token,
            payload: dehydratedPayload,
          },
          { idempotencyKey: logicalResumeId }
        );
      } catch (err) {
        // A concurrent call with the same key reached the mailbox first with
        // differently encrypted bytes.
        if (keyed && isResumeIdentityConflict(err)) {
          const existing = await findKeyedResume(world, hook, keyed);
          if (existing) {
            assertSameKeyedResume(hook, keyed, existing);
            return markDeduplicated(hook, span);
          }
        }
        throw err;
      }
      const result = HookInvocationResultSchema.parse(invoked);
      if (result.status === 'rejected') {
        if (result.code === 'HOOK_NOT_FOUND')
          throw new HookNotFoundError(hook.token);
        throw new WorkflowRuntimeError(
          'Executor rejected the hook invocation input'
        );
      }
      span?.setAttributes(Attribute.HookResumeCommitted(true));
      return asLazyMetadataHook(hook) satisfies ResumedHook;
    }

    span?.setAttributes({
      ...Attribute.WorkflowName(resumeContext.workflowName),
    });

    // Link to the run-origin context from the stored trace carrier
    // (skipped when absent or invalid). Resolved before dispatch so the
    // write and the wake both sit under a span that carries it.
    const originLink = await linkToTraceCarrier(resumeContext.traceCarrier);
    if (originLink) {
      span?.addLink?.(originLink);
    }

    // The dispatch is strictly serial: the hook_received event is made
    // durable FIRST, and the workflow wake is published only after the
    // write is acknowledged. This is what lets `resumeHook()` resolving
    // mean "the resume survives anything that happens next" — a disposal
    // or run completion racing the queue delivery cannot erase a committed
    // event, and the wake itself carries no payload, so nothing rides on
    // the message but the trigger.
    //
    // Backend dedup is attested when EITHER the live server attests it
    // fresh on this by-token hook (world-vercel: response-only, recomputed
    // every read, so rollback/kill-switch take effect immediately) OR the
    // static world capability is set (world-local: adapter + backend ship
    // together). When attested, the write carries a per-call resumeId +
    // payload digest so transport-level retries of the SAME write converge
    // on exactly one committed event via the backend's (runId, resumeId)
    // constraint. Without it the write is a plain single-shot create,
    // exactly as before dedup existed.
    const canClaimResume =
      backendDedupSupported &&
      !v1Compat &&
      dehydratedPayload instanceof Uint8Array;
    if (keyed && !canClaimResume) {
      throw keyWithoutDedupError(hook.token);
    }

    span?.setAttributes({
      'workflow.hook.resume_strategy': 'sequential',
      'workflow.hook.resume_route': routeState.resolvedFallback
        ? 'resolved_fallback'
        : resolvedHandle && canClaimResume
          ? 'resolved'
          : 'lookup',
    });

    const resumeId = canClaimResume ? logicalResumeId : undefined;
    const payloadDigest = canClaimResume
      ? await computeResumePayloadDigest(dehydratedPayload)
      : undefined;
    if (resumeId) {
      span?.setAttributes({ 'workflow.hook.resume_id': resumeId });
    }

    // Re-key any "hook can no longer be received" rejection to
    // HookNotFoundError(hook.token) so `.token` matches the historical
    // contract. The specific error depends on the World:
    //   - a genuinely missing hook maps to HookNotFoundError (keyed on
    //     the event correlationId / hook ID);
    //   - a terminal run on Vercel rejects hook_received with 404, which
    //     world-vercel maps to HookNotFoundError;
    //   - a terminal run on world-local / world-postgres rejects with
    //     RunExpiredError.
    //
    // An EntityConflictError (HTTP 409) is deliberately NOT re-keyed,
    // breaking with the historical mapping: every 409 the backend emits
    // on this write today is TRANSIENT — a slot conflict that escaped the
    // server's own retry budget under contention, or a resume-claim race
    // mid-resolution — and its transaction committed nothing. Re-keying
    // it to HookNotFoundError told the caller (and a webhook sender, via
    // 404) that a retryable failure was permanent, silently dropping the
    // resume. It now surfaces as-is: retryable, with nothing committed.
    // (A 422 resumeId-reuse error likewise passes through unmapped — it
    // means the caller replayed a resumeId with a different payload, and
    // hiding that behind "not found" would mask the bug.)
    const isHookGoneError = (err: unknown): boolean =>
      HookNotFoundError.is(err) || RunExpiredError.is(err);
    // A spec 9 run's backend keys the payload ref by workflow name. Sending
    // it lets the backend skip the run-stamp read it would otherwise make
    // just for that name, one storage round trip on every resume; a backend
    // that does not use it ignores it. Older runs keep their exact write.
    const workflowNameForRefKey =
      !v1Compat &&
      (resumeContext.runSpecVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
        ? { workflowName: resumeContext.workflowName }
        : {};
    const write = (claim: boolean, resolved: boolean) =>
      world.events.create(
        hook.runId,
        {
          eventType: 'hook_received',
          specVersion: specVersionForRunWrite(resumeContext.runSpecVersion),
          correlationId: hook.hookId,
          eventData: {
            ...(v1Compat ? {} : { token: hook.token }),
            ...workflowNameForRefKey,
            payload: dehydratedPayload,
          },
        },
        {
          v1Compat,
          inBand: false,
          ...(claim && resumeId && payloadDigest
            ? { resumeId, resumePayloadDigest: payloadDigest }
            : {}),
          ...(resolved ? { requireHookResumeDedup: true } : {}),
        }
      );
    // The event this resume committed, named on its wake (`wakeEventId`).
    let committedEventId: string | undefined;
    try {
      committedEventId = (
        await write(canClaimResume, resolvedHandle && canClaimResume)
      )?.event?.eventId;
    } catch (err) {
      // Concurrent calls with the same key share a resumeId but not their
      // bytes (each encryption draws a fresh nonce), so all but the first
      // are refused as a resumeId reuse. The first one's event answers them.
      if (keyed && isResumeIdentityConflict(err)) {
        const existing = await findKeyedResume(world, hook, keyed);
        if (existing) {
          assertSameKeyedResume(hook, keyed, existing);
          await publishResumeWake(
            world,
            span,
            hook,
            resumeContext,
            existing.eventId,
            keyed.resumeId,
            resumeRequestedAtMs
          );
          return markDeduplicated(hook, span);
        }
      }
      // Only explicit pre-write refusals permit another delivery attempt.
      // Transport errors, timeouts, and lost responses may follow a commit.
      // The adapter preserves retry history even when the final answer is a
      // refusal: an earlier send may already have committed. Do not look up,
      // redirect, or fall back to a claim-less write in that case.
      if (
        WorkflowWorldError.is(err) &&
        err.code === 'HOOK_RESUME_RETRY_REFUSED'
      ) {
        throw err;
      }
      const refusalStatus = HookNotFoundError.is(err)
        ? 404
        : WorkflowWorldError.is(err) &&
            (err.status === 400 || err.status === 404)
          ? err.status
          : undefined;
      if (resolvedHandle && canClaimResume && refusalStatus !== undefined) {
        routeState.resolvedFallback = true;
        span?.setAttributes({
          'workflow.hook.resume_route': 'resolved_fallback',
          'workflow.hook.resolved_refusal_status': refusalStatus,
        });
        let fresh: ResumableHook;
        try {
          fresh = await lookupByToken(world, hook.token, span, redirected);
        } catch (lookupError) {
          if (HookNotFoundError.is(lookupError))
            notFoundReasons.set(lookupError, 'lookup');
          throw lookupError;
        }
        if (fresh.hookId !== hook.hookId || fresh.runId !== hook.runId) {
          if (fresh.claimedFrom?.hookId === hook.hookId) {
            throw new HookForceClaimedError(
              hook.token,
              fresh.runId,
              fresh.hookId
            );
          }
          const gone = new HookNotFoundError(hook.token);
          notFoundReasons.set(gone, 'lookup');
          throw gone;
        }
        // A hook's run and encoding context are immutable. Keep the serialized
        // payload (which may have consumed a Request body) for this same hook.
        // If a stale descriptor had different encoding metadata, re-encode with
        // the fresh context instead. This path never re-enters the resolved route.
        const fields = [
          'deploymentId',
          'workflowName',
          'runSpecVersion',
          'workflowCoreVersion',
          'nodeVersion',
          'encryptionPublicKey',
        ] as const;
        if (
          !fresh.resumeContext ||
          fields.some(
            (field) => fresh.resumeContext?.[field] !== resumeContext[field]
          )
        ) {
          if (payload instanceof Request && payload.bodyUsed) {
            throw new WorkflowRuntimeError(
              'Hook delivery was refused before writing, but its encoding context changed after the request body was consumed; retry the request',
              { cause: err }
            );
          }
          return resumeHookAttempt(
            world,
            span,
            fresh,
            payload,
            undefined,
            true,
            resumeRequestedAtMs,
            logicalResumeId,
            webhookOnly,
            redirected,
            routeState,
            keyedInput
          );
        }
        hook = fresh;
        const freshDedup =
          (fresh.resumeCapabilities?.hookResumeDedupVersion ?? 0) >=
            HOOK_RESUME_DEDUP_VERSION ||
          world.capabilities?.hookResumeDedup === true;
        if (keyed && !freshDedup) {
          throw keyWithoutDedupError(hook.token, err);
        }
        try {
          committedEventId = (await write(freshDedup, false))?.event?.eventId;
        } catch (fallbackError) {
          if (isHookGoneError(fallbackError))
            throw new HookNotFoundError(hook.token);
          throw fallbackError;
        }
      } else {
        if (HookForceClaimedError.is(err)) throw err;
        if (isHookGoneError(err)) throw new HookNotFoundError(hook.token);
        throw err;
      }
    }
    await publishResumeWake(
      world,
      span,
      hook,
      resumeContext,
      committedEventId,
      resumeId,
      resumeRequestedAtMs
    );

    return asLazyMetadataHook(hook) satisfies ResumedHook;
  } catch (err) {
    span?.setAttributes({
      ...Attribute.HookToken(
        typeof tokenOrHook === 'string' ? tokenOrHook : tokenOrHook.token
      ),
      ...Attribute.HookFound(false),
    });
    throw err;
  }
}

/**
 * Resumes a webhook by sending a {@link https://developer.mozilla.org/en-US/docs/Web/API/Request | Request}
 * object to a hook identified by its token.
 *
 * This function is called externally (e.g., from an API route or server action)
 * to send a request to a webhook and resume the associated workflow run.
 *
 * @param token - The unique token identifying the hook
 * @param request - The request to send to the hook
 * @returns Promise resolving to the response
 * @throws Error if the hook is not found or if there's an error during the process
 *
 * @example
 *
 * ```ts
 * // In an API route
 * import { resumeWebhook } from '@workflow/core/runtime';
 *
 * export async function POST(request: Request) {
 *   const url = new URL(request.url);
 *   const token = url.searchParams.get('token');
 *
 *   if (!token) {
 *     return new Response('Missing token', { status: 400 });
 *   }
 *
 *   try {
 *     const response = await resumeWebhook(token, request);
 *     return response;
 *   } catch (error) {
 *     return new Response('Webhook not found', { status: 404 });
 *   }
 * }
 * ```
 */
export async function resumeWebhook(
  token: string,
  request: Request
): Promise<Response> {
  // T0 of the hook-resume TTR window. Everything below (the by-token lookup,
  // the run-key resolution it may trigger, and the `respondWith` setup) is
  // real producer-side latency on this path, so the window has to open here
  // and not inside `resumeHookImpl`; otherwise webhook resumes would report a
  // systematically shorter total than `resumeHook` ones into the same metric.
  const resumeRequestedAtMs = Date.now();
  const world = await getWorldLazy();
  const { hook, metadataEncryptionKey } = withLazyMetadata(
    await world.hooks.getByToken(token)
  );

  // Only webhooks can be resumed via the public endpoint.
  // If the hook was created via createHook() (isWebhook !== true),
  // throw the same "not found" error the world would throw for a missing
  // token. This prevents leaking that the token is valid.
  if (hook.isWebhook === false) {
    throw new HookNotFoundError(token);
  }

  // `respondWith` lives in the hook's metadata, so this is the one resume path
  // that has to read it. Only a webhook that actually stored metadata pays for
  // the hydration: the common default webhook — createWebhook() with no
  // `respondWith` — stores none, so this resolves `undefined` with no ~350ms
  // `run-key` API round trip, and hands `resumeHook` no key, leaving it free to
  // seal the payload to the run's published public key instead.
  const metadata = await hook.metadata;

  let response: Response | undefined;
  let responseReadable: ReadableStream<Response> | undefined;
  if (metadata && typeof metadata === 'object' && 'respondWith' in metadata) {
    if (metadata.respondWith === 'manual') {
      const { readable, writable } = new TransformStream<Response, Response>();
      responseReadable = readable;

      // The request instance includes the writable stream which will be used
      // to write the response to the client from within the workflow run
      (request as any)[WEBHOOK_RESPONSE_WRITABLE] = writable;
    } else if (metadata.respondWith instanceof Response) {
      response = metadata.respondWith;
    } else {
      throw new WorkflowRuntimeError(
        `Invalid \`respondWith\` value: ${metadata.respondWith}`,
        { slug: ERROR_SLUGS.WEBHOOK_INVALID_RESPOND_WITH_VALUE }
      );
    }
  } else {
    // No `respondWith` value implies the default behavior of returning a 202
    response = new Response(null, { status: 202 });
  }

  // `hook` was just fetched by token above, so its response-only
  // `resumeCapabilities` reflects the live backend. Call the internal
  // implementation with the fresh attestation so the write's idempotency claim
  // stays available without a second GET. (The public `resumeHook` never sets
  // this, so a caller cannot forge it.)
  //
  // Reuse whatever key the metadata hydration above resolved (`undefined` when
  // it resolved none) so a metadata-bearing webhook resolves the run key
  // exactly once end to end.
  await resumeHookImpl(
    hook,
    request,
    metadataEncryptionKey(),
    true,
    resumeRequestedAtMs,
    true
  );

  if (responseReadable) {
    // Wait for the readable stream to emit one chunk,
    // which is the `Response` object
    const reader = responseReadable.getReader();
    const chunk = await reader.read();
    if (chunk.value) {
      response = chunk.value;
    }
    reader.cancel();
  }

  if (!response) {
    throw new WorkflowRuntimeError('Workflow run did not send a response', {
      slug: ERROR_SLUGS.WEBHOOK_RESPONSE_NOT_SENT,
    });
  }

  return response;
}
