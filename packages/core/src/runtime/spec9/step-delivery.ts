import {
  type Event,
  isTerminalRunEventType,
  QUEUE_MIN_STEP_REDELIVERY_SPAN_MS,
} from '@workflow/world';
import { stepCreationOf } from './log-state.js';

/**
 * What a background step's queue handler does with one delivery of the step's
 * message. The handler never replays the workflow; this is the whole decision
 * it makes before it runs a body.
 */
export type StepDeliveryDecision =
  /** Acknowledge the message without running the body. */
  | { action: 'ack'; reason: 'step-terminal' | 'run-terminal' }
  /**
   * Redeliver the same message after `timeoutSeconds`: the step's retry is
   * not due yet (`retry-after`), or the World refused the read that would
   * decide for load (`throttled`).
   */
  | {
      action: 'redeliver';
      timeoutSeconds: number;
      reason: 'retry-after' | 'throttled';
    }
  /**
   * Write `step_failed` for exceeding the retry budget, then acknowledge.
   * `lastStartedAt` is when the attempt that left no outcome started.
   */
  | {
      action: 'fail';
      attempt: number;
      reason: 'max-retries';
      lastStartedAt?: Date;
    }
  /**
   * Write `step_failed` with a `LockLostError` for the lock slot `lock`
   * names, then acknowledge: the attempt would start after that slot's lease
   * passed (see {@link lockLostAtRetry}).
   */
  | {
      action: 'fail';
      attempt: number;
      reason: 'lock-lost';
      lock: LostLockSlot;
    }
  /**
   * Write `step_started` with this attempt, then run the body.
   * `firstStartedAt` is when the step's first attempt started, when the log
   * shows one: the step's `stepStartedAt` stays that of its first attempt.
   */
  | {
      action: 'run';
      attempt: number;
      firstStartedAt?: Date;
    };

/**
 * Whether a delivery must read the run's full log before deciding.
 *
 * Only the first delivery of a message that marks neither a retry nor a
 * re-send may skip the read. Any other delivery may follow a committed
 * outcome whose response was lost, an invocation that died mid-body, or an
 * early redelivery, and only the log can tell those apart. A re-sent message
 * (`stepResent`) was sent from a log that may be older than the step's
 * progress: its first delivery may come after the step's outcome. A queue
 * that cannot report a delivery count gives `undefined`, which is treated as
 * "possibly a redelivery".
 */
export function stepDeliveryNeedsLogRead(params: {
  deliveryCount: number | undefined;
  stepAttempt: number | undefined;
  stepResent?: boolean;
}): boolean {
  return (
    params.deliveryCount !== 1 ||
    (params.stepAttempt ?? 1) > 1 ||
    params.stepResent === true
  );
}

/**
 * The decision for a delivery that may skip the log read
 * ({@link stepDeliveryNeedsLogRead} returned false): the message's own attempt.
 */
export function firstDeliveryDecision(
  stepAttempt: number | undefined
): StepDeliveryDecision {
  return { action: 'run', attempt: stepAttempt ?? 1 };
}

/**
 * The decision a delivery can take from the step's own latest event alone,
 * before (and instead of) reading the run's full log: `redeliver` while that
 * event is a `step_retrying` whose `retryAfter` is still ahead, else
 * `undefined` (read the full log).
 *
 * A step that retries after a long `retryAfter` waits on one message that the
 * queue redelivers early (world-vercel at least every 900 s), and each such
 * delivery used to read the whole log to find the retry not yet due.
 *
 * The only decision it takes is to defer, and deferring stays safe on a stale
 * or eventually consistent read:
 * - A step's later `step_started`, outcome or retry is written only by a
 *   delivery of this message that read the full log after `retryAfter`, so
 *   while the latest `step_retrying` names a time still ahead nothing newer
 *   can exist; and an older `step_retrying` always names a time already past
 *   (its successor's start came after it), so it never defers.
 * - A terminal run or step the read missed only delays the acknowledgement to
 *   `retryAfter`, when the delivery reads the full log before anything else.
 * - Past the delivery cap the full read would not fail the step either: a
 *   pending `retryAfter` counts as activity (`stepDeliveryStalled`).
 */
export function pendingRetryDecision(
  latestStepEvent: Event | undefined,
  nowMs: number
): StepDeliveryDecision | undefined {
  if (latestStepEvent?.eventType !== 'step_retrying') return undefined;
  const retryAfter = latestStepEvent.eventData?.retryAfter;
  const retryAtMs = retryAfter ? new Date(retryAfter).getTime() : Number.NaN;
  if (!Number.isFinite(retryAtMs) || retryAtMs <= nowMs) return undefined;
  return {
    action: 'redeliver',
    timeoutSeconds: Math.max(1, Math.ceil((retryAtMs - nowMs) / 1000)),
    reason: 'retry-after',
  };
}

