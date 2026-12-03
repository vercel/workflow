import type { Span } from '@opentelemetry/api';
import {
  DynamicWorkflowsNotEnabledError,
  EntityConflictError,
  HookConflictError,
  InBandSupersededError,
  RUN_ERROR_CODES,
  RunExpiredError,
  START_HOOK_ADMISSION_DISABLED,
  START_HOOK_ADMISSION_REJECTED,
  WorkflowRuntimeError,
  WorkflowStartError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  globalSingleton,
  type PromiseWithResolvers,
  parseDurationToDate,
  withResolvers,
} from '@workflow/utils';
import { workflowDisplayName } from '@workflow/utils/parse-name';
import type {
  QueueOptions,
  QueueResult,
  RunRetention,
  StartHook,
  WorkflowInvokePayload,
  WorkflowRunStatus,
  World,
} from '@workflow/world';
import {
  HOOK_RESUME_INPUT_VERSION,
  isLegacySpecVersion,
  PARENT_RUN_ID_ATTRIBUTE,
  RETENTION_ATTRIBUTE,
  ROOT_RUN_ID_ATTRIBUTE,
  resolveQueueNamespace,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_ATTRIBUTES,
  SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT,
  SPEC_VERSION_SUPPORTS_COMPRESSION,
  SPEC_VERSION_SUPPORTS_EVENT_SOURCING,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
  workflowRunIdSchema,
} from '@workflow/world';
import type { StringValue } from 'ms';
import { monotonicFactory } from 'ulid';
import { normalizeAttributeChanges } from '../attribute-changes.js';
import {
  getCompressionMode,
  getCurrentNodeVersion,
  getRunCapabilities,
} from '../capabilities.js';
import { isRetryableWorldError } from '../classify-error.js';
import { importKey } from '../encryption.js';
import { runtimeLogger } from '../logger.js';
import {
  minRetentionOptionName,
  resolveMinRetention,
} from '../min-retention-option.js';
import type { Serializable } from '../schemas.js';
import {
  bytesToBase64,
  decodeRunPublicKey,
  deriveRunKeyPair,
} from '../sealed-box.js';
import type { CompressionMode } from '../serialization/compression.js';
import {
  dehydrateDynamicWorkflowCode,
  dehydrateStepArguments,
  dehydrateWorkflowArguments,
  type PayloadKey,
  sealTo,
} from '../serialization.js';
import { contextStorage } from '../step/context-storage.js';
import * as Attribute from '../telemetry/semantic-conventions.js';
import { serializeTraceCarrier, trace } from '../telemetry.js';
import { version as workflowCoreVersion } from '../version.js';
import {
  CHILD_RUN_COMPLETION_CONTEXT_KEY,
  CHILD_RUN_COMPLETION_VERSION,
} from './child-run-completion.js';
import { isChildRunCompletionHookEnabled } from './child-run-completion-notify.js';
import { isDynamicWorkflowsEnabled } from './constants.js';
import {
  compileDynamicWorkflow,
  DYNAMIC_WORKFLOW_CODE_INLINE_MAX_BYTES,
  type DynamicStartOptions,
  type DynamicWorkflowMetadata,
  dynamicStartRefusal,
  dynamicStartRefusalFrom,
} from './dynamic-workflow.js';
import { getWorldLazy } from './get-world-lazy.js';
import {
  getWorkflowQueueName,
  type HealthCheckResult,
  healthCheck,
} from './helpers.js';
import {
  decideInline,
  type InlineRunCreation,
  inlineGate,
  loadInlineEntry,
  recordInlineGate,
  sendOrchestratorMessage,
  skipsRunCreated,
} from './inline-orchestrator.js';
import { Run } from './run.js';
import { OrchestratorSupersededError } from './spec9/orchestrator-superseded-error.js';
import { wakePendingStartHookHolder } from './start-hook-holder.js';
import {
  getSnapshotThresholdForStart,
  resolveWorkflowVmForStart,
  type WorkflowVmMode,
} from './vm-mode.js';
import { safeWaitUntil, waitedUntil } from './wait-until.js';
import {
  assertWorldSupportsInBandFence,
  assertWorldSupportsRateLimits,
  assertWorldSupportsRuntimeProtocol,
} from './world-compatibility.js';

/**
 * Timeout for the first cross-deployment capability probe to a deployment.
 * `healthCheck()` returns as soon as the target answers, so this budget is
 * only spent in full on a miss. It is generous because the probe is no
 * longer just an optimization: it carries the target's spec version, which
 * the run is stamped with (see `resolveCrossDeploymentSpecVersion`), and a
 * healthy target that is merely cold must not fall through to a guess.
 * Matches the budget `wf inspect` replay uses for the same probe.
 *
 * Only the first start to a deployment can pay it (see
 * `crossDeploymentProbeCache`): an answer is reused, and for
 * `CROSS_DEPLOYMENT_PROBE_MISS_TTL_MS` after a miss later probes to that
 * deployment get `CROSS_DEPLOYMENT_PROBE_RETRY_TIMEOUT_MS`.
 */
const CROSS_DEPLOYMENT_CAPABILITY_PROBE_TIMEOUT_MS = 10_000;

/**
 * Probe budget for a deployment that already missed a probe in this process.
 * A target that predates the health check never answers, so without this
 * every start to it would wait the full first-probe budget.
 */
const CROSS_DEPLOYMENT_PROBE_RETRY_TIMEOUT_MS = 2_000;

/**
 * How long a probe result is reused for. A Vercel deployment is immutable
 * (its code, and the env that decides the spec version it mints), so an
 * answer cannot go stale there; the bound is for Worlds whose deployment ids
 * can be reused by a restarted process with different code.
 */
const CROSS_DEPLOYMENT_PROBE_CACHE_TTL_MS = 10 * 60_000;

/**
 * How long a miss keeps a deployment on the short retry budget, counted from
 * the first miss. Repeated misses do not extend it, so a target that is only
 * slow to answer when cold (longer than the retry budget) gets the full
 * first-probe budget again once this passes, instead of being stamped with
 * the fallback version for as long as starts keep arriving.
 */
const CROSS_DEPLOYMENT_PROBE_MISS_TTL_MS = 60_000;

/** Upper bound on cached deployments, oldest evicted first. */
const CROSS_DEPLOYMENT_PROBE_CACHE_MAX_ENTRIES = 256;

/**
 * Wire encoding of `retention: 0`. Attribute values are strings, and the
 * `$retention` value is a duration written as a decimal integer — so zero
 * travels as `'0'`, not as the name of a mode.
 */
const RETENTION_ZERO_ATTRIBUTE_VALUE = '0';

/**
 * Where a run's stamped spec version came from, recorded on the `start()`
 * span so "why is this run on spec N?" is answerable without reading code.
 */
export type SpecVersionSource =
  | 'same-deployment'
  | 'explicit'
  | 'probe'
  | 'probe-unversioned'
  | 'probe-malformed'
  | 'probe-miss'
  | 'no-probe-channel';

/**
 * The spec version to stamp on a run that another deployment will execute.
 *
 * A run's spec version is a promise about the runtime that reads and writes
 * its event log, and for a cross-deployment start that is the target, not
 * this caller. The capability probe runs inside the target and reports the
 * version the target itself mints (which already honours the target's own
 * `WORKFLOW_SPEC_VERSION` setting), so that is the
 * answer, capped at what this caller's World mints: the caller writes
 * `run_created` and the arguments, and must never stamp a version it could
 * not have written itself. A spec 10 run therefore needs both the caller and
 * the target to mint spec 10 (the default on a World with the in-band fence
 * and rate limits), and `WORKFLOW_SPEC_VERSION=8` on either side makes the
 * run spec 8.
 *
 * When the target does not report a usable version:
 *
 * - a plain-text reply predates the versioned JSON health response, which
 *   arrived with spec 3 (CBOR queue transport), so it is stamped as
 *   event-sourced: such a target cannot read a CBOR `runInput`.
 * - a JSON reply without a usable `specVersion` still proves the target is
 *   at spec 3 or later, so it is stamped with CBOR queue transport rather
 *   than losing it (and resilient start with it) to a malformed field.
 * - a probe that times out, or no probe channel at all, is a guess.
 *   `SPEC_VERSION_SUPPORTS_SLOT_IDENTITY` is the lowest version a v5 runtime
 *   can execute on the Vercel World (it requires slot event ids), so it is
 *   the only floor that keeps same-major targets working. It is NOT safe for
 *   an older-major target such as `stable` (spec 3): that target rejects the
 *   run when it picks it up. No single floor serves both, which is why the
 *   probe budget is generous; the miss is logged and recorded on the span.
 *
 * Once executors attest their version on `run_started` and the backend
 * raises a run to it (vercel/workflow#4366), a
 * v5 target heals an under-stamped run, and this miss floor may drop, but
 * only once the raise is enabled on the whole server fleet AND every v5
 * target a caller can reach attests its version (a published beta that does
 * not would be stamped below slot identity and fail). Even then a floor
 * below `SPEC_VERSION_SUPPORTS_ATTRIBUTES` would refuse `attributes` on every
 * miss. Tracked in vercel/workflow#4401.
 *
 * Exported for tests.
 */
export function resolveCrossDeploymentSpecVersion(
  probe:
    | Pick<HealthCheckResult, 'healthy' | 'specVersion' | 'format'>
    | undefined,
  callerSpecVersion: number
): { specVersion: number; source: SpecVersionSource } {
  let target: number;
  let source: SpecVersionSource;
  if (
    typeof probe?.specVersion === 'number' &&
    Number.isInteger(probe.specVersion) &&
    probe.specVersion >= 1
  ) {
    target = probe.specVersion;
    source = 'probe';
  } else if (probe?.format === 'json') {
    target = SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT;
    source = 'probe-malformed';
  } else if (probe?.healthy) {
    target = SPEC_VERSION_SUPPORTS_EVENT_SOURCING;
    source = 'probe-unversioned';
  } else {
    target = SPEC_VERSION_SUPPORTS_SLOT_IDENTITY;
    source = probe ? 'probe-miss' : 'no-probe-channel';
  }
  return { specVersion: Math.min(target, callerSpecVersion), source };
}

/** ULID generator for client-side runId generation */
const ulid = monotonicFactory();

