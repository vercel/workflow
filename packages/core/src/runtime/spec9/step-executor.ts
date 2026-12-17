import { types } from 'node:util';
import {
  DeliveryStalledError,
  FatalError,
  LockLostError,
  RetryableError,
  RUN_ERROR_CODES,
  RunExpiredError,
  SerializationError,
  ThrottleError,
  TooEarlyError,
} from '@workflow/errors';
import {
  createWorkflowBaseUrl,
  pluralize,
  stepDisplayName,
} from '@workflow/utils';
import type {
  CreateEventParams,
  CreateEventRequest,
  EventResult,
  SerializedData,
  World,
} from '@workflow/world';
import {
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_COMPRESSION,
} from '@workflow/world';
import type { FlushableStreamState } from '../../flushable-stream.js';
import { runtimeLogger, stepLogger } from '../../logger.js';
import { getStepFunction } from '../../private.js';
import type { PayloadKey } from '../../serialization/encryption.js';
import { formatSerializationError } from '../../serialization/errors.js';
import { WorkflowStateRecoveryError } from '../../serialization/state-recovery.js';
import {
  type StateContext,
  stateContextForData,
  stateDehydrateAttributes,
  stateHydrateAttributes,
  stateWriteCounts,
} from '../../serialization/state-refs.js';
import {
  cancelAbortReaders,
  dehydrateStepError,
  dehydrateStepReturnValue,
  hydrateStepArguments,
} from '../../serialization.js';
import { setErrorStack } from '../../set-error-stack.js';
import { contextStorage } from '../../step/context-storage.js';
import * as Attribute from '../../telemetry/semantic-conventions.js';
import { recordStepExecutionDuration, trace } from '../../telemetry.js';
import {
  dehydrateOrPlainCopy,
  getErrorMessage,
  getErrorName,
  getErrorStack,
  markThrownPromiseHandled,
  type NormalizedUnknownError,
  normalizeSyncError,
  normalizeUnknownError,
  promoteAbortErrorToFatal,
} from '../../types.js';
import { getComputeInstanceId } from '../compute-instance.js';
import {
  DEFAULT_STEP_MAX_RETRIES,
  isOptimisticInlineStartExplicitlyDisabled,
} from '../constants.js';
import { assertDeliveryLive, enterStepBody } from '../delivery-watchdog.js';
import { getPortLazy } from '../get-port-lazy.js';
import { memoizeEncryptionKey } from '../helpers.js';
import {
  computeResumeTtrAttributes,
  type ResumeTtrTracking,
} from '../resume-latency.js';
import {
  computeStepLatencyEventData,
  type StepLatencyEventData,
  type StepLatencyTracking,
} from '../step-latency.js';
import {
  excuseHandledStreamFailures,
  isClientDisconnectError,
  markStepBodyReturned,
  settleReleasedStepStreams,
} from '../step-streams.js';
import { isUnserializableStepInputPlaceholder } from '../unserializable-step.js';
import { safeWaitUntil } from '../wait-until.js';
import { isAnsweredRefusal } from './in-band-writer.js';
import type { LostLockSlot } from './step-delivery.js';

/**
 * Whether a step's body may start before its `step_started` is durable: on
 * turbo's optimistic start, and under run-ahead's speculative creation. A
 * step that allows retries (`maxRetries > 0`, the default) is taken to be
 * idempotent and to survive running again after a lost write. One declared
 * with `maxRetries: 0` is not: its body starts only once its start has
 * committed.
 */
export function mayRunBeforeItsStart(stepName: string): boolean {
  return (
    (getStepFunction(stepName)?.maxRetries ?? DEFAULT_STEP_MAX_RETRIES) > 0
  );
}

/** Logged when the World refused the `step_started` of a body that ran. */
export const START_REFUSED_WARNING =
  'Step body ran ahead of its step_started, which then did not commit; the attempt is not in the event log';

/**
 * Logged when the `step_started` of a body that ran failed without the World
 * refusing it: its answer was lost, or it waited behind such a write.
 */
export const START_UNANSWERED_WARNING =
  'Step body ran ahead of its step_started, whose write failed without an answer from the World; the attempt may or may not be in the event log';

/**
 * Logs that a step's body was started before its `step_started` and the
 * start's write then failed. `refused` says the World answered that it
 * committed nothing (`isAnsweredRefusal`), so the log holds no start for the
 * attempt. Otherwise the write got no answer, and the start can be in the
 * log although this delivery never saw it commit. A start queued behind an
 * unanswered write fails with that write's error and is reported the same
 * way, although it was never sent.
 */
export function warnStartNotConfirmed(
  refused: boolean,
  fields: {
    workflowRunId: string;
    stepId: string;
    stepName: string | undefined;
    attempt: number | undefined;
    message: string | undefined;
  }
): void {
  runtimeLogger.warn(
    refused ? START_REFUSED_WARNING : START_UNANSWERED_WARNING,
    fields
  );
}

/**
 * Reports the starts of the speculative creation batches of a delivery that
 * failed, for the steps whose body entered user code. Such a body is handed
 * its start before the batch commits (`StepExecutorParams.started`), so the
 * executor has no write of its own to settle and reports nothing.
 *
 * A batch can fail while a body it started is still reading its input. The
 * report for that step is kept and made when the body enters user code. A
 * body that never does (its input does not hydrate) is not reported: none
 * of its effects can exist.
 */
export class BatchStartReports {
  /** The steps this delivery entered the user code of. */
  private readonly entered = new Set<string>();
  /** Reports kept for the steps of a failed batch that have not entered. */
  private readonly owed = new Map<string, () => void>();

  constructor(private readonly workflowRunId: string) {}

  /** A step's body is entering user code. */
  bodyEntered(stepId: string): void {
    this.entered.add(stepId);
    const report = this.owed.get(stepId);
    if (!report) return;
    this.owed.delete(stepId);
    report();
  }

  /** A creation batch failed. */
  batchFailed(options: {
    starts: Iterable<{ stepId: string; stepName?: string; attempt?: number }>;
    /**
     * The steps whose start the World's answer to the batch holds, or
     * `undefined` when the batch got no answer.
     */
    answered: ReadonlySet<string> | undefined;
    /** What the batch failed with. */
    error: unknown;
  }): void {
    const { answered, error } = options;
    // An answer that lacks the start refused it, and so does an answer that
    // refuses the batch whole.
    const refused = answered !== undefined || isAnsweredRefusal(error);
    for (const start of options.starts) {
      if (answered?.has(start.stepId)) continue;
      const report = () =>
        warnStartNotConfirmed(refused, {
          workflowRunId: this.workflowRunId,
          stepId: start.stepId,
          stepName: start.stepName,
          attempt: start.attempt,
          message: (error as Error | undefined)?.message,
        });
      if (this.entered.has(start.stepId)) report();
      else this.owed.set(start.stepId, report);
    }
  }
}

