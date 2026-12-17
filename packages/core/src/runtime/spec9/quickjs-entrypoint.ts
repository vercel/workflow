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
 *
 * This is the spec 9 QuickJS orchestrator. `./README.md` is the spec 9
 * reference; "QuickJS differences" there lists where the two engines differ.
 */

import type { Span } from '@opentelemetry/api';
import {
  EntityConflictError,
  FatalError,
  MaxEventsExceededError,
  ReplayDivergenceError,
  RunExpiredError,
  ThrottleError,
  TooEarlyError,
  WorkflowNotRegisteredError,
  WorkflowRuntimeError,
  WorkflowWorldError,
} from '@workflow/errors';

import { timerDelayMs } from '@workflow/utils';
import { parseWorkflowName } from '@workflow/utils/parse-name';
import {
  type CreateEventParams,
  type CreateEventRequest,
  type Event,
  type EventBatchResult,
  type EventResult,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  type HookResumeTiming,
  isSealedNoopEvent,
  ROOT_RUN_ID_ATTRIBUTE,
  type RunInput,
  type SerializedData,
  SNAPSHOT_FORMAT_VERSION,
  type SnapshotMetadata,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT,
  slotToEventId,
  type WorkflowRun,
} from '@workflow/world';
import { classifyRunError } from '../../classify-error.js';
import type { QueueItem } from '../../global.js';
import { runtimeLogger } from '../../logger.js';
import { getStepFunction } from '../../private.js';
import {
  deriveRunPayloadKeys,
  encrypt as encryptSerializedData,
  type RunPayloadKeys,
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
import { CHILD_RUN_COMPLETION_TOKEN_PREFIX } from '../child-run-completion.js';
import { getComputeInstanceId } from '../compute-instance.js';
import {
  DEFAULT_STEP_MAX_RETRIES,
  getMaxInlineSteps,
  getRunAheadWaitWindowEndMs,
  isOptimisticInlineStartExplicitlyDisabled,
  isQuickJSBaselineSnapshotEnabled,
  MAX_BATCH_EVENTS,
  MAX_IN_BAND_CREATION_BATCH_BYTES,
  MAX_IN_BAND_CREATION_BATCH_EVENTS,
  neverAllowsSpeculativeDecisions,
} from '../constants.js';
import { maybeWarnApproachingEventLimit } from '../event-limit-warning.js';
import { getPortLazy } from '../get-port-lazy.js';
import {
  getWorkflowQueueName,
  maxEventSlot,
  queueMessage,
  REPLAY_RESOLVE_DATA,
} from '../helpers.js';
import { republishOwedForceClaimVictimWakes } from '../hook-wake.js';
import { worldRunsLockTicks } from '../lock-tick.js';
import { isLockRefusal } from '../lock-wake.js';
import { observeOutOfBandWriters } from '../out-of-band-observation.js';
import { QuickJSAssetError } from '../quickjs-asset-error.js';
import { quickjsWasiVersion } from '../quickjs-assets.generated.js';
import {
  type EventCreator,
  forgetRunAtSnapshotThreshold,
  isFirstInvocation,
  latchOversizedSnapshotRun,
  listRunLogFrom,
  liveHeapBytes,
  logReadGoesOn,
  noteSnapshotThresholdProgress,
  oversizedSnapshotRuns,
  runsBelowSnapshotThreshold,
  sliceSnapshotDelta,
  tick,
} from '../quickjs-delivery-shared.js';
import { QuickJSLogView } from '../quickjs-log-view.js';
import {
  type CreationBatches,
  dispatchPendingOps,
} from '../quickjs-pending-ops.js';
import {
  BASELINE_BUNDLE_FILENAME,
  getQuickJSBaselineDictionary,
  type PendingHook,
  type PendingLock,
  type PendingOperation,
  type PendingRate,
  type PendingStep,
  type PendingWait,
  type PrebuiltQuickJSBaseline,
  type QuickJSOpenHook,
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
import {
  type ResumeTtrTracking,
  resumeTimingForMessage,
} from '../resume-latency.js';
import {
  maybeWarnRepeatedRetryExhaustion,
  scanRetryExhaustions,
} from '../retry-exhaustion-warning.js';
import { runIdCreatedAt } from '../run-id-time.js';
import {
  computeStepLatencyTracking,
  type StepLatencyTracking,
} from '../step-latency.js';
import {
  getSnapshotThresholdForHandler,
  isSnapshotThresholdConfigured,
  isUnencryptedSnapshottingAllowed,
} from '../vm-mode.js';
import { getNearDueWaitWindowSeconds } from '../wait-continuation.js';
import { safeWaitUntil } from '../wait-until.js';
import { getWorld } from '../world.js';
import {
  recordConsumedPosition,
  recordTerminalRun,
} from './consumed-position.js';
import {
  consumptionOrder,
  markReachesBelowFirst,
  slotBelowFirst,
} from './consumption-order.js';
import {
  chainTimersBeforeCompletion,
  ownedWaitChains,
  schedulesWaitTimer,
  waitCreatorMessageId,
  waitTimersToArm,
  withRetryCreator,
} from './creator-rules.js';
import {
  getInlineStepDeadlineMarginMs,
  mayStartInlineStep,
} from './deadline.js';
import {
  type InBandWriter,
  OrchestratorSupersededError,
  worldErrorSpanAttributes,
} from './in-band-writer.js';
import {
  getOrchestratorFeedPollIntervalMs,
  getOrchestratorPollIntervalMs,
  getOrchestratorRateWaitMs,
  LingerTimes,
  LiveLogFeed,
  lingerKindOf,
  orchestratorLingerUntil,
  RATE_SLOT_MARGIN_MS,
  RATE_TOO_EARLY_RETRY_MS,
} from './live-feed.js';
import {
  analyzeLogSteps,
  type ExternalWork,
  externalWorkOf,
  type LogStepState,
  MAX_STEP_MESSAGE_INPUT_BYTES,
  openWaits,
  type StepMessageSpec,
  stepCreationOf,
} from './log-state.js';
import {
  deleteParkedQuickJSSnapshot,
  getParkedQuickJSCacheMaxEntryBytes,
  getParkedQuickJSCacheMinEvents,
  isParkedQuickJSCacheEnabled,
  liveParkingEnabled,
  type ParkedQuickJSSnapshot,
  setParkedQuickJSSnapshot,
  takeLiveVM,
  takeParkedInlineState,
} from './quickjs-parked-cache.js';
import {
  getOrchestratorReadTimeoutMs,
  readWithDeadline,
} from './read-deadline.js';
import {
  disableRunAheadFor,
  disableRunAheadLiveOrderFor,
  type RunAheadContext,
  RunAheadStopError,
  runAheadContextFor,
  runAheadHazard,
} from './run-ahead.js';
import {
  type CapturedLogPosition,
  positionCoveringHeap,
} from './snapshot-position.js';
import type {
  PreloadedQuickJSSnapshot,
  ProbedQuickJSSnapshot,
} from './snapshot-tail.js';
import { type LostLockSlot, lockLostAtRetry } from './step-delivery.js';

export { quickjsWasiVersion };

import {
  BatchStartReports,
  type CallerStart,
  executeStep,
  mayRunBeforeItsStart,
  type StepExecutionResult,
} from './step-executor.js';
import {
  sendStepDispatchMessages,
  stepDispatchMessage,
} from './step-message.js';
import {
  retryOutlivesMessage,
  stepMessageRetentionSeconds,
} from './step-retention.js';
import { runStepSingleFlight } from './step-single-flight.js';
import { creationBatchBytes } from './step-wait-creation.js';
import {
  createWaitTimerSender,
  lockTimerAtMs,
  waitTimerDelaySeconds,
} from './wait-timer.js';

/**
 * The error a single write of a refused creation batch item's status throws
 * (see `commitCreationBatches`): a `ThrottleError` for 429, a
 * `RunExpiredError` for 410, else a `WorkflowWorldError` carrying the status.
 * A batch item's `error` is only a string, which the step executor cannot map
 * to a throttled or gone result and which run error classification reads as
 * a user error.
 */
function creationBatchItemError(item: {
  status: number;
  message?: string;
}): Error {
  const message = `Creation batch item failed with ${item.status}: ${item.message}`;
  return item.status === 429
    ? new ThrottleError(message)
    : item.status === 410
      ? new RunExpiredError(message)
      : new WorkflowWorldError(message, { status: item.status });
}

/**
 * How long a lock claim the World answered with a conflict (another delivery
 * settled the call) waits before this delivery asks again, at least.
 */
const LOCK_CONFLICT_RETRY_MS = 60_000;

/** A QuickJS pending step as the shared step message's spec. */
function stepMessageSpecOf(
  step: PendingStep,
  fields: {
    stepInput?: Uint8Array;
    stepAttempt?: number;
    stepCreatedEventId?: string;
    stepCreatedAt?: Date;
    resent?: boolean;
  }
): StepMessageSpec {
  return {
    correlationId: step.correlationId,
    stepName: step.stepId,
    ...(fields.resent ? { resent: true } : {}),
    ...(fields.stepInput !== undefined ? { input: fields.stepInput } : {}),
    ...(fields.stepAttempt !== undefined
      ? { stepAttempt: fields.stepAttempt }
      : {}),
    ...(fields.stepCreatedEventId
      ? { stepCreatedEventId: fields.stepCreatedEventId }
      : {}),
    ...(fields.stepCreatedAt ? { stepCreatedAt: fields.stepCreatedAt } : {}),
  };
}

/**
 * Sends the messages of `steps` as the node engine dispatches a pass's steps
 * (see `sendStepDispatchMessages`). Rejects if any message failed to go out;
 * the ones that did are reported through `onSent`.
 */
async function queueStepMessages(params: {
  world: Awaited<ReturnType<typeof getWorld>>;
  workflowRun: WorkflowRun;
  steps: readonly {
    step: PendingStep;
    stepAttempt?: number;
    stepCreatedEventId?: string;
    stepCreatedAt?: Date;
    stepInput?: Uint8Array;
    resent?: boolean;
  }[];
  namespace: string | undefined;
  nextTraceCarrier: () => Promise<Record<string, string>>;
  hookResumeTiming?: HookResumeTiming;
  onSent?: (correlationId: string) => void;
  wfdiag: (checkpoint: string, fields: Record<string, unknown>) => void;
}): Promise<void> {
  const { world, workflowRun, steps, namespace, hookResumeTiming, wfdiag } =
    params;
  if (steps.length === 0) return;
  const traceCarrier = await params.nextTraceCarrier();
  let pendingTiming = hookResumeTiming;
  await sendStepDispatchMessages(
    world,
    getWorkflowQueueName(workflowRun.workflowName, namespace),
    steps,
    ({
      step,
      stepAttempt,
      stepCreatedEventId,
      stepCreatedAt,
      stepInput,
      resent,
    }) => {
      const timing = pendingTiming;
      pendingTiming = undefined;
      return stepDispatchMessage({
        run: workflowRun,
        step: stepMessageSpecOf(step, {
          stepAttempt,
          stepCreatedEventId,
          stepCreatedAt,
          stepInput,
          resent,
        }),
        traceCarrier,
        ...(timing ? { hookResumeTiming: timing } : {}),
      });
    },
    (batch) => {
      for (const { step } of batch) {
        params.onSent?.(step.correlationId);
        wfdiag('step_queued', {
          stepId: step.stepId,
          correlationId: step.correlationId,
          purpose: 'dispatch',
          delaySeconds: 0,
        });
      }
    }
  );
}

/**
 * Queue a step for background execution via the unified workflow queue
 * (V2 architecture). The combined handler in runtime.ts dispatches
 * messages with `stepId` to executeStep, which works for both VM engines.
 * `delaySeconds` supports retry/throttle backoff.
 */
async function queueStepMessage(params: {
  world: Awaited<ReturnType<typeof getWorld>>;
  workflowRun: WorkflowRun;
  step: PendingStep;
  delaySeconds?: number;
  /** Queue namespace for the publish (see runtime.ts). */
  namespace: string | undefined;
  /** Run-origin trace carrier accessor (see runWorkflowWithQuickJS). */
  nextTraceCarrier: () => Promise<Record<string, string>>;
  /**
   * The serialized (possibly encrypted) step input to carry on the message
   * as `stepInput`, so the step handler need not read its `step_created`
   * back. Only set on `dispatch` publishes of a step whose `step_created`
   * this invocation already committed.
   */
  stepInput?: Uint8Array;
  /** The attempt the message starts with, when above 1. */
  stepAttempt?: number;
  /** Event id of the step's `step_created`, for reading its input back. */
  stepCreatedEventId?: string;
  /** `createdAt` of the step's `step_created`, carried on a first-attempt
   *  message as `stepCreatedAt` (see `stepCreatedAtField`). */
  stepCreatedAt?: Date;
  /** Hook-resume TTR boundaries to carry on a dispatched step message. */
  hookResumeTiming?: HookResumeTiming;
  /** Called once the message went out. */
  onSent?: (correlationId: string) => void;
  wfdiag: (checkpoint: string, fields: Record<string, unknown>) => void;
}): Promise<void> {
  const {
    world,
    workflowRun,
    step,
    delaySeconds,
    namespace,
    nextTraceCarrier,
    stepInput,
    hookResumeTiming,
    wfdiag,
  } = params;
  const traceCarrier = await nextTraceCarrier();
  await sendStepDispatchMessages(
    world,
    getWorkflowQueueName(workflowRun.workflowName, namespace),
    [step],
    () =>
      stepDispatchMessage({
        run: workflowRun,
        step: stepMessageSpecOf(step, {
          stepInput,
          stepAttempt: params.stepAttempt,
          stepCreatedEventId: params.stepCreatedEventId,
          stepCreatedAt: params.stepCreatedAt,
        }),
        traceCarrier,
        delaySeconds,
        ...(hookResumeTiming ? { hookResumeTiming } : {}),
      })
  );
  params.onSent?.(step.correlationId);
  wfdiag('step_queued', {
    stepId: step.stepId,
    correlationId: step.correlationId,
    purpose: 'dispatch',
    delaySeconds: delaySeconds ?? 0,
  });
}

/**
 * Resolve the deployment's baseline heap dictionary for `openSnapshot` during
 * `delivery.ts`'s early snapshot tail-load setup. Kept in this module so
 * `delivery.ts` does not statically import QuickJS on `node:vm` deliveries.
 */
export async function resolveBaselineDictionary(
  workflowCode: string,
  workflowName: string,
  quickjsBaseline?: PrebuiltQuickJSBaseline,
  loadAsset?: WorkflowAssetLoader
) {
  registerPrebuiltQuickJSBaseline(quickjsBaseline, loadAsset);
  if (!isQuickJSBaselineSnapshotEnabled()) return undefined;
  const workflowCodeForVM = stripInlineSourceMap(workflowCode);
  return getQuickJSBaselineDictionary(
    workflowCodeForVM,
    workflowName,
    loadAsset
  );
}

/**
 * Inline bodies still running when the delivery's run ended (a race's
 * loser), which settle after its terminal event is written. See
 * {@link runWorkflowWithQuickJS}.
 */
type InlineBodiesAfterTerminal = { drain?: Promise<void> };

type Delivery = Parameters<typeof runQuickJSDelivery>[0];
export type QuickJSHost = Pick<
  Delivery,
  'writer' | 'ownerMessageId' | 'stepResends' | 'continueInNextDelivery'
> & {
  log:
    | { preloadedSnapshot: PreloadedQuickJSSnapshot }
    | {
        preloadedEvents: Event[];
        preloadedCursor: string | null;
        preloadedEventsComplete: boolean;
        snapshotAlreadyProbed?: ProbedQuickJSSnapshot;
      };
};

export async function runWorkflowWithQuickJS(
  params: Omit<
    Delivery,
    | keyof QuickJSHost
    | 'preloadedEvents'
    | 'preloadedEventsComplete'
    | 'preloadedCursor'
    | 'preloadedSnapshot'
    | 'snapshotAlreadyProbed'
  > & { host: QuickJSHost }
): ReturnType<typeof runQuickJSDelivery> {
  // A workflow that finishes while an inline body still runs does not wait
  // for that body before its terminal event, as on node:vm: the body settles
  // after it, before the delivery returns.
  registerPrebuiltQuickJSBaseline(params.quickjsBaseline, params.loadAsset);
  const afterTerminal: InlineBodiesAfterTerminal = {};
  // The delivery notes the lock handoffs of its writes (see
  // `ownLockHandoffs`) by wrapping the writer's callback for its length.
  const { host, ...invocation } = params;
  const { log, ...services } = host;
  const onLockHandoffs = host.writer.onLockHandoffs;
  try {
    return await runQuickJSDelivery(
      { ...invocation, ...services, ...log },
      afterTerminal
    );
  } finally {
    host.writer.onLockHandoffs = onLockHandoffs;
    await afterTerminal.drain;
  }
}

async function runQuickJSDelivery(
  params: {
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
     * the queue handler's metadata; 1 = first delivery). A redelivery may own
     * wait chains a crashed delivery left (see `ownedWaitChains`), and the
     * step re-send rule reads it.
     */
    deliveryAttempt?: number;
    /**
     * Whether this delivery may hold an orchestrator message the queue
     * coalesced into it (any delivery but its message's first), and so arms
     * the near-due waits of chains it does not own on exit (see
     * `armNearDueTimers` in `delivery.ts`). Absent: it may.
     */
    armsNearDueWaits?: boolean;
    /**
     * Epoch ms of the invocation's inline deadline: its start plus its inline
     * window (`WORKFLOW_V2_TIMEOUT_MS`), as on the node engine. A turn that
     * begins at or past it starts nothing more and continues the run in the
     * next delivery (`continueInNextDelivery`). Within the inline-start margin
     * before it (`WORKFLOW_INLINE_STEP_DEADLINE_MARGIN_MS`), new steps are
     * background steps instead of inline ones, and a delivery with nothing
     * left to run does not linger for work done elsewhere (see
     * `getOrchestratorLingerMsFor`). Absent (standalone callers): no deadline
     * and no lingering.
     */
    inlineDeadlineMs?: number;
    /**
     * Continues the run in a fresh delivery once this one ends: a handoff of
     * the delivery's message (`{ timeoutSeconds: 0 }`).
     */
    continueInNextDelivery: () => Promise<void>;
    /**
     * Queue message ID of the delivery driving this invocation, stamped as
     * `ownerMessageId` on inline lazy step claims so wake replays defer to
     * the in-flight body instead of requeueing the step.
     */
    ownerMessageId: string;
    /** Request ID of the queue invocation, when the queue provides one. */
    requestId?: string;
    /**
     * The orchestrator's in-band writer. Every event this engine writes goes
     * through it, so the writes are marked in-band and fenced.
     */
    writer: InBandWriter;
    /**
     * Run-ahead depth for this delivery (`WORKFLOW_RUN_AHEAD_DEPTH`, or 0 when
     * run-ahead is off for it; see `runtime/out-of-band-observation.ts`): at an
     * inert boundary, at most this many inline step outcomes reach the VM
     * before their writes commit. Absent or 0: off.
     */
    runAheadDepth?: number;
    /**
     * The run allows speculative decisions on a World that stores
     * `consumedThrough` (`allowsSpeculativeDecisions`): every boundary runs
     * ahead, whatever another writer could still append, and each run-ahead
     * write carries a mark a replay orders the log by
     * (`./consumption-order.ts`).
     */
    speculativeDecisions?: boolean;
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
     * Turbo mode (the run's first delivery, see `isTurboEnabled`): the caller
     * wrote `run_started` without waiting for it and did not load the log, which
     * holds only the run's creation. The VM starts on an empty log, no snapshot
     * is looked up, and while `optimistic` holds, inline step bodies start
     * before their `step_created`/`step_started` commit, until a suspension has
     * an operation other than a step.
     */
    /**
     * Waits a `run.wakeUp()` asked this delivery to complete whatever their
     * `resumeAt` (`WorkflowInvokePayload.completeWaits`).
     */
    wakeUpWaits?: ReadonlySet<string>;
    /**
     * Called once a step's message went out, with the step's correlation id.
     * The delivery keeps what its committed writes still owe the queue, and
     * sends that itself if it ends early (a fence refusal).
     */
    onStepMessageSent?: (correlationId: string) => void;
    /** Called once a wait's timer message went out, with the wait's id. */
    onWaitTimerSent?: (correlationId: string) => void;
    /**
     * The steps of a log whose message this delivery sends again (see
     * `stepsToReenqueue`), once per invocation.
     */
    stepResends: (events: readonly Event[]) => ReadonlySet<string>;
    /** Called for each step whose message this delivery sends again. */
    onStepResent?: (correlationId: string) => void;
    /**
     * A delivery of a message the World sent after it lost its queue: every
     * open wait's chain is this delivery's to arm (see `stepsToReenqueue` for
     * the steps).
     */
    recovery?: boolean;
    /**
     * Waits whose `wait_completed` this delivery committed, filled by the
     * delivery from its writer's accepted events; this engine adds its own
     * completions too. Their chains are this delivery's to arm (see
     * `ownedWaitChains`).
     */
    completedWaits?: Set<string>;
    turbo?: {
      /** The backgrounded `run_started`, folded into the log view on landing. */
      runStarted: Promise<EventResult>;
      /** Settles once `run_started` landed; rejects if it failed. */
      runReadyBarrier: Promise<void>;
      /** Whether inline bodies may start ahead of their start. */
      optimistic: boolean;
    };
    /**
     * A VM snapshot and its validated tail delta already loaded by `delivery.ts`
     * setup without reading the prefix of the event log.
     */
    preloadedSnapshot?: PreloadedQuickJSSnapshot;
    /**
     * Set when `delivery.ts` setup already probed `experimental_snapshots.load`
     * and fell back to a full load, so this entrypoint does not probe again.
     */
    snapshotAlreadyProbed?: ProbedQuickJSSnapshot;
    /**
     * Memoized per-run encryption key accessor from `delivery.ts` so QuickJS
     * reuses the delivery's key instead of calling `getEncryptionKeyForRun`
     * again on non-snapshot paths.
     */
    getEncryptionKey?: () => Promise<RunPayloadKeys | undefined>;
    /** Whether the delivery's initial log contained nothing past run setup. */
    invocationStartedClean?: boolean;
    /** Epoch ms when `run_started` was received (or synthesized under turbo). */
    runStartedReceivedAtMs?: number;
    /** Hook-triggered TTR tracking threaded from `delivery.ts`. */
    resumeTracking?: ResumeTtrTracking;
    /**
     * The deployment bundle's baseline heap, prebuilt by the workflow builder
     * (see `workflowEntrypoint`'s `quickjsBaseline` option). Registered so
     * this instance restores it instead of evaluating the bundle to build it.
     */
    quickjsBaseline?: PrebuiltQuickJSBaseline;
    /** Reads the files shipped with the flow route (the baseline heap). */
    loadAsset?: WorkflowAssetLoader;
  },
  afterTerminal: InlineBodiesAfterTerminal
): Promise<{ timeoutSeconds?: number } | void> {
  const {
    workflowCode,
    workflowName,
    workflowRun,
    preloadedEvents,
    preloadedEventsComplete,
    preloadedCursor,
    preloadedSnapshot,
    snapshotAlreadyProbed,
    runInput,
    parentSpan,
    maxEventsLimit,
    deliveryAttempt,
    armsNearDueWaits = true,
    ownerMessageId,
    requestId,
    namespace,
    waitContinuation,
    turbo,
  } = params;
  const { stepResends, writer } = params;

  /**
   * Whether this delivery may arm the timer of the wait `correlationId`: it
   * is in a wait chain this delivery owns, this delivery is about to write
   * it, or this is the wait's own timer delivery (see `ownedWaitChains` and
   * `schedulesWaitTimer`). Other deliveries leave the timer alone, so timer
   * messages do not pile up across suspensions. Assigned once the log is
   * loaded.
   */
  let armsWaitTimer: (correlationId: string) => boolean = () => true;
  /** The chain a wait is in: its creator, or this delivery's own message. */
  let waitChainEvent: (correlationId: string) => Event | undefined = () =>
    undefined;
  /** Waits whose `wait_completed` this delivery committed. */
  const completedWaits = params.completedWaits ?? new Set<string>();
  /** Waits whose timer this invocation sent. */
  const scheduledWaitContinuations = new Set<string>();
  /**
   * This invocation's wait timer sends (`createWaitTimerSender`, shared with
   * the node engine): delayed, and keyed by their hop, or, a near-due re-arm,
   * by the sender's second. Each wait's delay is computed by its caller, at
   * least a second.
   */
  const timerSender = createWaitTimerSender<{
    correlationId: string;
    resumeAtMs: number;
    seconds: number;
    beforeCompletion?: boolean;
  }>({
    waitContinuation,
    mayHoldCoalescedTimer: armsNearDueWaits,
    claimed: scheduledWaitContinuations,
    secondsFor: (wait) => wait.seconds,
    queue: async (timerContinuation, delaySeconds, idempotencyKey) => {
      await queueMessage(
        world,
        getWorkflowQueueName(workflowRun.workflowName, namespace),
        {
          runId,
          traceCarrier: await nextTraceCarrier(),
          requestedAt: new Date(),
          waitContinuation: timerContinuation,
        },
        {
          specVersion: workflowRun.specVersion,
          delaySeconds,
          idempotencyKey,
        }
      );
    },
    onSent: (wait, { nearDue }) => {
      params.onWaitTimerSent?.(wait.correlationId);
      wfdiag('wait_continuation_scheduled', {
        correlationId: wait.correlationId,
        delaySeconds: wait.seconds,
        ...(nearDue ? { nearDue: true } : {}),
        ...(wait.beforeCompletion ? { beforeCompletion: true } : {}),
      });
    },
  });
  /**
   * Arms the timer of each candidate `waitTimersToArm` picks (the earliest
   * open wait of each chain, and the wait a timer delivery is for) that
   * this delivery has not armed yet.
   */
  const armWaitTimers = async (
    candidates: readonly {
      correlationId: string;
      resumeAtMs: number;
      seconds: number;
    }[]
  ): Promise<void> => {
    // The earliest of each chain is picked before the waits this delivery
    // armed are left out: a chain whose earliest wait has its timer needs no
    // other.
    const owned = candidates
      .filter(
        (wait) =>
          !completedWaits.has(wait.correlationId) &&
          armsWaitTimer(wait.correlationId)
      )
      .map((wait) => ({ ...wait, event: waitChainEvent(wait.correlationId) }));
    await timerSender.sendAll(
      waitTimersToArm(owned, ownerMessageId, waitContinuation?.correlationId)
    );
  };
  /**
   * Arms the next timer of each wait chain of another message whose wait
   * this delivery completed, right after the completion: the delivery may
   * end in a handoff before any later sweep, and the next delivery does not
   * know which waits this one completed.
   */
  const armCompletedChains = async (log: readonly Event[]): Promise<void> => {
    const now = Date.now();
    await armWaitTimers(
      openWaits(log)
        .filter((wait) => {
          const creator = waitCreatorMessageId(wait.event);
          return creator !== undefined && creator !== ownerMessageId;
        })
        .map((wait) => ({
          correlationId: wait.correlationId,
          resumeAtMs: wait.resumeAtMs,
          seconds:
            wait.kind === 'rate'
              ? Math.max(
                  1,
                  waitTimerDelaySeconds({
                    kind: 'rate',
                    remainingMs: wait.resumeAtMs - now,
                    windowMs: getOrchestratorRateWaitMs(),
                  })
                )
              : Math.max(1, Math.ceil((wait.resumeAtMs - now) / 1000)),
        }))
    );
  };
  /**
   * Sends, before this delivery commits the `wait_completed` of each wait in
   * `completing`, the next timer of each of their chains
   * (`chainTimersBeforeCompletion`): a failure after the commit would leave
   * the redelivery not knowing this delivery completed the wait.
   */
  const armChainsBeforeCompletion = async (
    log: readonly Event[],
    completing: readonly string[]
  ): Promise<void> => {
    if (completing.length === 0) return;
    const now = Date.now();
    await timerSender.sendAll(
      chainTimersBeforeCompletion({
        openWaits: openWaits(log),
        completing,
      }).map((wait) => ({
        correlationId: wait.correlationId,
        resumeAtMs: wait.resumeAtMs,
        seconds: Math.max(1, Math.ceil((wait.resumeAtMs - now) / 1000)),
        beforeCompletion: true,
      }))
    );
  };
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
  const encryptionKey = preloadedSnapshot
    ? preloadedSnapshot.encryptionKey
    : params.getEncryptionKey
      ? await params.getEncryptionKey()
      : await (async () => {
          const rawKey = await world.getEncryptionKeyForRun?.(workflowRun);
          return rawKey ? await deriveRunPayloadKeys(rawKey) : undefined;
        })();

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
  // The run's snapshot policy whatever the World stores: `0` (or an invalid
  // value) also turns off the in-process parked snapshot cache.
  const configuredSnapshotThreshold = getSnapshotThresholdForHandler(
    workflowRun,
    (message) =>
      warnOnce(`snapshot-threshold:${message}`, () =>
        runtimeLogger.warn(
          'QuickJS runtime: invalid snapshot threshold, snapshotting disabled',
          { workflowRunId: runId, message }
        )
      )
  );
  let snapshotThreshold = snapshotsStorage ? configuredSnapshotThreshold : 0;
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
  let existingSnapshot: {
    data: ParkedQuickJSSnapshot['data'];
    metadata: SnapshotMetadata;
  } | null = preloadedSnapshot
    ? { data: preloadedSnapshot.data, metadata: preloadedSnapshot.metadata }
    : null;
  // Why a stored snapshot was not restored, for the invocation span.
  let snapshotFallbackReason: string | undefined =
    snapshotAlreadyProbed?.fallbackReason;
  // Whether a snapshot for this run may exist in storage: one was found
  // (usable or not) or this invocation saves one. The terminal paths delete
  // whenever this is set, or the log has reached the threshold (see
  // scheduleSnapshotDelete).
  let snapshotStored =
    (preloadedSnapshot !== undefined &&
      preloadedSnapshot.source !== 'parked') ||
    snapshotAlreadyProbed?.stored === true;
  const snapshotLoadStart = tick();
  // A complete preloaded log shorter than the threshold, or this process
  // having just seen the run below it, means no snapshot can exist yet
  // (see runsBelowSnapshotThreshold): skip the guaranteed-miss probe.
  const preloadBelowThreshold =
    preloadedEventsComplete === true &&
    Array.isArray(preloadedEvents) &&
    preloadedEvents.length < snapshotThreshold;
  if (
    !preloadedSnapshot &&
    !snapshotAlreadyProbed &&
    !params.replayRecoveryReporter &&
    snapshotsStorage &&
    snapshotThreshold > 0 &&
    !turbo &&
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
          loaded.metadata.serdeRootPtr === undefined ||
          loaded.metadata.engineVersion !== quickjsWasiVersion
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
              expectedEngine: quickjsWasiVersion,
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
    tailLoaded: preloadedSnapshot !== undefined,
    eventsCursor: existingSnapshot?.metadata.eventsCursor ?? null,
  });

  // Load the event log. When setup already loaded a usable snapshot and its
  // validated tail delta (`preloadedSnapshot`), use that directly without
  // re-listing. When a snapshot was loaded here and a complete top-of-log
  // preload was already handed in, slice the delta out of the preload when its
  // slot ids prove alignment; otherwise list from the snapshot's cursor.
  // Without a snapshot, use a complete preload or list the full log.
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
  let usePreloaded = false;
  let preloadedTailPosition: number | undefined;
  let preloadedEffectiveRestoredCount: number | undefined;
  if (preloadedSnapshot) {
    events = preloadedSnapshot.deltaEvents;
    loadedCursor = preloadedSnapshot.deltaCursor;
    loadedCovered = preloadedSnapshot.deltaCovered;
    eventsFetchedPages = preloadedSnapshot.deltaPages;
    preloadedTailPosition = preloadedSnapshot.tailPosition;
    preloadedEffectiveRestoredCount =
      preloadedSnapshot.effectiveRestoredEventCount;
  } else {
    const slicedDelta =
      existingSnapshot &&
      preloadedEventsComplete === true &&
      Array.isArray(preloadedEvents) &&
      preloadedCursor !== undefined
        ? sliceSnapshotDelta(
            preloadedEvents,
            existingSnapshot.metadata.eventCount
          )
        : undefined;
    if (existingSnapshot && slicedDelta !== undefined) {
      if (markReachesBelowFirst(slicedDelta)) {
        runtimeLogger.info(
          'QuickJS runtime: a later write is ordered before the snapshot cursor, falling back to full replay',
          { workflowRunId: runId, eventsCursor: snapshotCursor }
        );
        wfdiag('snapshot_mark_below_cursor', { eventsCursor: snapshotCursor });
        snapshotFallbackReason = 'mark_below_cursor';
        existingSnapshot = null;
        usePreloaded = true;
        events = preloadedEvents ?? [];
        loadedCursor = preloadedCursor ?? null;
        loadedCovered = preloadedCursor !== null;
      } else {
        events = slicedDelta;
        loadedCursor = preloadedCursor ?? null;
        loadedCovered = preloadedCursor !== null;
      }
    } else {
      usePreloaded =
        !existingSnapshot &&
        // Turbo: the log holds only the run's creation, and nothing was loaded.
        (turbo !== undefined ||
          (preloadedEventsComplete === true &&
            Array.isArray(preloadedEvents) &&
            preloadedEvents.length > 0) ||
          isFirstInvocation(preloadedEvents));
      if (usePreloaded) {
        events = preloadedEvents ?? [];
        loadedCursor = preloadedCursor ?? null;
      } else {
        let read = await listRunLogFrom(
          world,
          runId,
          snapshotCursor,
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        );
        eventsFetchedPages += read.pages;
        if (existingSnapshot && markReachesBelowFirst(read.events)) {
          // An event above the snapshot's cursor was consumed before one the
          // snapshot's heap already holds (see `markReachesBelowFirst`): the
          // heap is not a prefix of the run's consumption order. Replay the
          // whole log instead. `snapshotStored` stays set, so the terminal
          // paths still delete the snapshot.
          runtimeLogger.info(
            'QuickJS runtime: a later write is ordered before the snapshot cursor, falling back to full replay',
            { workflowRunId: runId, eventsCursor: snapshotCursor }
          );
          wfdiag('snapshot_mark_below_cursor', {
            eventsCursor: snapshotCursor,
          });
          snapshotFallbackReason = 'mark_below_cursor';
          existingSnapshot = null;
          read = await listRunLogFrom(
            world,
            runId,
            null,
            SPEC_VERSION_SINGLE_ORCHESTRATOR
          );
          eventsFetchedPages += read.pages;
        }
        events = read.events;
        loadedCursor = read.cursor;
        loadedCovered = read.covered;
      }
    }
  }
  const snapshotLoadMs = preloadedSnapshot
    ? preloadedSnapshot.loadMs
    : Math.round(tick() - snapshotLoadStart);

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
    : preloadedTailPosition !== undefined
      ? preloadedTailPosition
      : usePreloaded
        ? events.length
        : (existingSnapshot?.metadata.eventCount ?? 0) + events.length;
  const logView = new QuickJSLogView(
    events,
    loadedCursor,
    loadedPosition,
    events.length === 0 ? preloadedEffectiveRestoredCount : undefined
  );
  /**
   * Checks the events a World handed back on a write before they are
   * absorbed. Run-ahead sets it once its state exists (see
   * `checkRunAheadHazard`); no write before that runs ahead of anything.
   */
  let screenWrittenEvents: (
    events: readonly Event[] | undefined,
    source: string
  ) => void = () => {};
  // Turbo: the backgrounded `run_started` is noted like any write of this
  // invocation, and its skipped-slot report (`run_created`) is queued for
  // the VM.
  void turbo?.runStarted.then(
    (result) => {
      logView.absorb(result, { deliverEvent: deliversOwnEvent('run_started') });
    },
    () => {}
  );
  /**
   * Turbo: whether inline bodies still start ahead of their start. Ends for
   * the rest of the delivery at the first suspension with a hook or a wait,
   * as on the node engine.
   */
  let turboOptimistic = turbo?.optimistic === true;
  // Pre-snapshot events hydrated on demand via `listByCorrelationId` for open
  // steps or sibling waits created before a tail-loaded snapshot cursor.
  const preSnapshotEvents = new Map<string, Event>();
  const lookedUpPreSnapshotCorrelations = new Set<string>();
  const waitLogEvents = (): readonly Event[] =>
    preSnapshotEvents.size > 0
      ? [...preSnapshotEvents.values(), ...events]
      : events;
  // As `openWaits` does: a sleep's first `wait_created`, a rate limit
  // call's newest `rate_created` (a call reserved again follows it), and a
  // lock call's `lock_created`.
  waitChainEvent = (correlationId) => {
    let rate: Event | undefined;
    for (const event of waitLogEvents()) {
      if (event.correlationId !== correlationId) continue;
      if (event.eventType === 'wait_created') return event;
      if (event.eventType === 'lock_created') return event;
      if (event.eventType === 'rate_created') rate = event;
    }
    return rate;
  };
  armsWaitTimer = (correlationId) =>
    params.recovery === true ||
    schedulesWaitTimer({
      wait: waitChainEvent(correlationId),
      correlationId,
      timerFor: waitContinuation?.correlationId,
      ownedChains: ownedWaitChains({
        events: waitLogEvents(),
        messageId: ownerMessageId,
        completedWaits,
        timerFor: waitContinuation?.correlationId,
        redelivery: deliveryAttempt !== 1,
      }),
    });
  /**
   * A new inline step's creation: its first attempt's `step_started`,
   * carrying what a `step_created` carries (see `createInlineStep`).
   */
  const inlineCreationEvent = (
    step: PendingStep,
    input: SerializedData
  ): CreateEventRequest => ({
    eventType: 'step_started',
    specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    correlationId: step.correlationId,
    eventData: {
      stepName: step.stepId,
      workflowName: workflowRun.workflowName,
      input,
      inline: true,
      attempt: 1,
    },
  });
  const write: EventCreator = (data, eventParams) =>
    writer.create(data, eventParams);
  const reporter = params.replayRecoveryReporter;
  const writeEvent: EventCreator = reporter
    ? (data, eventParams) =>
        reporter.withEventCreate(eventParams, (p) => write(data, p))
    : write;
  /**
   * Whether a write's own event is delivered to the VM off its response:
   * `wait_completed` (nothing in it for a VM to resolve), and the run's
   * start, step and hook events when they go through the in-band writer. An
   * inline step then costs no listing: its creation, start and outcome reach
   * the VM from the writes that made them, in position order behind whatever
   * their reports carry, so the VM still consumes its own outcome only after
   * it committed. A hook's creation reaches the VM the same way, so a pass
   * the live feed wakes before any listing sees the hook as created and does
   * not write its `hook_created` a second time (which a World with the token
   * already taken answers with a `hook_conflict`).
   */
  const deliversOwnEvent = (eventType: string): boolean =>
    eventType === 'wait_completed' ||
    // A rate limit call's events carry nothing encrypted: what the World
    // committed for a `rate_created` or `rate_acquired` settles the call.
    eventType.startsWith('rate_') ||
    // Likewise a lock call's: what the World committed for a `lock_created`
    // or `lock_acquired` settles the call, and a `lock_released` its release.
    eventType.startsWith('lock_') ||
    eventType === 'run_started' ||
    eventType.startsWith('step_') ||
    eventType.startsWith('hook_');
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
      screenWrittenEvents(result.events, 'inline delta');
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
    // no payload a VM reads, or when it went through the in-band writer,
    // which hands back a fresh write's event with the payload it sent (see
    // `withWrittenEventData`). Every other write waits for a page or a
    // listing, which return it with its refs resolved. See QuickJSLogView.
    screenWrittenEvents(result.events, 'skipped-slot report');
    const absorbed = logView.absorb(result, {
      deliverEvent: deliversOwnEvent(data.eventType),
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
  const terminalCreateEvent: EventCreator = (data, eventParams) =>
    writeEvent(data, eventParams);
  /**
   * Sends one creation batch of a pass (see `CreationBatches`) through the
   * in-band writer and folds it into the log view as {@link createEvent}
   * folds a single write: the batch's skipped-slot report, then each
   * committed creation. Absent when the World has no `createBatch`.
   */
  const writeCreationBatch = writer.supportsBatch
    ? async (events: CreateEventRequest[]) => {
        const written = await writer.createBatch(
          events.map((event) =>
            event.eventType === 'step_started'
              ? { event, computeInstanceId: getComputeInstanceId() }
              : { event }
          ),
          {
            ...(requestId ? { requestId } : {}),
            ...logView.snapshotParams(),
          }
        );
        screenWrittenEvents(written.events, 'skipped-slot report');
        const report = logView.absorb({
          events: written.events,
          hasMore: written.hasMore,
        });
        if (report.truncated) {
          runtimeLogger.debug(
            'QuickJS runtime: dropped a truncated skipped-slot report',
            {
              workflowRunId: runId,
              eventType: 'creation_batch',
              offered: written.events?.length ?? 0,
            }
          );
        }
        for (const item of written.results) {
          if (item.error !== undefined) continue;
          logView.absorb(
            { event: item.event },
            { deliverEvent: deliversOwnEvent(item.event.eventType) }
          );
        }
        return written;
      }
    : undefined;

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
  //
  // Units: the delta counts workflow events (sealed `noop`s excluded, as
  // the node engine counts), but the snapshot's `eventCount` is the log
  // positions through its cursor (`eventsThroughCursor`), noops included.
  // The total over-counts by the noops before the snapshot, so a resumed
  // snapshot run can fail slightly before the node engine would. A run the
  // World exempts (a persisted positive snapshot threshold) has no finite
  // ceiling unless `WORKFLOW_MAX_EVENTS_OVERRIDE` sets one. A noop-free
  // count would need a new snapshot metadata field.
  let restoredEventCount =
    preloadedEffectiveRestoredCount ??
    existingSnapshot?.metadata.eventCount ??
    0;
  const workflowEventCount = events.filter(
    (event) => !isSealedNoopEvent(event)
  ).length;
  if (
    maxEventsLimit !== undefined &&
    restoredEventCount + workflowEventCount >= maxEventsLimit
  ) {
    throw new MaxEventsExceededError(
      restoredEventCount + workflowEventCount,
      maxEventsLimit
    );
  }
  maybeWarnApproachingEventLimit({
    runId,
    workflowName,
    eventCount: restoredEventCount + workflowEventCount,
    limit: maxEventsLimit,
    isQuickJS: true,
  });
  maybeWarnRepeatedSteps({
    runId,
    workflowName,
    events,
    partial: existingSnapshot !== null,
    eventCount: () => restoredEventCount + workflowEventCount,
  });
  // A heap restored from the parked cache carries the scan of the log
  // before its tail; continued over every event fed to the VM, it is carried
  // again by the heap this delivery parks.
  let retryExhaustionScan = maybeWarnRepeatedRetryExhaustion({
    runId,
    workflowName,
    events,
    from:
      preloadedSnapshot?.source === 'parked'
        ? preloadedSnapshot.retryExhaustionScan
        : undefined,
  });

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

  /**
   * `experimental_rateLimit()` slots this invocation wrote the
   * `rate_acquired` of, as `correlationId@createdSlot`. A call the World
   * reserved again past its grace gets a new `rate_created`, and so a new
   * key.
   */
  const acquiredRateSlots = new Set<string>();
  const rateSlotKey = (correlationId: string, createdSlot: number) =>
    `${correlationId}@${createdSlot}`;
  /**
   * Waiting `experimental_lock()` calls this delivery asked for their slot,
   * and the retry time the World answered with: each is asked once per
   * delivery, whatever its backstop (a handoff from another run arrives as a
   * plain wake of this run), then not again before that time. A call whose
   * `lock_created` this delivery wrote heard its retry time from the write.
   */
  const lockNotBeforeMs = new Map<string, number>();
  /**
   * Waiting lock calls one of this run's own writes handed a slot to
   * (`EventResult.lockHandoffs`): asked for at once, in this delivery.
   */
  const ownLockHandoffs = new Set<string>();
  {
    const delivered = writer.onLockHandoffs;
    writer.onLockHandoffs = (handoffs) => {
      for (const handoff of handoffs) {
        if (handoff.runId === runId) ownLockHandoffs.add(handoff.correlationId);
      }
      // The delivery's own callback wakes the other runs.
      delivered?.(handoffs);
    };
  }
  /**
   * Lock calls whose `lock_acquired` this delivery wrote: settled by what
   * the log brings back.
   */
  const claimedLocks = new Set<string>();
  /** A lock claim found its call settled elsewhere: list the log again. */
  let lockReloadDue = false;
  /** Whether this delivery asks for a waiting lock call's slot now. */
  const lockDue = (correlationId: string): boolean => {
    if (claimedLocks.has(correlationId)) return false;
    if (ownLockHandoffs.has(correlationId)) return true;
    const notBefore = lockNotBeforeMs.get(correlationId);
    return notBefore === undefined || notBefore <= Date.now();
  };
  /**
   * A pending op's timer, or undefined: an open `sleep()` this invocation
   * has not completed, or a rate limit call waiting for the slot its
   * `rate_created` recorded (see `PendingRate.resumeAt`).
   */
  const timerOf = (
    op: PendingOperation
  ):
    | {
        kind: 'wait' | 'rate' | 'lock';
        correlationId: string;
        resumeAtMs: number;
        createdSlot?: number;
      }
    | undefined => {
    if (op.type === 'wait') {
      if (completedWaitIds2.has(op.correlationId)) return undefined;
      return {
        kind: 'wait',
        correlationId: op.correlationId,
        resumeAtMs: new Date((op as PendingWait).resumeAt).getTime(),
      };
    }
    if (op.type === 'rate') {
      const rate = op as PendingRate;
      if (rate.resumeAt === undefined || rate.createdSlot === undefined) {
        return undefined;
      }
      if (
        acquiredRateSlots.has(rateSlotKey(rate.correlationId, rate.createdSlot))
      )
        return undefined;
      return {
        kind: 'rate',
        correlationId: rate.correlationId,
        resumeAtMs: new Date(rate.resumeAt).getTime(),
        createdSlot: rate.createdSlot,
      };
    }
    if (op.type === 'lock') {
      // A lock call waiting in its key's queue: its timer is its backstop,
      // or the retry time the World last answered this delivery with; a
      // slot this run's own write handed it is due now. A call the World
      // answered without a retry time has none (`Infinity`): a handoff's
      // wake, or the World's lock tick, wakes it, and no timer is armed.
      const lock = op as PendingLock;
      if (lock.createdSlot === undefined) return undefined;
      if (claimedLocks.has(lock.correlationId)) return undefined;
      return {
        kind: 'lock',
        correlationId: lock.correlationId,
        resumeAtMs: ownLockHandoffs.has(lock.correlationId)
          ? Date.now()
          : (lockNotBeforeMs.get(lock.correlationId) ??
            (lock.retryAt !== undefined
              ? new Date(lock.retryAt).getTime()
              : Number.POSITIVE_INFINITY)),
        createdSlot: lock.createdSlot,
      };
    }
    return undefined;
  };
  /**
   * A timer's last-hop delay: a sleep's rounds up to its deadline; a rate
   * limit call further out than the in-process window wakes that much early
   * and waits the rest in this process (`waitTimerDelaySeconds`). Never 0:
   * an elapsed one still gets a continuation.
   */
  const timerSeconds = (
    kind: 'wait' | 'rate' | 'lock',
    resumeAtMs: number
  ): number =>
    Math.max(
      1,
      waitTimerDelaySeconds({
        kind,
        remainingMs: resumeAtMs - Date.now(),
        windowMs: getOrchestratorRateWaitMs(),
      })
    );
  /**
   * Records the end of a rate limit call's wait: the `rate_acquired` naming
   * its `rate_created`'s slot. A World whose clock is a little behind this
   * one refuses it as too early; it is retried in process for a moment
   * (`RATE_TOO_EARLY_RETRY_MS`), then the call's timer is sent again for
   * what is left. A conflict (another invocation acquired it, or the call
   * was settled) leaves it to the log. What the World commits (the
   * `rate_acquired`, or a new `rate_created` or `rate_failed` after a late
   * wake) reaches the VM off the response.
   */
  const acquireRateSlot = async (
    correlationId: string,
    createdSlot: number,
    resumeAtMs: number
  ): Promise<void> => {
    acquiredRateSlots.add(rateSlotKey(correlationId, createdSlot));
    for (let attempt = 0; ; attempt++) {
      try {
        await createEvent({
          eventType: 'rate_acquired',
          specVersion: SPEC_VERSION_RATE_LIMITS,
          correlationId,
          eventData: { createdSlot },
        });
        return;
      } catch (err) {
        const backoffMs = RATE_TOO_EARLY_RETRY_MS[attempt];
        if (
          TooEarlyError.is(err) &&
          backoffMs !== undefined &&
          getOrchestratorRateWaitMs() > 0 &&
          (params.inlineDeadlineMs === undefined ||
            Date.now() + backoffMs <=
              params.inlineDeadlineMs - getInlineStepDeadlineMarginMs())
        ) {
          await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        if (TooEarlyError.is(err)) {
          const retryAfterMs = Math.max(1, err.retryAfter ?? 1) * 1000;
          const atMs = Math.max(resumeAtMs, Date.now() + retryAfterMs);
          await timerSender.send({
            correlationId,
            resumeAtMs: atMs,
            seconds: Math.max(1, Math.ceil((atMs - Date.now()) / 1000)),
          });
          return;
        }
        if (EntityConflictError.is(err)) return;
        throw err;
      }
    }
  };
  /**
   * Asks the World again for a waiting lock call's slot: `lock_acquired`
   * naming its `lock_created`. The World commits `lock_acquired` once the
   * call holds a slot (a handoff gave it one), `lock_failed` if it ended,
   * or refuses with `TooEarlyError` while it still waits, carrying the next
   * retry time: the call is not asked again in this delivery before it, and
   * its timer is armed for it. What the World commits reaches the VM off
   * the response. No in-process retry: a lock is handed over, not timed.
   */
  const acquireLockSlot = async (
    correlationId: string,
    createdSlot: number,
    backstopMs: number,
    /** The `lock_created`'s logged retry time: its timer grid's anchor. */
    anchorMs: number
  ): Promise<void> => {
    ownLockHandoffs.delete(correlationId);
    claimedLocks.add(correlationId);
    try {
      await createEvent({
        eventType: 'lock_acquired',
        specVersion: SPEC_VERSION_LOCKS,
        correlationId,
        eventData: {
          createdSlot,
          // The runtime arms the lock ticks this World names.
          ...(worldRunsLockTicks(world) && { lockTicks: true }),
        },
      });
    } catch (err) {
      if (TooEarlyError.is(err)) {
        claimedLocks.delete(correlationId);
        if (err.retryAt === undefined && err.lockTick !== undefined) {
          // Still waiting, with no retry time: the World's lock tick (armed
          // from this answer by the writer) or a handoff's wake asks next.
          // No timer, and not asked again in this delivery.
          lockNotBeforeMs.set(correlationId, Number.POSITIVE_INFINITY);
          return;
        }
        const retryAtMs =
          err.retryAt?.getTime() ??
          Date.now() + Math.max(1, err.retryAfter ?? 1) * 1000;
        lockNotBeforeMs.set(correlationId, retryAtMs);
        // On the call's own timer grid, so every delivery that asks arms
        // the one timer the call already has (`lockTimerAtMs`).
        const atMs = lockTimerAtMs({
          anchorMs,
          retryAtMs,
          nowMs: Date.now(),
        });
        await timerSender.send({
          correlationId,
          seconds: timerSeconds('lock', atMs),
          resumeAtMs: atMs,
        });
        return;
      }
      claimedLocks.delete(correlationId);
      if (EntityConflictError.is(err)) {
        // Already claimed by another delivery, or settled: the log has it,
        // so it is listed again. Not asked again soon, but its timer still
        // goes out on exit, in case the log brings nothing.
        lockNotBeforeMs.set(
          correlationId,
          Math.max(backstopMs, Date.now() + LOCK_CONFLICT_RETRY_MS)
        );
        lockReloadDue = true;
        return;
      }
      if (isLockRefusal(err)) {
        const fatal = new FatalError(
          `experimental_lock() claim was refused by the World: ${err instanceof Error ? err.message : String(err)}`
        );
        fatal.cause = err;
        throw fatal;
      }
      throw err;
    }
  };

  // Check for elapsed waits
  const now = Date.now();
  const completedWaitIds = new Set(
    events
      .filter((e) => e.eventType === 'wait_completed')
      .map((e) => e.correlationId)
  );
  const isElapsedWait = (event: Event): boolean => {
    if (
      event.eventType !== 'wait_created' ||
      !event.correlationId ||
      completedWaitIds.has(event.correlationId)
    ) {
      return false;
    }
    const resumeAt = (event.eventData as Record<string, unknown> | undefined)
      ?.resumeAt;
    return (
      !!resumeAt &&
      (now >= new Date(resumeAt as string).getTime() ||
        params.wakeUpWaits?.has(event.correlationId) === true)
    );
  };
  await armChainsBeforeCompletion(
    events,
    events.filter(isElapsedWait).map((event) => event.correlationId!)
  );
  for (const event of events) {
    if (!isElapsedWait(event) || event.eventType !== 'wait_created') continue;
    const correlationId = event.correlationId!;
    try {
      const result = await createEvent({
        eventType: 'wait_completed',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        correlationId,
        eventData: { resumeAt: new Date(event.eventData.resumeAt) },
      });
      completedWaits.add(correlationId);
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
  // Rate limit calls whose slot has come (never by `run.wakeUp()`): the
  // `rate_acquired` naming each one's newest `rate_created`, written at once
  // so the writer sends them in one batch (see `InBandWriter.create`).
  const dueRateAcquires: Promise<void>[] = [];
  for (const wait of openWaits(events)) {
    if (wait.kind !== 'rate' || wait.resumeAtMs > Date.now()) continue;
    const createdSlot = eventIdToSlot(wait.event.eventId);
    if (createdSlot === null) continue;
    dueRateAcquires.push(
      acquireRateSlot(wait.correlationId, createdSlot, wait.resumeAtMs)
    );
  }
  // Waiting lock calls: each is asked for its slot once per delivery (a
  // handoff from another run wakes this run with a plain message).
  for (const wait of openWaits(events)) {
    if (wait.kind !== 'lock' || !lockDue(wait.correlationId)) continue;
    const createdSlot = eventIdToSlot(wait.event.eventId);
    if (createdSlot === null) continue;
    dueRateAcquires.push(
      acquireLockSlot(
        wait.correlationId,
        createdSlot,
        wait.resumeAtMs,
        wait.resumeAtMs
      )
    );
  }
  await Promise.all(dueRateAcquires);
  // The VM has not started, so whatever those writes handed back (each
  // wait_completed, plus anything another writer appended that they skipped
  // over) joins the initial log instead of waiting for a feed.
  events.push(...logView.takeContiguous());
  if (completedWaits.size > 0) await armCompletedChains(events);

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

  // The VM is handed the log in the order the run consumed it
  // (`./consumption-order.ts`). After a snapshot restore `events` is the log
  // above the snapshot's cursor. The delivery that saves a snapshot has no
  // speculative write of its own in flight, but another delivery of the run
  // can: a snapshot whose cursor one of those writes is ordered before was
  // dropped above, and one that arrives later restarts the delivery
  // (`checkFedOrder`).
  let session: Awaited<ReturnType<typeof startQuickJSWorkflow>>;
  let vmRestoreAndReplayMs = 0;
  const arm = workflowRun.executionContext?.benchmarkArm;
  const allowLive = arm ? arm === 'live' : liveParkingEnabled();
  const vmRestoreStart = tick();
  // Record the replay start boundary for hook-resume TTR and step-latency
  // telemetry (TTFS/STSO/RSFS), mirroring `node:vm` in `delivery.ts`.
  let resumeTracking = params.resumeTracking;
  const initialReplayStartMs = Date.now();
  if (resumeTracking) {
    resumeTracking.replayStartedAtMs ??= initialReplayStartMs;
  }
  let lastTurnReplayMs = 0;
  let retainedTurn = false;
  let preStepBlockingMs = 0;
  // Background steps created alongside the inline steps about to launch.
  // Their `step_created` events are fed back before those inline steps
  // start, but belong to the same suspension: the node engine decides the
  // batch's latency eligibility from the log before them, so they are left
  // out here too (otherwise a fan-out wider than the inline cap would never
  // measure TTFS or STSO).
  const batchOverflowCreations = new Set<string>();

  try {
    if (existingSnapshot && 'session' in existingSnapshot.data) {
      const candidate = existingSnapshot.data;
      if (
        !allowLive ||
        candidate.workflowCode !== workflowCodeForVM ||
        candidate.deploymentId !== workflowRun.deploymentId
      ) {
        throw new Error(
          'Parked QuickJS session no longer matches the deployment'
        );
      }
      const live = takeLiveVM(world, runId, candidate);
      if (!live) {
        snapshotFallbackReason = 'live_checkout_miss';
        throw new Error('Parked QuickJS session was already taken or evicted');
      }
      try {
        await live.resumeLive!(encryptionKey, consumptionOrder(events));
        session = live;
      } catch (error) {
        live.dispose();
        throw error;
      }
    } else {
      session = await startQuickJSWorkflow({
        requireEventClaims: true,
        loadAsset: params.loadAsset,
        // Pass the STRIPPED bundle to the VM so the inline source map
        // doesn't end up in the QuickJS heap. The original (unstripped)
        // `workflowCode` is still kept in this host-side scope and is used
        // by `remapErrorStack` on workflow failures below.
        workflowCode: workflowCodeForVM,
        workflowId,
        workflowRun,
        events: consumptionOrder(events),
        existingSnapshot: existingSnapshot && {
          metadata: existingSnapshot.metadata,
          data: existingSnapshot.data as Uint8Array,
          inlineState:
            preloadedSnapshot?.source === 'parked'
              ? takeParkedInlineState(
                  world,
                  runId,
                  existingSnapshot.data as Uint8Array
                )
              : undefined,
        },
        worldCapabilities: world.capabilities,
        encryptionKey,
        port,
        runInput,
      });
    }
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
    if (snapshotFallbackReason === 'live_checkout_miss') {
      runtimeLogger.debug(
        'QuickJS runtime: live checkout missed, falling back to full replay',
        { workflowRunId: runId }
      );
      wfdiag('live_checkout_miss', {});
    } else {
      runtimeLogger.warn(
        'QuickJS runtime: snapshot restore failed, falling back to full replay',
        { workflowRunId: runId, message: (err as Error)?.message }
      );
      wfdiag('snapshot_restore_failed', { message: (err as Error)?.message });
      snapshotFallbackReason = 'restore_failed';
    }
    // `snapshotStored` stays set: the unusable snapshot is still in
    // storage, and the terminal paths must delete it. Evict the parked copy
    // these bytes came from, if any, so the next delivery doesn't retry it.
    deleteParkedQuickJSSnapshot(world, runId, existingSnapshot.data);
    existingSnapshot = null;
    // The refetched log below is the WHOLE run — the pre-snapshot count
    // no longer describes anything not already in events/seenEventIds.
    restoredEventCount = 0;
    // Refetch the FULL log (the earlier fetch started at the snapshot's
    // cursor), and tell the log view the VM is now fed all of it.
    const read = await listRunLogFrom(
      world,
      runId,
      null,
      SPEC_VERSION_SINGLE_ORCHESTRATOR
    );
    eventsFetchedPages += read.pages;
    events = read.events;
    logView.resetForFullReplay(events, read.cursor, read.covered);
    session = await startQuickJSWorkflow({
      requireEventClaims: true,
      loadAsset: params.loadAsset,
      workflowCode: workflowCodeForVM,
      workflowId,
      workflowRun,
      events: consumptionOrder(events),
      worldCapabilities: world.capabilities,
      encryptionKey,
      port,
      runInput,
    });
  }
  // Trial only: report actual checkout, not just eligibility. A step
  // dispatched to another process cannot observe this delivery's marker.
  if (arm) {
    const host = globalThis as typeof globalThis & {
      __trialSessions?: Map<string, unknown>;
    };
    host.__trialSessions ??= new Map();
    const sessions = host.__trialSessions;
    if (sessions.size >= 256) sessions.delete(sessions.keys().next().value!);
    sessions.set(runId, {
      path: !existingSnapshot
        ? 'replay'
        : 'session' in existingSnapshot.data
          ? 'live'
          : preloadedSnapshot?.source === 'parked'
            ? 'bytes'
            : 'storage',
      restoreMs: tick() - vmRestoreStart,
      heap: session.linearMemoryBytes,
      delivery: crypto.randomUUID(),
    });
  }
  let result = session.result;
  params.replayRecoveryReporter?.activate();
  lastTurnReplayMs = Date.now() - initialReplayStartMs;
  if (
    resumeTracking &&
    result.suspended?.pendingOperations.some((op) => op.type === 'step')
  ) {
    resumeTracking.nextStepEncounteredAtMs ??= Date.now();
  }
  const snapshotRestoreMs = Math.round(snapshotLoadMs + vmRestoreAndReplayMs);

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

  if (existingSnapshot) {
    runtimeLogger.info('QuickJS runtime: restored VM snapshot', {
      workflowRunId: runId,
      deltaEvents: events.length,
      loadMs: snapshotLoadMs,
      restoreMs: snapshotRestoreMs,
      tailLoaded: preloadedSnapshot !== undefined,
    });
  }
  const restoredFromParked =
    existingSnapshot !== null && preloadedSnapshot?.source === 'parked';
  if (snapshotThreshold > 0 || preloadedSnapshot?.source === 'parked') {
    parentSpan?.setAttributes({
      ...Attribute.QuickJSSnapshotRestored(!!existingSnapshot),
      ...(existingSnapshot
        ? {
            ...Attribute.QuickJSSnapshotDeltaEvents(events.length),
            ...Attribute.QuickJSSnapshotLoadMs(snapshotLoadMs),
            ...Attribute.QuickJSSnapshotRestoreMs(snapshotRestoreMs),
            ...Attribute.QuickJSSnapshotTailLoad(
              preloadedSnapshot !== undefined
            ),
            ...Attribute.QuickJSSnapshotParked(restoredFromParked),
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
  const seenNoopIds = new Set<string>();
  // Events first seen after the initial log, for the repeated-step warning.
  const fedEvents: Event[] = [];
  // In-order view of every event this invocation saw, for step latency
  // eligibility (TTFS / STSO / RSFS). Unlike `fedEvents`, never drained, so
  // it holds only what `computeStepLatencyTracking` reads: a fed event's
  // `eventData` (a step's result, a hook's payload) is not kept alive for
  // the rest of the delivery by it.
  const latencyView = (event: Event): Event =>
    ({
      eventId: event.eventId,
      eventType: event.eventType,
      correlationId: event.correlationId,
      createdAt: event.createdAt,
      ...(event.occurredAt !== undefined
        ? { occurredAt: event.occurredAt }
        : {}),
    }) as Event;
  const latencyLogEvents: Event[] = events.map(latencyView);
  let collectFedEvents = false;
  const noteSeenEvent = (event: Event): void => {
    if (!event.eventId) return;
    if (collectFedEvents && !seenEventIds.has(event.eventId)) {
      fedEvents.push(event);
      latencyLogEvents.push(latencyView(event));
    }
    seenEventIds.add(event.eventId);
    if (isSealedNoopEvent(event)) seenNoopIds.add(event.eventId);
  };
  for (const e of events) {
    noteSeenEvent(e);
  }
  collectFedEvents = true;
  // Events processed since the last persisted snapshot (or since run start
  // when booting fresh) — compared against snapshotThreshold at suspension
  // exit to decide whether to persist a new snapshot. A heap restored from
  // the parked cache carries the count it had not persisted yet; without it
  // a run that keeps resuming from RAM would never reach the threshold.
  let eventsProcessedSinceSnapshot =
    events.length +
    (restoredFromParked ? (preloadedSnapshot?.eventsSincePersisted ?? 0) : 0);
  // Step cids already executed inline by this invocation.
  const executedStepIds = new Set<string>();
  // Waits and attribute writes this invocation committed (see
  // `dispatchPendingOps.writtenOpIds`).
  const writtenOpIds = new Set<string>();
  // Step cids whose `step_created` this invocation wrote on the inline path.
  // The VM only learns of those events from a later listing, so until then
  // its pending op still reads as uncreated; dispatch must not write the
  // event a second time.
  const inlineCreatedStepIds = new Set<string>();
  // Steps for which THIS invocation already sent a queue message.
  const queuedStepIds = new Set<string>();
  // Steps past the inline cap whose creation the World answered 409 while
  // the log held no creation of them, so their message was not sent (see
  // the overflow handoff in the loop). Kept until the step is queued or run
  // by this invocation: the creation may reach the log view later (a write
  // that landed and whose read lagged), where the step is no longer fresh
  // and no pass would queue it.
  const unsentConflictedSteps = new Map<string, PendingStep>();
  // Where the log view ended when the oldest of those steps was refused. A
  // later read for them starts here, not at the view's current end: the
  // feed may since have carried the view past a creation that landed, with
  // no pass run to send the step's message.
  let conflictedSince: { cursor: string | null } | undefined;
  /** The steps of {@link unsentConflictedSteps} still owed a decision. */
  const openConflictedSteps = (): PendingStep[] => {
    for (const cid of [...unsentConflictedSteps.keys()]) {
      if (queuedStepIds.has(cid) || executedStepIds.has(cid)) {
        unsentConflictedSteps.delete(cid);
      }
    }
    if (unsentConflictedSteps.size === 0) conflictedSince = undefined;
    return [...unsentConflictedSteps.values()];
  };
  // Overflow steps currently being created and queued in the background
  // alongside running inline step bodies (`creationsInFlight`). Excluded from
  // subsequent turns' `freshSteps` so they are never double-dispatched.
  const backgroundDispatchingCids = new Set<string>();
  const creationsInFlight = new Set<Promise<void>>();
  const creationBatchesQueuing = new Set<Promise<void>>();
  let trailingCreationFailure: unknown;
  const trackCreationInFlight = (work: Promise<void>): void => {
    const tracked = work.catch((err) => {
      trailingCreationFailure ??= err;
    });
    creationsInFlight.add(tracked);
    void tracked.finally(() => {
      creationsInFlight.delete(tracked);
    });
  };
  const drainCreationsInFlight = async (): Promise<void> => {
    while (creationsInFlight.size > 0) {
      await Promise.allSettled([...creationsInFlight]);
    }
    if (trailingCreationFailure !== undefined) {
      throw trailingCreationFailure;
    }
  };
  // Aborts THIS invocation already recorded (hook_received written).
  // Guards against re-recording when the VM-side flag has not been
  // cleared yet within the same iteration.
  const recordedAbortIds = new Set<string>();
  // Waits for which THIS invocation already completed/scheduled work.
  const completedWaitIds2 = new Set<string>();
  const maxInlineSteps = getMaxInlineSteps();
  const inlineMarginMs = getInlineStepDeadlineMarginMs();
  /** Whether an inline step may still start (see `inlineDeadlineMs`). */
  const mayInlineNow = (): boolean =>
    mayStartInlineStep({
      nowMs: Date.now(),
      deadlineMs: params.inlineDeadlineMs,
      marginMs: inlineMarginMs,
    });
  // Set when a turn began at or past the invocation's inline deadline: the
  // run continues in the next delivery.
  let deadlineReached = false;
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
    | ({
        data: Uint8Array;
        rngDraws: number;
        lastUlid: string | undefined;
        serdeRootPtr: number;
        clockMs: number;
        engineVersion: string;
        /** Live QuickJS heap at capture (see `SnapshotMetadata.heapBytes`). */
        heapBytes?: number;
      } & CapturedLogPosition)
    | undefined;
  let liveCandidate: ParkedQuickJSSnapshot | undefined;
  let capturedForStorage = false;
  let capturedForParkedCache = false;
  // Set when an inline step's lazy claim came back `throttled`: the exit
  // defers a fresh orchestrator invocation by this many seconds (the longest
  // backoff in the batch) instead of handing the step to the queue.
  let throttledReplaySeconds: number | undefined;

  /**
   * Steps whose outcome the VM has been fed. Under run-ahead an outcome can
   * reach the VM before its body's settlement is acted on, and that
   * settlement must not then ask for a fresh read of it.
   */
  const fedOutcomeStepIds = new Set<string>();
  const noteFedOutcomes = (fed: readonly Event[]): void => {
    for (const e of fed) {
      if (
        (e.eventType === 'step_completed' || e.eventType === 'step_failed') &&
        e.correlationId
      ) {
        fedOutcomeStepIds.add(e.correlationId);
      }
    }
  };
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
    const requested = new Set<string>();
    let hasMore = true;
    while (hasMore) {
      // Under the orchestrator's read deadline, for the reason
      // `loadAfter` in delivery.ts gives: a held read would hold the run.
      const pageCursor = cursor ?? undefined;
      if (pageCursor !== undefined) requested.add(pageCursor);
      const response = await readWithDeadline(
        (signal) =>
          world.events.list({
            runId,
            pagination: {
              sortOrder: 'asc',
              cursor: pageCursor,
              limit: 1000,
            },
            resolveData: REPLAY_RESOLVE_DATA,
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            ...(signal ? { signal } : {}),
          }),
        {
          timeoutMs: getOrchestratorReadTimeoutMs(),
          label: 'Event log read',
          runId,
          onTimeout: (error) => writer.noteWorldError(error),
        }
      );
      for (const e of response.data) {
        // Before the id check: the event at a speculative position has the
        // id the speculative one was given.
        logView.screen(e);
        screenWrittenEvents([e], 'listing');
        if (e.eventId && seenEventIds.has(e.eventId)) continue;
        noteSeenEvent(e);
        unseen.push(e);
      }
      // A cursor is the World's to define, the empty string included.
      if (response.cursor != null) {
        cursor = response.cursor;
        listed += response.data.length;
      } else if (response.data.length > 0) {
        // Events with no cursor after them: how many events the cursor
        // covers is no longer known (snapshot saves stop for this
        // invocation).
        listedWithoutCursor = true;
      }
      hasMore = logReadGoesOn(runId, response, requested);
    }
    logView.advanceCursor(cursor, listedWithoutCursor ? undefined : listed);
    logView.markFed(unseen);
    noteFedOutcomes(unseen);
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
      noteSeenEvent(e);
    }
    noteFedOutcomes(queued);
    return queued;
  };

  // Inline steps run as background work of this delivery, so the live VM
  // keeps advancing while a body runs: a due timer completes its wait, a hook
  // payload or an abort reaches the workflow, a sibling's outcome resolves.
  // Events reach the VM only between turns of the loop below, in log order,
  // through the view. Every body settles before the delivery returns.
  type InlineSettled = {
    step: PendingStep;
    outcome: PromiseSettledResult<StepExecutionResult>;
  };
  const inFlightInline = new Map<string, Promise<void>>();
  /** Set when the workflow finished while an inline body still ran. */
  let deferInlineDrain = false;
  const settledInline: InlineSettled[] = [];
  let inlineFeed: LiveLogFeed | undefined;
  /** Removes the live feed's listener on the writer's commits. */
  let stopInlineFeedActivity: (() => void) | undefined;
  /** Events the live feed delivered so far in this invocation. */
  let fedEventCount = 0;
  /**
   * Starts the live feed once: events other writers commit (a background
   * step's outcome, a hook payload, a cancellation) are pushed or polled into
   * the view and wake the loop.
   */
  const ensureInlineFeed = (): void => {
    if (inlineFeed || !logView.tracking) return;
    inlineFeed = new LiveLogFeed(world, runId, {
      // From what this invocation already knows, its own writes included: a
      // feed started late would otherwise wait on positions it never hears
      // of again, and drop everything after them until a poll fills in.
      afterSlot: Math.max(
        maxEventSlot(events) ?? 0,
        logView.highestKnownSlot ?? 0
      ),
      cursor: logView.logCursor,
      pollIntervalMs: getOrchestratorPollIntervalMs(),
      feedPollIntervalMs: getOrchestratorFeedPollIntervalMs(),
      onEvents: (fed) => {
        fedEventCount += fed.length;
        // The writer is not told of these positions: the feed can echo a
        // write of this delivery before its response, and a position counted
        // twice would push the next run-ahead prediction past the slot it
        // takes. A prediction another writer made stale is refused by the
        // view instead (`queueSpeculative`), and that write is awaited.
        screenWrittenEvents(fed, 'live feed');
        logView.absorb({ events: fed });
        notifyProgress();
      },
      // Ends a linger waiting on a push that will not come.
      onFeedDown: () => notifyProgress(),
      onWorldError: (error) => writer.noteWorldError(error),
    });
    inlineFeed.start();
    // Without a push, the poll's backoff starts over on each write of this
    // delivery (see `LiveLogFeed.noteActivity`).
    const feed = inlineFeed;
    stopInlineFeedActivity = writer.addCommitListener(() =>
      feed.noteActivity()
    );
  };
  let progressDirty = false;
  let progressWaiter: (() => void) | undefined;
  // The timer of the pending progress wait. A caller that stops waiting (a
  // linger that ends, a rate slot that comes) clears it: left running, it
  // would hold this delivery in memory until the run's next wait fell due.
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  const notifyProgress = (): void => {
    progressDirty = true;
    const waiter = progressWaiter;
    progressWaiter = undefined;
    waiter?.();
  };
  /** Stops waiting for progress: drops the waiter and clears its timer. */
  const stopWaitingForProgress = (): void => {
    progressWaiter = undefined;
    clearTimeout(progressTimer);
    progressTimer = undefined;
  };

  // ---- Run-ahead (runtime/out-of-band-observation.ts) ----
  //
  // At a boundary the classification calls inert, an inline step's outcome
  // reaches the VM as soon as its body returns, while its `step_completed` or
  // `step_failed` is still in flight, and the new inline steps of the next
  // boundary start while their creation-bearing `step_started` batch is in
  // flight, so consecutive steps overlap their writes. Every write still
  // goes through the in-band writer, in decision order, as a required write:
  // any failure stops the writer, so nothing is written from a speculative
  // state after it. A speculative event is placed at the position the writer
  // predicts for it and fed to the VM in position order like any other
  // (`QuickJSLogView.queueSpeculative`). At most `runAheadDepth` outcomes are
  // unconfirmed at once.
  //
  // The node engine repairs a speculative write another writer displaced in
  // place. The live VM here cannot take back an event it consumed, so a
  // displacement ends the pass in a `RunAheadStopError` once the writes in
  // flight settled, and `delivery.ts` restarts the delivery in place from a
  // fresh load, with run-ahead off for the rest of it. An event that could
  // change the workflow's path found below a speculative write also stops
  // the writer's further decisions first, as on the node engine.
  const runAheadDepth = Math.max(0, params.runAheadDepth ?? 0);
  // Speculative decisions (see the parameter). This engine feeds its live VM
  // in slot order and cannot take an event back, so it keeps the order the
  // marks describe equal to slot order, in three ways:
  //
  // - A mark is the highest position the view or the writer knows is
  //   committed, below every speculative event not confirmed where it was
  //   placed. A speculative event is fed only once every position below it
  //   is, so the VM has consumed everything a mark names, as what
  //   committed there, before the marked event.
  // - No run-ahead write is made while a write on the awaited path is
  //   unanswered (`InBandWriter.awaitedWritesInFlight`): that write's event
  //   would sit below the marked one, above its mark, and a replay would
  //   consume the marked one first.
  // - Another writer's event below a speculative one still displaces it, and
  //   the delivery restarts from a fresh load, as before. That load is
  //   handed to the VM in consumption order, which puts the other writer's
  //   event after the marked events decided without it: what this delivery
  //   had already written stays right, whatever the event is.
  const speculativeDecisions =
    runAheadDepth > 0 && params.speculativeDecisions === true;
  /** The last `consumedThrough` sent: marks never decrease. */
  let lastConsumedThrough = 0;
  const consumedThroughNow = (): { consumedThrough?: number } => {
    if (!speculativeDecisions) return {};
    // The writer knows of an answered write a few turns of the event loop
    // before the view has absorbed it.
    let known = Math.max(
      logView.highestKnownSlot ?? 0,
      writer.highestKnownSlot
    );
    // Not at or past a speculative event no write has confirmed where it
    // was placed: the VM consumed that position as the speculative event,
    // and what is known to have committed there may be another writer's.
    for (const slot of placedBySlot.keys()) {
      if (slot <= known) known = slot - 1;
    }
    lastConsumedThrough = Math.max(lastConsumedThrough, known);
    return { consumedThrough: lastConsumedThrough };
  };
  /** Stops a delivery whose World answered a marked write without its mark. */
  const checkConsumedThrough = (
    committed: Event,
    sent: number | undefined
  ): void => {
    if (sent === undefined || committed.consumedThrough === sent) return;
    disableRunAheadLiveOrderFor(world);
    throw new RunAheadStopError(
      'the World does not return the consumedThrough of an in-band write'
    );
  };
  /** Whether a run-ahead write may be made now (see above). */
  const mayWriteAhead = (): boolean =>
    !speculativeDecisions || writer.awaitedWritesInFlight === 0;
  /**
   * Inline steps whose body wrote an event to this run's log itself (a
   * step-initiated abort, or `resumeHook()` on a hook of this run): the
   * event committed before the body returned, so the step's outcome is
   * written on the awaited path, behind it.
   */
  const wroteToOwnRun = new Set<string>();
  type Speculation = { event: Event; settled: Promise<void> };
  /** Speculative writes in flight, by the position each event holds. */
  const speculationsBySlot = new Map<number, Speculation>();
  /** Speculative events by predicted position, until confirmed there. */
  const placedBySlot = new Map<number, Event>();
  /** Every position this invocation placed a speculative event at. */
  const aheadSlots = new Set<number>();
  /**
   * The highest position the VM consumed an event with no `consumedThrough`
   * at. After a snapshot restore that is at least the position below the
   * first event above the cursor; with nothing above the cursor yet it is
   * taken from the first event fed.
   */
  let consumedUnmarkedSlot = existingSnapshot
    ? (slotBelowFirst(events) ?? 0)
    : 0;
  let restoredBoundaryKnown =
    !existingSnapshot || slotBelowFirst(events) !== undefined;
  for (const event of events) {
    if (event.consumedThrough !== undefined) continue;
    const slot = eventIdToSlot(event.eventId);
    if (slot !== null && slot > consumedUnmarkedSlot) {
      consumedUnmarkedSlot = slot;
    }
  }
  /**
   * Checks `fed`, about to be handed to the live VM, against what it already
   * consumed. A marked event of another delivery of this run (its write was
   * in flight when this one read the log) is consumed before every unmarked
   * event above its mark (`./consumption-order.ts`). When the VM already
   * holds such an event, its state is not a prefix of the run's consumption
   * order, and the delivery restarts from a fresh load, which orders the
   * whole log and drops a snapshot the write crossed. This invocation's own
   * speculative events are fed at the position they were placed at, behind
   * everything their mark names.
   */
  const checkFedOrder = (fed: readonly Event[]): void => {
    for (const event of fed) {
      const slot = eventIdToSlot(event.eventId);
      if (slot === null || aheadSlots.has(slot)) continue;
      if (!restoredBoundaryKnown) {
        restoredBoundaryKnown = true;
        consumedUnmarkedSlot = Math.max(consumedUnmarkedSlot, slot - 1);
      }
      const mark = event.consumedThrough;
      if (mark === undefined) {
        consumedUnmarkedSlot = Math.max(consumedUnmarkedSlot, slot);
      } else if (mark < consumedUnmarkedSlot) {
        throw new RunAheadStopError(
          `the ${event.eventType} at ${event.eventId} is ordered before an event the VM already consumed`
        );
      }
    }
  };
  /** Set when a speculative write failed; the pass stops with it. */
  let runAheadFailure: unknown;
  /** Set once a speculative write was displaced; the pass restarts. */
  let runAheadDisplaced: string | undefined;
  /**
   * The classifications under which speculative writes are in flight, each
   * with the count of its writes still in flight. A context leaves once its
   * last write settled, so the hazard check and the next boundary read at
   * most the depth's worth of them, not one per boundary the delivery ever
   * ran ahead of (each holds every step run so far, so keeping them all
   * makes a step's cost grow with the log).
   */
  const runAheadContexts = new Map<RunAheadContext, number>();
  /** Steps whose `step_started` is durable (see `mayStillWriteAfterHazard`). */
  const committedStarts = new Set<string>();
  /** What became of the start of each body a failed batch started. */
  const startReports = new BatchStartReports(runId);
  /** Inline steps whose retry moved to their own message. */
  const retriedInBackground = new Set<string>();
  /** Ids of the events this delivery's writes committed. */
  const ownEventIds = new Set<string>();
  /** Whether the latest boundary was classified inert. */
  let boundaryInert = false;
  /**
   * Set when code in the VM read the clock while the VM held a speculative
   * event no write had confirmed at its position. This engine advances its
   * clock to every event it reads, an unread hook payload or an `attr_set`
   * included (`processEvents`, `quickjs-runtime.ts`), so another writer's
   * event landing below a speculative one gives a replay a later
   * `Date.now()` after it than the workflow read. A decision made without
   * reading the clock cannot tell where such an event landed: its payload is
   * buffered, or, for an attribute, invisible to workflow code. One made
   * after a read can, so a boundary that follows one decides only once the
   * speculative events are confirmed (see `classifyBoundary`'s caller), and
   * a displaced one restarts the delivery before anything is decided from
   * it. Cleared once no unconfirmed speculative event is in the VM.
   */
  let clockReadOnSpeculation = false;
  /** Whether the VM holds a speculative event not yet confirmed there. */
  const vmHoldsUnconfirmedSpeculation = (): boolean => {
    const fed = logView.fedThroughSlot;
    if (fed === undefined) return false;
    for (const slot of placedBySlot.keys()) {
      if (slot <= fed) return true;
    }
    return false;
  };
  /**
   * Set once this delivery has seen the run end (another writer's
   * `run_cancelled`, say): nothing more runs ahead, so no body starts ahead
   * of a start the World will refuse. The node engine stops before its next
   * pass on the same event.
   */
  let runEndSeen = false;
  /**
   * Turbo: whether the backgrounded `run_started` has committed. A body
   * started from a creation run-ahead sent does not wait for it the way an
   * optimistic body's writes do (see `StepExecutorParams.runReadyBarrier`),
   * so no creation runs ahead before it.
   */
  let runStartedLanded = turbo === undefined;
  void turbo?.runReadyBarrier.then(
    () => {
      runStartedLanded = true;
    },
    () => {}
  );
  const noteRunEnd = (seen: readonly Event[] | undefined): void => {
    if (
      seen?.some(
        (event) =>
          event.eventType === 'run_cancelled' ||
          event.eventType === 'run_completed' ||
          event.eventType === 'run_failed'
      )
    ) {
      runEndSeen = true;
    }
  };
  noteRunEnd(events);
  const runAheadStats = {
    boundaries: 0,
    drained: 0,
    clockDrained: 0,
    depthCap: 0,
    failureStops: 0,
    hazardStops: 0,
    displaced: 0,
    contextsMax: 0,
  };
  const recordRunAheadSpan = (): void => {
    if (runAheadDepth <= 0) return;
    parentSpan?.setAttributes({
      'workflow.run_ahead.depth': runAheadDepth,
      'workflow.run_ahead.boundaries': runAheadStats.boundaries,
      'workflow.run_ahead.drained_boundaries': runAheadStats.drained,
      'workflow.run_ahead.clock_drained_boundaries': runAheadStats.clockDrained,
      'workflow.run_ahead.depth_cap_steps': runAheadStats.depthCap,
      'workflow.run_ahead.failure_stops': runAheadStats.failureStops,
      'workflow.run_ahead.hazard_stops': runAheadStats.hazardStops,
      'workflow.run_ahead.contexts_max': runAheadStats.contextsMax,
      // Displaced speculative writes: repaired in place on the node engine,
      // a restart in place here.
      'workflow.run_ahead.repairs': runAheadStats.displaced,
    });
  };
  const previousOnAccepted = writer.onAccepted;
  if (runAheadDepth > 0) {
    writer.onAccepted = (event) => {
      ownEventIds.add(event.eventId);
      previousOnAccepted?.(event);
    };
  }
  /**
   * Whether only this delivery writes the events of step `id`: one it ran
   * inline, or one a boundary with writes in flight counted as its own,
   * until a retry moves the step to its own message. A context whose writes
   * settled is no longer read: every step its boundary ran here is in
   * `executedStepIds`, and one it counted as its own but never ran inline
   * (it became a background step, say) has its events written out-of-band,
   * which is what the hazard check reports.
   */
  const isSelfWrittenStep = (id: string): boolean => {
    if (retriedInBackground.has(id)) return false;
    if (executedStepIds.has(id)) return true;
    for (const context of runAheadContexts.keys()) {
      if (context.selfStepIds.has(id)) return true;
    }
    return false;
  };
  /** Steps only this delivery writes the events of. */
  const selfWrittenStepIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const id of executedStepIds) {
      if (!retriedInBackground.has(id)) ids.add(id);
    }
    for (const context of runAheadContexts.keys()) {
      for (const id of context.selfStepIds) {
        if (!retriedInBackground.has(id)) ids.add(id);
      }
    }
    return ids;
  };
  /**
   * Whether `event` is this delivery's own write, or one the VM already
   * has. At a speculative position only the event placed there is.
   */
  const isOwnOrKnownEvent = (event: Event): boolean => {
    if (ownEventIds.has(event.eventId)) return true;
    const slot = eventIdToSlot(event.eventId);
    const placed = slot === null ? undefined : placedBySlot.get(slot);
    if (placed) {
      return (
        placed.eventType === event.eventType &&
        placed.correlationId === event.correlationId
      );
    }
    return seenEventIds.has(event.eventId);
  };
  /**
   * What a delivery stopped by a hazard may still write: the outcome of a
   * step whose start committed. Anything else is a decision made from the
   * speculative view.
   */
  const mayStillWriteAfterHazard = (
    events: readonly CreateEventRequest[]
  ): boolean =>
    events.every(
      (event) =>
        (event.eventType === 'step_completed' ||
          event.eventType === 'step_failed' ||
          event.eventType === 'step_retrying') &&
        event.correlationId !== undefined &&
        committedStarts.has(event.correlationId)
    );
  const stopRunAhead = (reason: string, fields: Record<string, unknown>) => {
    runAheadStats.hazardStops++;
    recordRunAheadSpan();
    const stop = new RunAheadStopError(reason);
    writer.stopDecisions(stop, mayStillWriteAfterHazard);
    runAheadFailure ??= stop;
    wfdiag('run_ahead_stop', { reason, ...fields });
    notifyProgress();
  };
  /**
   * Events already found to be hazards: a report, the feed and a listing can
   * each hand back the same one.
   */
  const hazardEventIds = new Set<string>();
  /**
   * Stops the delivery's further decisions on an event another writer placed
   * below a speculative write that would have made the boundary it ran ahead
   * of path-changing. The classification and the in-band fence rule this
   * out, so it detects a classification gap rather than recovering from one,
   * and it is loud. Events above every speculative position are fed after
   * them in log order, as a cold replay reads them, and are not checked.
   */
  const checkRunAheadHazard = (event: Event, source: string): void => {
    if (placedBySlot.size === 0) return;
    // The writes carry `consumedThrough`: a replay consumes whatever landed
    // below them after them, so it changes nothing already decided.
    if (speculativeDecisions) return;
    if (hazardEventIds.has(event.eventId)) return;
    const slot = eventIdToSlot(event.eventId);
    if (slot === null || slot > Math.max(...placedBySlot.keys())) return;
    const contexts = [...runAheadContexts.keys()];
    const sensitiveHookIds = {
      has: (id: string) =>
        contexts.some((context) => context.sensitiveHookIds.has(id)),
    };
    const selfStepIds = { has: isSelfWrittenStep };
    const reason = runAheadHazard(
      event,
      { sensitiveHookIds, selfStepIds },
      (below) =>
        isOwnOrKnownEvent(below) ||
        (below.eventType.startsWith('step_') &&
          below.correlationId !== undefined &&
          isSelfWrittenStep(below.correlationId))
    );
    if (!reason) return;
    hazardEventIds.add(event.eventId);
    // An error, not a warning: see the node engine's `checkRunAheadHazard`.
    runtimeLogger.error(
      'Run-ahead stopped: an event that could change the workflow landed below a speculative write',
      {
        workflowRunId: runId,
        possibleLogCorruption: true,
        reason,
        source,
        eventType: event.eventType,
        eventId: event.eventId,
        correlationId: event.correlationId,
        speculativeSlots: [...placedBySlot.keys()],
      }
    );
    stopRunAhead(reason, { source, eventType: event.eventType });
  };
  /** Records a speculative write another writer displaced. */
  const markDisplaced = (why: string): void => {
    if (runAheadDisplaced !== undefined) return;
    runAheadDisplaced = why;
    runAheadStats.displaced++;
    recordRunAheadSpan();
    wfdiag('run_ahead_displaced', { why });
    notifyProgress();
  };
  logView.onDisplaced = (event, placed) => {
    checkRunAheadHazard(event, 'displacing event');
    markDisplaced(
      `the speculative ${placed.eventType} placed at ${placed.eventId} was displaced by a ${event.eventType}`
    );
  };
  /** Checks what a World handed back on a write before it is absorbed. */
  const screenWritten = (
    events: readonly Event[] | undefined,
    source: string
  ): void => {
    noteRunEnd(events);
    for (const event of events ?? []) checkRunAheadHazard(event, source);
  };
  screenWrittenEvents = screenWritten;
  /** Steps whose speculative outcome is in flight. */
  const unconfirmedOutcomes = (): Set<string> => {
    const steps = new Set<string>();
    for (const { event } of speculationsBySlot.values()) {
      if (
        (event.eventType === 'step_completed' ||
          event.eventType === 'step_failed') &&
        event.correlationId
      ) {
        steps.add(event.correlationId);
      }
    }
    return steps;
  };
  /**
   * Whether the delivery may run ahead: of the outcomes of `stepIds` within
   * the depth, or (without ids) start new steps ahead of their creation's
   * commit while the outcomes in flight are within it.
   */
  const withinRunAheadDepth = (stepIds: readonly string[] = []): boolean => {
    if (
      runAheadDepth <= 0 ||
      runEndSeen ||
      runAheadDisplaced !== undefined ||
      runAheadFailure !== undefined ||
      writer.isStopped
    ) {
      return false;
    }
    const steps = unconfirmedOutcomes();
    for (const id of stepIds) steps.add(id);
    return steps.size <= runAheadDepth;
  };
  /** Waits for every speculative write in flight to settle. */
  const settleRunAhead = async (): Promise<void> => {
    while (speculationsBySlot.size > 0) {
      await Promise.allSettled(
        [...speculationsBySlot.values()].map((s) => s.settled)
      );
    }
  };
  /** Throws what stopped run-ahead, once its writes in flight settled. */
  const throwIfRunAheadStopped = async (): Promise<void> => {
    const displaced = runAheadDisplaced;
    if (runAheadFailure === undefined && displaced === undefined) return;
    await settleRunAhead();
    if (runAheadFailure !== undefined) throw runAheadFailure;
    throw new RunAheadStopError(
      displaced ?? 'a speculative write was displaced'
    );
  };
  /**
   * Records that a speculative write is in flight under `context`. Returns
   * its release, called once the write settled (after its own commit checks
   * ran).
   */
  const noteRunAheadContext = (context: RunAheadContext): (() => void) => {
    runAheadContexts.set(context, (runAheadContexts.get(context) ?? 0) + 1);
    runAheadStats.contextsMax = Math.max(
      runAheadStats.contextsMax,
      runAheadContexts.size
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (runAheadContexts.get(context) ?? 0) - 1;
      if (left > 0) runAheadContexts.set(context, left);
      else runAheadContexts.delete(context);
    };
  };
  /** Tracks a speculative write until it settles. */
  const trackSpeculation = (
    events: readonly Event[],
    commit: Promise<unknown>,
    release: () => void
  ): void => {
    const placed = events.flatMap((event) => {
      const slot = eventIdToSlot(event.eventId);
      return slot === null ? [] : [{ slot, event }];
    });
    const slots = placed.map(({ slot }) => slot);
    const settled = commit.then(
      () => {
        for (const slot of slots) speculationsBySlot.delete(slot);
        release();
        notifyProgress();
      },
      (error: unknown) => {
        for (const slot of slots) speculationsBySlot.delete(slot);
        release();
        if (runAheadFailure === undefined) {
          runAheadStats.failureStops++;
          recordRunAheadSpan();
        }
        runAheadFailure ??= error;
        notifyProgress();
      }
    );
    for (const { slot, event } of placed) {
      speculationsBySlot.set(slot, { event, settled });
    }
  };
  /**
   * Folds a speculative write's committed event into the view, and checks it
   * took the position the VM consumed it at.
   */
  const confirmPlaced = (committed: Event, placed: Event): void => {
    const slot = eventIdToSlot(placed.eventId);
    logView.absorb({ event: committed }, { deliverEvent: true });
    if (slot !== null && eventIdToSlot(committed.eventId) === slot) {
      placedBySlot.delete(slot);
    } else {
      markDisplaced(
        `the speculative ${placed.eventType} placed at ${placed.eventId} committed at ${committed.eventId}`
      );
    }
  };
  /**
   * Writes an inline step's outcome ahead: returns at once with the event,
   * which the VM is fed at the position the write takes unless another writer
   * appends first, stamped with the time the World records for it
   * (`occurredAt`). The commit is checked before any later write is sent.
   * `undefined` when the writer's prediction is one the view already knows
   * of: the caller writes the outcome on the awaited path.
   */
  const writeOutcomeAhead = (
    data: CreateEventRequest,
    eventParams: CreateEventParams | undefined,
    context: RunAheadContext
  ): EventResult | undefined => {
    if (!mayWriteAhead()) return undefined;
    const occurredAt = new Date();
    const slot = writer.predictNextSlot();
    const placed = {
      ...data,
      runId,
      eventId: slotToEventId(slot),
      createdAt: occurredAt,
    } as Event;
    if (!logView.queueSpeculative([placed])) return undefined;
    const mark = consumedThroughNow();
    placedBySlot.set(slot, placed);
    aheadSlots.add(slot);
    const release = noteRunAheadContext(context);
    const commit = writer.createAhead(
      data,
      {
        ...eventParams,
        ...logView.snapshotParams(),
        resolveData: REPLAY_RESOLVE_DATA,
        occurredAt,
        ...mark,
      },
      (result) => {
        screenWritten(result.events, 'skipped-slot report');
        logView.absorb({ events: result.events, hasMore: result.hasMore });
        const committed = result.event;
        if (!committed || +new Date(committed.createdAt) !== +occurredAt) {
          // The World keeps its own time for in-band writes, so the
          // workflow read a different `Date.now()` than replay will. Never
          // again in this process for this World.
          disableRunAheadFor(world);
          throw new RunAheadStopError(
            'the World does not record an in-band write at its occurredAt'
          );
        }
        checkConsumedThrough(committed, mark.consumedThrough);
        if (eventIdToSlot(committed.eventId) !== slot && result.hasMore) {
          stopRunAhead(
            'a speculative write was displaced by events the World did not report',
            { eventType: data.eventType }
          );
        }
        confirmPlaced(committed, placed);
      }
    );
    trackSpeculation([placed], commit, release);
    return { event: placed };
  };
  /**
   * Writes a boundary's new inline steps' creations (each one's first,
   * creation-bearing `step_started`, as {@link createInlineStep} writes it,
   * in one batch) ahead: the VM is fed them at the positions they take
   * unless another writer appends first, and the bodies start at once. The
   * commit is checked as an outcome's is (see {@link writeOutcomeAhead}).
   * `undefined` when the prediction is stale; the caller then creates the
   * steps on the awaited path.
   */
  const writeCreationAhead = (
    creations: readonly { step: PendingStep; input: SerializedData }[],
    context: RunAheadContext
  ): Map<string, CallerStart> | undefined => {
    if (!withinRunAheadDepth() || !mayWriteAhead()) {
      return undefined;
    }
    const events = creations.map(({ step, input }) =>
      inlineCreationEvent(step, input)
    );
    const occurredAt = new Date();
    const first = writer.predictNextSlot();
    const placed = events.map(
      (data, index) =>
        ({
          ...data,
          runId,
          eventId: slotToEventId(first + index),
          createdAt: occurredAt,
        }) as Event
    );
    if (!logView.queueSpeculative(placed)) return undefined;
    const mark = consumedThroughNow();
    placed.forEach((event, index) => {
      placedBySlot.set(first + index, event);
      aheadSlots.add(first + index);
    });
    const release = noteRunAheadContext(context);
    const postSentAtMs = Date.now();
    // The steps whose start the World answered this batch with, once it
    // answered at all.
    let answeredStarts: Set<string> | undefined;
    const commit = writer.createBatchAhead(
      events.map((event) => ({
        event,
        occurredAt,
        ...mark,
        computeInstanceId: getComputeInstanceId(),
      })),
      {
        ...logView.snapshotParams(),
        ...(requestId ? { requestId } : {}),
      },
      (result: EventBatchResult) => {
        answeredStarts = new Set(
          result.results.flatMap((item) =>
            item.error === undefined && item.event.correlationId
              ? [item.event.correlationId]
              : []
          )
        );
        screenWritten(result.events, 'skipped-slot report');
        logView.absorb({ events: result.events, hasMore: result.hasMore });
        let refusal: RunAheadStopError | undefined;
        result.results.forEach((item, index) => {
          if (item.error !== undefined) {
            refusal ??= new RunAheadStopError(
              `a speculative ${events[index]?.eventType} was refused (${item.status}: ${item.message})`
            );
            return;
          }
          if (+new Date(item.event.createdAt) !== +occurredAt) {
            disableRunAheadFor(world);
            refusal ??= new RunAheadStopError(
              'the World does not record an in-band write at its occurredAt'
            );
          }
          if (item.event.correlationId) {
            committedStarts.add(item.event.correlationId);
          }
          try {
            checkConsumedThrough(item.event, mark.consumedThrough);
          } catch (error) {
            refusal ??= error as RunAheadStopError;
          }
          if (
            eventIdToSlot(item.event.eventId) !== first + index &&
            result.hasMore
          ) {
            stopRunAhead(
              'a speculative write was displaced by events the World did not report',
              { eventType: 'step_started' }
            );
          }
          const placedEvent = placed[index];
          if (placedEvent) confirmPlaced(item.event, placedEvent);
        });
        if (refusal) throw refusal;
      }
    );
    trackSpeculation(placed, commit, release);
    // Each body of the batch is handed a start that has not committed, so
    // the executor settles no write of its own. Say per body that enters
    // user code what became of its start.
    commit.catch((error: unknown) => {
      startReports.batchFailed({
        starts: creations.map(({ step }) => ({
          stepId: step.correlationId,
          stepName: step.stepId,
          attempt: 1,
        })),
        answered: answeredStarts,
        error,
      });
    });
    const starts = new Map<string, CallerStart>();
    for (const { step } of creations) {
      starts.set(step.correlationId, {
        startedAt: occurredAt,
        postSentAtMs,
        completedAtMs: postSentAtMs,
      });
    }
    return starts;
  };
  /**
   * Classifies a boundary for run-ahead (see `observeOutOfBandWriters`):
   * `selfStepIds` are the steps this delivery runs inline, the ones it is
   * about to start included.
   */
  const classifyBoundary = (
    pendingOperations: readonly PendingOperation[],
    selfStepIds: ReadonlySet<string>
  ): RunAheadContext | undefined => {
    const hooks: QuickJSOpenHook[] = session.openHooks();
    const observedHookIds = new Set(
      hooks.filter((hook) => hook.observed).map((hook) => hook.correlationId)
    );
    const waitWindowEndMs =
      params.inlineDeadlineMs === undefined
        ? Number.POSITIVE_INFINITY
        : getRunAheadWaitWindowEndMs(Date.now(), params.inlineDeadlineMs);
    const items: QueueItem[] = [];
    let waitDue = false;
    for (const op of pendingOperations) {
      if (op.type === 'step') {
        items.push({
          type: 'step',
          correlationId: op.correlationId,
          stepName: (op as PendingStep).stepId,
          args: [],
        });
      } else if (op.type === 'wait') {
        // A wait this delivery completed is its own write.
        if (completedWaitIds2.has(op.correlationId)) continue;
        const resumeAtMs = new Date((op as PendingWait).resumeAt).getTime();
        if (
          resumeAtMs <= waitWindowEndMs ||
          params.wakeUpWaits?.has(op.correlationId) === true
        ) {
          waitDue = true;
        }
      }
    }
    for (const hook of hooks) {
      items.push({
        type: 'hook',
        correlationId: hook.correlationId,
        token: hook.token,
        ...(hook.isSystem ? { isSystem: true } : {}),
        ...(hook.disposed ? { disposed: true } : {}),
      });
    }
    const observation = observeOutOfBandWriters({
      items,
      observedHookIds,
      selfExecutedStepIds: selfStepIds,
      waitDue,
      speculativeDecisions,
    });
    wfdiag('run_ahead_boundary', {
      inert: observation.inert,
      speculative: observation.speculative,
      observedHooks: observation.observedHookCount,
      abortSignalHooks: observation.abortSignalHookCount,
      externalSteps: observation.externalStepCount,
      waitDue: observation.waitDue,
    });
    if (!observation.inert) return undefined;
    return runAheadContextFor({
      observation,
      hookItems: hooks,
      observedHookIds,
      selfStepIds,
      speculativeDecisions,
    });
  };

  /**
   * Inline steps an earlier delivery created and did not finish: their start
   * was refused for load, or the delivery that started them died before the
   * outcome. This orchestrator runs them inline again (attempt = their
   * `step_started` count + 1). Read from the delivery's full log, since a
   * restored snapshot's log holds only the suffix after it.
   */
  // When restoring a VM snapshot from a tail load (no full preload), an open
  // step or wait created before the snapshot cursor is absent from `events`.
  // Hydrate only those open correlation ids on demand via
  // `listByCorrelationId` (O(1) per open item rather than O(history)) so
  // `logStepStates`, `stepInputFromLog`, `stepResends`,
  // `armChainsBeforeCompletion`, and `armCompletedChains` still see them.
  const hydratePreSnapshotCorrelations = async (
    correlationIds: readonly string[]
  ): Promise<boolean> => {
    if (
      !existingSnapshot ||
      params.preloadedEventsComplete === true ||
      typeof world.events.listByCorrelationId !== 'function'
    ) {
      return false;
    }
    const missing: string[] = [];
    for (const correlationId of correlationIds) {
      if (lookedUpPreSnapshotCorrelations.has(correlationId)) continue;
      lookedUpPreSnapshotCorrelations.add(correlationId);
      missing.push(correlationId);
    }
    if (missing.length === 0) return false;
    await Promise.all(
      missing.map(async (correlationId) => {
        let cursor: string | undefined;
        let hasMore = true;
        while (hasMore) {
          const page = await world.events.listByCorrelationId({
            runId,
            correlationId,
            pagination: { sortOrder: 'asc', cursor },
            resolveData: 'all',
          });
          for (const e of page.data) {
            if (e.eventId) {
              preSnapshotEvents.set(e.eventId, e);
              cachedFullLog = undefined;
            }
          }
          hasMore =
            page.hasMore && page.cursor != null && page.cursor !== cursor;
          cursor = page.cursor ?? undefined;
        }
      })
    );
    return true;
  };
  const hydratePreSnapshotSteps = async (
    pendingOperations: readonly PendingOperation[]
  ): Promise<void> => {
    const missing = pendingOperations.flatMap((op) =>
      op.type === 'step' &&
      op.hasCreatedEvent &&
      !executedStepIds.has(op.correlationId) &&
      !queuedStepIds.has(op.correlationId) &&
      !loggedSteps?.has(op.correlationId)
        ? [op.correlationId]
        : []
    );
    if (await hydratePreSnapshotCorrelations(missing)) {
      loggedSteps = logStepStates();
    }
  };
  const hydratePreSnapshotWaits = async (
    pendingOperations: readonly PendingOperation[],
    elapsedWaits: readonly PendingWait[]
  ): Promise<void> => {
    if (elapsedWaits.length === 0) return;
    const elapsedIds = new Set(elapsedWaits.map((w) => w.correlationId));
    const otherOpenWaits = pendingOperations.filter(
      (op): op is PendingWait =>
        op.type === 'wait' &&
        op.hasCreatedEvent &&
        !completedWaitIds2.has(op.correlationId) &&
        !elapsedIds.has(op.correlationId)
    );
    // Only needed when another open wait could share a chain with a wait
    // about to complete.
    if (otherOpenWaits.length === 0) return;
    const knownWaitIds = new Set<string>();
    for (const e of waitLogEvents()) {
      if (e.eventType === 'wait_created' && e.correlationId) {
        knownWaitIds.add(e.correlationId);
      }
    }
    const missing: string[] = [];
    for (const wait of [...elapsedWaits, ...otherOpenWaits]) {
      if (wait.hasCreatedEvent && !knownWaitIds.has(wait.correlationId)) {
        missing.push(wait.correlationId);
      }
    }
    await hydratePreSnapshotCorrelations(missing);
  };
  /**
   * The creations of `steps` (a `step_created`, or an inline step's
   * creation-bearing `step_started`) as the log holds them now, by
   * correlation id: from this invocation's view of the log, and for the steps
   * it lacks, from ONE forward read of the log from `from` (the view's cursor
   * by default), whatever the number of steps. A creation this invocation
   * had not seen when it asked for the step sits above the view's cursor of
   * that moment: one below it reached the workflow, which would not have
   * asked for the step. A read made later passes that earlier cursor.
   *
   * The read costs what the pass's own listing costs (only the events past
   * the cursor) and runs under the orchestrator's read deadline. It folds
   * nothing into the view, so the events it lists still reach the workflow
   * through the feed. A step absent from the result has no creation in the
   * log. Rejects when the read fails.
   */
  const readStepCreations = async (
    steps: readonly PendingStep[],
    from: { cursor: string | null } = { cursor: logView.logCursor }
  ): Promise<Map<string, Event>> => {
    const wanted = new Set(steps.map((step) => step.correlationId));
    const found = new Map<string, Event>();
    const note = (event: Event): void => {
      const cid = event.correlationId;
      if (
        cid &&
        wanted.has(cid) &&
        !found.has(cid) &&
        stepCreationOf(event) !== undefined
      ) {
        found.set(cid, event);
      }
    };
    for (const event of fullLog()) note(event);
    let cursor: string | null = from.cursor;
    const requested = new Set<string>();
    let hasMore = found.size < wanted.size;
    while (hasMore) {
      const pageCursor = cursor ?? undefined;
      if (pageCursor !== undefined) requested.add(pageCursor);
      const response = await readWithDeadline(
        (signal) =>
          world.events.list({
            runId,
            pagination: { sortOrder: 'asc', cursor: pageCursor, limit: 1000 },
            resolveData: 'none',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            ...(signal ? { signal } : {}),
          }),
        {
          timeoutMs: getOrchestratorReadTimeoutMs(),
          label: 'Step creation read',
          runId,
          onTimeout: (error) => writer.noteWorldError(error),
        }
      );
      for (const event of response.data) note(event);
      if (response.cursor != null) cursor = response.cursor;
      hasMore =
        found.size < wanted.size && logReadGoesOn(runId, response, requested);
    }
    return found;
  };
  // The delivery's log as of its initial load: `events` (already in eventId
  // order, without duplicates), plus a complete preload's earlier events and
  // the hydrated pre-snapshot ones. `events` and the preload are not appended
  // to once the VM runs (later events reach it through the feed), so only a
  // hydration changes the result, and it drops the cached copy. Anything that
  // appends to `events` after this point must do the same.
  let cachedFullLog: readonly Event[] | undefined;
  const fullLog = (): readonly Event[] => {
    const preloaded = params.preloadedEventsComplete
      ? params.preloadedEvents
      : undefined;
    const hasExtraPreloaded =
      preloaded !== undefined && preloaded.length > 0 && preloaded !== events;
    if (!hasExtraPreloaded && preSnapshotEvents.size === 0) return events;
    if (cachedFullLog !== undefined) return cachedFullLog;
    const byId = new Map<string, Event>();
    if (preloaded) {
      for (const e of preloaded) byId.set(e.eventId, e);
    }
    for (const e of preSnapshotEvents.values()) byId.set(e.eventId, e);
    for (const e of events) byId.set(e.eventId, e);
    cachedFullLog = [...byId.values()].sort((a, b) =>
      a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
    );
    return cachedFullLog;
  };
  // Lock calls have different correlation ids from the step. The step's
  // own history cannot prove which slots were held when it was created.
  // Read metadata only, once per delivery, and only for actual retries.
  let loadedRetryLocks = false;
  const loadRetryLocks = async () => {
    if (
      loadedRetryLocks ||
      !existingSnapshot ||
      params.preloadedEventsComplete ||
      (workflowRun.specVersion ?? 0) < SPEC_VERSION_LOCKS
    )
      return;
    const requested = new Set<string>();
    let cursor: string | undefined;
    let remaining = restoredEventCount;
    while (remaining > 0) {
      const pageCursor = cursor;
      if (pageCursor !== undefined) requested.add(pageCursor);
      const page = await readWithDeadline(
        (signal) =>
          world.events.list({
            runId,
            pagination: {
              sortOrder: 'asc',
              cursor: pageCursor,
              limit: Math.min(1000, remaining),
            },
            resolveData: 'none',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            ...(signal ? { signal } : {}),
          }),
        {
          timeoutMs: getOrchestratorReadTimeoutMs(),
          label: 'Inline retry lock history',
          runId,
          onTimeout: (error) => writer.noteWorldError(error),
        }
      );
      for (const event of page.data) {
        if (
          event.eventType === 'lock_created' ||
          event.eventType === 'lock_acquired' ||
          event.eventType === 'lock_released'
        ) {
          preSnapshotEvents.set(event.eventId, event);
        }
        if (--remaining === 0) break;
      }
      if (remaining > 0 && !logReadGoesOn(runId, page, requested)) {
        throw new WorkflowWorldError(
          'Incomplete lock history for inline step retry',
          { status: 503 }
        );
      }
      cursor = page.cursor ?? undefined;
    }
    cachedFullLog = undefined;
    loadedRetryLocks = true;
  };
  const lostLockOf = (stepId: string): { lostLock?: LostLockSlot } => {
    const lostLock = lockLostAtRetry({
      events: fullLog(),
      stepId,
      nowMs: Date.now(),
    });
    return lostLock ? { lostLock } : {};
  };
  const logStepStates = (): Map<string, LogStepState> =>
    new Map(analyzeLogSteps(fullLog()).map((s) => [s.correlationId, s]));
  let loggedSteps: Map<string, LogStepState> | undefined;
  const stepInputFromLog = async (
    state: LogStepState
  ): Promise<SerializedData> => {
    const created =
      events.find((e) => e.eventId === state.createdEventId) ??
      preSnapshotEvents.get(state.createdEventId) ??
      params.preloadedEvents?.find((e) => e.eventId === state.createdEventId);
    // The creation is a `step_created`, or the first `step_started` of a
    // step created inline.
    if (
      (created?.eventType === 'step_created' ||
        created?.eventType === 'step_started') &&
      created.eventData?.input !== undefined
    ) {
      return created.eventData.input;
    }
    // A World may leave step inputs out of replay loads; read it back.
    const read = await world.events.get(runId, state.createdEventId, {
      resolveData: 'all',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    const input =
      read.eventType === 'step_created' ||
      (read.eventType === 'step_started' && stepCreationOf(read) !== undefined)
        ? read.eventData?.input
        : undefined;
    if (input === undefined) {
      throw new WorkflowRuntimeError(
        `Event "${state.createdEventId}" is not a step's creation`
      );
    }
    return input;
  };

  /**
   * Writes a new inline step's creation: the first attempt's `step_started`,
   * carrying what a `step_created` carries (stepName, workflowName, input,
   * `inline: true`) but no `creatorMessageId`, which only a background step's
   * creation needs. A single-orchestrator run records an
   * inline step by that start alone, so the executor writes no start of its
   * own. A refusal is the start's refusal (a throttle defers the delivery, a
   * finished run ends the attempt). Mirrors the node engine's creation batch
   * (`planStepsAndWaits`).
   */
  const createInlineStep = async (
    step: PendingStep,
    input: SerializedData
  ): Promise<CallerStart> => {
    const postSentAtMs = Date.now();
    const written = await createEvent(inlineCreationEvent(step, input), {
      computeInstanceId: getComputeInstanceId(),
      ...(requestId ? { requestId } : {}),
    });
    return {
      startedAt: written.event
        ? new Date(written.event.createdAt)
        : new Date(postSentAtMs),
      postSentAtMs,
      completedAtMs: Date.now(),
    };
  };

  /**
   * Starts one inline step's body; never awaited here. `optimistic` (turbo)
   * starts it before its `step_created` and `step_started` commit. `ahead`
   * is the step's creation run-ahead already sent, whose body starts at once
   * (see {@link writeCreationAhead}); `runAhead` lets the step's outcome run
   * ahead of its write at a boundary that is still inert when it settles.
   */
  const launchInline = (
    step: PendingStep,
    options: {
      resume?: LogStepState;
      optimistic?: boolean;
      ahead?: { started: CallerStart; input: SerializedData };
      batched?: { input: SerializedData; startAfter: Promise<CallerStart> };
      runAhead?: RunAheadContext;
      latencyTracking?: StepLatencyTracking;
      resumeTracking?: ResumeTtrTracking;
    } = {}
  ): void => {
    const {
      resume,
      optimistic = false,
      ahead,
      batched,
      runAhead,
      latencyTracking,
      resumeTracking: stepResumeTracking,
    } = options;
    // A step this delivery started inline never runs inline again in it.
    executedStepIds.add(step.correlationId);
    inlineStepsExecuted++;
    // The replay budget covers orchestration, not step bodies: it stays
    // paused while any body runs.
    if (inFlightInline.size === 0) budget.pause();
    ensureInlineFeed();
    const run = runStepSingleFlight(
      runId,
      step.correlationId,
      async () => {
        let input: SerializedData;
        let startAfter: Promise<unknown> | undefined;
        if (resume) {
          // Created inline by an earlier delivery: its `step_created` (and
          // the input on it) is already in the log. This attempt's start is
          // the executor's own write (see `createEvent` below).
          input = await stepInputFromLog(resume);
        } else if (ahead) {
          // Run-ahead or a committed inline creation batch already wrote the
          // start; the body starts now.
          inlineCreatedStepIds.add(step.correlationId);
          input = ahead.input;
        } else if (batched) {
          // Inline creation batch is in flight (turbo optimistic) or returned
          // a per-item refusal; `startAfter` carries the commit or refusal.
          inlineCreatedStepIds.add(step.correlationId);
          input = batched.input;
          startAfter = batched.startAfter;
          startAfter.catch(() => {});
        } else {
          input = await encryptSerializedData(step.input, encryptionKey);
          // The step's execution mode is fixed here: inline, run by this
          // orchestrator. `step_created` commits before the body starts,
          // except under turbo's optimistic start, where the body starts
          // now and its `step_started` follows this commit.
          inlineCreatedStepIds.add(step.correlationId);
          // The executor waits for it before the start (and, unless
          // optimistic, before the body), and reads a refusal as its start's.
          startAfter = createInlineStep(step, input).then((start) => {
            committedStarts.add(step.correlationId);
            return start;
          });
          startAfter.catch(() => {});
        }
        return executeStep({
          world,
          createEvent: async (data, eventParams) => {
            if (data.eventType === 'step_retrying') {
              // From here on the step's own message runs it: its later
              // events are another writer's.
              retriedInBackground.add(step.correlationId);
            }
            if (
              data.eventType === 'step_completed' ||
              data.eventType === 'step_failed' ||
              data.eventType === 'step_retrying'
            ) {
              // Let a fan-out's remaining creation batches enter the writer
              // ahead of an inline step's outcome so outcomes never hold up
              // background creations, matching node:vm (`delivery.ts`).
              while (creationBatchesQueuing.size > 0) {
                await Promise.all([...creationBatchesQueuing]);
              }
            }
            if (
              runAhead &&
              !wroteToOwnRun.has(step.correlationId) &&
              (data.eventType === 'step_completed' ||
                data.eventType === 'step_failed')
            ) {
              if (boundaryInert && !withinRunAheadDepth([step.correlationId])) {
                // At the cap, wait for an earlier speculative write to
                // settle, which frees a place, and run this outcome ahead
                // too: an awaited write of its own would leave the next
                // creation nothing to share a round trip with.
                runAheadStats.depthCap++;
                recordRunAheadSpan();
                while (
                  boundaryInert &&
                  !withinRunAheadDepth([step.correlationId]) &&
                  runAheadDisplaced === undefined &&
                  runAheadFailure === undefined &&
                  !writer.isStopped &&
                  speculationsBySlot.size > 0
                ) {
                  await Promise.race(
                    [...speculationsBySlot.values()].map((s) => s.settled)
                  );
                }
              }
              // Only while the latest boundary is still inert: one where
              // the workflow waits on something another writer may deliver
              // drains run-ahead before it decides.
              if (boundaryInert && withinRunAheadDepth([step.correlationId])) {
                const written = writeOutcomeAhead(data, eventParams, runAhead);
                if (written) return written;
              }
            }
            const written = await writeEvent(
              withRetryCreator(data, ownerMessageId),
              {
                ...eventParams,
                ...logView.snapshotParams(),
              }
            );
            screenWritten(written.events, 'skipped-slot report');
            logView.absorb(written, {
              deliverEvent: deliversOwnEvent(data.eventType),
            });
            if (data.eventType === 'step_started') {
              committedStarts.add(step.correlationId);
            }
            return written;
          },
          onOwnRunWrite: () => wroteToOwnRun.add(step.correlationId),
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
          attempt: resume ? resume.starts + 1 : 1,
          // A re-run under a lock slot whose lease passed is not run
          // (`lockLostAtRetry`).
          ...(resume && resume.starts > 0
            ? lostLockOf(resume.correlationId)
            : {}),
          ...(resume?.firstStartedAt
            ? { firstStartedAt: resume.firstStartedAt }
            : {}),
          ...(resume?.lastStartedAt
            ? { lastStartedAt: resume.lastStartedAt }
            : {}),
          input,
          stateContext:
            !resume && step.input
              ? await session.inlineState?.forInput(step.input, async () => {
                  // A referenced speculative outcome must be durable before
                  // recovery reads the log for this session's first host copy.
                  await writer.idle();
                  return recoverStateContext(runId, encryptionKey, step.input);
                })
              : undefined,
          ...(ahead ? { started: ahead.started } : {}),
          ...(latencyTracking ? { latencyTracking } : {}),
          ...(stepResumeTracking ? { resumeTracking: stepResumeTracking } : {}),
          // Not while a drain is due (see the node engine's).
          forceOptimisticStart: optimistic && !resume && !writer.drainDue,
          ...(turbo ? { runReadyBarrier: turbo.runReadyBarrier } : {}),
          ...(startAfter
            ? { startAfter: startAfter as Promise<CallerStart | undefined> }
            : {}),
          beforeBody: () => writer.assertActive(),
          onBodyEntered: () => {
            startReports.bodyEntered(step.correlationId);
          },
          // A retry moves the step to a message of its own, sent once the
          // retry is written, with a step message's retention: a retry that
          // would land after it expires fails the step, as it does for a
          // background step.
          retryOutlivesMessage: (retryAtMs) =>
            retryOutlivesMessage({
              messageCreatedAt: new Date(),
              retentionSeconds: stepMessageRetentionSeconds(
                getStepFunction(step.stepId)?.maxRetries ??
                  DEFAULT_STEP_MAX_RETRIES
              ),
              retryAtMs,
            }),
        });
      },
      'debug'
    )
      .then(
        (value) => {
          settledInline.push({ step, outcome: { status: 'fulfilled', value } });
        },
        (reason: unknown) => {
          settledInline.push({ step, outcome: { status: 'rejected', reason } });
        }
      )
      .finally(() => {
        inFlightInline.delete(step.correlationId);
        if (inFlightInline.size === 0) budget.resume();
        notifyProgress();
      });
    inFlightInline.set(step.correlationId, run);
  };
  /** Lets every running inline body settle, and stops the live feed. */
  const drainInline = async (): Promise<void> => {
    while (inFlightInline.size > 0) {
      await Promise.allSettled([...inFlightInline.values()]);
    }
    // A fan-out's later creation batches and the step messages sent beside
    // the inline bodies settle before the delivery ends, whichever way it
    // ends, as on node:vm. Their failure is thrown by the normal exit
    // (`drainCreationsInFlight`); a throwing exit keeps its own error.
    while (creationsInFlight.size > 0) {
      await Promise.allSettled([...creationsInFlight]);
    }
    // Speculative writes settle before the delivery ends, whichever way it
    // ends.
    await settleRunAhead();
    stopInlineFeedActivity?.();
    stopInlineFeedActivity = undefined;
    inlineFeed?.stop();
    inlineFeed = undefined;
  };
  /**
   * Acts on the inline bodies that settled since the last turn. A body that
   * threw (a superseded writer, a transport error) ends the delivery once
   * every other body has settled.
   */
  const processSettledInline = async (): Promise<void> => {
    const settled = settledInline.splice(0);
    let failure: { reason: unknown } | undefined;
    for (const { step, outcome } of settled) {
      if (outcome.status === 'rejected') {
        if (
          failure === undefined ||
          OrchestratorSupersededError.is(outcome.reason)
        ) {
          failure = { reason: outcome.reason };
        }
        continue;
      }
      const result = outcome.value;
      if (result.type === 'throttled') {
        // The start was refused for load: defer a fresh orchestrator
        // invocation by the backoff, whose replay runs the step inline again.
        throttledReplaySeconds = Math.max(
          throttledReplaySeconds ?? 0,
          result.timeoutSeconds
        );
      } else if (result.type === 'retry') {
        // The retry moves to the background: this is the step's first
        // message, and it carries the next attempt.
        queuedStepIds.add(step.correlationId);
        await queueStepMessage({
          world,
          workflowRun,
          step,
          delaySeconds: result.timeoutSeconds,
          namespace,
          nextTraceCarrier,
          onSent: params.onStepMessageSent,
          stepAttempt: 2,
          wfdiag,
        });
      } else if (result.type === 'gone') {
        runGone = true;
      } else {
        // A terminal outcome the VM has not been fed yet. Until a feed
        // delivers it, exiting must hand the run to a fresh invocation:
        // an inline step has no queue message of its own.
        if (!fedOutcomeStepIds.has(step.correlationId)) {
          pendingRequeueSignal = true;
        }
      }
    }
    if (settled.length > 0) {
      wfdiag('inline_steps_settled', {
        count: settled.length,
        outcomes: settled.map(({ outcome }) =>
          outcome.status === 'fulfilled' ? outcome.value.type : 'rejected'
        ),
      });
    }
    if (failure !== undefined) {
      await drainInline();
      throw failure.reason;
    }
  };
  /**
   * Waits for a body to settle, a live-feed event, or the earliest open
   * wait's deadline, whichever comes first.
   */
  const waitForInlineProgress = async (
    pendingOperations: PendingOperation[]
  ): Promise<void> => {
    if (progressDirty) {
      progressDirty = false;
      return;
    }
    let dueMs: number | undefined;
    for (const op of pendingOperations) {
      const timer = timerOf(op);
      if (timer === undefined || !Number.isFinite(timer.resumeAtMs)) continue;
      // A rate limit call's slot a moment later, so a World clock a few
      // milliseconds behind this one does not refuse it as too early.
      const at =
        timer.kind === 'rate'
          ? timer.resumeAtMs + RATE_SLOT_MARGIN_MS
          : timer.resumeAtMs;
      if (dueMs === undefined || at < dueMs) dueMs = at;
    }
    let handle: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      progressWaiter = resolve;
      if (dueMs !== undefined) {
        handle = progressTimer = setTimeout(
          resolve,
          timerDelayMs(dueMs - Date.now())
        );
      }
    });
    if (handle) clearTimeout(handle);
    if (progressTimer === handle) progressTimer = undefined;
    progressWaiter = undefined;
    progressDirty = false;
  };

  /**
   * What this pass's run waits on outside the orchestrator (see
   * `externalWorkOf`): `'step'` for a step running from its own message
   * (queued by this delivery, its retry included, or created by an earlier
   * one and not run here), else `'hook'` for an open hook.
   */
  const externalWorkOfPass = (
    pendingOperations: PendingOperation[]
  ): ExternalWork | undefined => {
    if (
      pendingOperations.some(
        (op) =>
          op.type === 'step' &&
          (queuedStepIds.has(op.correlationId) ||
            ((op as PendingStep).hasCreatedEvent &&
              !executedStepIds.has(op.correlationId)))
      )
    ) {
      return 'step';
    }
    const openHooks = session.openHooks?.() ?? [];
    const observedHookIds = new Set(
      openHooks
        .filter((hook) => hook.observed)
        .map((hook) => hook.correlationId)
    );
    const logged = externalWorkOf(fullLog(), observedHookIds);
    if (logged !== undefined) return logged;
    if (pendingOperations.some((op) => op.type === 'hook')) return 'hook';
    // On a tail-loaded snapshot restore, hooks created before the snapshot
    // cursor are absent from `fullLog()`, so consult the live VM's open hooks
    // directly using the same idle-completion-hook rule as `externalWorkOf`.
    if (
      openHooks.some(
        (hook) =>
          !hook.disposed &&
          !(
            hook.token.startsWith(CHILD_RUN_COMPLETION_TOKEN_PREFIX) &&
            !hook.observed
          )
      )
    ) {
      return 'hook';
    }
    return undefined;
  };

  /**
   * The open waits of `pendingOperations` this invocation has not completed,
   * as timer candidates (`armWaitTimers`). An elapsed wait still gets a
   * continuation (clamped to 1s).
   */
  const pendingWaitTimers = (pendingOperations: PendingOperation[]) => {
    const now = Date.now();
    const timers: {
      correlationId: string;
      resumeAtMs: number;
      seconds: number;
    }[] = [];
    for (const op of pendingOperations) {
      const timer = timerOf(op);
      // A waiting lock call with no retry time has no timer.
      if (timer === undefined || !Number.isFinite(timer.resumeAtMs)) continue;
      timers.push({
        correlationId: timer.correlationId,
        resumeAtMs: timer.resumeAtMs,
        seconds:
          timer.kind === 'rate'
            ? timerSeconds('rate', timer.resumeAtMs)
            : Math.max(1, Math.ceil((timer.resumeAtMs - now) / 1000)),
      });
    }
    return timers;
  };

  /**
   * Arms, on a delivery that may hold a timer the queue coalesced into it a
   * little before its wait was due (`armsNearDueWaits`), the timer of every
   * wait due within the near-due window whatever chain it is in (see
   * `getNearDueWaitWindowSeconds`), keyed so that the re-arms of one wait
   * within a second are one message. The first delivery of a message (a
   * wake that brought nothing new included) holds none.
   */
  const armNearDueWaitTimers = async (
    waits: readonly {
      correlationId: string;
      resumeAtMs: number;
      seconds: number;
    }[]
  ): Promise<void> => {
    if (!armsNearDueWaits) return;
    const nearDueHorizonMs = Date.now() + getNearDueWaitWindowSeconds() * 1000;
    await timerSender.sendAll(
      waits.filter((wait) => wait.resumeAtMs <= nearDueHorizonMs),
      { nearDue: true }
    );
  };

  /**
   * Keeps this delivery live while the run waits on work done elsewhere, or
   * on a wait due soon enough (see `orchestratorLingerUntil`: the full window
   * for a background step, the hook window for open hooks alone, until the
   * earliest open wait is due when it falls within the wait window and before
   * the inline deadline). `true` once the feed delivered an event or a wait
   * fell due, so the loop takes another turn, which completes the wait;
   * `false` when the time ran out without either, or the live feed is not (or
   * stops being) live.
   *
   * A linger taken for a wait arms the timers the exit sweep would first, so
   * the wait is still woken if this invocation dies mid-sleep; the exit sweep
   * then skips them (`scheduledWaitContinuations`).
   */
  /**
   * Waits in this delivery for the slot of the nearest rate limit call due
   * within `getOrchestratorRateWaitMs` and before the inline deadline, so
   * the call goes ahead at its slot instead of a queue delay later (the
   * node engine's `waitForNearRateSlot`). Its timers are sent first: if
   * this process dies while it waits, the queue still wakes the run. It
   * stops early for anything the run should see first: a `sleep()` falling
   * due, or an event the feed delivers. `true` once it waited, so the loop
   * takes another turn, which acquires the slot.
   */
  const waitForNearRateSlot = async (
    pendingOperations: PendingOperation[]
  ): Promise<boolean> => {
    const windowMs = getOrchestratorRateWaitMs();
    if (windowMs <= 0 || params.inlineDeadlineMs === undefined) return false;
    const now = Date.now();
    const latestMs = Math.min(
      now + windowMs,
      params.inlineDeadlineMs - inlineMarginMs
    );
    let slotMs: number | undefined;
    for (const op of pendingOperations) {
      const timer = timerOf(op);
      if (
        timer?.kind === 'rate' &&
        timer.resumeAtMs > now &&
        timer.resumeAtMs + RATE_SLOT_MARGIN_MS <= latestMs &&
        (slotMs === undefined || timer.resumeAtMs < slotMs)
      ) {
        slotMs = timer.resumeAtMs;
      }
    }
    if (slotMs === undefined) return false;
    const timers = pendingWaitTimers(pendingOperations);
    await armNearDueWaitTimers(timers);
    await armWaitTimers(timers);
    const untilMs = slotMs + RATE_SLOT_MARGIN_MS;
    wfdiag('rate_slot_wait', { waitMs: untilMs - now });
    budget.pause();
    try {
      while (Date.now() < untilMs) {
        const fedBefore = fedEventCount;
        await waitForInlineProgress(pendingOperations);
        const sleepDue = pendingOperations.some((op) => {
          const timer = op.type === 'wait' ? timerOf(op) : undefined;
          return timer !== undefined && timer.resumeAtMs <= Date.now();
        });
        if (fedEventCount !== fedBefore || sleepDue) break;
      }
    } finally {
      budget.resume();
    }
    return true;
  };
  const lingerTimes = new LingerTimes();
  const lingerForExternalWork = async (
    external: ExternalWork | undefined,
    pendingOperations: PendingOperation[]
  ): Promise<boolean> => {
    // A run another writer ended (a cancel) has nothing left to wait for.
    if (
      runEndSeen ||
      params.inlineDeadlineMs === undefined ||
      !world.events.subscribe ||
      !logView.tracking
    ) {
      return false;
    }
    const waits = pendingWaitTimers(pendingOperations);
    const linger = orchestratorLingerUntil({
      work: external,
      // A reduce, not a spread: a run may hold any number of open waits.
      nextWaitAtMs:
        waits.length === 0
          ? undefined
          : waits.reduce(
              (earliest, wait) => Math.min(earliest, wait.resumeAtMs),
              Number.POSITIVE_INFINITY
            ),
      nowMs: Date.now(),
      capMs: params.inlineDeadlineMs - inlineMarginMs,
    });
    if (!linger) return false;
    const { untilMs } = linger;
    ensureInlineFeed();
    if (!inlineFeed?.isLive) {
      wfdiag('linger', { outcome: 'feed-down', lingeredMs: 0 });
      return false;
    }
    if (linger.forWait) {
      await armNearDueWaitTimers(waits);
      await armWaitTimers(waits);
    }
    const kind = lingerKindOf(linger, external);
    const fedBefore = fedEventCount;
    const startedAtMs = Date.now();
    const lingered = (): number => {
      const ms = Date.now() - startedAtMs;
      parentSpan?.setAttributes(lingerTimes.add(kind, ms));
      return ms;
    };
    budget.pause();
    try {
      while (Date.now() < untilMs) {
        let handle: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          waitForInlineProgress(pendingOperations),
          new Promise<void>((resolve) => {
            handle = setTimeout(resolve, timerDelayMs(untilMs - Date.now()));
          }),
        ]);
        clearTimeout(handle);
        stopWaitingForProgress();
        const waitDue = pendingOperations.some((op) =>
          op.type === 'lock'
            ? timerOf(op) !== undefined && lockDue(op.correlationId)
            : op.type === 'wait' &&
              !completedWaitIds2.has(op.correlationId) &&
              new Date((op as PendingWait).resumeAt).getTime() <= Date.now()
        );
        if (fedEventCount > fedBefore || waitDue) {
          wfdiag('linger', {
            outcome: 'resumed',
            kind,
            lingeredMs: lingered(),
          });
          return true;
        }
        if (!inlineFeed?.isLive) {
          wfdiag('linger', {
            outcome: 'feed-down',
            kind,
            lingeredMs: lingered(),
          });
          return false;
        }
      }
    } finally {
      budget.resume();
    }
    wfdiag('linger', {
      outcome: 'idle',
      kind,
      lingeredMs: lingered(),
    });
    return false;
  };

  try {
    let iteration = 0;
    while (result.suspended && !runGone && !budget.isExhausted()) {
      iteration++;
      // Re-check the event ceiling every turn: the loop appends events on
      // each continueWithEvents, so a single invocation can otherwise grow
      // the log arbitrarily far past the operator's limit (the node engine
      // re-checks per replay for the same reason). Count workflow events
      // from the initial log and all feeds, excluding sealed noops.
      if (
        maxEventsLimit !== undefined &&
        restoredEventCount + seenEventIds.size - seenNoopIds.size >=
          maxEventsLimit
      ) {
        throw new MaxEventsExceededError(
          restoredEventCount + seenEventIds.size - seenNoopIds.size,
          maxEventsLimit
        );
      }
      // The VM runs on in this invocation, so count the steps it was fed
      // since the last turn (the call before the VM started saw only the
      // initial log).
      if (fedEvents.length > 0) {
        const fed = fedEvents.splice(0);
        maybeWarnRepeatedSteps({
          runId,
          workflowName,
          events: fed,
          partial: true,
          eventCount: () =>
            restoredEventCount + seenEventIds.size - seenNoopIds.size,
        });
        if (retryExhaustionScan) {
          retryExhaustionScan = maybeWarnRepeatedRetryExhaustion({
            runId,
            workflowName,
            events: fed,
            from: retryExhaustionScan,
          });
        }
      }
      // Hand off before the function's deadline, as the node engine does: a
      // turn that begins past it starts nothing more, and the next delivery
      // continues from the log. Not while an inline body is in flight: this
      // delivery cannot end before the body does, so the handoff would only
      // stop the run from reacting to events until then.
      if (
        params.inlineDeadlineMs !== undefined &&
        Date.now() >= params.inlineDeadlineMs &&
        inFlightInline.size === 0
      ) {
        deadlineReached = true;
        wfdiag('inline_iteration', {
          iteration,
          phase: 'deadline',
          inFlight: inFlightInline.size,
        });
        break;
      }
      // A call to the World failed since the last drain: every write queued
      // in the writer settles, speculative ones included, before this turn
      // decides anything, as on the node engine (`drainAfterWorldError` in
      // delivery.ts). The turn then starts over on what they brought back.
      if (writer.drainDue) {
        wfdiag('world_error_drain', {
          iteration,
          inFlight: inFlightInline.size,
          speculative: speculationsBySlot.size,
        });
        // Not charged to the replay budget, which already stays paused while
        // any inline body runs (see `launchInline`).
        budget.pause();
        try {
          await writer.drain(settleRunAhead);
        } finally {
          if (inFlightInline.size === 0) budget.resume();
        }
        parentSpan?.setAttributes(
          worldErrorSpanAttributes(writer.worldErrorStats)
        );
        await throwIfRunAheadStopped();
        continue;
      }
      await processSettledInline();
      // A speculative write that failed or was displaced ends the pass
      // before anything else is decided (see the run-ahead state above).
      await throwIfRunAheadStopped();
      if (throttledReplaySeconds !== undefined || runGone) break;
      const pendingOperations = result.suspended.pendingOperations;
      if (
        turboOptimistic &&
        pendingOperations.some(
          (op) => op.type !== 'step' && op.type !== 'attribute'
        )
      ) {
        turboOptimistic = false;
      }

      // A conflicted step whose creation has reached the workflow since
      // (see `unsentConflictedSteps`): the feed brought it, so its pending
      // op now reads as created. Its message goes out now, before the pass
      // classifies it, so that it is not left with a creation and no
      // message. The step's invocation reads the creation from the log.
      const conflictedOpen = openConflictedSteps();
      if (conflictedOpen.length > 0) {
        const createdNow = new Set(
          pendingOperations.flatMap((op) =>
            op.type === 'step' && op.hasCreatedEvent ? [op.correlationId] : []
          )
        );
        await Promise.all(
          conflictedOpen.map(async (step) => {
            if (!createdNow.has(step.correlationId)) return;
            queuedStepIds.add(step.correlationId);
            await queueStepMessage({
              world,
              workflowRun,
              step,
              namespace,
              nextTraceCarrier,
              onSent: params.onStepMessageSent,
              wfdiag,
            });
          })
        );
      }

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
          !queuedStepIds.has(op.correlationId) &&
          !backgroundDispatchingCids.has(op.correlationId)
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
      // Inline steps an earlier delivery created and left open run inline
      // again here (once per delivery), ahead of fresh steps for the inline
      // slots. A placeholder-input step (its arguments refused to serialize)
      // is among them: the executor fails it from the placeholder.
      loggedSteps ??= logStepStates();
      await hydratePreSnapshotSteps(pendingOperations);
      const resumedInline = pendingOperations.flatMap(
        (op): { step: PendingStep; state: LogStepState }[] => {
          if (op.type !== 'step' || !op.hasCreatedEvent) return [];
          if (executedStepIds.has(op.correlationId)) return [];
          if (queuedStepIds.has(op.correlationId)) return [];
          const state = loggedSteps?.get(op.correlationId);
          if (!state?.runnableInline) return [];
          return [{ step: op as PendingStep, state }];
        }
      );
      // Within the inline-start margin, fresh steps go to the background, as
      // on the node engine, so no body starts that the function's deadline
      // would cut off.
      const inlineCandidates =
        maxInlineSteps <= 0 || !mayInlineNow()
          ? []
          : healthySteps.slice(
              0,
              Math.max(0, maxInlineSteps - resumedInline.length)
            );
      const inlineClaimCids = new Set(
        inlineCandidates.map((step) => step.correlationId)
      );

      // Run-ahead: classify this boundary before it decides anything. One
      // that is not inert decides only from a confirmed log: the
      // speculative writes in flight settle first, and whatever they bring
      // back reaches the VM before it decides.
      let boundaryRunAhead: RunAheadContext | undefined;
      if (runAheadDepth > 0) {
        if (clockReadOnSpeculation && !vmHoldsUnconfirmedSpeculation()) {
          clockReadOnSpeculation = false;
        }
        // Code that read the clock past an unconfirmed speculative event
        // decides only from a confirmed log (see `clockReadOnSpeculation`).
        // Not where the writes carry `consumedThrough`: a replay then feeds
        // the same events in the same order, so its clock reads the same.
        const clockGated = clockReadOnSpeculation && !speculativeDecisions;
        if (clockGated) runAheadStats.clockDrained++;
        boundaryRunAhead =
          runEndSeen || clockGated
            ? undefined
            : classifyBoundary(
                pendingOperations,
                new Set([
                  ...selfWrittenStepIds(),
                  ...inlineCandidates.map((step) => step.correlationId),
                  ...resumedInline.map(({ step }) => step.correlationId),
                ])
              );
        boundaryInert = boundaryRunAhead !== undefined;
        if (boundaryInert) runAheadStats.boundaries++;
        if (!boundaryInert && speculationsBySlot.size > 0) {
          runAheadStats.drained++;
          recordRunAheadSpan();
          await settleRunAhead();
          await throwIfRunAheadStopped();
          continue;
        }
        recordRunAheadSpan();
      }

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
      const overflowCids = new Set(
        overflowSteps.map((step) => step.correlationId)
      );
      const willRunInlineThisTurn =
        inlineCandidates.length > 0 || resumedInline.length > 0;
      let dispatchedTiming =
        !willRunInlineThisTurn && overflowSteps.length > 0
          ? resumeTimingForMessage(resumeTracking)
          : undefined;
      if (dispatchedTiming) resumeTracking = undefined;
      const sendOverflowStep = (
        step: PendingStep,
        createdEventId: string | undefined,
        createdAt: Date | undefined,
        input: Uint8Array | undefined
      ): Promise<void> => {
        queuedStepIds.add(step.correlationId);
        if (willRunInlineThisTurn)
          batchOverflowCreations.add(step.correlationId);
        const timing = dispatchedTiming;
        dispatchedTiming = undefined;
        return queueStepMessage({
          world,
          workflowRun,
          step,
          namespace,
          nextTraceCarrier,
          onSent: params.onStepMessageSent,
          ...(createdEventId ? { stepCreatedEventId: createdEventId } : {}),
          ...(createdAt ? { stepCreatedAt: createdAt } : {}),
          ...(timing ? { hookResumeTiming: timing } : {}),
          ...(input &&
          input.byteLength <= MAX_STEP_MESSAGE_INPUT_BYTES &&
          (workflowRun.specVersion ?? 0) >=
            SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT
            ? { stepInput: input }
            : {}),
          wfdiag,
        });
      };
      // A fan-out's creations go out as creation batches, as on the node
      // engine, and each batch's overflow steps are sent as soon as it
      // committed, while the batches behind it go out.
      const creationBatches: CreationBatches | undefined = writeCreationBatch
        ? {
            write: writeCreationBatch,
            onStepsCreated: async (created) => {
              const toSend: {
                step: PendingStep;
                stepCreatedEventId?: string;
                stepCreatedAt?: Date;
                stepInput?: Uint8Array;
              }[] = [];
              for (const { step, eventId, createdAt, input } of created) {
                if (
                  !overflowCids.has(step.correlationId) ||
                  queuedStepIds.has(step.correlationId)
                ) {
                  continue;
                }
                queuedStepIds.add(step.correlationId);
                toSend.push({
                  step,
                  ...(eventId ? { stepCreatedEventId: eventId } : {}),
                  ...(createdAt ? { stepCreatedAt: createdAt } : {}),
                  ...(input &&
                  input.byteLength <= MAX_STEP_MESSAGE_INPUT_BYTES &&
                  (workflowRun.specVersion ?? 0) >=
                    SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT
                    ? { stepInput: input }
                    : {}),
                });
              }
              const timing = toSend.length > 0 ? dispatchedTiming : undefined;
              if (timing) dispatchedTiming = undefined;
              await queueStepMessages({
                world,
                workflowRun,
                steps: toSend,
                namespace,
                nextTraceCarrier,
                ...(timing ? { hookResumeTiming: timing } : {}),
                onSent: params.onStepMessageSent,
                wfdiag,
              });
            },
          }
        : undefined;
      // A new wait's timer goes out before its `wait_created` commits: the
      // earliest open wait of each chain this delivery arms, when the pass
      // creates waits (see `armWaitsBeforeCreation` in `delivery.ts`). A
      // wait already due gets none; this delivery completes it below.
      if (
        opsToDispatch.some(
          (op) =>
            op.type === 'wait' &&
            !op.hasCreatedEvent &&
            !writtenOpIds.has(op.correlationId)
        )
      ) {
        const now = Date.now();
        await armWaitTimers(
          opsToDispatch.flatMap((op) => {
            if (op.type !== 'wait') return [];
            if (completedWaitIds2.has(op.correlationId)) return [];
            const resumeAtMs = new Date((op as PendingWait).resumeAt).getTime();
            if (resumeAtMs <= now) return [];
            return [
              {
                correlationId: op.correlationId,
                resumeAtMs,
                seconds: Math.max(1, Math.ceil((resumeAtMs - now) / 1000)),
              },
            ];
          })
        );
      }
      const suspensionCreatedHooksThisTurn = opsToDispatch.some(
        (op) => op.type === 'hook' && !op.hasCreatedEvent
      );
      const dispatchStartMs = suspensionCreatedHooksThisTurn
        ? Date.now()
        : undefined;
      // On a fan-out with inline work (`inlineCandidates` or `resumedInline`),
      // commit the inline steps first (as one creation batch) and launch their
      // bodies before overlapping background `overflowSteps` creation batches
      // and step message sends beside them, matching node:vm's fan-out order.
      // When there is no inline work on this turn (e.g. inside the deadline
      // margin or maxInlineSteps === 0), dispatch `overflowSteps` right here.
      const deferOverflowSteps =
        overflowSteps.length > 0 &&
        (inlineCandidates.length > 0 || resumedInline.length > 0);
      const immediateOpsToDispatch = deferOverflowSteps
        ? opsToDispatch.filter(
            (op) => !(op.type === 'step' && overflowCids.has(op.correlationId))
          )
        : opsToDispatch;
      // Settles the overflow steps whose creation the World answered 409. A
      // 409 does not say the step exists (the World also answers it for a
      // creation it did not write), so such a step's message goes out only
      // once its creation is read from the log. A message with no creation
      // behind it fails in the step's invocation and is redelivered until a
      // later pass creates the step. One read settles all of them. A read
      // that fails settles none: they are remembered as uncreated, and the
      // exit reads again before the delivery hands the run on.
      // Where the view ends as this pass asks for its steps: a background
      // creation settles after the feed may have moved the view on.
      const viewEnd = { cursor: logView.logCursor };
      const settleConflictedSteps = async (
        conflictedSteps: readonly PendingStep[]
      ): Promise<void> => {
        if (conflictedSteps.length === 0) return;
        const creations = await readStepCreations(
          conflictedSteps,
          viewEnd
        ).catch((error: unknown) => {
          writer.noteWorldError(error);
          runtimeLogger.warn(
            'QuickJS runtime: could not read the creations of steps the World refused',
            {
              workflowRunId: runId,
              count: conflictedSteps.length,
              error: error instanceof Error ? error.message : String(error),
            }
          );
          return new Map<string, Event>();
        });
        const uncreated: PendingStep[] = [];
        await Promise.all(
          conflictedSteps.map(async (step) => {
            const creation = creations.get(step.correlationId);
            if (creation === undefined) {
              uncreated.push(step);
              return;
            }
            await sendOverflowStep(
              step,
              creation.eventId,
              new Date(creation.createdAt),
              undefined
            );
          })
        );
        if (uncreated.length === 0) return;
        // Not created and not queued: the step is fresh again, so this
        // invocation's next pass creates it, and when no event brings one,
        // the requeue at the exit brings a delivery that does. Remembered
        // until then (`unsentConflictedSteps`), in case its creation turns
        // up in the log after all.
        conflictedSince ??= viewEnd;
        for (const step of uncreated) {
          unsentConflictedSteps.set(step.correlationId, step);
          backgroundDispatchingCids.delete(step.correlationId);
        }
        runtimeLogger.warn(
          'QuickJS runtime: step creation refused and not in the log; its message was not sent',
          {
            workflowRunId: runId,
            correlationIds: uncreated
              .slice(0, 10)
              .map((step) => step.correlationId),
            count: uncreated.length,
          }
        );
        pendingRequeueSignal = true;
      };
      // Sends the messages of the overflow steps a dispatch created outside
      // a creation batch, and settles the ones it reports as conflicted.
      const sendDispatchedOverflowSteps = async (
        outcome: Awaited<ReturnType<typeof dispatchPendingOps>>
      ): Promise<void> => {
        const conflictedSteps: PendingStep[] = [];
        await Promise.all(
          overflowSteps.map(async (step) => {
            const cid = step.correlationId;
            if (outcome.reportedStepCids.has(cid)) return;
            if (outcome.conflictedStepCids.has(cid)) {
              conflictedSteps.push(step);
              return;
            }
            await sendOverflowStep(
              step,
              outcome.createdStepEventIds.get(cid),
              outcome.createdStepCreatedAts.get(cid),
              outcome.createdStepInputs.get(cid)
            );
          })
        );
        await settleConflictedSteps(conflictedSteps);
      };

      const dispatchOverflowNow = async (): Promise<void> => {
        const overflowDispatched = await dispatchPendingOps({
          eventSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          stampCreations: true,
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
          pendingOperations: overflowSteps,
          skipStepCreation: new Set([
            ...inlineClaimCids,
            ...inlineCreatedStepIds,
            ...queuedStepIds,
            ...executedStepIds,
          ]),
          writtenOpIds,
          creatorMessageId: ownerMessageId,
          finalizeUnserializableSteps: true,
          ...(creationBatches ? { creationBatches } : {}),
          wfdiag,
        });
        await sendDispatchedOverflowSteps(overflowDispatched);
      };
      const dispatched = await dispatchPendingOps({
        eventSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        stampCreations: true,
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
        pendingOperations: immediateOpsToDispatch,
        // Every step whose `step_created` this invocation already wrote,
        // whether or not the VM has been fed it yet: a World that keeps no
        // step rows would append a second one.
        skipStepCreation: new Set([
          ...inlineClaimCids,
          ...inlineCreatedStepIds,
          ...queuedStepIds,
          ...backgroundDispatchingCids,
          ...executedStepIds,
        ]),
        writtenOpIds,
        creatorMessageId: ownerMessageId,
        finalizeUnserializableSteps: true,
        ...(creationBatches ? { creationBatches } : {}),
        wfdiag,
      });
      if (dispatchStartMs !== undefined) {
        preStepBlockingMs += Date.now() - dispatchStartMs;
      }
      if (
        dispatched.createdAttributeEvent ||
        dispatched.createdGetConflictHook ||
        dispatched.createdHookConflict
      ) {
        pendingRequeueSignal = true;
      }
      // A lock call that has to wait just heard where it stands from its
      // own `lock_created`, so it is not asked again before its retry time
      // (unless a release of this run hands it a slot first).
      for (const [cid, retryAtMs] of dispatched.waitingLockRetryAtMs) {
        if (!lockNotBeforeMs.has(cid)) lockNotBeforeMs.set(cid, retryAtMs);
      }
      // A finalized unserializable step has terminal events durably
      // written but no execution message anywhere: if the feed below
      // doesn't surface them (eventually-consistent listing) and the loop
      // exits, nothing would ever re-invoke the run to observe the
      // failure. Raise the requeue signal (same mechanism as inline
      // terminals) and mark the steps handled so later turns don't
      // re-finalize or queue them.
      if (dispatched.failedSerializationStepCids.size > 0) {
        pendingRequeueSignal = true;
        for (const cid of dispatched.failedSerializationStepCids) {
          executedStepIds.add(cid);
        }
      }

      // The overflow steps no creation batch sent: every one written as a
      // single write, and any whose creation the World answered 409.
      if (!deferOverflowSteps) {
        await sendDispatchedOverflowSteps(dispatched);
      }

      // Complete elapsed waits so their wait_completed events are picked
      // up by the feed below (instead of a queue re-invocation).
      const waitCompletePromises: Promise<void>[] = [];
      const elapsedWaits = pendingOperations.filter(
        (op): op is PendingWait =>
          op.type === 'wait' &&
          !completedWaitIds2.has(op.correlationId) &&
          (new Date((op as PendingWait).resumeAt).getTime() - Date.now() <= 0 ||
            params.wakeUpWaits?.has(op.correlationId) === true)
      );
      if (elapsedWaits.length > 0) {
        await hydratePreSnapshotWaits(pendingOperations, elapsedWaits);
        await armChainsBeforeCompletion(
          fullLog(),
          elapsedWaits.map((wait) => wait.correlationId)
        );
      }
      for (const wait of elapsedWaits) {
        completedWaitIds2.add(wait.correlationId);
        waitCompletePromises.push(
          (async () => {
            try {
              await createEvent({
                eventType: 'wait_completed',
                specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
                correlationId: wait.correlationId,
                eventData: { resumeAt: new Date(wait.resumeAt) },
              });
              completedWaits.add(wait.correlationId);
            } catch (err) {
              if (EntityConflictError.is(err)) return;
              throw err;
            }
          })()
        );
      }
      if (waitCompletePromises.length > 0) {
        await Promise.all(waitCompletePromises);
        await armCompletedChains(fullLog());
      }
      // Rate limit calls whose slot has come (never by `run.wakeUp()`):
      // what each `rate_acquired` commits reaches the VM off its response.
      // Written at once, so the writer sends them in one batch.
      const dueRateAcquires: Promise<void>[] = [];
      for (const op of pendingOperations) {
        const timer = timerOf(op);
        if (
          timer?.kind !== 'rate' ||
          timer.createdSlot === undefined ||
          timer.resumeAtMs > Date.now()
        ) {
          continue;
        }
        dueRateAcquires.push(
          acquireRateSlot(
            timer.correlationId,
            timer.createdSlot,
            timer.resumeAtMs
          )
        );
      }
      // Waiting lock calls this delivery has not asked for their slot yet,
      // whose retry time came, or that this run's own write handed a slot.
      for (const op of pendingOperations) {
        const timer = timerOf(op);
        if (
          timer?.kind !== 'lock' ||
          timer.createdSlot === undefined ||
          !lockDue(timer.correlationId)
        ) {
          continue;
        }
        dueRateAcquires.push(
          acquireLockSlot(
            timer.correlationId,
            timer.createdSlot,
            timer.resumeAtMs,
            // No anchor without a logged retry time (`lockTimerAtMs` then
            // uses the answered one as it is).
            (op as PendingLock).retryAt !== undefined
              ? new Date((op as PendingLock).retryAt!).getTime()
              : Number.NaN
          )
        );
      }
      await Promise.all(dueRateAcquires);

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
        // A listing only when the VM is short of a position this invocation
        // knows of (see `QuickJSLogView.behind`): a turn that wrote nothing,
        // or whose writes came back on their responses, has nothing to read.
        const queued = takeQueuedEvents();
        const reloadForLock = queued.length === 0 && lockReloadDue;
        lockReloadDue = false;
        const newEvents =
          queued.length > 0
            ? queued
            : logView.behind || reloadForLock
              ? await fetchUnseenEvents()
              : [];
        if (newEvents.length > 0) {
          // The listing caught up with this invocation's writes, so any
          // attr_set / getConflict hook_created has been (or is being)
          // consumed by the live VM, so no external requeue is needed.
          pendingRequeueSignal = false;
          checkFedOrder(newEvents);
          eventsProcessedSinceSnapshot += newEvents.length;
          const clockReadsBefore = runAheadDepth > 0 ? session.clockReads() : 0;
          const turnReplayStartMs = Date.now();
          result = await session.continueWithEvents(newEvents);
          lastTurnReplayMs = Date.now() - turnReplayStartMs;
          retainedTurn = true;
          if (
            resumeTracking &&
            result.suspended?.pendingOperations.some((op) => op.type === 'step')
          ) {
            resumeTracking.nextStepEncounteredAtMs ??= Date.now();
          }
          if (
            runAheadDepth > 0 &&
            session.clockReads() > clockReadsBefore &&
            vmHoldsUnconfirmedSpeculation()
          ) {
            clockReadOnSpeculation = true;
          }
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
      // Steps that may have lost their message (a delivery that died between
      // a step's `step_created` and its send) are sent again by a delivery
      // that is not its message's first, once per invocation and in
      // batches, under each step's stable key (see `stepsToReenqueue`).
      const resendSource = preSnapshotEvents.size > 0 ? fullLog() : events;
      const reenqueue = stepResends(resendSource);
      const resend: {
        step: PendingStep;
        stepAttempt?: number;
        stepCreatedAt?: Date;
        resent: true;
      }[] = [];
      let starts: Map<string, number> | undefined;
      for (const step of stepOps) {
        if (!step.hasCreatedEvent) continue;
        if (executedStepIds.has(step.correlationId)) continue;
        if (queuedStepIds.has(step.correlationId)) continue;
        if (!reenqueue.has(step.correlationId)) continue;
        queuedStepIds.add(step.correlationId);
        params.onStepResent?.(step.correlationId);
        starts ??= new Map(
          analyzeLogSteps(resendSource).map((logStep) => [
            logStep.correlationId,
            logStep.starts,
          ])
        );
        const started = starts.get(step.correlationId) ?? 0;
        // A step that started carries its next attempt, so its handler reads
        // the log before it runs the body.
        // A re-send carries the creation's time, not its own.
        const created = resendSource.find(
          (event) =>
            event.correlationId === step.correlationId &&
            event.eventType === 'step_created'
        );
        resend.push({
          step,
          resent: true,
          ...(started > 0 ? { stepAttempt: started + 1 } : {}),
          ...(created ? { stepCreatedAt: new Date(created.createdAt) } : {}),
        });
      }
      await queueStepMessages({
        world,
        workflowRun,
        steps: resend,
        namespace,
        nextTraceCarrier,
        onSent: params.onStepMessageSent,
        wfdiag,
      });

      if (trailingCreationFailure !== undefined) {
        throw trailingCreationFailure;
      }
      if (
        inlineCandidates.length === 0 &&
        resumedInline.length === 0 &&
        inFlightInline.size === 0
      ) {
        // Outcomes of bodies that just settled are acted on first.
        if (settledInline.length > 0) continue;
        // A delivery that ran ahead parks only on a confirmed log, so
        // whatever landed below its speculative writes is acted on now.
        if (speculationsBySlot.size > 0) {
          await settleRunAhead();
          continue;
        }
        // Any background fan-out creation batches and step message sends must
        // settle before suspending, lingering, or snapshotting.
        if (creationsInFlight.size > 0) {
          await drainCreationsInFlight();
          if (logView.behind || logView.bufferedCount > 0) continue;
        }
        // No in-process progress possible: the run awaits an external
        // stimulus (hook payload, queued step, wait timer). While it waits
        // on a hook or a step running from its own message, stay live for
        // it instead of leaving it to a queued wake. A rate limit slot due
        // in a moment is waited for here first.
        if (await waitForNearRateSlot(pendingOperations)) continue;
        if (
          await lingerForExternalWork(
            externalWorkOfPass(pendingOperations),
            pendingOperations
          )
        ) {
          continue;
        }
        break;
      }

      // A timer for the soonest pending wait, armed once per wait while
      // bodies run, so the wait still completes if this invocation dies
      // mid-body. While it lives, the loop completes the wait itself when it
      // falls due (see `waitForInlineProgress`).
      const sweep: {
        correlationId: string;
        resumeAtMs: number;
        seconds: number;
      }[] = [];
      for (const op of pendingOperations) {
        // Completed by this invocation already (`timerOf` leaves it out);
        // the event just has not been fed back into the VM yet.
        const timer = timerOf(op);
        if (timer === undefined) continue;
        // An elapsed wait still gets a continuation (clamped to 1s): one
        // whose deadline fell between the elapsed-wait pass above and this
        // sweep would otherwise get neither a wait_completed nor a timer.
        sweep.push({
          correlationId: timer.correlationId,
          resumeAtMs: timer.resumeAtMs,
          seconds: timerSeconds(timer.kind, timer.resumeAtMs),
        });
      }
      await armWaitTimers(sweep);

      // A turn that only waits on bodies already in flight launches
      // nothing, so the hook-resume TTR stays for the next step to run.
      const launchesSteps =
        resumedInline.length > 0 || inlineCandidates.length > 0;
      const batchResumeTracking = launchesSteps ? resumeTracking : undefined;
      if (launchesSteps) resumeTracking = undefined;
      const latencyEvents =
        launchesSteps && batchOverflowCreations.size > 0
          ? latencyLogEvents.filter(
              (event) =>
                event.eventType !== 'step_created' ||
                event.correlationId === undefined ||
                !batchOverflowCreations.has(event.correlationId)
            )
          : latencyLogEvents;
      if (launchesSteps) batchOverflowCreations.clear();
      const batchLatencyTracking = launchesSteps
        ? computeStepLatencyTracking({
            events: latencyEvents,
            invocationStartedClean: params.invocationStartedClean === true,
            runCreatedAtMs:
              runIdCreatedAt(runId) ??
              (turbo ? undefined : +workflowRun.createdAt),
            runStartedReceivedAtMs: params.runStartedReceivedAtMs,
            replayMs: lastTurnReplayMs,
            preStepBlockingMs,
            preStepBlockingBeforeAttrMs: undefined,
            suspensionHasWaits: pendingOperations.some(
              (op) => op.type === 'wait'
            ),
            suspensionCreatedHooks: suspensionCreatedHooksThisTurn,
            turbo: turbo !== undefined,
            retained: retainedTurn,
          })
        : undefined;
      // One sample per batch, on its first new step as on the node engine
      // (which lists new inline steps ahead of re-run ones): a re-run step
      // is mostly a retry attempt, which reports no latency, so the sample
      // would be dropped.
      const latencyStepId =
        inlineCandidates[0]?.correlationId ??
        resumedInline[0]?.step.correlationId;
      if (resumedInline.some(({ state }) => state.starts > 0))
        await loadRetryLocks();
      for (const { step, state } of resumedInline) {
        launchInline(step, {
          resume: state,
          runAhead: boundaryRunAhead,
          ...(step.correlationId === latencyStepId && batchLatencyTracking
            ? { latencyTracking: batchLatencyTracking }
            : {}),
          ...(batchResumeTracking
            ? { resumeTracking: batchResumeTracking }
            : {}),
        });
      }
      // Run-ahead: a boundary of only new inline steps sends their
      // creations ahead, as one batch, when the World takes them as one and
      // the depth allows. Every body of the batch starts before it commits,
      // and a stop that refuses it runs each of them again, so its steps
      // count against the depth (the first is the one a sequential loop runs
      // ahead with). A step that allows no retries starts only on a durable
      // `step_started` (see `mayRunBeforeItsStart`), so a boundary with one
      // commits first, as does an explicit `WORKFLOW_OPTIMISTIC_INLINE_START=0`.
      let aheadStarts: Map<string, CallerStart> | undefined;
      let aheadInputs: Map<string, SerializedData> | undefined;
      if (
        boundaryRunAhead !== undefined &&
        runStartedLanded &&
        resumedInline.length === 0 &&
        inlineCandidates.length > 0 &&
        inlineCandidates.length <= MAX_BATCH_EVENTS &&
        writer.supportsBatch &&
        !isOptimisticInlineStartExplicitlyDisabled() &&
        inlineCandidates.every((step) => mayRunBeforeItsStart(step.stepId)) &&
        withinRunAheadDepth(
          inlineCandidates.slice(1).map((step) => step.correlationId)
        )
      ) {
        const creations = await Promise.all(
          inlineCandidates.map(async (step) => ({
            step,
            input: await encryptSerializedData(step.input, encryptionKey),
          }))
        );
        const bytes = creations.reduce(
          (sum, { step, input }) =>
            sum + creationBatchBytes(inlineCreationEvent(step, input)),
          0
        );
        if (bytes <= MAX_IN_BAND_CREATION_BATCH_BYTES) {
          aheadStarts = writeCreationAhead(creations, boundaryRunAhead);
          if (aheadStarts) {
            aheadInputs = new Map(
              creations.map(({ step, input }) => [step.correlationId, input])
            );
          }
        }
      }
      // Unified inline + background fan-out creation batching (matching
      // node:vm's `planStepsAndWaits` / `commitInChunks`):
      // - Inline `step_started` events go first in chunk 0, followed by
      //   background `step_created` events filling up to
      //   `MAX_IN_BAND_CREATION_BATCH_EVENTS` (64) and
      //   `MAX_IN_BAND_CREATION_BATCH_BYTES`.
      // - Once all inline starts have committed (typically chunk 0; or
      //   immediately under turbo if all inline starts fit the first batch),
      //   inline bodies launch while later chunks commit behind them.
      // - Each chunk's background step messages go out as soon as that chunk
      //   commits, and inline outcomes wait on `creationBatchesQueuing` so
      //   they queue behind every creation batch of the fan-out.
      let batchedCommittedStarts: Map<string, CallerStart> | undefined;
      let batchedInputs: Map<string, SerializedData> | undefined;
      let batchedStartAfters: Map<string, Promise<CallerStart>> | undefined;
      let overflowHandledInUnifiedBatch = false;
      if (
        !aheadStarts &&
        writeCreationBatch !== undefined &&
        inlineCandidates.length > 0 &&
        (inlineCandidates.length > 1 || deferOverflowSteps)
      ) {
        const bgSteps = deferOverflowSteps ? overflowSteps : [];
        const [inlineCreations, bgCreations] = await Promise.all([
          Promise.all(
            inlineCandidates.map(async (step) => ({
              inline: true as const,
              step,
              input: await encryptSerializedData(step.input, encryptionKey),
            }))
          ),
          Promise.all(
            bgSteps.map(async (step) => ({
              inline: false as const,
              step,
              input: await encryptSerializedData(step.input, encryptionKey),
            }))
          ),
        ]);
        type ChunkMember = {
          inline: boolean;
          step: PendingStep;
          input: SerializedData;
        };
        const chunks: {
          items: ChunkMember[];
          events: CreateEventRequest[];
        }[] = [];
        let currentItems: ChunkMember[] = [];
        let currentEvents: CreateEventRequest[] = [];
        let currentBytes = 0;
        const pushMember = (
          member: ChunkMember,
          event: CreateEventRequest
        ): void => {
          const bytes = creationBatchBytes(event);
          if (
            currentEvents.length > 0 &&
            (currentEvents.length >= MAX_IN_BAND_CREATION_BATCH_EVENTS ||
              currentBytes + bytes > MAX_IN_BAND_CREATION_BATCH_BYTES)
          ) {
            chunks.push({ items: currentItems, events: currentEvents });
            currentItems = [];
            currentEvents = [];
            currentBytes = 0;
          }
          currentItems.push(member);
          currentEvents.push(event);
          currentBytes += bytes;
        };
        for (const member of inlineCreations) {
          pushMember(member, inlineCreationEvent(member.step, member.input));
        }
        for (const member of bgCreations) {
          pushMember(member, {
            eventType: 'step_created',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            correlationId: member.step.correlationId,
            eventData: {
              stepName: member.step.stepId,
              input: member.input as Uint8Array,
              workflowName: workflowRun.workflowName,
              inline: false,
              creatorMessageId: ownerMessageId,
            },
          });
        }
        if (currentEvents.length > 0) {
          chunks.push({ items: currentItems, events: currentEvents });
        }

        if (deferOverflowSteps) {
          overflowHandledInUnifiedBatch = true;
          for (const step of overflowSteps) {
            backgroundDispatchingCids.add(step.correlationId);
          }
        }

        const sendBatchBackgroundSteps = (
          bgToSend: {
            step: PendingStep;
            stepCreatedEventId: string;
            stepCreatedAt: Date;
            stepInput?: Uint8Array;
          }[]
        ): void => {
          if (bgToSend.length === 0) return;
          for (const item of bgToSend) {
            queuedStepIds.add(item.step.correlationId);
          }
          trackCreationInFlight(
            queueStepMessages({
              world,
              workflowRun,
              steps: bgToSend,
              namespace,
              nextTraceCarrier,
              onSent: params.onStepMessageSent,
              wfdiag,
            })
          );
        };

        const canStartOptimistically =
          turboOptimistic &&
          !writer.drainDue &&
          !isOptimisticInlineStartExplicitlyDisabled() &&
          inlineCandidates.every((step) => mayRunBeforeItsStart(step.stepId));

        batchedInputs = new Map(
          inlineCreations.map(({ step, input }) => [step.correlationId, input])
        );

        // A background member the World answered 409 gets its message only
        // once its creation is read from the log (`settleConflictedSteps`).
        const settleBatchConflictedSteps = (
          conflicted: readonly PendingStep[]
        ): void => {
          if (conflicted.length === 0) return;
          trackCreationInFlight(settleConflictedSteps(conflicted));
        };

        // Inline members lead the first chunk. Background-only chunks
        // don't change whether those bodies can start optimistically.
        let optimisticCommit: Promise<void> | undefined;
        if (
          canStartOptimistically &&
          chunks[0].items.length >= inlineCreations.length
        ) {
          const chunk = chunks.shift()!;
          const postSentAtMs = Date.now();
          const batchPromise = writeCreationBatch(chunk.events).then(
            (written) => {
              const completedAtMs = Date.now();
              const out = new Map<
                string,
                { start?: CallerStart; error?: unknown }
              >();
              const bgToSend: {
                step: PendingStep;
                stepCreatedEventId: string;
                stepCreatedAt: Date;
                stepInput?: Uint8Array;
              }[] = [];
              const bgConflicted: PendingStep[] = [];
              let batchFailure: Error | undefined;
              chunk.items.forEach((member, index) => {
                const item = written.results[index];
                if (member.inline) {
                  if (item?.error !== undefined) {
                    out.set(member.step.correlationId, {
                      error: creationBatchItemError(item),
                    });
                  } else {
                    committedStarts.add(member.step.correlationId);
                    out.set(member.step.correlationId, {
                      start: {
                        startedAt: item?.event
                          ? new Date(item.event.createdAt)
                          : new Date(postSentAtMs),
                        postSentAtMs,
                        completedAtMs,
                      },
                    });
                  }
                } else if (item?.error === undefined && item?.event) {
                  bgToSend.push({
                    step: member.step,
                    stepCreatedEventId: item.event.eventId,
                    stepCreatedAt: new Date(item.event.createdAt),
                    ...(member.input instanceof Uint8Array &&
                    member.input.byteLength <= MAX_STEP_MESSAGE_INPUT_BYTES &&
                    (workflowRun.specVersion ?? 0) >=
                      SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT
                      ? { stepInput: member.input }
                      : {}),
                  });
                } else if (item?.status === 409) {
                  bgConflicted.push(member.step);
                } else if (item && !batchFailure) {
                  batchFailure = creationBatchItemError(item);
                }
              });
              sendBatchBackgroundSteps(bgToSend);
              settleBatchConflictedSteps(bgConflicted);
              if (batchFailure) throw batchFailure;
              return out;
            }
          );
          batchPromise.catch(() => {});
          optimisticCommit = batchPromise.then(() => {});
          trackCreationInFlight(optimisticCommit);
          batchedStartAfters = new Map();
          for (const { step } of inlineCreations) {
            const p = batchPromise.then((map) => {
              const entry = map.get(step.correlationId);
              if (entry?.error !== undefined) throw entry.error;
              if (!entry?.start) {
                throw new Error(
                  `Missing inline batch start for ${step.correlationId}`
                );
              }
              return entry.start;
            });
            p.catch(() => {});
            batchedStartAfters.set(step.correlationId, p);
          }
        }
        if (chunks.length > 0) {
          batchedCommittedStarts = new Map();
          batchedStartAfters ??= new Map();
          let resolveQueued!: () => void;
          const queuedPromise = new Promise<void>((resolve) => {
            resolveQueued = resolve;
          });
          creationBatchesQueuing.add(queuedPromise);
          let resolveFirst!: () => void;
          let rejectFirst!: (err: unknown) => void;
          let firstSettled = false;
          const firstBatchDone = new Promise<void>((resolve, reject) => {
            resolveFirst = resolve;
            rejectFirst = reject;
          });
          firstBatchDone.catch(() => {});

          const runChunks = (async () => {
            let inlineRemaining = optimisticCommit ? 0 : inlineCreations.length;
            try {
              // Preserve the writer fence and stop on first-batch failure.
              // The queue barrier above also keeps fast inline outcomes
              // behind the remaining background creations.
              if (optimisticCommit) await optimisticCommit;
              for (let c = 0; c < chunks.length; c++) {
                const chunk = chunks[c];
                const postSentAtMs = Date.now();
                const sending = writeCreationBatch(chunk.events);
                if (c === chunks.length - 1) {
                  resolveQueued();
                  creationBatchesQueuing.delete(queuedPromise);
                }
                const written = await sending;
                const completedAtMs = Date.now();
                const bgToSend: {
                  step: PendingStep;
                  stepCreatedEventId: string;
                  stepCreatedAt: Date;
                  stepInput?: Uint8Array;
                }[] = [];
                const bgConflicted: PendingStep[] = [];
                let chunkFailure: Error | undefined;
                chunk.items.forEach((member, index) => {
                  const item = written.results[index];
                  if (member.inline) {
                    inlineRemaining--;
                    if (item?.error !== undefined) {
                      const rejected = Promise.reject(
                        creationBatchItemError(item)
                      );
                      rejected.catch(() => {});
                      batchedStartAfters?.set(
                        member.step.correlationId,
                        rejected
                      );
                    } else {
                      committedStarts.add(member.step.correlationId);
                      batchedCommittedStarts?.set(member.step.correlationId, {
                        startedAt: item?.event
                          ? new Date(item.event.createdAt)
                          : new Date(postSentAtMs),
                        postSentAtMs,
                        completedAtMs,
                      });
                    }
                  } else if (item?.error === undefined && item?.event) {
                    bgToSend.push({
                      step: member.step,
                      stepCreatedEventId: item.event.eventId,
                      stepCreatedAt: new Date(item.event.createdAt),
                      ...(member.input instanceof Uint8Array &&
                      member.input.byteLength <= MAX_STEP_MESSAGE_INPUT_BYTES &&
                      (workflowRun.specVersion ?? 0) >=
                        SPEC_VERSION_SUPPORTS_CBOR_QUEUE_TRANSPORT
                        ? { stepInput: member.input }
                        : {}),
                    });
                  } else if (item?.status === 409) {
                    bgConflicted.push(member.step);
                  } else if (item && !chunkFailure) {
                    chunkFailure = creationBatchItemError(item);
                  }
                });
                sendBatchBackgroundSteps(bgToSend);
                settleBatchConflictedSteps(bgConflicted);
                if (chunkFailure) throw chunkFailure;
                if (inlineRemaining === 0 && !firstSettled) {
                  firstSettled = true;
                  resolveFirst();
                }
              }
              if (!firstSettled) {
                firstSettled = true;
                resolveFirst();
              }
            } catch (err) {
              if (!firstSettled) {
                firstSettled = true;
                rejectFirst(err);
              }
              throw err;
            } finally {
              resolveQueued();
              creationBatchesQueuing.delete(queuedPromise);
            }
          })();
          trackCreationInFlight(runChunks);
          if (!optimisticCommit) await firstBatchDone;
        }
      }

      for (const step of inlineCandidates) {
        const started =
          aheadStarts?.get(step.correlationId) ??
          batchedCommittedStarts?.get(step.correlationId);
        const input =
          aheadInputs?.get(step.correlationId) ??
          batchedInputs?.get(step.correlationId);
        const startAfter = batchedStartAfters?.get(step.correlationId);
        // A step whose creation run-ahead or inline batch did not send starts
        // as without it: once its start committed, except under turbo.
        launchInline(step, {
          optimistic: turboOptimistic,
          runAhead: boundaryRunAhead,
          ...(started && input !== undefined
            ? { ahead: { started, input } }
            : startAfter && input !== undefined
              ? { batched: { input, startAfter } }
              : {}),
          ...(step.correlationId === latencyStepId && batchLatencyTracking
            ? { latencyTracking: batchLatencyTracking }
            : {}),
          ...(batchResumeTracking
            ? { resumeTracking: batchResumeTracking }
            : {}),
        });
      }
      // Fallback for Worlds without `createBatch`: overlap background
      // fan-out creations and queue dispatches with the inline step bodies.
      if (deferOverflowSteps && !overflowHandledInUnifiedBatch) {
        for (const step of overflowSteps) {
          backgroundDispatchingCids.add(step.correlationId);
        }
        trackCreationInFlight(dispatchOverflowNow());
      }
      wfdiag('inline_iteration', {
        iteration,
        phase: 'steps',
        launched: inlineCandidates.length + resumedInline.length,
        inFlight: inFlightInline.size,
      });
      await waitForInlineProgress(pendingOperations);
    }
    await drainCreationsInFlight();
    // A workflow that finished while an inline body still runs (a race's
    // loser) writes its terminal event without waiting for that body, as on
    // node:vm; the body settles after it (`afterTerminal`). Its outcome, if
    // it lands, follows the run's terminal event and is inert. Speculative
    // writes still settle first: nothing is decided past one that failed or
    // was displaced. This holds whatever the run's retention: on a
    // zero-retention run the World discards what a late outcome writes after
    // the purge. Every other exit lets every body settle here.
    deferInlineDrain = !result.suspended && inFlightInline.size > 0;
    if (deferInlineDrain) {
      // The loser's outcome is a plain write, never a speculative one.
      boundaryInert = false;
      await settleRunAhead();
    } else {
      await drainInline();
    }
    await processSettledInline();
    // Nothing is decided past a speculative write that failed or was
    // displaced: the run's terminal write included.
    await throwIfRunAheadStopped();
    if (snapshotThreshold > 0 && result.suspended) {
      // Remember whether a snapshot can exist for this run yet, so the
      // next invocation in this process can skip a guaranteed-miss load.
      // Only a storage-backed snapshot (not an in-process parked copy) proves
      // a run has reached the storage threshold.
      noteSnapshotThresholdProgress(
        runId,
        preloadedSnapshot?.source !== 'storage' &&
          (!existingSnapshot || restoredFromParked) &&
          restoredEventCount + seenEventIds.size < snapshotThreshold
      );
    }
    // Capture the VM memory for persistent storage and/or the in-process
    // parked LRU cache while the session is still alive. Only the byte
    // capture needs the live session; compression/encryption/upload run
    // post-response via `safeWaitUntil`.
    const positionCursor = logView.logCursor;
    const positionCount = logView.eventsThroughCursor;
    const totalRunEvents = restoredEventCount + seenEventIds.size;
    const shouldSaveToStorage =
      snapshotThreshold > 0 &&
      eventsProcessedSinceSnapshot >= snapshotThreshold;
    // `WORKFLOW_SNAPSHOT_THRESHOLD=0` turns off every VM snapshot restore,
    // the in-process ones included.
    const shouldParkInProcess =
      configuredSnapshotThreshold > 0 &&
      isParkedQuickJSCacheEnabled() &&
      (shouldSaveToStorage ||
        totalRunEvents >= getParkedQuickJSCacheMinEvents());
    if (
      (shouldSaveToStorage || shouldParkInProcess) &&
      result.suspended &&
      !runGone &&
      positionCursor !== null &&
      positionCount !== undefined &&
      logView.bufferedCount === 0 &&
      // A heap that consumed a speculative event only once its write
      // confirmed it there.
      logView.speculativeCount === 0 &&
      // Once oversized, always oversized (linear memory never shrinks):
      // skip BEFORE the capture, which copies the full heap.
      !oversizedSnapshotRuns.has(runId) &&
      // A RAM-only capture must also fit its header. Never latch a cache
      // miss as oversized for storage, which has a separate, larger limit.
      (shouldSaveToStorage ||
        session.linearMemoryBytes + (session.inlineState?.estimatedBytes ?? 0) <
          getParkedQuickJSCacheMaxEntryBytes())
    ) {
      try {
        // Prove a lagging cursor before transferring ownership. A failed
        // proof leaves the VM with this delivery for disposal.
        // Keep the normal capture whenever storage is due, independently of
        // the RAM optimization, including the save's post-response work.
        if (
          !shouldSaveToStorage &&
          allowLive &&
          session.parkLive &&
          session.resumeLive &&
          logView.tracking &&
          logView.fedThroughSlot !== undefined
        ) {
          const position =
            positionCount === logView.fedThroughSlot - FIRST_EVENT_SLOT + 1
              ? { eventsCursor: positionCursor, eventCount: positionCount }
              : await positionCoveringHeap(world, runId, {
                  eventsCursor: positionCursor,
                  eventsThroughCursor: positionCount,
                  slotTracked: true,
                  neverMarked: false,
                  fedThroughSlot: logView.fedThroughSlot,
                });
          if (
            position &&
            position.eventCount ===
              logView.fedThroughSlot - FIRST_EVENT_SLOT + 1
          )
            liveCandidate = {
              data: {
                session,
                byteLength: session.linearMemoryBytes,
                workflowCode: workflowCodeForVM,
                deploymentId: workflowRun.deploymentId,
              },
              metadata: {
                ...session.parkLive(),
                ...position,
                createdAt: new Date(),
                formatVersion: SNAPSHOT_FORMAT_VERSION,
              },
              cachedAtMs: Date.now(),
              eventsSincePersisted: eventsProcessedSinceSnapshot,
              retryExhaustionScan: retryExhaustionScan
                ? scanRetryExhaustions(fedEvents, retryExhaustionScan)
                : undefined,
            };
        } else {
          capturedSnapshot = {
            ...session.snapshot(),
            eventsCursor: positionCursor,
            eventsThroughCursor: positionCount,
            // Walking the heap only serves storage telemetry.
            heapBytes: shouldSaveToStorage ? liveHeapBytes(session) : undefined,
            slotTracked: logView.tracking,
            neverMarked: neverAllowsSpeculativeDecisions(
              workflowRun.executionContext as
                | Record<string, unknown>
                | undefined
            ),
            fedThroughSlot: logView.fedThroughSlot,
          };
          capturedForStorage = shouldSaveToStorage;
          capturedForParkedCache =
            shouldParkInProcess &&
            capturedSnapshot.data.byteLength <=
              getParkedQuickJSCacheMaxEntryBytes();
          if (capturedSnapshot.data.byteLength > MAX_SNAPSHOT_PLAINTEXT_BYTES) {
            // A heap this large costs more to store/decompress than the
            // replay it saves — skip the save (full replay remains correct)
            // and make the skip visible. Latch so later suspensions of
            // this run skip the capture itself.
            latchOversizedSnapshotRun(runId);
            if (!existingSnapshot) forgetRunAtSnapshotThreshold(runId);
            runtimeLogger.warn(
              'QuickJS runtime: snapshot exceeds the size ceiling, skipping persist for the rest of this run',
              {
                workflowRunId: runId,
                plaintextBytes: capturedSnapshot.data.byteLength,
                maxBytes: MAX_SNAPSHOT_PLAINTEXT_BYTES,
              }
            );
            capturedSnapshot = undefined;
            capturedForStorage = false;
            capturedForParkedCache = false;
          }
        }
      } catch (err) {
        runtimeLogger.warn('QuickJS runtime: snapshot capture failed', {
          workflowRunId: runId,
          message: (err as Error)?.message,
        });
      }
    }
  } finally {
    // Every exit, a throw included, lets running inline bodies settle and
    // stops the live feed before the VM goes away; otherwise the feed keeps
    // polling and holds its subscription for as long as the process lives.
    // A finished run's still-running bodies settle after its terminal event
    // (see above), and the VM goes away once they have.
    if (deferInlineDrain) {
      const vm = session;
      afterTerminal.drain = drainInline().finally(() => vm.dispose());
    } else {
      let transferred = false;
      try {
        await drainInline();
        if (liveCandidate)
          transferred = setParkedQuickJSSnapshot(world, runId, liveCandidate);
      } finally {
        if (!transferred) session.dispose();
      }
    }
    if (runAheadDepth > 0) writer.onAccepted = previousOnAccepted;
  }

  const buildSnapshotMetadata = (
    snapshot: NonNullable<typeof capturedSnapshot>,
    eventsCursor: string,
    eventCount: number,
    createdAt: Date
  ): SnapshotMetadata => ({
    eventsCursor,
    createdAt,
    eventCount,
    rngDraws: snapshot.rngDraws,
    lastUlid: snapshot.lastUlid,
    serdeRootPtr: snapshot.serdeRootPtr,
    clockMs: snapshot.clockMs,
    engineVersion: snapshot.engineVersion,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    ...(snapshot.heapBytes !== undefined
      ? { heapBytes: snapshot.heapBytes }
      : {}),
  });

  // Park in process memory synchronously whenever the captured cursor already
  // covers every event in the heap (closing the post-response save window and
  // accelerating warm resumes below `WORKFLOW_SNAPSHOT_THRESHOLD`). When the
  // cursor lags the heap on a speculative-decisions run, prove the cursor off
  // the response path via `positionCoveringHeap` before parking.
  let parkedSynchronously = false;
  const parkedInlineState = session.inlineState;
  // A heap this delivery also hands to persistent storage starts the count
  // over; otherwise the next restore from RAM keeps counting from here.
  const parkedEventsSincePersisted =
    capturedForStorage && snapshotsStorage ? 0 : eventsProcessedSinceSnapshot;
  // The events fed since the last turn are in the heap too.
  const parkedRetryExhaustionScan =
    capturedForParkedCache && retryExhaustionScan
      ? scanRetryExhaustions(fedEvents, retryExhaustionScan)
      : undefined;
  if (capturedSnapshot && capturedForParkedCache) {
    const cursorCoversHeapSync =
      !capturedSnapshot.slotTracked ||
      capturedSnapshot.neverMarked ||
      capturedSnapshot.fedThroughSlot === undefined ||
      capturedSnapshot.eventsThroughCursor ===
        capturedSnapshot.fedThroughSlot - FIRST_EVENT_SLOT + 1;
    if (cursorCoversHeapSync) {
      const metadata = buildSnapshotMetadata(
        capturedSnapshot,
        capturedSnapshot.eventsCursor,
        capturedSnapshot.eventsThroughCursor,
        new Date()
      );
      setParkedQuickJSSnapshot(world, runId, {
        inlineState: parkedInlineState,
        data: capturedSnapshot.data,
        metadata,
        cachedAtMs: Date.now(),
        eventsSincePersisted: parkedEventsSincePersisted,
        retryExhaustionScan: parkedRetryExhaustionScan,
      });
      parkedSynchronously = true;
    }
  }

  if (capturedSnapshot && capturedForStorage && snapshotsStorage) {
    // Persist: seal (frame with the restore-relevant metadata) →
    // compress (QuickJS heaps compress ~4x) → encrypt → save. Failures
    // are non-fatal — the run still makes progress via full replay; the
    // next qualifying suspension retries. Moved off the response path via
    // waitUntil: only the byte capture needed the live session; the
    // pipeline runs post-response so a multi-MB heap doesn't delay the
    // next step's pickup. (The capture above is skipped when the log
    // position isn't exact yet; the next qualifying suspension retries.)
    const snapshot = capturedSnapshot;
    const alsoPark = capturedForParkedCache && !parkedSynchronously;
    const createdAt = new Date();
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
        const position = await positionCoveringHeap(world, runId, snapshot);
        if (!position) {
          wfdiag('snapshot_position_unproven', {
            eventsCursor: snapshot.eventsCursor,
            fedThroughSlot: snapshot.fedThroughSlot ?? null,
          });
          return;
        }
        const metadata = buildSnapshotMetadata(
          snapshot,
          position.eventsCursor,
          position.eventCount,
          createdAt
        );
        if (alsoPark) {
          setParkedQuickJSSnapshot(world, runId, {
            inlineState: parkedInlineState,
            data: snapshot.data,
            metadata,
            cachedAtMs: Date.now(),
            eventsSincePersisted: parkedEventsSincePersisted,
            retryExhaustionScan: parkedRetryExhaustionScan,
          });
        }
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
        if (finished) {
          deleteParkedQuickJSSnapshot(world, runId);
          await snapshotsStorage.delete(runId);
        }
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
          eventsCursor: metadata.eventsCursor,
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
  } else if (
    capturedSnapshot &&
    capturedForParkedCache &&
    !parkedSynchronously
  ) {
    // Below the persistent-storage threshold, but the read cursor lagged the
    // heap on a speculative-decisions run: prove the cursor off the response
    // path before parking in RAM.
    const snapshot = capturedSnapshot;
    const createdAt = new Date();
    safeWaitUntil(
      (async () => {
        await new Promise((resolve) => setImmediate(resolve));
        const position = await positionCoveringHeap(world, runId, snapshot);
        if (!position) return;
        const metadata = buildSnapshotMetadata(
          snapshot,
          position.eventsCursor,
          position.eventCount,
          createdAt
        );
        setParkedQuickJSSnapshot(world, runId, {
          inlineState: parkedInlineState,
          data: snapshot.data,
          metadata,
          cachedAtMs: Date.now(),
          eventsSincePersisted: parkedEventsSincePersisted,
          retryExhaustionScan: parkedRetryExhaustionScan,
        });
      })(),
      (err) => {
        runtimeLogger.debug(
          'QuickJS runtime: parked snapshot position failed',
          {
            workflowRunId: runId,
            message: (err as Error)?.message,
          }
        );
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
    deleteParkedQuickJSSnapshot(world, runId);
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
          eventSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          stampCreations: true,
          world,
          runId,
          workflowRun,
          encryptionKey,
          namespace,
          nextTraceCarrier,
          // Plain create: the run is ending, nothing replays its log, so a
          // page handed back here would be read by no one.
          createEvent: terminalCreateEvent,
          skipStepCreation: new Set([
            ...inlineCreatedStepIds,
            ...queuedStepIds,
            ...executedStepIds,
          ]),
          writtenOpIds,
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
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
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

    // A step whose creation the World answered 409 has no message from this
    // invocation. Before any of the exits below hands the run on, read the
    // creations once more, from where the view ended when the first of them
    // was refused (the feed may have passed a creation since, with no pass
    // after it): a step that exists gets its message now, since
    // the first delivery of a fresh message never sends one for a step
    // already created, and one that still has none is created by the next
    // delivery, which every exit below (or the requeue after them) brings.
    let conflictedStillUncreated = false;
    const conflictedAtExit = openConflictedSteps();
    if (conflictedAtExit.length > 0) {
      let creations: Map<string, Event>;
      try {
        creations = await readStepCreations(conflictedAtExit, conflictedSince);
      } catch (error) {
        // Unknown whether the steps exist. A handoff continuation is not its
        // message's first delivery, so it re-sends every step that has a
        // creation and no start (`stepsToReenqueue`) and creates the rest.
        if (throttledReplaySeconds !== undefined) {
          throw error;
        }
        writer.noteWorldError(error);
        creations = new Map();
      }
      await Promise.all(
        conflictedAtExit.map(async (step) => {
          const creation = creations.get(step.correlationId);
          if (creation === undefined) {
            conflictedStillUncreated = true;
            return;
          }
          queuedStepIds.add(step.correlationId);
          await queueStepMessage({
            world,
            workflowRun,
            step,
            namespace,
            nextTraceCarrier,
            onSent: params.onStepMessageSent,
            stepCreatedEventId: creation.eventId,
            stepCreatedAt: new Date(creation.createdAt),
            wfdiag,
          });
        })
      );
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
        },
        {
          specVersion: workflowRun.specVersion,
          delaySeconds: throttledReplaySeconds,
        }
      );
      return;
    }

    // Exit requeues continue the run in a fresh delivery, never a
    // `{ timeoutSeconds }` visibility-redelivery of the current message,
    // which would count as a failed attempt. Where the World hands off
    // (`continueInNextDelivery`), the same message is redelivered without
    // counting one: its redelivery has `deliveryCount` above 1, so turbo
    // stays off, and a spec-9 message carries no legacy `hookInput` whose
    // re-ensure could ack it away.
    const requeueImmediately = params.continueInNextDelivery;

    if (deadlineReached) {
      // The loop stopped at the invocation's inline deadline: continue in
      // the next delivery, which gets a fresh inline window.
      runtimeLogger.info(
        'Invocation deadline reached, handing the run to the next delivery',
        { workflowRunId: runId, inlineStepsExecuted }
      );
      wfdiag('exit_suspended', { action: 'deadline_handoff' });
      await requeueImmediately();
      return;
    }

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
    const exitSweep: {
      correlationId: string;
      resumeAtMs: number;
      seconds: number;
    }[] = [];
    let hasElapsedWait = false;
    // Whether the run waits on a lock call: no delivery of such a run is a
    // no-op (see `waitsOnLock` in consumed-position.ts).
    let waitsOnLock = false;
    for (const op of pendingOperations) {
      if (op.type === 'rate') {
        // A rate limit call waiting for its slot: an elapsed one is
        // acquired by the next invocation's pass over the log.
        const timer = timerOf(op);
        if (timer === undefined) continue;
        if (timer.resumeAtMs - Date.now() <= 0) {
          hasElapsedWait = true;
        } else {
          exitSweep.push({
            correlationId: timer.correlationId,
            resumeAtMs: timer.resumeAtMs,
            seconds: timerSeconds('rate', timer.resumeAtMs),
          });
        }
        continue;
      }
      if (op.type === 'lock') {
        // A lock call waiting for a slot: one this delivery still owes a
        // claim (a handoff its own write made, or its retry time came) is
        // asked for by the next invocation's pass over the log.
        const timer = timerOf(op);
        if (timer === undefined) continue;
        waitsOnLock = true;
        if (lockDue(timer.correlationId)) {
          hasElapsedWait = true;
        } else {
          exitSweep.push({
            correlationId: timer.correlationId,
            resumeAtMs: timer.resumeAtMs,
            seconds: timerSeconds('lock', timer.resumeAtMs),
          });
        }
        continue;
      }
      if (op.type !== 'wait') continue;
      const wait = op as PendingWait;
      const resumeAtMs = new Date(wait.resumeAt).getTime();
      const resumeMs = resumeAtMs - Date.now();
      if (resumeMs <= 0) {
        hasElapsedWait = true;
      } else {
        exitSweep.push({
          correlationId: wait.correlationId,
          resumeAtMs,
          seconds: Math.max(1, Math.ceil(resumeMs / 1000)),
        });
      }
    }

    if (hasElapsedWait) {
      wfdiag('exit_suspended', { action: 'wait_elapsed_requeue' });
      await requeueImmediately();
      return;
    }

    if (conflictedStillUncreated) {
      // A fresh delivery creates the steps the World never wrote.
      wfdiag('exit_suspended', { action: 'conflicted_step_requeue' });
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

    // Record the consumed slot after all writes and timer sends for this
    // clean suspension have committed, so a duplicate wake or leftover
    // completed-wait timer with nothing new can exit after one tail read
    // (same contract as node:vm in `delivery.ts`).
    //
    // The slot is the highest one fed to the VM, never the highest known or
    // the log's maximum: feeding is gap-free, so every event at or below it
    // reached the VM, and any event above it (one that landed after the VM's
    // last feed, its wake possibly coalesced into this delivery) leaves the
    // tail above the recorded slot, so its wake replays. That is why this
    // engine needs no re-read for late events before recording, unlike the
    // node:vm suspend. An unconfirmed speculative event is fed but may still
    // be displaced, so a delivery holding one records nothing.
    const recordCleanSuspensionPosition = (): void => {
      const slot = logView.fedThroughSlot;
      if (
        !logView.tracking ||
        slot === undefined ||
        logView.behind ||
        logView.bufferedCount > 0 ||
        logView.speculativeCount > 0 ||
        writer.isSuperseded
      ) {
        return;
      }
      if (runEndSeen) {
        recordTerminalRun(world, runId);
        return;
      }
      let nextTimerAtMs: number | undefined;
      for (const wait of exitSweep) {
        // A waiting lock call with no retry time has no timer (`Infinity`).
        if (!Number.isFinite(wait.resumeAtMs)) continue;
        if (nextTimerAtMs === undefined || wait.resumeAtMs < nextTimerAtMs) {
          nextTimerAtMs = wait.resumeAtMs;
        }
      }
      recordConsumedPosition(world, runId, {
        slot,
        ...(nextTimerAtMs !== undefined ? { nextTimerAtMs } : {}),
        ...(waitsOnLock && { waitsOnLock: true as const }),
      });
    };

    // On a delivery that may hold a timer the queue coalesced into it a
    // little before its wait was due (`armsNearDueWaits`), every wait due
    // within the near-due window gets a timer whatever chain it is in (see
    // `getNearDueWaitWindowSeconds`), keyed so that the re-arms of one wait
    // within a second are one message. The first delivery of a message
    // (a wake that brought nothing new included) holds none.
    await armNearDueWaitTimers(exitSweep);

    if (
      exitSweep.some(
        (wait) =>
          !scheduledWaitContinuations.has(wait.correlationId) &&
          armsWaitTimer(wait.correlationId)
      )
    ) {
      // Delayed continuations for the soonest pending wait of each chain
      // this delivery owns that the loop has not already scheduled. A wait
      // longer than one queue delay is reached in hops (see
      // `waitTimerMessage`).
      wfdiag('exit_suspended', {
        action: 'schedule_wait_timeout',
        waits: exitSweep.length,
      });
      await armWaitTimers(exitSweep);
      recordCleanSuspensionPosition();
      return;
    }

    recordCleanSuspensionPosition();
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
          eventSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          stampCreations: true,
          world,
          runId,
          workflowRun,
          encryptionKey,
          namespace,
          nextTraceCarrier,
          createEvent: terminalCreateEvent,
          skipStepCreation: new Set([
            ...inlineCreatedStepIds,
            ...queuedStepIds,
            ...executedStepIds,
          ]),
          writtenOpIds,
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
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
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
