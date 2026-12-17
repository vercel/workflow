/**
 * The spec 9 (single-orchestrator) delivery: one writer per run, enforced by
 * the World's in-band fence. See `../delivery.ts`.
 *
 * `./README.md` is the spec 9 reference: the model, the World contract,
 * lifecycles, edge cases and the decisions behind them. Read it before
 * changing spec 9 behaviour, and update it in the same change.
 */
import assert from 'node:assert/strict';
import { types } from 'node:util';
import {
  CorruptedEventLogError,
  EntityConflictError,
  FatalError,
  HookNotFoundError,
  isRunAlreadyStartedError,
  MaxEventsExceededError,
  ReplayDivergenceError,
  RUN_ERROR_CODES,
  RunExpiredError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowRuntimeError,
  WorkflowWorldError,
} from '@workflow/errors';
import { once, timerDelayMs } from '@workflow/utils';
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
  IN_BAND_SEQ_AT_RUN_CREATION,
  isRunCreationEvent,
  isSealedNoopEvent,
  isTerminalWorkflowRunStatus,
  type RunInput,
  type SerializedData,
  SNAPSHOT_FORMAT_VERSION,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_COMPRESSION,
  slotToEventId,
  type WorkflowInvokePayload,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@workflow/world';
import { decodeTime } from 'ulid';
import {
  classifyRunError,
  isRetryableWorldError,
  isWorldContractError,
} from '../../classify-error.js';
import type { WorkflowSuspension } from '../../global.js';
import { runtimeLogger } from '../../logger.js';
import { getStepFunction } from '../../private.js';
import { ReplayPayloadCache } from '../../replay-payload-cache.js';
import { GUEST_CODE_EXECUTION_SAMPLE_LIMIT } from '../../serialization/hardened.js';
import { dehydrateRunError, type PayloadKey } from '../../serialization.js';
import { setErrorStack } from '../../set-error-stack.js';
import { remapErrorStack } from '../../source-map.js';
import * as Attribute from '../../telemetry/semantic-conventions.js';
import { bindActiveTraceContext } from '../../telemetry.js';
import {
  dehydrateOrPlainCopy,
  formatErrorCauseChain,
  getErrorMessage,
  getErrorName,
  getErrorStack,
  normalizeSyncError,
  normalizeUnknownError,
} from '../../types.js';
import { buildWorkflowSuspensionMessage } from '../../util.js';
import {
  compileDynamicWorkflowBundle,
  compileWorkflowBundle,
  replayWorkflow,
  resumeWorkflow,
  type WorkflowResumeResult,
  type WorkflowSession,
  type WorkflowSessionRebase,
} from '../../workflow.js';
import { afterRunCompleted, afterRunFailed } from '../after-terminal-write.js';
import { getComputeInstanceId } from '../compute-instance.js';
import {
  allowsSpeculativeDecisions,
  DEFAULT_STEP_MAX_RETRIES,
  getMaxInlineSteps,
  getReplayDivergenceMaxRetries,
  getRunAheadDepth,
  getRunAheadWaitWindowEndMs,
  IN_BAND_WRITE_RESEND_WINDOW_MS,
  isOptimisticInlineStartExplicitlyDisabled,
  isTurboEnabled,
  isTurboFirstDeliveryAgeAdmitted,
  MAX_BATCH_EVENTS,
  MAX_IN_BAND_CREATION_BATCH_BYTES,
  MAX_RUN_AHEAD_RESTARTS,
} from '../constants.js';
import {
  clampMaxEvents,
  type DeliveryResult,
  getMaxInlineDurationMs,
  getRetentionDecision,
  getWorkflowSetupErrorCode,
  handOffToRunOrchestrator,
  hasRecordedTerminalRunEvent,
  type Orchestrator,
  type ResolvedWorkflowCode,
  recordFatalRunError,
  resolveWorkflowCodeForRun,
  serializationBlockerLogMetadata,
  type WorkflowDelivery,
} from '../delivery.js';
import {
  type DeploymentAffinityOutcome,
  guardDeploymentAffinity,
  type ReenqueueArgs,
} from '../deployment-guard.js';
import { readDynamicWorkflowMetadata } from '../dynamic-workflow.js';
import { maybeWarnApproachingEventLimit } from '../event-limit-warning.js';
import {
  type EventCreator,
  getWorkflowQueueName,
  isQueueSendFailure,
  type LoadedEventLog,
  loadWorkflowRunEvents,
  maxEventSlot,
  queueMessage,
  REPLAY_RESOLVE_DATA,
  resolveRunEncryptionKey,
  rootRunIdFrom,
  type SlotSnapshotParams,
  settleEventSlotGap,
  shouldRetryWithoutEventCursor,
  slotSnapshotParams,
} from '../helpers.js';
import { armLockTick, worldRunsLockTicks } from '../lock-tick.js';
import { isLockRefusal, publishLockHandoffWakes } from '../lock-wake.js';
import {
  type NodeContinuation,
  NodeContinuationRejected,
  nodeContinuationStore,
} from '../node-continuation.js';
import { observeOutOfBandWriters } from '../out-of-band-observation.js';
import { QuickJSAssetError } from '../quickjs-asset-error.js';
import {
  forgetRunAtSnapshotThreshold,
  tick,
} from '../quickjs-delivery-shared.js';
import { getCompactQuickJSEngine } from '../quickjs-precompiled.js';
import {
  checkSnapshotMetadataBounds,
  openSnapshot,
  SnapshotRejectedError,
} from '../quickjs-snapshot-codec.js';
import { warnOnce } from '../quickjs-snapshot-warnings.js';
import { maybeWarnRepeatedSteps } from '../repeated-step-warning.js';
import { handleReplayBudgetExhausted } from '../replay-budget.js';
import {
  ReplayRecoveryReporter,
  reportedDivergenceEventIds,
} from '../replay-recovery-reporter.js';
import { resumeTimingForMessage } from '../resume-latency.js';
import { maybeWarnRepeatedRetryExhaustion } from '../retry-exhaustion-warning.js';
import { runIdCreatedAt } from '../run-id-time.js';
import { resolveRunStartHook } from '../start-hook-binding.js';
import {
  ackRefusedStartHookCandidate,
  admitsTurboStart,
  recordAcceptedStartHookCandidate,
} from '../start-hook-delivery.js';
import { computeStepLatencyTracking } from '../step-latency.js';
import {
  getSnapshotThresholdForHandler,
  isSnapshotThresholdConfigured,
  isUnencryptedSnapshottingAllowed,
  useQuickJSVm,
} from '../vm-mode.js';
import { getNearDueWaitWindowSeconds } from '../wait-continuation.js';
import { waitUntil } from '../wait-until.js';
import { consumeOwnResolvingWrite } from './consume-after-commit.js';
import {
  forgetConsumedPosition,
  isAboveConsumedPosition,
  isCompletedWaitTimer,
  isNoopDelivery,
  isTerminalRun,
  mayBeNoopDelivery,
  recordCompletedWait,
  recordConsumedPosition,
  recordTerminalRun,
} from './consumed-position.js';
import { createConsumptionOrderer } from './consumption-order.js';
import {
  chainTimersBeforeCompletion,
  invocationResends,
  ownedWaitChains,
  passesResendGate,
  schedulesWaitTimer,
  stepsToReenqueue,
  waitCreatorMessageId,
  waitTimersToArm,
  withRetryCreator,
} from './creator-rules.js';
import {
  getInlineStepDeadlineMarginMs,
  mayStartInlineStep,
} from './deadline.js';
import {
  clearFenceRefusals,
  FENCE_REFUSAL_REDELIVERY_SECONDS,
  noteFenceRefusal,
  warnsOnFenceRefusal,
} from './fence-refusals.js';
import {
  InBandWriter,
  newWorldErrorStats,
  OrchestratorSupersededError,
  RESILIENT_START_SNAPSHOT,
  requireLoadSnapshot,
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
import { EventLogIndex } from './log-index.js';
import {
  analyzeLogSteps,
  dueWaits,
  externalWorkOf,
  type InlineStepSpec,
  nextTimerAt,
  type OpenWait,
  openWaits,
  type StepMessageSpec,
  stepCreationOf,
} from './log-state.js';
import {
  deleteParkedQuickJSSnapshot,
  getParkedQuickJSSnapshot,
} from './quickjs-parked-cache.js';
import {
  getOrchestratorReadTimeoutMs,
  readWithDeadline,
} from './read-deadline.js';
import {
  admitBelowSpeculation,
  disableRunAheadFor,
  disableRunAheadLiveOrderFor,
  isRunAheadDisabledFor,
  isRunAheadLiveOrderDisabledFor,
  type RunAheadContext,
  RunAheadStopError,
  runAheadContextFor,
  runAheadHazard,
} from './run-ahead.js';
import {
  loadSnapshotTail,
  type PreloadedQuickJSSnapshot,
  type ProbedQuickJSSnapshot,
  shouldProbeSnapshotBeforeFullLoad,
  validateSnapshotTail,
} from './snapshot-tail.js';
import {
  committedBelowPrediction,
  displacesSpeculation,
  foldReadEvents,
  settledOutcomeFold,
  speculativeSlotFor,
} from './speculative-placement.js';
import { lockLostAtRetry } from './step-delivery.js';
import {
  BatchStartReports,
  executeStep,
  mayRunBeforeItsStart,
} from './step-executor.js';
import { handleStepMessage } from './step-handler.js';
import {
  sendStepDispatchMessages,
  stepDispatchMessage,
} from './step-message.js';
import {
  retryOutlivesMessage,
  stepMessageRetentionSeconds,
} from './step-retention.js';
import { runStepSingleFlight } from './step-single-flight.js';
import {
  type CreatedStep,
  creationBatchBytes,
  planStepsAndWaits,
  type StartedInBatch,
} from './step-wait-creation.js';
import { handleSuspension, pendingQueueDrain } from './suspension-handler.js';
import {
  createWaitTimerSender,
  lockTimerAtMs,
  waitTimerDelaySeconds,
  waitTimerMessage,
} from './wait-timer.js';

/**
 * Apply the optional client-side event-limit override.
 * `WORKFLOW_MAX_EVENTS_OVERRIDE`, when set to a positive integer, clamps the
 * server-supplied per-run event ceiling to a smaller value so enforcement can
 * be exercised without a server-side change. Clamp-down only: it never raises
 * the server's limit, and it takes effect even when the server returns none.
 * Unset ⇒ server value passes through unchanged.
 */
/**
 * `promise`, with a handler attached so a rejection nobody else observes (a
 * step spec that ends up not run) does not surface as unhandled. Whoever
 * awaits it still sees the rejection.
 */
function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/**
 * The `run_created` a turbo delivery holds without loading the log: what
 * `start()` wrote at the first position, rebuilt from the run input the
 * message carries. Replay consumes `run_created` structurally, so only its
 * identity and creation data matter.
 */
function turboRunCreatedEvent(runId: string, input: RunInput): Event {
  return {
    eventId: slotToEventId(FIRST_EVENT_SLOT),
    runId,
    eventType: 'run_created',
    specVersion: input.specVersion ?? SPEC_VERSION_SINGLE_ORCHESTRATOR,
    createdAt: new Date(runIdCreatedAt(runId) ?? Date.now()),
    eventData: {
      deploymentId: input.deploymentId,
      workflowName: input.workflowName,
      input: input.input,
      ...(input.executionContext
        ? { executionContext: input.executionContext }
        : {}),
      ...(input.attributes ? { attributes: input.attributes } : {}),
    },
  } as Event;
}

/** The executor's view of a `step_started` a creation batch committed. */
function startedFromBatch(
  started: StartedInBatch | undefined
): InlineStepSpec['started'] {
  return started
    ? {
        startedAt: new Date(started.event.createdAt),
        postSentAtMs: started.postSentAtMs,
        completedAtMs: started.completedAtMs,
      }
    : undefined;
}

/**
 * Runs one delivery of a spec 9 run's queue message.
 *
 * A delivery that must end before the run's work does (its deadline, a
 * stream flush, the replay budget, a wait or write it cannot read yet)
 * continues the run in a fresh delivery by handing its message off
 * (`{ timeoutSeconds: 0 }`, see `Queue.createQueueHandler`): every World
 * delivers the same message again at once and does not count the handed-off
 * delivery toward `attempt`. A new message would not do on world-vercel: a
 * message the orchestrator sent itself while it holds the run would be
 * coalesced into its own delivery and run again in this same invocation.
 */
export async function runSpec9Delivery(
  delivery: WorkflowDelivery
): Promise<DeliveryResult> {
  const continuation: DeliveryContinuation = {
    handoff: false,
    lockTickArms: [],
  };
  const result = await runDelivery(delivery, continuation);
  // The lock ticks this delivery's lock answers named are armed before it
  // acknowledges, whichever way it ended: a waiting call the World answered
  // without a retry time has no timer of its own, so the tick is what wakes
  // it. A failed arm fails the delivery; its redelivery asks the World again
  // and arms the tick again (one message per tick and grid point).
  await awaitLockTickArms(continuation.lockTickArms);
  // Why the delivery ended early, if it did. The reason's prefix goes on the
  // span (bounded values); the full reason, which can carry an error message,
  // only reaches the debug log.
  if (continuation.exit !== undefined || continuation.handoff) {
    delivery.span?.setAttributes({
      ...(continuation.exit !== undefined
        ? Attribute.WorkflowDeliveryExitReason(
            continuation.exit.split(':', 1)[0] ?? continuation.exit
          )
        : {}),
      ...Attribute.WorkflowDeliveryHandoff(continuation.handoff),
    });
    runtimeLogger.debug('Spec 9 delivery ended early', {
      workflowRunId: delivery.message.runId,
      exit: continuation.exit,
      handoff: continuation.handoff,
      deliveryCount: delivery.metadata.deliveryCount,
      attempt: delivery.metadata.attempt,
      messageId: delivery.metadata.messageId,
      requestId: delivery.requestId,
    });
  }
  // A redelivery the delivery asked for anyway continues the run too.
  return continuation.handoff && result === undefined
    ? { timeoutSeconds: 0 }
    : result;
}

/** The events the per-run ceiling counts: every one but a sealed `noop`. */
function countWorkflowEvents(events: readonly Event[]): number {
  return events.reduce((n, e) => (isSealedNoopEvent(e) ? n : n + 1), 0);
}

/** How a delivery ended, beside its result (see {@link runSpec9Delivery}). */
interface DeliveryContinuation {
  handoff: boolean;
  exit?: string;
  /** The arms of the lock ticks the delivery's lock answers named. */
  lockTickArms: Promise<void>[];
}

/**
 * Waits for every lock tick arm of a delivery, and throws the first failure
 * (`armLockTick` logged it), so the queue delivers the message again.
 */
async function awaitLockTickArms(
  arms: readonly Promise<void>[]
): Promise<void> {
  if (arms.length === 0) return;
  const settled = await Promise.allSettled(arms);
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}

async function runDelivery(
  delivery: WorkflowDelivery,
  continuation: DeliveryContinuation
): Promise<DeliveryResult> {
  const {
    workflowCode,
    namespace,
    metadata,
    world,
    span,
    runLogger,
    workflowName,
    requestId,
    nextTraceCarrier,
    replayBudget,
    prefetchedRun,
    runSpecVersion,
    quickjsBaseline,
    loadAsset,
  } = delivery;
  let { resumeTracking } = delivery;
  const {
    runId,
    stepId: incomingStepId,
    stepName: incomingStepName,
    deploymentMismatchRetryCount,
    runInput,
    hookInput,
    stepInput,
    stepAttempt,
    stepResent,
    stepCreatedEventId,
    stepCreatedAt,
    runContext,
    hookResumeTiming,
    wakeEventId,
    waitContinuation,
    completeWaits,
    recovery,
  } = delivery.message;
  // Waits a `run.wakeUp()` asked this delivery to complete now, whatever
  // their `resumeAt`. Spent on the first pass that sees them.
  const wakeUpWaits = new Set(completeWaits ?? []);
  // Waiting lock calls this delivery asked for their slot already, and the
  // retry time the World answered with: each is asked once per delivery,
  // whatever its backstop (a handoff from another run arrives as a plain
  // wake of this run), then not again before that time. A slot one of this
  // run's own writes handed to it is asked for at once.
  const lockNotBeforeMs = new Map<string, number>();
  const ownLockHandoffs = new Set<string>();
  const lockDue = (wait: OpenWait): boolean => {
    if (ownLockHandoffs.has(wait.correlationId)) return true;
    const notBefore = lockNotBeforeMs.get(wait.correlationId);
    return notBefore === undefined || notBefore <= Date.now();
  };
  // When this delivery next acts on an open wait: a waiting lock call at
  // the retry time the World last answered with (which can be past its
  // `lock_created`'s logged one), or now for a slot one of this run's own
  // writes handed it; any other wait at its logged deadline.
  const waitDueAtMs = (wait: OpenWait): number =>
    wait.kind !== 'lock'
      ? wait.resumeAtMs
      : ownLockHandoffs.has(wait.correlationId)
        ? Date.now()
        : (lockNotBeforeMs.get(wait.correlationId) ?? wait.resumeAtMs);
  // Wakes owed to the runs this delivery's writes handed lock slots to.
  const pendingLockWakes = new Set<Promise<unknown>>();
  // The creator identity this delivery holds: its message's id, and that
  // message's delivery count in attempts, which leave out handed-off
  // deliveries. A delivery after a handoff continues the run the way a new
  // message would; a redelivery after a crash (or a rejected delivery)
  // counts above 1 and may re-send what an earlier delivery of the same
  // message created and never got out (see `creator-rules.ts`).
  const creatorMessageId = metadata.messageId;
  const creatorDeliveryCount =
    metadata.deliveryCount === undefined
      ? undefined
      : Math.min(metadata.deliveryCount, metadata.attempt);
  // Whether this delivery may hold an orchestrator message the queue
  // coalesced into it: any delivery but its message's first (a coalesced
  // re-run counts above 1, and so does a handoff or redelivery, which may
  // follow one). Only such a delivery arms near-due waits of chains it does
  // not own (`armNearDueTimers`): a coalesced timer never reaches the first
  // run of the delivery that absorbs it.
  const mayHoldCoalescedTimer = metadata.deliveryCount !== 1;
  // A delivery of a message the World sent after it lost its queue
  // (world-local after a restart): the run's step messages and timers died
  // with it.
  const recoveryDelivery = recovery === true && !incomingStepId;
  // Background steps with no message are re-sent by any delivery that is
  // not its message's first, counted in deliveries (handoffs and coalesced
  // re-runs included), once per invocation (see `stepsToReenqueue`).
  // Opened later by a replayed first delivery (see `noteReplayedFirstDelivery`),
  // with `resendDeliveryCount` cleared to match.
  let resendGate = passesResendGate({
    deliveryCount: metadata.deliveryCount,
    recovery: recoveryDelivery,
  });
  let resendDeliveryCount = metadata.deliveryCount;
  const resends = invocationResends({
    runId,
    messageId: creatorMessageId,
    invocationStartedAt: metadata.invocationStartedAt,
  });
  /** What this delivery re-sent and left alone, for its span. */
  const resendCounts = { sent: 0, tooOld: 0 };
  const reportResends = () =>
    span?.setAttributes({
      ...Attribute.WorkflowReenqueueCount(resendCounts.sent),
      ...Attribute.WorkflowReenqueueSkippedTooOld(resendCounts.tooOld),
      ...(recoveryDelivery ? Attribute.WorkflowReenqueueRecovery(true) : {}),
    });
  /**
   * The steps of `events` whose message this delivery sends again (see
   * `stepsToReenqueue`): none unless it passes the gate, and none its
   * invocation already re-sent or found too old.
   */
  const stepResends = (events: readonly Event[]): Set<string> => {
    if (!resendGate) return new Set();
    const decided = stepsToReenqueue({
      events,
      deliveryCount: resendDeliveryCount,
      nowMs: Date.now(),
      recovery: recoveryDelivery,
      exclude: {
        has: (id) => resends.sent.has(id) || resends.tooOld.has(id),
      },
    });
    for (const id of decided.tooOld) resends.tooOld.add(id);
    resendCounts.tooOld += decided.tooOld.length;
    if (decided.tooOld.length > 0) {
      runtimeLogger.info(
        'Not re-sending step messages whose last send is past the re-send age bound',
        {
          workflowRunId: runId,
          correlationIds: decided.tooOld.slice(0, 10),
          count: decided.tooOld.length,
        }
      );
    }
    resends.swept = true;
    reportResends();
    return new Set(decided.resend);
  };
  /** Records that this delivery is sending `correlationId`'s message again. */
  const noteResent = (correlationId: string): void => {
    resends.sent.add(correlationId);
    resendCounts.sent++;
    reportResends();
  };

  // The inline deadline is measured from the start of the function
  // invocation, which every coalesced re-run of this delivery shares
  // (`metadata.invocationStartedAt`), so a late re-run hands off on time.
  const invocationStartTime = metadata.invocationStartedAt ?? Date.now();
  const noInlineReplayAfterMs = await getMaxInlineDurationMs(
    world,
    invocationStartTime
  );
  // An in-band write is sent again after a retryable World error only while
  // the invocation has time left to end the delivery once it gives up.
  const runtimeDeadlineMs = (await world.getRuntimeDeadline?.())?.getTime();
  const writeResendDeadlineMs =
    runtimeDeadlineMs === undefined || Number.isNaN(runtimeDeadlineMs)
      ? undefined
      : runtimeDeadlineMs - getInlineStepDeadlineMarginMs();
  let loopIteration = 0;
  // Hooks whose force-claim victim wake this invocation has
  // already sent (its own forced creations, and the replay's
  // republishes), so each suspension of the loop below does
  // not send them again. See `forcedCreationsOwingWake`.
  const forceClaimVictimWakes = new Set<string>();
  // Replay divergences this delivery recovered from in place (see
  // `recordDivergence`), oldest first. The delivery cap bounds them across
  // crashes and redeliveries.
  const divergences: string[] = [];
  // Inert until a divergence is recovered: then the first natural write of
  // a replay that got past it reports the count.
  let replayRecoveryReporter = ReplayRecoveryReporter.inert();
  // Restarts in place after run-ahead stopped this delivery (see
  // `MAX_RUN_AHEAD_RESTARTS`). Run-ahead stays off after the first.
  let runAheadRestarts = 0;
  // Whether this delivery already restarted in place after its `run_started`
  // conflicted (see `restartAfterStartConflict`). Once at most.
  let startConflictRestarted = false;
  // Whether a `run_started` this delivery wrote has committed, so a later
  // pass's full load that finds one does not mistake it for a predecessor's
  // (see `noteReplayedFirstDelivery`).
  let ownRunStartedCommitted = false;
  // Whether a start Hook first delivery's `run_started`, written without
  // loading the log, came back as a conflict (see `restartAfterStartConflict`).
  let startHookStartConflict = false;
  // Compilation is useful only for the Node VM. Wait until the
  // run's engine selection is known so QuickJS deliveries never
  // parse and cache an unused node:vm Script. The promise is
  // invocation-scoped and reused by every cold replay;
  // evaluation still waits for a fresh VM context.
  let compiledWorkflowScripts:
    | ReturnType<typeof compileWorkflowBundle>
    | undefined;
  let compiledWorkflowName: string | undefined;
  const startWorkflowCompile = await bindActiveTraceContext(
    (workflow?: Pick<WorkflowRun, 'workflowName' | 'executionContext'>) => {
      if (!workflow || useQuickJSVm(workflow)) return;
      // A dynamic run does not replay the deployment's
      // bundle, and its own code is not available yet (it is
      // encrypted, and resolving it needs the run's key). Skip
      // the warm-up rather than cache scripts the replay must
      // not use: `replayWorkflow` compiles the resolved code
      // itself when no compiled scripts are handed to it.
      if (readDynamicWorkflowMetadata(workflow.executionContext)) {
        return;
      }
      if (compiledWorkflowName !== workflow.workflowName) {
        compiledWorkflowName = workflow.workflowName;
        compiledWorkflowScripts = compileWorkflowBundle(
          workflowCode,
          workflow.workflowName
        );
        // Terminal runs can return without awaiting compilation.
        void compiledWorkflowScripts.catch(() => {});
      }
      return compiledWorkflowScripts;
    }
  );
  const encryptionKey = once(() => {
    const result = resolveRunEncryptionKey(world, runId);
    void result.catch(() => {});
    return result;
  });
  // A cold checkpoint can skip hydrating the prefix altogether. On these
  // deliveries, wait for the checkpoint probe before speculatively preparing
  // payloads from the initial log. Replay can still demand any payload if
  // validation rejects a checkpoint or an unread hook needs a prefix payload.
  let deferReplayPreparation =
    process.env.WORKFLOW_NODE_CONTINUATIONS === '1' &&
    world.experimental_snapshots !== undefined;
  const getContinuationStore = once(async () =>
    process.env.WORKFLOW_NODE_CONTINUATIONS === '1'
      ? nodeContinuationStore(world, runId, await encryptionKey.value)
      : undefined
  );
  let replayPayloadCache: ReplayPayloadCache | undefined;
  const startReplayPayloadCache = (
    workflow?: Pick<WorkflowRun, 'executionContext'>
  ) => {
    if (!workflow || useQuickJSVm(workflow)) return;
    if (!replayPayloadCache) {
      replayPayloadCache = new ReplayPayloadCache(encryptionKey.value);
    }
    return replayPayloadCache;
  };
  const prepareReplayEvent = (event: Event): void => {
    if (isRunCreationEvent(event) && 'eventData' in event && event.eventData) {
      const creation = event.eventData as Pick<
        WorkflowRun,
        'workflowName' | 'executionContext'
      >;
      startReplayPayloadCache(creation);
      startWorkflowCompile(creation);
    }
    if (!deferReplayPreparation) replayPayloadCache?.prepareEvent(event);
  };
  /**
   * What this delivery's own committed writes owe the queue and it has not
   * sent yet: the message of each background step whose `step_created` it
   * committed, and of each inline step whose retry it moved to the
   * background with a committed `step_retrying`, by step. Filled from the
   * writer's accepted events and emptied as the messages go out, so a
   * delivery that ends early (a fence refusal, a run-ahead restart) sends
   * exactly these (see `sendUnsentMessages`).
   */
  const unsentStepMessages = new Map<
    string,
    StepMessageSpec & { retryAfter?: Date }
  >();
  /** Steps whose message this delivery sent. */
  const sentStepMessages = new Set<string>();
  /** The `wait_created` this delivery committed, by wait, until it completes. */
  const ownOpenWaits = new Map<string, Event>();
  /** Each step's creation this delivery committed, by step. */
  const ownCreationEventIds = new Map<string, string>();
  /**
   * For each step, the highest slot of a `step_created` or `step_started`
   * this delivery's writer had accepted: what the step's outcome must be
   * consumed after (see `consumedThroughNow`).
   */
  const ownStepStartSlots = new Map<string, number>();
  /** Waits whose timer message this delivery sent. */
  const timedWaits = new Set<string>();
  /**
   * Waits whose `wait_completed` this delivery committed: their chains are
   * this delivery's to arm (see `ownedWaitChains`). Filled from the writer's
   * accepted events, so the QuickJS engine's completions count too.
   */
  const completedWaits = new Set<string>();
  const noteCommitted = (event: Event): void => {
    // Either engine's terminal write: the run has ended.
    if (
      event.eventType === 'run_completed' ||
      event.eventType === 'run_failed'
    ) {
      recordTerminalRun(world, runId);
    }
    const id = event.correlationId;
    if (!id) return;
    const creation = stepCreationOf(event);
    if (creation && !ownCreationEventIds.has(id)) {
      ownCreationEventIds.set(id, event.eventId);
    }
    if (
      event.eventType === 'step_created' ||
      event.eventType === 'step_started'
    ) {
      const slot = eventIdToSlot(event.eventId);
      if (slot !== null && slot > (ownStepStartSlots.get(id) ?? 0)) {
        ownStepStartSlots.set(id, slot);
      }
    }
    if (event.eventType === 'step_created' && creation && !creation.inline) {
      unsentStepMessages.set(id, {
        correlationId: id,
        stepName: creation.stepName,
        stepCreatedEventId: event.eventId,
        stepCreatedAt: new Date(event.createdAt),
        input: event.eventData.input,
      });
    } else if (event.eventType === 'step_retrying') {
      // An inline step's retry: its next attempt goes to the step's own
      // message (a background step's retry is written by its own message).
      const data = event.eventData as {
        stepName?: string;
        attempt?: number;
        retryAfter?: Date | string;
      };
      if (data.stepName === undefined) return;
      unsentStepMessages.set(id, {
        correlationId: id,
        stepName: data.stepName,
        stepAttempt: (data.attempt ?? 1) + 1,
        ...(data.retryAfter !== undefined
          ? { retryAfter: new Date(data.retryAfter) }
          : {}),
      });
    } else if (
      event.eventType === 'step_completed' ||
      event.eventType === 'step_failed'
    ) {
      // A step with an outcome needs no message.
      unsentStepMessages.delete(id);
    } else if (
      event.eventType === 'wait_created' ||
      // A rate call that has to wait: open like a wait until its
      // `rate_acquired` (see `openWaits`).
      (event.eventType === 'rate_created' &&
        event.eventData.acquireAt !== undefined)
    ) {
      ownOpenWaits.set(id, event);
    } else if (event.eventType === 'lock_created') {
      // A lock call that has to wait: open like a wait until its
      // `lock_acquired` (see `openWaits`). This delivery just heard where
      // it stands, so it doesn't ask again before its retry time, nor at
      // all when the World named none (a handoff's wake, or the World's
      // lock tick, wakes it).
      ownOpenWaits.set(id, event);
      lockNotBeforeMs.set(
        id,
        event.eventData.retryAt !== undefined
          ? new Date(event.eventData.retryAt).getTime()
          : Number.POSITIVE_INFINITY
      );
    } else if (
      event.eventType === 'wait_completed' ||
      event.eventType === 'rate_acquired' ||
      event.eventType === 'lock_acquired'
    ) {
      ownOpenWaits.delete(id);
      completedWaits.add(id);
      recordCompletedWait(world, runId, id);
    } else if (
      event.eventType === 'rate_failed' ||
      event.eventType === 'lock_failed'
    ) {
      ownOpenWaits.delete(id);
    }
  };
  const noteStepMessageSent = (correlationId: string): void => {
    unsentStepMessages.delete(correlationId);
    sentStepMessages.add(correlationId);
  };
  // Every in-band write of this delivery goes through one
  // writer, which marks it in-band, carries the fence count
  // taken from the delivery's full log load, and stops the
  // delivery for good once the World refuses it as
  // superseded. It sends a write again after a retryable
  // World error, holding every later write behind it, and
  // any World error makes a drain due (see `InBandWriter`).
  // A run-ahead restart takes a fresh one.
  const worldErrorStats = newWorldErrorStats();
  const newWriter = (): InBandWriter => {
    const created = new InBandWriter(world, runId, {
      resend: {
        windowMs: IN_BAND_WRITE_RESEND_WINDOW_MS,
        ...(writeResendDeadlineMs !== undefined
          ? { deadlineMs: writeResendDeadlineMs }
          : {}),
      },
      stats: worldErrorStats,
    });
    created.onAccepted = noteCommitted;
    created.onLockHandoffs = (handoffs) => {
      const wake = publishLockHandoffWakes(
        world,
        runId,
        handoffs,
        namespace
      ).then((own) => {
        for (const correlationId of own) ownLockHandoffs.add(correlationId);
      });
      pendingLockWakes.add(wake);
      waitUntil(wake);
      void wake.finally(() => pendingLockWakes.delete(wake));
    };
    // A lock answer named a tick of the World's: arm it on this deployment
    // before the delivery acknowledges (with the handoff wakes). A waiting
    // call the World answered without a `retryAt` has no timer of its own,
    // so the arm is not best effort: a failed one fails the delivery
    // (`awaitLockTickArms` throws it), and the queue delivers it again, which
    // asks the World again and arms again.
    created.onLockTick = (tick, correlationId) => {
      const armed = armLockTick(
        world,
        tick,
        { workflowRunId: runId, correlationId },
        namespace
      );
      // Thrown where the delivery awaits it (`awaitLockTickArms`), never
      // unhandled here.
      armed.catch(() => {});
      continuation.lockTickArms.push(armed);
      waitUntil(armed.catch(() => {}));
    };
    return created;
  };
  let writer = newWriter();
  /**
   * Sends what {@link unsentStepMessages} and the delivery's wait timers
   * still owe. Registered by each orchestrator pass once the run is known.
   */
  let sendUnsentMessages: (() => Promise<void>) | undefined;
  /**
   * Sends the timers a handoff owes (`armCreatedWaitTimers`). Registered
   * with {@link sendUnsentMessages}.
   */
  let sendHandoffTimers: (() => Promise<void>) | undefined;
  // Turbo mode fast-paths the first delivery of the run's
  // first orchestrator message: the one `start()` enqueued,
  // the only one that carries `runInput`, on its first
  // delivery. On it the log holds only `run_created` (or
  // nothing, when `run_created` never landed), and no other
  // orchestrator of the run can exist yet. So it writes
  // `run_started` without waiting for it, replays against an
  // empty log without loading it (the in-band count after the
  // run's creation is known), and starts inline step bodies
  // before their `step_created`/`step_started` commit. A
  // redelivery (a handoff included) has a delivery count above
  // 1 and takes the normal path, which loads the log, and so
  // does a re-run of a delivery whose queue coalesced other
  // messages into it, which the World reports as one too.
  // A restart in place (see `MAX_RUN_AHEAD_RESTARTS`) is not turbo.
  // Never for a `start({ hook })` candidate: its `run_started`
  // may refuse it, and turbo runs inline step bodies before that
  // write returns (see `admitsTurboStart`).
  // The delivery count alone does not prove a first delivery: a platform
  // that re-runs a crashed invocation re-sends the same request, so the
  // replay of a first delivery that already ran the run reports count 1
  // too. A message older than a first delivery can plausibly be is
  // treated as such a replay (see `TURBO_FIRST_DELIVERY_MAX_AGE_MS`); a
  // younger replay is caught by its `run_started` conflict instead (see
  // `restartAfterStartConflict`).
  const firstDeliveryAgeAdmitted = isTurboFirstDeliveryAgeAdmitted(
    metadata.createdAt
  );
  let turbo =
    isTurboEnabled() &&
    runInput !== undefined &&
    admitsTurboStart(runInput) &&
    metadata.attempt === 1 &&
    (metadata.deliveryCount ?? 1) === 1 &&
    firstDeliveryAgeAdmitted &&
    !incomingStepId &&
    !hookInput &&
    !waitContinuation;
  if (
    !firstDeliveryAgeAdmitted &&
    runInput !== undefined &&
    (metadata.deliveryCount ?? 1) === 1
  ) {
    const messageAgeMs =
      metadata.createdAt !== undefined
        ? Date.now() - metadata.createdAt.getTime()
        : undefined;
    // On the span too: debug-gated logs alone would leave the fallback
    // indistinguishable from turbo being off.
    if (messageAgeMs !== undefined) {
      span?.setAttributes(
        Attribute.WorkflowTurboSkippedMessageAgeMs(messageAgeMs)
      );
    }
    runtimeLogger.info(
      'First orchestrator message is older than a first delivery can be; loading the log instead of taking the turbo path',
      { workflowRunId: runId, messageAgeMs, requestId }
    );
  }
  span?.setAttributes(Attribute.WorkflowTurbo(turbo));
  /**
   * The first delivery of a `start({ hook })` candidate's first
   * message, which turbo never takes (see `admitsTurboStart`): it writes
   * `run_started` without loading the log first.
   * A restart in place has written it already, so takes the normal path.
   * `WORKFLOW_TURBO=0` disables it along with turbo, so such a delivery
   * loads first.
   */
  let startHookFirstDelivery =
    isTurboEnabled() &&
    !turbo &&
    runInput?.startHook !== undefined &&
    !prefetchedRun &&
    metadata.attempt === 1 &&
    (metadata.deliveryCount ?? 1) === 1 &&
    // An older message may be a platform's replay of a first delivery that
    // already ran (see `TURBO_FIRST_DELIVERY_MAX_AGE_MS`): load the log.
    firstDeliveryAgeAdmitted &&
    !incomingStepId &&
    !hookInput &&
    !waitContinuation;
  if (startHookFirstDelivery) {
    span?.setAttributes(Attribute.WorkflowStartHookFirstDelivery(true));
  }
  /**
   * Turbo only: settles once the backgrounded `run_started`
   * landed, and rejects with its error if it failed. Every
   * in-band write queues behind `run_started` in `writer`,
   * which stops for good if it fails. Writes made outside the
   * writer (an optimistic step body's stream and attribute
   * writes, an out-of-band `run_failed`) wait on this.
   * `undefined` outside turbo, where `run_started` is awaited.
   */
  let runReadyBarrier: Promise<void> | undefined;
  /** Turbo only: the backgrounded `run_started` write. */
  let turboRunStarted: Promise<EventResult> | undefined;
  /**
   * Turbo only: the backgrounded `run_started`, once it
   * committed and until it joined the log.
   */
  let turboStartLanded: EventResult | undefined;
  /** Turbo only: the backgrounded `run_started` failed. */
  let turboStartFailure: { error: unknown } | undefined;
  /**
   * Whether turbo still starts inline step bodies before
   * their start commits. Ends for the rest of the delivery
   * once a suspension has a hook or a wait; an explicit
   * `WORKFLOW_OPTIMISTIC_INLINE_START=0` keeps it off.
   */
  let turboOptimistic = turbo && !isOptimisticInlineStartExplicitlyDisabled();
  // Orders a write made outside the in-band writer after the
  // backgrounded `run_started`. Swallows its failure: the
  // callers stop the delivery on their own (a guard hand-off
  // or a setup failure). No-op outside turbo.
  const awaitRunReady = async (): Promise<void> => {
    await runReadyBarrier?.catch(() => {});
  };
  // The loaded event log. `undefined` until the delivery's
  // first full load.
  let log: LoadedEventLog | undefined;
  /**
   * What each write reads of the log (its ids, highest slot and whether it
   * has a hole), kept up to date as events are merged so that a write costs
   * O(1) rather than a pass over the log (see `EventLogIndex`). Built again
   * whenever the log is replaced (a full load, a gap settle) or changed
   * outside it (a run-ahead repair removing speculative events).
   */
  let logIndex: EventLogIndex | undefined;
  const indexOf = (events: Event[]): EventLogIndex => {
    if (!logIndex?.covers(events)) logIndex = new EventLogIndex(events);
    return logIndex;
  };
  /**
   * The slot snapshot for a write: how much of the log the
   * decision behind it was made against. Understating is safe
   * (the World reports a wider span), so it is taken from
   * whatever is loaded.
   */
  // A write names only the positions the log holds for sure:
  // never a speculative event's predicted slot, which another
  // writer may have taken. The World then reports whatever
  // took one, which is what a run-ahead repair rebuilds from.
  const slotSnapshot = (): SlotSnapshotParams => {
    if (!log) return {};
    const index = indexOf(log.events);
    const eventCount =
      speculativeSlots.size === 0 && speculativeEvents.size === 0
        ? index.maxSlot()
        : index.maxSlotExcept((event) => {
            if (speculativeEvents.has(event)) return true;
            const slot = eventIdToSlot(event.eventId);
            return slot !== null && speculativeSlots.has(slot);
          });
    return eventCount === undefined ? {} : { eventCount };
  };
  /**
   * The events speculative writes placed in the log at
   * their predicted slots, until their writes confirm them
   * there, or a repair replaces them.
   */
  const speculativeEvents = new Set<Event>();
  /**
   * The responses of speculative writes that settled once a
   * repair was due, which the repair rebuilds the log from.
   */
  const repairWrites: {
    event?: Event;
    events?: Event[];
    hasMore?: boolean;
  }[] = [];
  /**
   * Run-ahead: slots of the speculative step outcomes in the
   * log, handed to the workflow before their writes commit
   * (see `writeOutcomeAhead`). A write never names one as
   * held: it may still turn out to be another writer's.
   */
  const speculativeSlots = new Set<number>();
  /**
   * Run-ahead: a speculative write committed somewhere other
   * than where the workflow consumed it. Benign (only events
   * the boundary's classification calls inert can have pushed
   * it), but the log and the retained VM hold the wrong
   * position for it, so the delivery reloads the log and
   * replays fresh once its speculative writes settle. Writes
   * are not folded into the log meanwhile.
   */
  let runAheadRepair = false;
  /**
   * Every event a run-ahead write placed in the log before
   * its commit, for as long as it is referenced: what tells
   * a speculative copy of an event from its committed one.
   */
  const everSpeculative = new WeakSet<Event>();
  /**
   * The speculative event the log holds under `eventId`
   * while its write is unconfirmed, if any. A handful of
   * events at most (the run-ahead depth).
   */
  const speculativeEventAt = (eventId: string): Event | undefined => {
    for (const event of speculativeEvents) {
      if (event.eventId === eventId) return event;
    }
    return undefined;
  };
  /**
   * Marks a run-ahead repair due because an event committed
   * where another event's speculative copy sits, found in an
   * answer, the live feed or an incremental load (replaced
   * by the orchestrator loop, which counts repairs by cause).
   */
  let noteDisplacedSpeculation = (
    _cause: 'response' | 'feed' | 'read'
  ): void => {
    runAheadRepair = true;
  };
  /**
   * Folds events read outside this delivery's own answers
   * (the live feed, an incremental load) into the log, by
   * the one rule for a log that holds speculative events
   * (`foldReadEvents`): a committed event is never dropped
   * because a speculative copy holds its id. When one was
   * displaced, a repair is due. Returns whether every event
   * was folded: when one was left out, the caller must not
   * move its read position past these events.
   */
  const foldReadIntoLog = (
    events: readonly Event[],
    cause: 'feed' | 'read'
  ): boolean => {
    assert(log, 'The event log is loaded to fold read events');
    const { fold, displaced, complete } = foldReadEvents(
      events,
      speculativeEventAt
    );
    if (displaced) noteDisplacedSpeculation(cause);
    for (const event of fold) prepareReplayEvent(event);
    indexOf(log.events).merge(fold);
    return complete;
  };
  // Set when an accepted write could not be folded into the
  // log without leaving a hole; the next pass reads first.
  let logBehind = false;
  // Slots of this delivery's accepted in-band writes, and the
  // highest slot the latest replay pass consumed. Any other
  // event above that slot reached the log after the VM
  // decided, so the delivery must not suspend past it.
  const ownSlots = new Set<number>();
  let passConsumedSlot = 0;
  /** Orders the loaded log for the workflow, folding in what each pass adds. */
  const orderConsumed = createConsumptionOrderer();
  /**
   * Folds an accepted in-band write into the loaded log: its
   * skipped-slot report, then its own event, in position
   * order. Nothing out-of-band can sit between the two except
   * what the report names, so the log stays a prefix of the
   * run's log, and the next replay needs no read for this
   * delivery's own writes. A truncated or incomplete report
   * is not merged; the gap check before the next replay then
   * reloads.
   */
  const absorbWrite = (result: {
    event?: Event;
    events?: Event[];
    hasMore?: boolean;
  }): void => {
    // Turbo: the backgrounded `run_started` precedes every
    // other write of the delivery, so it joins the log first.
    // Its report carries `run_created`; without the two, every
    // later write would leave a hole below it.
    const landed = turboStartLanded;
    if (landed && landed !== result) {
      turboStartLanded = undefined;
      absorbWrite(landed);
    } else if (landed) {
      turboStartLanded = undefined;
    }
    if (!log || !result.event) return;
    // A repair due rebuilds the log from the writes' own
    // responses, this one's included.
    if (runAheadRepair) {
      repairWrites.push(result);
      return;
    }
    if (result.hasMore) {
      logBehind = true;
      return;
    }
    const own = result.event;
    const report = (result.events ?? []).filter(
      (event) => event.eventId !== own.eventId
    );
    if (
      [own, ...report].some((event) =>
        displacesSpeculation(event, speculativeEventAt)
      )
    ) {
      // A speculative event sits where this write, or
      // something below it, committed. The repair rebuilds
      // the log from the writes' responses, this one's too.
      noteDisplacedSpeculation('response');
      repairWrites.push(result);
      return;
    }
    const below = Math.max(
      indexOf(log.events).maxSlot() ?? 0,
      maxEventSlot(report) ?? 0
    );
    const ownSlot = eventIdToSlot(own.eventId);
    if (ownSlot !== null && ownSlot > below + 1) {
      // Something sits between what this delivery holds and
      // its own write that the World did not report: read it
      // before the next replay rather than leave a hole.
      logBehind = true;
      return;
    }
    if (ownSlot !== null) ownSlots.add(ownSlot);
    // Merged events take the same payload preparation as
    // loaded ones (decryption, decompression); replay reads
    // their payloads through the same cache.
    for (const event of report) prepareReplayEvent(event);
    prepareReplayEvent(own);
    indexOf(log.events).merge([...report, own]);
  };
  /** A write's events, with their payloads prepared for replay. */
  const preparedResult = <R extends EventResult>(result: R): R => {
    for (const event of result.events ?? []) {
      prepareReplayEvent(event);
    }
    if (result.event) prepareReplayEvent(result.event);
    return result;
  };
  /**
   * The in-band writer, folding each accepted write into the log. The log
   * position a caller already named (`createEvent`) is not computed again:
   * that is a scan of the whole log.
   */
  const writeInBand: EventCreator = async (data, params) => {
    const result = await writer.create(
      data,
      params?.eventCount !== undefined
        ? params
        : { ...slotSnapshot(), ...params }
    );
    absorbWrite(result);
    return result;
  };
  const createEvent = async <T extends CreateEventRequest>(
    data: T,
    params?: CreateEventParams
  ) =>
    replayRecoveryReporter.withEventCreate(
      {
        ...slotSnapshot(),
        resolveData: REPLAY_RESOLVE_DATA,
        ...params,
      },
      (p) => writeInBand(data, p)
    );
  /**
   * Number of historical events skipped ahead of `log.events` when this
   * delivery booted from a snapshot/continuation cursor instead of `fullLoad`.
   */
  let deltaBaseCount = 0;
  /**
   * Global event count covered by `log.cursor` (updated on `fullLoad`,
   * `deltaLoad`, and `loadAfter`; local writes via `absorbWrite` do not move
   * it). Used to attach an exact `eventsCursor` to saved Node continuations.
   */
  let cursorEventIndex = 0;
  /**
   * Full load: replaces the log and adopts its fence snapshot. The read and
   * the adoption run in the writer's queue (`exclusive`): an inline body's
   * write in flight beside the read would otherwise be counted by the
   * snapshot and again by its own response. Speculative events with no
   * answer yet outlive the replacement (see below).
   */
  const fullLoad = async (): Promise<LoadedEventLog> => {
    const loaded = await writer.exclusive(async () => {
      const read = await loadWorkflowRunEvents(runId, undefined, {
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        // A run past its ceiling fails on the first `limit` events
        // (the guard in the loop), so the rest are not read.
        eventLimit: clampMaxEvents,
      });
      // Throws a World contract error for a log without a
      // snapshot, except a resilient start's empty one.
      const snapshot = requireLoadSnapshot(runId, read);
      // No write of this delivery is in flight here, so a
      // count other than the writer's own means another
      // orchestrator delivery wrote in-band since this one
      // last read the fence. Speculative writes with no
      // answer yet were decided before that, and their marks
      // place them ahead of events that delivery has already
      // decided from. They keep the fence they were decided
      // under: the World refuses them, and this delivery ends
      // as superseded.
      const fenceMoved =
        speculativeEvents.size > 0 &&
        writer.expectedSeqInBand !== undefined &&
        writer.expectedSeqInBand !== snapshot.seqInBand;
      writer.adoptSnapshot(snapshot, { keepFence: fenceMoved });
      return read;
    });
    deltaBaseCount = 0;
    if (loaded.maxEvents !== undefined) {
      maxEventsLimit = clampMaxEvents(loaded.maxEvents);
    }
    logStoppedAtEventLimit = loaded.stoppedAtEventLimit !== undefined;
    for (const event of loaded.events) {
      prepareReplayEvent(event);
    }
    logBehind = false;
    if (speculativeEvents.size === 0) {
      log = { events: loaded.events, cursor: loaded.cursor };
    } else {
      // The delivery holds speculative events with no answer
      // yet: ones the log it replaces held, and ones written
      // ahead while this read was out (the read holds the
      // writer's queue, so their writes are behind it). The
      // loaded log is held to the rule of every other read
      // (`foldReadEvents`): an event another writer committed
      // at a speculative event's slot stays out, with all
      // above it, and a repair is due. The workflow is then
      // never handed that event before the speculative one,
      // whose mark places it first, nor under the id the
      // repair renames. The speculative events the old log
      // held stay in the new one. With an event left out the
      // log keeps no read position, so the next read is a
      // full load again.
      const unconfirmed = (log?.events ?? []).filter((event) =>
        speculativeEvents.has(event)
      );
      const { fold, displaced, complete } = foldReadEvents(
        loaded.events,
        speculativeEventAt
      );
      if (displaced) noteDisplacedSpeculation('read');
      log = { events: fold, cursor: complete ? loaded.cursor : null };
      indexOf(log.events).merge(unconfirmed);
    }
    cursorEventIndex = log.cursor !== null ? log.events.length : 0;
    // The load can hold events above the snapshot its first
    // page carried. Every slot it read is allocated, the ones
    // left out of the log too.
    writer.observeSlot(maxEventSlot(loaded.events) ?? 0);
    return log;
  };
  /**
   * Delta load from a saved snapshot/continuation cursor: adopts the fence
   * snapshot from the first page without reading the historical prefix.
   */
  const deltaLoad = async (
    cursor: string,
    baseEventCount: number
  ): Promise<LoadedEventLog> => {
    const loaded = await writer.exclusive(async () => {
      const read = await loadWorkflowRunEvents(runId, cursor, {
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        captureSnapshot: true,
      });
      writer.adoptSnapshot(requireLoadSnapshot(runId, read));
      return read;
    });
    deltaBaseCount = loaded.fullReloaded ? 0 : baseEventCount;
    if (loaded.maxEvents !== undefined) {
      maxEventsLimit = clampMaxEvents(loaded.maxEvents);
    }
    logStoppedAtEventLimit = false;
    for (const event of loaded.events) {
      prepareReplayEvent(event);
    }
    logBehind = false;
    log = { events: loaded.events, cursor: loaded.cursor };
    cursorEventIndex =
      loaded.cursor !== null ? deltaBaseCount + loaded.events.length : 0;
    writer.observeSlot(indexOf(log.events).maxSlot() ?? 0);
    return log;
  };
  /**
   * Incremental load from the log's cursor. Merged in slot
   * order, since the log may already hold this delivery's
   * own writes above the cursor.
   *
   * The read runs under a deadline and is sent again when it
   * runs out (see `readWithDeadline`): this delivery is the
   * run's only orchestrator, so a read held anywhere between
   * the World and the process would hold the run, while the
   * events it waits for may already be in the live feed. A
   * timed-out attempt is dropped before anything is merged,
   * so the retry reads the same position into the same log.
   */
  const loadAfter = async (): Promise<LoadedEventLog> => {
    logBehind = false;
    if (!log || log.cursor === null) return fullLoad();
    // Reads to the end of the log, past where a full load stopped.
    logStoppedAtEventLimit = false;
    const cursor = log.cursor;
    const page = await readWithDeadline(
      (signal) =>
        loadWorkflowRunEvents(runId, cursor, {
          signal,
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        }),
      {
        timeoutMs: getOrchestratorReadTimeoutMs(),
        label: 'Incremental event log read',
        runId,
        onTimeout: (error) => writer.noteWorldError(error),
      }
    );
    // The writer predicts speculative slots from the
    // positions it knows are taken.
    for (const event of page.events) writer.observeEvent(event);
    // A page can bring an event to a slot the log holds a
    // speculative event at, and that event is not folded:
    // another writer's (the log would drop it, and a repair
    // is due), or the speculative write's own commit, ahead
    // of its answer. Either way the cursor stays put. The
    // event reaches the log with the repair or the answer,
    // but an answer whose report is incomplete is not
    // merged, and then only a read from this cursor brings
    // it. Reading the page again is harmless: the log
    // keeps one event per id.
    if (foldReadIntoLog(page.events, 'read')) {
      if (page.fullReloaded) {
        deltaBaseCount = 0;
      }
      log.cursor = page.cursor ?? log.cursor;
      if (log.cursor !== null) {
        cursorEventIndex = deltaBaseCount + log.events.length;
      }
    }
    return log;
  };

  let workflowRun: WorkflowRun | undefined;
  // The World's per-run event ceiling: from every full load
  // when the World reports it there, and from the `run_started`
  // response of the delivery that wrote it.
  let maxEventsLimit: number | undefined = clampMaxEvents(undefined);
  // Whether the log in hand is a prefix that a full load stopped
  // at the ceiling (`loadWorkflowRunEvents`'s `eventLimit`): the
  // run is past its ceiling, and its log holds more than that.
  let logStoppedAtEventLimit = false;
  let workflowStartedAt = -1;
  // Latency telemetry (TTFS / STSO / RSFS), see
  // runtime/step-latency.ts: whether this invocation's first
  // load held nothing beyond the run's own creation and start,
  // and when the `run_started` this delivery wrote returned.
  let invocationStartedClean: boolean | undefined;
  let runStartedReceivedAtMs: number | undefined;
  let preStepBlockingMs = 0;

  const recordWorkflowSetupFailure = async (err: unknown): Promise<boolean> => {
    const errorCode = getWorkflowSetupErrorCode(err);
    if (!errorCode) return false;
    // Turbo: the out-of-band `run_failed` follows the
    // backgrounded `run_started`. If that failed, this
    // delivery writes nothing: its error decides instead.
    if (runReadyBarrier) await runReadyBarrier;
    await recordFatalRunError({
      world,
      workflowRun,
      runId,
      workflowName,
      requestId,
      err,
      errorCode,
      logMessage: 'Fatal runtime error during workflow setup',
      namespace,
    });
    return true;
  };

  // A plain orchestrator wake. Omits `runInput` and the
  // recovery counters of this delivery chain.
  const replayMessage = async (): Promise<WorkflowInvokePayload> => ({
    runId,
    traceCarrier: await nextTraceCarrier(),
    requestedAt: new Date(),
  });
  /**
   * Wakes this run's orchestrator once this delivery ends, after
   * `delaySeconds`. With no delay and nothing but a plain wake to carry,
   * this delivery hands its message off instead (see
   * {@link runSpec9Delivery}).
   */
  const wakeSelf = async (
    extra?: Partial<WorkflowInvokePayload>,
    delaySeconds?: number,
    idempotencyKey?: string
  ): Promise<void> => {
    const delayed = delaySeconds !== undefined && delaySeconds > 0;
    if (!delayed && extra === undefined) {
      await sendHandoffTimers?.();
      continuation.handoff = true;
      return;
    }
    await queueMessage(
      world,
      getWorkflowQueueName(workflowName, namespace),
      { ...(await replayMessage()), ...extra },
      {
        specVersion: runSpecVersion,
        ...(delayed ? { delaySeconds } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      }
    );
  };

  /**
   * The sender of this delivery's wait timers, shared with the QuickJS
   * engine (`createWaitTimerSender`). Its claims are `timedWaits`, which the
   * QuickJS engine's sends fill too (`onWaitTimerSent`). A sleep's delay
   * rounds up, a rate call's may wake early (`waitTimerDelaySeconds`).
   */
  const timerSender = createWaitTimerSender<{
    correlationId: string;
    resumeAtMs: number;
    kind?: 'wait' | 'rate' | 'lock';
  }>({
    waitContinuation,
    mayHoldCoalescedTimer,
    claimed: timedWaits,
    secondsFor: (wait, nowMs) =>
      waitTimerDelaySeconds({
        kind: wait.kind,
        remainingMs: wait.resumeAtMs - nowMs,
        windowMs: getOrchestratorRateWaitMs(),
      }),
    queue: (timerContinuation, delaySeconds, idempotencyKey) =>
      wakeSelf(
        { waitContinuation: timerContinuation },
        delaySeconds,
        idempotencyKey
      ),
  });

  // Deployment-affinity guard, shared by the two paths that
  // execute a run: queued step executions and flow replays.
  const guardDeployment = async (
    run: Pick<WorkflowRun, 'runId' | 'deploymentId' | 'specVersion'>,
    reenqueuePayload: () => Promise<WorkflowInvokePayload>,
    beforeStop?: () => Promise<void>,
    writeEvent?: EventCreator
  ): Promise<DeploymentAffinityOutcome> => {
    const { outcome, spanAttributes } = await guardDeploymentAffinity({
      world,
      run,
      workflowName,
      requestId,
      retryCount: deploymentMismatchRetryCount,
      beforeStop,
      writeEvent,
      namespace,
      isDeploymentUnavailableError: world.isDeploymentUnavailableError,
      reenqueue: async ({
        deploymentId,
        specVersion,
        deploymentMismatchRetryCount: retryCount,
        delaySeconds,
      }: ReenqueueArgs) => {
        const payload = await reenqueuePayload();
        await queueMessage(
          world,
          getWorkflowQueueName(workflowName, namespace),
          { ...payload, deploymentMismatchRetryCount: retryCount },
          {
            deploymentId,
            specVersion: specVersion ?? runSpecVersion,
            delaySeconds,
            // A step message's copy runs the step's later retries in
            // place, and its handler sizes them by a step message's
            // retention, so the copy gets that retention. It does not
            // take the step's dispatch key: the queue holds that key for
            // the original message's lifetime and would drop the copy as
            // a duplicate of the message this delivery acknowledges.
            ...(payload.stepId !== undefined && payload.stepName !== undefined
              ? {
                  retentionSeconds: stepMessageRetentionSeconds(
                    getStepFunction(payload.stepName)?.maxRetries ??
                      DEFAULT_STEP_MAX_RETRIES
                  ),
                }
              : {}),
          }
        );
      },
    });
    if (spanAttributes) span?.setAttributes(spanAttributes);
    return outcome;
  };

  // An intermediate hop of a long wait's timer chain (see
  // `waitTimerMessage`): the World delivers it beside a running orchestrator
  // of the run, so it reads nothing but the run's status, writes nothing,
  // sends the next hop and acknowledges.
  const hopResumeAtMs = waitContinuation?.resumeAtMs;
  if (waitContinuation && hopResumeAtMs !== undefined) {
    let run = prefetchedRun;
    try {
      run ??= (await world.runs.get(runId, { resolveData: 'none' })) as
        | WorkflowRun
        | undefined;
    } catch (err) {
      if (!WorkflowRunNotFoundError.is(err)) throw err;
    }
    if (!run || isTerminalWorkflowRunStatus(run.status)) return undefined;
    const now = Date.now();
    const next = waitTimerMessage({
      correlationId: waitContinuation.correlationId,
      resumeAtMs: hopResumeAtMs,
      seconds: Math.max(0, Math.ceil((hopResumeAtMs - now) / 1000)),
      nowMs: now,
      attempt: waitContinuation.attempt,
      afterHopAtMs: waitContinuation.hopAtMs,
    });
    runtimeLogger.debug('Wait timer hop; sending the next hop', {
      workflowRunId: runId,
      correlationId: waitContinuation.correlationId,
      delaySeconds: next.delaySeconds,
      intermediate: next.waitContinuation.resumeAtMs !== undefined,
    });
    span?.setAttributes({
      ...Attribute.WorkflowNoopDelivery(true),
      ...Attribute.WorkflowNoopDeliveryReason('hop'),
    });
    // Keyed by the next hop's deadline: a redelivery of this hop, or of a
    // hop another sender started for the same deadline, is deduped.
    await wakeSelf(
      { waitContinuation: next.waitContinuation },
      next.delaySeconds,
      next.idempotencyKey
    );
    return undefined;
  }

  // A message with a stepId is a background step's own
  // message. Its invocation runs the body and reports the
  // outcome; it never replays the workflow.
  if (incomingStepId && incomingStepName) {
    const stepResumeTracking = resumeTracking;
    resumeTracking = undefined;
    try {
      return await handleStepMessage({
        world,
        runId,
        workflowName,
        namespace,
        requestId,
        payload: {
          stepId: incomingStepId,
          stepName: incomingStepName,
          stepAttempt,
          stepResent,
          stepInput,
          stepCreatedEventId,
          stepCreatedAt,
          runContext,
        },
        prefetchedRun,
        meta: metadata,
        resumeTracking: stepResumeTracking,
        span,
        nextTraceCarrier,
        guardDeployment: async (run) =>
          (await guardDeployment(run, async () => ({
            ...(await replayMessage()),
            stepId: incomingStepId,
            stepName: incomingStepName,
            ...(stepAttempt ? { stepAttempt } : {}),
            ...(stepResent ? { stepResent } : {}),
            ...(stepInput ? { stepInput } : {}),
            ...(stepCreatedEventId ? { stepCreatedEventId } : {}),
            ...(stepCreatedAt !== undefined ? { stepCreatedAt } : {}),
            ...(runContext ? { runContext } : {}),
            ...(hookResumeTiming ? { hookResumeTiming } : {}),
          }))) === 'continue',
      });
    } catch (err) {
      const errorCode = getWorkflowSetupErrorCode(err);
      if (!errorCode) {
        throw err;
      }
      await recordFatalRunError({
        world,
        workflowRun,
        runId,
        workflowName,
        requestId,
        err,
        errorCode,
        logMessage: 'Fatal error while preparing background workflow step',
        namespace,
      });
      return;
    }
  }

  // --- Orchestrator delivery ---
  // A wake that names an event above the consumed position has something
  // new, so the no-op check's tail read below would only find that out.
  const wakesForNewEvent = (): boolean => {
    const slot = wakeEventId ? eventIdToSlot(wakeEventId) : null;
    const isNew = slot !== null && isAboveConsumedPosition(world, runId, slot);
    if (isNew) span?.setAttributes(Attribute.WorkflowNoopCheckSkipped(true));
    return isNew;
  };
  // A delivery with nothing new since the position this
  // process last consumed, and no due timer, exits without a
  // replay. Only consulted when this process holds a
  // position for the run, so a miss costs nothing.
  // A timer delivery is excluded: one that arrives before its
  // wait is due (a long sleep spans several queue hops) has
  // to arm the next hop, which a no-op exit would skip. The
  // exception is the final timer of a wait this process
  // already completed (a delivery that lingered until the
  // wait was due and completed it in process), which has
  // nothing left to do for its wait (`isCompletedWaitTimer`).
  // A delivery that is not its message's first is excluded
  // too, until its invocation ran the re-send pass: it may owe
  // what a delivery that died created and never sent (see
  // `creator-rules.ts`).
  //
  // A run this process saw end (`recordTerminalRun`) has
  // nothing left for any delivery, a timer's or a re-run's: it
  // would return as soon as it read the run's status, before
  // the re-send pass, so it returns without reading.
  if (!runInput && !hookInput && isTerminalRun(world, runId)) {
    span?.setAttributes({
      ...Attribute.WorkflowNoopDelivery(true),
      ...Attribute.WorkflowNoopDeliveryReason('terminal'),
    });
    runtimeLogger.debug(
      'Run already ended in this process; acknowledging without a read',
      { workflowRunId: runId }
    );
    return;
  }
  if (
    (!resendGate || resends.swept) &&
    !runInput &&
    !hookInput &&
    (!waitContinuation ||
      isCompletedWaitTimer(world, runId, waitContinuation)) &&
    wakeUpWaits.size === 0 &&
    mayBeNoopDelivery(world, runId) &&
    !wakesForNewEvent()
  ) {
    const tail = await world.events.list({
      runId,
      pagination: { sortOrder: 'desc', limit: 1 },
      resolveData: 'none',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    const tailId = tail.data[0]?.eventId;
    const tailSlot =
      tailId === undefined ? undefined : (eventIdToSlot(tailId) ?? undefined);
    if (
      isNoopDelivery({
        world,
        runId,
        tailSlot,
        nowMs: Date.now(),
      })
    ) {
      span?.setAttributes({
        ...Attribute.WorkflowNoopDelivery(true),
        ...Attribute.WorkflowNoopDeliveryReason('tail'),
      });
      runtimeLogger.debug(
        'Nothing new since the last consumed position; acknowledging without a replay',
        { workflowRunId: runId, tailSlot }
      );
      return;
    }
  }

  while (true) {
    try {
      const result = await orchestrate();
      if (result === 'retry-divergence') {
        forgetConsumedPosition(world, runId);
        deleteParkedQuickJSSnapshot(world, runId);
        restartInPlace();
        continue;
      }
      // A failed turbo `run_started` decides the delivery even when the pass
      // returned normally: a handler that reads a conflict as "the run
      // already finished" (a terminal write's, say) may have swallowed the
      // start's own refusal, while nothing of the pass committed. Settled by
      // now on every path that wrote; awaiting covers one that did not.
      await runReadyBarrier?.catch(() => {});
      if (turboStartFailure) throw turboStartFailure.error;
      clearFenceRefusals(runId);
      return result;
    } catch (caught) {
      // A failed turbo `run_started` decides the delivery, as
      // a failed awaited `run_started` does on the normal path,
      // whatever later write surfaced it.
      const err = turboStartFailure ? turboStartFailure.error : caught;
      if (OrchestratorSupersededError.is(err) || writer.isSuperseded) {
        forgetConsumedPosition(world, runId);
        // Expected, so not an error: another orchestrator invocation of the
        // run wrote in-band (an overlap the queue let through, such as a
        // delivery that outlived its lease), or the World sealed this
        // writer's own position (its write took longer than the World's
        // staleness bound), or a write the World refused after allocating
        // its position moved the count past this writer's.
        runtimeLogger.info(
          'Orchestrator write refused by the in-band fence; sending the messages its own writes owe and redelivering the message',
          {
            workflowRunId: runId,
            loopIteration,
            unsentStepMessages: unsentStepMessages.size,
            expectedSeqInBand: writer.expectedSeqInBand,
          }
        );
        span?.setAttributes(Attribute.WorkflowSuperseded(true));
        const consecutiveRefusals = noteFenceRefusal(runId);
        if (warnsOnFenceRefusal(consecutiveRefusals)) {
          // Each pass alone is expected; a streak is not, and nothing else
          // surfaces it (see `fence-refusals.ts`).
          const refusal = writer.stopCause as
            | { seq?: number; seqInBand?: number }
            | undefined;
          runtimeLogger.warn(
            'Orchestrator writes of this run keep being refused by the in-band fence',
            {
              workflowRunId: runId,
              consecutiveRefusals,
              deliveryCount: creatorDeliveryCount,
              expectedSeqInBand: writer.expectedSeqInBand,
              refusalSeq: refusal?.seq,
              refusalSeqInBand: refusal?.seqInBand,
            }
          );
          span?.setAttributes(
            Attribute.WorkflowConsecutiveFenceRefusals(consecutiveRefusals)
          );
        }
        continuation.exit = `superseded:${(err as Error)?.message?.slice(0, 200)}`;
        // What this delivery's committed writes owe the queue goes out
        // first: no other delivery is their creator, so none would send
        // them now.
        await sendUnsentMessages?.();
        // Then the delivery ends in a counted redelivery of its own message,
        // never an acknowledgment. A refusal does not prove that another
        // orchestrator is running: the World also refuses a write whose own
        // position it sealed, or one behind a refused write that allocated,
        // and then nothing else is queued for the run. And when the other
        // writer is a second delivery of this same message (one of the two
        // outlived its lease), it may have committed a `step_created` and
        // died before the step's message went out. The redelivery is not
        // its message's first, so it re-sends every background step that
        // has no `step_started` (see `stepsToReenqueue`), whichever delivery
        // created it. On a World that keys a run's orchestrator messages
        // (world-vercel), the message keeps the run's key during the delay,
        // so a wake sent meanwhile is coalesced into the redelivery, which
        // reads the log anyway. Where the redelivery counts as an attempt
        // (world-vercel, world-local), a run whose every pass is refused
        // reaches the delivery cap (`MAX_QUEUE_DELIVERIES`) instead of
        // looping; world-postgres starts `attempt` over on such a
        // redelivery, so there the loop stays bounded only by the refusal
        // warn logs.
        continuation.handoff = false;
        return { timeoutSeconds: FENCE_REFUSAL_REDELIVERY_SECONDS };
      }
      if (
        !turboStartFailure &&
        (RunAheadStopError.is(err) || RunAheadStopError.is(writer.stopCause))
      ) {
        forgetConsumedPosition(world, runId);
        // The outcomes a hazard stop still lets through are
        // queued behind the refused writes: they commit first.
        await writer.idle();
        const reason = RunAheadStopError.is(err)
          ? err.reason
          : (writer.stopCause as RunAheadStopError).reason;
        // The restarted pass decides from the log, and on a first delivery
        // its re-send rule sends nothing (see `stepsToReenqueue`): the
        // messages this delivery's commits owe go out now.
        await sendUnsentMessages?.();
        if (runAheadRestarts >= MAX_RUN_AHEAD_RESTARTS) {
          runtimeLogger.info(
            'Run-ahead stopped again after a restart in place; handing the run to the next delivery',
            { workflowRunId: runId, reason, runAheadRestarts }
          );
          continuation.exit = `run-ahead-stop-handoff:${reason}`;
          continuation.handoff = true;
          return undefined;
        }
        runAheadRestarts++;
        runtimeLogger.info(
          'Run-ahead stopped before writing from a speculative state; continuing in place from a fresh load',
          { workflowRunId: runId, reason, runAheadRestarts }
        );
        continuation.exit = `run-ahead-restart:${reason}`;
        restartInPlace();
        continue;
      }
      if (restartAfterStartConflict(err)) {
        forgetConsumedPosition(world, runId);
        // The refused `run_started` stopped the in-band writer, so nothing
        // queued behind it commits. What this delivery's commits owe the
        // queue still goes out (a turbo pass commits nothing, so this is a
        // no-op there).
        await sendUnsentMessages?.();
        runtimeLogger.info(
          'run_started conflicted with an earlier start of the run; continuing in place from a full load',
          {
            workflowRunId: runId,
            turbo,
            code: (err as EntityConflictError).code,
            deliveryCount: metadata.deliveryCount,
            requestId,
          }
        );
        span?.setAttributes(Attribute.WorkflowStartConflictRestart(true));
        continuation.exit = 'start-conflict-restart';
        startConflictRestarted = true;
        restartInPlace();
        continue;
      }
      if (turboStartFailure) {
        // Defensive: turbo is off for start Hook candidates, so a
        // backgrounded `run_started` never decides one.
        if (ackRefusedStartHookCandidate(err, runInput, runId, span)) {
          return undefined;
        }
        if (RunExpiredError.is(err)) {
          runtimeLogger.info('Run already finished during setup, skipping', {
            workflowRunId: runId,
            message: (err as Error).message,
          });
          return undefined;
        }
        // Nothing else of this delivery reached the World, so
        // a setup error can still be recorded.
        runReadyBarrier = undefined;
        if (await recordWorkflowSetupFailure(err)) {
          return undefined;
        }
      }
      throw err;
    }
  }

  /**
   * Whether this delivery's `run_started` was refused because the run had
   * already started, in which case it continues in place from a full load
   * (once) instead of acknowledging its message.
   *
   * Acknowledging would strand the run when the earlier start belongs to an
   * invocation that died: a platform that re-runs a crashed invocation
   * replays the same request, so the replay of a first delivery finds
   * `run_started`, and perhaps an inline step its predecessor left open, in
   * a log turbo never loaded. With the message acknowledged, nothing would
   * ever run that step again. The full load sees the log as it is: a
   * finished run is acknowledged by the normal path's own checks, an open
   * step is run again, and an orchestrator still alive keeps the run
   * because the in-band fence refuses whichever of the two writes second.
   *
   * Turbo restarts on any conflict of its backgrounded `run_started`,
   * because turbo assumed a log it never read; the full load decides
   * whether the run had finished. A start Hook candidate's first delivery
   * does the same, for the same reason. The normal path loaded the log before
   * writing, so it restarts only on the World's explicit
   * `run-already-started` answer (the run started between its load and its
   * write); a bare conflict there keeps meaning the run finished.
   */
  /**
   * Called when a full load finds `run_started` already in the log. On the
   * first delivery of the run's first message (count 1, carrying
   * `runInput`) that this delivery did not write, it is a platform's replay
   * of a first delivery that already ran, young (after
   * `restartAfterStartConflict`) or old (`TURBO_FIRST_DELIVERY_MAX_AGE_MS`).
   * Its predecessor may have committed a background step's `step_created`
   * (or a retry's `step_retrying`) and died before the message went out, and
   * no later delivery is owed to send it. So the delivery re-sends them as a
   * redelivery would (see `stepsToReenqueue`), within the same age bound and
   * keeping each step's idempotency key, so a message that did go out is
   * deduped.
   */
  function noteReplayedFirstDelivery(): void {
    if (
      resendGate ||
      ownRunStartedCommitted ||
      runInput === undefined ||
      metadata.deliveryCount !== 1
    ) {
      return;
    }
    resendGate = true;
    resendDeliveryCount = undefined;
    span?.setAttributes(Attribute.WorkflowReplayedFirstDelivery(true));
    runtimeLogger.info(
      'First delivery found the run already started by an earlier delivery of its message; re-sending what that delivery may have left unsent',
      { workflowRunId: runId, requestId }
    );
  }

  function restartAfterStartConflict(err: unknown): boolean {
    if (startConflictRestarted) return false;
    if (turboStartFailure) {
      return EntityConflictError.is(turboStartFailure.error);
    }
    // A start Hook first delivery assumed a log it never read, as turbo
    // does, so any conflict of its `run_started` restarts it.
    if (startHookStartConflict) return EntityConflictError.is(err);
    return isRunAlreadyStartedError(err);
  }

  /**
   * Resets the delivery for a fresh orchestrator pass in this same delivery
   * after run-ahead stopped it, after its `run_started` conflicted (see
   * `restartAfterStartConflict`), or after the fence refused a start Hook
   * first delivery's `run_started`: a fresh writer, which adopts the count
   * of the next full load, no log and no speculative state, and no turbo
   * (nor its failed `run_started`) or start Hook first-delivery path. After
   * a run-ahead stop, run-ahead also stays off for the rest of the delivery
   * (`runAheadRestarts`). What it already sent stays sent
   * (`sentStepMessages`, `timedWaits`).
   */
  function restartInPlace(): void {
    writer = newWriter();
    log = undefined;
    speculativeEvents.clear();
    speculativeSlots.clear();
    repairWrites.length = 0;
    runAheadRepair = false;
    logBehind = false;
    passConsumedSlot = 0;
    turbo = false;
    startHookFirstDelivery = false;
    startHookStartConflict = false;
    turboOptimistic = false;
    turboStartLanded = undefined;
    turboStartFailure = undefined;
    turboRunStarted = undefined;
    runReadyBarrier = undefined;
    sendUnsentMessages = undefined;
    sendHandoffTimers = undefined;
  }

  /**
   * `run_started` for this delivery. On a first delivery
   * it carries the creation data from `runInput`, so a
   * World that never saw `run_created` creates the run
   * from it (resilient start).
   */
  function runStartedRequest() {
    return {
      eventType: 'run_started' as const,
      specVersion: runInput?.specVersion ?? SPEC_VERSION_SINGLE_ORCHESTRATOR,
      ...(runInput
        ? {
            eventData: {
              input: runInput.input,
              deploymentId: runInput.deploymentId,
              workflowName: runInput.workflowName,
              executionContext: runInput.executionContext,
              attributes: runInput.attributes,
              allowReservedAttributes: runInput.allowReservedAttributes,
              dynamicWorkflowCode: runInput.dynamicWorkflowCode,
              dynamicWorkflowCodeRef: runInput.dynamicWorkflowCodeRef,
              // Without the key, a run this event creates could never
              // receive sealed writes.
              encryptionPublicKey: runInput.encryptionPublicKey,
              // The queued copy of `start({ hook })`: this write may
              // be the one that admits or refuses the candidate.
              startHook: runInput.startHook,
            },
          }
        : {}),
    };
  }

  /**
   * Turbo setup: writes `run_started` in the background and
   * returns the run synthesized from `runInput`. The log is
   * empty, and the fence count is the one right after the
   * run's creation, which is what a load would have found.
   */
  function startTurbo(input: RunInput): WorkflowRun {
    writer.adoptSnapshot({
      seq: FIRST_EVENT_SLOT,
      seqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
    });
    // The log as the World holds it: the run's creation at the
    // first position (a resilient start's `run_started`
    // creates it there too). Writes of this delivery then
    // join it in position order from the first one, whether
    // or not the World reports what lies below them.
    log = {
      events: [turboRunCreatedEvent(runId, input)],
      cursor: null,
    };
    span?.addEvent('workflow.run_started.create.start', {
      'workflow.run_started.skip_preload': true,
    });
    // Nothing reads this response's log page: the write is
    // a barrier, and its own event and skipped-slot report
    // are folded into the log like any in-band write's.
    const started = writer.createRequired(runStartedRequest(), {
      requestId,
      skipPreload: true,
      resolveData: REPLAY_RESOLVE_DATA,
    });
    turboRunStarted = started;
    runReadyBarrier = started.then(
      (result) => {
        turboStartLanded = result;
        ownRunStartedCommitted = true;
        const limit = clampMaxEvents(result.maxEvents);
        if (limit !== undefined) maxEventsLimit = limit;
      },
      (error: unknown) => {
        turboStartFailure = { error };
        throw error;
      }
    );
    // Observed by every gated write; this only keeps an
    // early failure from surfacing as unhandled.
    runReadyBarrier.catch(() => {});
    return synthesizedRun(input);
  }

  /**
   * The run as `run_started` will have made it, from the first message's
   * `runInput`. Seed attributes ride in `runInput` (they live on
   * `run_created`, not in `attr_set` events), so the snapshot carries them
   * although the log is not loaded. This holds while attributes are
   * write-only inside a workflow: an in-workflow read API would have to read
   * this snapshot, not replay `run_created`/`attr_set`, or it would see no
   * seed attributes on this delivery only. A dynamic run's code rides the
   * message for the same reason; without it (too large to send inline)
   * `resolveWorkflowCodeForRun` reads it from the run.
   */
  function synthesizedRun(input: RunInput): WorkflowRun {
    const now = new Date();
    return {
      runId,
      status: 'running',
      deploymentId: input.deploymentId,
      workflowName: input.workflowName,
      specVersion: input.specVersion,
      executionContext: input.executionContext,
      input: input.input,
      ...(input.dynamicWorkflowCode
        ? { dynamicWorkflowCode: input.dynamicWorkflowCode }
        : {}),
      attributes: input.attributes ?? {},
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    } as WorkflowRun;
  }

  /**
   * The setup's deployment-affinity guard. Its re-queued copy is a plain wake
   * (plus this delivery's hook resume), so it runs only once the run exists.
   * The log is loaded, so the orchestrator's own DEPLOYMENT_MISMATCH failure
   * is written in-band.
   */
  function guardRunDeployment(
    run: WorkflowRun
  ): Promise<DeploymentAffinityOutcome> {
    return guardDeployment(
      run,
      async () => ({
        ...(await replayMessage()),
        ...(hookInput ? { hookInput } : {}),
        ...(hookResumeTiming ? { hookResumeTiming } : {}),
      }),
      undefined,
      writeInBand
    );
  }

  async function orchestrate(): Promise<
    { timeoutSeconds: number } | 'retry-divergence' | undefined
  > {
    let run: WorkflowRun | undefined;
    let preloadedSnapshot: PreloadedQuickJSSnapshot | undefined;
    let snapshotAlreadyProbed: ProbedQuickJSSnapshot | undefined;
    let preloadedNodeContinuation: NodeContinuation | undefined;
    let preloadedNodeContinuationLoaded = false;
    if (turbo && runInput) {
      run = startTurbo(runInput);
      try {
        startWorkflowCompile(runInput);
        startReplayPayloadCache(runInput);
        for (const event of log?.events ?? []) {
          prepareReplayEvent(event);
        }
      } catch (err) {
        // Recorded behind the backgrounded `run_started`.
        if (!(await recordWorkflowSetupFailure(err))) throw err;
        return undefined;
      }
      // Turbo synthesizes the run before the response that
      // would anchor RSFS, so the synthesis anchors it.
      runStartedReceivedAtMs = +(run.startedAt as Date);
      if (resumeTracking) {
        resumeTracking.setupSource = 'run_started';
      }
      // AUTHORITATIVE deployment-affinity protection, before
      // replay or inline step execution. Both of its
      // stopping actions hand the run off, so they wait for
      // the backgrounded `run_started` first.
      if (
        (await guardDeployment(
          run,
          replayMessage,
          awaitRunReady,
          writeInBand
        )) !== 'continue'
      ) {
        return undefined;
      }
    } else {
      const parkedSnapshot =
        divergences.length === 0 &&
        !runInput &&
        hookInput === undefined &&
        !recoveryDelivery
          ? getParkedQuickJSSnapshot(world, runId)
          : undefined;
      if (startHookFirstDelivery && runInput) {
        // --- Run setup: a start-hook candidate's first delivery ---
        // Its `run_started` decides admission (and creates the run if
        // `run_created` has not landed), and no log is read before it. A load
        // before it could hold only the run's creation and out-of-band writes
        // (`hook_received` from `resumeHook()`), which do not move the in-band
        // count: the count is the one right after the run's creation, as in
        // turbo. When the run has moved past that, `run_started` is refused
        // and setup runs again from a full load (see the fallback beside it).
        writer.adoptSnapshot({
          seq: FIRST_EVENT_SLOT,
          seqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
        });
        // Holding the run's creation, as turbo does, makes `run_started`'s
        // skipped-slot report bring whatever landed between them, so the
        // write leaves the log whole and nothing is read after it.
        log = {
          events: [turboRunCreatedEvent(runId, runInput)],
          cursor: null,
        };
        run = synthesizedRun(runInput);
      } else if (parkedSnapshot !== undefined) {
        // --- Run setup: in-process parked QuickJS snapshot + tail load ---
        // The heap and its cursor are already in RAM, so `runs.get` and the
        // tail `events.list(cursor)` run in parallel in ONE round trip — no
        // storage read, decompression, or decryption. Any mismatch, rejected
        // cursor, gap, or mark below the cursor evicts the entry and falls
        // back cleanly to `fullLoad()`.
        const snapshotLoadStart = tick();
        const parkedCursor = parkedSnapshot.metadata.eventsCursor;
        const parkedEventCount = parkedSnapshot.metadata.eventCount;
        const parkedMetadataValid =
          parkedSnapshot.metadata.formatVersion === SNAPSHOT_FORMAT_VERSION &&
          parkedSnapshot.metadata.rngDraws !== undefined &&
          ('session' in parkedSnapshot.data ||
            parkedSnapshot.metadata.serdeRootPtr !== undefined) &&
          !checkSnapshotMetadataBounds(parkedSnapshot.metadata) &&
          typeof parkedCursor === 'string' &&
          parkedCursor.length > 0 &&
          parkedEventCount !== undefined &&
          parkedEventCount >= 2;
        const [runOutcome, tailOutcome, keyOutcome, quickjsModule] =
          await Promise.allSettled([
            prefetchedRun ?? world.runs.get(runId, { resolveData: 'none' }),
            parkedMetadataValid
              ? writer.exclusive(async () => {
                  const read = await loadSnapshotTail({
                    world,
                    runId,
                    afterCursor: parkedCursor,
                    snapshotEventCount: parkedEventCount,
                    eventLimit: clampMaxEvents,
                  });
                  if (read.snapshot) {
                    writer.adoptSnapshot(read.snapshot);
                  }
                  return read;
                })
              : Promise.resolve(undefined),
            encryptionKey.value,
            import('./quickjs-entrypoint.js'),
          ]);
        run =
          runOutcome.status === 'fulfilled'
            ? (runOutcome.value as WorkflowRun)
            : undefined;
        if (!run) {
          deleteParkedQuickJSSnapshot(world, runId);
          throw runOutcome.status === 'rejected'
            ? runOutcome.reason
            : new WorkflowRuntimeError(`Workflow run "${runId}" not found`);
        }
        if (isTerminalWorkflowRunStatus(run.status)) {
          deleteParkedQuickJSSnapshot(world, runId);
          forgetRunAtSnapshotThreshold(runId);
          runtimeLogger.info('Workflow already completed or failed, skipping', {
            workflowRunId: runId,
            status: run.status,
          });
          return undefined;
        }
        if (
          await handOffToRunOrchestrator({
            world,
            message: delivery.message,
            metadata,
            run,
            singleOrchestrator: true,
          })
        ) {
          return undefined;
        }
        let isQuickJS = false;
        try {
          isQuickJS = useQuickJSVm(run);
        } catch {
          isQuickJS = false;
        }
        const compactEngine = isQuickJS
          ? await getCompactQuickJSEngine().catch(() => undefined)
          : undefined;
        const expectedQuickJSEngineVersion =
          compactEngine?.version ??
          (quickjsModule.status === 'fulfilled'
            ? quickjsModule.value.quickjsWasiVersion
            : undefined);
        let parkedMissReason: string | undefined;
        if (
          parkedMetadataValid &&
          isQuickJS &&
          run.status === 'running' &&
          tailOutcome.status === 'fulfilled' &&
          tailOutcome.value?.snapshot !== undefined &&
          quickjsModule.status === 'fulfilled' &&
          keyOutcome.status === 'fulfilled' &&
          parkedSnapshot.metadata.engineVersion === expectedQuickJSEngineVersion
        ) {
          const tail = tailOutcome.value;
          const fenceSnapshot = tail.snapshot;
          const validation = fenceSnapshot
            ? validateSnapshotTail({
                snapshotEventCount: parkedEventCount,
                events: tail.events,
                fenceSnapshot,
                stoppedAtEventLimit: tail.stoppedAtEventLimit !== undefined,
              })
            : { ok: false as const, reason: 'missing_fence_snapshot' };
          if (!validation.ok) parkedMissReason = validation.reason;
          if (validation.ok) {
            if (tail.maxEvents !== undefined) {
              maxEventsLimit = clampMaxEvents(tail.maxEvents);
            }
            logStoppedAtEventLimit = tail.stoppedAtEventLimit !== undefined;
            logBehind = false;
            log = { events: tail.events, cursor: tail.cursor };
            writer.observeSlot(
              Math.max(
                indexOf(log.events).maxSlot() ?? 0,
                validation.tailPosition
              )
            );
            preloadedSnapshot = {
              data: parkedSnapshot.data,
              metadata: parkedSnapshot.metadata,
              deltaEvents: tail.events,
              deltaCursor: tail.cursor,
              deltaCovered: tail.covered,
              deltaPages: tail.pages,
              tailPosition: validation.tailPosition,
              effectiveRestoredEventCount:
                validation.effectiveRestoredEventCount,
              loadMs: Math.round(tick() - snapshotLoadStart),
              encryptionKey: keyOutcome.value,
              source: 'parked',
              eventsSincePersisted: parkedSnapshot.eventsSincePersisted,
              retryExhaustionScan: parkedSnapshot.retryExhaustionScan,
            };
          }
        } else if (
          tailOutcome.status === 'rejected' &&
          !shouldRetryWithoutEventCursor(
            tailOutcome.reason,
            parkedCursor ?? '',
            false
          )
        ) {
          deleteParkedQuickJSSnapshot(world, runId, parkedSnapshot.data);
          workflowRun ??= run;
          if (await recordWorkflowSetupFailure(tailOutcome.reason)) {
            return undefined;
          }
          throw tailOutcome.reason;
        }
        if (!preloadedSnapshot) {
          parkedMissReason ??= !parkedMetadataValid
            ? 'invalid_metadata'
            : !isQuickJS || run.status !== 'running'
              ? 'not_applicable'
              : tailOutcome.status === 'rejected'
                ? 'cursor_rejected'
                : tailOutcome.value?.snapshot === undefined
                  ? 'missing_fence_snapshot'
                  : quickjsModule.status === 'fulfilled' &&
                      parkedSnapshot.metadata.engineVersion !==
                        expectedQuickJSEngineVersion
                    ? 'format_mismatch'
                    : 'load_failed';
          span?.addEvent('workflow.quickjs.snapshot.parked_miss', {
            reason: parkedMissReason,
          });
          runtimeLogger.debug(
            'QuickJS runtime: parked snapshot not usable, falling back to a full load',
            { workflowRunId: runId, reason: parkedMissReason }
          );
          deleteParkedQuickJSSnapshot(world, runId, parkedSnapshot.data);
          try {
            await fullLoad();
          } catch (error) {
            try {
              if (
                !WorkflowRunNotFoundError.is(error) &&
                !(WorkflowWorldError.is(error) && error.status === 404)
              ) {
                throw error;
              }
              span?.addEvent('workflow.replay.load.not_found_retry');
              await fullLoad();
            } catch (retryError) {
              workflowRun ??= run;
              if (await recordWorkflowSetupFailure(retryError)) {
                return undefined;
              }
              throw retryError;
            }
          }
        }
      } else if (
        divergences.length === 0 &&
        shouldProbeSnapshotBeforeFullLoad({
          world,
          runId,
          prefetchedRun,
          hasRunInput: runInput !== undefined,
          hasHookInput: hookInput !== undefined,
          recoveryDelivery,
          runAheadRestarts,
        })
      ) {
        // --- Run setup: QuickJS snapshot probe + tail load ---
        // When a usable VM snapshot exists, read only the events recorded
        // after its cursor (carrying the in-band fence snapshot on the first
        // page) instead of streaming the entire event log. Any miss, mismatch,
        // gap, or consumption-order mark crossing the cursor falls back to
        // `fullLoad()` below.
        const snapshotsStorage = world.experimental_snapshots!;
        const snapshotLoadStart = tick();
        const [runOutcome, snapshotOutcome] = await Promise.allSettled([
          prefetchedRun ?? world.runs.get(runId, { resolveData: 'none' }),
          snapshotsStorage.load(runId),
        ]);
        run =
          runOutcome.status === 'fulfilled'
            ? (runOutcome.value as WorkflowRun)
            : undefined;
        if (!run) {
          if (!runInput) {
            throw runOutcome.status === 'rejected'
              ? runOutcome.reason
              : new WorkflowRuntimeError(`Workflow run "${runId}" not found`);
          }
          log = { events: [], cursor: null };
          if (!writer.hasSnapshot) {
            writer.adoptSnapshot(RESILIENT_START_SNAPSHOT);
          }
        } else {
          if (isTerminalWorkflowRunStatus(run.status)) {
            forgetRunAtSnapshotThreshold(runId);
            runtimeLogger.info(
              'Workflow already completed or failed, skipping',
              {
                workflowRunId: runId,
                status: run.status,
              }
            );
            return undefined;
          }
          if (
            await handOffToRunOrchestrator({
              world,
              message: delivery.message,
              metadata,
              run,
              singleOrchestrator: true,
            })
          ) {
            return undefined;
          }
          let isQuickJS = false;
          try {
            isQuickJS = useQuickJSVm(run);
          } catch {
            // Invalid `executionContext.workflowVm` surfaces on the normal
            // setup path below after `fullLoad()`.
            isQuickJS = false;
          }
          const snapshotThreshold = isQuickJS
            ? getSnapshotThresholdForHandler(run, (message) =>
                warnOnce(`snapshot-threshold:${message}`, () =>
                  runtimeLogger.warn(
                    'QuickJS runtime: invalid snapshot threshold, snapshotting disabled',
                    { workflowRunId: runId, message }
                  )
                )
              )
            : 0;
          if (isQuickJS && snapshotThreshold > 0 && run.status === 'running') {
            if (snapshotOutcome.status === 'rejected') {
              snapshotAlreadyProbed = {
                stored: false,
                fallbackReason: 'load_failed',
              };
              runtimeLogger.warn(
                'QuickJS runtime: snapshot load failed, falling back to full replay',
                {
                  workflowRunId: runId,
                  reason: 'load_failed',
                  message: (snapshotOutcome.reason as Error)?.message,
                }
              );
            } else if (snapshotOutcome.value !== null) {
              const loaded = snapshotOutcome.value;
              let fallbackReason: string | undefined;
              const [resolvedKey, quickjsModule, compactEngine] =
                await Promise.all([
                  encryptionKey.value,
                  import('./quickjs-entrypoint.js'),
                  getCompactQuickJSEngine().catch(() => undefined),
                ]);
              const expectedEngine =
                compactEngine?.version ?? quickjsModule.quickjsWasiVersion;
              if (!resolvedKey && !isUnencryptedSnapshottingAllowed()) {
                if (isSnapshotThresholdConfigured(run)) {
                  warnOnce('snapshot-unencrypted', () =>
                    runtimeLogger.warn(
                      'QuickJS runtime: VM snapshotting is configured but this run has no encryption key; ' +
                        'snapshots are disabled. Set WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED=1 to store them unencrypted.',
                      { workflowRunId: runId }
                    )
                  );
                }
              } else {
                const version = loaded.metadata.formatVersion;
                const outOfBounds = checkSnapshotMetadataBounds(
                  loaded.metadata
                );
                if (
                  version !== SNAPSHOT_FORMAT_VERSION ||
                  loaded.metadata.rngDraws === undefined ||
                  loaded.metadata.serdeRootPtr === undefined ||
                  loaded.metadata.engineVersion !== expectedEngine
                ) {
                  fallbackReason = 'format_mismatch';
                  runtimeLogger.warn(
                    'QuickJS runtime: snapshot format/engine mismatch, falling back to full replay',
                    {
                      workflowRunId: runId,
                      snapshotVersion: version,
                      expectedVersion: SNAPSHOT_FORMAT_VERSION,
                      snapshotEngine: loaded.metadata.engineVersion,
                      expectedEngine,
                    }
                  );
                } else if (outOfBounds) {
                  fallbackReason = 'out_of_bounds';
                  runtimeLogger.warn(
                    'QuickJS runtime: snapshot metadata out of bounds, falling back to full replay',
                    { workflowRunId: runId, message: outOfBounds }
                  );
                } else if (
                  typeof loaded.metadata.eventsCursor !== 'string' ||
                  loaded.metadata.eventsCursor.length === 0 ||
                  loaded.metadata.eventCount === undefined ||
                  loaded.metadata.eventCount < 2
                ) {
                  fallbackReason = 'invalid_count';
                } else {
                  const snapshotCursor = loaded.metadata.eventsCursor;
                  const snapshotEventCount = loaded.metadata.eventCount;
                  const [openOutcome, tailOutcome] = await Promise.allSettled([
                    openSnapshot({
                      runId,
                      stored: loaded.data,
                      metadata: loaded.metadata,
                      encryptionKey: resolvedKey,
                      getDictionary: () =>
                        quickjsModule.resolveBaselineDictionary(
                          workflowCode,
                          workflowName,
                          quickjsBaseline,
                          loadAsset
                        ),
                    }),
                    writer.exclusive(async () => {
                      const read = await loadSnapshotTail({
                        world,
                        runId,
                        afterCursor: snapshotCursor,
                        snapshotEventCount,
                        eventLimit: clampMaxEvents,
                      });
                      if (read.snapshot) {
                        writer.adoptSnapshot(read.snapshot);
                      }
                      return read;
                    }),
                  ]);
                  if (openOutcome.status === 'rejected') {
                    const err = openOutcome.reason;
                    fallbackReason =
                      err instanceof SnapshotRejectedError
                        ? err.reason
                        : 'load_failed';
                    runtimeLogger.warn(
                      'QuickJS runtime: snapshot load failed, falling back to full replay',
                      {
                        workflowRunId: runId,
                        reason: fallbackReason,
                        message: (err as Error)?.message,
                      }
                    );
                  } else if (tailOutcome.status === 'rejected') {
                    const err = tailOutcome.reason;
                    if (
                      shouldRetryWithoutEventCursor(err, snapshotCursor, false)
                    ) {
                      fallbackReason = 'cursor_rejected';
                      runtimeLogger.warn(
                        'QuickJS runtime: snapshot cursor rejected, falling back to full replay',
                        {
                          workflowRunId: runId,
                          eventsCursor: snapshotCursor,
                          message: (err as Error)?.message,
                        }
                      );
                    } else {
                      workflowRun ??= run;
                      if (await recordWorkflowSetupFailure(err)) {
                        return undefined;
                      }
                      throw err;
                    }
                  } else {
                    const tail = tailOutcome.value;
                    if (!tail.snapshot) {
                      fallbackReason = 'missing_fence_snapshot';
                    } else {
                      const validation = validateSnapshotTail({
                        snapshotEventCount,
                        events: tail.events,
                        fenceSnapshot: tail.snapshot,
                        stoppedAtEventLimit:
                          tail.stoppedAtEventLimit !== undefined,
                      });
                      if (!validation.ok) {
                        fallbackReason = validation.reason;
                        if (validation.reason === 'mark_below_cursor') {
                          runtimeLogger.info(
                            'QuickJS runtime: a later write is ordered before the snapshot cursor, falling back to full replay',
                            {
                              workflowRunId: runId,
                              eventsCursor: snapshotCursor,
                            }
                          );
                        } else {
                          runtimeLogger.warn(
                            'QuickJS runtime: snapshot tail failed integrity check, falling back to full replay',
                            {
                              workflowRunId: runId,
                              reason: validation.reason,
                              eventsCursor: snapshotCursor,
                            }
                          );
                        }
                      } else {
                        if (tail.maxEvents !== undefined) {
                          maxEventsLimit = clampMaxEvents(tail.maxEvents);
                        }
                        logStoppedAtEventLimit =
                          tail.stoppedAtEventLimit !== undefined;
                        logBehind = false;
                        log = { events: tail.events, cursor: tail.cursor };
                        writer.observeSlot(
                          Math.max(
                            indexOf(log.events).maxSlot() ?? 0,
                            validation.tailPosition
                          )
                        );
                        preloadedSnapshot = {
                          data: openOutcome.value,
                          metadata: loaded.metadata,
                          deltaEvents: tail.events,
                          deltaCursor: tail.cursor,
                          deltaCovered: tail.covered,
                          deltaPages: tail.pages,
                          tailPosition: validation.tailPosition,
                          effectiveRestoredEventCount:
                            validation.effectiveRestoredEventCount,
                          loadMs: Math.round(tick() - snapshotLoadStart),
                          encryptionKey: resolvedKey,
                          source: 'storage',
                        };
                      }
                    }
                  }
                }
              }
              if (!preloadedSnapshot) {
                snapshotAlreadyProbed = {
                  stored: true,
                  ...(fallbackReason ? { fallbackReason } : {}),
                };
              }
            } else {
              snapshotAlreadyProbed = { stored: false };
            }
          }
          if (!preloadedSnapshot) {
            let usedNodeDelta = false;
            if (
              !isQuickJS &&
              run.status === 'running' &&
              process.env.WORKFLOW_NODE_CONTINUATIONS === '1'
            ) {
              preloadedNodeContinuation = await getContinuationStore.value
                .then((store) => store?.load().catch(() => undefined))
                .catch(() => undefined);
              preloadedNodeContinuationLoaded = true;
              if (
                preloadedNodeContinuation?.eventsCursor &&
                preloadedNodeContinuation.attachedHooks !== undefined
              ) {
                await deltaLoad(
                  preloadedNodeContinuation.eventsCursor,
                  preloadedNodeContinuation.prefixLength
                );
                usedNodeDelta = true;
              }
            }
            if (!usedNodeDelta) {
              try {
                await fullLoad();
              } catch (error) {
                try {
                  if (
                    !WorkflowRunNotFoundError.is(error) &&
                    !(WorkflowWorldError.is(error) && error.status === 404)
                  ) {
                    throw error;
                  }
                  span?.addEvent('workflow.replay.load.not_found_retry');
                  await fullLoad();
                } catch (retryError) {
                  workflowRun ??= run;
                  if (await recordWorkflowSetupFailure(retryError)) {
                    return undefined;
                  }
                  throw retryError;
                }
              }
            }
          }
        }
      } else {
        // --- Run setup: full load (with the fence snapshot) ---
        const [loadOutcome, runOutcome] = await Promise.allSettled([
          fullLoad(),
          prefetchedRun ?? world.runs.get(runId, { resolveData: 'none' }),
        ]);
        run =
          runOutcome.status === 'fulfilled'
            ? (runOutcome.value as WorkflowRun)
            : undefined;
        if (!run) {
          if (!runInput) {
            throw runOutcome.status === 'rejected'
              ? runOutcome.reason
              : new WorkflowRuntimeError(`Workflow run "${runId}" not found`);
          }
          // Resilient start: `run_created` never landed, and this
          // first delivery carries what the World needs to create
          // the run from `run_started`. A load that failed left no
          // snapshot; the run holds no in-band position yet.
          log = { events: [], cursor: null };
          if (!writer.hasSnapshot) {
            writer.adoptSnapshot(RESILIENT_START_SNAPSHOT);
          }
        } else if (loadOutcome.status === 'rejected') {
          try {
            const error = loadOutcome.reason;
            if (
              !WorkflowRunNotFoundError.is(error) &&
              !(WorkflowWorldError.is(error) && error.status === 404)
            ) {
              throw error;
            }
            // Queue delivery can beat run_created. The concurrent run read
            // has now found the run, so reload history once before paying for
            // a queue redelivery. Use fullLoad to adopt the real fence; a
            // successful run read alone never authorizes an empty snapshot.
            span?.addEvent('workflow.replay.load.not_found_retry');
            await fullLoad();
          } catch (error) {
            // A World contract error fails the run (out-of-band if no fence
            // was loaded); any other failure retains normal redelivery.
            workflowRun ??= run;
            if (await recordWorkflowSetupFailure(error)) {
              return undefined;
            }
            throw error;
          }
        }
      }
      if (run && isTerminalWorkflowRunStatus(run.status)) {
        forgetRunAtSnapshotThreshold(runId);
        runtimeLogger.info('Workflow already completed or failed, skipping', {
          workflowRunId: runId,
          status: run.status,
        });
        return undefined;
      }
      // A run of an earlier spec reached here on a wrong routing hint:
      // hand the message to its orchestrator before writing anything.
      if (
        run &&
        (await handOffToRunOrchestrator({
          world,
          message: delivery.message,
          metadata,
          run,
          singleOrchestrator: true,
        }))
      ) {
        return undefined;
      }
      assert(log, 'The event log is loaded before setup');
      // AUTHORITATIVE deployment-affinity protection, before
      // this delivery writes anything (`run_started` included)
      // and before replay or inline step execution. A start Hook
      // candidate's first delivery runs it after `run_started`
      // instead (see below): until then the run may not exist,
      // and its re-queued wake carries no `runInput` to create it.
      if (
        run &&
        !startHookFirstDelivery &&
        (await guardRunDeployment(run)) !== 'continue'
      ) {
        return undefined;
      }
      // A run past its ceiling fails here, on the prefix its load
      // stopped at, before any setup write is decided on a log
      // missing the events after it.
      if (logStoppedAtEventLimit) {
        workflowRun ??= run;
        return await failRun(
          eventLimitError(
            log.events,
            preloadedSnapshot?.effectiveRestoredEventCount ?? 0
          ),
          ''
        );
      }
      const hasRunStarted =
        preloadedSnapshot !== undefined ||
        deltaBaseCount > 0 ||
        log.events.some((event) => event.eventType === 'run_started');
      if (!hasRunStarted) {
        try {
          startWorkflowCompile(runInput);
          startReplayPayloadCache(runInput);
          span?.addEvent('workflow.run_started.create.start', {
            'workflow.run_started.skip_preload': startHookFirstDelivery,
          });
          const started = await createEvent(runStartedRequest(), {
            requestId,
            // No preload: the World still returns the skipped-slot report,
            // which is all this response needs to carry.
            ...(startHookFirstDelivery ? { skipPreload: true as const } : {}),
          });
          recordAcceptedStartHookCandidate(
            runInput,
            started.run ?? { runId },
            span
          );
          ownRunStartedCommitted = true;
          run = started.run ?? run;
          maxEventsLimit = clampMaxEvents(started.maxEvents);
          runStartedReceivedAtMs = Date.now();
          if (resumeTracking) {
            resumeTracking.setupSource = 'run_started';
          }
        } catch (err) {
          // A refused `start({ hook })` candidate: nothing ran and
          // it never becomes a run. Narrowed to the two admission
          // answers; every other error keeps its handling below.
          if (ackRefusedStartHookCandidate(err, runInput, runId, span)) {
            return undefined;
          }
          // The start-hook fast path assumed the log held only the run's
          // creation. A fence refusal says the run has moved past it (an
          // earlier delivery started it, or the run ended in-band): nothing
          // was written, so set up again from a full load, which decides from
          // the log. The restart is not a run-ahead one, so run-ahead stays
          // on.
          if (
            startHookFirstDelivery &&
            (OrchestratorSupersededError.is(err) || writer.isSuperseded)
          ) {
            span?.setAttributes(
              Attribute.WorkflowStartHookFirstDeliveryFallback('fence')
            );
            runtimeLogger.info(
              'Start Hook first delivery: run_started refused, setting up again from a full load',
              {
                workflowRunId: runId,
                reason: 'fence',
                message: err instanceof Error ? err.message : String(err),
              }
            );
            restartInPlace();
            return await orchestrate();
          }
          // A World may answer a run that already started with a conflict
          // rather than a fence refusal (it checks the run's state first),
          // and a conflict alone does not say the run finished. This delivery
          // never read the log, so, as turbo does, it restarts from a full
          // load on any conflict (see `restartAfterStartConflict`) instead of
          // acknowledging the message that may be the run's only driver. An
          // expiry is terminal in every World and keeps the acknowledgement
          // below.
          if (startHookFirstDelivery && EntityConflictError.is(err)) {
            startHookStartConflict = true;
            span?.setAttributes(
              Attribute.WorkflowStartHookFirstDeliveryFallback('conflict')
            );
            throw err;
          }
          // The run started between this delivery's load and its write: not
          // finished, so the delivery continues from a fresh load (see
          // `restartAfterStartConflict`) instead of acknowledging.
          if (isRunAlreadyStartedError(err)) throw err;
          if (EntityConflictError.is(err) || RunExpiredError.is(err)) {
            // On the span too: this is the one answer that ends a start Hook
            // first delivery without a load.
            if (startHookFirstDelivery) {
              span?.setAttributes(
                Attribute.WorkflowStartHookFirstDeliveryRunEnded(true)
              );
            }
            runtimeLogger.info('Run already finished during setup, skipping', {
              workflowRunId: runId,
              message: err.message,
            });
            return undefined;
          }
          if (!(await recordWorkflowSetupFailure(err))) {
            throw err;
          }
          return undefined;
        }
        // The log now holds the run's own start (and, after a
        // resilient start, its creation). A start Hook candidate's first
        // delivery folded it in with the write's report; a report that
        // stopped short, or left a hole, still needs the load.
        if (startHookFirstDelivery && logBehind) {
          span?.setAttributes(
            Attribute.WorkflowStartHookFirstDeliveryFallback('report')
          );
          runtimeLogger.info(
            'Start Hook first delivery: run_started report incomplete, loading the log',
            { workflowRunId: runId, reason: 'report' }
          );
        }
        if (!startHookFirstDelivery || logBehind) await fullLoad();
        // The deployment check the start Hook first delivery
        // skipped: the run exists now, so a re-queued wake on
        // its own deployment needs no `runInput`.
        if (
          startHookFirstDelivery &&
          run &&
          (await guardRunDeployment(run)) !== 'continue'
        ) {
          return undefined;
        }
      } else {
        noteReplayedFirstDelivery();
        // A redelivery of a candidate's first message whose
        // `run_started` committed but whose answer was lost (a 503
        // `in-band-outcome-unknown`, a crash): the loaded run must
        // echo the token too before any code runs, through the same
        // setup-failure path as a fresh start.
        try {
          recordAcceptedStartHookCandidate(
            runInput,
            run ?? { runId },
            span,
            'run_load'
          );
        } catch (err) {
          if (!(await recordWorkflowSetupFailure(err))) {
            throw err;
          }
          return undefined;
        }
        if (resumeTracking) {
          resumeTracking.setupSource = 'event_load';
        }
      }
    }
    assert(run, 'Workflow run must be loaded before replay');
    assert(log, 'The event log is loaded before replay');
    invocationStartedClean =
      preloadedSnapshot === undefined &&
      deltaBaseCount === 0 &&
      log.events.every(
        (e) =>
          e.eventType === 'run_created' ||
          e.eventType === 'run_started' ||
          e.eventType === 'attr_set' ||
          isSealedNoopEvent(e)
      );
    // The run's creation: its `run_created`, or the `run_started`
    // that created it at the first slot (`isRunCreationEvent`).
    const runCreated = log.events.find(isRunCreationEvent);
    const createdInput =
      runCreated && 'eventData' in runCreated
        ? (runCreated.eventData as { input?: unknown } | undefined)?.input
        : undefined;
    // A log without its creation (a legacy run, or a World
    // whose log starts later), or whose creation was listed
    // without its input, takes the input from the run. When
    // restoring a QuickJS VM snapshot from a tail load, the
    // workflow arguments are already in the snapshot heap (and a
    // restore failure refetches the full log including
    // `run_created`), so skip the extra `runs.get(resolveData: 'all')`.
    let runInputValue: unknown;
    try {
      runInputValue =
        createdInput !== undefined
          ? createdInput
          : preloadedSnapshot !== undefined
            ? run.input
            : turbo && runInput
              ? runInput.input
              : (
                  await world.runs.get(runId, {
                    resolveData: 'all',
                  })
                ).input;
    } catch (err) {
      if (!(await recordWorkflowSetupFailure(err))) throw err;
      return undefined;
    }
    const runStarted = log.events.find(
      (event) => event.eventType === 'run_started'
    );
    workflowRun = {
      ...run,
      input: runInputValue,
      status: 'running',
      output: undefined,
      error: undefined,
      completedAt: undefined,
      startedAt: run.startedAt ?? runStarted?.createdAt ?? new Date(),
    } as WorkflowRun;
    workflowStartedAt = +(workflowRun.startedAt as Date);
    startWorkflowCompile(workflowRun);
    const runForMessages = workflowRun;
    sendUnsentMessages = () => sendOwedMessages(runForMessages);
    sendHandoffTimers = armCreatedWaitTimers;
    span?.setAttributes({
      ...Attribute.WorkflowRunStatus('running'),
      ...Attribute.WorkflowStartedAt(workflowStartedAt),
    });

    // Legacy lazy hook resume: an older producer sent the
    // payload on this message only. The orchestrator writes
    // the `hook_received` itself (in-band), deduplicated by
    // `resumeId`.
    if (
      hookInput &&
      !log.events.some(
        (event) =>
          event.eventType === 'hook_received' &&
          event.resumeId === hookInput.resumeId
      )
    ) {
      let occurredAt: Date | undefined;
      try {
        occurredAt = new Date(decodeTime(hookInput.resumeId));
      } catch {
        occurredAt = undefined;
      }
      try {
        await createEvent(
          {
            eventType: 'hook_received',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            correlationId: hookInput.hookId,
            eventData: {
              token: hookInput.token,
              payload: hookInput.payload,
            },
          },
          {
            requestId,
            occurredAt,
            resumeId: hookInput.resumeId,
            resumePayloadDigest: hookInput.payloadDigest,
          }
        );
        span?.setAttributes(Attribute.HookResilientResumeMaterialized(true));
      } catch (err) {
        if (HookNotFoundError.is(err) || RunExpiredError.is(err)) {
          return undefined;
        }
        throw err;
      }
      await loadAfter();
    }

    let resolvedWorkflowCode: ResolvedWorkflowCode;
    try {
      resolvedWorkflowCode = await resolveWorkflowCodeForRun(
        workflowCode,
        workflowRun,
        () => encryptionKey.value,
        world,
        async () => {}
      );
    } catch (err) {
      if (!(await recordWorkflowSetupFailure(err))) {
        throw err;
      }
      return undefined;
    }
    const effectiveWorkflowCode = resolvedWorkflowCode.code;
    const dynamicWorkflowMetadata = resolvedWorkflowCode.dynamicWorkflow;
    if (dynamicWorkflowMetadata) {
      span?.setAttributes({
        ...Attribute.WorkflowDynamic(true),
        ...Attribute.WorkflowDynamicSourceHash(
          dynamicWorkflowMetadata.sourceHash
        ),
      });
      runLogger.info('Executing stored dynamic workflow code', {
        sourceHash: dynamicWorkflowMetadata.sourceHash,
      });
    }
    const dynamicWorkflowScripts =
      dynamicWorkflowMetadata && !useQuickJSVm(workflowRun)
        ? compileDynamicWorkflowBundle(
            effectiveWorkflowCode,
            workflowRun.workflowName
          )
        : undefined;

    // --- QuickJS VM engine dispatch ---
    if (useQuickJSVm(workflowRun)) {
      const { runWorkflowWithQuickJS } = await import(
        './quickjs-entrypoint.js'
      );
      // Out here, because an error below fails the run. A deployment that lacks
      // the engine, or cannot compile it, leaves the delivery to be retried.
      await getCompactQuickJSEngine();
      try {
        const quickjsResult = await runWorkflowWithQuickJS({
          workflowCode: effectiveWorkflowCode,
          replayRecoveryReporter: divergences.length
            ? replayRecoveryReporter
            : undefined,
          workflowName,
          workflowRun,
          getEncryptionKey: () => encryptionKey.value,
          host: {
            writer,
            ownerMessageId: creatorMessageId,
            stepResends,
            continueInNextDelivery: () => {
              continuation.exit = 'quickjs-continue';
              return wakeSelf();
            },
            log: preloadedSnapshot
              ? { preloadedSnapshot }
              : {
                  preloadedEvents: log.events,
                  preloadedEventsComplete: true,
                  preloadedCursor: log.cursor,
                  ...(snapshotAlreadyProbed ? { snapshotAlreadyProbed } : {}),
                },
          },
          runInput,
          parentSpan: span,
          maxEventsLimit,
          namespace,
          nextTraceCarrier,
          waitContinuation,
          quickjsBaseline,
          loadAsset,
          deliveryAttempt: creatorDeliveryCount,
          armsNearDueWaits: mayHoldCoalescedTimer,
          onStepResent: noteResent,
          recovery: recoveryDelivery,
          inlineDeadlineMs: invocationStartTime + noInlineReplayAfterMs,
          requestId,
          // Recovery must check the freshly loaded log without speculation.
          runAheadDepth:
            isRunAheadDisabledFor(world) ||
            runAheadRestarts > 0 ||
            divergences.length > 0
              ? 0
              : getRunAheadDepth(),
          // As on the node engine below.
          speculativeDecisions:
            world.capabilities?.consumedThrough === true &&
            !isRunAheadLiveOrderDisabledFor(world) &&
            allowsSpeculativeDecisions(
              workflowRun.executionContext as
                | Record<string, unknown>
                | undefined
            ),
          onStepMessageSent: noteStepMessageSent,
          onWaitTimerSent: (correlationId) => timedWaits.add(correlationId),
          completedWaits,
          invocationStartedClean: invocationStartedClean === true,
          runStartedReceivedAtMs,
          ...(resumeTracking ? { resumeTracking } : {}),
          ...(wakeUpWaits.size > 0 ? { wakeUpWaits } : {}),
          ...(turboRunStarted && runReadyBarrier
            ? {
                turbo: {
                  runStarted: turboRunStarted,
                  runReadyBarrier,
                  optimistic: turboOptimistic,
                },
              }
            : {}),
        });
        if (quickjsResult?.timeoutSeconds !== undefined) {
          await wakeSelf(undefined, quickjsResult.timeoutSeconds);
        }
        resumeTracking = undefined;
        return undefined;
      } catch (err) {
        if (
          OrchestratorSupersededError.is(err) ||
          turboStartFailure ||
          QuickJSAssetError.is(err) ||
          isRetryableWorldError(err) ||
          isQueueSendFailure(err) ||
          // Run-ahead stopped the pass: the delivery restarts in place.
          RunAheadStopError.is(err) ||
          RunAheadStopError.is(writer.stopCause)
        ) {
          throw err;
        }
        if (await runEndedUnderReplay(err)) return undefined;
        if (ReplayDivergenceError.is(err)) {
          // A speculative write can still invalidate this pass. Settle
          // it before deciding whether the log itself diverged.
          await awaitRunReady();
          await writer.idle();
          if (writer.stopCause) throw writer.stopCause;
          const recovery = recordDivergence(err);
          if (recovery.type === 'recover') return 'retry-divergence';
          return await failRun(
            recovery.error,
            effectiveWorkflowCode,
            {
              count: recovery.divergenceCount,
              eventIds: recovery.divergenceEventIds,
            },
            recovery.logFields
          );
        }
        return await failRun(err, effectiveWorkflowCode);
      }
    }

    span?.setAttributes(Attribute.WorkflowVm('node'));

    let session: WorkflowSession | null = null;
    const continuationStore = await getContinuationStore.value;
    // Restoration is useful on a cold delivery. Retained sessions still
    // take the normal in-memory path inside the invocation.
    let continuationProbe = preloadedNodeContinuationLoaded
      ? Promise.resolve(preloadedNodeContinuation)
      : continuationStore?.load().catch(() => undefined);
    const continuedHookIds = new Set<string>();

    // Inline steps run as background work of this delivery,
    // so the VM keeps advancing (a due timer, a hook payload,
    // a sibling's outcome) while a body runs. Their writes
    // and the live feed's events are buffered and folded into
    // the log only between passes, never under a replay.
    type InlineSettled = {
      spec: InlineStepSpec;
      outcome: PromiseSettledResult<Awaited<ReturnType<typeof executeStep>>>;
    };
    const inFlight = new Map<string, Promise<void>>();
    // Every step whose body this delivery started. A body can
    // settle while a pass replays, before its outcome is
    // folded in, and that pass must not read the step as an
    // unfinished inline step to run again.
    const ranInline = new Set<string>();
    // Inline steps whose retry moved to the background, with
    // the attempt whose `step_retrying` moved it. Marked when
    // that `step_retrying` is sent: every later event of the
    // step comes from its own message, written out-of-band.
    const retriedInBackground = new Map<string, number>();
    /**
     * Whether only this delivery writes the events of step `id`
     * (or, given `event`, whether this delivery wrote it): a
     * step whose body it started, until a retry moves the step
     * to its own message. After that, only the events of the
     * attempts it ran are its own. The run-ahead gate, the
     * hazard check and the live feed's echo filter all decide
     * from this.
     */
    const isSelfWrittenStep = (id: string, event?: Event): boolean => {
      if (!ranInline.has(id)) return false;
      const movedAt = retriedInBackground.get(id);
      if (movedAt === undefined) return true;
      const attempt = (event?.eventData as { attempt?: unknown } | undefined)
        ?.attempt;
      return typeof attempt === 'number' && attempt <= movedAt;
    };
    /** The steps whose events only this delivery writes. */
    const selfWrittenStepIds = (): string[] =>
      [...ranInline].filter((id) => isSelfWrittenStep(id));
    /**
     * Whether a live-feed event is this delivery's own write
     * echoed back, so it brings the workflow nothing new: a
     * slot its own write was answered with, an event of one of
     * its inline steps (only this delivery writes those, until
     * a retry moves the step to its own message), or one
     * already in the log.
     *
     * On a run that allows speculative decisions another
     * writer's event can take the position the log holds one of
     * this delivery's speculative events at, and the workflow
     * may be waiting on it (a payload that aborts the step in
     * flight): the position alone does not make it known.
     */
    const isOwnEvent = (event: Event): boolean => {
      const slot = eventIdToSlot(event.eventId);
      if (slot !== null && ownSlots.has(slot)) return true;
      if (speculativeDecisions && slot !== null && speculativeSlots.has(slot)) {
        const own = speculationsBySlot.get(slot)?.event;
        return (
          own !== undefined &&
          own.eventType === event.eventType &&
          own.correlationId === event.correlationId
        );
      }
      // Turbo: the run's creation and this delivery's
      // backgrounded start, echoed before they joined the log.
      if (
        turbo &&
        (event.eventType === 'run_created' || event.eventType === 'run_started')
      ) {
        return true;
      }
      if (
        event.eventType.startsWith('step_') &&
        event.correlationId !== undefined &&
        isSelfWrittenStep(event.correlationId, event)
      ) {
        return true;
      }
      return log?.events.some((e) => e.eventId === event.eventId) ?? false;
    };
    const settledInline: InlineSettled[] = [];
    /**
     * Outcomes of inline steps being written on the awaited
     * path (a step started at a boundary that was not inert):
     * sent, and not yet answered. The workflow consumes such
     * an outcome only once it committed, at a slot below
     * every speculative event placed while it is in flight.
     */
    let awaitedOutcomeWrites = 0;
    // Creation commits still in flight while the bodies they
    // create run (turbo's `optimisticCreation`), a fan-out's
    // later creation batches, and step dispatches sent next to
    // inline bodies. No pass decides, and the delivery does not
    // end, before they settled.
    const creationsInFlight = new Set<Promise<unknown>>();
    // A fan-out's later creation batches not yet queued on
    // the writer (`commitInChunks().queued`). An inline step's
    // outcome waits for them, so it is queued behind every
    // creation batch rather than between two of them, where
    // it would hold up the background creations behind it.
    const creationBatchesQueuing = new Set<Promise<void>>();
    // Why a fan-out's later creation batches, or a step
    // dispatch that runs next to inline bodies, failed. The
    // delivery fails with it, so its redelivery writes and
    // sends what is missing.
    let trailingCreationFailure: unknown;
    /**
     * Tracks a creation batch or step dispatch that settles
     * in the background of the delivery: in
     * `creationsInFlight` until it settles, its failure kept
     * in `trailingCreationFailure`.
     */
    const trackInFlightCreation = (work: Promise<unknown>): void => {
      const inFlightCreation = work.then(
        () => {},
        (error: unknown) => {
          trailingCreationFailure ??= error;
          notifyProgress();
        }
      );
      creationsInFlight.add(inFlightCreation);
      void inFlightCreation.then(() =>
        creationsInFlight.delete(inFlightCreation)
      );
    };
    // The longest backoff of the inline starts this delivery
    // had refused for load. Once every body has settled the
    // delivery defers the run by it.
    let throttledSeconds: number | undefined;
    const pendingAbsorbs: Array<Parameters<typeof absorbWrite>[0]> = [];
    const pendingFeedEvents: Event[] = [];
    let liveFeed: LiveLogFeed | undefined;
    /** Removes the live feed's listener on the writer's commits. */
    let stopFeedActivity: (() => void) | undefined;
    // Set when an inline step finished with stream writes
    // still flushing; the delivery hands off once no body runs.
    let pendingStreamOps = false;
    type InlineProgress =
      | {
          type: 'return';
          result: { timeoutSeconds: number } | undefined;
        }
      | { type: 'reload-full' }
      | { type: 'continue'; retainSession: boolean };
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
    /** Folds the buffered live feed events into the log. */
    const flushFeedEvents = (): void => {
      if (pendingFeedEvents.length === 0) return;
      const events = pendingFeedEvents.splice(0);
      for (const event of events) {
        // The feed echoes this delivery's own writes too,
        // some before their answers: the writer counts
        // each position once (`observeEvent`).
        writer.observeEvent(event);
        checkRunAheadHazard(event, 'live feed');
      }
      // A speculative position is the delivery's own until
      // its write confirms or repairs it (`foldReadEvents`).
      // With a repair due nothing is folded: the repair
      // rebuilds the log from what committed.
      if (!runAheadRepair) foldReadIntoLog(events, 'feed');
    };
    /** Folds buffered feed events and inline writes into the log. */
    const flushPending = (): void => {
      if (!log) return;
      if (turboStartLanded) absorbWrite(turboStartLanded);
      flushFeedEvents();
      if (pendingAbsorbs.length > 0) {
        const results = pendingAbsorbs.splice(0);
        results.sort(
          (a, b) =>
            (eventIdToSlot(a.event?.eventId ?? '') ?? 0) -
            (eventIdToSlot(b.event?.eventId ?? '') ?? 0)
        );
        for (const result of results) absorbWrite(result);
      }
    };
    /** Waits for the next settle, feed event or due timer. */
    const waitForProgress = async (): Promise<void> => {
      if (progressDirty) {
        progressDirty = false;
        return;
      }
      const timer = log ? nextTimerAt(log.events, waitDueAtMs) : {};
      const delayMs =
        timer.nextTimerAtMs === undefined
          ? undefined
          : timerDelayMs(timer.nextTimerAtMs - Date.now());
      let handle: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        progressWaiter = resolve;
        if (delayMs !== undefined) {
          handle = progressTimer = setTimeout(resolve, delayMs);
        }
      });
      if (handle) clearTimeout(handle);
      if (progressTimer === handle) progressTimer = undefined;
      progressWaiter = undefined;
      progressDirty = false;
    };
    /** Starts the live feed from the loaded log, once. */
    const ensureLiveFeed = (): void => {
      if (liveFeed || !log) return;
      liveFeed = new LiveLogFeed(world, runId, {
        // From the highest confirmed position: a speculative
        // event sits at a predicted slot, and another
        // writer's event that takes that slot must still be
        // offered.
        afterSlot: slotSnapshot().eventCount ?? 0,
        cursor: log.cursor,
        pollIntervalMs: getOrchestratorPollIntervalMs(),
        feedPollIntervalMs: getOrchestratorFeedPollIntervalMs(),
        onEvents: (events) => {
          pendingFeedEvents.push(...events);
          notifyProgress();
        },
        // Ends a linger waiting on a push that will not come.
        onFeedDown: notifyProgress,
        onWorldError: (error) => writer.noteWorldError(error),
      });
      liveFeed.start();
      // Without a push, the poll's backoff starts over on each write of
      // this delivery (see `LiveLogFeed.noteActivity`).
      const feed = liveFeed;
      stopFeedActivity = writer.addCommitListener(() => feed.noteActivity());
    };
    /** Lets every running inline body settle; stops the feed. */
    const drainInline = async (): Promise<void> => {
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()]);
      }
      // A fan-out's later creation batches and their step
      // messages go out before the delivery ends.
      while (creationsInFlight.size > 0) {
        await Promise.allSettled([...creationsInFlight]);
      }
      // Speculative outcome writes settle before the delivery
      // ends, whichever way it ends.
      await settleRunAhead();
      stopFeedActivity?.();
      stopFeedActivity = undefined;
      liveFeed?.stop();
      liveFeed = undefined;
      if (trailingCreationFailure !== undefined) {
        throw trailingCreationFailure;
      }
    };

    /**
     * Whether the log holds an event above what the latest
     * pass consumed that this delivery did not write.
     */
    const hasUnconsumedForeignEvent = (events: readonly Event[]): boolean =>
      events.some((event) => {
        const slot = eventIdToSlot(event.eventId);
        return (
          slot !== null &&
          slot > passConsumedSlot &&
          !ownSlots.has(slot) &&
          !speculativeSlots.has(slot) &&
          event.eventType !== 'noop'
        );
      });

    // --- Run-ahead (runtime/out-of-band-observation.ts) ---
    // At a boundary whose classification is inert, an inline
    // step's outcome is handed to the workflow as soon as its
    // body returns, while its `step_completed`/`step_failed`
    // is still in flight, so consecutive steps overlap their
    // writes. At most `runAheadDepth` such writes are
    // unconfirmed at once. Every write still goes through the
    // in-band writer in decision order, and a speculative one
    // is a required write: any failure stops the writer, so
    // nothing is written from a speculative state after it.
    // The World stores an in-band write at the time the
    // orchestrator chose (`Storage.events`), so the workflow can
    // see that time before the write commits. One found not to
    // is excluded for the rest of the process.
    // Off for the rest of a delivery that run-ahead stopped once.
    const runAheadDepth =
      isRunAheadDisabledFor(world) || runAheadRestarts > 0
        ? 0
        : getRunAheadDepth();
    /**
     * Whether this delivery decides ahead of its writes
     * beside other writers: the run allows speculative
     * decisions (`allowsSpeculativeDecisions`), and the World
     * stores `consumedThrough`, so a replay consumes another
     * writer's event that lands below run-ahead writes where
     * this delivery did (`./consumption-order.ts`). Every
     * run-ahead write of the delivery then carries a mark;
     * otherwise none does, and the log replays in slot order.
     * Read once: a log must not hold an unmarked speculative
     * event beside marked ones.
     */
    const speculativeDecisions =
      world.capabilities?.consumedThrough === true &&
      !isRunAheadLiveOrderDisabledFor(world) &&
      allowsSpeculativeDecisions(
        workflowRun?.executionContext as Record<string, unknown> | undefined
      );
    const marksOn = speculativeDecisions;
    /**
     * Inline steps whose body wrote an event to this run's log
     * itself: a step-initiated abort, or `resumeHook()` on a
     * hook of this run. The event committed before the body
     * returned, so no run-ahead hands the step's outcome to
     * the workflow ahead of it.
     */
    const wroteToOwnRun = new Set<string>();
    /** The last `consumedThrough` sent: marks never decrease. */
    let lastConsumedThrough = 0;
    /**
     * The `consumedThrough` of a write the workflow consumes
     * now, ahead of its commit: the highest slot the log holds
     * a committed event at. Every one of those precedes the
     * write in the consumption order, and each is in the log
     * before the pass that hands the write to the workflow.
     * Whatever commits above it and below the slot the write
     * takes (another writer's event, or a write of this
     * delivery whose answer has not been folded in) the
     * workflow consumes afterwards.
     *
     * Read from the log, not from the writer's own count of
     * what it was answered: an answer reaches the log a few
     * turns of the event loop after the writer has it, and a
     * mark that named it could cover an event the workflow has
     * not been handed yet.
     *
     * `atLeast` raises it to an event the write depends on
     * that is committed but not folded in yet: a step's outcome
     * names its own start, so no replay consumes the outcome
     * before the step's creation.
     */
    const consumedThroughNow = (atLeast = 0): { consumedThrough?: number } => {
      if (!marksOn) return {};
      lastConsumedThrough = Math.max(
        lastConsumedThrough,
        slotSnapshot().eventCount ?? 0,
        atLeast
      );
      return { consumedThrough: lastConsumedThrough };
    };
    /**
     * Steps whose creation this delivery wrote ahead: that
     * event carries a mark of its own, so it precedes the
     * step's outcome by its slot.
     */
    const createdAhead = new Set<string>();
    /**
     * The inline steps whose outcome was written ahead and is
     * not in the log yet: its copy joins the log once the
     * step's body has settled and the delivery takes the step
     * in (`awaitInlineProgress`). No pass runs before that
     * (see the loop).
     */
    const outcomesAheadNotTaken = new Set<string>();
    /**
     * What a step's outcome names at least: the slot of the
     * step's own creation and start, written on the awaited
     * path and answered. They committed before the outcome
     * was made, and their answer joins the log before the
     * next pass, so no replay consumes the outcome before
     * them.
     */
    const ownStartSlotOf = (correlationId: string | undefined): number =>
      correlationId === undefined || createdAhead.has(correlationId)
        ? 0
        : (ownStepStartSlots.get(correlationId) ?? 0);
    /**
     * Stops a delivery whose World answered a marked write
     * without its mark: a replay of that log would consume in
     * slot order. Never again in this process for this World.
     */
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
    /** A speculative write in flight, by the slot it holds. */
    type Speculation = {
      event: Event;
      settled: Promise<void>;
    };
    /**
     * Steps whose speculative outcome is in flight: the steps
     * the workflow has moved past without a confirmed write.
     * `runAheadDepth` bounds them.
     */
    const unconfirmedOutcomes = (): Set<string> =>
      new Set(
        [...speculationsBySlot.values()].flatMap((s) =>
          (s.event.eventType === 'step_completed' ||
            s.event.eventType === 'step_failed') &&
          s.event.correlationId
            ? [s.event.correlationId]
            : []
        )
      );
    /**
     * Whether the delivery may run ahead: of the outcomes of
     * `stepIds` within the depth, or (without ids) start new
     * steps ahead of their creation's commit while the
     * outcomes in flight are within it.
     */
    const withinRunAheadDepth = (stepIds: readonly string[] = []): boolean => {
      if (runAheadRepair || runAheadFailure !== undefined || writer.isStopped) {
        return false;
      }
      const steps = unconfirmedOutcomes();
      for (const id of stepIds) steps.add(id);
      return steps.size <= runAheadDepth;
    };
    const speculationsBySlot = new Map<number, Speculation>();
    /** Set when a speculative write failed; the delivery stops. */
    let runAheadFailure: unknown;
    /**
     * The classifications under which speculative writes are
     * in flight: what may and may not land below them, each
     * with the count of its writes still in flight. A context
     * leaves once its last write settled, so the hazard check
     * reads at most the depth's worth of them, not one per
     * boundary the delivery ever ran ahead of.
     */
    const runAheadContexts = new Map<RunAheadContext, number>();
    /**
     * For each speculative event whose write committed at
     * another slot, the id it committed under.
     */
    const repairAliases = new Map<string, string>();
    /**
     * Hooks some boundary of the current run-ahead was
     * sensitive to: an event of one of them below a
     * speculative write is not admitted into a retained
     * session on repair.
     */
    const runAheadSensitiveHookIds = new Set<string>();
    /** Handed to the next resume of the retained session. */
    let pendingRebase: WorkflowSessionRebase | undefined;
    /**
     * Records that a speculative write is in flight under
     * `context`. Returns its release, called once the write
     * settled (after its own commit checks ran).
     */
    const noteRunAheadContext = (context: RunAheadContext): (() => void) => {
      runAheadContexts.set(context, (runAheadContexts.get(context) ?? 0) + 1);
      runAheadStats.contextsMax = Math.max(
        runAheadStats.contextsMax,
        runAheadContexts.size
      );
      for (const id of context.sensitiveHookIds) {
        runAheadSensitiveHookIds.add(id);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (runAheadContexts.get(context) ?? 0) - 1;
        if (left > 0) runAheadContexts.set(context, left);
        else runAheadContexts.delete(context);
      };
    };
    const runAheadStats = {
      runAhead: 0,
      drained: 0,
      depthCap: 0,
      failureStops: 0,
      hazardStops: 0,
      /**
       * Repairs: another writer took a slot a speculative
       * write was placed at, so its events are re-placed.
       * Counted once per repair, by what found it first.
       */
      repairs: 0,
      repairsByCause: {
        feed: 0,
        outcome: 0,
        creation: 0,
        response: 0,
        read: 0,
      },
      /** Wall time spent repairing, in milliseconds. */
      repairMs: 0,
      /** Repairs whose retained session survived them. */
      repairsRetained: 0,
      /** Repairs that had to read the log after all. */
      repairReads: 0,
      /**
       * The most classifications in flight at once: what one
       * hazard check reads. At most one per speculative write
       * in flight, so it stays within the depth however long
       * the delivery runs.
       */
      contextsMax: 0,
    };
    const markRunAheadRepair = (
      cause: 'feed' | 'outcome' | 'creation' | 'response' | 'read'
    ): void => {
      if (runAheadRepair) return;
      runAheadRepair = true;
      runAheadStats.repairs++;
      runAheadStats.repairsByCause[cause]++;
      recordRunAheadSpan();
    };
    noteDisplacedSpeculation = markRunAheadRepair;
    /**
     * The slot the next speculative write is placed at: the
     * writer's prediction, and never at or below a position
     * the log already holds or an unconfirmed speculative
     * write was predicted at. Two events must not share an
     * id (the log keeps one per id and would drop the
     * second), and speculative events must sit in the order
     * their writes were queued, which is the order they
     * commit in and the order the workflow consumed them.
     * When the prediction is exact this changes nothing.
     */
    const nextSpeculativeSlot = (): number =>
      speculativeSlotFor({
        predicted: writer.predictNextSlot(),
        heldMaxSlot: log ? indexOf(log.events).maxSlot() : undefined,
        unconfirmedSlots: speculativeSlots,
      });
    const outOfBandBoundaries = {
      inert: 0,
      speculative: 0,
      observedHook: 0,
      unknownHook: 0,
      abortSignal: 0,
      systemHook: 0,
      externalStep: 0,
      waitDue: 0,
    };
    const recordRunAheadSpan = (): void => {
      span?.setAttributes({
        'workflow.out_of_band.inert_boundaries': outOfBandBoundaries.inert,
        'workflow.out_of_band.speculative_boundaries':
          outOfBandBoundaries.speculative,
        'workflow.run_ahead.speculative_decisions': speculativeDecisions,
        'workflow.out_of_band.observed_hook_boundaries':
          outOfBandBoundaries.observedHook,
        'workflow.out_of_band.unknown_hook_boundaries':
          outOfBandBoundaries.unknownHook,
        'workflow.out_of_band.abort_signal_boundaries':
          outOfBandBoundaries.abortSignal,
        'workflow.out_of_band.system_hook_boundaries':
          outOfBandBoundaries.systemHook,
        'workflow.out_of_band.external_step_boundaries':
          outOfBandBoundaries.externalStep,
        'workflow.out_of_band.wait_due_boundaries': outOfBandBoundaries.waitDue,
        'workflow.run_ahead.depth': runAheadDepth,
        'workflow.run_ahead.boundaries': runAheadStats.runAhead,
        'workflow.run_ahead.drained_boundaries': runAheadStats.drained,
        'workflow.run_ahead.depth_cap_steps': runAheadStats.depthCap,
        'workflow.run_ahead.failure_stops': runAheadStats.failureStops,
        'workflow.run_ahead.hazard_stops': runAheadStats.hazardStops,
        'workflow.run_ahead.repairs': runAheadStats.repairs,
        'workflow.run_ahead.repairs.feed': runAheadStats.repairsByCause.feed,
        'workflow.run_ahead.repairs.outcome':
          runAheadStats.repairsByCause.outcome,
        'workflow.run_ahead.repairs.creation':
          runAheadStats.repairsByCause.creation,
        'workflow.run_ahead.repairs.response':
          runAheadStats.repairsByCause.response,
        'workflow.run_ahead.repairs.read': runAheadStats.repairsByCause.read,
        'workflow.run_ahead.repair_ms': runAheadStats.repairMs,
        'workflow.run_ahead.repairs_retained': runAheadStats.repairsRetained,
        'workflow.run_ahead.repair_reads': runAheadStats.repairReads,
        'workflow.run_ahead.contexts_max': runAheadStats.contextsMax,
      });
    };
    /**
     * Stops the delivery on an event that lands below an
     * unconfirmed speculative write and would have made the
     * boundary it ran ahead of path-changing. The
     * classification and the in-band fence rule this out, so
     * it detects a classification gap rather than recovering
     * from one, and it is loud. The writer stops the
     * delivery's further decisions; writes that committed
     * together with the one that reported the event (a
     * coalesced run-ahead group) are already in the log, and
     * the cold replay that follows reads them.
     */
    function checkRunAheadHazard(event: Event, source: string): void {
      if (speculationsBySlot.size === 0) return;
      // The writes carry `consumedThrough`: whatever another
      // writer placed below them is consumed after them, live
      // and on replay, so it changes no decision already made.
      if (speculativeDecisions) return;
      // Every step this delivery runs inline writes its own
      // events, until a retry moves it to its own message; the
      // hooks are those any boundary still in flight was
      // sensitive to. Answered per id rather than copied into
      // new sets: this runs for every feed event and every
      // reported event while a speculative write is in flight,
      // and the delivery's steps grow with the run.
      //
      // Only the contexts of writes still in flight are read,
      // where every context since the last drain once was. That
      // is narrower on purpose, and changes no verdict that
      // matters:
      // - An event below a write that settled was already
      //   judged against that write's context: the writer runs
      //   the write's `verify` (its skipped-slot report through
      //   this check) before the write settles and releases the
      //   context. A foreign event there also displaced the
      //   write's predicted slot, which is a repair.
      // - A context's `sensitiveHookIds` are empty: contexts
      //   are only made at inert boundaries, and a hook
      //   `runAheadContextFor` counts as sensitive (observed,
      //   unknown, or an AbortController's) makes a boundary not
      //   inert. Dropping a context drops no hook.
      // - Every step a settled boundary ran here is in
      //   `ranInline`, which `isSelfWrittenStep` reads. The one
      //   step it no longer covers is one a settled boundary
      //   counted as its own but this delivery never ran inline
      //   (it became a background step, say, because the inline
      //   margin passed between the classification and the
      //   plan). Its events come from its own message, so the
      //   boundary's inert verdict was wrong about it, and
      //   reporting them is what this check is for.
      const contexts = [...runAheadContexts.keys()];
      const sensitiveHookIds = {
        has: (id: string) =>
          contexts.some((context) => context.sensitiveHookIds.has(id)),
      };
      const selfStepIds = {
        has: (id: string) =>
          isSelfWrittenStep(id) ||
          (!retriedInBackground.has(id) &&
            contexts.some((context) => context.selfStepIds.has(id))),
      };
      const reason = runAheadHazard(
        event,
        { sensitiveHookIds, selfStepIds },
        (below) =>
          isOwnOrKnownEvent(below) ||
          (below.eventType.startsWith('step_') &&
            below.correlationId !== undefined &&
            isSelfWrittenStep(below.correlationId, below))
      );
      if (!reason) return;
      runAheadStats.hazardStops++;
      recordRunAheadSpan();
      // An error, not a warning: the boundaries were classified so
      // that no such event could land, so this is a classification
      // gap, and the writes already committed above the event were
      // decided without it. The stop keeps further decisions from
      // the World; it cannot take back those.
      runLogger.error(
        'Run-ahead stopped: an event that could change the workflow landed below a speculative write',
        {
          possibleLogCorruption: true,
          reason,
          source,
          eventType: event.eventType,
          eventId: event.eventId,
          correlationId: event.correlationId,
          speculativeSlots: [...speculativeSlots],
        }
      );
      // What the delivery decided from here on stops; the
      // outcomes of steps it already ran, and whose start
      // committed, still get written, so the redelivery
      // that decides from the log runs none of them again.
      // Not thrown: this runs inside write checks, and the
      // loop acts on `runAheadFailure`.
      const stop = new RunAheadStopError(reason);
      writer.stopDecisions(stop, mayStillWriteAfterHazard);
      runAheadFailure ??= stop;
      notifyProgress();
    }
    /**
     * Steps whose `step_started` committed in a speculative
     * creation batch (the others are in the log).
     */
    const committedStarts = new Set<string>();
    /** What became of the start of each body a failed batch started. */
    const startReports = new BatchStartReports(runId);
    /**
     * What a delivery stopped by a hazard may still write:
     * the outcome of a step whose start committed. Anything
     * else is a decision made from the speculative view.
     */
    function mayStillWriteAfterHazard(
      events: readonly CreateEventRequest[]
    ): boolean {
      return events.every((event) => {
        if (
          event.eventType !== 'step_completed' &&
          event.eventType !== 'step_failed' &&
          event.eventType !== 'step_retrying'
        ) {
          return false;
        }
        const id = event.correlationId;
        if (id === undefined) return false;
        if (committedStarts.has(id)) return true;
        const committedStart = (e: Event | undefined) =>
          e?.eventType === 'step_started' &&
          e.correlationId === id &&
          !speculativeEvents.has(e);
        return (
          (log?.events.some(committedStart) ?? false) ||
          pendingAbsorbs.some((r) => committedStart(r.event)) ||
          repairWrites.some((r) => committedStart(r.event))
        );
      });
    }
    /**
     * Whether `event` is this delivery's own write, or one the
     * log already holds: neither can change the workflow.
     */
    function isOwnOrKnownEvent(event: Event): boolean {
      const slot = eventIdToSlot(event.eventId);
      if (slot !== null && speculativeSlots.has(slot)) {
        // Another writer can hold a position the workflow
        // consumed a speculative event at.
        const own = speculationsBySlot.get(slot)?.event;
        return (
          own !== undefined &&
          own.eventType === event.eventType &&
          own.correlationId === event.correlationId
        );
      }
      if (slot !== null && ownSlots.has(slot)) return true;
      return log?.events.some((e) => e.eventId === event.eventId) ?? false;
    }
    /** Waits for every speculative write in flight to settle. */
    async function settleRunAhead(): Promise<void> {
      while (speculationsBySlot.size > 0) {
        await Promise.allSettled(
          [...speculationsBySlot.values()].map((s) => s.settled)
        );
      }
    }
    /**
     * Called when a call to the World failed since the last
     * drain (`writer.drainDue`), before the next pass replays
     * and before a suspension is handled: every write queued
     * in the writer settles, speculative ones included, also
     * those inline bodies still running queue meanwhile (a
     * write the World failed is sent again, see
     * `InBandWriter`). Nothing is decided ahead of the writes
     * of a World that is failing, so when it recovers as few
     * decisions as possible were made from writes it never
     * took, and as few bodies run again. Not charged to the
     * replay budget. Resolves whether anything was in flight
     * when it began.
     */
    async function drainAfterWorldError(): Promise<boolean> {
      const hadWork = writer.hasQueuedWork || speculationsBySlot.size > 0;
      // Debug: a definite refusal (a rate call's 425, say) is routine; an
      // outage shows as the writer's warn on each write it sends again.
      runtimeLogger.debug(
        'World error; draining queued in-band writes before deciding more',
        {
          workflowRunId: runId,
          queuedWrites: writer.hasQueuedWork,
          speculativeWrites: speculationsBySlot.size,
          inlineStepsRunning: inFlight.size,
        }
      );
      replayBudget.pause();
      try {
        await writer.drain(settleRunAhead);
      } finally {
        replayBudget.resume();
      }
      span?.setAttributes(worldErrorSpanAttributes(worldErrorStats));
      return hadWork;
    }
    /**
     * Drains run-ahead before a decision that must not be
     * taken from a speculative view: every speculative write
     * settles, and a failure stops the delivery. Returns
     * whether the log must be reloaded first.
     */
    async function drainRunAhead(): Promise<'clean' | 'repair'> {
      await settleRunAhead();
      if (runAheadFailure !== undefined) throw runAheadFailure;
      writer.assertActive();
      runAheadContexts.clear();
      return runAheadRepair ? 'repair' : 'clean';
    }
    /** Repairs the log before a pass, when a repair is due. */
    async function repairRunAheadIfDue(): Promise<void> {
      if (!runAheadRepair) return;
      await settleRunAhead();
      if (runAheadFailure !== undefined) throw runAheadFailure;
      await repairRunAhead();
    }
    /**
     * Puts a repaired run-ahead's log right. Its speculative
     * events leave the log, and the responses of its writes
     * take their place: each write's committed event, and the
     * skipped-slot report of whatever another writer placed
     * below it. A write names only confirmed positions (see
     * `slotSnapshot`), so the reports cover every slot the
     * speculative events were predicted at, and the log is
     * rebuilt without reading it again. Only a report that
     * came back incomplete, or a hole left after the merge,
     * sends it to a read. The writer's count is unaffected: it
     * tracked what each write allocated.
     *
     * The retained session survives when all the other writer
     * placed below its speculative events is inert to it (see
     * `admitBelowSpeculation`): its next resume takes the
     * corrected log as a rebase rather than a cold replay.
     */
    async function repairRunAhead(): Promise<void> {
      const startedAt = Date.now();
      await writer.idle();
      await settleRunAhead();
      runAheadRepair = false;
      speculativeSlots.clear();
      assert(log, 'The event log is loaded to repair run-ahead');
      if (speculativeEvents.size > 0) {
        for (let i = log.events.length - 1; i >= 0; i--) {
          if (speculativeEvents.has(log.events[i]!)) {
            log.events.splice(i, 1);
          }
        }
      }
      speculativeEvents.clear();
      const writes = [...repairWrites.splice(0), ...pendingAbsorbs.splice(0)];
      let complete = true;
      for (const write of writes) {
        if (write.hasMore) {
          complete = false;
          continue;
        }
        const merged = [
          ...(write.events ?? []),
          ...(write.event ? [write.event] : []),
        ];
        for (const event of merged) prepareReplayEvent(event);
        if (write.event) {
          const slot = eventIdToSlot(write.event.eventId);
          if (slot !== null) ownSlots.add(slot);
        }
        indexOf(log.events).merge(merged);
      }
      const readLog = !complete || indexOf(log.events).slotGap() !== undefined;
      if (readLog) {
        runAheadStats.repairReads++;
        await loadAfter();
      }
      // A rebase covers speculative events shifted up, by
      // what another writer placed below them. One that
      // committed below its predicted slot was placed past
      // the position it took; the session replays from cold
      // over the rebuilt log instead.
      if (committedBelowPrediction(repairAliases)) session = null;
      if (session) {
        const sensitive = new Set(runAheadSensitiveHookIds);
        pendingRebase = {
          aliases: new Map(repairAliases),
          admitBelow: (event) => admitBelowSpeculation(event, sensitive),
        };
      }
      runtimeLogger.debug('Run-ahead repaired', {
        workflowRunId: runId,
        writes: writes.length,
        readLog,
        rebased: pendingRebase !== undefined,
      });
      repairAliases.clear();
      runAheadSensitiveHookIds.clear();
      runAheadStats.repairMs += Date.now() - startedAt;
      recordRunAheadSpan();
    }
    /**
     * Writes an inline step's outcome ahead: returns at once
     * with the event the workflow consumes, at the slot the
     * write takes unless another writer appends first, and
     * with the time the World records for it (`occurredAt`).
     * The commit is checked before any later write is sent.
     */
    function writeOutcomeAhead(
      data: CreateEventRequest,
      params: CreateEventParams | undefined,
      context: RunAheadContext
    ): EventResult {
      const occurredAt = new Date();
      const slot = nextSpeculativeSlot();
      const mark = consumedThroughNow(ownStartSlotOf(data.correlationId));
      const event = {
        ...data,
        runId,
        eventId: slotToEventId(slot),
        createdAt: occurredAt,
        ...mark,
      } as Event;
      speculativeSlots.add(slot);
      speculativeEvents.add(event);
      everSpeculative.add(event);
      if (data.correlationId) outcomesAheadNotTaken.add(data.correlationId);
      const releaseContext = noteRunAheadContext(context);
      const commit = writer.createAhead(
        data,
        {
          ...params,
          ...slotSnapshot(),
          resolveData: REPLAY_RESOLVE_DATA,
          occurredAt,
          ...mark,
        },
        (result) => {
          const committed = result.event;
          for (const below of result.events ?? []) {
            checkRunAheadHazard(below, 'skipped-slot report');
          }
          if (!committed || +new Date(committed.createdAt) !== +occurredAt) {
            // The World keeps its own time for in-band
            // writes, so the workflow read a different
            // `Date.now()` than replay will. Never again in
            // this process for this World.
            disableRunAheadFor(world);
            throw new RunAheadStopError(
              'the World does not record an in-band write at its occurredAt'
            );
          }
          checkConsumedThrough(committed, mark.consumedThrough);
          if (eventIdToSlot(committed.eventId) !== slot) {
            repairAliases.set(event.eventId, committed.eventId);
            markRunAheadRepair('outcome');
          }
        }
      );
      const settled = commit.then(
        (result) => {
          releaseContext();
          speculativeSlots.delete(slot);
          speculationsBySlot.delete(slot);
          if (!runAheadRepair) {
            speculativeEvents.delete(event);
            pendingAbsorbs.push(result);
          } else {
            repairWrites.push(result);
          }
          notifyProgress();
        },
        (error: unknown) => {
          releaseContext();
          speculationsBySlot.delete(slot);
          if (runAheadFailure === undefined) {
            runAheadStats.failureStops++;
            recordRunAheadSpan();
          }
          runAheadFailure ??= error;
          notifyProgress();
        }
      );
      speculationsBySlot.set(slot, { event, settled });
      return { event };
    }
    /**
     * Writes a boundary's step creations (each new inline
     * step's `step_created` and first `step_started`, one
     * batch) ahead: their events join the log at the slots
     * they take unless another writer appends first, and the
     * bodies start at once. The commit is checked as an
     * outcome's is (see {@link writeOutcomeAhead}).
     */
    function writeCreationAhead(
      events: readonly CreateEventRequest[],
      context: RunAheadContext
    ): Map<string, StartedInBatch> {
      assert(log, 'The event log is loaded to run ahead');
      const occurredAt = new Date();
      const first = nextSpeculativeSlot();
      const mark = consumedThroughNow();
      const speculative = events.map(
        (data, index) =>
          ({
            ...data,
            runId,
            eventId: slotToEventId(first + index),
            createdAt: occurredAt,
            ...mark,
          }) as Event
      );
      for (const event of events) {
        if (event.correlationId) createdAhead.add(event.correlationId);
      }
      const releaseContext = noteRunAheadContext(context);
      const postSentAtMs = Date.now();
      // The steps whose start the World answered this batch with, once it
      // answered at all.
      let answeredStarts: Set<string> | undefined;
      const verifyCreation = (result: EventBatchResult) => {
        answeredStarts = new Set(
          result.results.flatMap((item) =>
            item.error === undefined &&
            item.event.eventType === 'step_started' &&
            item.event.correlationId
              ? [item.event.correlationId]
              : []
          )
        );
        for (const below of result.events ?? []) {
          checkRunAheadHazard(below, 'skipped-slot report');
        }
        result.results.forEach((item, index) => {
          if (
            item.error === undefined &&
            item.event.eventType === 'step_started' &&
            item.event.correlationId
          ) {
            committedStarts.add(item.event.correlationId);
          }
          if (item.error !== undefined) {
            throw new RunAheadStopError(
              `a speculative ${events[index]?.eventType} was refused (${item.status}: ${item.message})`
            );
          }
          if (+new Date(item.event.createdAt) !== +occurredAt) {
            disableRunAheadFor(world);
            throw new RunAheadStopError(
              'the World does not record an in-band write at its occurredAt'
            );
          }
          checkConsumedThrough(item.event, mark.consumedThrough);
          if (eventIdToSlot(item.event.eventId) !== first + index) {
            const predicted = speculative[index];
            if (predicted) {
              repairAliases.set(predicted.eventId, item.event.eventId);
            }
            markRunAheadRepair('creation');
          }
        });
      };
      const commit = writer.createBatchAhead(
        events.map((event) => ({
          event,
          occurredAt,
          ...mark,
          ...(event.eventType === 'step_started'
            ? { computeInstanceId: getComputeInstanceId() }
            : {}),
        })),
        {
          ...slotSnapshot(),
          ...(requestId ? { requestId } : {}),
        },
        verifyCreation
      );
      const settled = commit.then(
        (result) => {
          releaseContext();
          speculative.forEach((_, index) => {
            speculativeSlots.delete(first + index);
            speculationsBySlot.delete(first + index);
          });
          {
            const items: typeof repairWrites = [];
            let firstItem = true;
            for (const item of result.results) {
              if (item.error !== undefined) continue;
              items.push({
                event: item.event,
                ...(firstItem
                  ? {
                      events: result.events,
                      hasMore: result.hasMore,
                    }
                  : {}),
              });
              firstItem = false;
            }
            if (!runAheadRepair) {
              for (const event of speculative) {
                speculativeEvents.delete(event);
              }
              pendingAbsorbs.push(...items);
            } else {
              repairWrites.push(...items);
            }
          }
          notifyProgress();
        },
        (error: unknown) => {
          releaseContext();
          speculative.forEach((_, index) => {
            speculationsBySlot.delete(first + index);
          });
          // Each body of the batch is handed a start that has not committed
          // (`startedFromBatch`), so the executor settles no write of its
          // own. Say per body that enters user code what became of its
          // start.
          startReports.batchFailed({
            starts: speculative.flatMap((event) => {
              if (event.eventType !== 'step_started' || !event.correlationId) {
                return [];
              }
              const data = event.eventData as
                | { stepName?: string; attempt?: number }
                | undefined;
              return [
                {
                  stepId: event.correlationId,
                  stepName: data?.stepName,
                  attempt: data?.attempt,
                },
              ];
            }),
            answered: answeredStarts,
            error,
          });
          if (runAheadFailure === undefined) {
            runAheadStats.failureStops++;
            recordRunAheadSpan();
          }
          runAheadFailure ??= error;
          notifyProgress();
        }
      );
      const starts = new Map<string, StartedInBatch>();
      speculative.forEach((event, index) => {
        speculativeSlots.add(first + index);
        speculativeEvents.add(event);
        everSpeculative.add(event);
        speculationsBySlot.set(first + index, {
          event,
          settled,
        });
        prepareReplayEvent(event);
        if (event.eventType === 'step_started' && event.correlationId) {
          starts.set(event.correlationId, {
            event,
            postSentAtMs,
            completedAtMs: postSentAtMs,
          });
        }
      });
      indexOf(log.events).merge(speculative);
      return starts;
    }
    const inlineDeadlineMs = invocationStartTime + noInlineReplayAfterMs;
    const inlineMarginMs = getInlineStepDeadlineMarginMs();

    /**
     * Keeps a delivery that has nothing left to run live
     * while the run waits on work done elsewhere, or on a
     * wait due soon enough (see `orchestratorLingerUntil`).
     * Resolves `true` once another writer appended an event
     * or a wait fell due, so the caller runs another pass,
     * which completes the wait in process, and `false` when
     * the time ran out without either, or the live feed is
     * not (or stops being) live: lingering on the tail poll
     * alone holds the invocation for a poll's latency, and
     * misses another writer's event (a hook resume, a
     * cancel) for as long.
     *
     * A linger taken for a wait arms the run's timers first,
     * as `awaitInlineProgress` does: the delivery completes
     * the wait itself while it is alive, and the timer
     * covers the wait if the delivery dies first. They are
     * the timers the suspend would arm (`timedWaits` keeps
     * each to one send), so a linger sends no timer the
     * suspend would not have sent.
     */
    const lingerTimes = new LingerTimes();
    const lingerForExternalWork = async (
      observedHookIds?: ReadonlySet<string>
    ): Promise<boolean> => {
      if (!world.events.subscribe || !log) return false;
      // A background step gets the full window, open hooks alone the
      // shorter hook window, and a wait due within the wait window and
      // before the inline deadline keeps the delivery until it is due.
      // An idle completion hook is not external work.
      const work = externalWorkOf(log.events, observedHookIds);
      const linger = orchestratorLingerUntil({
        work,
        nextWaitAtMs: nextTimerAt(log.events, waitDueAtMs).nextTimerAtMs,
        nowMs: Date.now(),
        capMs: inlineDeadlineMs - inlineMarginMs,
      });
      if (!linger) return false;
      const { untilMs } = linger;
      ensureLiveFeed();
      if (!liveFeed?.isLive) {
        runtimeLogger.debug('Not lingering: live event feed is down', {
          workflowRunId: runId,
        });
        return false;
      }
      if (linger.forWait) {
        await armNearDueTimers(log.events);
        await armTimers(log.events);
      }
      const kind = lingerKindOf(linger, work);
      const startedAtMs = Date.now();
      const lingered = (): number => {
        const ms = Date.now() - startedAtMs;
        span?.setAttributes(lingerTimes.add(kind, ms));
        return ms;
      };
      // Waiting is not replay work.
      replayBudget.pause();
      try {
        while (true) {
          const remainingMs = untilMs - Date.now();
          if (remainingMs <= 0) break;
          let handle: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            waitForProgress(),
            new Promise<void>((resolve) => {
              handle = setTimeout(resolve, timerDelayMs(remainingMs));
            }),
          ]);
          clearTimeout(handle);
          stopWaitingForProgress();
          if (
            pendingFeedEvents.some((event) => !isOwnEvent(event)) ||
            dueWaits(log.events, Date.now(), wakeUpWaits, lockDue).length > 0
          ) {
            runtimeLogger.debug('Lingering delivery resumed', {
              workflowRunId: runId,
              kind,
              lingeredMs: lingered(),
            });
            return true;
          }
          if (!liveFeed?.isLive) {
            runtimeLogger.debug(
              'Lingering delivery ended: live event feed went down',
              {
                workflowRunId: runId,
                kind,
                lingeredMs: lingered(),
              }
            );
            return false;
          }
        }
      } finally {
        replayBudget.resume();
      }
      runtimeLogger.debug('Lingering delivery found no new work', {
        workflowRunId: runId,
        kind,
        lingeredMs: lingered(),
      });
      return false;
    };

    /**
     * Waits in this delivery for the slot of the nearest rate limit call
     * that is due within `getOrchestratorRateWaitMs` and before the inline
     * deadline, so the call goes ahead at its slot instead of a queue delay
     * later. Its timer is sent first: if this process dies while it waits,
     * the queue still wakes the run, and a timer that arrives after the call
     * went ahead finds it acquired and arms nothing. Resolves `true` once it
     * waited, so the caller runs another pass, which completes the call.
     *
     * It stops early for anything the run should see first: another wait
     * falling due (a `sleep()` the call races, due before the slot), or an
     * event another writer appends (a hook payload, a background step's
     * outcome). Otherwise the pass after the wait would record the call
     * ahead of them, and a race would resolve the wrong way.
     */
    const waitForNearRateSlot = async (): Promise<boolean> => {
      if (!log) return false;
      const windowMs = getOrchestratorRateWaitMs();
      if (windowMs <= 0) return false;
      const now = Date.now();
      const latestMs = Math.min(
        now + windowMs,
        inlineDeadlineMs - inlineMarginMs
      );
      const slots = openWaits(log.events)
        .filter(
          (wait) =>
            wait.kind === 'rate' &&
            wait.resumeAtMs > now &&
            wait.resumeAtMs + RATE_SLOT_MARGIN_MS <= latestMs
        )
        .map((wait) => wait.resumeAtMs);
      if (slots.length === 0) return false;
      const untilMs = Math.min(...slots) + RATE_SLOT_MARGIN_MS;
      await armNearDueTimers(log.events);
      await armTimers(log.events);
      if (world.events.subscribe) ensureLiveFeed();
      runtimeLogger.debug('Waiting in process for a rate limit slot', {
        workflowRunId: runId,
        waitMs: untilMs - now,
      });
      // Waiting is not replay work.
      replayBudget.pause();
      try {
        while (true) {
          const remainingMs = untilMs - Date.now();
          if (remainingMs <= 0) break;
          let handle: ReturnType<typeof setTimeout> | undefined;
          // Wakes on the slot's own timer too, so it is checked below.
          await Promise.race([
            waitForProgress(),
            new Promise<void>((resolve) => {
              handle = setTimeout(resolve, timerDelayMs(remainingMs));
            }),
          ]);
          clearTimeout(handle);
          stopWaitingForProgress();
          const nowMs = Date.now();
          if (
            pendingFeedEvents.some((event) => !isOwnEvent(event)) ||
            dueWaits(log.events, nowMs, wakeUpWaits, lockDue).some(
              (wait) => wait.kind !== 'rate'
            )
          ) {
            runtimeLogger.debug('In-process rate limit wait ended early', {
              workflowRunId: runId,
              waitedMs: nowMs - now,
            });
            break;
          }
        }
      } finally {
        replayBudget.resume();
      }
      return true;
    };

    /** Throws `MaxEventsExceededError` for a log at the run's ceiling. */
    const enforceEventLimit = (events: readonly Event[]): void => {
      if (maxEventsLimit === undefined) return;
      const workflowEventCount = deltaBaseCount + countWorkflowEvents(events);
      if (workflowEventCount >= maxEventsLimit) {
        throw eventLimitError(events);
      }
      maybeWarnApproachingEventLimit({
        runId,
        workflowName,
        eventCount: workflowEventCount,
        limit: maxEventsLimit,
        isQuickJS: false,
      });
    };

    // Main loop: replay, decide, write, run inline steps.
    try {
      while (true) {
        loopIteration++;
        assert(log, 'The event log is loaded in the loop');

        if (replayBudget.isExhausted()) {
          await handleReplayBudgetExhausted({
            runId,
            workflowName,
            requestId,
            attempt: metadata.attempt,
            limitMs: replayBudget.configuredLimitMs,
            slotSnapshot: slotSnapshot(),
            runSpecVersion: run.specVersion,
            writeEvent: (data, params) => writeInBand(data, params),
            namespace,
          });
          return undefined;
        }

        // Hand off before the function's deadline: the next
        // delivery continues from the log. Not while an inline
        // step is in flight: this delivery cannot end before the
        // step does (the drain below waits for it), so the
        // handoff would only stop the run from reacting to events
        // until then. The handoff comes at the first pass with
        // nothing in flight.
        if (Date.now() >= inlineDeadlineMs && inFlight.size === 0) {
          runtimeLogger.info(
            'Invocation deadline reached, handing the run to the next delivery',
            {
              workflowRunId: runId,
              loopIteration,
              elapsedMs: Date.now() - invocationStartTime,
            }
          );
          continuation.exit = 'deadline';
          await wakeSelf();
          return undefined;
        }

        let replayStart = 0;
        try {
          if (writer.drainDue) await drainAfterWorldError();
          await repairRunAheadIfDue();
          flushPending();
          // A write folded in just now can have committed where
          // a speculative event was placed.
          await repairRunAheadIfDue();
          if (logBehind) {
            await loadAfter();
            // So can the page just read: the repair runs
            // before a pass over a log that left an event out.
            await repairRunAheadIfDue();
          }
          assert(log, 'The event log is loaded in the loop');
          if (hasRecordedTerminalRunEvent(log.events, runId)) {
            recordTerminalRun(world, runId);
            return undefined;
          }

          // Complete elapsed waits. `wait_completed` resolves a
          // promise, so it is consumed only after it commits,
          // behind whatever its report says landed below it.
          let due = dueWaits(log.events, Date.now(), wakeUpWaits, lockDue);
          // A run that allows speculative decisions runs ahead
          // past a wait about to come due. Once one is due, its
          // completion is decided from a confirmed log: the
          // speculative writes settle first, and whatever they
          // report is folded in, as at a boundary that is not
          // inert.
          if (
            due.length > 0 &&
            (speculationsBySlot.size > 0 || runAheadRepair)
          ) {
            if ((await drainRunAhead()) === 'repair') {
              await repairRunAhead();
            }
            await writer.idle();
            flushPending();
            await repairRunAheadIfDue();
            if (logBehind) {
              await loadAfter();
              await repairRunAheadIfDue();
            }
            assert(log, 'The event log is loaded in the loop');
            if (hasRecordedTerminalRunEvent(log.events, runId)) {
              recordTerminalRun(world, runId);
              return undefined;
            }
            due = dueWaits(log.events, Date.now(), wakeUpWaits, lockDue);
          }
          // Each completed wait's chain gets its next timer before the
          // completion commits (`chainTimersBeforeCompletion`): a
          // failure after the commit would leave the redelivery not
          // knowing this delivery completed the wait.
          if (due.length > 0) {
            await sendWaitTimers(
              chainTimersBeforeCompletion({
                openWaits: openWaits(log.events),
                completing: due.map((wait) => wait.correlationId),
              }).filter((next) => !timedWaits.has(next.correlationId))
            );
          }
          // Consecutive due rate calls write their `rate_acquired` at once,
          // so the writer sends them in one batch (see
          // `InBandWriter.create`); consecutive waiting lock calls are asked
          // at once too, so each claim goes out as soon as the one before it
          // settles (lock writes are never batched). Each is still consumed
          // in order.
          const acquiring = new Map<
            OpenWait,
            Promise<EventResult | undefined>
          >();
          for (const [index, wait] of due.entries()) {
            if (
              (wait.kind === 'rate' || wait.kind === 'lock') &&
              !acquiring.has(wait)
            ) {
              for (const next of due.slice(index)) {
                if (next.kind !== wait.kind) break;
                wakeUpWaits.delete(next.correlationId);
                const acquired =
                  next.kind === 'rate' ? acquireRate(next) : acquireLock(next);
                // Awaited in order below; a later one may settle first.
                acquired.catch(() => {});
                acquiring.set(next, acquired);
              }
            }
            wakeUpWaits.delete(wait.correlationId);
            const completed =
              wait.kind === 'rate' || wait.kind === 'lock'
                ? await acquiring.get(wait)
                : await createEvent(
                    {
                      eventType: 'wait_completed' as const,
                      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
                      correlationId: wait.correlationId,
                      eventData: { resumeAt: wait.resumeAt },
                    },
                    { requestId }
                  );
            if (completed === undefined) continue;
            if (
              consumeOwnResolvingWrite(
                indexOf(log.events),
                preparedResult(completed)
              ).type === 'reload'
            ) {
              session = null;
              await fullLoad();
            }
          }
          assert(log, 'The event log is loaded in the loop');
          // The next timer of each chain whose wait this pass completed
          // goes out now, not at suspend: this delivery may end in a
          // handoff first, and the next delivery does not know which
          // waits this one completed.
          if (due.length > 0) await armTimers(log.events, 'other-chains');

          // Run-ahead places an outcome at the slot its write
          // will take, so the log can hold it above a
          // position this delivery's writer is still about
          // to fill (a sibling step's start queued ahead of
          // it). That is no hole: let the speculative writes
          // and everything queued before them commit, and
          // fold them in, before judging the log.
          //
          // The same holds, without a hole to show for it,
          // while an inline step's outcome is being written on
          // the awaited path: the workflow consumes it only
          // once it committed, below every speculative event
          // placed since it was sent. Another writer's event
          // can take the slot it was expected at and make the
          // log look dense, and a pass over that log would
          // hand the workflow a later outcome first, which no
          // replay of the committed log does.
          if (
            speculationsBySlot.size > 0 &&
            (awaitedOutcomeWrites > 0 ||
              (deltaBaseCount === 0 &&
                indexOf(log.events).slotGap() !== undefined))
          ) {
            if ((await drainRunAhead()) === 'repair') {
              await repairRunAhead();
            }
            await writer.idle();
            flushPending();
            await repairRunAheadIfDue();
          }
          // A dense log, which the index answers without a pass, has
          // nothing to settle. When booted from a continuation cursor
          // (`deltaBaseCount > 0`), slots `1..deltaBaseCount` live in the
          // skipped prefix and are not a hole.
          if (
            deltaBaseCount === 0 &&
            indexOf(log.events).slotGap() !== undefined
          ) {
            const settled = await settleEventSlotGap(
              runId,
              { events: log.events, cursor: log.cursor },
              { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR }
            );
            if (settled.log.events !== log.events) {
              session = null;
            }
            log = {
              events: settled.log.events,
              cursor: settled.log.cursor,
            };
            if (settled.gap !== undefined) {
              throw new CorruptedEventLogError(
                `Event log for run ${runId} has a hole at slot ${settled.gap.firstMissingSlot}: ${settled.gap.missingCount} of the ${settled.gap.maxSlot} slots up to the log's maximum hold no event.`
              );
            }
          }
          if (hasRecordedTerminalRunEvent(log.events, runId)) {
            recordTerminalRun(world, runId);
            return undefined;
          }

          // An outcome written ahead since the last pass is not
          // in the log until its step is taken in. Its mark
          // names what the log held when it was made, so the
          // workflow consumes it before whatever joined the log
          // since: an awaited write's answer, or an event a
          // read brought (the outcome can be made while that
          // read is out). A pass over the log without it
          // would hand the workflow those events first, which
          // no replay of the committed log does. The step is
          // taken in first.
          if (outcomesAheadNotTaken.size > 0) {
            const taken = await awaitInlineProgress(workflowRun);
            if (taken.type === 'return') return taken.result;
            if (taken.type === 'reload-full') await reloadAfterInline();
            continue;
          }
          enforceEventLimit(log.events);
          const replayedEvents = log.events;
          maybeWarnRepeatedSteps({
            runId,
            workflowName,
            events: replayedEvents,
            eventCount: () => countWorkflowEvents(replayedEvents),
          });
          maybeWarnRepeatedRetryExhaustion({
            runId,
            workflowName,
            events: log.events,
          });

          runtimeLogger.debug('Starting workflow execution', {
            workflowRunId: runId,
            loopIteration,
            eventCount: log.events.length,
            executionMode: session ? 'retained' : 'replay',
          });
          replayStart = Date.now();
          if (resumeTracking) {
            resumeTracking.replayStartedAtMs ??= replayStart;
          }
          const replayPayloadCache = startReplayPayloadCache(workflowRun);
          assert(
            replayPayloadCache,
            'Node workflow replay requires payload preparation'
          );
          let payloadPrewarm = deferReplayPreparation
            ? undefined
            : replayPayloadCache.prewarm(workflowRun, log.events);
          passConsumedSlot = indexOf(log.events).maxSlot() ?? 0;
          const rebase = pendingRebase;
          pendingRebase = undefined;
          // The workflow consumes the log in the order the
          // run consumed it, which a run-ahead write's
          // `consumedThrough` can place apart from slot order.
          const consumed = orderConsumed(log.events);
          let workflowResult: WorkflowResumeResult = session
            ? await resumeWorkflow(session, consumed, rebase)
            : { type: 'replay' };
          if (rebase && workflowResult.type !== 'replay') {
            runAheadStats.repairsRetained++;
            recordRunAheadSpan();
          }
          const servedByRetained =
            session !== null && workflowResult.type !== 'replay';
          if (workflowResult.type === 'replay') {
            session = null;
            const compiled = startWorkflowCompile(workflowRun);
            assert(
              compiled || dynamicWorkflowScripts,
              'Node workflow replay requires compiled scripts'
            );
            const restore = await continuationProbe;
            continuationProbe = undefined;
            const useDeltaRestore = deltaBaseCount > 0 && Boolean(restore);
            const count = useDeltaRestore ? 0 : (restore?.prefixLength ?? 0);
            payloadPrewarm ??= replayPayloadCache.prewarm(
              workflowRun,
              log.events,
              Number.isSafeInteger(count) &&
                count >= 0 &&
                count <= log.events.length
                ? count
                : 0
            );
            deferReplayPreparation = false;
            const currentRun = workflowRun;
            const runNodeReplay = async (
              currentEvents: Event[],
              nodeContinuationsOpt:
                | { restore?: NodeContinuation; deltaOnly?: boolean }
                | undefined
            ) =>
              replayWorkflow({
                ...(nodeContinuationsOpt
                  ? { nodeContinuations: nodeContinuationsOpt }
                  : {}),
                workflowCode: effectiveWorkflowCode,
                workflowRun: currentRun,
                events: currentEvents,
                encryptionKey: await encryptionKey.value,
                replayPayloadCache,
                ...((compiled ?? dynamicWorkflowScripts)
                  ? {
                      compiledWorkflowScripts: await (compiled ??
                        dynamicWorkflowScripts),
                    }
                  : {}),
                worldCapabilities: world.capabilities,
                drainPendingQueue: pendingQueueDrain(world, (data, params) =>
                  writeInBand(data, params)
                ),
                // `start({ hook })` runs: the body's createHook with the start
                // token binds to the Hook the admission created. Undefined for
                // every other run.
                startHook: resolveRunStartHook({
                  events: currentEvents,
                  workflowRun: currentRun,
                  runInput,
                }),
              });
            if (useDeltaRestore) {
              try {
                workflowResult = await runNodeReplay(
                  consumed,
                  continuationStore && !dynamicWorkflowScripts
                    ? { restore, deltaOnly: true }
                    : undefined
                );
              } catch (deltaErr) {
                if (!(deltaErr instanceof NodeContinuationRejected)) {
                  throw deltaErr;
                }
                runtimeLogger.info(
                  'Node runtime: rejected delta workflow continuation, falling back to full load',
                  {
                    workflowRunId: runId,
                    reason: String(
                      (deltaErr.cause as Error | undefined)?.message ??
                        deltaErr.message
                    ),
                  }
                );
                const reloaded = await fullLoad();
                payloadPrewarm = replayPayloadCache.prewarm(
                  currentRun,
                  reloaded.events,
                  0
                );
                workflowResult = await runNodeReplay(
                  orderConsumed(reloaded.events),
                  continuationStore && !dynamicWorkflowScripts ? {} : undefined
                );
              }
            } else {
              workflowResult = await runNodeReplay(
                consumed,
                continuationStore && !dynamicWorkflowScripts
                  ? { restore }
                  : undefined
              );
            }
          }
          await payloadPrewarm;

          if (workflowResult.type === 'completed') {
            replayRecoveryReporter.activate();
            let completed: EventResult;
            try {
              completed = await createEvent(
                {
                  eventType: 'run_completed',
                  specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
                  eventData: { output: workflowResult.output },
                },
                { requestId }
              );
            } catch (err) {
              if (EntityConflictError.is(err) || RunExpiredError.is(err)) {
                runtimeLogger.info(
                  'Tried completing workflow run, but run has already finished.',
                  { workflowRunId: runId, message: err.message }
                );
                return undefined;
              }
              throw err;
            }
            recordTerminalRun(world, runId);
            await continuationStore?.delete().catch(() => undefined);
            // An out-of-band terminal event (a `run_cancelled`,
            // or a `run_failed` from a step's invocation) can
            // land below this one; the first terminal event by
            // position decides the run. Only announce a
            // completion the World recorded as the outcome.
            const recordedStatus = completed.run?.status;
            if (
              recordedStatus !== undefined &&
              recordedStatus !== 'completed'
            ) {
              runtimeLogger.info(
                'Run reached another terminal state first; not dispatching completion hooks',
                { workflowRunId: runId, status: recordedStatus }
              );
              return undefined;
            }
            await afterRunCompleted(
              world,
              completed.run ?? workflowRun ?? runId,
              workflowName
            );
            span?.setAttributes({
              ...Attribute.WorkflowRunStatus('completed'),
            });
            return undefined;
          }

          replayRecoveryReporter.activate();
          const suspension = workflowResult.suspension;
          session = workflowResult.session;
          if (resumeTracking && suspension.stepCount > 0) {
            resumeTracking.nextStepEncounteredAtMs ??= Date.now();
          }
          const suspensionMessage = buildWorkflowSuspensionMessage(
            suspension.stepCount,
            suspension.hookCount,
            suspension.waitCount
          );
          if (suspensionMessage) {
            runtimeLogger.debug(suspensionMessage);
          }

          // A World error during the pass: what it decided
          // may rest on writes that had not committed, and
          // their answers may bring events it has not seen.
          // Once they settle, a cold pass decides again.
          if (writer.drainDue && (await drainAfterWorldError())) {
            session = null;
            pendingRebase = undefined;
            continue;
          }
          const outcome = await handleOrchestratorSuspension(
            suspension,
            workflowRun,
            log,
            Date.now() - replayStart,
            servedByRetained
          );
          if (outcome.type === 'return') {
            if (workflowResult.nodeContinuation && continuationStore) {
              const nc = workflowResult.nodeContinuation;
              if (log.cursor !== null && cursorEventIndex < nc.prefixLength) {
                await loadAfter().catch(() => undefined);
              }
              if (nc.attachedHooks !== undefined && log.cursor !== null) {
                if (cursorEventIndex === nc.prefixLength) {
                  nc.eventsCursor = log.cursor;
                } else if (
                  nc.prefixLength > deltaBaseCount &&
                  (log.cursor.startsWith('eid:') ||
                    log.cursor.startsWith('evnt_'))
                ) {
                  const boundaryEvent =
                    log.events[nc.prefixLength - deltaBaseCount - 1];
                  if (boundaryEvent?.eventId) {
                    nc.eventsCursor = log.cursor.startsWith('eid:')
                      ? `eid:${boundaryEvent.eventId}`
                      : boundaryEvent.eventId;
                  }
                } else if (
                  nc.prefixLength === deltaBaseCount &&
                  preloadedNodeContinuation?.eventsCursor
                ) {
                  nc.eventsCursor = preloadedNodeContinuation.eventsCursor;
                }
              }
              const storedBytes = await continuationStore
                .save(nc)
                .catch(() => undefined);
              if (storedBytes !== undefined) {
                runtimeLogger.debug('Stored Node workflow continuation', {
                  workflowRunId: runId,
                  storedBytes,
                  hasCursor: Boolean(nc.eventsCursor),
                });
              }
            }

            return outcome.result;
          }
          if (outcome.type === 'reload-full') {
            await reloadAfterInline();
          } else if (outcome.type === 'reload') {
            if (!outcome.retainSession) session = null;
            await loadAfter();
          } else if (!outcome.retainSession) {
            session = null;
          }
        } catch (err) {
          if (
            OrchestratorSupersededError.is(err) ||
            writer.isSuperseded ||
            // A failed turbo `run_started` stopped every
            // write; the delivery ends on its error.
            turboStartFailure ||
            // So did a speculative write that failed or
            // failed its check.
            RunAheadStopError.is(err) ||
            RunAheadStopError.is(writer.stopCause) ||
            runAheadFailure !== undefined
          ) {
            throw err;
          }
          if (isRetryableWorldError(err) || isQueueSendFailure(err)) {
            runLogger.warn(
              'Transient world error during replay; redelivering via queue instead of failing the run',
              {
                errorName: err instanceof Error ? err.name : 'UnknownError',
                errorMessage: err instanceof Error ? err.message : String(err),
                deliveryAttempt: metadata.attempt,
              }
            );
            throw err;
          }
          if (ReplayDivergenceError.is(err)) {
            const recovery = recordDivergence(err);
            if (recovery.type === 'fail') {
              return await failRun(
                recovery.error,
                effectiveWorkflowCode,
                {
                  count: recovery.divergenceCount,
                  eventIds: recovery.divergenceEventIds,
                },
                recovery.logFields
              );
            }
            // Recover in place: the next pass is a cold replay, in a fresh
            // VM, of a freshly loaded log. Speculative writes settle first,
            // as before any full load.
            await settleRunAhead();
            if (runAheadFailure !== undefined) throw runAheadFailure;
            if (runAheadRepair) await repairRunAhead();
            session = null;
            pendingRebase = undefined;
            await fullLoad();
            continue;
          }
          if (await runEndedUnderReplay(err)) return undefined;
          if (replayStart > 0) {
            replayRecoveryReporter.activate();
          }
          return await failRun(err, effectiveWorkflowCode);
        }
      }
    } finally {
      await drainInline();
    }

    /**
     * Reloads the log after inline steps whose outcomes could
     * not be folded into it. Speculative writes settle first.
     * A repair they made due rebuilds the log itself and may
     * keep the retained session (see `repairRunAhead`); a full
     * load replaces the log and the session.
     */
    async function reloadAfterInline(): Promise<void> {
      await settleRunAhead();
      if (runAheadFailure !== undefined) {
        throw runAheadFailure;
      }
      if (runAheadRepair) {
        await repairRunAhead();
      } else {
        session = null;
        await fullLoad();
      }
    }

    /**
     * Writes one suspension's decisions and runs what it
     * runs inline. Returns how the loop continues.
     */
    async function handleOrchestratorSuspension(
      suspension: WorkflowSuspension,
      run: WorkflowRun,
      loaded: LoadedEventLog,
      replayDurationMs: number,
      retained: boolean
    ): Promise<
      | {
          type: 'return';
          result: { timeoutSeconds: number } | undefined;
        }
      | { type: 'reload'; retainSession: boolean }
      | { type: 'reload-full' }
      | { type: 'continue'; retainSession: boolean }
    > {
      const compression =
        (run.specVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION;
      const hasAttributes = suspension.attributeCount > 0;
      // The log as the replay saw it, before this
      // suspension's own writes are folded in.
      const replayedEvents = loaded.events.slice();

      // Hooks, aborts, disposals and attribute writes.
      const otherItems = suspension.items.filter(
        (item) => item.type !== 'step' && item.type !== 'wait'
      );
      const hookAwaitingConflict = suspension.items.some(
        (item) =>
          item.type === 'hook' &&
          !item.hasCreatedEvent &&
          item.hasConflictAwaiter === true
      );
      if (runAheadFailure !== undefined) throw runAheadFailure;
      writer.assertActive();

      // --- Run-ahead gate ---
      // Whether an event another writer could append now can
      // change what this boundary leads to. Inert: the inline
      // steps it schedules may hand their outcomes to the
      // workflow before those commit. Not inert: nothing is
      // decided from a speculative view, so the speculative
      // writes in flight settle and their reports are taken
      // in, in log order, before this boundary writes.
      const gateRunnable = analyzeLogSteps(replayedEvents).filter(
        (step) => step.runnableInline && !ranInline.has(step.correlationId)
      );
      const gateMayInline =
        !hookAwaitingConflict &&
        mayStartInlineStep({
          nowMs: Date.now(),
          deadlineMs: inlineDeadlineMs,
          marginMs: inlineMarginMs,
        });
      const gateSlots = gateMayInline
        ? Math.max(0, getMaxInlineSteps() - gateRunnable.length - inFlight.size)
        : 0;
      const gateNewSteps = suspension.items.flatMap((item) =>
        item.type === 'step' && !item.hasCreatedEvent
          ? [item.correlationId]
          : []
      );
      // `ranInline` holds every step in flight here.
      const selfStepIds = new Set<string>([
        ...selfWrittenStepIds(),
        ...gateRunnable.map((step) => step.correlationId),
        ...gateNewSteps.slice(0, gateSlots),
      ]);
      const schedulesInline =
        (!hookAwaitingConflict && gateRunnable.length > 0) ||
        (gateMayInline && gateSlots > 0 && gateNewSteps.length > 0);
      const waitWindowEndMs = getRunAheadWaitWindowEndMs(
        Date.now(),
        inlineDeadlineMs
      );
      const observation = observeOutOfBandWriters({
        items: suspension.items,
        observedHookIds: suspension.observedHookIds,
        selfExecutedStepIds: selfStepIds,
        speculativeDecisions,
        waitDue:
          openWaits(replayedEvents).some(
            (wait) => wait.resumeAtMs <= waitWindowEndMs
          ) ||
          suspension.items.some(
            (item) =>
              item.type === 'wait' &&
              +new Date(item.resumeAt) <= waitWindowEndMs
          ),
      });
      let boundaryRunAhead: RunAheadContext | undefined;
      if (schedulesInline) {
        // A boundary run ahead of on a speculative decision is counted by
        // what was open at it, like one that waits for its writes.
        if (observation.inert && !observation.speculative) {
          outOfBandBoundaries.inert++;
        } else {
          if (observation.speculative) outOfBandBoundaries.speculative++;
          if (observation.observedHookCount > 0) {
            outOfBandBoundaries.observedHook++;
          }
          if (observation.unknownHookCount > 0) {
            outOfBandBoundaries.unknownHook++;
          }
          if (observation.abortSignalHookCount > 0) {
            outOfBandBoundaries.abortSignal++;
          }
          if (observation.systemHookCount > 0) {
            outOfBandBoundaries.systemHook++;
          }
          if (observation.externalStepCount > 0) {
            outOfBandBoundaries.externalStep++;
          }
          if (observation.waitDue) outOfBandBoundaries.waitDue++;
        }
        if (runAheadDepth > 0 && observation.inert) {
          runAheadStats.runAhead++;
          boundaryRunAhead = runAheadContextFor({
            observation,
            hookItems: suspension.items.flatMap((item) =>
              item.type === 'hook' ? [item] : []
            ),
            observedHookIds: suspension.observedHookIds,
            selfStepIds,
            speculativeDecisions,
          });
        } else if (runAheadDepth > 0) {
          runAheadStats.drained++;
        }
        recordRunAheadSpan();
      }
      if (
        !observation.inert &&
        (speculationsBySlot.size > 0 || runAheadRepair)
      ) {
        if ((await drainRunAhead()) === 'repair') {
          await repairRunAhead();
          return { type: 'continue', retainSession: false };
        }
        flushPending();
        // Something landed below the speculative writes:
        // the workflow takes it in before this boundary.
        if (log && hasUnconsumedForeignEvent(log.events)) {
          return { type: 'continue', retainSession: true };
        }
      }
      let hookResult: Awaited<ReturnType<typeof handleSuspension>> | undefined;
      if (otherItems.length > 0) {
        try {
          hookResult = await handleSuspension({
            suspension: Object.assign(
              Object.create(Object.getPrototypeOf(suspension)),
              suspension,
              { items: otherItems, steps: otherItems }
            ) as WorkflowSuspension,
            world,
            run,
            span,
            requestId,
            creatorMessageId,
            eventLog: loaded,
            replayRecoveryReporter,
            forceClaimVictimWakes,
            writeEvent: (data, params) => writeInBand(data, params),
          });
        } catch (suspensionError) {
          if (
            OrchestratorSupersededError.is(suspensionError) ||
            !FatalError.is(suspensionError)
          ) {
            throw suspensionError;
          }
          // Non-retryable, e.g. an attribute write the World
          // rejected as invalid. Redelivery would hit it
          // again, so fail the run.
          return {
            type: 'return',
            result: await failRun(suspensionError, effectiveWorkflowCode),
          };
        }
      }

      // A hook write settles awaiters in the workflow itself
      // (a conflict, an awaited registration). The workflow
      // observes that before anything else this suspension
      // would start, so continue while each pass makes
      // progress. The hook write is already folded into the
      // log (a fold that left a hole reads first, see
      // `logBehind`), so the next pass reads nothing more.
      if (hookResult && hookResult.hookConflictCorrelationIds.length > 0) {
        const fresh = hookResult.hookConflictCorrelationIds.filter(
          (id) => !continuedHookIds.has(id)
        );
        if (fresh.length > 0) {
          for (const id of fresh) continuedHookIds.add(id);
          return { type: 'continue', retainSession: true };
        }
        continuation.exit = 'hook-conflict';
        await wakeSelf();
        return { type: 'return', result: undefined };
      }
      // A rate limit call the World answered at once (`rate_acquired`, or
      // `rate_failed` past its timeout) settles its awaiter: the workflow
      // goes on over the committed event, as after a hook conflict. A call
      // that has to wait is a timer, armed at suspend.
      if (hookResult && hookResult.resolvedRateCorrelationIds.length > 0) {
        const fresh = hookResult.resolvedRateCorrelationIds.filter(
          (id) => !continuedHookIds.has(id)
        );
        if (fresh.length > 0) {
          for (const id of fresh) continuedHookIds.add(id);
          return { type: 'continue', retainSession: true };
        }
      }
      // Likewise a lock call the World settled at once (held now, or failed)
      // and a slot given back: the workflow goes on over the committed
      // event. A call that has to wait is a timer, armed at suspend.
      if (hookResult && hookResult.resolvedLockCorrelationIds.length > 0) {
        const fresh = hookResult.resolvedLockCorrelationIds.filter(
          (id) => !continuedHookIds.has(id)
        );
        if (fresh.length > 0) {
          for (const id of fresh) continuedHookIds.add(id);
          return { type: 'continue', retainSession: true };
        }
      }
      if (hasAttributes) {
        // The committed `attr_set` decides races against the
        // steps of the same pass, so nothing else is written
        // until the next pass resolves it.
        return { type: 'reload', retainSession: true };
      }
      if (hookResult && hookResult.awaitedHookCorrelationIds.length > 0) {
        const fresh = hookResult.awaitedHookCorrelationIds.filter(
          (id) => !continuedHookIds.has(id)
        );
        if (fresh.length > 0) {
          for (const id of fresh) continuedHookIds.add(id);
          return { type: 'continue', retainSession: true };
        }
      }

      // Steps and waits: decide each new step's execution
      // mode, commit `step_created`/`wait_created`, then
      // enqueue the background steps.
      const logSteps = analyzeLogSteps(replayedEvents);
      const runnableInline = logSteps.filter(
        (step) => step.runnableInline && !ranInline.has(step.correlationId)
      );
      const mayInline =
        !hookAwaitingConflict &&
        mayStartInlineStep({
          nowMs: Date.now(),
          deadlineMs: inlineDeadlineMs,
          marginMs: inlineMarginMs,
        });
      const inlineSlots = mayInline
        ? Math.max(
            0,
            getMaxInlineSteps() - runnableInline.length - inFlight.size
          )
        : 0;
      // Turbo stops starting bodies ahead of their start
      // for the rest of the delivery once the run has a hook
      // or a wait: a hook resume, a timer or `wakeUp()`
      // gives the run writers other than this delivery.
      // Attribute writes do not: they resolve in this
      // process.
      if (
        turboOptimistic &&
        suspension.items.some(
          (item) => item.type !== 'step' && item.type !== 'attribute'
        )
      ) {
        turboOptimistic = false;
      }
      // While set, accepted creation writes join the log
      // between passes rather than at once: the commit
      // below is then still in flight when the pass ends.
      let deferAbsorbs = false;
      const plan = await planStepsAndWaits({
        suspension,
        run,
        writer,
        onCommitted: (result) => {
          if (deferAbsorbs) pendingAbsorbs.push(result);
          else absorbWrite(result);
        },
        eventCount: () => slotSnapshot().eventCount,
        encryptionKey: await encryptionKey.value,
        compression,
        creatorMessageId,
        inlineSlots,
        requestId,
      });
      // Turbo: a suspension of only new inline steps starts
      // their bodies while their `step_created` commits.
      // Each body's `step_started` follows that commit, and
      // its outcome follows the start. A fan-out, with
      // background steps beside the inline ones, does the same
      // for its inline bodies (`optimisticFanOut` below).
      // Anything with a wait or a step that failed to
      // serialize commits first, as without turbo.
      // A step that allows no retries starts only on a
      // durable `step_started` (see `mayRunBeforeItsStart`),
      // so a boundary that runs one inline commits first; a
      // background one starts from its own message either way.
      const startsAhead = plan.steps.every((step) =>
        mayRunBeforeItsStart(step.stepName)
      );
      const optimisticCreation =
        turboOptimistic &&
        mayInline &&
        startsAhead &&
        plan.steps.length > 0 &&
        plan.failedCount === 0 &&
        plan.waitCount === 0 &&
        plan.steps.every((step) => step.inline);
      // Turbo: a fan-out boundary (inline steps beside background
      // steps) starts its inline bodies while the creations commit
      // too. The single-orchestrator guarantee that makes
      // `optimisticCreation` safe holds whatever else the boundary
      // creates, and each background step's message still goes out
      // only once its own creation committed.
      const inlinePlanned = plan.steps.filter((step) => step.inline);
      const optimisticFanOut =
        !optimisticCreation &&
        turboOptimistic &&
        mayInline &&
        plan.failedCount === 0 &&
        plan.waitCount === 0 &&
        inlinePlanned.length > 0 &&
        inlinePlanned.length < plan.steps.length &&
        inlinePlanned.every((step) => mayRunBeforeItsStart(step.stepName));
      /** The messages of the background steps a batch created. */
      const backgroundMessagesOf = (
        batch: Awaited<ReturnType<typeof plan.commit>>
      ): StepMessageSpec[] =>
        batch.createdSteps.flatMap((step) =>
          step.inline
            ? []
            : [
                {
                  correlationId: step.correlationId,
                  stepName: step.stepName,
                  stepCreatedEventId: step.event?.eventId,
                  ...(step.event
                    ? { stepCreatedAt: new Date(step.event.createdAt) }
                    : {}),
                  input: step.input,
                },
              ]
        );
      let created: Awaited<ReturnType<typeof plan.commit>>;
      let newInline: Array<
        Omit<CreatedStep, 'event'> & {
          started?: StartedInBatch;
        }
      >;
      let creationGate: Promise<Map<string, CreatedStep>> | undefined;
      // Run-ahead: the same shape of suspension writes its
      // creations ahead instead, when the World takes them
      // as one batch and the depth allows. Its bodies start
      // before their `step_started` commits, so an explicit
      // `WORKFLOW_OPTIMISTIC_INLINE_START=0` commits first.
      const speculativeCreation =
        boundaryRunAhead !== undefined &&
        mayInline &&
        startsAhead &&
        !isOptimisticInlineStartExplicitlyDisabled() &&
        writer.supportsBatch &&
        plan.steps.length > 0 &&
        plan.failedCount === 0 &&
        plan.waitCount === 0 &&
        plan.steps.every((step) => step.inline) &&
        // One speculative batch; a larger fan-out, by events
        // or by bytes, commits in chunks on the awaited path.
        plan.events.length <= MAX_BATCH_EVENTS &&
        plan.events.reduce(
          (sum, event) => sum + creationBatchBytes(event),
          0
        ) <= MAX_IN_BAND_CREATION_BATCH_BYTES &&
        // Every body of the batch starts before it commits, and
        // a stop that refuses it runs each of them again, so its
        // steps count against the depth. The first is the step a
        // sequential loop runs ahead with, which the depth has
        // always allowed beside its unconfirmed outcomes; the
        // rest of a fan-out counts, so one stop runs at most
        // `WORKFLOW_RUN_AHEAD_DEPTH` bodies again.
        withinRunAheadDepth(
          plan.steps.slice(1).map((step) => step.correlationId)
        );
      if (speculativeCreation && boundaryRunAhead) {
        const starts = writeCreationAhead(plan.events, boundaryRunAhead);
        created = {
          createdSteps: [],
          failedStepCorrelationIds: new Set(),
          createdWaits: [],
          serializationBlockerCount: plan.serializationBlockerCount,
          serializationBlockers: plan.serializationBlockers,
        };
        newInline = plan.steps.map((step) => {
          const started = starts.get(step.correlationId);
          return started ? { ...step, started } : step;
        });
      } else if (optimisticCreation) {
        deferAbsorbs = true;
        const committing = plan.commit();
        creationGate = committing.then((result) => {
          if (result.createdSteps.length < plan.steps.length) {
            // A batch item was refused after its body
            // started. Redeliver; the next delivery loads the
            // log and decides from it.
            throw new WorkflowWorldError(
              'A step_created of an inline step started ahead of its commit was not committed',
              { status: 503 }
            );
          }
          return new Map(
            result.createdSteps.map((step) => [step.correlationId, step])
          );
        });
        creationGate.catch(() => {});
        const inFlightCreation = creationGate.then(
          () => {},
          () => {}
        );
        creationsInFlight.add(inFlightCreation);
        void inFlightCreation.then(() =>
          creationsInFlight.delete(inFlightCreation)
        );
        created = {
          createdSteps: [],
          failedStepCorrelationIds: new Set(),
          createdWaits: [],
          serializationBlockerCount: plan.serializationBlockerCount,
          serializationBlockers: plan.serializationBlockers,
        };
        newInline = plan.steps;
      } else if (optimisticFanOut) {
        deferAbsorbs = true;
        // The batches go out as on the awaited path below, and each
        // later batch's background steps are enqueued once it
        // committed; the ones `first` reports once it resolved.
        const chunks = plan.commitInChunks((batch) =>
          trackInFlightCreation(
            enqueueStepMessages(run, backgroundMessagesOf(batch))
          )
        );
        creationBatchesQueuing.add(chunks.queued);
        void chunks.queued.then(() =>
          creationBatchesQueuing.delete(chunks.queued)
        );
        trackInFlightCreation(
          chunks.first.then((first) =>
            enqueueStepMessages(run, backgroundMessagesOf(first))
          )
        );
        trackInFlightCreation(chunks.rest);
        // `first` resolves once every inline creation-bearing start
        // committed, in one batch or more (inline steps come first in
        // the plan's events, and inputs past the batch byte budget
        // split them).
        creationGate = chunks.first.then((first) => {
          const inline = new Map(
            first.createdSteps.flatMap((step) =>
              step.inline ? [[step.correlationId, step] as const] : []
            )
          );
          if (inlinePlanned.some((step) => !inline.has(step.correlationId))) {
            // A batch item was refused after its body started.
            // Redeliver; the next delivery loads the log and decides
            // from it.
            throw new WorkflowWorldError(
              'A step_started of an inline step started ahead of its commit was not committed',
              { status: 503 }
            );
          }
          return inline;
        });
        creationGate.catch(() => {});
        created = {
          createdSteps: [],
          failedStepCorrelationIds: new Set(),
          createdWaits: [],
          serializationBlockerCount: plan.serializationBlockerCount,
          serializationBlockers: plan.serializationBlockers,
        };
        newInline = inlinePlanned;
      } else if (
        writer.supportsBatch &&
        plan.events.length > MAX_BATCH_EVENTS &&
        plan.failedCount === 0 &&
        plan.waitCount === 0
      ) {
        // A fan-out larger than one batch: the inline steps
        // ride the first batch and start once it commits;
        // the later batches commit behind it, one at a time,
        // and each enqueues the background steps it created
        // as soon as it committed, while the batches behind
        // it are still going out. A step is enqueued only
        // once its creation committed; a batch that fails
        // stops the ones behind it and fails the delivery,
        // whose redelivery creates and enqueues what is
        // missing (`stepsToReenqueue`). No pass decides
        // before every batch and its enqueue settled (see
        // `creationsInFlight`).
        const chunks = plan.commitInChunks((batch) =>
          trackInFlightCreation(
            enqueueStepMessages(run, backgroundMessagesOf(batch))
          )
        );
        creationBatchesQueuing.add(chunks.queued);
        void chunks.queued.then(() =>
          creationBatchesQueuing.delete(chunks.queued)
        );
        created = await chunks.first;
        deferAbsorbs = true;
        newInline = created.createdSteps.filter((step) => step.inline);
        trackInFlightCreation(chunks.rest);
      } else {
        // A new wait's timer goes out before its `wait_created` commits
        // (`armWaitsBeforeCreation`).
        await armWaitsBeforeCreation(plan.events);
        created = await plan.commit();
        newInline = created.createdSteps.filter((step) => step.inline);
      }
      if (created.failedStepCorrelationIds.size > 0) {
        return { type: 'reload', retainSession: false };
      }
      const serializationBlockerCount =
        created.serializationBlockerCount +
        (hookResult?.serializationBlockerCount ?? 0);
      const retention = getRetentionDecision({
        suspension,
        serializationBlockerCount,
        invocationContinuation: true,
      });
      const retain = retention.retain;
      if (!retention.retain) {
        runtimeLogger.debug('Retained VM not kept', {
          workflowRunId: runId,
          workflowVmRetentionReason: retention.reason,
          ...(serializationBlockerCount > 0
            ? serializationBlockerLogMetadata(
                [
                  ...created.serializationBlockers,
                  ...(hookResult?.serializationBlockers ?? []),
                ].slice(0, GUEST_CODE_EXECUTION_SAMPLE_LIMIT),
                serializationBlockerCount
              )
            : {}),
        });
      }

      // Background steps: enqueue the ones created now, and
      // re-enqueue the ones a delivery that died may have
      // created and never got out (`stepsToReenqueue`).
      const reenqueue = stepResends(replayedEvents);
      const toEnqueue: StepMessageSpec[] = [];
      for (const step of created.createdSteps) {
        if (step.inline) continue;
        toEnqueue.push({
          correlationId: step.correlationId,
          stepName: step.stepName,
          stepCreatedEventId: step.event?.eventId,
          ...(step.event
            ? { stepCreatedAt: new Date(step.event.createdAt) }
            : {}),
          input: step.input,
        });
      }
      for (const step of logSteps) {
        if (!reenqueue.has(step.correlationId)) continue;
        if (sentStepMessages.has(step.correlationId)) continue;
        noteResent(step.correlationId);
        toEnqueue.push({
          correlationId: step.correlationId,
          stepName: step.stepName,
          resent: true,
          stepCreatedEventId: step.createdEventId,
          ...(step.createdAt ? { stepCreatedAt: step.createdAt } : {}),
          // A step that started (an inline step's retry, or on recovery a
          // background step whose attempt died) carries its next attempt,
          // so its handler reads the log before it runs the body.
          ...(step.inline || step.starts > 0
            ? { stepAttempt: step.starts + 1 }
            : {}),
        });
      }
      // Hook-resume TTR: when no inline step will report it,
      // the first dispatched step carries the boundaries to
      // the invocation that runs it.
      const willRunInline =
        (mayInline && newInline.length > 0) ||
        (!hookAwaitingConflict && runnableInline.length > 0);
      let dispatchedTiming: HookResumeTiming | undefined;
      if (!willRunInline && toEnqueue.length > 0) {
        dispatchedTiming = resumeTimingForMessage(resumeTracking);
        if (dispatchedTiming) resumeTracking = undefined;
      }

      // Inline steps: the ones created inline now, plus inline
      // steps an earlier invocation started and never
      // finished (its retry runs them again).
      const inlineToRun: InlineStepSpec[] = [];
      if (mayInline) {
        for (const step of newInline) {
          const started = startedFromBatch(step.started);
          const gate = creationGate;
          inlineToRun.push({
            correlationId: step.correlationId,
            stepName: step.stepName,
            input: step.input,
            attempt: 1,
            ...(started ? { started } : {}),
            ...(step.startRefusal ? { startRefusal: step.startRefusal } : {}),
            ...(gate
              ? {
                  // The creation-bearing start once the
                  // batch committed it, or its refusal.
                  startAfter: observed(
                    gate.then((steps) => {
                      const committed = steps.get(step.correlationId);
                      if (committed?.startRefusal) {
                        throw committed.startRefusal;
                      }
                      return startedFromBatch(committed?.started);
                    })
                  ),
                }
              : {}),
          });
        }
      }
      // The inline-start margin gates new steps only. An open
      // inline step has no message of its own, so nothing but a
      // delivery of this run's orchestrator message runs it: it
      // runs here even inside the margin.
      if (!hookAwaitingConflict) {
        for (const step of runnableInline) {
          if (step.starts > 0) {
            runtimeLogger.debug('Re-running an open inline step', {
              workflowRunId: runId,
              correlationId: step.correlationId,
              starts: step.starts,
              messageId: metadata.messageId,
              deliveryCount: metadata.deliveryCount,
              attempt: metadata.attempt,
              requestId,
              loopIteration,
            });
          }
          const createdEvent = replayedEvents.find(
            (event) => event.eventId === step.createdEventId
          );
          // The creation is a `step_created`, or the first
          // `step_started` of a step it created inline.
          const loadedInput =
            createdEvent?.eventType === 'step_created' ||
            createdEvent?.eventType === 'step_started'
              ? createdEvent.eventData?.input
              : undefined;
          inlineToRun.push({
            correlationId: step.correlationId,
            stepName: step.stepName,
            createdEventId: step.createdEventId,
            // A World may leave step inputs out of replay
            // loads; read it back only then.
            ...(loadedInput !== undefined ? { input: loadedInput } : {}),
            attempt: step.starts + 1,
            ...(step.firstStartedAt
              ? { firstStartedAt: step.firstStartedAt }
              : {}),
            ...(step.lastStartedAt
              ? { lastStartedAt: step.lastStartedAt }
              : {}),
          });
          // A re-run under a lock slot whose lease passed is not run
          // (`lockLostAtRetry`).
          if (step.starts > 0) {
            const lostLock = lockLostAtRetry({
              events: replayedEvents,
              stepId: step.correlationId,
              nowMs: Date.now(),
            });
            if (lostLock !== undefined) {
              inlineToRun[inlineToRun.length - 1]!.lostLock = lostLock;
            }
          }
        }
      }

      // The background steps' messages go out while the inline
      // bodies run: nothing an inline body does depends on them.
      // Like a fan-out's later creation batches, the dispatch is
      // in `creationsInFlight`, so no later pass decides, no
      // timer is armed on suspend and the delivery does not end
      // before it settled, and a failed dispatch fails the
      // delivery there, whose redelivery re-sends the steps that
      // have not started (`stepsToReenqueue`). Without inline
      // work the dispatch is awaited here.
      const dispatching = enqueueStepMessages(
        run,
        toEnqueue,
        undefined,
        dispatchedTiming
      );
      if (inlineToRun.length > 0 && toEnqueue.length > 0) {
        trackInFlightCreation(dispatching);
      } else {
        await dispatching;
      }

      if (inlineToRun.length > 0) {
        const latencyTracking = computeStepLatencyTracking({
          events: replayedEvents,
          invocationStartedClean: invocationStartedClean === true,
          // Turbo's synthesized run has a local-clock
          // `createdAt`; only the run id's time is trusted.
          runCreatedAtMs:
            runIdCreatedAt(runId) ?? (turbo ? undefined : +run.createdAt),
          runStartedReceivedAtMs,
          replayMs: replayDurationMs,
          preStepBlockingMs,
          preStepBlockingBeforeAttrMs: undefined,
          suspensionHasWaits: suspension.waitCount > 0,
          suspensionCreatedHooks: suspension.hookCount > 0,
          turbo,
          retained,
        });
        preStepBlockingMs += hookResult?.hookCreationMs ?? 0;
        const ran = await runInlineSteps(
          run,
          inlineToRun,
          latencyTracking,
          boundaryRunAhead
        );
        return ran.type === 'continue'
          ? { type: 'continue', retainSession: retain }
          : ran;
      }
      if (inFlight.size > 0 || settledInline.length > 0) {
        const progressed = await awaitInlineProgress(run);
        return progressed.type === 'continue'
          ? { type: 'continue', retainSession: retain }
          : progressed;
      }

      // Suspend: nothing to run here. Arm the timers this
      // delivery owns and acknowledge, once every creation
      // committed.
      while (creationsInFlight.size > 0) {
        await Promise.allSettled([...creationsInFlight]);
      }
      if (trailingCreationFailure !== undefined) {
        throw trailingCreationFailure;
      }
      flushPending();
      const wroteSomething =
        created.createdSteps.length > 0 ||
        created.createdWaits.length > 0 ||
        (hookResult !== undefined && otherItems.length > 0);
      // A delivery that ran ahead parks only on a confirmed
      // log, so whatever landed below its speculative writes
      // is acted on now.
      if (speculationsBySlot.size > 0 || runAheadRepair) {
        if ((await drainRunAhead()) === 'repair') {
          await repairRunAhead();
          return { type: 'continue', retainSession: false };
        }
        flushPending();
      }
      if (wroteSomething) await loadAfter();
      assert(log, 'The event log is loaded on suspend');
      // An event that landed after the VM decided (a hook
      // payload, a background step's outcome) has a wake of
      // its own, but that wake would find this position
      // already recorded as consumed. Replay it now instead.
      if (
        log.events.some((event) => {
          const slot = eventIdToSlot(event.eventId);
          return (
            slot !== null &&
            slot > passConsumedSlot &&
            !ownSlots.has(slot) &&
            event.eventType !== 'noop'
          );
        })
      ) {
        return { type: 'continue', retainSession: false };
      }
      // A rate limit slot due in a moment is waited for here
      // rather than a whole-second queue delay later.
      if (await waitForNearRateSlot()) {
        return { type: 'continue', retainSession: retain };
      }
      // Stay warm for what the run waits on instead of
      // leaving it to a queued wake.
      if (await lingerForExternalWork(suspension.observedHookIds)) {
        return { type: 'continue', retainSession: retain };
      }
      await armNearDueTimers(log.events);
      await armTimers(log.events);
      recordConsumedPosition(world, runId, {
        slot: indexOf(log.events).maxSlot() ?? 0,
        ...nextTimerAt(log.events),
        ...(openWaits(log.events).some((wait) => wait.kind === 'lock') && {
          waitsOnLock: true as const,
        }),
      });
      return { type: 'return', result: undefined };
    }

    /**
     * Starts inline steps as background work of this
     * delivery, then waits for the next progress.
     */
    async function runInlineSteps(
      run: WorkflowRun,
      steps: InlineStepSpec[],
      latencyTracking?: ReturnType<typeof computeStepLatencyTracking>,
      /** Set when these steps' outcomes may run ahead. */
      runAhead?: RunAheadContext
    ): Promise<InlineProgress> {
      assert(log, 'The event log is loaded for inline steps');
      // Decided once per batch: the latch can end while
      // these bodies run. A run-ahead boundary starts its
      // bodies ahead of their start too.
      const optimistic = turboOptimistic || runAhead !== undefined;
      ensureLiveFeed();
      const tracking = resumeTracking;
      resumeTracking = undefined;
      const stepEncryptionKey = await encryptionKey.value;
      let first = true;
      for (const step of steps) {
        if (ranInline.has(step.correlationId)) continue;
        ranInline.add(step.correlationId);
        const isFirst = first;
        first = false;
        const body = (async () => {
          const input =
            step.input ?? (await readStepInput(step.createdEventId));
          return runStepSingleFlight(
            runId,
            step.correlationId,
            () =>
              executeStep({
                stateContext: replayPayloadCache?.stateContext,
                world,
                createEvent: async (data, params) => {
                  if (data.eventType === 'step_retrying') {
                    // From here on the step's own message runs
                    // it: no boundary may count it as this
                    // delivery's, even before the outcome is
                    // folded in.
                    retriedInBackground.set(
                      step.correlationId,
                      data.eventData.attempt ?? step.attempt
                    );
                  }
                  if (
                    data.eventType === 'step_completed' ||
                    data.eventType === 'step_failed' ||
                    data.eventType === 'step_retrying'
                  ) {
                    while (creationBatchesQueuing.size > 0) {
                      await Promise.all([...creationBatchesQueuing]);
                    }
                  }
                  if (
                    runAhead &&
                    // An outcome behind an event the body wrote
                    // itself goes the awaited way: its write
                    // reports that event, and the workflow
                    // consumes it first.
                    !wroteToOwnRun.has(step.correlationId) &&
                    // So does one made while a write on the
                    // awaited path is unanswered (a sleep's
                    // completion, a creation batch): the workflow
                    // consumes that write's event when it commits,
                    // before a pass hands it this outcome, and a
                    // mark made now could not name it.
                    !(
                      speculativeDecisions && writer.awaitedWritesInFlight > 0
                    ) &&
                    (data.eventType === 'step_completed' ||
                      data.eventType === 'step_failed')
                  ) {
                    if (!withinRunAheadDepth([step.correlationId])) {
                      // At the cap, wait for an earlier
                      // speculative write to settle, which
                      // frees a place, and run this outcome
                      // ahead too: an awaited write of its
                      // own would leave the next creation
                      // nothing to share a round trip with.
                      runAheadStats.depthCap++;
                      recordRunAheadSpan();
                      while (
                        !withinRunAheadDepth([step.correlationId]) &&
                        !runAheadRepair &&
                        runAheadFailure === undefined &&
                        !writer.isStopped &&
                        speculationsBySlot.size > 0
                      ) {
                        await Promise.race(
                          [...speculationsBySlot.values()].map((s) => s.settled)
                        );
                      }
                    }
                    if (withinRunAheadDepth([step.correlationId])) {
                      return writeOutcomeAhead(data, params, runAhead);
                    }
                  }
                  awaitedOutcomeWrites++;
                  let result: Awaited<ReturnType<typeof writer.create>>;
                  try {
                    result = await writer.create(
                      withRetryCreator(data, creatorMessageId),
                      {
                        ...params,
                        ...slotSnapshot(),
                        resolveData: REPLAY_RESOLVE_DATA,
                      }
                    );
                  } finally {
                    awaitedOutcomeWrites--;
                  }
                  pendingAbsorbs.push(result);
                  return result;
                },
                onOwnRunWrite: () => wroteToOwnRun.add(step.correlationId),
                workflowRunId: runId,
                workflowDeploymentId: run.deploymentId,
                workflowName,
                workflowStartedAt,
                rootRunId: rootRunIdFrom(run.attributes, runId),
                requestId,
                stepId: step.correlationId,
                stepName: step.stepName,
                encryptionKey: stepEncryptionKey,
                runSpecVersion: run.specVersion,
                attempt: step.attempt,
                ...(step.lostLock ? { lostLock: step.lostLock } : {}),
                ...(step.firstStartedAt
                  ? { firstStartedAt: step.firstStartedAt }
                  : {}),
                ...(step.lastStartedAt
                  ? { lastStartedAt: step.lastStartedAt }
                  : {}),
                input,
                ...(step.started ? { started: step.started } : {}),
                ...(step.startRefusal
                  ? { startRefusal: step.startRefusal }
                  : {}),
                // Turbo: optimistic for a step's first
                // attempt while turbo still allows it. Not
                // while a drain is due: a World that just
                // failed may not take the start, and a body
                // that waits for it never runs without one.
                forceOptimisticStart:
                  optimistic && step.attempt === 1 && !writer.drainDue,
                ...(runReadyBarrier ? { runReadyBarrier } : {}),
                ...(step.startAfter ? { startAfter: step.startAfter } : {}),
                beforeBody: () => writer.assertActive(),
                onBodyEntered: () => {
                  startReports.bodyEntered(step.correlationId);
                },
                // A retry moves the step to a message of its
                // own, sent once the retry is written, with a
                // step message's retention: a retry that would
                // land after it expires fails the step, as it
                // does for a background step.
                retryOutlivesMessage: (retryAtMs) =>
                  retryOutlivesMessage({
                    messageCreatedAt: new Date(),
                    retentionSeconds: stepMessageRetentionSeconds(
                      getStepFunction(step.stepName)?.maxRetries ??
                        DEFAULT_STEP_MAX_RETRIES
                    ),
                    retryAtMs,
                  }),
                // Every step of the batch shares it: the
                // first to reach user code reports, so a
                // refused first step does not lose it.
                ...(tracking ? { resumeTracking: tracking } : {}),
                ...(isFirst && latencyTracking ? { latencyTracking } : {}),
              }),
            'debug'
          );
        })();
        const tracked = body.then(
          (value) => {
            settledInline.push({
              spec: step,
              outcome: { status: 'fulfilled', value },
            });
          },
          (reason: unknown) => {
            settledInline.push({
              spec: step,
              outcome: { status: 'rejected', reason },
            });
          }
        );
        inFlight.set(
          step.correlationId,
          tracked.finally(() => {
            inFlight.delete(step.correlationId);
            notifyProgress();
          })
        );
      }
      return awaitInlineProgress(run);
    }

    /**
     * Waits for an inline body to settle, a live-feed event
     * or the next due timer, then takes in what settled.
     */
    async function awaitInlineProgress(
      run: WorkflowRun
    ): Promise<InlineProgress> {
      // The timer also goes out as a queue message, as on
      // suspend: this delivery completes a due wait itself
      // while it is alive, and the message covers the wait if
      // the delivery ends first.
      if (log) await armTimers(log.events);
      replayBudget.pause();
      try {
        // Wake for a settled body, an event from someone
        // else, or a due timer. Anything else (the feed's echo
        // of this delivery's own writes) would only cost the
        // workflow a pass with nothing new to act on.
        while (true) {
          await waitForProgress();
          if (settledInline.length > 0) break;
          if (runAheadFailure !== undefined) break;
          if (pendingFeedEvents.some((e) => !isOwnEvent(e))) {
            break;
          }
          if (
            log &&
            dueWaits(log.events, Date.now(), undefined, lockDue).length > 0
          ) {
            break;
          }
          if (inFlight.size === 0) break;
        }
        // Turbo: no pass decides while a creation it would
        // re-derive is still in flight. Its events join the
        // log only once it committed, and a pass before that
        // would create those steps again.
        while (creationsInFlight.size > 0) {
          await Promise.allSettled([...creationsInFlight]);
        }
        if (trailingCreationFailure !== undefined) {
          throw trailingCreationFailure;
        }
      } finally {
        replayBudget.resume();
      }
      flushPending();
      if (runAheadFailure !== undefined) throw runAheadFailure;
      const settled = settledInline.splice(0);
      for (const item of settled) {
        outcomesAheadNotTaken.delete(item.spec.correlationId);
      }
      // Supersession wins over any other failure; the outer
      // drain lets the remaining bodies settle.
      const failures = settled.flatMap((item) =>
        item.outcome.status === 'rejected' ? [item.outcome.reason] : []
      );
      if (failures.length > 0) {
        throw (
          failures.find((reason) => OrchestratorSupersededError.is(reason)) ??
          failures[0]
        );
      }

      let reload = false;
      for (const item of settled) {
        const step = item.spec;
        const result = (
          item.outcome as PromiseFulfilledResult<
            Awaited<ReturnType<typeof executeStep>>
          >
        ).value;
        if (result.type === 'gone') {
          forgetConsumedPosition(world, runId);
          return { type: 'return', result: undefined };
        }
        if (result.type === 'throttled') {
          throttledSeconds = Math.max(
            throttledSeconds ?? 0,
            result.timeoutSeconds
          );
          continue;
        }
        if (result.type === 'retry') {
          // The retry moves to the background: this is the
          // step's first message, carrying the next attempt.
          if (!retriedInBackground.has(step.correlationId)) {
            retriedInBackground.set(step.correlationId, step.attempt);
          }
          await enqueueStepMessages(
            run,
            [
              {
                correlationId: step.correlationId,
                stepName: step.stepName,
                stepAttempt: step.attempt + 1,
                ...(step.createdEventId
                  ? { stepCreatedEventId: step.createdEventId }
                  : {}),
                ...(step.input ? { input: step.input } : {}),
              },
            ],
            result.timeoutSeconds
          );
          continue;
        }
        if (result.type === 'completed' && result.hasPendingOps) {
          pendingStreamOps = true;
        }
        assert(log, 'The event log is loaded after inline steps');
        const outcomeEvent = result.result.event;
        const outcomeFold = settledOutcomeFold({
          writtenAhead:
            outcomeEvent !== undefined && everSpeculative.has(outcomeEvent),
          unconfirmed:
            outcomeEvent !== undefined && speculativeEvents.has(outcomeEvent),
          slotHeld:
            outcomeEvent !== undefined &&
            indexOf(log.events).has(outcomeEvent.eventId),
        });
        if (runAheadRepair) {
          // Not folded: the log is reloaded once the
          // speculative writes settle.
          reload = true;
        } else if (outcomeFold === 'committed') {
          // Written ahead, and its write settled before the
          // body did: the committed event is in the log, and
          // this copy is not folded on top of it.
        } else if (outcomeFold === 'displaced') {
          // The slot it was predicted at is taken: its write
          // commits elsewhere, and the log is rebuilt from
          // the writes' answers.
          markRunAheadRepair('outcome');
          reload = true;
        } else if (
          consumeOwnResolvingWrite(
            indexOf(log.events),
            preparedResult(result.result)
          ).type === 'reload'
        ) {
          reload = true;
        }
      }
      if (throttledSeconds !== undefined) {
        // Every sibling still running settles and is acted on
        // first (a retry's message goes out now), then the
        // run is deferred by the longest backoff.
        if (inFlight.size > 0) return awaitInlineProgress(run);
        return {
          type: 'return',
          result: { timeoutSeconds: throttledSeconds },
        };
      }
      if (pendingStreamOps && inFlight.size === 0) {
        // Stream writes are still flushing through
        // `waitUntil`; hand the run to the next delivery so
        // this one can end.
        continuation.exit = 'pending-stream-ops';
        await wakeSelf();
        return { type: 'return', result: undefined };
      }
      return reload
        ? { type: 'reload-full' }
        : { type: 'continue', retainSession: true };
    }

    /**
     * Reads a step's input from its creation: its
     * `step_created`, or the first `step_started` of a step
     * created inline.
     */
    async function readStepInput(
      createdEventId: string | undefined
    ): Promise<SerializedData> {
      if (createdEventId === undefined) {
        throw new WorkflowRuntimeError(
          'An inline step has neither an input nor a creation event'
        );
      }
      const created = await world.events.get(runId, createdEventId, {
        resolveData: 'all',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      });
      const input =
        created.eventType === 'step_created' ||
        (created.eventType === 'step_started' &&
          stepCreationOf(created) !== undefined)
          ? created.eventData?.input
          : undefined;
      if (input === undefined) {
        throw new WorkflowRuntimeError(
          `Event "${createdEventId}" is not a step's creation`
        );
      }
      return input;
    }

    /**
     * Enqueues background step messages (see
     * `stepDispatchMessage`), in parallel queue batches (see
     * `sendStepDispatchMessages`). The steps count as sent only
     * once every batch went out.
     */
    async function enqueueStepMessages(
      run: WorkflowRun,
      steps: StepMessageSpec[],
      delaySeconds?: number,
      hookResumeTiming?: HookResumeTiming
    ): Promise<void> {
      if (steps.length === 0) return;
      const traceCarrier = await nextTraceCarrier();
      await sendStepDispatchMessages(
        world,
        getWorkflowQueueName(workflowName, namespace),
        steps,
        (step, index) =>
          stepDispatchMessage({
            run,
            step,
            traceCarrier,
            delaySeconds,
            ...(index === 0 && hookResumeTiming ? { hookResumeTiming } : {}),
          })
      );
      for (const step of steps) noteStepMessageSent(step.correlationId);
    }

    /** The open waits of `events` whose timer this delivery may arm. */
    function ownedOpenWaits(events: readonly Event[]) {
      // A recovery delivery owns every chain: the queue that held their
      // timers is gone.
      if (recoveryDelivery) return openWaits(events);
      const timerFor = waitContinuation?.correlationId;
      const ownedChains = ownedWaitChains({
        events,
        messageId: creatorMessageId,
        completedWaits,
        timerFor,
        redelivery: creatorDeliveryCount !== 1,
      });
      return openWaits(events).filter((wait) =>
        schedulesWaitTimer({
          wait: wait.event,
          correlationId: wait.correlationId,
          timerFor,
          ownedChains,
        })
      );
    }

    /**
     * Arms the timer of the earliest open wait of each chain this delivery
     * owns, and of the wait a timer delivery is for (`waitTimersToArm`),
     * once per wait: a delivery that waits on inline bodies arms timers
     * early, and its suspend would otherwise send them again. With
     * `'other-chains'`, only the chains of other messages: those this
     * delivery owns because it completed one of their waits.
     */
    async function armTimers(
      events: Event[],
      scope: 'all' | 'other-chains' = 'all'
    ): Promise<void> {
      const owned = ownedOpenWaits(events).filter(
        (wait) =>
          scope === 'all' ||
          (wait.event !== undefined &&
            waitCreatorMessageId(wait.event) !== creatorMessageId)
      );
      await sendWaitTimers(
        waitTimersToArm(
          owned,
          creatorMessageId,
          waitContinuation?.correlationId
        ).filter((wait) => !timedWaits.has(wait.correlationId))
      );
    }

    /**
     * Sends, before this delivery commits the `wait_created` events in
     * `creating`, the timer of its own chain's earliest open wait when that
     * is one of them. Otherwise only a later delivery of this message would
     * know the timer is owed (`ownedWaitChains`): a delivery that commits the
     * creation and fails before the send, and whose redelivery the queue
     * coalesces into a delivery of another message, would leave the wait
     * with no timer. Sent first, the timer is out before the creation
     * commits; if the commit then fails, the stray timer finds no wait, or
     * finds the wait the redelivery created and re-arms it, under that
     * wait's key. A wait already due gets none: whichever delivery comes
     * next completes it, and arms the next timer of its chain before that
     * completion commits (`chainTimersBeforeCompletion`).
     */
    async function armWaitsBeforeCreation(
      creating: readonly CreateEventRequest[]
    ): Promise<void> {
      const now = Date.now();
      const created = creating.flatMap((request) => {
        if (request.eventType !== 'wait_created' || !request.correlationId) {
          return [];
        }
        const resumeAtMs = +new Date(request.eventData.resumeAt);
        return resumeAtMs > now
          ? [{ correlationId: request.correlationId, resumeAtMs }]
          : [];
      });
      if (created.length === 0) return;
      const ownChain = openWaits(knownEvents()).filter(
        (wait) => waitCreatorMessageId(wait.event) === creatorMessageId
      );
      await sendWaitTimers(
        waitTimersToArm(
          [...ownChain, ...created],
          creatorMessageId,
          undefined
        ).filter(
          (wait) => !('event' in wait) && !timedWaits.has(wait.correlationId)
        )
      );
    }

    /**
     * The loaded log, plus the `wait_created` events this delivery committed
     * that it has not absorbed yet.
     */
    function knownEvents(): Event[] {
      return [
        ...(log?.events ?? []),
        ...[...ownOpenWaits.values()].filter(
          (wait) => !log?.events.some((event) => event.eventId === wait.eventId)
        ),
      ];
    }

    /**
     * Arms, before a handoff, the timer of each chain of this delivery's
     * message whose earliest open wait this delivery created and sent no
     * timer for. A World may continue a handed-off run on a new message
     * (one close to its expiry), and that message's deliveries do not own
     * this message's chain, so the delivery that created the wait is the
     * last one that knows its timer is owed. A wait an earlier delivery of
     * the message created got its timer from that delivery, so nothing is
     * sent twice.
     */
    async function armCreatedWaitTimers(): Promise<void> {
      if (ownOpenWaits.size === 0) return;
      const events = [
        ...(log?.events ?? []),
        ...[...ownOpenWaits.values()].filter(
          (wait) => !log?.events.some((event) => event.eventId === wait.eventId)
        ),
      ];
      const ownChain = openWaits(events).filter(
        (wait) =>
          (waitCreatorMessageId(wait.event) ?? creatorMessageId) ===
          creatorMessageId
      );
      await sendWaitTimers(
        waitTimersToArm(ownChain, creatorMessageId, undefined).filter(
          (wait) =>
            ownOpenWaits.has(wait.correlationId) &&
            !timedWaits.has(wait.correlationId)
        )
      );
    }

    /**
     * Arms the timer of every open wait due within the near-due window
     * (`getNearDueWaitWindowSeconds`), whatever chain it is in, once per
     * wait, on a delivery that may hold a timer the queue coalesced into it
     * a little before its wait was due (`mayHoldCoalescedTimer`). Each
     * re-arm carries `nearDueTimerIdempotencyKey`, so the re-arms of one
     * wait from deliveries within the same second are one message.
     */
    async function armNearDueTimers(events: Event[]): Promise<void> {
      if (!mayHoldCoalescedTimer) return;
      const horizonMs = Date.now() + getNearDueWaitWindowSeconds() * 1000;
      await sendWaitTimers(
        openWaits(events).filter(
          (wait) =>
            wait.resumeAtMs <= horizonMs && !timedWaits.has(wait.correlationId)
        ),
        { nearDue: true }
      );
    }

    /**
     * Sends the timers of `waits` at once (see `WaitTimerSender.sendAll`): a
     * run with many open waits (rate limit calls made at once each have one)
     * otherwise held the delivery a queue round trip per wait before it could
     * wait in process or hand off.
     */
    async function sendWaitTimers(
      waits: readonly Parameters<typeof sendWaitTimer>[0][],
      options?: Parameters<typeof sendWaitTimer>[1]
    ): Promise<void> {
      await timerSender.sendAll(waits, options);
    }

    /**
     * Records the end of a rate call's wait: the `rate_acquired` naming its
     * `rate_created`'s slot (the World commits the `acquireAt` recorded
     * there). Returns undefined when the World refused it and nothing was
     * written:
     *
     * - too early by the World's clock (`TooEarlyError`, a clock a little
     *   behind this one): retried in process a few times over about 150 ms
     *   ({@link RATE_TOO_EARLY_RETRY_MS}), since a whole-second queue timer
     *   would cost far more than the skew; then the call's timer is sent
     *   again for what is left;
     * - already acquired, or no such `rate_created` (`EntityConflictError`):
     *   another delivery wrote it, so the log is read again.
     */
    async function acquireRate(
      wait: OpenWait
    ): Promise<EventResult | undefined> {
      const createdSlot = eventIdToSlot(wait.event.eventId);
      assert(createdSlot !== null, 'A rate_created has a slot id');
      for (let attempt = 0; ; attempt++) {
        try {
          return await createEvent(
            {
              eventType: 'rate_acquired' as const,
              specVersion: SPEC_VERSION_RATE_LIMITS,
              correlationId: wait.correlationId,
              eventData: { createdSlot },
            },
            { requestId }
          );
        } catch (error) {
          const backoffMs = RATE_TOO_EARLY_RETRY_MS[attempt];
          if (
            TooEarlyError.is(error) &&
            backoffMs !== undefined &&
            getOrchestratorRateWaitMs() > 0 &&
            Date.now() + backoffMs <= inlineDeadlineMs - inlineMarginMs
          ) {
            runtimeLogger.debug(
              'Rate limit slot not due yet by the World clock, retrying',
              {
                workflowRunId: runId,
                correlationId: wait.correlationId,
                attempt: attempt + 1,
                backoffMs,
              }
            );
            await new Promise<void>((resolve) =>
              setTimeout(resolve, backoffMs)
            );
            continue;
          }
          return await settleRateRefusal(wait, error);
        }
      }
    }

    /**
     * Ask the World again for a waiting lock call's slot: `lock_acquired`
     * naming its `lock_created`. The World commits `lock_acquired` once the
     * call holds a slot (a handoff gave it one), `lock_failed` if it ended,
     * or refuses with `TooEarlyError` while it still waits, carrying the next
     * retry time: the call is not asked again in this delivery before it,
     * and its timer is armed for it.
     */
    async function acquireLock(
      wait: OpenWait
    ): Promise<EventResult | undefined> {
      const createdSlot = eventIdToSlot(wait.event.eventId);
      assert(createdSlot !== null, 'A lock_created has a slot id');
      ownLockHandoffs.delete(wait.correlationId);
      try {
        return await createEvent(
          {
            eventType: 'lock_acquired' as const,
            specVersion: SPEC_VERSION_LOCKS,
            correlationId: wait.correlationId,
            eventData: {
              createdSlot,
              // The runtime arms the lock ticks this World names.
              ...(worldRunsLockTicks(world) && { lockTicks: true }),
            },
          },
          { requestId }
        );
      } catch (error) {
        if (TooEarlyError.is(error)) {
          if (error.retryAt === undefined && error.lockTick !== undefined) {
            // Still waiting, with no retry time: the World's lock tick (armed
            // from this answer by the writer) or a handoff's wake asks next.
            // No timer, and not asked again in this delivery.
            lockNotBeforeMs.set(wait.correlationId, Number.POSITIVE_INFINITY);
            return undefined;
          }
          const retryAtMs =
            error.retryAt?.getTime() ??
            Date.now() + Math.max(1, error.retryAfter ?? 1) * 1000;
          lockNotBeforeMs.set(wait.correlationId, retryAtMs);
          // On the call's own timer grid, so every delivery that asks
          // arms the one timer the call already has (`lockTimerAtMs`).
          await sendWaitTimer({
            correlationId: wait.correlationId,
            resumeAtMs: lockTimerAtMs({
              anchorMs: wait.resumeAtMs,
              retryAtMs,
              nowMs: Date.now(),
            }),
            kind: 'lock',
          });
          return undefined;
        }
        if (EntityConflictError.is(error)) {
          session = null;
          await fullLoad();
          return undefined;
        }
        if (isLockRefusal(error)) {
          const fatal = new FatalError(
            `experimental_lock() claim was refused by the World: ${error instanceof Error ? error.message : String(error)}`
          );
          fatal.cause = error;
          throw fatal;
        }
        throw error;
      }
    }

    /** What {@link acquireRate} does for a refused `rate_acquired`. */
    async function settleRateRefusal(
      wait: OpenWait,
      error: unknown
    ): Promise<undefined> {
      if (TooEarlyError.is(error)) {
        const retryAfterMs = Math.max(1, error.retryAfter ?? 1) * 1000;
        await sendWaitTimer({
          correlationId: wait.correlationId,
          resumeAtMs: Math.max(wait.resumeAtMs, Date.now() + retryAfterMs),
        });
        return undefined;
      }
      if (EntityConflictError.is(error)) {
        session = null;
        await fullLoad();
        return undefined;
      }
      throw error;
    }

    /** Sends the timer message of one wait (see `WaitTimerSender.send`). */
    async function sendWaitTimer(
      wait: {
        correlationId: string;
        resumeAtMs: number;
        kind?: 'wait' | 'rate' | 'lock';
      },
      options: { nearDue?: boolean } = {}
    ): Promise<void> {
      await timerSender.send(wait, options);
    }

    /**
     * Sends what this delivery's writes owe the queue and it has not sent:
     * the step messages in `unsentStepMessages`, plus, on a delivery that
     * is not its message's first, the ones the re-send rule sends again for
     * a delivery that died before it got them out (see `stepsToReenqueue`);
     * and the timers of the wait chains it owns that have none from it yet
     * (`armTimers`). A step message keeps its idempotency key, so one
     * already sent is deduped.
     */
    async function sendOwedMessages(run: WorkflowRun): Promise<void> {
      // Wakes of the runs this delivery handed lock slots to go out before
      // it acks, like its other sends.
      await Promise.all(pendingLockWakes);
      const owed = new Map(unsentStepMessages);
      if (log) {
        const reenqueue = stepResends(log.events);
        for (const step of analyzeLogSteps(log.events)) {
          const id = step.correlationId;
          if (!reenqueue.has(id) || owed.has(id) || sentStepMessages.has(id)) {
            continue;
          }
          noteResent(id);
          owed.set(id, {
            correlationId: id,
            stepName: step.stepName,
            resent: true,
            stepCreatedEventId: step.createdEventId,
            ...(step.createdAt ? { stepCreatedAt: step.createdAt } : {}),
            ...(step.inline || step.starts > 0
              ? { stepAttempt: step.starts + 1 }
              : {}),
          });
        }
      }
      const now = Date.now();
      const immediate: StepMessageSpec[] = [];
      for (const { retryAfter, ...step } of owed.values()) {
        const spec: StepMessageSpec = {
          ...step,
          stepCreatedEventId:
            step.stepCreatedEventId ??
            ownCreationEventIds.get(step.correlationId) ??
            log?.events.find(
              (event) =>
                event.correlationId === step.correlationId &&
                stepCreationOf(event) !== undefined
            )?.eventId,
        };
        const delaySeconds =
          retryAfter === undefined
            ? 0
            : Math.max(0, Math.ceil((+retryAfter - now) / 1000));
        if (delaySeconds > 0) {
          await enqueueStepMessages(run, [spec], delaySeconds);
        } else {
          immediate.push(spec);
        }
      }
      await enqueueStepMessages(run, immediate);
      const events = [
        ...(log?.events ?? []),
        ...[...ownOpenWaits.values()].filter(
          (wait) => !log?.events.some((event) => event.eventId === wait.eventId)
        ),
      ];
      await armTimers(events);
    }

    /**
     * Records a replay divergence. While the recovery budget lasts the
     * delivery replays again from a fresh load (`recover`), and the first
     * natural write of a replay that gets past it reports the count.
     */
    function recordDivergence(err: ReplayDivergenceError):
      | { type: 'recover' }
      | {
          type: 'fail';
          error: Error;
          divergenceCount: number;
          divergenceEventIds: readonly string[];
          logFields: Record<string, unknown>;
        } {
      const priorDivergenceEventId = divergences.at(-1);
      const isRecoveryReplay = divergences.length > 0;
      divergences.push(err.eventId);
      const divergenceCount = divergences.length;
      const maxRecoveryReplays = getReplayDivergenceMaxRetries();
      const divergenceEventIds = divergences.slice(-(maxRecoveryReplays + 1));
      const logFields = {
        errorCode: RUN_ERROR_CODES.REPLAY_DIVERGENCE,
        divergenceEventId: err.eventId,
        priorDivergenceEventId,
        divergenceEventIds,
        divergenceCount,
        maxRecoveryReplays,
        loopIteration,
        deliveryAttempt: metadata.attempt,
        eventLogLength: log?.events.length,
        eventLogLastEventId: log?.events.at(-1)?.eventId,
        isRecoveryReplay,
        hasHookInput: hookInput !== undefined,
        hasWaitContinuation: waitContinuation !== undefined,
      };
      if (divergenceCount <= maxRecoveryReplays) {
        runLogger.warn(
          'Workflow replay diverged; replaying again from a fresh load before declaring the event log corrupted',
          { ...logFields, errorMessage: err.message }
        );
        replayRecoveryReporter = new ReplayRecoveryReporter(
          divergenceCount,
          divergenceEventIds
        );
        return { type: 'recover' };
      }
      return {
        type: 'fail',
        divergenceCount,
        divergenceEventIds,
        logFields,
        error: new CorruptedEventLogError(
          `Workflow replay diverged ${divergenceCount} times after ${maxRecoveryReplays} recovery replays; latest divergent event was ${err.eventId}; divergent event ids: ${divergenceEventIds.join(', ')}. Last divergence: ${err.message}`,
          { cause: err }
        ),
      };
    }
  }

  /**
   * The error for a log at the run's ceiling. Its count is a lower bound
   * when the log is a prefix a load stopped at the ceiling.
   */
  function eventLimitError(
    events: readonly Event[],
    baseEventCount = 0
  ): MaxEventsExceededError {
    assert(maxEventsLimit !== undefined, 'The ceiling is known');
    return new MaxEventsExceededError(
      baseEventCount + countWorkflowEvents(events),
      maxEventsLimit,
      { eventCountIsLowerBound: logStoppedAtEventLimit }
    );
  }

  /**
   * Whether `err`, which ended a replay, is the World refusing a write
   * because the run finished under this delivery: a `run_cancelled` (or
   * another writer's `run_failed`) landed after the pass's terminal check,
   * so the write that followed, such as the next step's creation, was
   * refused. The delivery then acknowledges, as a refused `run_completed`
   * does, instead of logging an error and failing a finished run.
   *
   * Neither error alone says the run finished: a conflict can be an entity
   * that already exists, and a World may answer a 410 for something else
   * (one refuses a write ahead of `run_started` with it). So the run is read
   * again, and a run that has not finished still fails. A read the World
   * answers with an expiry counts as finished whichever error ended the
   * replay: a 410 on the run itself means it ended and passed its retention,
   * and failing it would only log an error before the World refused its
   * `run_failed` as well. A not-found read does not: world-vercel answers
   * any 404 with one, including a route it does not serve, so it fails the
   * run like any other failed read. A transient failure of the read is
   * thrown, so the queue redelivers and the next delivery reads the run
   * again.
   */
  async function runEndedUnderReplay(err: unknown): Promise<boolean> {
    if (!EntityConflictError.is(err) && !RunExpiredError.is(err)) return false;
    const read = await readRunAgain();
    if (read.type === 'unreadable') return false;
    if (read.type === 'read' && !isTerminalWorkflowRunStatus(read.status)) {
      return false;
    }
    recordTerminalRun(world, runId);
    runtimeLogger.info('Run already finished during replay, skipping', {
      workflowRunId: runId,
      ...(read.type === 'read'
        ? { status: read.status }
        : { runExpired: true }),
      message: err.message,
    });
    return true;
  }

  /**
   * The run as {@link runEndedUnderReplay} reads it again: its status,
   * expired (the World answers the read with `RunExpiredError`), or
   * unreadable (any other failure that will not pass, a not-found
   * included). A transient failure is thrown, as the replay's own catch
   * throws one, so the queue redelivers instead of the run failing.
   */
  async function readRunAgain(): Promise<
    | { type: 'read'; status: WorkflowRunStatus }
    | { type: 'expired' }
    | { type: 'unreadable' }
  > {
    try {
      const run = await world.runs.get(runId, { resolveData: 'none' });
      return { type: 'read', status: run.status };
    } catch (readErr) {
      if (RunExpiredError.is(readErr)) return { type: 'expired' };
      if (!isRetryableWorldError(readErr)) return { type: 'unreadable' };
      runLogger.warn(
        'Transient world error during replay; redelivering via queue instead of failing the run',
        {
          errorName: readErr instanceof Error ? readErr.name : 'UnknownError',
          errorMessage:
            readErr instanceof Error ? readErr.message : String(readErr),
          deliveryAttempt: metadata.attempt,
        }
      );
      throw readErr;
    }
  }

  /** Records `run_failed` for an error the run cannot survive. */
  async function failRun(
    terminalError: unknown,
    effectiveWorkflowCode: string,
    /** The divergence episode this failure ends, reported on the write. */
    replayDivergence?: { count: number; eventIds: readonly string[] },
    extraLogFields: Record<string, unknown> = {}
  ): Promise<undefined> {
    const normalizedError = await normalizeUnknownError(terminalError);
    // A thrown thenable is recorded by its settled reason, as a step's is.
    const thrown =
      'unwrapped' in normalizedError
        ? normalizedError.unwrapped
        : terminalError;
    if (thrown instanceof Error) {
      span?.recordException?.(thrown);
    }
    const errorName = normalizedError.name || getErrorName(thrown);
    const errorMessage = normalizedError.message;
    let errorStack = normalizedError.stack || getErrorStack(thrown);
    if (errorStack) {
      const parsedName = parseWorkflowName(workflowName);
      const filename = parsedName?.moduleSpecifier || workflowName;
      errorStack = remapErrorStack(errorStack, filename, effectiveWorkflowCode);
    }
    const errorCode = classifyRunError(thrown);
    runtimeLogger.error('Error while running workflow', {
      ...extraLogFields,
      workflowRunId: runId,
      errorCode,
      errorName,
      errorMessage,
      errorStack,
      errorCause: formatErrorCauseChain(thrown) || undefined,
    });
    if (types.isNativeError(thrown) && errorStack) {
      setErrorStack(thrown, errorStack);
    }
    let failureKey: PayloadKey | undefined;
    let dehydratedError: Uint8Array;
    let failedResult: EventResult | undefined;
    try {
      failureKey = await encryptionKey.value;
      const key = failureKey;
      dehydratedError = await dehydrateOrPlainCopy(
        thrown,
        { ...normalizeSyncError(thrown), stack: errorStack },
        (error) =>
          dehydrateRunError(
            error,
            runId,
            key,
            globalThis,
            (workflowRun?.specVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION
          ),
        (error) =>
          runtimeLogger.warn(
            'Run error could not be serialized, recording it as plain errors',
            { workflowRunId: runId, message: getErrorMessage(error) }
          )
      );
      failedResult = await createEvent(
        {
          eventType: 'run_failed',
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          eventData: { error: dehydratedError, errorCode },
        },
        {
          requestId,
          ...(replayDivergence !== undefined
            ? {
                replayDivergenceCount: replayDivergence.count,
                ...reportedDivergenceEventIds(replayDivergence.eventIds),
              }
            : {}),
        }
      );
    } catch (failErr) {
      if (EntityConflictError.is(failErr) || RunExpiredError.is(failErr)) {
        runtimeLogger.info(
          'Tried failing workflow run, but run has already finished.',
          {
            workflowRunId: runId,
            message:
              failErr instanceof Error ? failErr.message : String(failErr),
          }
        );
        return undefined;
      }
      if (isWorldContractError(failErr)) {
        runtimeLogger.error(
          'Fatal world contract error while recording workflow failure',
          {
            workflowRunId: runId,
            errorCode: RUN_ERROR_CODES.WORLD_CONTRACT_ERROR,
            error: failErr instanceof Error ? failErr.message : String(failErr),
          }
        );
        return undefined;
      }
      throw failErr;
    }
    recordTerminalRun(world, runId);
    const continuationStore = await getContinuationStore.value.catch(
      () => undefined
    );
    await continuationStore?.delete().catch(() => undefined);
    // As for completion: an out-of-band terminal event at a
    // lower position decided the run instead.
    const recordedStatus = failedResult?.run?.status;
    if (recordedStatus !== undefined && recordedStatus !== 'failed') {
      return undefined;
    }
    await afterRunFailed(
      world,
      failedResult?.run ?? workflowRun ?? runId,
      workflowName,
      dehydratedError,
      failureKey,
      errorCode
    );
    span?.setAttributes({
      ...Attribute.WorkflowRunStatus('failed'),
      ...Attribute.WorkflowErrorCode(errorCode),
      ...Attribute.WorkflowErrorName(errorName),
      ...Attribute.WorkflowErrorMessage(errorMessage),
      ...Attribute.ErrorType(errorName),
    });
    return undefined;
  }
}