/**
 * Writes one step event for the executor. The orchestrator passes its
 * in-band writer (inline steps are in-band, and fenced); a background step's
 * queue handler passes a plain out-of-band writer.
 */
export type StepEventWriter = <T extends CreateEventRequest>(
  data: T,
  params?: CreateEventParams
) => Promise<EventResult>;

/** A `step_started` the caller wrote for this attempt. */
export interface CallerStart {
  startedAt: Date;
  /** `Date.now()` right before the write was sent. */
  postSentAtMs?: number;
  /** `Date.now()` once it returned. */
  completedAtMs?: number;
}

export interface StepExecutorParams {
  world: World;
  /**
   * The replay's frozen state context, for an inline step: its input's
   * references resolve against it, and its output's changes are encoded
   * against it. Absent elsewhere; the input's own binding or a recovery from
   * the run's log is used instead.
   */
  stateContext?: StateContext;
  /** Writes this step's events. See {@link StepEventWriter}. */
  createEvent: StepEventWriter;
  /**
   * Called before the step's outcome is written, when its body wrote an
   * event to this run's log itself (a step-initiated abort, or `resumeHook()`
   * on a hook of this run). That event committed before the body returned,
   * so the workflow must consume it before the outcome.
   */
  onOwnRunWrite?: () => void;
  workflowRunId: string;
  /** Deployment that owns the workflow run, for forwarded writable streams. */
  workflowDeploymentId?: string;
  workflowName: string;
  workflowStartedAt: number;
  /** Request ID of the invocation executing this step, when provided by its queue. */
  requestId?: string;
  /** Root run id of this run's lineage, carried into the step context. */
  rootRunId?: string;
  stepId: string;
  stepName: string;
  /**
   * The run's already-resolved encryption key. The property's presence is
   * what counts: `encryptionKey: undefined` means the run is unencrypted and
   * payloads are written in plaintext. Leave the property out to have the
   * executor resolve the key from the World.
   */
  encryptionKey?: PayloadKey;
  /**
   * The workflow run's specVersion, used to gate payload compression.
   * Step outputs/errors are only compressed when the run is marked as
   * compression-capable (specVersion >= 5).
   */
  runSpecVersion?: number;
  /**
   * The attempt this execution is. The caller decides it: the queue message's
   * attempt on a first delivery, the count of `step_started` events plus one
   * after a log read, or the orchestrator's own count for an inline step.
   */
  attempt: number;
  /**
   * When the step's first attempt started, for a retry. The step context's
   * `stepStartedAt` is the step's first start, not this attempt's.
   */
  firstStartedAt?: Date;
  /**
   * When the step's latest attempt started, for an attempt after one that
   * left no outcome. Reported if this attempt exceeds the retry budget.
   */
  lastStartedAt?: Date;
  /**
   * For an attempt above 1: the lock slot whose lease passed while the run
   * held it since the step's creation (`lockLostAtRetry`). The attempt then
   * fails with a `LockLostError` without running the body.
   */
  lostLock?: LostLockSlot;
  /** The step's serialized input, as written on its creation. */
  input: SerializedData;
  /**
   * Epoch ms of the step's `step_created`, for a background step started by
   * its own message. Passed on attempt 1's `step_started` as
   * `CreateEventParams.stepCreatedAt`, and on no other write.
   */
  stepCreatedAt?: number;
  /**
   * Set when the caller already wrote this attempt's `step_started` (an
   * inline step, created by that start). The executor then writes no start
   * of its own.
   */
  started?: CallerStart;
  /**
   * The World's refusal of the `step_started` the caller wrote for this
   * attempt (an inline step's creation-bearing start, refused for a throttle
   * or a finished run). Acted on as a refusal of the executor's own start;
   * the executor writes no start.
   */
  startRefusal?: unknown;
  /** Params for the outcome write (`step_completed` / `step_failed`). */
  terminalEventParams?: CreateEventParams;
  /**
   * Whether a retry at `retryAtMs` would land after the step's queue message
   * expires. The step is then failed instead of retried. For an inline step
   * the message is the one its retry is about to be sent on, so the check is
   * measured from now.
   */
  retryOutlivesMessage?: (retryAtMs: number) => boolean;
  /**
   * Called before the attempt reads its input, ahead of user code. The
   * orchestrator throws from it when its in-band writer has stopped, so a
   * superseded orchestrator never starts a body.
   */
  beforeBody?: () => void;
  /**
   * Called as the attempt enters user code. An attempt that fails before
   * that (an input that does not hydrate, the placeholder of an
   * unserializable input) never calls it: none of its effects can exist.
   */
  onBodyEntered?: () => void;
  /**
   * Start the body before this attempt's `step_started` commits (optimistic
   * start), for a step that allows retries (see {@link mayRunBeforeItsStart}).
   * Set by turbo mode for the inline steps of a run's first delivery, where
   * no other orchestrator of the run can exist yet, so the start cannot be
   * refused by the in-band fence after the body ran; under run-ahead; and,
   * only with the opt-in `WORKFLOW_OPTIMISTIC_BACKGROUND_START`, by a
   * background step's plain first delivery, whose start is out-of-band and
   * fence-free. The `step_started` write still goes out, after
   * {@link runReadyBarrier} and {@link startAfter}, and the outcome write
   * waits for it: if the start fails, the body's outcome is discarded and the
   * start's error (or its mapped result: throttled, gone) is what the caller
   * sees. An explicit `WORKFLOW_OPTIMISTIC_INLINE_START=0` wins and takes the
   * awaited path.
   */
  forceOptimisticStart?: boolean;
  /**
   * Turbo mode only: settles once the backgrounded `run_started` has
   * landed (rejects if it failed). This attempt's `step_started` is sent only
   * after it, on both the optimistic and the awaited path, and an optimistic
   * body's stream and attribute writes wait for it too, so nothing this step
   * writes reaches the World before the run's start. `undefined` outside
   * turbo, where `run_started` was already awaited.
   */
  runReadyBarrier?: Promise<unknown>;
  /**
   * Settles once this step's creation has committed (rejects if it failed).
   * Set when the caller wrote the creation without waiting for it (turbo's
   * optimistic inline start). Resolves with the start when the creation was
   * this attempt's `step_started` (an inline step); otherwise the executor
   * sends `step_started` after it. A failure is the start's failure.
   */
  startAfter?: Promise<CallerStart | undefined | void>;
  /**
   * Latency telemetry (TTFS / STSO): eligibility and anchor timestamps decided
   * by the orchestrator. See runtime/step-latency.ts.
   */
  latencyTracking?: StepLatencyTracking;
  /**
   * Hook-resume TTR telemetry for the step that follows a resumption. See
   * runtime/resume-latency.ts.
   */
  resumeTracking?: ResumeTtrTracking;
}