/**
 * Cross-run lineage for a run being started from inside another run.
 *
 * The ambient step context carries the parent run id and the root of its
 * lineage; the runtime fills both from the run it already has loaded, so this
 * is a pure context read with no I/O. The new run records `$parentRunId` (the
 * edge) and inherits the parent's `$rootRunId` (the parent itself when it is a
 * root), so a daisy chain or fan-out of any depth groups under one root id.
 * Returns `undefined` for a top-level `start()`, which has no context, so
 * standalone runs carry no lineage.
 */
function resolveLineageAttributes(): Record<string, string> | undefined {
  const store = contextStorage.getStore();
  const parentRunId = store?.workflowMetadata?.workflowRunId;
  if (!parentRunId) return undefined;

  return {
    [ROOT_RUN_ID_ATTRIBUTE]: store.rootRunId ?? parentRunId,
    [PARENT_RUN_ID_ATTRIBUTE]: parentRunId,
  };
}

/**
 * The run that would await this start's child through the child-run
 * completion hook: the workflow run whose code (or step) is calling
 * `start()`. `undefined` for a top-level `start()`, or when the hook is
 * switched off with `WORKFLOW_CHILD_RUN_COMPLETION_HOOK=0`.
 */
function resolveCompletionParentRunId(): string | undefined {
  if (!isChildRunCompletionHookEnabled()) return undefined;
  return contextStorage.getStore()?.workflowMetadata?.workflowRunId;
}

// `deploymentId: 'latest'` is a no-op in Worlds without atomic deployments.
// The warning that explains this only needs to fire once per process: a
// workflow that hardcodes 'latest' for its Vercel deployment would otherwise
// log it on every local/Postgres run, flooding tight dev loops.
// On `globalThis` (see `globalSingleton`) so "once per process" is not once
// per bundler layer.
const latestNoOpWarning = globalSingleton(
  '@workflow/core//latestNoOpWarning',
  1,
  () => ({ warned: false })
);

/**
 * Reset the `deploymentId: 'latest'` no-op warn-once guard. Test-only,
 * exported so unit tests can exercise the warn path across `start()` calls.
 *
 * @internal
 */
export function _resetLatestNoOpWarnForTests(): void {
  latestNoOpWarning.warned = false;
}

// A missed cross-deployment probe stamps the run with a guessed spec version
// for its whole life, so say so, but once per process: a target that never
// answers (e.g. one predating the health check) would otherwise log on
// every `start()`. The span attributes record every occurrence.
const probeMissWarning = globalSingleton(
  '@workflow/core//crossDeploymentProbeMissWarning',
  1,
  () => ({ warned: false })
);

/**
 * Reset the cross-deployment probe-miss warn-once guard. Test-only.
 *
 * @internal
 */
export function _resetProbeMissWarnForTests(): void {
  probeMissWarning.warned = false;
}

type CrossDeploymentProbeCacheEntry = {
  at: number;
  /** The last answer from the deployment, or undefined after a miss. */
  probe: HealthCheckResult | undefined;
};

/**
 * Per-process record of what each target deployment answered, so only the
 * first cross-deployment start to a deployment waits on its probe. What the
 * probe reports (spec version, core version, hook-resume version) is fixed
 * for a deployment, so an answer is reused outright. That skips the probe,
 * and the run's public key it would have carried is fetched by the regular
 * key lookup instead. A miss is remembered too, so later probes to that
 * deployment get the short retry budget.
 *
 * Keyed by World (a World instance scopes the deployments it can see), then
 * by deployment and queue namespace.
 */
const crossDeploymentProbeCache = globalSingleton(
  '@workflow/core//crossDeploymentProbeCache',
  1,
  () => new WeakMap<World, Map<string, CrossDeploymentProbeCacheEntry>>()
);

async function probeCrossDeployment(
  world: World,
  options: { deploymentId: string; runId: string; namespace?: string }
): Promise<{ probe: HealthCheckResult | undefined; cached: boolean }> {
  let byDeployment = crossDeploymentProbeCache.get(world);
  if (!byDeployment) {
    byDeployment = new Map();
    crossDeploymentProbeCache.set(world, byDeployment);
  }
  const key = `${options.namespace ?? ''}\0${options.deploymentId}`;
  const now = Date.now();
  const entry = byDeployment.get(key);
  if (
    entry?.probe !== undefined &&
    now - entry.at < CROSS_DEPLOYMENT_PROBE_CACHE_TTL_MS
  ) {
    return { probe: entry.probe, cached: true };
  }
  const recentMiss =
    entry !== undefined &&
    entry.probe === undefined &&
    now - entry.at < CROSS_DEPLOYMENT_PROBE_MISS_TTL_MS;

  const probe = await healthCheck(world, {
    deploymentId: options.deploymentId,
    runId: options.runId,
    timeout: recentMiss
      ? CROSS_DEPLOYMENT_PROBE_RETRY_TIMEOUT_MS
      : CROSS_DEPLOYMENT_CAPABILITY_PROBE_TIMEOUT_MS,
    namespace: options.namespace,
  }).catch(() => undefined);

  const answered = probe?.format !== undefined;
  byDeployment.delete(key);
  byDeployment.set(key, {
    // A repeated miss keeps the first miss's time, so the short budget ends
    // `CROSS_DEPLOYMENT_PROBE_MISS_TTL_MS` after it.
    at: !answered && recentMiss ? entry.at : Date.now(),
    // The run public key is per run, so it is never reused.
    probe: answered ? { ...probe, encryptionPublicKey: undefined } : undefined,
  });
  if (byDeployment.size > CROSS_DEPLOYMENT_PROBE_CACHE_MAX_ENTRIES) {
    const oldest = byDeployment.keys().next().value;
    if (oldest !== undefined) byDeployment.delete(oldest);
  }
  return { probe, cached: false };
}

/**
 * `start(workflow, args, { hook })`: the run's start Hook. The World creates
 * this Hook in the same step that admits the run, so at most one run holds
 * the token, and the Hook can be looked up (`getHookByToken()`) and resumed
 * (`resumeHook()`) as soon as `start()` returns, before the run has started.
 * Payloads resumed before the workflow opens the Hook wait for it and are
 * delivered in order.
 *
 * Inside the run, `createHook({ token })` with the same token opens this
 * Hook; it writes nothing. The Hook then follows the ordinary Hook lifecycle,
 * exactly like one the run created with
 * `createHook({ token, minRetention })`: disposing it releases
 * the token at once (so open it with `const` to keep the token for the whole
 * run), and without a retention the run's end releases it too.
 */
export interface StartHookOptions {
  /**
   * The Hook token for the run. Non-empty. Another run that holds the token,
   * whether through its own `start({ hook })` or a `createHook()`, makes this
   * start throw `HookConflictError` naming it.
   */
  token: string;

  /**
   * Keep the token unavailable for at least this long, even after the run
   * ends. Accepts the same duration string, millisecond number, or absolute
   * `Date` as `sleep()` and `createHook({ minRetention })`. A duration starts
   * when `start()` is called. Without it, the token is released when the run
   * ends. Disposing the Hook releases the token at once either way.
   */
  minRetention?: StringValue | Date | number;

  /**
   * @deprecated Use `minRetention`. Kept as an alias; passing both with
   * different values throws.
   */
  experimental_minRetention?: StringValue | Date | number;

  /**
   * Data stored with the Hook, with the same semantics and serialization as
   * `createHook({ metadata })`, so `getHookByToken()` returns it.
   */
  metadata?: unknown;
}

/**
 * Resolves `start({ hook })` and its deprecated alias `experimental_hook`.
 * Both may be passed only when they are the same object. Exported for tests.
 */
export function resolveStartHookOption(opts: {
  hook?: StartHookOptions;
  experimental_hook?: StartHookOptions;
}): StartHookOptions | undefined {
  const { hook, experimental_hook } = opts;
  if (
    hook !== undefined &&
    experimental_hook !== undefined &&
    hook !== experimental_hook
  ) {
    throw new WorkflowRuntimeError(
      '`start()` was called with both `hook` and `experimental_hook`. `experimental_hook` is a deprecated alias for `hook`; pass only `hook`.'
    );
  }
  return hook ?? experimental_hook;
}

/**
 * Validates and resolves `start({ hook })` before anything is written. The
 * metadata is applied later, once the run's key is known. Exported for
 * tests.
 */
export function normalizeStartHook(options: StartHookOptions): StartHook {
  if (typeof options?.token !== 'string' || options.token.length === 0) {
    throw new WorkflowRuntimeError(
      'start({ hook }) requires hook.token to be a non-empty string.'
    );
  }
  let minRetention: StringValue | Date | number | undefined;
  try {
    minRetention = resolveMinRetention(options, 'start({ hook })');
  } catch (error) {
    throw new WorkflowRuntimeError((error as Error).message);
  }
  if (minRetention === undefined || minRetention === 0) {
    return { token: options.token };
  }
  const tokenRetentionUntil = parseDurationToDate(minRetention);
  if (
    !Number.isFinite(tokenRetentionUntil.getTime()) ||
    tokenRetentionUntil.getTime() <= Date.now()
  ) {
    throw new WorkflowRuntimeError(
      `start({ hook }) requires hook.${minRetentionOptionName(options)} to resolve to a future time.`
    );
  }
  return { token: options.token, tokenRetentionUntil };
}

type StartHookOutcome = 'accepted' | 'rejected' | 'uncertain' | 'failed';