/**
 * Whether a delivery that must read the log may first try
 * {@link pendingRetryDecision}: one that may be a retry's early redelivery,
 * a redelivery of the message (`deliveryCount` above 1, or unknown) or the
 * first delivery of an inline step's retry moved to the background
 * (`stepAttempt` above 1). A re-sent message's first delivery is for a step
 * that never started, which has no retry to wait for.
 */
export function mayBePendingRetry(params: {
  deliveryCount: number | undefined;
  stepAttempt: number | undefined;
}): boolean {
  return params.deliveryCount !== 1 || (params.stepAttempt ?? 1) > 1;
}

/**
 * The decision for a delivery that read the run's full log. The rows of the
 * table, in order:
 *
 * | Log shows | Decision |
 * |---|---|
 * | a terminal event for the step | ack, no body |
 * | a terminal run event | ack, no body |
 * | the latest `step_retrying`'s `retryAfter` not reached | redeliver after the rest |
 * | a retry, under a lock slot whose lease passed ({@link lockLostAtRetry}) | `step_failed` with `LockLostError`, ack |
 * | attempt above `maxRetries + 1` | `step_failed`, ack |
 * | otherwise | `step_started` with attempt = starts + 1, run the body |
 *
 * Attempt is the number of `step_started` events for the step plus one. With
 * one live owner per step that count is exact, so a `maxRetries: 0` step
 * that already started once is failed instead of run again: at most once per
 * live owner. A duplicate delivery after a lease expiry is a second owner: if
 * it reads the log before the first `step_started` lands, both run the body.
 */
export function decideStepDelivery(params: {
  events: readonly Event[];
  stepId: string;
  maxRetries: number;
  nowMs: number;
}): StepDeliveryDecision {
  const { events, stepId, maxRetries, nowMs } = params;
  let starts = 0;
  let firstStartedAt: Date | undefined;
  let lastStartedAt: Date | undefined;
  let lastStepEvent: Event | undefined;
  let lastRetrying: Event | undefined;
  for (const event of events) {
    if (isTerminalRunEventType(event.eventType)) {
      return { action: 'ack', reason: 'run-terminal' };
    }
    if (event.correlationId !== stepId) continue;
    switch (event.eventType) {
      case 'step_completed':
      case 'step_failed':
        return { action: 'ack', reason: 'step-terminal' };
      case 'step_started':
        starts++;
        firstStartedAt ??= new Date(event.createdAt);
        lastStartedAt = new Date(event.createdAt);
        lastStepEvent = event;
        break;
      case 'step_retrying':
        lastRetrying = event;
        lastStepEvent = event;
        break;
      default:
        break;
    }
  }

  if (lastStepEvent !== undefined && lastStepEvent === lastRetrying) {
    const retryAfter =
      lastRetrying.eventType === 'step_retrying'
        ? lastRetrying.eventData.retryAfter
        : undefined;
    const retryAtMs = retryAfter ? new Date(retryAfter).getTime() : undefined;
    if (retryAtMs !== undefined && retryAtMs > nowMs) {
      return {
        action: 'redeliver',
        timeoutSeconds: Math.max(1, Math.ceil((retryAtMs - nowMs) / 1000)),
        reason: 'retry-after',
      };
    }
  }

  const attempt = starts + 1;
  const lostLock = lockLostAtRetry({ events, stepId, nowMs });
  if (lostLock !== undefined) {
    return { action: 'fail', attempt, reason: 'lock-lost', lock: lostLock };
  }
  if (attempt > maxRetries + 1) {
    return lastStartedAt
      ? { action: 'fail', attempt, reason: 'max-retries', lastStartedAt }
      : { action: 'fail', attempt, reason: 'max-retries' };
  }
  return firstStartedAt
    ? { action: 'run', attempt, firstStartedAt }
    : { action: 'run', attempt };
}

/** A lock slot whose lease passed while the run still held it. */
export interface LostLockSlot {
  key: string;
  fencingToken: number;
  leaseExpiresAt: Date;
}

/**
 * The lease rule for a step's retries. A step that was running when the
 * lease of a lock slot ran out may finish, but an attempt that would start
 * after it (a retry after a failure, or a re-run after an attempt that left
 * no outcome) would run the step's protected code without the lock. So an
 * attempt after the first is not run when the run held a slot at the step's
 * creation, still holds it (no `lock_released` for it in the log), and the
 * slot's lease has passed at `nowMs`: the step fails with a `LockLostError`
 * instead, which the workflow sees where it awaits the step.
 *
 * The decision reads the clock of the process that would run the attempt,
 * not the workflow's: what it decides is recorded as the step's
 * `step_failed`, so every replay reads the same outcome. The first slot in
 * acquisition order whose lease passed is named. Returns `undefined` when
 * the attempt may run.
 */