/**
 * Result of a step execution attempt. The caller decides what happens next
 * (wake the orchestrator, redeliver the message, continue the replay).
 *
 * `result` is the committed outcome write, so the orchestrator can consume
 * its own resolving event only after the commit (see
 * `orchestrator/consume-after-commit.ts`).
 */
export type StepExecutionResult =
  | {
      type: 'completed';
      hasPendingOps?: boolean;
      result: EventResult;
    }
  | { type: 'failed'; result: EventResult }
  | {
      type: 'retry';
      timeoutSeconds: number;
      retryAt: Date;
      result: EventResult;
    }
  | { type: 'gone' }
  | { type: 'throttled'; timeoutSeconds: number };

/**
 * Message of the `step_failed` written when a step exhausts its retries.
 *
 * The step's final attempt wrote `step_started` and then no outcome, so no
 * error from its body exists to report. When the log shows that attempt's
 * start, the message says so, which tells the reader to look at the logs of
 * the invocation that ran it rather than for an error thrown by the step.
 */
export function exceededMaxRetriesMessage(
  stepName: string,
  maxRetries: number,
  lastAttempt?: { attempt: number; startedAt: Date }
): string {
  const base = `Step "${stepName}" exceeded max retries (${maxRetries} ${pluralize('retry', 'retries', maxRetries)})`;
  if (!lastAttempt) return base;
  return `${base}: attempt ${lastAttempt.attempt} started at ${lastAttempt.startedAt.toISOString()} and never recorded a result. The invocation running it likely crashed, ran out of memory, hit its timeout, or was stopped before it could record the result. Check that invocation's logs for the cause.`;
}

/**
 * Writes `step_failed` for a step whose next attempt would exceed its retry
 * budget, without running the body. Used when the log shows the step already
 * started `maxRetries + 1` times, including a `maxRetries: 0` step that is
 * redelivered after its single start.
 */