/** The spec 9 orchestrator, for the shared entrypoint. */
export const spec9Orchestrator: Orchestrator = {
  // A step message is exempt from failing the run: it is retried in place
  // for its whole life (each userland retry is a redelivery), so its
  // delivery count is bounded by the step's retries and the message's
  // retention. Past the cap, the step's own handler fails the step instead
  // when no delivery got it started for a long while
  // (`handleStepMessage`).
  countsTowardMaxDeliveries: (message) => message.stepId === undefined,
  async writeMaxDeliveriesFailure(
    world,
    runId,
    eventData,
    requestId,
    namespace
  ) {
    // The orchestrator's own terminal write, so in-band: load the log for the
    // fence count first. A step message never reaches here (it is exempt
    // from the cap).
    const loaded = await loadWorkflowRunEvents(runId, undefined, {
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    const writer = new InBandWriter(world, runId);
    writer.adoptSnapshot(requireLoadSnapshot(runId, loaded));
    try {
      const written = await writer.create(
        {
          eventType: 'run_failed',
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          eventData,
        },
        { requestId, ...slotSnapshotParams(loaded.events) }
      );
      // A writer of its own, with no delivery to wake the runs the World
      // handed this run's lock slots to on the write: woken here.
      await publishLockHandoffWakes(
        world,
        runId,
        written?.lockHandoffs,
        namespace
      );
      return { run: written?.run };
    } catch (err) {
      if (OrchestratorSupersededError.is(err)) return 'superseded';
      throw err;
    }
  },
  runDelivery: runSpec9Delivery,
};
