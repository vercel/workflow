/**
 * QuickJS WebAssembly (WASM) VM integration with the Workflow DevKit.
 *
 * This module provides the entry point for running workflows in the
 * QuickJS VM engine instead of the `node:vm` engine. Both engines
 * implement the same event-replay execution model, where every invocation:
 *
 * 1. Loads the full event log for the run
 * 2. Runs the workflow function from the top in a fresh QuickJS VM,
 *    replaying the event log to resolve awaited primitives
 * 3. On suspension: creates events + queues steps for new pending ops
 * 4. On completion: creates run_completed
 * 5. On failure: creates run_failed
 */

import type { Span } from '@opentelemetry/api';
import {
  EntityConflictError,
  MaxEventsExceededError,
  ReplayDivergenceError,
  RunExpiredError,
  WorkflowNotRegisteredError,
} from '@workflow/errors';

import { parseWorkflowName } from '@workflow/utils/parse-name';
import {
  type Event,
  ROOT_RUN_ID_ATTRIBUTE,
  type RunInput,
  SNAPSHOT_FORMAT_VERSION,
  type SnapshotMetadata,
  SPEC_VERSION_LEGACY,
  type WorkflowRun,
} from '@workflow/world';
import { classifyRunError } from '../../classify-error.js';
import { runtimeLogger } from '../../logger.js';
import {
  deriveRunPayloadKeys,
  encrypt as encryptSerializedData,
} from '../../serialization/encryption.js';
import { recoverStateContext } from '../../serialization/state-recovery.js';
import {
  dehydrateRunError,
  hydrateRunError,
  maybeEncrypt,
} from '../../serialization.js';
import { remapErrorStack, stripInlineSourceMap } from '../../source-map.js';
import * as Attribute from '../../telemetry/semantic-conventions.js';
import { serializeTraceCarrier, trace } from '../../telemetry.js';
import { afterRunCompleted, afterRunFailed } from '../after-terminal-write.js';
import { isQuickJSBaselineSnapshotEnabled } from '../constants.js';
import { maybeWarnApproachingEventLimit } from '../event-limit-warning.js';
import { getPortLazy } from '../get-port-lazy.js';
import {
  getWorkflowQueueName,
  queueMessage,
  REPLAY_RESOLVE_DATA,
  runDispatchContext,
  stepDispatchIdempotencyKey,
} from '../helpers.js';
import { republishOwedForceClaimVictimWakes } from '../hook-wake.js';
import { QuickJSAssetError } from '../quickjs-asset-error.js';
import { quickjsWasiVersion } from '../quickjs-assets.generated.js';
import {
  type EventCreator,
  forgetRunAtSnapshotThreshold,
  isFirstInvocation,
  latchOversizedSnapshotRun,
  listRunLogFrom,
  liveHeapBytes,
  noteSnapshotThresholdProgress,
  oversizedSnapshotRuns,
  runsBelowSnapshotThreshold,
  sliceSnapshotDelta,
  tick,
} from '../quickjs-delivery-shared.js';
import { QuickJSLogView } from '../quickjs-log-view.js';
import { dispatchPendingOps } from '../quickjs-pending-ops.js';
import { getCompactQuickJSEngine } from '../quickjs-precompiled.js';
import {
  BASELINE_BUNDLE_FILENAME,
  getQuickJSBaselineDictionary,
  type PendingHook,
  type PendingOperation,
  type PendingStep,
  type PendingWait,
  type PrebuiltQuickJSBaseline,
  registerPrebuiltQuickJSBaseline,
  startQuickJSWorkflow,
  type WorkflowAssetLoader,
} from '../quickjs-runtime.js';
import {
  checkSnapshotMetadataBounds,
  isSnapshotDictionaryCompressionAvailable,
  MAX_SNAPSHOT_PLAINTEXT_BYTES,
  openSnapshot,
  SnapshotRejectedError,
  sealSnapshot,
} from '../quickjs-snapshot-codec.js';
import {
  warnDictionaryFailure,
  warnOnce,
} from '../quickjs-snapshot-warnings.js';
import { maybeWarnRepeatedSteps } from '../repeated-step-warning.js';
import { ReplayBudget } from '../replay-budget.js';
import type { ReplayRecoveryReporter } from '../replay-recovery-reporter.js';
import { maybeWarnRepeatedRetryExhaustion } from '../retry-exhaustion-warning.js';
import {
  getSnapshotThresholdForHandler,
  isSnapshotThresholdConfigured,
  isUnencryptedSnapshottingAllowed,
} from '../vm-mode.js';
import { getWaitContinuationDispatch } from '../wait-continuation.js';
import { safeWaitUntil } from '../wait-until.js';
import { getWorld } from '../world.js';
import {
  getInlineOwnershipLeaseSeconds,
  getMaxInlineSteps,
  SPEC8_EVENT_SPEC_VERSION,
} from './constants.js';
import { executeStep, type StepExecutionResult } from './step-executor.js';
import { runStepSingleFlight } from './step-single-flight.js';

/**
 * Queue a step for background execution via the unified workflow queue
 * (V2 architecture). The combined handler in runtime.ts dispatches
 * messages with `stepId` to executeStep, which works for both VM engines.
 * `delaySeconds` supports retry/throttle backoff.
 */
async function queueStepMessage(params: {
  world: Awaited<ReturnType<typeof getWorld>>;
  runId: string;
  workflowRun: WorkflowRun;
  step: PendingStep;
  delaySeconds?: number;
  /** Queue namespace for the publish (see runtime.ts). */
  namespace: string | undefined;
  /** Run-origin trace carrier accessor (see runWorkflowWithQuickJS). */
  nextTraceCarrier: () => Promise<Record<string, string>>;
  /**
   * Publish purpose, used to bucket the idempotency key. Worlds retire
   * used keys (VQS retention TTL, world-postgres completed-keys cache),
   * so a key shared across purposes silently swallows the second
   * publish. See wait-continuation.ts for the same hazard on wait
   * keys. `dispatch` is the plain background handoff (overflow / crash
   * recovery) and uses the step-identity-scoped dispatch key
   * (stepDispatchIdempotencyKey) so it stays mutually
   * exclusive with the node engine's dispatch of the same step;
   * `backstop:<epoch>` covers delayed crash backstops, scoped to the
   * ownership epoch so a refreshed lease re-arms a NEW backstop instead
   * of being absorbed by the in-flight one; `retry:<n>` covers delayed
   * retry/throttle re-enqueues, scoped to the attempt so each backoff
   * hop is enqueueable.
   */
  purpose: 'dispatch' | `backstop:${string}` | `retry:${number}`;
  wfdiag: (checkpoint: string, fields: Record<string, unknown>) => void;
}): Promise<void> {
  const {
    world,
    runId,
    workflowRun,
    step,
    delaySeconds,
    namespace,
    nextTraceCarrier,
    purpose,
    wfdiag,
  } = params;
  const traceCarrier = await nextTraceCarrier();
  await queueMessage(
    world,
    getWorkflowQueueName(workflowRun.workflowName, namespace),
    {
      runId,
      stepId: step.correlationId,
      stepName: step.stepId,
      traceCarrier,
      requestedAt: new Date(),
      // Immutable run identity so the consumer can start the step without a
      // blocking runs.get — see RunDispatchContextSchema.
      runContext: runDispatchContext(workflowRun),
    },
    {
      // The 'dispatch' key is step-identity-scoped (correlationId + hashed
      // step name), shared with the node engine's dispatch of the same step
      // so the two stay mutually exclusive, without a stale message for a
      // reassigned correlation id absorbing its legitimate dispatch. See
      // stepDispatchIdempotencyKey.
      idempotencyKey:
        purpose === 'dispatch'
          ? stepDispatchIdempotencyKey(step.correlationId, step.stepId)
          : `${step.correlationId}:${purpose}`,
      ...(delaySeconds && delaySeconds > 0 ? { delaySeconds } : {}),
    }
  );
  wfdiag('step_queued', {
    stepId: step.stepId,
    correlationId: step.correlationId,
    purpose,
    delaySeconds: delaySeconds ?? 0,
  });
}