/** What `workflow.start_hook.error_code` records for `error`. */
function startHookErrorCode(error: unknown): string {
  if (WorkflowStartError.is(error)) return `WorkflowStartError:${error.stage}`;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The World's rejection reason on `error`, or on the cause of a
 * `WorkflowStartError` (the kill switch's `disabled` ends there).
 */
function startHookRejectionReason(error: unknown): string | undefined {
  const answer = WorkflowStartError.is(error) ? error.cause : error;
  return WorkflowWorldError.is(answer) && typeof answer.reason === 'string'
    ? answer.reason
    : undefined;
}

/**
 * A deterministic refusal to use `start({ hook })` against a World (or target
 * deployment) that cannot admit it, or a World answer that broke the
 * admission contract. Nothing was published.
 */
function startHookContractError(message: string): WorkflowWorldError {
  return new WorkflowWorldError(`${message} No run was created.`, {
    code: RUN_ERROR_CODES.WORLD_CONTRACT_ERROR,
  });
}

/**
 * A cross-deployment `start({ hook })` relies on the TARGET's runtime and
 * World too: its queue consumer admits the queued copy. Its capability probe
 * is the only evidence, so:
 *
 * - a probe that answered and does not advertise the capability (or Hook
 *   retention, when a retention is set) is a deterministic refusal;
 * - a probe that did not answer proves nothing either way. Nothing has been
 *   published yet, so this is a plain retryable failure, not an uncertain
 *   start.
 */
function assertTargetAdmitsStartHook(
  startHook: StartHook,
  deploymentId: string,
  probe: HealthCheckResult | undefined
): void {
  if (probe?.format === undefined) {
    throw new WorkflowWorldError(
      `start({ hook }) could not verify that the target deployment (${deploymentId}) supports atomic start Hooks: it did not answer the capability probe${
        probe?.error ? ` (${probe.error})` : ''
      }. No run was created; retry the start.`,
      { code: 'TIMEOUT' }
    );
  }
  if (probe.capabilities?.atomicStartHook?.active !== true) {
    throw startHookContractError(
      `start({ hook }) requires the target deployment (${deploymentId}) to support atomic start Hooks, and it does not.`
    );
  }
  if (
    startHook.tokenRetentionUntil !== undefined &&
    probe.capabilities.hookRetention?.active !== true
  ) {
    throw startHookContractError(
      `start({ hook: { minRetention } }) requires the target deployment (${deploymentId}) to support Hook retention, and it does not.`
    );
  }
}

/**
 * Backoff between the re-posts with which `start({ hook })` confirms an
 * uncertain admission before throwing `WorkflowStartError`. The decision
 * replays, so re-posting the same candidate is free and learns it. Giving up
 * at the first uncertain answer would leave a streamed owner that was in fact
 * admitted waiting on input nothing will send, and would send a caller (a
 * step's retry, with a new run ID) into a conflict naming its own run.
 */
export const START_HOOK_CONFIRM_DELAYS_MS: readonly number[] = [100, 300, 900];

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Inside a workflow, `start()` is a step, and a step retries every error that
 * is not fatal. A start Hook's deterministic answers (a refusal naming the
 * owner, a permanent rejection, a contract error) cannot change on a retry,
 * so they are marked fatal there and reach the workflow on the first attempt
 * with their own type intact. `WorkflowStartError` is left retryable: a retry
 * with the same token is safe, and either becomes the owner or is refused
 * naming it.
 */
function finalInStep<E>(error: E): E {
  if (
    contextStorage.getStore()?.workflowMetadata !== undefined &&
    error instanceof Error
  ) {
    Object.defineProperty(error, 'fatal', {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return error;
}

/** Whether a World error is a deterministic answer rather than an outage. */
function isPermanentWorldError(error: unknown): error is WorkflowWorldError {
  return WorkflowWorldError.is(error) && !isRetryableWorldError(error);
}

export interface StartOptionsBase {
  /**
   * Create a Hook with this token atomically with the run's admission,
   * making the start idempotent on that token. If another run holds the
   * token, `start()` throws `HookConflictError` with `conflictingRunId`, and
   * the duplicate never becomes a run: no run is created and none of its
   * code executes.
   *
   * The Hook exists as soon as `start()` returns: `resumeHook(token)` reaches
   * the run at once, and the payloads wait until the workflow opens the Hook
   * with `createHook({ token })`. When `start()` cannot confirm whether the
   * candidate was queued or admitted it throws `WorkflowStartError`; retrying
   * with the same token can never admit a second owner.
   *
   * Requires a World that supports atomic start Hooks (and, with a
   * retention, Hook retention). Not supported for dynamic workflows.
   */
  hook?: StartHookOptions;

  /**
   * @deprecated Use `hook`. Kept as an alias; passing both with different
   * objects throws.
   */
  experimental_hook?: StartHookOptions;

  /**
   * The world to use for the workflow run creation,
   * by default the world is inferred from the environment variables.
   */
  world?: World;

  /**
   * The spec version to use for the workflow run. Defaults to the spec
   * version of the deployment that will execute the run: the configured
   * World's for a same-deployment start, and for a cross-deployment start
   * (`deploymentId` naming another deployment) the version the target
   * reports on its capability probe, capped at the configured World's.
   */
  specVersion?: number;

  /**
   * Optional region identifier for the new run. Currently consumed only
   * by `@workflow/world-vercel`, which embeds the region into the tagged
   * run ID and routes the initial workflow message to the matching
   * regional queue. When omitted, the world falls back to its own
   * default (for `world-vercel`: the `VERCEL_REGION` environment
   * variable, then the server-side default region `iad1`; a concrete,
   * routable region is always chosen).
   *
   * Worlds without a regional dimension ignore this field.
   */
  region?: string;

  /**
   * Plaintext attributes to seed on the run as it is created.
   *
   * Available for native-attributes runs (spec version 4 and later).
   */
  attributes?: Record<string, string>;

  /**
   * Permit reserved `$`-prefixed keys in `attributes`. The `$` namespace
   * is reserved for framework/library code built on top of the workflow
   * SDK (telemetry, agent metadata, platform-emitted tags, etc.); user
   * code MUST NOT write keys in it, and validation rejects them so
   * accidental collisions with tooling-owned keys can't slip through.
   *
   * Only flip this to `true` if your caller is itself a framework or
   * library that owns a `$`-prefixed sub-namespace and knows the
   * conventions of any other tools writing into it. Same semantics as
   * the `setAttributes` option of the same name.
   */
  allowReservedAttributes?: boolean;

  /**
   * Set a preference for data retention after run completion.
   *
   * **Experimental.** Both the unit and the set of accepted values are expected
   * to change.
   *
   * Worlds control the retention of user data (event payloads and stream
   * chunks), the event log, and any analytics data. Options are:
   * - `'default'`: same as omission, the World will decide. On Vercel, this
   *   is based on your team's plan.
   * - `0`: data is deleted as soon as your run completes or fails. On
   *   Vercel, user data is deleted, but metadata may persist for your plan's
   *   default retention period.
   *
   * The value is a duration, with zero being the only valid option currently.
   *
   * **Known limitation at `0`.** The purge races your own read of the run's
   * result and generally wins, so `await run.returnValue` on a
   * `experimental_retention: 0` run usually throws `RunExpiredError` rather
   * than resolving. If you need the result, return it through a channel you
   * control, e.g. a step that writes it to external storage.
   *
   * Recorded on the run as the reserved `$retention` attribute, so it
   * requires a World implementing spec version 4 or later. `'default'` is
   * not written at all, keeping it exactly equivalent to omitting the
   * option. Retention is enforced by the World: the first-party Worlds
   * (Vercel, Local, Postgres) implement it, and a World that does not
   * recognize the value keeps the data.
   */
  experimental_retention?: RunRetention;

  /**
   * Set to `false` to store the run's arguments uncompressed.
   *
   * Arguments are compressed by default when the target run can decode
   * them. The attempt costs CPU proportional to the input size and is
   * wasted on incompressible data (media, encrypted or random bytes),
   * so callers that know their inputs will not shrink can skip it.
   *
   * `true` is the default and does not force compression: a target that
   * cannot decode compressed payloads, or a process with
   * `WORKFLOW_DISABLE_COMPRESSION=1` set, still stores them uncompressed.
   * This option is the per-call counterpart of that environment variable
   * and only affects the arguments; a dynamic workflow's code is
   * compressed regardless.
   */
  compressArguments?: boolean;

  /**
   * The ID of an existing run this run is being replayed from, if any.
   *
   * Recorded on the new run's `executionContext` as `replayedFromRunId` so
   * tooling (e.g. the dashboard runs list) can show that a run originated as
   * a replay and link back to its source. Set automatically by
   * {@link recreateRunFromExisting}; there's usually no reason to pass it
   * directly.
   *
   * Must be a run ID: `wrun_` followed by a 26-char ULID. It's a foreign key
   * to the source run, so `start()` validates the exact shape and rejects
   * anything else rather than persist a lineage link that points at garbage.
   */
  replayedFromRunId?: string;
  /**
   * Queue namespace of the target deployment. Scopes the workflow queue
   * topic to `__{namespace}_wkf_workflow_*` (e.g. `'eve'`) instead of the
   * default `__wkf_workflow_*`, and is also used for the cross-deployment
   * capability probe. Falls back to `WORKFLOW_QUEUE_NAMESPACE` in the
   * calling process.
   *
   * Within a deployment the env fallback is correct. Cross-context callers
   * (e.g. the observability dashboard replaying a run) must pass the
   * TARGET deployment's namespace explicitly: the env fallback resolves in
   * the caller's process, and a run enqueued to a topic the target has no
   * consumer for is never picked up.
   */
  namespace?: string;

  /**
   * The engine that runs this run's workflow function: `'node'` (the
   * `node:vm` default) or `'quickjs'`. Step functions always run on
   * Node.js.
   *
   * Recorded on the run's `executionContext` as `workflowVm`, so the run
   * keeps this engine for its whole life, whatever `WORKFLOW_VM` the
   * deployment that executes it sets. Takes precedence over `WORKFLOW_VM`
   * in the calling process. When neither is set, the run uses the workflow
   * handler's `WORKFLOW_VM`, or `'node'`.
   *
   * Runs on `'quickjs'` also record a snapshot threshold
   * (`WORKFLOW_SNAPSHOT_THRESHOLD` in the calling process, or the default),
   * so they snapshot their VM memory and are exempt from the default
   * per-run event limit on Worlds that support it. Child runs don't
   * inherit the option: each `start()` call chooses its own engine.
   */
  runtime?: WorkflowVmMode;
}

export interface StartOptionsWithDeploymentId extends StartOptionsBase {
  /**
   * The deployment ID to use for the workflow run.
   *
   * By default, this is automatically inferred from environment variables
   * when deploying to Vercel.
   *
   * Set to `'latest'` to automatically resolve the most recent deployment
   * for the current environment (same production target or git branch).
   * This is only meaningful in worlds with atomic, immutable deployments
   * (currently Vercel). In other worlds (local dev, Postgres) there is no
   * notion of multiple deployments to resolve between, so `'latest'` has no
   * effect: a warning is logged and the run targets the current deployment.
   *
   * **Note:** When `deploymentId` is provided, the argument and return types become `unknown`
   * since there is no guarantee the types will be consistent across deployments.
   */
  deploymentId: 'latest' | (string & {});
}

export interface StartOptionsWithoutDeploymentId extends StartOptionsBase {
  deploymentId?: undefined;
}

/**
 * Options for starting a workflow run.
 */
export type StartOptions =
  | StartOptionsWithDeploymentId
  | StartOptionsWithoutDeploymentId;

export type {
  DynamicStartOptions,
  DynamicWorkflowOptions,
  DynamicWorkflowStepReference,
} from './dynamic-workflow.js';

/**
 * Dynamic starts are same-deployment only, so the process calling `start()` is
 * also the deployment that executes the run, and it must have opted in.
 *
 * A missing opt-in is the project's configuration, not an SDK failure, so
 * this refusal is a `DynamicWorkflowsNotEnabledError` (fatal, and classified
 * `USER_ERROR` if it fails a run) rather than the `WorkflowRuntimeError` the
 * other dynamic refusals use.
 */
function assertDynamicWorkflowsEnabled(): void {
  if (!isDynamicWorkflowsEnabled()) {
    throw new DynamicWorkflowsNotEnabledError(
      'Dynamic workflows are not enabled for this project, so start() did not create a run for the given workflow source.'
    );
  }
}

/**
 * Represents an imported workflow function.
 */
export type WorkflowFunction<TArgs extends unknown[], TResult> = (
  ...args: TArgs
) => Promise<TResult>;

/**
 * Represents the generated metadata of a workflow function.
 */
export type WorkflowMetadata = { workflowId: string };

/**
 * Starts a workflow run.
 *
 * @param workflow - The imported workflow function to start.
 * @param args - The arguments to pass to the workflow (optional).
 * @param options - The options for the workflow run (optional).
 * @returns The unique run ID for the newly started workflow invocation.
 */
// Overloads with deploymentId - args and return type become unknown
// Uses generics so typed workflows are assignable (avoids contravariance issues),
// but the return type and args are still unknown since the deployed version may differ.
export function start<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: unknown[],
  options: StartOptionsWithDeploymentId
): Promise<Run<unknown>>;

export function start<TResult>(
  workflow: WorkflowFunction<[], TResult> | WorkflowMetadata,
  options: StartOptionsWithDeploymentId
): Promise<Run<unknown>>;

// Overloads without deploymentId - preserve type inference
export function start<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: TArgs,
  options?: StartOptionsWithoutDeploymentId
): Promise<Run<TResult>>;

export function start<TResult>(
  workflow: WorkflowFunction<[], TResult> | WorkflowMetadata,
  options?: StartOptionsWithoutDeploymentId
): Promise<Run<TResult>>;

// Dynamic source overloads. The return type is `unknown`: the workflow's
// shape is only known to whatever produced the source, so there is nothing
// for TypeScript to infer from.
export function start(
  source: string,
  args: unknown[],
  options: DynamicStartOptions
): Promise<Run<unknown>>;

export function start(
  source: string,
  options: DynamicStartOptions
): Promise<Run<unknown>>;

// Why `start()` tolerates World storage failures while the queue is healthy,
// and what the World contract owes it: `./resilient-start.md`.
export async function start<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata | string,
  argsOrOptions?: TArgs | StartOptions | DynamicStartOptions,
  options?: StartOptions | DynamicStartOptions
) {
  'use step';
  return await waitedUntil(async () => {
    let args: Serializable[] = [];
    let opts: StartOptions | DynamicStartOptions = options ?? {};
    if (Array.isArray(argsOrOptions)) {
      args = argsOrOptions as Serializable[];
    } else if (typeof argsOrOptions === 'object' && argsOrOptions !== null) {
      opts = argsOrOptions;
    }

    // `start({ hook })`: validated before anything else, so a malformed token
    // or retention fails without I/O.
    const startHookOptions = resolveStartHookOption(opts);
    const startHook =
      startHookOptions !== undefined
        ? normalizeStartHook(startHookOptions)
        : undefined;
    if (startHook && typeof workflow === 'string') {
      // A dynamic run is created before it is published, the opposite of the
      // queue-first ordering atomic admission relies on.
      throw dynamicStartRefusal(
        'start({ hook }) is not supported for dynamic workflows, so no run was created.'
      );
    }

    // Dynamic source: compile it up front so the derived workflow id is
    // available for the span name, the queue topic, and the ref key — all of
    // which are decided before anything is written.
    let dynamicWorkflow:
      | { code: string; metadata: DynamicWorkflowMetadata }
      | undefined;
    let workflowName: string | undefined;
    if (typeof workflow === 'string') {
      const dynamicOptions = (opts as Partial<DynamicStartOptions>)
        .experimental_dynamic;
      if (!dynamicOptions) {
        throw dynamicStartRefusal(
          "'start' was given workflow source but no `experimental_dynamic` options. Pass `{ experimental_dynamic: { steps } }` to declare which registered steps the source may call."
        );
      }
      const compiled = await compileDynamicWorkflow(workflow, dynamicOptions);
      // Checked after validation (which only parses the source) and before
      // any world call, trace span, upload, or write.
      assertDynamicWorkflowsEnabled();
      workflowName = compiled.workflowName;
      dynamicWorkflow = {
        code: compiled.workflowCode,
        metadata: compiled.metadata,
      };
    } else {
      // @ts-expect-error this field is added by our client transform
      workflowName = workflow?.workflowId;
    }

    if (!workflowName) {
      throw new WorkflowRuntimeError(
        `'start' received an invalid workflow function. Ensure the Workflow SDK is configured correctly and the function includes a 'use workflow' directive.`,
        { slug: 'start-invalid-workflow-function' }
      );
    }
    // Validate the queue destination before any serialization, upload, or
    // run creation. The queue write runs beside run creation, so validating it
    // there could leave a created but unscheduled run behind.
    const queueName = getWorkflowQueueName(workflowName, opts.namespace);
    // Resolve the engine before any I/O so an invalid `runtime` option or
    // `WORKFLOW_VM` value fails without side effects.
    const workflowVm = resolveWorkflowVmForStart(opts.runtime);

    const spanName = `workflow.start ${workflowDisplayName(workflowName)}`;
    // How this `start({ hook })` ended, recorded on its span exactly once:
    // the first outcome set wins, and the catch-all below records `failed`
    // for any exit that set none.
    let startHookOutcome: StartHookOutcome | undefined;
    const recordStartHookOutcome = (
      span: Span | undefined,
      outcome: StartHookOutcome,
      extra: Record<string, unknown> = {}
    ) => {
      if (startHookOutcome !== undefined) return;
      startHookOutcome = outcome;
      span?.setAttributes({
        ...Attribute.WorkflowStartHookOutcome(outcome),
        ...extra,
      } as Record<string, string | number | boolean>);
    };
    const startBody = async (span: Span | undefined): Promise<Run<TResult>> => {
      const startCalledAt = Date.now();
      span?.setAttributes({
        ...Attribute.WorkflowName(workflowName),
        ...Attribute.WorkflowOperation('start'),
      });

      span?.setAttributes({
        ...Attribute.WorkflowArgumentsCount(args.length),
      });

      const world = opts.world ?? (await getWorldLazy());
      assertWorldSupportsRuntimeProtocol(world);
      // Loads the app's flow entry beside the rest of the start, so its
      // orchestrator handler is registered by the time the message is sent
      // (see `inline-orchestrator.ts`). Only where a send could be held.
      const inlineGateReason = inlineGate(world);
      const inlineEntryLoadStartedAt = Date.now();
      const inlineEntryLoad =
        !startHook && inlineGateReason === undefined
          ? loadInlineEntry(undefined, { queueName, workflowName })
          : undefined;
      if (!startHook) recordInlineGate(span, inlineGateReason);
      // A World that mints single-orchestrator runs must provide their fence,
      // so a misconfigured one fails before anything is read or written.
      // `mintedSpecVersion()` returns 9 only to a World that passes
      // `inBandFence: true`, so this is reached only by a World that declares
      // spec 9 some other way (a literal, or the wrong capability).
      if (world.specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR) {
        assertWorldSupportsInBandFence(world);
      }
      // Likewise for spec 10: `mintedSpecVersion()` returns it (by default)
      // only to a World that passes `inBandFence: true, rateLimits: true`.
      if (world.specVersion >= SPEC_VERSION_RATE_LIMITS) {
        assertWorldSupportsRateLimits(world);
      }
      if (startHook) {
        span?.setAttributes(Attribute.WorkflowStartHook(true));
        // The calling World writes `run_created`, so it must admit too. A
        // cross-deployment target is checked again below, from its probe.
        if (world.capabilities?.atomicStartHook?.active !== true) {
          throw startHookContractError(
            'start({ hook }) requires a World that supports atomic start Hooks, and the configured World does not.'
          );
        }
        if (
          startHook.tokenRetentionUntil !== undefined &&
          world.capabilities?.hookRetention?.active !== true
        ) {
          throw startHookContractError(
            'start({ hook: { minRetention } }) requires a World that supports Hook retention, and the configured World does not.'
          );
        }
      }
      // `undefined` when this process is not itself a deployment and the
      // caller named a concrete target; see below.
      let currentDeploymentId: string | undefined;
      let deploymentId: string;
      if (opts.deploymentId === undefined || opts.deploymentId === 'latest') {
        // Defaulting the target and resolving 'latest' both need the current
        // deployment, so a world that cannot report one fails the start here.
        const current = await world.getDeploymentId();
        currentDeploymentId = current;
        deploymentId = opts.deploymentId ?? current;

        // When 'latest' is requested, resolve the actual latest deployment ID
        // for the current deployment's environment (same production target or
        // same git branch for preview deployments).
        //
        // Resolving 'latest' only means something in worlds with atomic,
        // immutable deployments (e.g. Vercel), which implement
        // resolveLatestDeploymentId(). Worlds without that concept (local dev,
        // self-hosted Postgres) have nothing to resolve between, so rather than
        // fail a run that works fine on Vercel, we warn and fall back to the
        // current deployment, making 'latest' an effective no-op there.
        if (deploymentId === 'latest') {
          if (world.resolveLatestDeploymentId) {
            deploymentId = await world.resolveLatestDeploymentId();
          } else {
            // Warn once per process; see latestNoOpWarning.warned above.
            if (!latestNoOpWarning.warned) {
              latestNoOpWarning.warned = true;
              runtimeLogger.warn(
                "deploymentId: 'latest' has no effect in this world and was ignored. " +
                  'It is only supported by worlds with atomic deployments, such as Vercel. ' +
                  'The run will target the current deployment.',
                { currentDeploymentId }
              );
            }
            deploymentId = current;
          }
        }
      } else {
        // With a concrete target the current deployment only decides whether
        // the start is same-deployment. A process that is not itself a
        // deployment (e.g. `workflow web` replaying a production run, or a
        // recovery script) must still be able to start one, so an unavailable
        // current deployment means "not the target": take the
        // cross-deployment probe path below instead of failing.
        deploymentId = opts.deploymentId;
        try {
          currentDeploymentId = await world.getDeploymentId();
        } catch (err) {
          runtimeLogger.debug(
            'Current deployment is unavailable; starting as a cross-deployment run',
            { deploymentId, error: String(err) }
          );
        }
      }

      const crossDeployment = deploymentId !== currentDeploymentId;
      // A dynamic run executes stored code, so it may only target the
      // deployment that validated and opted in to it: this one. Rejected
      // before the capability check, key lookup, upload, or run creation.
      if (dynamicWorkflow && crossDeployment) {
        const message = `Dynamic workflows can only start on the current deployment. This start targets ${JSON.stringify(deploymentId)} from ${currentDeploymentId === undefined ? 'an unknown current deployment' : JSON.stringify(currentDeploymentId)}, so no run was created.`;
        // Only a confirmed mismatch is a refusal. An unknown current
        // deployment may be a lookup that fails transiently and would match
        // on a retry, so that case stays retryable.
        throw currentDeploymentId === undefined
          ? new WorkflowRuntimeError(message)
          : dynamicStartRefusal(message);
      }

      // Decide whether to write byte streams in the framed wire format.
      // For same-deployment starts (the common case) we know the target is
      // running this same SDK version, so framing is safe. For cross-
      // deployment starts (explicit deploymentId or 'latest' that resolves
      // to a different deployment) we probe the target via healthCheck to
      // learn its workflow-core version, then derive the capability. The
      // probe has a tight timeout: on miss/failure we fall back to the
      // legacy raw byte format, which is universally readable.
      //
      // Worlds that don't expose the `streams` API (e.g. minimal test
      // mocks) can't service health checks, so we skip the probe for them.
      // Generate runId client-side so we have it before serialization
      // (required for future E2E encryption where runId is part of the
      // encryption context). When the World provides a `createRunId()`
      // implementation, use it so worlds can embed implementation-specific
      // metadata (e.g., region) into the ID, forwarding the full options
      // bag so worlds can read whichever fields they recognise; otherwise
      // fall back to a standard monotonic ULID.
      const runId = `wrun_${
        world.createRunId
          ? world.createRunId(opts as Readonly<Record<string, unknown>>)
          : ulid()
      }`;
      span?.setAttributes(Attribute.WorkflowRunId(runId));

      if (dynamicWorkflow && !world.capabilities?.dynamicWorkflowCode) {
        throw dynamicStartRefusal(
          'Dynamic workflows require a World that declares `capabilities.dynamicWorkflowCode`. This World does not, so no run was created.'
        );
      }

      let framedByteStreams: boolean;
      let framedAbortStreams: boolean;
      let targetCompression: CompressionMode;
      // Node.js version of the runtime that will execute this run, stamped
      // onto it so later cross-deployment writers (hook resumes) know whether
      // it decodes zstd. `undefined` when it could not be attested, which
      // restricts those writers to gzip.
      let targetNodeVersion: string | undefined;
      // The consumer's hook-resume protocol version, stamped onto the new
      // run. Current producers write the hook_received event durably before
      // publishing the wake and never read it; OLDER producers gate their
      // lazy (hookInput-carrying) path on the deployment that will actually
      // consume the queue message. `undefined` means "could not attest" and
      // fails that gate closed.
      let targetHookResumeInputVersion: number | undefined;
      // Public key of the target run, when the capability probe was able to
      // supply one (cross-deployment only).
      let probedRunPublicKey: string | undefined;
      // Whether the deployment executing the run resumes its parent's
      // child-run completion hook when it finishes. A parent only suspends on
      // that hook for a child stamped to resume it, so this must not be
      // guessed: a child that never resumes it would leave the parent waiting
      // forever. Unknown (no probe answer) means no, and the parent polls.
      let targetNotifiesParent: boolean;
      // The spec version of the runtime that will execute this run: this
      // process for a same-deployment start, the target (as reported by the
      // probe) otherwise. See `resolveCrossDeploymentSpecVersion`.
      let targetSpecVersion: number;
      let specVersionSource: SpecVersionSource;
      if (!crossDeployment) {
        framedByteStreams = true;
        framedAbortStreams = true;
        targetCompression = true;
        targetNodeVersion = getCurrentNodeVersion();
        // Same deployment: this process is the consumer, so its own constant
        // is authoritative.
        targetHookResumeInputVersion = HOOK_RESUME_INPUT_VERSION;
        targetNotifiesParent = true;
        targetSpecVersion = world.specVersion;
        specVersionSource = 'same-deployment';
      } else if (typeof world.streams?.get !== 'function') {
        if (startHook) {
          // The capability probe is the only way to learn whether the target
          // admits start Hooks, and this World cannot carry one.
          throw startHookContractError(
            `start({ hook }) cannot verify that the target deployment (${deploymentId}) supports atomic start Hooks: the configured World has no stream channel for the capability probe.`
          );
        }
        framedByteStreams = false;
        framedAbortStreams = false;
        targetCompression = false;
        targetNodeVersion = undefined;
        // No probe channel to the target, so we cannot attest the consumer
        // honors `hookInput`; leave the marker off (older producers fail
        // closed to their sequential path).
        targetHookResumeInputVersion = undefined;
        targetNotifiesParent = false;
        // Nor its spec version: no probe result to resolve from.
        ({ specVersion: targetSpecVersion, source: specVersionSource } =
          resolveCrossDeploymentSpecVersion(undefined, world.specVersion));
      } else {
        // Ask for this run's public key while we're here. The probe already
        // blocks `start()` on every cross-deployment call, and the responder
        // executes inside the target deployment where the key material is
        // local, so the key comes back for free on a response we are
        // already awaiting, and we can skip the key-lookup API request
        // entirely. Best-effort: on timeout or an older target, no key comes
        // back and we fall through to the regular lookup below.
        const { probe, cached } = await probeCrossDeployment(world, {
          deploymentId,
          runId,
          namespace: opts.namespace,
        });
        if (startHook) {
          assertTargetAdmitsStartHook(startHook, deploymentId, probe);
        }
        probedRunPublicKey = probe?.encryptionPublicKey;
        const capabilities = getRunCapabilities(
          probe?.workflowCoreVersion,
          probe?.nodeVersion
        );
        framedByteStreams = capabilities.framedByteStreams;
        framedAbortStreams = capabilities.framedAbortStreams;
        targetCompression = getCompressionMode(capabilities);
        targetNodeVersion = probe?.nodeVersion;
        // The responder runs inside the target deployment, so its
        // `hookResumeInputVersion` reflects the consumer. Undefined on an
        // older target or a probe timeout, leaving the marker off.
        targetHookResumeInputVersion = probe?.hookResumeInputVersion;
        targetNotifiesParent =
          (probe?.childRunCompletionVersion ?? 0) >=
          CHILD_RUN_COMPLETION_VERSION;
        ({ specVersion: targetSpecVersion, source: specVersionSource } =
          resolveCrossDeploymentSpecVersion(probe, world.specVersion));
        span?.setAttributes({
          ...Attribute.WorkflowCapabilityProbeCached(cached),
          ...(!cached && probe?.latencyMs !== undefined
            ? Attribute.WorkflowCapabilityProbeLatencyMs(probe.latencyMs)
            : {}),
          ...(!cached && probe?.error
            ? Attribute.WorkflowCapabilityProbeError(probe.error)
            : {}),
        });
        if (
          specVersionSource === 'probe-miss' &&
          opts.specVersion === undefined &&
          !probeMissWarning.warned
        ) {
          probeMissWarning.warned = true;
          runtimeLogger.warn(
            'The target deployment did not answer the capability probe, so ' +
              'the run was stamped with a fallback spec version instead of ' +
              "the target's own. A target on an older major version may not " +
              'be able to execute it.',
            {
              deploymentId,
              specVersion: targetSpecVersion,
              error: probe?.error,
            }
          );
        }
      }

      const ops: Promise<void>[] = [];

      // Serialize current trace context to propagate across queue boundary
      const traceCarrier = await serializeTraceCarrier();

      // Default new runs to the spec version of the deployment that will
      // execute them: the configured world's for a same-deployment start
      // (the world itself has already been checked against this runtime's
      // spec version), the probed target's for a cross-deployment one. An
      // explicit `specVersion` still wins.
      const specVersion = opts.specVersion ?? targetSpecVersion;
      if (opts.specVersion !== undefined) specVersionSource = 'explicit';
      // A single-orchestrator run is kept to one writer by the World's
      // in-band fence; an older run's orchestrator needs none. Also covers an
      // explicit `specVersion` above what the World declares.
      if (specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR) {
        assertWorldSupportsInBandFence(world);
      }
      // An explicit spec 10 on a World that doesn't decide rate events would
      // record a run that may write them.
      if (specVersion >= SPEC_VERSION_RATE_LIMITS) {
        assertWorldSupportsRateLimits(world);
      }
      span?.setAttributes({
        ...Attribute.WorkflowRunSpecVersion(specVersion),
        ...Attribute.WorkflowRunSpecVersionSource(specVersionSource),
      });
      // Once a probe can lower the version, a failed gate below is about the
      // target deployment, not this caller's World: say so.
      const specGateError = (featureRequires: string) =>
        new WorkflowRuntimeError(
          crossDeployment && opts.specVersion === undefined
            ? `${featureRequires} spec version ${SPEC_VERSION_SUPPORTS_ATTRIBUTES} or later, but the target deployment (${deploymentId}) runs spec version ${specVersion}.`
            : `${featureRequires} a World that supports spec version ${SPEC_VERSION_SUPPORTS_ATTRIBUTES} or later.`
        );
      const v1Compat = isLegacySpecVersion(specVersion);
      // The queued copy of an atomic start admits from its `runInput`, which
      // only exists from CBOR queue transport on.
      if (
        startHook &&
        specVersion < SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT
      ) {
        throw startHookContractError(
          `start({ hook }) requires spec version ${SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT} or later, but this run would be stamped ${specVersion}.`
        );
      }
      if (startHook) {
        span?.setAttributes(
          startHook.tokenRetentionUntil
            ? Attribute.WorkflowStartHookRetentionUntil(
                startHook.tokenRetentionUntil.toISOString()
              )
            : {}
        );
      }
      const allowReservedAttributes = opts.allowReservedAttributes === true;
      let attributes: Record<string, string> | undefined;
      if (opts.attributes && Object.keys(opts.attributes).length > 0) {
        if (specVersion < SPEC_VERSION_SUPPORTS_ATTRIBUTES) {
          throw specGateError('Initial workflow attributes require');
        }
        // `normalizeAttributeChanges` treats `undefined` as "remove this
        // key", which is meaningless at creation time. Reject it up front
        // so JS callers get a clear error instead of a downstream schema
        // failure (the types already forbid non-string values).
        for (const [key, value] of Object.entries(opts.attributes)) {
          if (typeof value !== 'string') {
            throw new WorkflowRuntimeError(
              `Initial workflow attribute ${JSON.stringify(key)} must be a string value.`
            );
          }
        }
        const changes = normalizeAttributeChanges(opts.attributes, {
          allowReservedAttributes,
        });
        attributes = Object.fromEntries(
          changes.map(({ key, value }) => [key, value as string])
        );
      }

      // `retention` is the typed spelling of the reserved `$retention`
      // attribute, whose value is a duration written as a decimal integer.
      // `'default'` means "let the World decide", which is already what an
      // absent attribute means, so it is not written: that keeps
      // `'default'` exactly equivalent to omitting the option and spends
      // none of the per-run attribute budget.
      let retentionAttribute: Record<string, string> | undefined;
      if (
        opts.experimental_retention !== undefined &&
        opts.experimental_retention !== 'default'
      ) {
        // The types allow only `0`, but an untyped JS caller can still get
        // here with some other duration — and there is no unit to interpret
        // it in yet, so no World can honor it. Reject it rather than seed a
        // value that would silently resolve to the World's default.
        if (opts.experimental_retention !== 0) {
          throw new WorkflowRuntimeError(
            `start({ experimental_retention }) must be 0 or 'default'; received ${JSON.stringify(
              opts.experimental_retention
            )}.`
          );
        }
        if (specVersion < SPEC_VERSION_SUPPORTS_ATTRIBUTES) {
          throw specGateError('start({ experimental_retention }) requires');
        }
        retentionAttribute = {
          [RETENTION_ATTRIBUTE]: RETENTION_ZERO_ATTRIBUTE_VALUE,
        };
      }

      // Cross-run lineage: the reserved keys ride on the run's existing
      // attributes, so they add no extra write. Caller attributes are spread
      // last, so a caller with allowReservedAttributes can deliberately
      // re-parent. `retention` is spread after those: it is the supported
      // spelling, so it wins over a hand-written `$retention` attribute.
      const lineage =
        specVersion >= SPEC_VERSION_SUPPORTS_ATTRIBUTES
          ? resolveLineageAttributes()
          : undefined;
      const runAttributes =
        lineage || retentionAttribute
          ? { ...lineage, ...attributes, ...retentionAttribute }
          : attributes;

      // Shared by the run_created event and the resilient-start queue input.
      const attributeSeed = runAttributes
        ? {
            attributes: runAttributes,
            ...(allowReservedAttributes ||
            lineage != null ||
            retentionAttribute != null
              ? { allowReservedAttributes: true as const }
              : {}),
          }
        : {};

      // `replayedFromRunId` is a foreign key to the source run; reject anything
      // that isn't a real run ID so the lineage link can't point at garbage.
      if (
        opts.replayedFromRunId !== undefined &&
        !workflowRunIdSchema.safeParse(opts.replayedFromRunId).success
      ) {
        throw new WorkflowRuntimeError(
          `replayedFromRunId must be a run ID (wrun_<ulid>); received ${JSON.stringify(
            String(opts.replayedFromRunId).slice(0, 64)
          )}.`
        );
      }

      // Resolve encryption key for the new run. The runId has already been
      // generated above (client-generated ULID) and will be used for both
      // key derivation and the run_created event. The World implementation
      // uses the runId for per-run HKDF key derivation. We pass the resolved
      // deploymentId (not just the raw opts) so the World can use it for
      // key resolution even when deploymentId was inferred from the environment
      // rather than explicitly provided in opts (e.g., in e2e test runners).
      // Resolve how to encrypt the workflow arguments.
      //
      // Preferred: the capability probe already told us this run's public
      // key, so seal to it. That skips `getEncryptionKeyForRun`, which for a
      // cross-deployment start is a `run-key` API request, the last one left
      // on this path. It is also a privilege reduction: the caller ends up
      // able to write the arguments but not read them back, whereas fetching
      // the symmetric key grants full read access to a run it merely
      // launched.
      const probedPublicKey = decodeRunPublicKey(probedRunPublicKey);

      let encryptionKey: PayloadKey | undefined;
      let encryptionPublicKey: string | undefined;

      if (probedPublicKey) {
        encryptionKey = sealTo(probedPublicKey);
        encryptionPublicKey = probedRunPublicKey;
      } else {
        const rawKey = await world.getEncryptionKeyForRun?.(runId, {
          ...opts,
          deploymentId,
        });
        encryptionKey = rawKey ? await importKey(rawKey) : undefined;

        // Publish the run's X25519 public key so that cross-run writers (a
        // hook resumption from another deployment, a sibling writing into a
        // forwarded stream) can seal payloads *to* this run without holding
        // its symmetric key.
        //
        // Presence of this field is the writer-side gate for sealed
        // envelopes, so it must only be stamped when this runtime could
        // itself open one. That holds by construction here: derivation and
        // `encp` dispatch live in the same package, so any core that can
        // stamp can also open. Runs are pinned to their creating deployment,
        // so the capability this attests to is still accurate at resume time.
        encryptionPublicKey = rawKey
          ? bytesToBase64((await deriveRunKeyPair(rawKey)).publicKey)
          : undefined;
      }

      // Build the complete execution context before serializing or uploading
      // dynamic source and before either run-creation side effect.
      //
      // Stamp the engine (the `runtime` option, else the client's
      // WORKFLOW_VM, resolved above) and the client's
      // WORKFLOW_SNAPSHOT_THRESHOLD into the run's executionContext so the
      // run keeps the engine and snapshot policy it started with (the same
      // deployment can serve both VM engines). QuickJS runs always get an
      // explicit threshold (the default when unset) because the World keys
      // the per-run event limit exemption on it. Unknown values throw; see
      // vm-mode.ts.
      const snapshotThreshold = getSnapshotThresholdForStart(workflowVm);
      // The queue namespace the run's messages travel on, recorded so a World
      // that re-enqueues active runs on restart (world-local, world-postgres)
      // sends this run back to its own namespace's consumer.
      const queueNamespace = resolveQueueNamespace(opts.namespace);
      const completionParentRunId = targetNotifiesParent
        ? resolveCompletionParentRunId()
        : undefined;
      const executionContext = {
        traceCarrier,
        workflowCoreVersion,
        ...(queueNamespace ? { queueNamespace } : {}),
        ...(targetNodeVersion ? { nodeVersion: targetNodeVersion } : {}),
        features: { encryption: !!encryptionKey },
        ...(targetHookResumeInputVersion !== undefined
          ? { hookResumeInputVersion: targetHookResumeInputVersion }
          : {}),
        ...(workflowVm ? { workflowVm } : {}),
        ...(snapshotThreshold !== undefined ? { snapshotThreshold } : {}),
        ...(opts.replayedFromRunId
          ? { replayedFromRunId: opts.replayedFromRunId }
          : {}),
        ...(dynamicWorkflow
          ? { dynamicWorkflow: dynamicWorkflow.metadata }
          : {}),
        ...(completionParentRunId
          ? { [CHILD_RUN_COMPLETION_CONTEXT_KEY]: completionParentRunId }
          : {}),
      };
      // A dynamic run's marker is what can push the context past a World's
      // limit, so only dynamic starts are validated here; static starts keep
      // relying on the World's own write-time checks.
      if (dynamicWorkflow) {
        try {
          world.validateRunExecutionContext?.(executionContext);
        } catch (err) {
          throw dynamicStartRefusalFrom(err);
        }
      }

      // Create run via run_created event (event-sourced architecture)
      // Pass client-generated runId - server will accept and use it
      // Compress only when the run itself is marked as possibly containing
      // compressed payloads (specVersion >= 5) AND the target deployment can
      // decode them (same-deployment, or probed capability for
      // cross-deployment starts). The caller's `compressArguments: false` opt-out
      // applies to the arguments alone, not to dynamic workflow code.
      const compression: CompressionMode =
        specVersion >= SPEC_VERSION_SUPPORTS_COMPRESSION
          ? targetCompression
          : false;
      const argumentCompression: CompressionMode =
        opts.compressArguments === false ? false : compression;
      // An atomic start pipes its stream arguments only once the candidate is
      // admitted, so a refused duplicate never reads or locks them (a
      // webhook's `request.body` is one-shot). Resolved `true` on admission,
      // `false` on anything else.
      const streamStartGate = startHook ? withResolvers<boolean>() : undefined;
      const workflowArguments = await dehydrateWorkflowArguments(
        args,
        runId,
        encryptionKey,
        ops,
        globalThis,
        v1Compat,
        framedByteStreams,
        argumentCompression,
        ops,
        framedAbortStreams,
        streamStartGate?.promise
      );
      // The start Hook's metadata, serialized and encrypted exactly as
      // `createHook({ metadata })`'s is, so the start Hook's lookups hydrate
      // it the same way.
      if (startHook && startHookOptions?.metadata !== undefined) {
        startHook.metadata = (await dehydrateStepArguments(
          startHookOptions.metadata,
          runId,
          encryptionKey,
          globalThis,
          v1Compat,
          compression
        )) as StartHook['metadata'];
      }

      // Dynamic workflow code goes through the same serialization pipeline as
      // the arguments — compressed, then encrypted with the run's key — and is
      // stored with the run, because every replay of a dynamic run has to
      // evaluate the exact code it started on and that code is nowhere else.
      //
      // Two shapes on the wire: the bytes inline on `run_created` (the common
      // case, no extra round-trip), or a ref to a separate upload when the
      // payload is too large for the creating write's metadata budget. Worlds
      // without an upload path always take the inline branch — they store run
      // records whole, so there is no budget to exceed.
      let dynamicWorkflowCode: Uint8Array | undefined;
      let dynamicWorkflowCodeRef: string | undefined;
      if (dynamicWorkflow) {
        const serializedCode = await dehydrateDynamicWorkflowCode(
          dynamicWorkflow.code,
          encryptionKey,
          compression
        );
        if (
          serializedCode.byteLength > DYNAMIC_WORKFLOW_CODE_INLINE_MAX_BYTES &&
          world.uploadDynamicWorkflowCode
        ) {
          dynamicWorkflowCodeRef = await world.uploadDynamicWorkflowCode(
            runId,
            { workflowName, code: serializedCode }
          );
        } else {
          dynamicWorkflowCode = serializedCode;
        }
        span?.setAttributes({
          ...Attribute.WorkflowDynamic(true),
          ...Attribute.WorkflowDynamicSourceHash(
            dynamicWorkflow.metadata.sourceHash
          ),
          ...Attribute.WorkflowDynamicCodeBytes(serializedCode.byteLength),
          ...Attribute.WorkflowDynamicCodeStorage(
            dynamicWorkflowCodeRef ? 'ref' : 'inline'
          ),
        });
      }

      /**
       * Shared by `run_created` and the queue message's `runInput`: the
       * resilient-start path re-creates the run from the queue message, and a
       * dynamic run created without its code could never replay.
       */
      const dynamicWorkflowSeed = dynamicWorkflow
        ? {
            ...(dynamicWorkflowCode ? { dynamicWorkflowCode } : {}),
            ...(dynamicWorkflowCodeRef ? { dynamicWorkflowCodeRef } : {}),
          }
        : {};

      // The environment this caller's own `run_created` write is attributed
      // to. Stamped into the queue message's `runInput` (NOT into
      // `run_created`, whose tenant the backend already knows) so the
      // deployment that consumes the message can tell whether the run it is
      // being asked to resiliently create was created against a different
      // environment than its own.
      //
      // The two writes below go to different places by different routes:
      // `events.create` is attributed to THIS client's tenant, while the queue
      // message is pinned to a deploymentId. When those disagree (a
      // production-credentialed client pinning a preview deployment) the
      // preview consumer can't find the run in its own tenant, falls back to
      // resilient start, and re-creates it: one client-minted run id, two
      // environments, the production copy pending forever and the preview copy
      // executing. Worlds with a single tenant return undefined and the field
      // is absent.
      const creatorEnvironment = world.getEnvironment?.();

      const runCreationData = {
        deploymentId: deploymentId,
        workflowName: workflowName,
        input: workflowArguments,
        executionContext,
        ...(encryptionPublicKey ? { encryptionPublicKey } : {}),
        ...attributeSeed,
        ...dynamicWorkflowSeed,
        ...(startHook ? { startHook } : {}),
      };
      const createRun = () =>
        world.events.create(
          runId,
          {
            eventType: 'run_created',
            specVersion,
            eventData: runCreationData,
          },
          { v1Compat, inBand: false }
        );
      const startMessage = {
        runId,
        traceCarrier,
        ...(specVersion >= SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT
          ? {
              runInput: {
                ...runCreationData,
                specVersion,
                ...(creatorEnvironment !== undefined
                  ? { environment: creatorEnvironment }
                  : {}),
              },
            }
          : {}),
      } satisfies WorkflowInvokePayload;
      const enqueueRun = (extra?: QueueOptions) =>
        world.queue(queueName, startMessage, {
          deploymentId,
          specVersion,
          // Forward any caller-supplied region hint so worlds with
          // per-region queue routing (e.g. world-vercel) can target the
          // matching queue. Worlds without a regional dimension ignore
          // this field.
          ...(opts.region !== undefined ? { region: opts.region } : {}),
          ...extra,
        });

      // These argument-stream ops are flushed in the background; the promise
      // handed to waitUntil must never reject (an unconsumed waitUntil
      // rejection crashes the process as unhandledRejection), so unexpected
      // failures are logged instead.
      const flushArgumentStreams = () =>
        safeWaitUntil(Promise.all(ops), (err) => {
          runtimeLogger.warn(
            'Background flush of workflow argument streams failed',
            {
              workflowRunId: runId,
              error: err instanceof Error ? err.message : String(err),
            }
          );
        });

      if (startHook) {
        // Atomic admission, queue first: publish the candidate, then decide
        // it with `run_created`. The queued copy carries the same `startHook`
        // in its `runInput`, so whichever write reaches the World first
        // admits or refuses the candidate, and both get that one decision. A
        // refused queued copy exits before creating a run or running code.
        //
        // The gate stays closed on every path but admission, and is
        // registered for flushing on all of them, so the gated stream ops
        // always settle.
        const gate = streamStartGate as PromiseWithResolvers<boolean>;
        // An uncertain admission is confirmed in place
        // (`START_HOOK_CONFIRM_DELAYS_MS`) before giving up: stream arguments
        // registered their gated pipes in `ops` and pipe only once admitted.
        flushArgumentStreams();
        span?.setAttributes(Attribute.DeploymentId(deploymentId));
        if (inlineGateReason === undefined) {
          // Admission decides the run after its message is published, which
          // a hold (consumed as soon as it is taken) cannot wait for.
          span?.setAttributes({
            ...Attribute.WorkflowInlineOutcome('skipped'),
            ...Attribute.WorkflowInlineSkipReason('unsupported_start'),
          });
        }
        let createdRunStatus: WorkflowRunStatus;
        try {
          let enqueueFailure: { error: unknown } | undefined;
          try {
            await enqueueRun();
          } catch (error) {
            // A permanent refusal published nothing; anything else may have.
            if (isPermanentWorldError(error)) throw error;
            span?.setAttributes(Attribute.WorkflowStartHookEnqueueFailed(true));
            // Decide the candidate anyway: its queued copy may exist, and
            // an accepted candidate is published again below.
            enqueueFailure = { error };
          }
          let result: Awaited<ReturnType<typeof createRun>> | undefined;
          let attempt = 0;
          // Recorded once, however the loop ends.
          const recordConfirmAttempts = () =>
            span?.setAttributes(
              Attribute.WorkflowStartHookConfirmAttempts(attempt)
            );
          for (; result === undefined; attempt++) {
            try {
              result = await createRun();
              recordConfirmAttempts();
            } catch (error) {
              if (HookConflictError.is(error)) {
                recordConfirmAttempts();
                if (!error.conflictingRunId) {
                  // A contract failure, not a refusal: the catch-all records
                  // it as `failed` with WORLD_CONTRACT_ERROR.
                  throw startHookContractError(
                    `The World refused start Hook candidate "${runId}" without naming the run that owns the token.`
                  );
                }
                recordStartHookOutcome(
                  span,
                  'rejected',
                  Attribute.WorkflowStartHookConflictingRunId(
                    error.conflictingRunId
                  )
                );
                // A holder stuck pending (its first message lost) would hold
                // the token forever: wake it. Best effort and in the
                // background, so the refusal is thrown without waiting.
                safeWaitUntil(
                  wakePendingStartHookHolder(
                    world,
                    error.conflictingRunId,
                    traceCarrier
                  ),
                  () => {}
                );
                // Says what happened to this start, without the token (the
                // message becomes the span's status), and keeps saying it
                // across a step boundary.
                throw new HookConflictError(
                  error.token,
                  error.conflictingRunId,
                  { kind: 'start' }
                );
              }
              if (EntityConflictError.is(error)) {
                // Admission must replay the candidate's decision. A plain
                // conflict says nothing about who owns the token.
                recordConfirmAttempts();
                throw startHookContractError(
                  `The World answered start Hook candidate "${runId}" with EntityConflictError instead of its admission decision.`
                );
              }
              // A permanent answer (a validation 400, or
              // START_HOOK_ADMISSION_REJECTED) is the candidate's outcome: the
              // queued copy gets the same answer and creates nothing. A
              // kill-switch answer recorded nothing, so it is not final.
              if (
                isPermanentWorldError(error) &&
                error.code !== START_HOOK_ADMISSION_DISABLED
              ) {
                recordConfirmAttempts();
                throw error;
              }
              if (attempt < START_HOOK_CONFIRM_DELAYS_MS.length) {
                // The decision replays: re-posting the same candidate learns
                // it whether or not the last attempt committed.
                await sleep(START_HOOK_CONFIRM_DELAYS_MS[attempt]);
                continue;
              }
              recordConfirmAttempts();
              recordStartHookOutcome(span, 'uncertain');
              throw new WorkflowStartError(
                runId,
                enqueueFailure ? 'queue' : 'admission',
                enqueueFailure?.error ?? error
              );
            }
          }
          if (result.run?.runId !== runId) {
            throw startHookContractError(
              `The World admitted run "${result.run?.runId}" for start Hook candidate "${runId}".`
            );
          }
          if (result.run.startHook?.token !== startHook.token) {
            // The backend created the run without reserving the token, most
            // likely because it predates start Hooks and dropped the field.
            // The run exists and is queued, so say so.
            throw new WorkflowWorldError(
              `Workflow run "${runId}" was created, but the World did not confirm reserving its start Hook token, so the start was not idempotent. The run is queued and may execute.`,
              { code: RUN_ERROR_CODES.WORLD_CONTRACT_ERROR }
            );
          }
          if (enqueueFailure) {
            // Admitted, but its message may never have been published:
            // publish it again so the owner starts.
            for (let attempt = 0; ; attempt++) {
              try {
                await enqueueRun();
                break;
              } catch (error) {
                if (
                  !isPermanentWorldError(error) &&
                  attempt < START_HOOK_CONFIRM_DELAYS_MS.length
                ) {
                  await sleep(START_HOOK_CONFIRM_DELAYS_MS[attempt]);
                  continue;
                }
                recordStartHookOutcome(span, 'uncertain');
                throw new WorkflowStartError(runId, 'queue', error);
              }
            }
          }
          createdRunStatus = result.run.status;
          gate.resolve(true);
        } finally {
          gate.resolve(false);
        }
        recordStartHookOutcome(
          span,
          'accepted',
          Attribute.WorkflowRunStatus(createdRunStatus)
        );
        return new Run<TResult>(runId, { resilientStart: false });
      }

      // `WORKFLOW_INLINE_SKIP_RUN_CREATED=1` (see `inline-orchestrator.ts`):
      // where the first message may be held for this process, it is sent
      // first, and `run_created` is written only if it is not held. A held
      // message's delivery runs here, and its `run_started` (which carries
      // the creation data) creates the run; this call returns once it has.
      // A dynamic run is never held, and creates its run before publishing.
      const maySkipRunCreated =
        inlineEntryLoad !== undefined &&
        specVersion >= SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT &&
        !dynamicWorkflow &&
        skipsRunCreated(world);
      let runCreated: ReturnType<typeof createRun> | undefined;
      const writeRunCreated = () => {
        if (runCreated) return runCreated;
        const runCreatedAt = Date.now();
        runCreated = createRun();
        // Phase timing for the span: how long `run_created` took, beside the
        // send (they run concurrently).
        void runCreated.then(
          () =>
            span?.setAttributes(
              Attribute.WorkflowStartRunCreatedMs(Date.now() - runCreatedAt)
            ),
          () => {}
        );
        return runCreated;
      };
      if (!maySkipRunCreated) writeRunCreated();

      // A dynamic run publishes only once the backend has confirmed it stored
      // the code. The queue message carries that code too, and its first
      // delivery can execute from the message alone (turbo starts the first
      // step's body before `run_started` lands), so publishing beside an
      // unconfirmed write would let a run execute after this call reported
      // that it cannot exist. Any failure to create a dynamic run, retryable
      // or not, is therefore thrown with nothing published: there is no
      // resilient start for dynamic runs. The extra round-trip is small next
      // to the compilation (and sometimes upload) a dynamic start already
      // pays for.
      if (dynamicWorkflow) {
        const { run } = await writeRunCreated();
        // A backend that predates dynamic-source support ignores the field
        // rather than rejecting it (dropping unrecognized metadata is by
        // design), so the write succeeds and the run looks fine, but nothing
        // could ever replay it. The created run echoes what it persisted.
        if (
          (run as { dynamicWorkflowCode?: unknown }).dynamicWorkflowCode ===
          undefined
        ) {
          throw new WorkflowRuntimeError(
            `Workflow run ${runId} was created, but this deployment's Workflow backend did not store its dynamic workflow code, so the run can never be replayed. ` +
              'It was not queued, so it will not execute. ' +
              'Dynamic workflows require a backend with encrypted dynamic-source storage; upgrade it, or start a workflow function from the build-time manifest instead.'
          );
        }
      }

      // Call events.create (run_created) and queue in parallel (for a dynamic
      // run, the create has already succeeded above).
      // If events.create fails with 429/5xx, the run was still accepted
      // via the queue and creation will be re-tried async by the runtime.
      //
      // On a World that can hold the message for this process, it is sent
      // with a hold, and a held message starts running here as soon as the
      // send returns, beside the `run_created` write: its first delivery's
      // fast path creates the run from `runInput` if that write has not
      // landed yet (resilient start), exactly as a queue delivery that
      // outruns it does. Everywhere else the send is the plain queued one.
      const enqueueStartedAt = Date.now();
      const enqueue: Promise<
        QueueResult & { inlineRunCreation?: Promise<InlineRunCreation> }
      > = (
        inlineEntryLoad
          ? inlineEntryLoad.then(async () => {
              span?.setAttributes(
                Attribute.WorkflowStartEntryLoadMs(
                  Date.now() - inlineEntryLoadStartedAt
                )
              );
              const checksStartedAt = Date.now();
              const decision = decideInline({
                world,
                queueName,
                runId,
                sameDeployment: !crossDeployment,
                runSpecVersion: specVersion,
                // The engine `start()` stamps on the run (unset: node:vm).
                quickjs: workflowVm === 'quickjs',
                // The inline handler drives the process's configured World.
                unsupported:
                  dynamicWorkflow !== undefined ||
                  (opts.world !== undefined &&
                    opts.world !== (await getWorldLazy())),
              });
              span?.setAttributes(
                Attribute.WorkflowStartInlineChecksMs(
                  Date.now() - checksStartedAt
                )
              );
              // Not held for certain: `run_created` goes beside the send, as
              // without the flag.
              if (!decision.inline) writeRunCreated();
              return sendOrchestratorMessage({
                decision,
                runId,
                span,
                message: startMessage,
                queueName,
                callStartedAt: startCalledAt,
                awaitRunCreation: maySkipRunCreated,
                // Known not to run here, and the queue has the message:
                // write `run_created` now (after the resend, when the held
                // attempt threw).
                onNotHeld: writeRunCreated,
                // One key for the held attempt and a plain resend after it
                // throws, so a held attempt that did enqueue is not delivered
                // twice. A fresh run ID has no other message to collide with.
                send: (hold, inlineAttempt) =>
                  enqueueRun(
                    inlineAttempt
                      ? { idempotencyKey: `wkf-start-${runId}`, ...hold }
                      : undefined
                  ),
              });
            })
          : enqueueRun()
      ).then((result) => {
        span?.setAttributes(
          Attribute.WorkflowStartEnqueueMs(Date.now() - enqueueStartedAt)
        );
        return result;
      });
      const [queueResult] = await Promise.allSettled([enqueue]);
      // Without a held delivery to create the run, `run_created` was written
      // beside the send. A send that threw before saying whether it was held
      // wrote no `run_created`, so its failure leaves no run behind.
      if (runCreated) await Promise.allSettled([runCreated]);

      // Queue failure is always fatal: the run was not enqueued
      if (queueResult.status === 'rejected') {
        throw queueResult.reason;
      }
      const inlineRunCreation = queueResult.value?.inlineRunCreation;

      let resilientStart = false;
      let createdRunStatus: WorkflowRunStatus | undefined;
      if (inlineRunCreation && !runCreated) {
        // The held delivery's `run_started` is the run's creation. Its
        // outcome decides this call the way `run_created`'s would have.
        const waitStartedAt = Date.now();
        const creation = await inlineRunCreation;
        span?.setAttributes({
          ...Attribute.WorkflowStartRunCreation('run_started'),
          ...Attribute.WorkflowStartRunStartedWaitMs(
            Date.now() - waitStartedAt
          ),
        });
        if (creation.status === 'created') {
          createdRunStatus = 'running';
        } else if (creation.status === 'not_written') {
          // The delivery ended first (it died, or handed the message back):
          // the message is the queue's again, and its next delivery's
          // `run_started` creates the run from `runInput`.
          resilientStart = true;
        } else {
          const err = creation.error;
          if (EntityConflictError.is(err) || RunExpiredError.is(err)) {
            // The run exists (and may already have finished).
          } else if (
            isRetryableWorldError(err) ||
            InBandSupersededError.is(err) ||
            OrchestratorSupersededError.is(err)
          ) {
            // Like a retryable `run_created` failure: the message is queued,
            // and its redelivery creates the run.
            resilientStart = true;
            runtimeLogger.warn(
              'The held delivery could not create the run yet, but the run was accepted via the queue. ' +
                'Its redelivery creates it.',
              {
                workflowRunId: runId,
                error: err instanceof Error ? err.message : String(err),
              }
            );
          } else {
            throw err;
          }
        }
      } else {
        if (maySkipRunCreated) {
          span?.setAttributes(
            Attribute.WorkflowStartRunCreation('run_created')
          );
        }
        // Handle events.create result
        const [runCreatedResult] = await Promise.allSettled([
          writeRunCreated(),
        ]);
        if (runCreatedResult.status === 'rejected') {
          const err = runCreatedResult.reason;
          if (EntityConflictError.is(err)) {
            // 409: The run already exists. This can happen in extreme cases where
            // the run creation call gets a cold start or other slowdown, and the queue
            // + run_started call completes faster. We expect this to be <=1% of cases.
            // In this case, we can safely return.
          } else if (isRetryableWorldError(err)) {
            // 429 (ThrottleError), 5xx, and transient transport failures
            // (TRANSPORT/TIMEOUT) are retryable: the run was accepted via the
            // queue and creation will be re-tried by the runtime when it calls
            // run_started.
            resilientStart = true;
            runtimeLogger.warn(
              'Run creation event failed, but the run was accepted via the queue. ' +
                'The run_created event will be re-tried async by the runtime.',
              { workflowRunId: runId, error: err.message }
            );
          } else {
            throw err;
          }
        } else {
          const result = runCreatedResult.value;
          // Verify server accepted our runId
          if (!v1Compat && result.run.runId !== runId) {
            throw new WorkflowRuntimeError(
              `Server returned different runId than requested: expected ${runId}, got ${result.run.runId}`
            );
          }
          createdRunStatus = result.run.status;
        }
      }

      flushArgumentStreams();

      span?.setAttributes({
        ...Attribute.WorkflowRunId(runId),
        ...Attribute.DeploymentId(deploymentId),
        ...(createdRunStatus !== undefined
          ? Attribute.WorkflowRunStatus(createdRunStatus)
          : {}),
      });

      return new Run<TResult>(runId, {
        resilientStart,
        parentRunId: completionParentRunId,
      });
    };
    const traced = trace(spanName, async (span) => {
      if (!startHook) return startBody(span);
      try {
        return await startBody(span);
      } catch (error) {
        recordStartHookOutcome(span, 'failed');
        if (startHookOutcome !== 'rejected') {
          span?.setAttributes(
            Attribute.WorkflowStartHookErrorCode(startHookErrorCode(error))
          );
        }
        const reason = startHookRejectionReason(error);
        if (reason) {
          span?.setAttributes(
            Attribute.WorkflowStartHookRejectionReason(reason)
          );
        }
        if (WorkflowStartError.is(error)) {
          runtimeLogger.warn(
            'start({ hook }) could not confirm its candidate; retrying with the same hook token is safe',
            {
              workflowRunId: error.runId,
              stage: error.stage,
              ...(reason ? { reason } : {}),
              error:
                error.cause instanceof Error
                  ? error.cause.message
                  : String(error.cause),
            }
          );
        }
        throw error;
      }
    });
    if (!startHook) return traced;
    try {
      return await traced;
    } catch (error) {
      if (
        HookConflictError.is(error) ||
        (WorkflowWorldError.is(error) &&
          (error.code === START_HOOK_ADMISSION_REJECTED ||
            error.code === RUN_ERROR_CODES.WORLD_CONTRACT_ERROR))
      ) {
        finalInStep(error);
      }
      throw error;
    }
  });
}