export async function failStepForExhaustedRetries(params: {
  createEvent: StepEventWriter;
  workflowRunId: string;
  workflowName: string;
  stepId: string;
  stepName: string;
  attempt: number;
  maxRetries: number;
  /** When the attempt before `attempt`, which left no outcome, started. */
  lastStartedAt?: Date;
  encryptionKey: PayloadKey | undefined;
  runSpecVersion?: number;
}): Promise<StepExecutionResult> {
  const message = exceededMaxRetriesMessage(
    params.stepName,
    params.maxRetries,
    params.lastStartedAt
      ? { attempt: params.attempt - 1, startedAt: params.lastStartedAt }
      : undefined
  );
  stepLogger.error('Step exceeded max retries', {
    workflowRunId: params.workflowRunId,
    stepName: params.stepName,
    stepId: params.stepId,
    attempt: params.attempt,
    maxRetries: params.maxRetries,
    ...(params.lastStartedAt
      ? { lastStartedAt: params.lastStartedAt.toISOString() }
      : {}),
  });
  try {
    const result = await params.createEvent({
      eventType: 'step_failed',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      correlationId: params.stepId,
      eventData: {
        stepName: params.stepName,
        workflowName: params.workflowName,
        attempt: params.attempt,
        error: await dehydrateStepError(
          new FatalError(message),
          params.workflowRunId,
          params.encryptionKey,
          [],
          globalThis,
          (params.runSpecVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION
        ),
      },
    });
    return { type: 'failed', result };
  } catch (err) {
    if (RunExpiredError.is(err)) return { type: 'gone' };
    throw err;
  }
}

/**
 * Writes `step_failed` with a `LockLostError` for a step whose next attempt
 * would start after the lease of a lock slot the run held when the step was
 * created, and still holds, passed (see `lockLostAtRetry`), without running
 * the body. The workflow sees the `LockLostError` where it awaits the step.
 */
export async function failStepForLostLock(params: {
  createEvent: StepEventWriter;
  workflowRunId: string;
  workflowName: string;
  stepId: string;
  stepName: string;
  attempt: number;
  lock: LostLockSlot;
  encryptionKey: PayloadKey | undefined;
  runSpecVersion?: number;
}): Promise<StepExecutionResult> {
  const error = new LockLostError(
    params.lock.key,
    params.lock.fencingToken,
    params.lock.leaseExpiresAt
  );
  stepLogger.warn(
    'Step retry not run: the lease of a lock slot the run holds has passed',
    {
      workflowRunId: params.workflowRunId,
      stepName: params.stepName,
      stepId: params.stepId,
      attempt: params.attempt,
      fencingToken: params.lock.fencingToken,
      leaseExpiresAt: params.lock.leaseExpiresAt.toISOString(),
    }
  );
  try {
    const result = await params.createEvent({
      eventType: 'step_failed',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      correlationId: params.stepId,
      eventData: {
        stepName: params.stepName,
        workflowName: params.workflowName,
        attempt: params.attempt,
        error: await dehydrateStepError(
          error,
          params.workflowRunId,
          params.encryptionKey,
          [],
          globalThis,
          (params.runSpecVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION
        ),
      },
    });
    return { type: 'failed', result };
  } catch (err) {
    if (RunExpiredError.is(err)) return { type: 'gone' };
    throw err;
  }
}

/**
 * Writes `step_failed` for a step whose message was delivered past the
 * delivery cap (`WORKFLOW_MAX_QUEUE_DELIVERIES`) without any delivery
 * getting the step started (see `stepDeliveryStalled`), so the workflow sees
 * a failure it can catch instead of a step that never ends. The error is a
 * `FatalError` whose message names `MAX_DELIVERIES_EXCEEDED`.
 */
export async function failStepForExhaustedDeliveries(params: {
  createEvent: StepEventWriter;
  workflowRunId: string;
  workflowName: string;
  stepId: string;
  stepName: string;
  attempt: number;
  deliveries: number;
  maxDeliveries: number;
  encryptionKey: PayloadKey | undefined;
  runSpecVersion?: number;
}): Promise<StepExecutionResult> {
  const message = exceededMaxDeliveriesMessage(
    params.stepName,
    params.deliveries,
    params.maxDeliveries
  );
  const fields = {
    workflowRunId: params.workflowRunId,
    stepName: params.stepName,
    stepId: params.stepId,
    deliveries: params.deliveries,
    maxDeliveries: params.maxDeliveries,
    errorCode: RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED,
  };
  stepLogger.error(
    'Step message exceeded max deliveries without starting',
    fields
  );
  try {
    const result = await params.createEvent({
      eventType: 'step_failed',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      correlationId: params.stepId,
      eventData: {
        stepName: params.stepName,
        workflowName: params.workflowName,
        attempt: params.attempt,
        error: await dehydrateStepError(
          new FatalError(message),
          params.workflowRunId,
          params.encryptionKey,
          [],
          globalThis,
          (params.runSpecVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION
        ),
      },
    });
    return { type: 'failed', result };
  } catch (err) {
    if (RunExpiredError.is(err)) return { type: 'gone' };
    stepLogger.error(
      'Failed to write step_failed for a step message past max deliveries; the queue redelivers it',
      {
        ...fields,
        errorName: err instanceof Error ? err.name : 'UnknownError',
        errorMessage: err instanceof Error ? err.message : String(err),
      }
    );
    throw err;
  }
}

/** The message of a step failed by {@link failStepForExhaustedDeliveries}. */
export function exceededMaxDeliveriesMessage(
  stepName: string,
  deliveries: number,
  maxDeliveries: number
): string {
  return `Step "${stepName}" failed with ${RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED}: its queue message was delivered ${deliveries} times (more than ${maxDeliveries}) without the step starting`;
}

/**
 * Executes one attempt of a step: writes `step_started` (unless the caller
 * already did), hydrates the input, runs the step function, and writes
 * exactly one of `step_completed`, `step_failed` or `step_retrying`.
 *
 * It decides nothing about ownership. The caller already established that
 * this invocation owns the attempt (an inline step in its orchestrator, or
 * the delivery of the step's own message after the log check). No refusal
 * from the World is read as "someone else did it": a refusal propagates, and
 * the queue's redelivery re-checks the log.
 */
export async function executeStep(
  params: StepExecutorParams
): Promise<StepExecutionResult> {
  const {
    world,
    workflowRunId,
    workflowName,
    workflowStartedAt,
    stepId,
    stepName,
    attempt,
  } = params;
  // Truthiness, not presence: `vercel env pull` writes `VERCEL_URL=""` into
  // `.env.local`, and a framework that loads that file locally would otherwise
  // put us on the Vercel branch with nothing to build a host from, making
  // `https://` the base URL of every step.
  const isVercel = Boolean(process.env.VERCEL_URL);
  // Gate payload compression on the run's specVersion.
  const compression =
    (params.runSpecVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION;
  const createEvent = params.createEvent;

  // `step_started` identifies the invocation that performed this attempt.
  // Keep request and compute provenance independent: world-vercel serializes
  // requestId as analytics `vercelId`, while computeInstanceId identifies the
  // worker that executed the step.
  const stepStartedEventParams: CreateEventParams = {
    computeInstanceId: getComputeInstanceId(),
    ...(params.requestId ? { requestId: params.requestId } : {}),
    // A step start latency metric covers a background step's first attempt
    // only; a caller-written start (an inline step) never carries it.
    ...(params.stepCreatedAt !== undefined &&
    params.attempt === 1 &&
    params.started === undefined
      ? { stepCreatedAt: params.stepCreatedAt }
      : {}),
  };

  const spanName = `step.execute ${stepDisplayName(stepName)}`;
  return trace(spanName, {}, async (span) => {
    span?.setAttributes({
      ...Attribute.StepName(stepName),
      ...Attribute.WorkflowName(workflowName),
      ...Attribute.WorkflowRunId(workflowRunId),
      ...Attribute.StepId(stepId),
      ...Attribute.StepAttempt(attempt),
    });

    // The per-run encryption key. A caller that already resolved it (an
    // inline step) passes it as `encryptionKey`, `undefined` included for an
    // unencrypted run; otherwise it is resolved once, on first use.
    const getEncryptionKey: () => Promise<PayloadKey | undefined> =
      'encryptionKey' in params
        ? async () => params.encryptionKey
        : memoizeEncryptionKey(world, workflowRunId);

    const stepFn = getStepFunction(stepName);
    if (!stepFn || typeof stepFn !== 'function') {
      // Step function not registered: fail the step immediately (not the run)
      // so the workflow can handle it via try/catch in user code.
      const errorMessage = `Step "${stepName}" is not registered in the current deployment. This usually indicates a build or bundling issue that caused the step to not be included in the deployment.`;
      runtimeLogger.error('Step function not registered, failing step', {
        workflowRunId,
        stepName,
        stepId,
      });
      try {
        // Turbo: the outcome of a step created in the background still
        // follows the run's start and the step's own creation. A rejection
        // fails this write with the earlier write's error.
        if (params.runReadyBarrier) await params.runReadyBarrier;
        if (params.startAfter) await params.startAfter;
        const result = await createEvent(
          {
            eventType: 'step_failed',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            correlationId: stepId,
            eventData: {
              stepName,
              workflowName,
              attempt,
              error: await dehydrateStepError(
                new FatalError(errorMessage),
                workflowRunId,
                await getEncryptionKey(),
                [],
                globalThis,
                compression
              ),
            },
          },
          params.terminalEventParams
        );
        span?.setAttributes({
          ...Attribute.StepStatus('failed'),
          ...Attribute.StepFatalError(true),
        });
        return { type: 'failed', result };
      } catch (err) {
        if (RunExpiredError.is(err)) return { type: 'gone' };
        throw err;
      }
    }

    const maxRetries = stepFn.maxRetries ?? DEFAULT_STEP_MAX_RETRIES;
    span?.setAttributes({
      ...Attribute.StepMaxRetries(maxRetries),
    });

    // A re-run of an open inline step (attempt above 1) under a lock slot
    // whose lease passed fails without running the body (`lockLostAtRetry`).
    if (attempt > 1 && params.lostLock !== undefined) {
      return await failStepForLostLock({
        createEvent,
        workflowRunId,
        workflowName,
        stepId,
        stepName,
        attempt,
        lock: params.lostLock,
        encryptionKey: params.encryptionKey ?? (await getEncryptionKey()),
        runSpecVersion: params.runSpecVersion,
      });
    }

    // An attempt past the retry budget fails without running the body. The
    // step's own message checks this before calling here; an orchestrator
    // that re-runs an open inline step (after a crash, or after an overlap
    // the fence refused) reaches it here, so a `maxRetries: 0` inline step
    // that already started is failed, not run again.
    if (attempt > maxRetries + 1) {
      return await failStepForExhaustedRetries({
        createEvent,
        workflowRunId,
        workflowName,
        stepId,
        stepName,
        attempt,
        maxRetries,
        ...(params.lastStartedAt
          ? { lastStartedAt: params.lastStartedAt }
          : {}),
        encryptionKey: await getEncryptionKey(),
        runSpecVersion: params.runSpecVersion,
      });
    }

    // `Date.now()` taken immediately before the `step_started` create is
    // issued; anchors RSFS's end point.
    let stepStartPostSentAtMs = params.started?.postSentAtMs;
    // `Date.now()` once the `step_started` response returned: T6 of the
    // hook-resume TTR window.
    let stepClaimCompletedAtMs = params.started?.completedAtMs;
    let stepStartedAt: Date;
    const startEvent = {
      eventType: 'step_started' as const,
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      correlationId: stepId,
      eventData: {
        stepName,
        attempt,
      },
    };
    // A start refused for load or by a World that still keeps step rows
    // redelivers rather than failing; a start on a finished run ends the
    // attempt. Anything else propagates.
    const startErrorToResult = (
      err: unknown
    ): StepExecutionResult | undefined => {
      if (ThrottleError.is(err)) {
        const retryAfter = Math.max(
          1,
          typeof err.retryAfter === 'number' ? err.retryAfter : 1
        );
        runtimeLogger.info('Throttled on step_started, deferring', {
          retryAfterSeconds: retryAfter,
        });
        return { type: 'throttled', timeoutSeconds: retryAfter };
      }
      if (TooEarlyError.is(err)) {
        // A World that still keeps step rows may refuse a start before its
        // recorded `retryAfter`; redeliver and let the log check decide.
        return {
          type: 'throttled',
          timeoutSeconds: Math.max(1, err.retryAfter ?? 1),
        };
      }
      if (RunExpiredError.is(err)) {
        runtimeLogger.info(
          `Workflow run "${workflowRunId}" has already completed, skipping step "${stepId}": ${err.message}`
        );
        return { type: 'gone' };
      }
      return undefined;
    };
    if (params.startRefusal !== undefined) {
      const mapped = startErrorToResult(params.startRefusal);
      if (mapped) return mapped;
    }
    // Optimistic start (see `forceOptimisticStart`): the body runs now and
    // `step_started` follows the run's start and the step's creation in the
    // background.
    const optimisticStart =
      params.forceOptimisticStart === true &&
      params.started === undefined &&
      !isOptimisticInlineStartExplicitlyDisabled() &&
      mayRunBeforeItsStart(stepName);
    span?.setAttributes(
      Attribute.StepStartStrategy(
        params.started
          ? 'batch_preclaimed'
          : optimisticStart
            ? 'optimistic'
            : 'awaited'
      )
    );
    // Settled outcome of the optimistic `step_started`. Handlers are attached
    // at once, so a fast rejection never surfaces as an unhandled rejection
    // while the body runs.
    let optimisticStartSettled:
      | Promise<{ ok: true } | { ok: false; err: unknown }>
      | undefined;
    if (params.started) {
      stepStartedAt = params.started.startedAt;
    } else if (optimisticStart) {
      const startedPromise = Promise.all([
        params.runReadyBarrier,
        params.startAfter,
      ]).then(async ([, callerStart]) => {
        if (callerStart) {
          stepStartPostSentAtMs = callerStart.postSentAtMs;
          stepClaimCompletedAtMs = callerStart.completedAtMs;
          return;
        }
        // Taken right before the create, after the barriers: RSFS measures
        // the run_started-to-POST stretch, and under turbo the barrier wait
        // is part of it.
        stepStartPostSentAtMs = Date.now();
        await createEvent(startEvent, stepStartedEventParams);
        stepClaimCompletedAtMs = Date.now();
      });
      optimisticStartSettled = startedPromise.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err })
      );
      stepStartedAt = new Date();
    } else {
      try {
        // Turbo with optimistic start withheld (an explicit
        // `WORKFLOW_OPTIMISTIC_INLINE_START=0`): the awaited start still
        // follows the backgrounded `run_started` and the step's creation.
        if (params.runReadyBarrier) await params.runReadyBarrier;
        const callerStart = params.startAfter
          ? await params.startAfter
          : undefined;
        if (callerStart) {
          stepStartPostSentAtMs = callerStart.postSentAtMs;
          stepClaimCompletedAtMs = callerStart.completedAtMs;
          stepStartedAt = callerStart.startedAt;
        } else {
          stepStartPostSentAtMs = Date.now();
          const startResult = await createEvent(
            startEvent,
            stepStartedEventParams
          );
          stepClaimCompletedAtMs = Date.now();
          stepStartedAt = startResult.event?.createdAt ?? new Date();
        }
      } catch (err) {
        const mapped = startErrorToResult(err);
        if (mapped) return mapped;
        throw err;
      }
    }
    /** Whether the attempt entered user code. */
    let bodyEntered = false;
    /**
     * Waits for the optimistic `step_started`. Returns the result that
     * replaces the attempt's outcome when the start did not commit (the
     * body's outcome is then discarded), and throws the start's error when it
     * maps to none. Called before every outcome write, so no outcome reaches
     * the World ahead of, or without, its start.
     */
    const reconcileOptimisticStart = async (): Promise<
      StepExecutionResult | undefined
    > => {
      if (!optimisticStartSettled) return undefined;
      const settled = await optimisticStartSettled;
      if (settled.ok) {
        // The start's POST time is known only now; RSFS was computed before
        // the body without it.
        const anchorMs = params.latencyTracking?.rsfsAnchorMs;
        if (
          latencyEventData &&
          latencyEventData.rsfs === undefined &&
          anchorMs !== undefined &&
          stepStartPostSentAtMs !== undefined
        ) {
          latencyEventData.rsfs = Math.max(0, stepStartPostSentAtMs - anchorMs);
          span?.setAttributes(Attribute.StepRsfsMs(latencyEventData.rsfs));
        }
        return undefined;
      }
      const refused = isAnsweredRefusal(settled.err);
      span?.setAttributes(
        refused
          ? { 'workflow.step.start_committed': false }
          : { 'workflow.step.start_outcome_unknown': true }
      );
      // The body ran and its start's write failed: this log line and the
      // span are the only record that it did. An attempt that failed before
      // it entered user code has no effect to report.
      if (bodyEntered) {
        warnStartNotConfirmed(refused, {
          workflowRunId,
          stepId,
          stepName,
          attempt,
          message: (settled.err as Error | undefined)?.message,
        });
      }
      const mapped = startErrorToResult(settled.err);
      if (!mapped) throw settled.err;
      return mapped;
    };

    span?.setAttributes({
      ...Attribute.StepStatus('running'),
    });

    let result: unknown;

    // Ops that must be durably committed before step completion (e.g. a
    // step-initiated abort's hook_received event). See StepContext. Declared
    // outside the try so the failure path below can also drain them.
    const preCompletionOps: Promise<void>[] = [];
    // Events the body itself wrote to this run's log (`StepContext`).
    const ownRunWrites = { count: 0 };
    const ops: Promise<void>[] = [];
    const streamStates: FlushableStreamState[] = [];
    let opsSettled = true;

    // Latency telemetry to attach to this step's terminal event.
    let latencyEventData: StepLatencyEventData | undefined;

    // Outside the try: a throw here (the orchestrator was superseded) must
    // not be recorded as a step failure.
    params.beforeBody?.();

    try {
      const encryptionKey = await getEncryptionKey();
      let stateContext =
        params.stateContext ?? stateContextForData(params.input);
      const hydratedInput = await trace(
        'step.hydrate',
        {},
        async (hydrateSpan) => {
          const startTime = Date.now();
          const hydrated = await hydrateStepArguments(
            params.input,
            workflowRunId,
            encryptionKey,
            ops,
            globalThis,
            {},
            params.workflowDeploymentId,
            streamStates,
            // A workflow-created writable passed into an optimistic step can
            // emit chunks before run_started lands, just like getWritable().
            optimisticStart ? params.runReadyBarrier : undefined,
            stateContext
          );
          // The step writes its output through the layer the hydrated input
          // is bound to, not the context shared with other inline steps.
          stateContext = stateContextForData(hydrated) ?? stateContext;
          const durationMs = Date.now() - startTime;
          hydrateSpan?.setAttributes({
            ...stateHydrateAttributes(stateContext),
            ...Attribute.StepArgumentsCount(hydrated.args.length),
            ...Attribute.QueueDeserializeTimeMs(durationMs),
          });
          return hydrated;
        }
      );

      // Finalization of an unserializable-argument step writes step_created
      // (placeholder input) and step_failed as two separate durable writes.
      // A crash between them leaves the placeholder stored as the input.
      // NEVER run user code with placeholder arguments; complete the intended
      // failure instead. The SerializationError is fatal.
      if (isUnserializableStepInputPlaceholder(hydratedInput)) {
        const { message, hint } = formatSerializationError(
          'step arguments',
          undefined
        );
        throw new SerializationError(message, { hint });
      }

      const args = hydratedInput.args;
      const thisVal = hydratedInput.thisVal ?? null;
      const workflowBaseUrl = createWorkflowBaseUrl(
        isVercel
          ? `https://${process.env.VERCEL_URL}`
          : `http://localhost:${(await getPortLazy()) ?? 3000}`
      );

      // --- User code execution ---
      let userCodeError: unknown;
      let userCodeFailed = false;

      const executionStartTime = Date.now();
      latencyEventData = computeStepLatencyEventData({
        tracking: params.latencyTracking,
        stepCodeStartedAtMs: executionStartTime,
        attempt,
        lazyStepStart: false,
        optimisticStart,
        preclaimedStart: params.started !== undefined,
        stepStartPostSentAtMs,
      });
      if (latencyEventData) {
        span?.setAttributes({
          ...(latencyEventData.ttfs !== undefined
            ? Attribute.StepTtfsMs(latencyEventData.ttfs)
            : {}),
          ...(latencyEventData.stso !== undefined
            ? Attribute.StepStsoMs(latencyEventData.stso)
            : {}),
          ...(latencyEventData.rsfs !== undefined
            ? Attribute.StepRsfsMs(latencyEventData.rsfs)
            : {}),
          ...(latencyEventData.finalSchedulingReplay !== undefined
            ? Attribute.StepFinalSchedulingReplayMs(
                latencyEventData.finalSchedulingReplay
              )
            : {}),
          ...Attribute.StepLatencyOptimizations(
            latencyEventData.optimizations ?? []
          ),
        });
      }
      // Close the hook-resume TTR measurement immediately before user code.
      // The `reported` latch makes one resumption yield one sample.
      const reportResumeTtr = (): void => {
        const tracking = params.resumeTracking;
        if (!tracking || tracking.reported) return;
        const attributes = computeResumeTtrAttributes({
          tracking,
          attempt,
          stepClaimStartedAtMs: stepStartPostSentAtMs,
          stepClaimCompletedAtMs,
          stepCodeStartedAtMs: Date.now(),
        });
        if (!attributes) return;
        tracking.reported = true;
        span?.setAttributes(attributes);
      };

      // A handler the delivery watchdog abandoned starts no body: the
      // redelivery owns the step now.
      assertDeliveryLive();
      // Set as the body is entered: holds the delivery watchdog while user
      // code runs, and released in the `finally` below. The claim write
      // before the body and the outcome write after it are not held.
      let leaveStepBody: (() => void) | undefined;
      let stepExecutionStatus: 'ok' | 'error' = 'ok';
      const stepExecutionStartTime = performance.now();
      try {
        result = await trace('step.execute', {}, async () => {
          return await contextStorage.run(
            {
              stepMetadata: {
                stepName,
                stepId,
                stepStartedAt: new Date(
                  +(params.firstStartedAt ?? stepStartedAt)
                ),
                attempt,
                maxAttempts: maxRetries + 1,
              },
              workflowMetadata: {
                workflowName,
                workflowRunId,
                workflowStartedAt: new Date(+workflowStartedAt),
                url: workflowBaseUrl,
                features: { encryption: !!encryptionKey },
              },
              workflowDeploymentId: params.workflowDeploymentId,
              rootRunId: params.rootRunId,
              ops,
              preCompletionOps,
              ownRunWrites,
              streamStates,
              closureVars: hydratedInput.closureVars,
              encryptionKey,
              // A body can run before turbo's backgrounded `run_started` has
              // landed, an optimistic one and one whose start the creation
              // batch pre-claimed alike, and the World refuses every other
              // event of the run until it has. The body's direct World
              // writes (`setAttributes`) wait on the barrier, which is
              // undefined outside turbo and already settled once it landed.
              runReadyBarrier: params.runReadyBarrier,
              runSpecVersion: params.runSpecVersion,
            },
            () => {
              // Ahead of T7 below, which stays the last clock reading before
              // user code.
              leaveStepBody = enterStepBody(workflowRunId);
              // The last instant before user code: T7 of the resume window.
              reportResumeTtr();
              world.telemetry?.recordStepExecution?.(stepId);
              bodyEntered = true;
              params.onBodyEntered?.();
              return stepFn.apply(thisVal, args);
            }
          );
        });
      } catch (err) {
        stepExecutionStatus = 'error';
        userCodeError = err;
        userCodeFailed = true;
      } finally {
        leaveStepBody?.();
        markStepBodyReturned(streamStates);
        void recordStepExecutionDuration(
          performance.now() - stepExecutionStartTime,
          stepExecutionStatus
        );
      }
      const executionTimeMs = Date.now() - executionStartTime;

      // Tear down abort-stream readers opened while hydrating the arguments,
      // on success and on failure, so a signal-bearing step does not leak one.
      cancelAbortReaders(...args, thisVal, hydratedInput.closureVars);

      if (userCodeFailed) {
        await settleReleasedStepStreams(streamStates).catch((error) => {
          runtimeLogger.warn(
            'Failed to drain released streams after step error',
            {
              workflowRunId,
              stepId,
              error: error instanceof Error ? error.message : String(error),
            }
          );
        });
        throw userCodeError;
      }

      span?.setAttributes({
        ...Attribute.QueueExecutionTimeMs(executionTimeMs),
      });

      result = await trace('step.dehydrate', {}, async (dehydrateSpan) => {
        const startTime = Date.now();
        const stateBefore = stateWriteCounts(stateContext);
        const dehydrated = await dehydrateStepReturnValue(
          result,
          workflowRunId,
          encryptionKey,
          ops,
          globalThis,
          false,
          false,
          compression,
          // A returned stream is piped to the World after the body, within
          // this step's op flush: gate its first write on the run-ready
          // barrier. Undefined on the awaited path.
          optimisticStart ? params.runReadyBarrier : undefined,
          ops,
          // Step-initiated aborts are read by this deployment's runtime.
          true,
          stateContext
        );
        const durationMs = Date.now() - startTime;
        dehydrateSpan?.setAttributes({
          ...stateDehydrateAttributes(stateContext, stateBefore),
          ...Attribute.QueueSerializeTimeMs(durationMs),
          ...Attribute.StepResultType(typeof dehydrated),
        });
        return dehydrated;
      });

      // Arm the background flush before the durability wait so lock-held
      // streams keep their lifecycle even if a drain fails.
      if (ops.length > 0) {
        const stepOps = excuseHandledStreamFailures(
          ops,
          streamStates,
          (error) => {
            runtimeLogger.warn(
              'Step body handled a stream write failure; completing the step',
              {
                workflowRunId,
                stepId,
                error: error instanceof Error ? error.message : String(error),
              }
            );
          }
        );
        const opsPromise = Promise.all(stepOps);
        safeWaitUntil(opsPromise, (err) => {
          runtimeLogger.warn('Background flush of step stream ops failed', {
            workflowRunId,
            stepId,
            error: err instanceof Error ? err.message : String(err),
          });
        });

        opsSettled = false;
        const opsSettledPromise = Promise.race([
          opsPromise.then(
            () => {
              opsSettled = true;
            },
            (err) => {
              if (isClientDisconnectError(err)) {
                opsSettled = true;
                return;
              }
              throw err;
            }
          ),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ]);
        opsSettledPromise.catch(() => {});

        await settleReleasedStepStreams(streamStates);
        await opsSettledPromise;
      }

      // Commit must-be-durable ops (e.g. a step-initiated abort's
      // hook_received event) before writing step_completed, so a continuation
      // triggered by that event observes the abort rather than racing it.
      if (preCompletionOps.length > 0) {
        await Promise.all(preCompletionOps).catch(() => {});
      }
      if (preCompletionOps.length > 0 || ownRunWrites.count > 0) {
        params.onOwnRunWrite?.();
      }
    } catch (err: unknown) {
      markThrownPromiseHandled(err);
      // The run's log could not be read to rebuild this step's frozen state
      // input: retry the delivery, not the user's step (its body has not run).
      if (WorkflowStateRecoveryError.is(err)) throw err;
      // The delivery was abandoned by its watchdog: not a failure of the step.
      if (DeliveryStalledError.is(err)) throw err;
      if (preCompletionOps.length > 0) {
        await Promise.all(preCompletionOps).catch(() => {});
      }
      if (preCompletionOps.length > 0 || ownRunWrites.count > 0) {
        params.onOwnRunWrite?.();
      }

      const effectiveErr = promoteAbortErrorToFatal(err);

      const normalizedError = await normalizeUnknownError(effectiveErr);
      const normalizedStack =
        normalizedError.stack || getErrorStack(effectiveErr) || '';

      const thrown =
        'unwrapped' in normalizedError
          ? promoteAbortErrorToFatal(normalizedError.unwrapped)
          : effectiveErr;
      // Describes `thrown` itself: for a thrown thenable `normalizedError`
      // describes it as `Promise rejection: <reason>`, but the event records
      // the reason.
      const thrownFallback: NormalizedUnknownError = {
        ...normalizeSyncError(thrown),
        stack: normalizedStack,
      };

      const dehydrateFailure = async (
        value: unknown,
        fallback: NormalizedUnknownError
      ) => {
        const key = await getEncryptionKey();
        return dehydrateOrPlainCopy(
          value,
          fallback,
          (error) =>
            dehydrateStepError(
              error,
              workflowRunId,
              key,
              [],
              globalThis,
              compression
            ),
          (error) =>
            stepLogger.warn(
              'Step error could not be serialized, recording it as plain errors',
              { workflowRunId, stepName, message: getErrorMessage(error) }
            )
        );
      };

      if (thrown instanceof Error) {
        span?.recordException?.(thrown);
      }

      const isFatal = FatalError.is(thrown);

      span?.setAttributes({
        ...Attribute.StepErrorName(getErrorName(thrown)),
        ...Attribute.StepErrorMessage(normalizedError.message),
        ...Attribute.ErrorType(getErrorName(thrown)),
        ...Attribute.ErrorCategory(
          isFatal
            ? 'fatal'
            : RetryableError.is(thrown)
              ? 'retryable'
              : 'transient'
        ),
        ...Attribute.ErrorRetryable(!isFatal),
      });

      if (RunExpiredError.is(err)) {
        // The World answered that the run is gone. The delivery acknowledges
        // without an outcome, so a wrong answer here strands the run: logged
        // at warn so it shows without DEBUG.
        stepLogger.warn('Workflow run gone, skipping step', {
          workflowRunId,
          stepId,
          during: 'body',
          message: err.message,
          status: err.status,
        });
        return { type: 'gone' };
      }

      // No outcome is written for an optimistic body whose start did not
      // commit.
      const lost = await reconcileOptimisticStart();
      if (lost) return lost;

      const writeFailed = async (
        error: unknown,
        fallback: NormalizedUnknownError,
        attributes: Parameters<NonNullable<typeof span>['setAttributes']>[0]
      ): Promise<StepExecutionResult> => {
        try {
          const failed = await createEvent(
            {
              eventType: 'step_failed',
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
              correlationId: stepId,
              eventData: {
                stepName,
                workflowName,
                attempt,
                error: await dehydrateFailure(error, fallback),
                ...latencyEventData,
              },
            },
            // The body ran: losing this write to redelivery would run it again.
            { ...params.terminalEventParams, afterStepBody: true }
          );
          span?.setAttributes({
            ...Attribute.StepStatus('failed'),
            ...attributes,
          });
          return { type: 'failed', result: failed };
        } catch (writeErr) {
          if (RunExpiredError.is(writeErr)) return { type: 'gone' };
          throw writeErr;
        }
      };

      if (isFatal) {
        stepLogger.error(
          'Encountered FatalError while executing step, bubbling up to parent workflow',
          { workflowRunId, stepName, errorStack: normalizedStack }
        );
        if (types.isNativeError(thrown) && normalizedStack) {
          setErrorStack(thrown, normalizedStack);
        }
        return writeFailed(
          thrown,
          thrownFallback,
          Attribute.StepFatalError(true)
        );
      }

      span?.setAttributes({
        ...Attribute.StepAttempt(attempt),
        ...Attribute.StepMaxRetries(maxRetries),
      });

      const writeExhausted = (message: string) => {
        const wrappedError = new FatalError(message);
        (wrappedError as Error).cause = thrown;
        if (normalizedStack) wrappedError.stack = normalizedStack;
        return writeFailed(
          wrappedError,
          { name: wrappedError.name, message, stack: normalizedStack },
          Attribute.StepRetryExhausted(true)
        );
      };

      if (attempt >= maxRetries + 1) {
        stepLogger.error(
          'Max retries reached, bubbling error to parent workflow',
          {
            workflowRunId,
            stepName,
            attempt,
            retryCount: attempt - 1,
            errorStack: normalizedStack,
          }
        );
        return writeExhausted(
          `Step "${stepName}" failed after ${maxRetries} ${pluralize('retry', 'retries', maxRetries)}: ${normalizedError.message}`
        );
      }

      const retryAt = RetryableError.is(thrown)
        ? new Date(thrown.retryAfter)
        : new Date(Date.now() + 1000);
      if (params.retryOutlivesMessage?.(retryAt.getTime())) {
        stepLogger.error(
          'Step retry would outlive its queue message, failing the step',
          { workflowRunId, stepName, attempt, retryAt: retryAt.toISOString() }
        );
        return writeExhausted(
          `Step "${stepName}" could not be retried: its next attempt at ${retryAt.toISOString()} is past the retention of its queue message: ${normalizedError.message}`
        );
      }

      if (RetryableError.is(thrown)) {
        stepLogger.info('Encountered RetryableError, step will be retried', {
          workflowRunId,
          stepName,
          attempt,
          message: thrown.message,
        });
      } else {
        stepLogger.info('Encountered Error, step will be retried', {
          workflowRunId,
          stepName,
          attempt,
          errorStack: normalizedStack,
        });
      }

      if (types.isNativeError(thrown) && normalizedStack) {
        setErrorStack(thrown, normalizedStack);
      }
      let retrying: EventResult;
      try {
        retrying = await createEvent({
          eventType: 'step_retrying',
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          correlationId: stepId,
          eventData: {
            stepName,
            attempt,
            error: await dehydrateFailure(thrown, thrownFallback),
            retryAfter: retryAt,
          },
        });
      } catch (writeErr) {
        if (RunExpiredError.is(writeErr)) return { type: 'gone' };
        throw writeErr;
      }

      const timeoutSeconds = Math.max(
        1,
        Math.ceil((retryAt.getTime() - Date.now()) / 1000)
      );

      span?.setAttributes({
        ...Attribute.StepRetryTimeoutSeconds(timeoutSeconds),
        ...Attribute.StepRetryWillRetry(true),
      });

      return { type: 'retry', timeoutSeconds, retryAt, result: retrying };
    }

    // No outcome is written for an optimistic body whose start did not
    // commit.
    const lost = await reconcileOptimisticStart();
    if (lost) return lost;

    // Create step_completed event outside the step execution failure path:
    // persistence failures are infrastructure errors and should redeliver the
    // queue message, not become user step_retrying/step_failed events.
    let completedResult: EventResult;
    try {
      completedResult = await createEvent(
        {
          eventType: 'step_completed',
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          correlationId: stepId,
          eventData: {
            stepName,
            workflowName,
            result: result as Uint8Array,
            ...latencyEventData,
          },
        },
        params.terminalEventParams
      );
    } catch (err) {
      if (RunExpiredError.is(err)) {
        // The World answered that the run is gone. The delivery acknowledges
        // without an outcome, so a wrong answer here strands the run: logged
        // at warn so it shows without DEBUG.
        stepLogger.warn('Workflow run gone, skipping step', {
          workflowRunId,
          stepId,
          during: 'outcome',
          message: err.message,
          status: err.status,
        });
        return { type: 'gone' };
      }
      throw err;
    }

    span?.setAttributes({
      ...Attribute.StepStatus('completed'),
      ...Attribute.StepResultType(typeof result),
    });

    if (ops.length > 0) {
      stepLogger.debug('Step has pending ops', {
        workflowRunId,
        stepName,
        opsCount: ops.length,
      });
    }
    return {
      type: 'completed',
      hasPendingOps: !opsSettled,
      result: completedResult,
    };
  });
}