export async function runWorkflowWithQuickJS(params: {
  replayRecoveryReporter?: ReplayRecoveryReporter;
  workflowCode: string;
  workflowName: string;
  workflowRun: WorkflowRun;
  /**
   * Events returned inline by `events.create('run_started', ...)` or by
   * the lazy hook fast path's `hook_received` preload. When they indicate
   * a first invocation, or when `preloadedEventsComplete` attests they
   * are the complete log, they are used as the event log instead of
   * fetching via `events.list`, matching the node:vm engine's fast path.
   */
  preloadedEvents?: Event[];
  /**
   * True when the caller has validated that `preloadedEvents` is the run's
   * COMPLETE event log (e.g. the lazy hook fast path's hasMore-false
   * replay preload). The first-invocation heuristic below only recognizes
   * run_created/run_started-only preloads, so without this attestation a
   * hook-resume preload would be discarded and refetched.
   */
  preloadedEventsComplete?: boolean;
  /**
   * The `events.list` cursor positioned after the last of `preloadedEvents`,
   * when the caller has one. Lets this invocation read incrementally from
   * where the preload ended and ask for an inline delta against it. Without
   * it the first read after the preload starts from the top of the log.
   */
  preloadedCursor?: string | null;
  /**
   * Run input carried through the queue message on first delivery. Used
   * as a last-resort fallback for `run_created.eventData.input` when
   * the event log is incomplete.
   */
  runInput?: RunInput;
  /**
   * The parent OTel span (the outer `WORKFLOW {workflowName}` span from
   * `runtime.ts`). When supplied, VM lifecycle attributes are attached
   * to it for end-to-end visibility.
   */
  parentSpan?: Span;
  /**
   * Server-supplied per-run event ceiling from the run_started response
   * (undefined ⇒ no enforcement). Mirrors the node:vm engine's guard:
   * a runaway run is failed once its log reaches the ceiling. The throw
   * propagates to the replay loop's catch in runtime.ts (the QuickJS
   * dispatch runs inside that loop's try), which classifies it and
   * records run_failed with MAX_EVENTS_EXCEEDED.
   */
  maxEventsLimit?: number;
  /**
   * Queue delivery attempt of the message driving this invocation (from
   * the queue handler's metadata; 1 = first delivery). Surfaced in
   * diagnostics; crash recovery itself is driven by the ownership-lease
   * decision table in the loop, not by the attempt count.
   */
  deliveryAttempt?: number;
  /**
   * Queue message ID of the delivery driving this invocation, stamped as
   * `ownerMessageId` on inline lazy step claims so wake replays defer to
   * the in-flight body instead of requeueing the step.
   */
  ownerMessageId?: string;
  /** Request ID of the queue invocation, when the queue provides one. */
  requestId?: string;
  /**
   * Queue namespace resolved at route registration (runtime.ts). Must be
   * threaded into every message publish: the builders bake the namespace
   * into generated routes, so consumers listen on `__<ns>_wkf_workflow_*`.
   * A publish without it lands on `__wkf_workflow_*` and is never
   * picked up.
   */
  namespace?: string;
  /**
   * Run-origin trace carrier accessor from runtime.ts
   * (getNextTraceCarrier). In the default `linked` trace mode every
   * invocation must link back to the run's origin (workflow.start) in a
   * star; capturing the current invocation context instead would chain
   * invocations to each other and fragment the run view on async queues.
   */
  nextTraceCarrier?: () => Promise<Record<string, string>>;
  /**
   * The wait this invocation is the delayed continuation for, if it is one
   * (`WorkflowInvokePayload.waitContinuation`). Read only to decide the next
   * continuation's idempotency key: a continuation that finds its own wait
   * still pending has spent its key, so the re-arm has to advance the attempt
   * or the world's dedupe window drops it and the wait loses its only timer.
   */
  waitContinuation?: { correlationId: string; attempt: number };
  /**
   * The header of the deployment bundle's baseline heap, prebuilt by the
   * workflow builder (see `workflowEntrypoint`'s `quickjsBaseline` option).
   * Registered so this instance restores it instead of evaluating the
   * bundle to build it.
   */
  quickjsBaseline?: PrebuiltQuickJSBaseline;
  /** Reads the files shipped with the flow route (the baseline heap). */
  loadAsset?: WorkflowAssetLoader;
}): Promise<{ timeoutSeconds?: number } | void> {
  registerPrebuiltQuickJSBaseline(params.quickjsBaseline, params.loadAsset);
  const {
    workflowCode,
    workflowName,
    workflowRun,
    preloadedEvents,
    preloadedEventsComplete,
    preloadedCursor,
    runInput,
    parentSpan,
    maxEventsLimit,
    deliveryAttempt,
    ownerMessageId,
    requestId,
    namespace,
    waitContinuation,
  } = params;

  /**
   * Attempt number for the continuation this invocation is about to arm for
   * `correlationId`. One higher than the incoming continuation's when this
   * invocation IS that continuation and the wait is still pending — the only
   * situation in which the previous key is spent. Every other caller, and
   * every other wait, starts at 0 and keys exactly as it did before attempts
   * existed.
   */
  const nextWaitContinuationAttempt = (correlationId: string): number =>
    waitContinuation?.correlationId === correlationId
      ? waitContinuation.attempt + 1
      : 0;
  // Standalone-caller fallback (tests): without a runtime.ts carrier
  // accessor, fall back to the current invocation context.
  const nextTraceCarrier =
    params.nextTraceCarrier ?? (() => serializeTraceCarrier());
  const world = await getWorld();
  const runId = workflowRun.runId;
  const invocationStart = tick();

  // Strip the inline source map comment before evaluating the bundle in
  // the QuickJS VM. The map is purely host-side metadata for
  // `remapErrorStack` (called below on workflow failures, against the
  // ORIGINAL `workflowCode`). QuickJS retains source text for
  // stack-trace line lookups, so the few-MB base64 comment would bloat
  // the VM heap for no benefit.
  const workflowCodeForVM = stripInlineSourceMap(workflowCode);

  // Per-invocation diagnostic id so debug logs can be correlated even if
  // the same runId is processed by overlapping invocations on different
  // function instances.
  const invocationId = `inv_${Math.random().toString(36).slice(2, 10)}`;

  // Structured per-checkpoint diagnostic helper, grep-friendly by runId.
  const wfdiag = (checkpoint: string, fields: Record<string, unknown>) => {
    try {
      runtimeLogger.debug('QUICKJS_VM_DIAG', {
        checkpoint,
        runId,
        invocationId,
        tElapsedMs: Math.round(tick() - invocationStart),
        ...fields,
      });
    } catch {
      // Diagnostics must not interrupt execution or suppress lifecycle hooks
      // after a terminal event has already been persisted.
    }
  };

  parentSpan?.setAttributes({
    ...Attribute.WorkflowVm('quickjs'),
  });

  wfdiag('enter', {
    workflowName,
    deliveryAttempt,
    hasPreloadedEvents:
      Array.isArray(preloadedEvents) && preloadedEvents.length > 0,
    preloadedEventCount: preloadedEvents?.length ?? 0,
    hasRunInput: !!runInput,
  });

  // The workflowName from the queue topic is already the full workflow ID
  // (e.g. "workflow//./workflows/1_simple//simple")
  const workflowId = workflowName;

  // Resolve the encryption key up front: needed to decrypt event
  // payloads inside the VM and to encrypt event payloads written below.
  // Resolve the FULL capability (symmetric AES key + X25519 keypair), not
  // just `importKey(rawKey)`: a run reading its own event log can encounter
  // sealed (`encp`) hook payloads that a cross-deployment `resumeHook()`
  // wrote to it (sealing is presence-gated on the run's published
  // encryptionPublicKey, which the shared start() path stamps regardless of
  // engine). A bare symmetric key cannot open those and would wedge the run
  // right after hook_received. The node:vm engine resolves the same full
  // capability via memoizeEncryptionKey.
  const rawKey = await world.getEncryptionKeyForRun?.(workflowRun);
  const encryptionKey = rawKey ? await deriveRunPayloadKeys(rawKey) : undefined;

  // VM-memory snapshotting policy for this run. 0 = disabled (pure
  // replay). Enabled by default (DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD);
  // WORKFLOW_SNAPSHOT_THRESHOLD=0 opts out. When enabled, suspensions persist a snapshot once at least
  // `snapshotThreshold` events have been processed since the last one,
  // and resumptions restore the VM and replay only the delta events.
  //
  // Forced to 0 (pure full replay, always correct) when:
  // - the World doesn't provide `experimental_snapshots` (optional);
  // - the run has no encryption key and the handler hasn't opted in with
  //   WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED. A snapshot is executable VM
  //   state holding the run's in-memory data; the key is what keeps it
  //   confidential at rest and authenticates it on restore.
  // An invalid policy value disables snapshotting with a warning rather
  // than failing every invocation (see getSnapshotThresholdForHandler).
  const snapshotsStorage = world.experimental_snapshots;
  let snapshotThreshold = snapshotsStorage
    ? getSnapshotThresholdForHandler(workflowRun, (message) =>
        warnOnce(`snapshot-threshold:${message}`, () =>
          runtimeLogger.warn(
            'QuickJS runtime: invalid snapshot threshold, snapshotting disabled',
            { workflowRunId: runId, message }
          )
        )
      )
    : 0;
  // The configured policy, before the encryption gate below: terminal
  // cleanup keys on it, so snapshots saved while the gate was open are
  // still deleted after it closes.
  const snapshotPolicyThreshold = snapshotThreshold;
  if (
    snapshotThreshold > 0 &&
    !encryptionKey &&
    !isUnencryptedSnapshottingAllowed()
  ) {
    // Only warn when snapshotting was explicitly configured: with the
    // default threshold, worlds without run encryption keys (world-local,
    // world-postgres) would otherwise warn on every QuickJS deployment.
    if (isSnapshotThresholdConfigured(workflowRun)) {
      warnOnce('snapshot-unencrypted', () =>
        runtimeLogger.warn(
          'QuickJS runtime: VM snapshotting is configured but this run has no encryption key; ' +
            'snapshots are disabled. Set WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED=1 to store them unencrypted.',
          { workflowRunId: runId }
        )
      );
    }
    snapshotThreshold = 0;
  }

  // Try to load a persisted snapshot. Skipped on the first invocation
  // (nothing can have been saved yet) and on any load/decode failure —
  // the fresh-boot full replay below is always a correct fallback (the
  // event log remains the source of truth; snapshots are an optimization).
  const compactEngine = await getCompactQuickJSEngine();
  const expectedEngineVersion = compactEngine?.version ?? quickjsWasiVersion;
  let existingSnapshot: {
    data: Uint8Array;
    metadata: SnapshotMetadata;
  } | null = null;
  // Why a stored snapshot was not restored, for the invocation span.
  let snapshotFallbackReason: string | undefined;
  // Whether a snapshot for this run may exist in storage: one was found
  // (usable or not) or this invocation saves one. The terminal paths delete
  // whenever this is set, or the log has reached the threshold (see
  // scheduleSnapshotDelete).
  let snapshotStored = false;
  const snapshotLoadStart = tick();
  // A complete preloaded log shorter than the threshold, or this process
  // having just seen the run below it, means no snapshot can exist yet
  // (see runsBelowSnapshotThreshold): skip the guaranteed-miss probe.
  const preloadBelowThreshold =
    preloadedEventsComplete === true &&
    Array.isArray(preloadedEvents) &&
    preloadedEvents.length < snapshotThreshold;
  if (
    snapshotsStorage &&
    !params.replayRecoveryReporter &&
    snapshotThreshold > 0 &&
    !isFirstInvocation(preloadedEvents) &&
    !preloadBelowThreshold &&
    !runsBelowSnapshotThreshold.has(runId)
  ) {
    try {
      const loaded = await snapshotsStorage.load(runId);
      if (loaded) {
        const version = loaded.metadata.formatVersion;
        const outOfBounds = checkSnapshotMetadataBounds(loaded.metadata);
        if (
          version !== SNAPSHOT_FORMAT_VERSION ||
          loaded.metadata.rngDraws === undefined ||
          (!compactEngine && loaded.metadata.serdeRootPtr === undefined) ||
          loaded.metadata.engineVersion !== expectedEngineVersion
        ) {
          // Unknown/older format (v1 predates the host-side serde and
          // ULID engine, v2 predates the sealed metadata frame), a
          // snapshot without the PRNG draw count (restoring would reset id
          // generation to the base seed and collide with pre-snapshot
          // correlation ids), one without the serde capture-root token
          // (the host serde cannot be rebuilt without executing guest
          // code after user code has run), or one captured by a
          // DIFFERENT quickjs-wasi build (the QJSS heap-image header is
          // identical across builds, so a cross-build restore would pass
          // deserialization and execute as undefined behavior — a live
          // hazard mid-rollout when a deploy bumps quickjs-wasi).
          snapshotFallbackReason = 'format_mismatch';
          runtimeLogger.warn(
            'QuickJS runtime: snapshot format/engine mismatch, falling back to full replay',
            {
              workflowRunId: runId,
              snapshotVersion: version,
              expectedVersion: SNAPSHOT_FORMAT_VERSION,
              snapshotEngine: loaded.metadata.engineVersion,
              expectedEngine: expectedEngineVersion,
            }
          );
        } else if (outOfBounds) {
          snapshotFallbackReason = 'out_of_bounds';
          runtimeLogger.warn(
            'QuickJS runtime: snapshot metadata out of bounds, falling back to full replay',
            { workflowRunId: runId, message: outOfBounds }
          );
        } else {
          // A snapshot compressed against the baseline heap needs that
          // heap to decode. Every instance of the deployment derives the
          // same one; openSnapshot rejects a digest that doesn't match, and
          // asks for it only once the bytes decrypted. With baseline
          // snapshots turned off there is no baseline to build, so such a
          // snapshot is a miss.
          existingSnapshot = {
            data: await openSnapshot({
              runId,
              stored: loaded.data,
              metadata: loaded.metadata,
              encryptionKey,
              getDictionary: async () =>
                isQuickJSBaselineSnapshotEnabled()
                  ? getQuickJSBaselineDictionary(
                      workflowCodeForVM,
                      workflowId,
                      params.loadAsset
                    )
                  : undefined,
            }),
            metadata: loaded.metadata,
          };
        }
        // A snapshot exists in storage whether or not it was usable; the
        // terminal paths must delete it either way.
        snapshotStored = true;
      }
    } catch (err) {
      snapshotFallbackReason =
        err instanceof SnapshotRejectedError ? err.reason : 'load_failed';
      runtimeLogger.warn(
        'QuickJS runtime: snapshot load failed, falling back to full replay',
        {
          workflowRunId: runId,
          reason: snapshotFallbackReason,
          message: (err as Error)?.message,
        }
      );
    }
  }
  wfdiag('snapshot_load', {
    threshold: snapshotThreshold,
    restored: !!existingSnapshot,
    eventsCursor: existingSnapshot?.metadata.eventsCursor ?? null,
  });

  // Load the event log. With a restored snapshot only the delta after
  // its cursor is needed. A complete, slot-verified preload with a
  // continuation cursor can supply that delta. Otherwise load the FULL log.
  // On first invocation the preloaded events from the run_started response
  // are the complete log and save the events.list round-trips; a
  // caller-attested complete preload (lazy hook fast path) is trusted
  // the same way. Preload is used even with snapshotting enabled: without
  // a preload cursor, a qualifying suspension before the first listing
  // skips its snapshot save (a save needs an exact log position) and a
  // later one snapshots normally. Short-lived runs keep the zero-overhead
  // fast path either way.
  let events: Event[];
  let eventsFetchedPages = 0;
  // Where a restored snapshot's log position ends: the read below starts
  // after it.
  const snapshotCursor: string | null =
    existingSnapshot?.metadata.eventsCursor ?? null;
  let loadedCovered = true;
  // Where the log was read to: the cursor after the last page below, or the
  // one the caller read the preload to. Seeds the incremental reads and the
  // inline-delta requests that follow.
  let loadedCursor: string | null = null;
  const delta =
    existingSnapshot &&
    preloadedEventsComplete &&
    preloadedEvents &&
    preloadedCursor
      ? sliceSnapshotDelta(
          preloadedEvents,
          existingSnapshot.metadata.eventCount
        )
      : undefined;
  const usePreloaded =
    delta !== undefined ||
    (!existingSnapshot &&
      ((preloadedEventsComplete === true &&
        Array.isArray(preloadedEvents) &&
        preloadedEvents.length > 0) ||
        isFirstInvocation(preloadedEvents)));
  if (usePreloaded && preloadedEvents) {
    events = delta ?? preloadedEvents;
    loadedCursor = preloadedCursor ?? null;
  } else {
    const read = await listRunLogFrom(world, runId, snapshotCursor);
    eventsFetchedPages += read.pages;
    events = read.events;
    loadedCursor = read.cursor;
    loadedCovered = read.covered;
  }
  const snapshotLoadMs = Math.round(tick() - snapshotLoadStart);

  // This invocation's view of the log, and the queue of events a World has
  // handed back on a write that the VM has not been given yet. Every write
  // made from this view goes through `createEvent` below so it names the
  // position it was decided against and its response is queued here.
  // Same durability contract as the node:vm suspension handler: every
  // recent forced hook creation in the log may still owe its victim a wake,
  // because the invocation that created it may have died before publishing
  // one, so it is republished under the hook's idempotency key (see
  // `forcedCreationsOwingWake`). Once per invocation, on the log as loaded;
  // the forced creations this invocation makes publish their own.
  await republishOwedForceClaimVictimWakes(world, runId, events);

  // How many events `loadedCursor` covers: the snapshot's count plus
  // everything read after its cursor, or the whole preload (which starts at
  // the top of the log).
  const loadedPosition = !loadedCovered
    ? undefined
    : usePreloaded && preloadedEvents
      ? preloadedEvents.length
      : (existingSnapshot?.metadata.eventCount ?? 0) + events.length;
  const logView = new QuickJSLogView(events, loadedCursor, loadedPosition);
  const writeEvent: EventCreator = (data, eventParams) =>
    params.replayRecoveryReporter
      ? params.replayRecoveryReporter.withEventCreate(eventParams, (p) =>
          world.events.create(runId, data, p)
        )
      : world.events.create(runId, data, eventParams);
  const createEvent: EventCreator = async (data, eventParams) => {
    const result = await writeEvent(data, {
      // Returned replay events only feed the log; read them the way replay
      // reads the log.
      resolveData: REPLAY_RESOLVE_DATA,
      ...eventParams,
      ...logView.snapshotParams(),
    });
    if (
      typeof eventParams?.sinceCursor === 'string' &&
      result.events !== undefined
    ) {
      // The write asked for the inline delta and got one: everything after
      // the cursor, this write included, read with refs resolved. Taken
      // through the delta path so the cursor moves with it when that is
      // safe; the created event's position is noted either way.
      logView.absorb({ event: result.event });
      const advanced = logView.absorbDelta(eventParams.sinceCursor, {
        events: result.events,
        cursor: result.cursor ?? null,
        hasMore: result.hasMore ?? false,
      });
      wfdiag('inline_delta_absorbed', {
        eventType: data.eventType,
        events: result.events.length,
        hasMore: result.hasMore ?? false,
        cursorAdvanced: advanced,
      });
      return result;
    }
    // The created event is delivered off the response only when it carries
    // no payload a VM reads; every other type waits for a page or a listing,
    // which return it with its refs resolved. See QuickJSLogView.
    const absorbed = logView.absorb(result, {
      deliverEvent: data.eventType === 'wait_completed',
    });
    if (absorbed.truncated) {
      runtimeLogger.debug(
        'QuickJS runtime: dropped a truncated skipped-slot report',
        {
          workflowRunId: runId,
          eventType: data.eventType,
          eventId: result.event?.eventId,
          offered: result.events?.length ?? 0,
        }
      );
    }
    return result;
  };
  /**
   * The create for writes that end the run (`run_completed`, `run_failed`,
   * and the terminal drain of leftover ops): no position named and no page
   * asked for, because nothing replays a finished run's log. The node
   * engine's `deltaRequestCursor` makes the same exclusion for `sinceCursor`.
   */
  const terminalCreateEvent: EventCreator = writeEvent;

  // Event-limit guard: fail a runaway run once its log reaches the
  // server-supplied ceiling. With a restored snapshot `events` is only
  // the delta after the snapshot cursor, so the guard compares the TOTAL
  // (pre-snapshot count persisted in the metadata + delta) — otherwise a
  // run that keeps snapshotting would never accumulate enough delta to
  // trip the ceiling it exists to enforce.
  //
  // `let`, not `const`: the restore-failure fallback below refetches the
  // FULL log, and from that point `events`/`seenEventIds` cover the
  // whole run — keeping the pre-snapshot count would double-count every
  // pre-snapshot event against the ceiling (tripping
  // MaxEventsExceededError below the real limit) and stamp the inflated
  // total into the next save's `eventCount`, compounding.
  let restoredEventCount = existingSnapshot?.metadata.eventCount ?? 0;
  if (
    maxEventsLimit !== undefined &&
    restoredEventCount + events.length >= maxEventsLimit
  ) {
    throw new MaxEventsExceededError(
      restoredEventCount + events.length,
      maxEventsLimit
    );
  }
  maybeWarnApproachingEventLimit({
    runId,
    workflowName,
    eventCount: restoredEventCount + events.length,
    limit: maxEventsLimit,
    isQuickJS: true,
  });
  maybeWarnRepeatedSteps({
    runId,
    workflowName,
    events,
    partial: existingSnapshot !== null,
    eventCount: () => restoredEventCount + events.length,
  });
  maybeWarnRepeatedRetryExhaustion({ runId, workflowName, events });

  parentSpan?.setAttributes({
    ...Attribute.QuickJSEventsPreloaded(usePreloaded),
    ...Attribute.QuickJSEventsFetchedCount(events.length),
    ...Attribute.QuickJSEventsFetchedPages(eventsFetchedPages),
  });

  wfdiag('events_fetched', {
    eventCount: events.length,
    eventsFetchedPages,
    usePreloaded,
    eventTypes: events.reduce<Record<string, number>>((acc, e) => {
      acc[e.eventType] = (acc[e.eventType] ?? 0) + 1;
      return acc;
    }, {}),
  });

  // Check for elapsed waits
  const now = Date.now();
  const completedWaitIds = new Set(
    events
      .filter((e) => e.eventType === 'wait_completed')
      .map((e) => e.correlationId)
  );
  for (const event of events) {
    if (
      event.eventType === 'wait_created' &&
      event.correlationId &&
      !completedWaitIds.has(event.correlationId)
    ) {
      const eventData =
        'eventData' in event
          ? (event.eventData as Record<string, unknown>)
          : undefined;
      const resumeAt = eventData?.resumeAt;
      if (resumeAt && now >= new Date(resumeAt as string).getTime()) {
        try {
          const result = await createEvent({
            eventType: 'wait_completed',
            specVersion: SPEC8_EVENT_SPEC_VERSION,
            correlationId: event.correlationId,
          });
          if (!logView.tracking && result.event) {
            // No positions to order by (see QuickJSLogView), so the event
            // joins the initial log directly, as it always has.
            events.push(result.event);
          }
        } catch (err) {
          if (EntityConflictError.is(err)) continue;
          throw err;
        }
      }
    }
  }
  // The VM has not started, so whatever those writes handed back (each
  // wait_completed, plus anything another writer appended that they skipped
  // over) joins the initial log instead of waiting for a feed.
  events.push(...logView.takeContiguous());

  // Resolve the workflow server port so `getWorkflowMetadata().url` inside
  // the VM matches what the step-side handler reports. Skipped on Vercel:
  // the VM reads VERCEL_URL directly in that environment.
  const isVercel = process.env.VERCEL_URL !== undefined;
  const port = isVercel ? undefined : await getPortLazy();

  // Run the workflow in the QuickJS VM
  runtimeLogger.debug('QuickJS runtime: invoking VM', {
    workflowRunId: runId,
    workflowId,
    eventCount: events.length,
  });

  let session: Awaited<ReturnType<typeof startQuickJSWorkflow>>;
  let vmRestoreAndReplayMs = 0;
  const vmRestoreStart = tick();
  try {
    session = await startQuickJSWorkflow({
      requireEventClaims: true,
      loadAsset: params.loadAsset,
      // Pass the STRIPPED bundle to the VM so the inline source map
      // doesn't end up in the QuickJS heap. The original (unstripped)
      // `workflowCode` is still kept in this host-side scope and is used
      // by `remapErrorStack` on workflow failures below.
      workflowCode: workflowCodeForVM,
      compactEngine,
      workflowId,
      workflowRun,
      events,
      existingSnapshot,
      worldCapabilities: world.capabilities,
      encryptionKey,
      port,
      runInput,
    });
    vmRestoreAndReplayMs = tick() - vmRestoreStart;
  } catch (err) {
    if (
      !existingSnapshot ||
      QuickJSAssetError.is(err) ||
      ReplayDivergenceError.is(err)
    )
      throw err;
    // Snapshot restore failed (corrupt bytes, incompatible quickjs-wasi
    // build across a redeploy without version-skew protection, ...).
    // Fall back to a fresh boot + full event replay — always correct,
    // since the event log is the source of truth.
    runtimeLogger.warn(
      'QuickJS runtime: snapshot restore failed, falling back to full replay',
      { workflowRunId: runId, message: (err as Error)?.message }
    );
    wfdiag('snapshot_restore_failed', { message: (err as Error)?.message });
    snapshotFallbackReason = 'restore_failed';
    // `snapshotStored` stays set: the unusable snapshot is still in
    // storage, and the terminal paths must delete it.
    existingSnapshot = null;
    // The refetched log below is the WHOLE run — the pre-snapshot count
    // no longer describes anything not already in events/seenEventIds.
    restoredEventCount = 0;
    // Refetch the FULL log (the earlier fetch started at the snapshot's
    // cursor), and tell the log view the VM is now fed all of it.
    const read = await listRunLogFrom(world, runId, null);
    eventsFetchedPages += read.pages;
    events = read.events;
    logView.markFed(events);
    if (read.covered) logView.setPosition(read.cursor, events.length);
    else logView.advanceCursor(read.cursor);
    session = await startQuickJSWorkflow({
      requireEventClaims: true,
      loadAsset: params.loadAsset,
      workflowCode: workflowCodeForVM,
      compactEngine,
      workflowId,
      workflowRun,
      events,
      worldCapabilities: world.capabilities,
      encryptionKey,
      port,
      runInput,
    });
  }
  let result = session.result;
  params.replayRecoveryReporter?.activate();
  const snapshotRestoreMs = Math.round(snapshotLoadMs + vmRestoreAndReplayMs);

  if (existingSnapshot) {
    runtimeLogger.info('QuickJS runtime: restored VM snapshot', {
      workflowRunId: runId,
      deltaEvents: events.length,
      loadMs: snapshotLoadMs,
      restoreMs: snapshotRestoreMs,
    });
  }
  if (session.phases) {
    parentSpan?.setAttributes({
      ...Attribute.QuickJSWasmCompileMs(session.phases.wasmCompileMs),
      ...Attribute.QuickJSBaseline(session.phases.baseline),
      ...Attribute.QuickJSBaselineMs(session.phases.baselineMs),
      ...Attribute.QuickJSVmBootMs(session.phases.vmBootMs),
      ...Attribute.QuickJSReplayMs(session.phases.replayMs),
      ...Attribute.QuickJSEventsReplayed(session.phases.eventsReplayed),
    });
  }
  if (snapshotThreshold > 0) {
    parentSpan?.setAttributes({
      ...Attribute.QuickJSSnapshotRestored(!!existingSnapshot),
      ...(existingSnapshot
        ? {
            ...Attribute.QuickJSSnapshotDeltaEvents(events.length),
            ...Attribute.QuickJSSnapshotLoadMs(snapshotLoadMs),
            ...Attribute.QuickJSSnapshotRestoreMs(snapshotRestoreMs),
          }
        : {}),
      ...(snapshotFallbackReason
        ? Attribute.QuickJSSnapshotFallbackReason(snapshotFallbackReason)
        : {}),
    });
  }

  runtimeLogger.debug('QuickJS runtime: VM returned', {
    workflowRunId: runId,
    completed: !!result.completed,
    suspended: !!result.suspended,
    failed: !!result.failed,
    pendingOpsCount: result.suspended?.pendingOperations?.length,
  });

  wfdiag('vm_returned', {
    outcome: result.completed
      ? 'completed'
      : result.suspended
        ? 'suspended'
        : result.failed
          ? 'failed'
          : 'unknown',
    pendingOpsCount: result.suspended?.pendingOperations?.length ?? 0,
    pendingOpSummary: result.suspended?.pendingOperations?.map((p) => ({
      type: p.type,
      correlationId: p.correlationId,
      hasCreatedEvent: p.hasCreatedEvent,
      ...(p.type === 'step' ? { stepId: (p as PendingStep).stepId } : {}),
    })),
    failureMessage: result.failed?.message,
    failureName: result.failed?.name,
  });

  // ---- Inline continuation loop ----
  //
  // While the workflow is suspended, this loop keeps the VM alive and
  // makes as much forward progress as possible within one invocation:
  //
  //   1. Dispatch durable side effects for the suspension's pending ops
  //      (step_created / hook_created / attr_set / wait_created /
  //      hook_received for aborts) and complete elapsed waits.
  //   2. Feed all newly recorded events (attr_set, hook_created, elapsed
  //      wait_completed, terminals written by concurrent invocations, ...)
  //      into the LIVE VM via session.continueWithEvents, resuming
  //      execution exactly where it left off, no fresh-VM re-replay.
  //      Cheap progress is fed BEFORE running step bodies so promise
  //      chains that are not gated on steps (hook.getConflict(),
  //      setAttributes(), racing sleeps) advance first and can surface
  //      additional pending steps for the same inline batch.
  //   3. Once no cheap progress remains, execute up to
  //      getMaxInlineSteps() steps created by THIS invocation inline (no
  //      queue round-trip), in parallel, with the replay budget paused
  //      during step bodies, mirroring the node:vm engine's inline
  //      replay loop. Overflow and retry/throttled steps are queued for
  //      background execution. A delayed wait-continuation message is
  //      enqueued for the soonest pending wait first, so racing timers
  //      fire on time (in a separate invocation) while step bodies block
  //      this one.
  //
  // The loop exits when the workflow settles, no forward progress is
  // possible in-process, the replay budget is exhausted, or the run is
  // gone.
  const seenEventIds = new Set<string>();
  for (const e of events) {
    if (e.eventId) seenEventIds.add(e.eventId);
  }
  // Events first seen after the initial log, for the repeated-step warning.
  const fedEvents: Event[] = [];
  // Events processed since the restored snapshot (or since run start when
  // booting fresh) — compared against snapshotThreshold at suspension
  // exit to decide whether to persist a new snapshot.
  let eventsProcessedSinceSnapshot = events.length;
  // Step cids already executed inline by this invocation.
  const executedStepIds = new Set<string>();
  // Steps for which THIS invocation already sent a queue message.
  const queuedStepIds = new Set<string>();
  // Aborts THIS invocation already recorded (hook_received written).
  // Guards against re-recording when the VM-side flag has not been
  // cleared yet within the same iteration.
  const recordedAbortIds = new Set<string>();
  // Waits for which THIS invocation already completed/scheduled work.
  const completedWaitIds2 = new Set<string>();
  // Inline-ownership state per step correlationId, derived from every
  // event this invocation observes (initial log + every feed): the
  // quickjs analog of the replay-derived ownership on the node engine's
  // StepInvocationQueueItem (see step-ownership.ts). Latest-wins:
  // events arrive in log order, so a later step_started overwrites the
  // stamp; a step_retrying lapses ownership permanently for the id.
  const stepOwnership = new Map<
    string,
    { owner?: string; startedAtMs?: number; sawRetrying: boolean }
  >();
  const observeEventsForOwnership = (observed: Event[]): void => {
    for (const e of observed) {
      if (e.correlationId === undefined) continue;
      if (e.eventType === 'step_started') {
        const owner =
          'eventData' in e &&
          e.eventData &&
          'ownerMessageId' in e.eventData &&
          typeof e.eventData.ownerMessageId === 'string'
            ? e.eventData.ownerMessageId
            : undefined;
        const prior = stepOwnership.get(e.correlationId);
        stepOwnership.set(e.correlationId, {
          owner,
          startedAtMs: e.createdAt ? +new Date(e.createdAt) : undefined,
          sawRetrying: prior?.sawRetrying ?? false,
        });
      } else if (e.eventType === 'step_retrying') {
        const prior = stepOwnership.get(e.correlationId);
        stepOwnership.set(e.correlationId, {
          ...(prior ?? {}),
          sawRetrying: true,
        });
      }
    }
  };
  observeEventsForOwnership(events);
  const scheduledWaitContinuations = new Set<string>();
  const maxInlineSteps = getMaxInlineSteps();
  const budget = new ReplayBudget();
  const workflowStartedAt = workflowRun.startedAt
    ? +workflowRun.startedAt
    : Date.now();
  const rootRunId =
    (workflowRun.attributes as Record<string, string> | undefined)?.[
      ROOT_RUN_ID_ATTRIBUTE
    ] ?? runId;
  let inlineStepsExecuted = 0;
  let runGone = false;
  // Set when this invocation wrote an event the workflow must consume to
  // make progress (attr_set, getConflict-awaited hook_created) and the
  // loop has not yet read it back, since eventually-consistent listings can
  // return 0 new events right after a write. If it is still set when the
  // loop exits suspended, the entrypoint requeues immediately instead of
  // exiting awaiting_external with the unblocking event already written
  // and nothing scheduled to read it.
  let pendingRequeueSignal = false;
  // Snapshot captured at suspension exit (threshold met), persisted
  // after the VM is disposed.
  let capturedSnapshot:
    | {
        data: Uint8Array;
        rngDraws: number;
        lastUlid: string | undefined;
        serdeRootPtr: number;
        clockMs: number;
        engineVersion: string;
        /** The log position the heap has consumed through. */
        eventsCursor: string;
        eventsThroughCursor: number;
        /** Live QuickJS heap at capture (see `SnapshotMetadata.heapBytes`). */
        heapBytes?: number;
      }
    | undefined;
  // Set when an inline step's lazy claim came back `throttled`: the exit
  // defers a fresh orchestrator invocation by this many seconds (the longest
  // backoff in the batch) instead of handing the step to the queue.
  let throttledReplaySeconds: number | undefined;

  /**
   * Fetch all events not yet processed by the live VM (log order), reading
   * from where the log was last read to. A World's cursor never passes a
   * position whose writer is still in flight, so reading forward from it
   * cannot skip an event; the id set is what makes a re-read of the same
   * span (after a queued page or a delta moved the view ahead of the cursor)
   * harmless.
   */
  const fetchUnseenEvents = async (): Promise<Event[]> => {
    const unseen: Event[] = [];
    let cursor: string | null = logView.logCursor;
    // Every event listed from the view's cursor (seen or not) is covered
    // by the cursor this read ends at.
    let listed = 0;
    let listedWithoutCursor = false;
    let hasMore = true;
    while (hasMore) {
      const response = await world.events.list({
        runId,
        pagination: {
          sortOrder: 'asc',
          cursor: cursor ?? undefined,
          limit: 1000,
        },
        resolveData: REPLAY_RESOLVE_DATA,
      });
      for (const e of response.data) {
        if (e.eventId && seenEventIds.has(e.eventId)) continue;
        if (e.eventId) seenEventIds.add(e.eventId);
        unseen.push(e);
        fedEvents.push(e);
      }
      if (response.cursor) {
        cursor = response.cursor;
        listed += response.data.length;
      } else if (response.data.length > 0) {
        // Events with no cursor after them: how many events the cursor
        // covers is no longer known (snapshot saves stop for this
        // invocation).
        listedWithoutCursor = true;
      }
      hasMore = response.data.length > 0 && response.cursor != null;
    }
    logView.advanceCursor(cursor, listedWithoutCursor ? undefined : listed);
    logView.markFed(unseen);
    observeEventsForOwnership(unseen);
    return unseen;
  };

  /**
   * Events a World handed back on this invocation's writes that the VM can
   * take now: the contiguous run above what it has (see
   * `QuickJSLogView.takeContiguous`). Delivered ahead of `fetchUnseenEvents`
   * so a write's response, not a listing, is what usually carries the log
   * forward, which is the round-trip the page exists to save. Empty when
   * nothing is queued or the next position is not in hand, and the caller
   * lists.
   */
  const takeQueuedEvents = (): Event[] => {
    const queued = logView.takeContiguous();
    for (const e of queued) {
      if (e.eventId && !seenEventIds.has(e.eventId)) fedEvents.push(e);
      if (e.eventId) seenEventIds.add(e.eventId);
    }
    observeEventsForOwnership(queued);
    return queued;
  };

  try {
    let iteration = 0;
    while (result.suspended && !runGone && !budget.isExhausted()) {
      iteration++;
      // Re-check the event ceiling every turn: the loop appends events on
      // each continueWithEvents, so a single invocation can otherwise grow
      // the log arbitrarily far past the operator's limit (the node engine
      // re-checks per replay for the same reason). `seenEventIds` counts
      // every event this invocation has observed: initial log + all
      // feeds.
      if (
        maxEventsLimit !== undefined &&
        restoredEventCount + seenEventIds.size >= maxEventsLimit
      ) {
        throw new MaxEventsExceededError(
          restoredEventCount + seenEventIds.size,
          maxEventsLimit
        );
      }
      // The VM runs on in this invocation, so count the steps it was fed
      // since the last turn (the call before the VM started saw only the
      // initial log).
      if (fedEvents.length > 0) {
        maybeWarnRepeatedSteps({
          runId,
          workflowName,
          events: fedEvents.splice(0),
          partial: true,
          eventCount: () => restoredEventCount + seenEventIds.size,
        });
      }
      const pendingOperations = result.suspended.pendingOperations;

      // Select this turn's inline candidates BEFORE dispatch: fresh steps
      // (no step_created yet) that this invocation hasn't already handled.
      // Their step_created is deliberately NOT written by dispatch: the
      // inline claim below is a lazy step_started carrying the input,
      // which the world applies as an atomic create-claim. A concurrent
      // invocation racing on the same fresh step loses that claim with
      // EntityConflictError and skips, so step bodies cannot double-run
      // (previously both invocations bare-started the step after one lost
      // the swallowed step_created race).
      const freshSteps = pendingOperations.filter(
        (op): op is PendingStep =>
          op.type === 'step' &&
          !op.hasCreatedEvent &&
          !executedStepIds.has(op.correlationId) &&
          !queuedStepIds.has(op.correlationId)
      );
      // Steps whose input refused to serialize (see
      // PendingStep.serializationError) never execute: they must not be
      // inline-claimed (a lazy step_started would need the input that
      // failed) nor queued. Dispatch below finalizes them as step_created
      // + step_failed instead; only healthy steps compete for inline
      // slots and overflow.
      const healthySteps = freshSteps.filter(
        (step) => !step.serializationError
      );
      const inlineCandidates =
        maxInlineSteps <= 0 ? [] : healthySteps.slice(0, maxInlineSteps);
      const inlineClaimCids = new Set(
        inlineCandidates.map((step) => step.correlationId)
      );

      // 1. Durable side effects for this suspension's pending ops.
      const opsToDispatch = pendingOperations.map((op) =>
        op.type === 'hook' &&
        (op as PendingHook).abortRequested &&
        recordedAbortIds.has(op.correlationId)
          ? ({ ...op, abortRequested: false } as PendingOperation)
          : op
      );
      for (const op of pendingOperations) {
        if (op.type === 'hook' && (op as PendingHook).abortRequested) {
          recordedAbortIds.add(op.correlationId);
        }
      }
      // Steps beyond the inline cap are handed to the queue in the same
      // turn their step_created is written: the dispatch below writes it,
      // and they are queued right after, in parallel. This must all happen BEFORE
      // the event feed below: the feed always observes those
      // step_created writes as unseen events and `continue`s, so a
      // handoff placed after it is unreachable on the only iteration
      // that still classifies these steps as fresh: next turn they carry
      // hasCreatedEvent and would never be queued at all (the wedge behind
      // promiseRaceStressTestWorkflow hanging in the quickjs CI legs). The
      // step-identity-scoped idempotency key makes repeats harmless.
      const overflowSteps = healthySteps.slice(inlineCandidates.length);
      const dispatched = await dispatchPendingOps({
        eventSpecVersion: SPEC8_EVENT_SPEC_VERSION,
        stampCreations: false,
        requeueOnHookConflict: true,
        world,
        runId,
        workflowRun,
        encryptionKey,
        namespace,
        nextTraceCarrier,
        createEvent,
        ...(logView.tracking && typeof logView.logCursor === 'string'
          ? { deltaCursor: logView.logCursor }
          : {}),
        pendingOperations: opsToDispatch,
        skipStepCreation: inlineClaimCids,
        finalizeUnserializableSteps: true,
        wfdiag,
      });
      if (
        dispatched.createdAttributeEvent ||
        dispatched.createdGetConflictHook
      ) {
        pendingRequeueSignal = true;
      }
      // A finalized unserializable step has terminal events durably
      // written but no execution message anywhere: if the feed below
      // doesn't surface them (eventually-consistent listing) and the loop
      // exits, nothing would ever re-invoke the run to observe the
      // failure. Raise the requeue signal (same mechanism as inline
      // terminals) and mark the steps handled so later turns don't
      // re-finalize or backstop-queue them.
      if (dispatched.failedSerializationStepCids.size > 0) {
        pendingRequeueSignal = true;
        for (const cid of dispatched.failedSerializationStepCids) {
          executedStepIds.add(cid);
        }
      }

      await Promise.all(
        overflowSteps.map((step) => {
          queuedStepIds.add(step.correlationId);
          return queueStepMessage({
            world,
            runId,
            workflowRun,
            step,
            namespace,
            nextTraceCarrier,
            purpose: 'dispatch',
            wfdiag,
          });
        })
      );

      // Complete elapsed waits so their wait_completed events are picked
      // up by the feed below (instead of a queue re-invocation).
      const waitCompletePromises: Promise<void>[] = [];
      for (const op of pendingOperations) {
        if (op.type !== 'wait') continue;
        const wait = op as PendingWait;
        if (completedWaitIds2.has(wait.correlationId)) continue;
        if (new Date(wait.resumeAt).getTime() - Date.now() > 0) continue;
        completedWaitIds2.add(wait.correlationId);
        waitCompletePromises.push(
          (async () => {
            try {
              await createEvent({
                eventType: 'wait_completed',
                specVersion: SPEC8_EVENT_SPEC_VERSION,
                correlationId: wait.correlationId,
              });
            } catch (err) {
              if (EntityConflictError.is(err)) return;
              throw err;
            }
          })()
        );
      }
      if (waitCompletePromises.length > 0) {
        await Promise.all(waitCompletePromises);
      }

      // 2. Cheap progress first: feed newly recorded events into the live
      // VM before blocking on step bodies. What the writes above handed back
      // is delivered first, and a listing runs when the queue does not reach
      // the next position. A report changes what is fed first, not whether
      // this listing happens: after a queued page is fed, this branch
      // `continue`s, and the next iteration finds the queue empty and lists
      // from a cursor a report does not advance (re-reading the reported
      // span, deduped on `seenEventIds`). Only the inline delta below, which
      // does advance the cursor, saves a listing outright. Same shape as the
      // node engine.
      {
        const queued = takeQueuedEvents();
        const newEvents =
          queued.length > 0 ? queued : await fetchUnseenEvents();
        if (newEvents.length > 0) {
          // The listing caught up with this invocation's writes, so any
          // attr_set / getConflict hook_created has been (or is being)
          // consumed by the live VM, so no external requeue is needed.
          pendingRequeueSignal = false;
          eventsProcessedSinceSnapshot += newEvents.length;
          result = await session.continueWithEvents(newEvents);
          wfdiag('inline_iteration', {
            iteration,
            phase: 'feed',
            fedEvents: newEvents.length,
            fedFrom: queued.length > 0 ? 'write-response' : 'list',
            outcome: result.completed
              ? 'completed'
              : result.failed
                ? 'failed'
                : 'suspended',
          });
          continue;
        }
      }

      // 3. No cheap progress left, so execute steps inline.
      const stepOps = pendingOperations.filter(
        (op): op is PendingStep => op.type === 'step'
      );
      // Steps created by an EARLIER invocation (or an earlier turn) that
      // are still pending, with no work owned by THIS invocation. Mirror
      // the node engine's ownership decision table (step-ownership.ts),
      // NOT a deliveryAttempt gate: worlds advance the attempt counter on
      // routine redeliveries (world-local counts every handled response),
      // so attempt > 1 is the common case and would fire backstops at
      // steps actively executing inline in a live invocation.
      //
      //   - Ownership lease ACTIVE, held by ANOTHER message → the step is
      //     (presumably) executing inline in a live invocation. Arm a
      //     DELAYED backstop for the lease remainder, keyed to the
      //     ownership epoch (a refreshed lease re-arms a fresh backstop
      //     instead of deduping against the in-flight one). If the owner
      //     completes normally, the backstop delivery resolves the step
      //     as 'skipped'.
      //   - Ownership lease ACTIVE, held by THIS message → this delivery
      //     is the owner's redelivery; the claimant crashed
      //     mid-execution. Dispatch immediately for background recovery.
      //   - No stamp / lease EXPIRED / step_retrying observed → the step
      //     is queue-owned or orphaned. Dispatch immediately; the
      //     step-identity-scoped idempotency key dedupes against the
      //     original handoff.
      const nowMs = Date.now();
      for (const step of stepOps) {
        if (!step.hasCreatedEvent) continue;
        if (executedStepIds.has(step.correlationId)) continue;
        if (queuedStepIds.has(step.correlationId)) continue;
        const ownership = stepOwnership.get(step.correlationId);
        const ownershipActive =
          ownership !== undefined &&
          ownership.owner !== undefined &&
          !ownership.sawRetrying;
        let leaseRemainingSeconds = 0;
        if (ownershipActive && ownership.startedAtMs !== undefined) {
          const leaseSeconds = getInlineOwnershipLeaseSeconds();
          leaseRemainingSeconds = Math.min(
            leaseSeconds,
            Math.max(
              0,
              Math.ceil(
                (ownership.startedAtMs + leaseSeconds * 1000 - nowMs) / 1000
              )
            )
          );
        }
        if (
          ownershipActive &&
          ownership.owner !== ownerMessageId &&
          leaseRemainingSeconds > 0
        ) {
          queuedStepIds.add(step.correlationId);
          await queueStepMessage({
            world,
            runId,
            workflowRun,
            step,
            delaySeconds: leaseRemainingSeconds,
            namespace,
            nextTraceCarrier,
            purpose: `backstop:${ownership.startedAtMs}`,
            wfdiag,
          });
        } else {
          queuedStepIds.add(step.correlationId);
          await queueStepMessage({
            world,
            runId,
            workflowRun,
            step,
            namespace,
            nextTraceCarrier,
            purpose: 'dispatch',
            wfdiag,
          });
        }
      }

      if (inlineCandidates.length === 0) {
        // No in-process progress possible: the run awaits an external
        // stimulus (hook payload, queued step, wait timer).
        break;
      }

      // Racing timers must fire on time while step bodies block this
      // invocation: enqueue a delayed continuation for the soonest
      // pending wait (a separate invocation writes its wait_completed at
      // the right log position, the same mechanism as the node:vm engine's
      // wait-continuation dispatch).
      let soonestWait: { correlationId: string; seconds: number } | undefined;
      for (const op of pendingOperations) {
        if (op.type !== 'wait') continue;
        const wait = op as PendingWait;
        if (scheduledWaitContinuations.has(wait.correlationId)) continue;
        // Waits whose wait_completed THIS invocation already wrote (the
        // elapsed-wait pass above) are done: the event just hasn't fed
        // back into the VM yet. No continuation needed.
        if (completedWaitIds2.has(wait.correlationId)) continue;
        const resumeMs = new Date(wait.resumeAt).getTime() - Date.now();
        // An already-elapsed wait MUST still get a continuation (clamped
        // to the 1s minimum, exactly like the node engine's
        // `Math.max(1000, resumeAtMs - now)`), not be skipped: a wait
        // whose deadline falls between this iteration's elapsed-wait
        // pass (which saw it as still pending and wrote nothing) and
        // this sweep would otherwise get NEITHER a wait_completed NOR a
        // continuation, and the inline batch below then blocks this
        // invocation for the full step duration with no wake armed
        // anywhere. For `Promise.race(step, sleep)` that silently hands
        // the race to the step: the sleep's wait_completed is never
        // written and the run completes with the wrong winner. The
        // window between the two checks spans this iteration's dispatch
        // + feed round-trips, so on network-backed worlds (world-vercel)
        // a short sleep lands in it routinely, observed as a ~50%
        // sleepWinsRaceWorkflow failure rate in the Vercel e2e legs,
        // while world-local's sub-ms round-trips masked it locally. The
        // continuation invocation's pre-VM elapsed check writes the
        // wait_completed ~1s later.
        const seconds = Math.max(1, Math.ceil(resumeMs / 1000));
        if (!soonestWait || seconds < soonestWait.seconds) {
          soonestWait = { correlationId: wait.correlationId, seconds };
        }
      }
      if (soonestWait) {
        scheduledWaitContinuations.add(soonestWait.correlationId);
        const attempt = nextWaitContinuationAttempt(soonestWait.correlationId);
        await queueMessage(
          world,
          getWorkflowQueueName(workflowRun.workflowName, namespace),
          {
            runId,
            traceCarrier: await nextTraceCarrier(),
            requestedAt: new Date(),
            runSpecVersion: workflowRun.specVersion ?? SPEC_VERSION_LEGACY,
            waitContinuation: {
              correlationId: soonestWait.correlationId,
              attempt,
            },
          },
          getWaitContinuationDispatch(
            soonestWait.seconds,
            soonestWait.correlationId,
            Date.now(),
            attempt
          )
        );
        wfdiag('wait_continuation_scheduled', {
          correlationId: soonestWait.correlationId,
          delaySeconds: soonestWait.seconds,
          attempt,
        });
      }

      // Execute the inline batch in parallel. The replay budget is
      // paused while step bodies run: step duration is bounded by the
      // platform function duration, not the replay timeout. NOTE (by
      // design): with the budget parked per batch, the only bound on how
      // many inline steps one invocation can chain is the platform's
      // function timeout: the SDK deliberately imposes no cap of its
      // own, matching the node:vm engine, where a long sequential
      // workflow likewise runs step-by-step until the platform reclaims
      // the invocation and a redelivery resumes from the log.
      // Inline delta: a single inline step's terminal write asks the World
      // for everything after the cursor this view holds, so the step's own
      // events (and anything interleaved) arrive on the write's response and
      // the feed below needs no listing. Same gate as the node engine's
      // `requestInlineDelta` (runtime.ts), translated to this loop's terms:
      //
      // - This step is the only step outstanding: no overflow sibling queued
      //   this iteration, no unserializable sibling, no step from an earlier
      //   invocation handed to the queue above. Several writers each diffing
      //   against the same cursor would produce deltas of which only the
      //   first could be taken.
      // - No wait is pending. A `wait_completed` is a resolution the
      //   workflow is waiting on rather than an event it can observe one
      //   iteration late, so a delta that predates it would settle the
      //   sleep from a view that does not hold its completion; the listing
      //   after the step is what reads it in order.
      // - The log has a cursor to name (tracking on, something read).
      const hasPendingWait = pendingOperations.some(
        (op) =>
          op.type === 'wait' &&
          !completedWaitIds2.has((op as PendingWait).correlationId)
      );
      const inlineDeltaSinceCursor =
        stepOps.length === 1 &&
        freshSteps.length === 1 &&
        inlineCandidates.length === 1 &&
        !hasPendingWait &&
        logView.tracking &&
        typeof logView.logCursor === 'string'
          ? logView.logCursor
          : undefined;
      budget.pause();
      let outcomes: StepExecutionResult[];
      try {
        outcomes = await Promise.all(
          inlineCandidates.map((step) =>
            runStepSingleFlight(
              runId,
              step.correlationId,
              () =>
                (async () =>
                  executeStep({
                    world,
                    workflowRunId: runId,
                    workflowDeploymentId: workflowRun.deploymentId,
                    workflowName: workflowRun.workflowName,
                    workflowStartedAt,
                    requestId,
                    rootRunId,
                    stepId: step.correlationId,
                    stepName: step.stepId,
                    encryptionKey,
                    runSpecVersion: workflowRun.specVersion,
                    // Lazy inline claim: step_created is deferred (dispatch
                    // skipped it) and this step_started carries the input,
                    // so the world creates the step atomically:
                    // exactly-one-owner. A concurrent claimant gets
                    // EntityConflictError → { type: 'skipped' } and never
                    // runs the body. Mirrors the node engine's inline path.
                    lazyStepInput: await encryptSerializedData(
                      step.input,
                      encryptionKey
                    ),
                    stateContext: step.input
                      ? await session.inlineState?.forInput(step.input, () =>
                          recoverStateContext(runId, encryptionKey, step.input)
                        )
                      : undefined,
                    // Ownership stamp: wake replays see the body as in
                    // flight in this invocation and arm a delayed backstop
                    // instead of immediately requeueing the step.
                    ownerMessageId,
                    // A lazy step is brand-new by construction: first
                    // attempt.
                    authoritativeAttempt: 1,
                    ...(inlineDeltaSinceCursor !== undefined
                      ? { inlineDeltaSinceCursor }
                      : {}),
                  }))(),
              // Its retry goes out under its own `retry:1` key (below), not
              // the dispatch key, so no waiting delivery may carry it.
              { logLevel: 'debug' }
            )
          )
        );
      } finally {
        budget.resume();
      }
      inlineStepsExecuted += inlineCandidates.length;

      for (let i = 0; i < inlineCandidates.length; i++) {
        const step = inlineCandidates[i];
        const outcome = outcomes[i];
        executedStepIds.add(step.correlationId);
        if (
          outcome.type === 'completed' &&
          outcome.inlineDelta !== undefined &&
          inlineDeltaSinceCursor !== undefined
        ) {
          const advanced = logView.absorbDelta(
            inlineDeltaSinceCursor,
            outcome.inlineDelta
          );
          wfdiag('inline_delta_absorbed', {
            iteration,
            correlationId: step.correlationId,
            events: outcome.inlineDelta.events.length,
            hasMore: outcome.inlineDelta.hasMore,
            cursorAdvanced: advanced,
          });
        }
        if (outcome.type === 'throttled') {
          // The lazy `step_started` (the write that would have created the
          // step from its input) was rejected, so the step does NOT exist.
          // Handing it to the queue as a background step would send a bare
          // `step_started` the world rejects with "step not found" on every
          // delivery until the ceiling, with no input left to recover it
          // from. Mirror the node engine instead: defer a fresh orchestrator
          // invocation by the backoff, whose replay re-attempts the step
          // inline WITH its input (its step_created is deferred anew).
          throttledReplaySeconds = Math.max(
            throttledReplaySeconds ?? 0,
            outcome.timeoutSeconds
          );
        } else if (outcome.type === 'retry') {
          // The step's start succeeded, so it exists: hand it to the queue
          // with the requested backoff:
          // background delivery drives the retry from here.
          queuedStepIds.add(step.correlationId);
          await queueStepMessage({
            world,
            runId,
            workflowRun,
            step,
            delaySeconds: outcome.timeoutSeconds,
            namespace,
            nextTraceCarrier,
            // Suffixed key: this step was inline-claimed, so no dispatch
            // publish exists under the dispatch key, but suffixing
            // keeps the retry enqueueable even if a world retired a
            // historical key for this step (see the purpose docs above).
            purpose: 'retry:1',
            wfdiag,
          });
        } else if (outcome.type === 'gone') {
          runGone = true;
        }
        // 'skipped': a concurrent invocation won the lazy create-claim and
        // owns the body. Marked executed above so this invocation never
        // re-claims it; the winner's terminal events arrive via the feed
        // (or drive a separate invocation).
      }
      wfdiag('inline_steps_executed', {
        iteration,
        count: inlineCandidates.length,
        outcomes: outcomes.map((o) => o.type),
      });
      // A throttled claim ends this invocation: the deferred replay picks up
      // the batch's other terminals along with the retried step, and the
      // backoff is what the throttle asked for.
      if (throttledReplaySeconds !== undefined) break;

      // Feed the inline batch's terminal events into the live VM. When
      // the eventually-consistent listing has not surfaced them yet,
      // exiting must NOT ack silently: the terminals this invocation just
      // caused are durably written with no queue message left to consume
      // them (inline steps have none), so an awaiting_external exit would
      // park the run 'running' with all its steps complete. Raise the
      // requeue signal so the suspended exit schedules a fresh immediate
      // invocation whose fresh read picks the terminals up. Outcomes that
      // wrote no terminal ('skipped': a concurrent claimant owns the
      // body; 'gone'; 'retry': a queue message exists) don't
      // need it, but signaling on them too only costs a no-op invocation
      // in an already-rare lag window.
      const queued = takeQueuedEvents();
      const newEvents = queued.length > 0 ? queued : await fetchUnseenEvents();
      if (newEvents.length === 0) {
        pendingRequeueSignal = true;
        break;
      }
      eventsProcessedSinceSnapshot += newEvents.length;
      result = await session.continueWithEvents(newEvents);

      wfdiag('inline_iteration', {
        iteration,
        phase: 'steps',
        fedEvents: newEvents.length,
        outcome: result.completed
          ? 'completed'
          : result.failed
            ? 'failed'
            : 'suspended',
        budgetExhausted: budget.isExhausted(),
      });
    }
    if (snapshotThreshold > 0 && result.suspended) {
      // Remember whether a snapshot can exist for this run yet, so the
      // next invocation in this process can skip a guaranteed-miss load.
      noteSnapshotThresholdProgress(
        runId,
        !existingSnapshot &&
          restoredEventCount + seenEventIds.size < snapshotThreshold
      );
    }
    // Capture the VM memory for persistence while the session is still
    // alive. The (compress → encrypt → save) pipeline runs after the VM
    // is disposed — only the byte capture needs the live session.
    // The saved log position is the view's read cursor and the number of
    // events it covers. Every event up to that cursor must already be in
    // the heap: nothing may still be queued for delivery (an inline delta
    // can move the cursor past events the VM hasn't been given yet), and
    // the count must be known. Events fed beyond the cursor are fine: a
    // restore re-feeds them, which is harmless, and counts them once.
    const positionCursor = logView.logCursor;
    const positionCount = logView.eventsThroughCursor;
    if (
      snapshotThreshold > 0 &&
      result.suspended &&
      !runGone &&
      eventsProcessedSinceSnapshot >= snapshotThreshold &&
      positionCursor !== null &&
      positionCount !== undefined &&
      logView.bufferedCount === 0 &&
      // Once oversized, always oversized (linear memory never shrinks):
      // skip BEFORE the capture, which copies the full heap.
      !oversizedSnapshotRuns.has(runId)
    ) {
      try {
        capturedSnapshot = {
          ...session.snapshot(),
          eventsCursor: positionCursor,
          eventsThroughCursor: positionCount,
          heapBytes: liveHeapBytes(session),
        };
        if (capturedSnapshot.data.byteLength > MAX_SNAPSHOT_PLAINTEXT_BYTES) {
          // A heap this large costs more to store/decompress than the
          // replay it saves — skip the save (full replay remains correct)
          // and make the skip visible. Latch so later suspensions of
          // this run skip the capture itself.
          latchOversizedSnapshotRun(runId);
          runtimeLogger.warn(
            'QuickJS runtime: snapshot exceeds the size ceiling, skipping persist for the rest of this run',
            {
              workflowRunId: runId,
              plaintextBytes: capturedSnapshot.data.byteLength,
              maxBytes: MAX_SNAPSHOT_PLAINTEXT_BYTES,
            }
          );
          capturedSnapshot = undefined;
        }
      } catch (err) {
        runtimeLogger.warn('QuickJS runtime: snapshot capture failed', {
          workflowRunId: runId,
          message: (err as Error)?.message,
        });
      }
    }
  } finally {
    session.dispose();
  }

  if (capturedSnapshot && snapshotsStorage) {
    // Persist: seal (frame with the restore-relevant metadata) →
    // compress (QuickJS heaps compress ~4x) → encrypt → save. Failures
    // are non-fatal — the run still makes progress via full replay; the
    // next qualifying suspension retries. Moved off the response path via
    // waitUntil: only the byte capture needed the live session; the
    // pipeline runs post-response so a multi-MB heap doesn't delay the
    // next step's pickup. (The capture above is skipped when the log
    // position isn't exact yet; the next qualifying suspension retries.)
    const snapshot = capturedSnapshot;
    const metadata: SnapshotMetadata = {
      eventsCursor: snapshot.eventsCursor,
      createdAt: new Date(),
      eventCount: snapshot.eventsThroughCursor,
      rngDraws: snapshot.rngDraws,
      lastUlid: snapshot.lastUlid,
      serdeRootPtr: snapshot.serdeRootPtr,
      clockMs: snapshot.clockMs,
      engineVersion: snapshot.engineVersion,
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      heapBytes: snapshot.heapBytes,
    };
    snapshotStored = true;
    safeWaitUntil(
      trace('workflow.quickjs.snapshot.save', async (span) => {
        // Yield PAST the current tick before touching the bytes: this
        // runs synchronously up to its first real await, and the point of
        // waitUntil here is to let the response flush first. (The seal's
        // compression uses the async zstd path, so the compression itself
        // doesn't block the event loop either.)
        await new Promise((resolve) => setImmediate(resolve));
        const t0 = tick();
        // Compress against the deployment's baseline heap when there is
        // one: a run's heap mostly repeats it, so only the run's own state
        // is stored. Respects WORKFLOW_QUICKJS_BASELINE_SNAPSHOT=0 (no
        // baseline is prepared for this purpose alone).
        const dictionary =
          isQuickJSBaselineSnapshotEnabled() &&
          isSnapshotDictionaryCompressionAvailable()
            ? await getQuickJSBaselineDictionary(
                workflowCodeForVM,
                workflowId,
                params.loadAsset
              ).catch(warnDictionaryFailure)
            : undefined;
        if (dictionary) metadata.baselineDigest = dictionary.digest;
        // Informational (not sealed): lets the World report the heap size
        // the size ceiling applies to.
        metadata.plaintextBytes = snapshot.data.byteLength;
        const toStore = await sealSnapshot({
          runId,
          heap: snapshot.data,
          metadata,
          encryptionKey,
          dictionary,
        });
        await snapshotsStorage.save(runId, toStore, metadata);
        // A concurrent invocation may have finished the run while this
        // save was in flight, after its own terminal cleanup ran: a
        // snapshot saved for a finished run is never read or deleted
        // again. The terminal paths write the run's terminal event before
        // they delete, so a save that lands after that delete sees the
        // terminal status here and removes itself.
        const status = await world.runs
          .get(runId, { resolveData: 'none' })
          .then((run) => run.status)
          .catch(() => undefined);
        const finished =
          status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled';
        if (finished) await snapshotsStorage.delete(runId);
        const saveMs = Math.round(tick() - t0);
        span?.setAttributes({
          ...Attribute.WorkflowRunId(runId),
          ...Attribute.QuickJSSnapshotSaveMs(saveMs),
          ...Attribute.QuickJSSnapshotPlaintextBytes(snapshot.data.byteLength),
          ...Attribute.QuickJSSnapshotStoredBytes(toStore.byteLength),
        });
        wfdiag('snapshot_saved', {
          plaintextBytes: snapshot.data.byteLength,
          storedBytes: toStore.byteLength,
          eventsCursor: snapshot.eventsCursor,
          eventsProcessedSinceSnapshot,
          rngDraws: snapshot.rngDraws,
          durationMs: saveMs,
          deletedForFinishedRun: finished,
        });
      }),
      (err) => {
        runtimeLogger.warn('QuickJS runtime: snapshot save failed', {
          workflowRunId: runId,
          message: (err as Error)?.message,
        });
      }
    );
  }

  parentSpan?.setAttributes({
    ...Attribute.QuickJSInlineSteps(inlineStepsExecuted),
  });

  // The run reached a terminal state: its snapshot (if any) is dead
  // weight, so delete it best-effort, off the response path (after the
  // terminal event is written; see the save pipeline for why that order
  // matters). A snapshot can exist when one was found or saved by this
  // invocation, or when the log has reached the threshold, since any
  // invocation may have saved one from then on (including a concurrent
  // one whose save hasn't landed yet, which checks the run's status after
  // it lands). Runs whose log never reached the threshold pay nothing.
  // Runs that end with no invocation observing it (cancelled externally)
  // are left to the World: storage-side retention is the backstop there.
  const scheduleSnapshotDelete = (): void => {
    forgetRunAtSnapshotThreshold(runId);
    runsBelowSnapshotThreshold.delete(runId);
    if (!snapshotsStorage) return;
    const mayExist =
      snapshotStored ||
      (snapshotPolicyThreshold > 0 &&
        restoredEventCount + seenEventIds.size >= snapshotPolicyThreshold);
    if (!mayExist) return;
    safeWaitUntil(
      Promise.resolve().then(() => snapshotsStorage.delete(runId)),
      (err) => {
        runtimeLogger.debug('QuickJS runtime: snapshot delete failed', {
          workflowRunId: runId,
          message: (err as Error)?.message,
        });
      }
    );
  };

  if (result.completed) {
    // Workflow completed
    runtimeLogger.info('QuickJS runtime: workflow completed', {
      workflowRunId: runId,
    });
    parentSpan?.setAttributes({
      ...Attribute.QuickJSOutcome('completed'),
    });

    // Flush leftover pending side effects (abort recordings and fire-and-forget
    // attribute/hook events) BEFORE writing run_completed. Mirrors the node:vm
    // engine's drainPendingQueueItems.
    // Drain failures are swallowed: the workflow's own outcome is the
    // source of truth.
    if (result.completed.drainOperations?.length) {
      try {
        await dispatchPendingOps({
          eventSpecVersion: SPEC8_EVENT_SPEC_VERSION,
          stampCreations: false,
          requeueOnHookConflict: true,
          world,
          runId,
          workflowRun,
          encryptionKey,
          namespace,
          nextTraceCarrier,
          // Plain create: the run is ending, nothing replays its log, so a
          // page handed back here would be read by no one.
          createEvent: terminalCreateEvent,
          pendingOperations: result.completed.drainOperations,
          wfdiag,
        });
      } catch (err) {
        runtimeLogger.warn('QuickJS runtime: terminal drain failed', {
          workflowRunId: runId,
          message: (err as Error)?.message,
        });
      }
    }

    // Create run_completed event.
    // The VM serializes the workflow result as format-prefixed devalue bytes
    // ("devl" + devalue) with no encryption (the VM has no access to the
    // CryptoKey). Host-side encryption is applied here so that `run_completed`
    // events have the same `encr`-prefixed payload shape that the node:vm
    // engine's `dehydrateWorkflowReturnValue` produces.
    try {
      await terminalCreateEvent({
        eventType: 'run_completed',
        specVersion: SPEC8_EVENT_SPEC_VERSION,
        eventData: {
          output: await encryptSerializedData(
            result.completed.result,
            encryptionKey
          ),
        },
      });
      wfdiag('exit_completed', { result: 'run_completed_written' });
      scheduleSnapshotDelete();
    } catch (err) {
      if (EntityConflictError.is(err) || RunExpiredError.is(err)) {
        runtimeLogger.warn(
          'Workflow already finished, skipping run_completed',
          { workflowRunId: runId }
        );
        wfdiag('exit_completed', { result: 'already_finished' });
        scheduleSnapshotDelete();
        return;
      }
      wfdiag('exit_completed_error', {
        errorName: (err as Error)?.name,
        errorMessage: (err as Error)?.message,
      });
      throw err;
    }
    await afterRunCompleted(world, workflowRun, workflowName);
  } else if (result.suspended) {
    // Workflow still suspended after the inline loop. All durable side
    // effects for the final suspension state were already dispatched by
    // the loop; what remains is deciding how the run gets re-invoked.
    const { pendingOperations } = result.suspended;

    runtimeLogger.info('QuickJS runtime: workflow suspended', {
      workflowRunId: runId,
      inlineStepsExecuted,
      pendingSteps: pendingOperations.filter((p) => p.type === 'step').length,
      pendingWaits: pendingOperations.filter((p) => p.type === 'wait').length,
      pendingOps: pendingOperations.map((p) => ({
        type: p.type,
        correlationId: p.correlationId,
        hasCreatedEvent: p.hasCreatedEvent,
        ...(p.type === 'step' ? { stepId: (p as PendingStep).stepId } : {}),
      })),
    });

    parentSpan?.setAttributes({
      ...Attribute.QuickJSOutcome('suspended'),
      ...Attribute.QuickJSPendingOpsCount(pendingOperations.length),
    });

    if (runGone) {
      // The run no longer exists (expired / cancelled / deleted) —
      // nothing to drive, and its snapshot is dead weight.
      scheduleSnapshotDelete();
      wfdiag('exit_suspended', { action: 'run_gone' });
      return;
    }

    if (throttledReplaySeconds !== undefined) {
      // A throttled lazy inline claim: replay after the backoff (a
      // fresh message, for the reasons given below) so the step
      // re-runs inline with its input. Checked before the immediate-requeue
      // exits, which would retry the throttled write with no backoff. Waits
      // are covered: the loop armed the soonest wait's continuation before
      // running the batch.
      wfdiag('exit_suspended', {
        action: 'throttled_step_deferred_replay',
        timeoutSeconds: throttledReplaySeconds,
      });
      await queueMessage(
        world,
        getWorkflowQueueName(workflowRun.workflowName, namespace),
        {
          runId,
          traceCarrier: await nextTraceCarrier(),
          requestedAt: new Date(),
          runSpecVersion: workflowRun.specVersion ?? SPEC_VERSION_LEGACY,
        },
        { delaySeconds: throttledReplaySeconds }
      );
      return;
    }

    // Exit requeues are FRESH messages, never a `{ timeoutSeconds }`
    // visibility-redelivery of the current message. Redelivering the
    // CURRENT message is a trap: a hook-resume delivery carries
    // `hookInput`, and its redelivery re-runs the lazy-resume re-ensure
    // in the handler prologue: if the workflow disposed that hook
    // during this invocation (dispose → sleep), a world that rejects
    // the re-ensure would ack the message as "nothing left to resume"
    // and the continuation it carried is silently lost. A fresh message
    // carries only `runId`, so its delivery always reaches replay (and
    // under turbo a reschedule would re-engage turbo against a stale
    // preloaded log: see the reinvoke() docs in runtime.ts).
    const requeueImmediately = async (): Promise<void> => {
      await queueMessage(
        world,
        getWorkflowQueueName(workflowRun.workflowName, namespace),
        {
          runId,
          traceCarrier: await nextTraceCarrier(),
          requestedAt: new Date(),
          runSpecVersion: workflowRun.specVersion ?? SPEC_VERSION_LEGACY,
        }
      );
    };

    if (budget.isExhausted()) {
      // The loop stopped on the replay budget with progress still
      // possible, so continue in a fresh invocation.
      wfdiag('exit_suspended', { action: 'budget_exhausted_requeue' });
      await requeueImmediately();
      return;
    }

    // Exit wait sweep. A wait that elapsed in the window since the
    // loop's last check requeues immediately (its wait_completed is
    // written by the next invocation's elapsed-wait pass); pending waits
    // whose continuation the loop already enqueued are skipped.
    let soonestWait: { seconds: number; correlationId: string } | undefined;
    let hasElapsedWait = false;
    for (const op of pendingOperations) {
      if (op.type !== 'wait') continue;
      const wait = op as PendingWait;
      const resumeMs = new Date(wait.resumeAt).getTime() - Date.now();
      if (resumeMs <= 0) {
        hasElapsedWait = true;
      } else if (!scheduledWaitContinuations.has(wait.correlationId)) {
        const timeoutSeconds = Math.max(1, Math.ceil(resumeMs / 1000));
        if (!soonestWait || timeoutSeconds < soonestWait.seconds) {
          soonestWait = {
            seconds: timeoutSeconds,
            correlationId: wait.correlationId,
          };
        }
      }
    }

    if (hasElapsedWait) {
      wfdiag('exit_suspended', { action: 'wait_elapsed_requeue' });
      await requeueImmediately();
      return;
    }

    if (pendingRequeueSignal) {
      // This invocation wrote events the workflow needs to consume
      // (attr_set / getConflict-awaited hook_created / inline step
      // terminals) but the eventually-consistent listing never returned
      // them before the loop exited. Without a requeue the run would
      // park awaiting_external with its unblocking events already
      // durably written and no future invocation coming, so requeue
      // immediately so a fresh read picks them up. In the common case
      // the loop's own feed observes the writes and clears this flag, so
      // this only fires when the read actually lagged.
      wfdiag('exit_suspended', { action: 'unread_self_write_requeue' });
      await requeueImmediately();
      return;
    }

    if (soonestWait) {
      // Delayed continuation for the soonest pending wait the loop has
      // not already scheduled. The dispatch helper handles delay
      // clamping (long waits chain across hops) and idempotency-key
      // dedup of re-observations of the same pending wait. See
      // runtime/wait-continuation.ts.
      wfdiag('exit_suspended', {
        action: 'schedule_wait_timeout',
        timeoutSeconds: soonestWait.seconds,
        waitCorrelationId: soonestWait.correlationId,
      });
      scheduledWaitContinuations.add(soonestWait.correlationId);
      const attempt = nextWaitContinuationAttempt(soonestWait.correlationId);
      await queueMessage(
        world,
        getWorkflowQueueName(workflowRun.workflowName, namespace),
        {
          runId,
          traceCarrier: await nextTraceCarrier(),
          requestedAt: new Date(),
          runSpecVersion: workflowRun.specVersion ?? SPEC_VERSION_LEGACY,
          waitContinuation: {
            correlationId: soonestWait.correlationId,
            attempt,
          },
        },
        getWaitContinuationDispatch(
          soonestWait.seconds,
          soonestWait.correlationId,
          Date.now(),
          attempt
        )
      );
      return;
    }

    wfdiag('exit_suspended', {
      action: 'awaiting_external',
      pendingOpsCount: pendingOperations.length,
    });
  } else if (result.failed) {
    // Workflow failed, so remap stack trace using inline source maps.
    // Frames carry the run's workflowId as their filename on the fresh
    // path, but the workflow-independent BASELINE_BUNDLE_FILENAME on the
    // snapshot path (the name is baked into the shared baseline's
    // compiled code at hydrate), so remap against both. remapErrorStack
    // early-exits on a cheap includes() when a filename has no frames.
    let errorStack = result.failed.stack;
    if (errorStack) {
      const parsedName = parseWorkflowName(workflowName);
      const filename = parsedName?.moduleSpecifier || workflowName;
      errorStack = remapErrorStack(errorStack, filename, workflowCode);
      errorStack = remapErrorStack(
        errorStack,
        BASELINE_BUNDLE_FILENAME,
        workflowCode
      );
    }

    // Classify the error so consumers (`run.returnValue`, observability)
    // get `USER_ERROR` / `RUNTIME_ERROR` on `error.cause.code`, matching
    // what the node:vm engine already does in runtime.ts.
    //
    // The VM serializes errors as `{ name, message, stack }`, so we
    // reconstruct a host-side Error of the correct class based on the
    // VM-side `name`: specific WorkflowRuntimeError subclasses need
    // to be preserved so classifyRunError() tags them with their own
    // code (WORKFLOW_NOT_REGISTERED for WorkflowNotRegisteredError).
    const reconstructed: Error =
      result.failed.name === 'WorkflowNotRegisteredError'
        ? new WorkflowNotRegisteredError(workflowName)
        : result.failed.name === 'Error'
          ? new Error(result.failed.message)
          : Object.assign(new Error(result.failed.message), {
              name: result.failed.name,
            });
    const errorCode = classifyRunError(reconstructed);

    runtimeLogger.error('QuickJS runtime: workflow failed', {
      workflowRunId: runId,
      errorName: result.failed.name,
      errorMessage: result.failed.message,
      errorStack,
      errorCode,
    });
    parentSpan?.setAttributes({
      ...Attribute.QuickJSOutcome('failed'),
    });

    // Flush leftover pending side effects before writing run_failed,
    // same drain semantics as the completed branch.
    if (result.failed.drainOperations?.length) {
      try {
        await dispatchPendingOps({
          eventSpecVersion: SPEC8_EVENT_SPEC_VERSION,
          stampCreations: false,
          requeueOnHookConflict: true,
          world,
          runId,
          workflowRun,
          encryptionKey,
          namespace,
          nextTraceCarrier,
          createEvent: terminalCreateEvent,
          pendingOperations: result.failed.drainOperations,
          wfdiag,
        });
      } catch (err) {
        runtimeLogger.warn('QuickJS runtime: terminal drain failed', {
          workflowRunId: runId,
          message: (err as Error)?.message,
        });
      }
    }

    // Create run_failed event. Serialize the error through the
    // first-class dehydration pipeline so consumers (CLI, observability,
    // run.returnValue) get the same hydrated value shape as the node:vm
    // engine emits. Two paths:
    //   * Modern (valueBytes present): the VM-side rejection handler
    //     serialized the original thrown value (Error subclass with
    //     cause chain, plain object, primitive, etc.) using the VM's
    //     workflow-serialize. Pass those bytes through directly so
    //     type identity, cause chains, and non-Error throws survive.
    //     Apply encryption if configured (the VM's
    //     serializer doesn't have access to the encryption key).
    //   * Legacy fallback: reconstruct an Error from the host-visible
    //     {name, message, stack} fields and run it through
    //     `dehydrateRunError`. Used when valueBytes is absent (e.g.
    //     extractError pseudo-failures from VM bootstrap).
    let dehydratedError: Uint8Array;
    if (result.failed.valueBytes) {
      // Hydrate the VM-side bytes, remap the error stack with the
      // host-side source map (the VM can't do this: it lacks both the
      // source map and `remapErrorStack`), and re-dehydrate. This
      // preserves the original value's type identity / cause chain
      // while fixing up frames to point at the user's source files.
      try {
        const hydrated = await hydrateRunError(
          result.failed.valueBytes,
          runId,
          undefined // VM bytes are unencrypted
        );
        if (
          hydrated &&
          typeof hydrated === 'object' &&
          'stack' in (hydrated as object) &&
          typeof (hydrated as { stack?: unknown }).stack === 'string'
        ) {
          const parsedName = parseWorkflowName(workflowName);
          const filename = parsedName?.moduleSpecifier || workflowName;
          // Both filename spaces. See the failed-branch comment above.
          (hydrated as { stack?: string }).stack = remapErrorStack(
            remapErrorStack(
              (hydrated as { stack: string }).stack,
              filename,
              workflowCode
            ),
            BASELINE_BUNDLE_FILENAME,
            workflowCode
          );
        }
        // Walk the cause chain and remap nested stacks too.
        const seen = new WeakSet<object>();
        let node = (hydrated as { cause?: unknown })?.cause;
        while (node && typeof node === 'object' && !seen.has(node as object)) {
          seen.add(node as object);
          const nodeStack = (node as { stack?: unknown }).stack;
          if (typeof nodeStack === 'string') {
            const parsedName = parseWorkflowName(workflowName);
            const filename = parsedName?.moduleSpecifier || workflowName;
            // Both filename spaces. See the failed-branch comment above.
            (node as { stack?: string }).stack = remapErrorStack(
              remapErrorStack(nodeStack, filename, workflowCode),
              BASELINE_BUNDLE_FILENAME,
              workflowCode
            );
          }
          node = (node as { cause?: unknown }).cause;
        }
        dehydratedError = await dehydrateRunError(
          hydrated,
          runId,
          encryptionKey
        );
      } catch (rehydrateErr) {
        // If hydration / re-dehydration fails for any reason, fall
        // back to passing through the original VM bytes (applying
        // encryption if configured). Better to lose source-mapped
        // frames than to lose the error entirely.
        runtimeLogger.warn(
          'QuickJS runtime: failed to remap workflow error stack, passing VM bytes through',
          {
            workflowRunId: runId,
            message: (rehydrateErr as Error)?.message,
          }
        );
        dehydratedError = (await maybeEncrypt(
          result.failed.valueBytes,
          encryptionKey
        )) as Uint8Array;
      }
    } else {
      if (errorStack) {
        reconstructed.stack = errorStack;
      }
      try {
        dehydratedError = await dehydrateRunError(
          reconstructed,
          runId,
          encryptionKey
        );
      } catch (serErr) {
        // Fall back to a minimal payload so the run still terminates
        // even when the error itself contains unserializable values.
        runtimeLogger.warn(
          'QuickJS runtime: failed to dehydrate run error, falling back to bare Error',
          { workflowRunId: runId, message: (serErr as Error)?.message }
        );
        dehydratedError = await dehydrateRunError(
          Object.assign(new Error(result.failed.message), {
            name: result.failed.name,
          }),
          runId,
          encryptionKey
        );
      }
    }
    try {
      await terminalCreateEvent({
        eventType: 'run_failed',
        specVersion: SPEC8_EVENT_SPEC_VERSION,
        eventData: {
          error: dehydratedError,
          errorCode,
        },
      });
      scheduleSnapshotDelete();
    } catch (err) {
      if (EntityConflictError.is(err) || RunExpiredError.is(err)) {
        runtimeLogger.warn('Workflow already finished, skipping run_failed', {
          workflowRunId: runId,
        });
        wfdiag('exit_failed', { result: 'already_finished' });
        scheduleSnapshotDelete();
        return;
      }
      wfdiag('exit_failed_error', {
        errorName: (err as Error)?.name,
        errorMessage: (err as Error)?.message,
      });
      throw err;
    }
    await afterRunFailed(
      world,
      workflowRun,
      workflowName,
      dehydratedError,
      encryptionKey,
      errorCode
    );
    wfdiag('exit_failed', { result: 'run_failed_written' });
  }
}