export function lockLostAtRetry(params: {
  events: readonly Event[];
  stepId: string;
  nowMs: number;
}): LostLockSlot | undefined {
  const { events, stepId, nowMs } = params;
  /** Slots held now, by lock call id, in acquisition order. */
  const held = new Map<string, LostLockSlot>();
  /** Each lock call's key, from its `lock_created`. */
  const keys = new Map<string, string>();
  let heldAtCreation: string[] | undefined;
  let starts = 0;
  for (const event of events) {
    switch (event.eventType) {
      case 'lock_created':
        if (typeof event.eventData?.key === 'string') {
          keys.set(event.correlationId, event.eventData.key);
        }
        break;
      case 'lock_acquired': {
        const { key, fencingToken, leaseExpiresAt } = event.eventData ?? {};
        if (typeof fencingToken !== 'number' || leaseExpiresAt === undefined) {
          break;
        }
        held.set(event.correlationId, {
          key: key ?? keys.get(event.correlationId) ?? '',
          fencingToken,
          leaseExpiresAt: new Date(leaseExpiresAt),
        });
        break;
      }
      case 'lock_released':
        held.delete(event.correlationId);
        break;
      default:
        break;
    }
    if (event.correlationId !== stepId) continue;
    // The step's creation: its `step_created`, or the first `step_started`
    // of a step created inline (which is also its first start).
    if (heldAtCreation === undefined && stepCreationOf(event)) {
      heldAtCreation = [...held.keys()];
    }
    if (event.eventType === 'step_started') starts++;
  }
  // The first attempt runs whenever it starts: it was scheduled before.
  if (starts === 0 || heldAtCreation === undefined) return undefined;
  for (const correlationId of heldAtCreation) {
    const slot = held.get(correlationId);
    if (slot !== undefined && +slot.leaseExpiresAt <= nowMs) return slot;
  }
  return undefined;
}

/**
 * How long a background step's log may show no activity before a step
 * message past the delivery cap is taken to be stuck (see
 * {@link stepDeliveryStalled}). Far longer than the gaps a healthy step
 * leaves between its writes: a World redelivers a failed or deferred
 * delivery within minutes, a step body runs at most for its function's
 * deadline, and its start is written before the body runs. A World keeps
 * redelivering a failing step message at least this long
 * (`QUEUE_MIN_STEP_REDELIVERY_SPAN_MS`), so a stuck step is reached.
 */
export const STEP_DELIVERY_STALL_WINDOW_MS = QUEUE_MIN_STEP_REDELIVERY_SPAN_MS;

/**
 * Whether a step message delivered past the delivery cap is stuck: none of
 * its deliveries got as far as writing anything for a long while. True when
 * the step's last event (its creation, start or retry) is older than
 * `windowMs`, and no `step_retrying` names a `retryAfter` later than
 * `windowMs` ago (a retry that is pending, or whose time just came).
 *
 * A delivery that throws before it writes (its input cannot be read, say)
 * leaves the log as it was, so its message is redelivered until it expires
 * with the run still running. One that runs the body writes `step_started`
 * first, and one that is deferred (a retry not yet due, a throttled start)
 * follows a recent write or a pending `retryAfter`.
 */
export function stepDeliveryStalled(params: {
  events: readonly Event[];
  stepId: string;
  nowMs: number;
  windowMs?: number;
}): boolean {
  const { events, stepId, nowMs } = params;
  const sinceMs = nowMs - (params.windowMs ?? STEP_DELIVERY_STALL_WINDOW_MS);
  let lastActivityMs: number | undefined;
  const note = (ms: number) => {
    if (
      Number.isFinite(ms) &&
      (lastActivityMs === undefined || ms > lastActivityMs)
    ) {
      lastActivityMs = ms;
    }
  };
  for (const event of events) {
    if (event.correlationId !== stepId) continue;
    switch (event.eventType) {
      case 'step_created':
      case 'step_started':
        note(new Date(event.createdAt).getTime());
        break;
      case 'step_retrying': {
        note(new Date(event.createdAt).getTime());
        const retryAfter = event.eventData.retryAfter;
        if (retryAfter) note(new Date(retryAfter).getTime());
        break;
      }
      default:
        break;
    }
  }
  return lastActivityMs === undefined || lastActivityMs < sinceMs;
}
