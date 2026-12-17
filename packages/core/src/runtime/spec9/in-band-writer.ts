import {
  DeliveryStalledError,
  EntityConflictError,
  InBandSupersededError,
  RUN_ERROR_CODES,
  TooEarlyError,
  WorkflowRuntimeError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  BatchEventRequest,
  CreateEventBatchParams,
  CreateEventParams,
  CreateEventRequest,
  Event,
  EventBatchResult,
  EventLogSnapshot,
  EventResult,
  LockHandoff,
  LockTickRef,
  World,
} from '@workflow/world';
import {
  deliveryAbandonedSignal,
  eventIdToSlot,
  IN_BAND_SEQ_AT_RUN_CREATION,
} from '@workflow/world';
import { isRetryableWorldError } from '../../classify-error.js';
import { runtimeLogger } from '../../logger.js';
import {
  IN_BAND_WRITE_RESEND_BASE_DELAY_MS,
  IN_BAND_WRITE_RESEND_MAX_DELAY_MS,
  MAX_BATCH_EVENTS,
  MAX_IN_BAND_CREATION_BATCH_BYTES,
} from '../constants.js';
import { liveDelivery } from '../delivery-watchdog.js';
import { assertWorldSupportsInBandFence } from '../world-compatibility.js';
import { creationBatchBytes } from './step-wait-creation.js';

/**
 * Thrown by an {@link InBandWriter} once the World has refused one of its
 * writes as superseded, for that write and for every write after it. The
 * orchestrator delivery that sees it stops writing and stops starting inline
 * step bodies, sends the queue messages its own committed writes still owe
 * (see {@link InBandWriter.onAccepted}), and asks for a redelivery of its own
 * message (`{ timeoutSeconds: 1 }`) instead of acknowledging it. The
 * redelivery is counted as an attempt.
 *
 * The refusal does not say that another writer is running. The World
 * refuses a write whose expected count is stale, which happens when another
 * orchestrator wrote in-band, when the World sealed this writer's own
 * position because its write outlived the World's staleness bound, or when
 * an earlier write of this writer was refused after the World had allocated
 * its position. The redelivery covers the cases with no other writer, and
 * re-sends whatever a delivery that died left unsent.
 */
export class OrchestratorSupersededError extends Error {
  constructor(readonly cause: unknown) {
    super(
      'This orchestrator invocation was superseded by another invocation of the same run'
    );
    this.name = 'OrchestratorSupersededError';
  }

  static is(value: unknown): value is OrchestratorSupersededError {
    return (
      value instanceof Error && value.name === 'OrchestratorSupersededError'
    );
  }
}

/**
 * Refusals a World makes before it writes anything, recognized by name as
 * well as by status: a World that keeps step or hook state (world-local,
 * world-postgres) throws these without an HTTP status.
 */
const REFUSAL_ERROR_NAMES = new Set([
  'EntityConflictError',
  'RunExpiredError',
  'HookNotFoundError',
  'TooEarlyError',
  'ThrottleError',
  'WorkflowRunNotFoundError',
  'AttributeValidationError',
]);

/**
 * A refusal that answers the write rather than reporting trouble with the
 * World: a 409 conflict (an entity or hook already in another state) or a 425
 * (a rate call's slot is later, or a lock call still waits for its slot). It
 * makes no drain due: rate-limited and lock-waiting runs meet a 425
 * routinely, and a drain would turn optimistic starts off and can cost a cold
 * replay for no World pressure.
 */
function isWorldAnswer(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  if (
    name === 'EntityConflictError' ||
    name === 'HookConflictError' ||
    name === 'TooEarlyError'
  ) {
    return true;
  }
  const status = (error as { status?: unknown }).status;
  return status === 409 || status === 425;
}

function isDefiniteRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  if (typeof name === 'string' && REFUSAL_ERROR_NAMES.has(name)) return true;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Marks an error a write ended with after an earlier attempt of it got no
 * answer (see {@link InBandWriter}'s resends): the World refused the last
 * attempt, and an earlier one may have committed. Carried on the error, so
 * every copy of this module in a process reads the same mark.
 */
const AFTER_UNANSWERED_ATTEMPT = Symbol.for(
  'WORKFLOW_WRITE_AFTER_UNANSWERED_ATTEMPT'
);

/**
 * Whether `error`, which a write through an {@link InBandWriter} failed
 * with, is the World's answer that it committed nothing for the write.
 * Otherwise what became of the write is unknown: a transport error, a
 * timeout or a 5xx can follow a commit, and so can a refusal of a write that
 * was sent again after one of those.
 */
export function isAnsweredRefusal(error: unknown): boolean {
  // A fence refusal reaches the caller wrapped.
  const answer = OrchestratorSupersededError.is(error) ? error.cause : error;
  return (
    isDefiniteRefusal(answer) &&
    !(
      typeof answer === 'object' &&
      answer !== null &&
      (answer as Record<symbol, unknown>)[AFTER_UNANSWERED_ATTEMPT] === true
    )
  );
}

/**
 * When a write that failed with a retryable World error is sent again (see
 * {@link InBandWriter}). Without one, such a failure stops the writer.
 */
export interface InBandWriteResendPolicy {
  /** How long after a write's first failed attempt it may be sent again. */
  windowMs: number;
  /**
   * No attempt is sent at or after this time: the invocation's deadline, less
   * what the delivery needs to end. Undefined when the World reports none.
   */
  deadlineMs?: number;
}

/**
 * What the World's errors did to one writer, for the delivery's span: every
 * rejected call, the attempts sent again, the writes that committed on a later
 * attempt, and the drains the delivery made.
 */
export interface WorldErrorStats {
  errors: number;
  resends: number;
  recovered: number;
  drains: number;
  drainMs: number;
}

export function newWorldErrorStats(): WorldErrorStats {
  return { errors: 0, resends: 0, recovered: 0, drains: 0, drainMs: 0 };
}

/** {@link WorldErrorStats} as the delivery span's attributes. */
export function worldErrorSpanAttributes(
  stats: WorldErrorStats
): Record<string, number> {
  return {
    'workflow.world_errors': stats.errors,
    'workflow.world_errors.write_resends': stats.resends,
    'workflow.world_errors.writes_recovered': stats.recovered,
    'workflow.world_errors.drains': stats.drains,
    'workflow.world_errors.drain_ms': stats.drainMs,
  };
}

/**
 * The fence snapshot a full log load hands the {@link InBandWriter}.
 *
 * Every page of a single-orchestrator run's log carries one
 * (`EventListResponse.snapshot`). The one case without it is a resilient
 * start: `run_created` never landed, so there is no run and the load is empty.
 * The delivery's first in-band write, `run_started` carrying the creation
 * data, follows the creation the World performs for it, which holds the run's
 * first in-band position, so the count is 1.
 *
 * A non-empty log without a snapshot means the World broke the contract, and
 * this throws a World contract error, which fails the run instead of writing
 * without the fence.
 */
export function requireLoadSnapshot(
  runId: string,
  loaded: { events: readonly unknown[]; snapshot?: EventLogSnapshot }
): EventLogSnapshot {
  if (loaded.snapshot) return loaded.snapshot;
  if (loaded.events.length === 0) return RESILIENT_START_SNAPSHOT;
  throw new WorkflowWorldError(
    `The World returned no in-band fence snapshot (\`snapshot: { seq, seqInBand }\`) ` +
      `with the event log of run "${runId}". A World that drives spec 9 runs must ` +
      'return it on their logs; see `WorldCapabilities.inBandFence`.',
    { code: RUN_ERROR_CODES.WORLD_CONTRACT_ERROR }
  );
}

/** {@link requireLoadSnapshot}'s answer for a run that does not exist yet. */
export const RESILIENT_START_SNAPSHOT: EventLogSnapshot = Object.freeze({
  seq: 0,
  seqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
});

/**
 * Writes the orchestrator's in-band events and keeps its count of in-band
 * positions.
 *
 * - The count starts from the first page's `snapshot.seqInBand` of the
 *   delivery's full log load ({@link adoptSnapshot}), never from counting
 *   events: a count cannot say which positions were in-band.
 * - It advances by the number of positions each accepted write allocated,
 *   as the World reports it (`allocated`). A World that does not report it
 *   is assumed to allocate 1 per create and the whole block per batch,
 *   except for an event answered at a slot this writer already knew: that
 *   is an idempotent replay, which allocated nothing.
 * - Writes are serialized. Two concurrent in-band writes would both carry the
 *   same expected count and the second would be refused, so a fan-out goes
 *   through {@link createBatch} or waits its turn.
 * - Run-ahead writes ({@link createAhead}, {@link createBatchAhead}) that queue
 *   up behind a write in flight coalesce: when their turn comes they go out
 *   together as one batch, in the order they were made, with one fence check,
 *   so a pipeline of speculative steps costs one round trip per turn rather
 *   than one per write. Any other write closes the group, so it never
 *   reorders writes. Each write's result is its slice of the batch, checked
 *   in order; a refusal or a failed check stops the writer for every write
 *   behind it, as it does for a required write. A batch on a spec >= 9 run is
 *   not atomic, but every World orders it per entity (see `Storage.events`):
 *   it refuses a step's outcome behind its refused creation itself, so a
 *   group may carry several writes for one step. A group stays within
 *   {@link MAX_BATCH_EVENTS} events and, counted as a creation batch is,
 *   {@link MAX_IN_BAND_CREATION_BATCH_BYTES} bytes: a World refuses an
 *   oversized batch whole.
 * - The first refusal stops the writer for good: every later write throws
 *   {@link OrchestratorSupersededError} without reaching the World. The value
 *   the error carries is never adopted.
 * - A write that fails without a definite answer (a transport error, a 5xx)
 *   may or may not have allocated positions, so the count is no longer
 *   known. With a {@link InBandWriteResendPolicy}, a write that failed with a
 *   retryable World error of unknown outcome is sent again with the same
 *   count, after a backoff, until the policy's window or deadline runs out,
 *   while every later write waits behind it. Sending it again is safe because
 *   of the fence: when the first attempt did commit, the count moved past
 *   the one sent, and the World refuses the second attempt as superseded,
 *   which stops the delivery as any refusal does. Once the window runs out,
 *   or for any other unknown outcome, the writer stops in the same way and
 *   the error propagates, so the delivery is retried and loads the log
 *   afresh. A definite refusal (any other 4xx) leaves the count as it was.
 * - Any error from the World, a write's or one the delivery reports through
 *   {@link noteWorldError}, makes a drain due ({@link drainDue}), except an
 *   answer about the write itself ({@link isWorldAnswer}): the
 *   delivery lets every queued write settle before it replays or decides
 *   anything more, so a World that recovers finds as few decisions made
 *   ahead of their writes as possible.
 * - In-band writes on a spec >= 9 run all go through one writer per delivery.
 *   A write made outside it would move the World's count without this one
 *   knowing, and the next write here would be refused.
 *
 * The runtime drives a spec 9 run only on a World that implements the fence
 * (`WorldCapabilities.inBandFence`), so the writer always sends an expected
 * count. A write before any snapshot was
 * adopted is a runtime bug, and fails without reaching the World.
 *
 * See "The in-band fence" in `./README.md` (the spec 9 reference) for the
 * fence's rules and how refusals are handled.
 */
export class InBandWriter {
  private expected: number | undefined;
  /**
   * Highest slot this writer knows is allocated: the load snapshot's `seq`,
   * raised by the slots of its own accepted writes. Used to tell a write
   * that allocated nothing (an idempotent replay answered with the existing
   * event) from one that allocated, and as the fallback `eventCount`.
   */
  private knownMaxSlot = 0;
  /** `snapshot.seq` of the last full load: an understated position. */
  private loadedSlot: number | undefined;
  /**
   * Every event at or below this slot has reached this writer: through a
   * full load, or the complete skipped-slot report of an accepted write
   * (see {@link sendPosition}).
   */
  private completeThrough = 0;
  private stoppedBy: unknown;
  private stopped = false;
  /**
   * Set by {@link stopDecisions}: the error every write it does not allow
   * fails with, and the test of what it still allows.
   */
  private decisionsStop:
    | {
        error: unknown;
        mayStillWrite: (events: readonly CreateEventRequest[]) => boolean;
      }
    | undefined;
  /**
   * Run-ahead writes waiting for their turn, sent together as one batch when
   * it comes. Closed (unset) once the turn starts or another write queues.
   */
  private openGroup: AheadWrite[] | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  /**
   * Called with every event a write of this writer committed, in commit
   * order, before the write's own checks run: a run-ahead write that fails
   * its check, or a batch whose later items were refused, still committed
   * these. The delivery keeps from them what it owes the queue (a
   * background step's message, a wait's timer) until it sends it.
   */
  onAccepted: ((event: Event) => void) | undefined;

  /**
   * Called with the waiting lock calls a write handed slots to
   * (`EventResult.lockHandoffs`, or a refused claim's `TooEarlyError`): any
   * in-band write can hand one on, a release, another call's claim or a
   * terminal write the World reclaims on. The delivery wakes their runs.
   */
  onLockHandoffs: ((handoffs: LockHandoff[]) => void) | undefined;

  /**
   * Called with the lock tick a World that runs them named in a waiting
   * lock call's answer (`EventResult.lockTick` on a committed `lock_created`,
   * or a refused claim's `TooEarlyError.lockTick`). The delivery arms it.
   */
  onLockTick: ((tick: LockTickRef, correlationId: string) => void) | undefined;

  private readonly commitListeners = new Set<() => void>();

  /**
   * Calls `listener` after each write of this writer that committed an event,
   * beside {@link onAccepted}. Returns a function that removes it. The live
   * feed uses it to start its poll backoff over on the delivery's own writes.
   */
  addCommitListener(listener: () => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  /** Throws for a World that does not declare the fence. */
  constructor(
    private readonly world: Pick<World, 'events' | 'capabilities'>,
    private readonly runId: string,
    private readonly options: {
      resend?: InBandWriteResendPolicy;
      /** Counts to add to, shared by the writers of one delivery. */
      stats?: WorldErrorStats;
    } = {}
  ) {
    assertWorldSupportsInBandFence(world);
    this.worldErrorStats = options.stats ?? newWorldErrorStats();
  }

  readonly worldErrorStats: WorldErrorStats;
  private worldErrorSeen = false;
  /** Operations queued in this writer (writes and exclusive reads) not yet settled. */
  private queuedOperations = 0;

  /**
   * Whether a call to the World failed since the last {@link drain}: one of
   * this writer's attempts, or a call the delivery reported through
   * {@link noteWorldError}. The delivery then drains this writer before it
   * replays or handles a suspension, and starts no inline body ahead of its
   * start meanwhile.
   */
  get drainDue(): boolean {
    return this.worldErrorSeen;
  }

  /** Whether a write or an exclusive read is queued and not yet settled. */
  get hasQueuedWork(): boolean {
    return this.queuedOperations > 0;
  }

  /** A call to the World outside this writer failed (a read, the live feed). */
  noteWorldError(_error: unknown): void {
    this.worldErrorStats.errors++;
    this.worldErrorSeen = true;
  }

  /**
   * A write's attempt failed: a drain is due unless the World answered it
   * ({@link isWorldAnswer}).
   */
  private noteFailedAttempt(error: unknown): void {
    if (!isWorldAnswer(error)) this.noteWorldError(error);
  }

  /**
   * Waits until every write queued in this writer has settled, also those
   * queued while it waits, and `settleMore` (the delivery's speculative
   * writes) has nothing left, then clears {@link drainDue}. A World error
   * during the wait keeps it going. Settled includes refused or failed: a
   * stopped writer drains at once.
   */
  async drain(settleMore?: () => Promise<void>): Promise<void> {
    const startedAtMs = Date.now();
    this.worldErrorStats.drains++;
    do {
      this.worldErrorSeen = false;
      await settleMore?.();
      await this.idle();
    } while (this.worldErrorSeen || this.queuedOperations > 0);
    this.worldErrorStats.drainMs += Date.now() - startedAtMs;
  }

  /**
   * Handles the failed first attempt of a write's call to the World: makes a
   * drain due, and either throws `error` at once (synchronously, so a write
   * that is not sent again fails exactly as it did without a policy) or sends
   * the call again under the {@link InBandWriteResendPolicy} while it keeps
   * failing with a retryable World error of unknown outcome. Every failed
   * attempt makes a drain due. Rejects with the last attempt's error once no
   * further attempt may go out.
   */
  private afterFailedSend<R>(
    error: unknown,
    call: () => Promise<R>
  ): Promise<R> {
    this.noteFailedAttempt(error);
    const firstFailureAtMs = Date.now();
    const delayMs = this.resendDelayMs(error, 1, firstFailureAtMs);
    if (delayMs === undefined) throw error;
    return this.resend(call, error, delayMs, firstFailureAtMs);
  }

  private async resend<R>(
    call: () => Promise<R>,
    firstError: unknown,
    firstDelayMs: number,
    firstFailureAtMs: number
  ): Promise<R> {
    let error = firstError;
    let delayMs: number | undefined = firstDelayMs;
    // The delivery this write belongs to, captured before the backoff.
    const abandoned = deliveryAbandonedSignal();
    for (let attempt = 1; delayMs !== undefined; attempt++) {
      this.worldErrorStats.resends++;
      runtimeLogger.warn('In-band write failed; sending it again', {
        workflowRunId: this.runId,
        attempt,
        delayMs,
        errorName: error instanceof Error ? error.name : undefined,
        errorMessage: error instanceof Error ? error.message : String(error),
        status: (error as { status?: unknown }).status,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      // Stopped meanwhile (`halt`), its delivery abandoned during the
      // backoff, or the timer fired late (a busy event loop) past the window
      // or the deadline: nothing more goes out.
      if (
        this.stopped ||
        abandoned?.aborted ||
        !this.mayResendAt(Date.now(), firstFailureAtMs)
      ) {
        break;
      }
      try {
        const result = await call();
        this.worldErrorStats.recovered++;
        runtimeLogger.info('In-band write committed after sending it again', {
          workflowRunId: this.runId,
          attempts: attempt + 1,
          failingMs: Date.now() - firstFailureAtMs,
        });
        return result;
      } catch (next) {
        this.noteFailedAttempt(next);
        error = next;
        // The attempt before this one got no answer and may have committed.
        if (typeof next === 'object' && next !== null) {
          Reflect.defineProperty(next, AFTER_UNANSWERED_ATTEMPT, {
            value: true,
          });
        }
        delayMs = this.resendDelayMs(next, attempt + 1, firstFailureAtMs);
      }
    }
    throw error;
  }

  /**
   * How long to wait before attempt `attempt + 1` of a write that failed with
   * `error`, or `undefined` when it is not sent again: no resend policy, an
   * error that is not a retryable World error of unknown outcome (a fence
   * refusal or a 429 is a definite answer), or
   * an attempt that would go out past the policy's window or deadline.
   */
  private resendDelayMs(
    error: unknown,
    attempt: number,
    firstFailureAtMs: number
  ): number | undefined {
    const policy = this.options.resend;
    if (!policy || this.stopped) return undefined;
    // Refused in this process because its delivery was abandoned (see
    // `liveDelivery`): nothing was sent, and nothing will be let through.
    if (DeliveryStalledError.is(error)) return undefined;
    // Failed for its own reasons, but its delivery was abandoned meanwhile:
    // an abandoned delivery starts no new request.
    if (deliveryAbandonedSignal()?.aborted) return undefined;
    // Only a write whose outcome is unknown: a definite refusal (a 429
    // included, which world-vercel has already waited out) committed
    // nothing, and its caller handles it.
    if (isDefiniteRefusal(error) || !isRetryableWorldError(error)) {
      return undefined;
    }
    const backoffMs = Math.min(
      IN_BAND_WRITE_RESEND_BASE_DELAY_MS * 2 ** (attempt - 1),
      IN_BAND_WRITE_RESEND_MAX_DELAY_MS
    );
    const retryAfter = (error as { retryAfter?: unknown }).retryAfter;
    const delayMs =
      typeof retryAfter === 'number' && retryAfter > 0
        ? Math.max(backoffMs, retryAfter * 1000)
        : backoffMs;
    return this.mayResendAt(Date.now() + delayMs, firstFailureAtMs)
      ? delayMs
      : undefined;
  }

  /** Whether the resend policy lets an attempt go out at `sendAtMs`. */
  private mayResendAt(sendAtMs: number, firstFailureAtMs: number): boolean {
    const policy = this.options.resend;
    if (!policy) return false;
    if (sendAtMs > firstFailureAtMs + policy.windowMs) return false;
    return policy.deadlineMs === undefined || sendAtMs < policy.deadlineMs;
  }

  private accepted(event: Event | undefined): void {
    if (!event) return;
    this.onAccepted?.(event);
    for (const listener of this.commitListeners) listener();
  }

  /**
   * Take the snapshot of a full load (see {@link requireLoadSnapshot}). Later
   * full loads replace it.
   *
   * `keepFence` leaves the expected count as it was: for a load made while
   * writes decided before it are still queued. Sent under the count the load
   * read, they would pass the fence whoever moved it since they were
   * decided.
   */
  adoptSnapshot(
    snapshot: EventLogSnapshot,
    options?: { keepFence?: boolean }
  ): void {
    if (this.stopped) return;
    if (!options?.keepFence) this.expected = snapshot.seqInBand;
    this.loadedSlot = snapshot.seq;
    this.completeThrough = snapshot.seq;
    this.knownMaxSlot = Math.max(this.knownMaxSlot, snapshot.seq);
  }

  /** Whether a snapshot was adopted, so the writer has a count to send. */
  get hasSnapshot(): boolean {
    return this.expected !== undefined;
  }

  /**
   * The highest slot this writer knows is allocated: the load's, and those
   * of its own writes that were answered.
   */
  get highestKnownSlot(): number {
    return this.knownMaxSlot;
  }

  /**
   * Positions held by writes that are queued or in flight on the awaited
   * path: every write but the run-ahead ones ({@link createAhead},
   * {@link createBatchAhead}). The workflow consumes such a write's event
   * only once it committed. An engine that feeds its VM in slot order must
   * not hand the VM a run-ahead event made while one of these is
   * unanswered: that event's `consumedThrough` cannot name it, so a replay
   * would consume the two in the other order.
   */
  get awaitedWritesInFlight(): number {
    return this.pendingPositions - this.aheadPositions;
  }

  /** Whether a refusal or an unknown allocation stopped this writer. */
  get isStopped(): boolean {
    return this.stopped;
  }

  /**
   * Stops the writer for every write `mayStillWrite` does not allow, and keeps
   * sending the ones it does, in order. Used when the run's path may have
   * changed under decisions this delivery made ahead of their writes: those
   * decisions must not reach the World, while the outcome of a step whose
   * body already ran is a fact about that body and still can. Every refused
   * write, and {@link assertActive}, throws `error`. A later {@link halt} or
   * failed write still stops the writer for good.
   */
  stopDecisions(
    error: unknown,
    mayStillWrite: (events: readonly CreateEventRequest[]) => boolean
  ): void {
    if (this.stopped || this.decisionsStop) return;
    this.decisionsStop = { error, mayStillWrite };
  }

  /** Throws when the writer may not send these events. */
  private assertMayWrite(events: readonly CreateEventRequest[]): void {
    if (this.stopped) this.assertActive();
    if (this.decisionsStop && !this.decisionsStop.mayStillWrite(events)) {
      throw this.decisionsStop.error;
    }
  }

  /** Whether the stop came from a fence refusal. */
  get isSuperseded(): boolean {
    return this.stopped && InBandSupersededError.is(this.stoppedBy);
  }

  /** Whether the World can take a batch write. */
  get supportsBatch(): boolean {
    return typeof this.world.events.createBatch === 'function';
  }

  /**
   * Whether run-ahead writes made one after another may share a batch: a
   * later one is decided from an earlier one's outcome, so the World must
   * commit nothing behind an outcome it refuses
   * (`WorldCapabilities.batchOutcomeBarrier`). Without that guarantee each
   * goes out alone, behind the answer of the one before, and a refusal
   * stops the writer before the next is sent.
   */
  private get coalescesAhead(): boolean {
    return this.world.capabilities?.batchOutcomeBarrier === true;
  }

  /** The current expected count, for diagnostics and tests. */
  get expectedSeqInBand(): number | undefined {
    return this.expected;
  }

  /**
   * Throws when the writer has stopped; call before starting an inline body.
   * See the comment inside for which error.
   */
  assertActive(): void {
    if (!this.stopped) {
      if (this.decisionsStop) throw this.decisionsStop.error;
      return;
    }
    // A fence refusal stops the delivery as superseded. Any other stop was
    // a write whose outcome is unknown (a transport error, a 5xx); every
    // later write fails with that same error, so the delivery is retried
    // the way that error is, and never reported as superseded.
    if (InBandSupersededError.is(this.stoppedBy)) {
      throw new OrchestratorSupersededError(this.stoppedBy);
    }
    throw this.stoppedBy;
  }

  create<T extends CreateEventRequest>(
    data: T,
    params?: CreateEventParams
  ): Promise<EventResult<T['eventType']>> {
    if (this.batchesRateWrite(data)) {
      return this.writeRate(data, params ?? {}, 0) as Promise<
        EventResult<T['eventType']>
      >;
    }
    return this.write(data, params, false);
  }

  /**
   * Whether `data` is a rate limit call's write (`rate_created`, or
   * `rate_acquired` after a wait) on a World whose batch decides a rate event
   * the way a single write does (`WorldCapabilities.rateEventsInBatch`):
   * such a write goes out in a group, beside the writes it does not depend
   * on (see {@link writeRate}).
   */
  private batchesRateWrite(data: CreateEventRequest): boolean {
    return (
      (data.eventType === 'rate_created' ||
        data.eventType === 'rate_acquired') &&
      this.world.capabilities?.rateEventsInBatch === true &&
      this.supportsBatch
    );
  }

  /**
   * Sends a rate limit call's write in a group rather than in a turn of its
   * own:
   *
   * - It joins the open group when it fits: after the writes of the calls
   *   made beside it (`Promise.all`), so several calls go out in one batch
   *   rather than one round trip after another, or after the speculative
   *   outcome of the step before it, which saves the call a whole round
   *   trip. The call was made by a workflow that consumed that outcome, so
   *   it joins a run-ahead write only on a World that commits nothing behind
   *   an outcome it refuses ({@link coalescesAhead}). On another World it
   *   waits for that write's answer in a group of its own.
   * - Otherwise it opens a group of its own, which the next calls' writes
   *   join until its turn comes. Alone in it, it goes out as a single write.
   *
   * Once a rate write is in a group, only rate writes join it after it: a
   * run-ahead write made later may depend on what the call decides, while
   * another call's write in flight beside it cannot.
   *
   * It keeps the outcome of a write of its own: a refusal of it rejects this
   * call with the World's error and leaves the writer as it was (see
   * {@link sendGroup}), as a refused {@link create} does, except a refusal
   * that says nothing was committed for it ({@link RATE_RESEND_ERRORS}),
   * which sends it again in the next group.
   * Positions are counted as for any batch: the World seals a refused item's
   * position, or reports `allocated`.
   */
  private writeRate(
    data: CreateEventRequest,
    params: CreateEventParams,
    resends: number
  ): Promise<EventResult> {
    return new Promise((resolve, reject) => {
      const member: AheadWrite = {
        kind: 'single',
        events: [
          {
            event: data,
            ...(params.occurredAt !== undefined
              ? { occurredAt: new Date(params.occurredAt) }
              : {}),
            ...(params.computeInstanceId !== undefined
              ? { computeInstanceId: params.computeInstanceId }
              : {}),
          },
        ],
        params,
        verify: () => {},
        own: true,
        resends,
        resolve: resolve as (result: EventResult | EventBatchResult) => void,
        reject,
      };
      this.pendingPositions += 1;
      const group = this.openGroup;
      if (
        group &&
        // Behind a run-ahead write only with the outcome barrier. A rate
        // write is never followed by one (see enqueueAhead), so the last
        // member tells which kind the group holds.
        (group.at(-1)?.own === true || this.coalescesAhead) &&
        groupSize(group) + 1 <= MAX_BATCH_EVENTS &&
        groupBytes(group) + creationBatchBytes(data) <=
          MAX_IN_BAND_CREATION_BATCH_BYTES
      ) {
        group.push(member);
        return;
      }
      const own = [member];
      this.serialize(0, () => this.sendGroup(own)).catch(() => {});
      this.openGroup = own;
    });
  }

  /**
   * A write every later write of this delivery depends on: turbo mode's
   * backgrounded `run_started`. Writes queue behind it like any other, but
   * any failure stops the writer, a definite refusal included, so nothing
   * this delivery writes afterwards reaches the World, and
   * {@link assertActive} refuses to start further inline bodies. The later
   * writes and {@link assertActive} throw this write's error.
   */
  createRequired<T extends CreateEventRequest>(
    data: T,
    params?: CreateEventParams,
    /**
     * Checks the accepted write before any later write is sent. A throw
     * stops the writer with the thrown error, as a failed write would. Used
     * by run-ahead to confirm that a speculative write landed where the
     * workflow already consumed it.
     */
    verify?: (result: EventResult<T['eventType']>) => void
  ): Promise<EventResult<T['eventType']>> {
    return this.write(data, params, true, verify);
  }

  /**
   * The slot the next write would take if no other writer appends first:
   * one past every position this writer knows is allocated, including the
   * writes still queued in it. Run-ahead places a speculative event there.
   *
   * Each position is counted once. The write being sent is in
   * `pendingPositions` until it settles, while `knownMaxSlot` can already
   * cover its positions: the live feed echoes a write before its answer
   * arrives ({@link observeEvent}), and the answer raises `knownMaxSlot` a
   * few microtasks before the write settles. Those positions are taken off
   * ({@link sending}), or the prediction would run past the slot the next
   * write takes, and a speculative event placed there shares its id with a
   * later event.
   */
  predictNextSlot(): number {
    return (
      this.knownMaxSlot +
      this.pendingPositions -
      (this.sending?.covered ?? 0) +
      1
    );
  }

  /** A position another writer took, seen in a load or a report. */
  observeSlot(slot: number): void {
    if (slot > this.knownMaxSlot) this.knownMaxSlot = slot;
  }

  /**
   * An event seen outside this writer's own answers (the live feed, an
   * incremental load): its position is allocated. When it is an event of the
   * write being sent (the feed's echo, ahead of the answer), that write's
   * position is now covered by `knownMaxSlot` and is not counted again by
   * {@link predictNextSlot}.
   */
  observeEvent(
    event: Pick<Event, 'eventId' | 'eventType' | 'correlationId'>
  ): void {
    const slot = eventIdToSlot(event.eventId);
    if (slot === null || slot <= this.knownMaxSlot) return;
    this.knownMaxSlot = slot;
    const sending = this.sending;
    if (!sending || sending.covered >= sending.positions) return;
    const at = sending.unechoed.findIndex(
      (sent) =>
        sent.eventType === event.eventType &&
        sent.correlationId === event.correlationId
    );
    if (at === -1) return;
    sending.unechoed.splice(at, 1);
    sending.covered++;
  }

  /**
   * The write being sent: how many positions it asks for, how many of them
   * `knownMaxSlot` already covers, and its events the live feed has not
   * echoed yet. Cleared where the write leaves `pendingPositions`.
   */
  private sending:
    | {
        positions: number;
        covered: number;
        unechoed: { eventType: string; correlationId: string | undefined }[];
      }
    | undefined;

  private beginSend(events: readonly CreateEventRequest[]): void {
    this.sending = {
      positions: events.length,
      covered: 0,
      unechoed: events.map((event) => ({
        eventType: event.eventType,
        correlationId: event.correlationId,
      })),
    };
  }

  /**
   * The write being sent was answered, or failed: whatever it allocated is
   * in `knownMaxSlot` (the caller noted the answer's slots just before), so
   * none of its positions is predicted on top of that.
   */
  private answerSend(): void {
    const sending = this.sending;
    if (!sending) return;
    sending.covered = sending.positions;
    sending.unechoed = [];
  }

  /**
   * Stops the writer for good with `error`, as a failed write would: every
   * later write and {@link assertActive} throw it.
   */
  halt(error: unknown): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stoppedBy = error;
  }

  /** The error that stopped the writer, if it stopped. */
  get stopCause(): unknown {
    return this.stoppedBy;
  }

  /**
   * Runs `read` in the writer's queue: after every write queued before it has
   * settled (its position counted or refused), and before any write queued
   * after it is sent. A full load reads the run's in-band count and adopts it
   * ({@link adoptSnapshot}) inside one, so no write commits between the read
   * and the adoption and is then counted twice, or not at all. Waiting for
   * {@link idle} first is not enough: a write queued while the read is in
   * flight would be sent beside it.
   */
  exclusive<T>(read: () => Promise<T>): Promise<T> {
    return this.serialize(0, read);
  }

  /** Resolves once every write queued so far has settled. */
  idle(): Promise<void> {
    return this.tail.then(() => {});
  }

  private write<T extends CreateEventRequest>(
    data: T,
    params: CreateEventParams | undefined,
    required: boolean,
    verify?: (result: EventResult<T['eventType']>) => void
  ): Promise<EventResult<T['eventType']>> {
    return this.serialize(1, () =>
      this.sendSingle(data, params, required, verify)
    );
  }

  private async sendSingle<T extends CreateEventRequest>(
    data: T,
    params: CreateEventParams | undefined,
    required: boolean,
    verify?: (result: EventResult<T['eventType']>) => void
  ): Promise<EventResult<T['eventType']>> {
    {
      this.assertMayWrite([data]);
      const knownAtSend = this.knownMaxSlot;
      let result: EventResult<T['eventType']>;
      try {
        const position = this.sendPosition(params?.eventCount);
        const fence = this.fenceParams();
        this.beginSend([data]);
        const request = { ...params, ...position, ...fence };
        const call = (): Promise<EventResult<T['eventType']>> =>
          liveDelivery(this.world).events.create(this.runId, data, request);
        let written: EventResult<T['eventType']>;
        try {
          written = await call();
        } catch (error) {
          written = await this.afterFailedSend(error, call);
        }
        this.noteComplete(position, written, [written.event]);
        const inferred = this.allocatedBy([written.event], knownAtSend);
        this.answerSend();
        const allocated = written.allocated ?? inferred;
        this.advance(allocated);
        result = written.event
          ? {
              ...written,
              event: withWrittenEventData(written.event, data, allocated > 0),
            }
          : written;
      } catch (error) {
        this.answerSend();
        // A claim the World refused because its call still waits may still
        // have handed a slot to another call in its housekeeping.
        if (TooEarlyError.is(error) && error.lockHandoffs !== undefined) {
          this.onLockHandoffs?.(error.lockHandoffs);
        }
        if (TooEarlyError.is(error) && error.lockTick !== undefined) {
          this.onLockTick?.(error.lockTick, correlationIdOf(data));
        }
        throw this.stop(error, required);
      }
      this.accepted(result.event);
      if (result.lockHandoffs !== undefined && result.lockHandoffs.length > 0) {
        this.onLockHandoffs?.(result.lockHandoffs);
      }
      if (result.lockTick !== undefined) {
        this.onLockTick?.(result.lockTick, correlationIdOf(data));
      }
      if (verify) {
        try {
          verify(result);
        } catch (error) {
          throw this.stop(error, true);
        }
      }
      return result;
    }
  }

  createBatch(
    events: BatchEventRequest[],
    params?: Omit<CreateEventBatchParams, 'inBand' | 'expectedSeqInBand'>
  ): Promise<EventBatchResult> {
    return this.writeBatch(events, params, false);
  }

  /**
   * {@link createBatch} as a required write (see {@link createRequired}):
   * any failure stops the writer, and `verify` checks the result before any
   * later write is sent.
   */
  createBatchRequired(
    events: BatchEventRequest[],
    params: Omit<CreateEventBatchParams, 'inBand' | 'expectedSeqInBand'>,
    verify: (result: EventBatchResult) => void
  ): Promise<EventBatchResult> {
    return this.writeBatch(events, params, true, verify);
  }

  /**
   * A run-ahead write: a required write (see {@link createRequired}) that may
   * coalesce with the run-ahead writes queued next to it. `verify` checks the
   * accepted write before any later write is sent.
   */
  createAhead(
    data: CreateEventRequest,
    params: CreateEventParams,
    verify: (result: EventResult) => void
  ): Promise<EventResult> {
    if (!this.supportsBatch) {
      return this.countedAhead(1, () =>
        this.createRequired(data, params, verify)
      );
    }
    return this.enqueueAhead({
      kind: 'single',
      events: [
        {
          event: data,
          ...(params.occurredAt !== undefined
            ? { occurredAt: new Date(params.occurredAt) }
            : {}),
          ...(params.consumedThrough !== undefined
            ? { consumedThrough: params.consumedThrough }
            : {}),
          ...(params.computeInstanceId !== undefined
            ? { computeInstanceId: params.computeInstanceId }
            : {}),
        },
      ],
      params,
      verify: verify as (result: EventResult | EventBatchResult) => void,
    }) as Promise<EventResult>;
  }

  /**
   * A run-ahead batch: {@link createBatchRequired} that may coalesce with the
   * run-ahead writes queued next to it.
   */
  createBatchAhead(
    events: BatchEventRequest[],
    params: Omit<CreateEventBatchParams, 'inBand' | 'expectedSeqInBand'>,
    verify: (result: EventBatchResult) => void
  ): Promise<EventBatchResult> {
    if (!this.supportsBatch) {
      return this.countedAhead(events.length, () =>
        this.createBatchRequired(events, params, verify)
      );
    }
    return this.enqueueAhead({
      kind: 'batch',
      events,
      params,
      verify: verify as (result: EventResult | EventBatchResult) => void,
    }) as Promise<EventBatchResult>;
  }

  /** A run-ahead write a World without `createBatch` takes one by one. */
  private countedAhead<T>(
    positions: number,
    write: () => Promise<T>
  ): Promise<T> {
    this.aheadPositions += positions;
    return write().finally(() => {
      this.aheadPositions -= positions;
    });
  }

  private enqueueAhead(
    write: Omit<AheadWrite, 'resolve' | 'reject'>
  ): Promise<EventResult | EventBatchResult> {
    return new Promise((resolve, reject) => {
      const member: AheadWrite = { ...write, resolve, reject };
      this.pendingPositions += member.events.length;
      this.aheadPositions += member.events.length;
      if (
        this.openGroup &&
        this.coalescesAhead &&
        // Never behind a rate limit call's write (see writeRate).
        this.openGroup.at(-1)?.own !== true &&
        groupSize(this.openGroup) + member.events.length <= MAX_BATCH_EVENTS &&
        groupBytes(this.openGroup) + groupBytes([member]) <=
          MAX_IN_BAND_CREATION_BATCH_BYTES
      ) {
        this.openGroup.push(member);
        return;
      }
      const group = [member];
      this.serialize(0, () => this.sendGroup(group)).catch(() => {});
      this.openGroup = group;
    });
  }

  /** Sends a group of run-ahead writes as one batch and splits the result. */
  private async sendGroup(all: AheadWrite[]): Promise<void> {
    if (this.openGroup === all) this.openGroup = undefined;
    const total = all.reduce((sum, write) => sum + write.events.length, 0);
    try {
      // Members the writer may no longer send fail; the rest still go out.
      const group: AheadWrite[] = [];
      for (const write of all) {
        try {
          this.assertMayWrite(write.events.map(({ event }) => event));
          group.push(write);
        } catch (error) {
          write.reject(error);
        }
      }
      if (group.length === 0) return;
      const first = group[0]!;
      // A lone write goes out as itself, never as a batch of one.
      if (group.length === 1 && first.kind === 'single') {
        try {
          first.resolve(
            await this.sendSingle(
              first.events[0]!.event,
              first.params as CreateEventParams,
              first.own !== true,
              first.verify
            )
          );
        } catch (error) {
          first.reject(error);
        }
        return;
      }
      if (group.length === 1 && first.events.length === 1) {
        await this.sendBatchOfOne(first);
        return;
      }
      const events = group.flatMap((write) => write.events);
      // A batch resolves all or nothing, and only a write that asked for
      // `'all'` makes it resolve. Every committed event is answered with the
      // payload this writer sent (`withWrittenEventData`), so resolved bytes
      // would be sent back only to be dropped. A replay's `skip-step-inputs`
      // names how the event-log page of a single write is read; it asks for
      // nothing on the created event, and a batch returns no such page.
      const resolveData = group.some(
        (write) => write.params.resolveData === 'all'
      )
        ? ('all' as const)
        : undefined;
      const knownAtSend = this.knownMaxSlot;
      const position = this.sendPosition(first.params.eventCount);
      let result: EventBatchResult;
      this.beginSend(events.map(({ event }) => event));
      try {
        const request = {
          ...position,
          ...(first.params.requestId !== undefined
            ? { requestId: first.params.requestId }
            : {}),
          ...(resolveData !== undefined ? { resolveData } : {}),
          ...this.fenceParams(),
        };
        const call = () =>
          liveDelivery(this.world).events.createBatch!.call(
            this.world.events,
            this.runId,
            events,
            request
          );
        try {
          result = await call();
        } catch (error) {
          result = await this.afterFailedSend(error, call);
        }
      } catch (error) {
        this.answerSend();
        const stopped = this.stop(error, true);
        for (const write of group) write.reject(stopped);
        return;
      }
      this.noteComplete(
        position,
        result,
        result.results.map((item) =>
          item.error === undefined ? item.event : undefined
        )
      );
      // Allocation as for any batch (see writeBatch).
      const fresh = result.results.map(
        (item) =>
          item.error === undefined && isNewSlot(item.event.eventId, knownAtSend)
      );
      const replayed = result.results.filter(
        (item, index) => item.error === undefined && !fresh[index]
      ).length;
      for (const item of result.results) {
        if (item.error === undefined) this.noteSlot(item.event.eventId);
      }
      this.answerSend();
      this.advance(result.allocated ?? events.length - replayed);

      let offset = 0;
      let failed: unknown;
      let reportOwed = true;
      for (const write of group) {
        const count = write.events.length;
        const slice = result.results
          .slice(offset, offset + count)
          .map((item, at) => {
            const request = events[offset + at]?.event;
            return item.error === undefined && request
              ? {
                  ...item,
                  event: withWrittenEventData(
                    item.event,
                    request,
                    fresh[offset + at] === true
                  ),
                }
              : item;
          });
        offset += count;
        for (const item of slice) {
          if (item.error === undefined) this.accepted(item.event);
        }
        if (failed !== undefined) {
          write.reject(failed);
          continue;
        }
        // The skipped-slot report covers what lies below the whole block,
        // so it goes to the first write of the group that gets an answer.
        // That is the group's first write unless it is a rate limit call's
        // write that was refused or is sent again: its caller never sees
        // this batch's answer, while `noteComplete` has already counted the
        // report as delivered, so the World would not send it again.
        const report = reportOwed
          ? {
              ...(result.events !== undefined ? { events: result.events } : {}),
              ...(result.hasMore ? { hasMore: true as const } : {}),
            }
          : {};
        try {
          let answer: EventResult | EventBatchResult;
          if (write.kind === 'single') {
            const item = slice[0];
            if (write.own === true && item && item.error !== undefined) {
              const resends = write.resends ?? 0;
              // Behind another item's refusal, the World never got to this
              // one: that costs it no resend. Each group's first item gets
              // an answer of its own, so these resends end.
              const behindRefusal = item.error === EARLIER_POSITION_FAILED;
              const resendable = RATE_RESEND_ERRORS.has(item.error);
              const rateLog = {
                workflowRunId: this.runId,
                eventType: write.events[0]?.event.eventType,
                correlationId: write.events[0]?.event.correlationId,
                status: item.status,
                error: item.error,
                resends,
              };
              if (resendable && (behindRefusal || resends < MAX_RATE_RESENDS)) {
                runtimeLogger.debug(
                  'Rate limit write refused before it was decided, sending it again',
                  rateLog
                );
                // Nothing was committed for it: sent again, in the next
                // group, with the others sent again beside it.
                this.writeRate(
                  write.events[0]!.event,
                  write.params as CreateEventParams,
                  behindRefusal ? resends : resends + 1
                ).then(write.resolve, write.reject);
                continue;
              }
              if (resendable) {
                runtimeLogger.debug(
                  'Rate limit write refused before it was decided, out of resends',
                  rateLog
                );
              }
              // Its own refusal, as a single write's: the writer goes on.
              write.reject(refusalOf(item, write.events[0]?.event.eventType));
              continue;
            }
            if (!item || item.error !== undefined) {
              throw new WorkflowWorldError(
                `A run-ahead ${write.events[0]?.event.eventType} was refused` +
                  (item ? ` (${item.status}: ${item.message})` : ''),
                { status: item?.status }
              );
            }
            answer = { event: item.event, ...report } as EventResult;
          } else {
            // A batch write always gets an answer, refused items included.
            answer = {
              results: slice,
              ...report,
              allocated: count,
            } as EventBatchResult;
          }
          reportOwed = false;
          write.verify(answer);
          write.resolve(answer);
        } catch (error) {
          failed = this.stop(error, true);
          write.reject(failed);
        }
      }
    } finally {
      this.pendingPositions -= total;
      this.aheadPositions -= all.reduce(
        (sum, write) => sum + (write.own === true ? 0 : write.events.length),
        0
      );
      this.sending = undefined;
    }
  }

  /**
   * A lone run-ahead batch of one event goes out as a single write. A
   * definite refusal reaches `verify` as the batch's refused item, the way a
   * batch reports it, unless an earlier attempt of the write got no answer
   * (`isAnsweredRefusal`).
   */
  private async sendBatchOfOne(write: AheadWrite): Promise<void> {
    const item = write.events[0]!;
    const params = write.params as Omit<CreateEventBatchParams, 'inBand'>;
    let answer: EventBatchResult;
    try {
      const written = await this.sendSingle(
        item.event,
        {
          ...(params.eventCount !== undefined
            ? { eventCount: params.eventCount }
            : {}),
          ...(params.requestId !== undefined
            ? { requestId: params.requestId }
            : {}),
          ...(item.occurredAt !== undefined
            ? { occurredAt: item.occurredAt }
            : {}),
          ...(item.consumedThrough !== undefined
            ? { consumedThrough: item.consumedThrough }
            : {}),
          ...(item.computeInstanceId !== undefined
            ? { computeInstanceId: item.computeInstanceId }
            : {}),
        },
        false
      );
      answer = {
        results: written.event ? [{ status: 200, event: written.event }] : [],
        ...(written.events !== undefined ? { events: written.events } : {}),
        ...(written.hasMore ? { hasMore: true } : {}),
        allocated: written.allocated ?? 1,
      } as EventBatchResult;
    } catch (error) {
      if (this.stopped || !isDefiniteRefusal(error)) {
        write.reject(error);
        return;
      }
      // A refusal of a write that was sent again says nothing of the attempt
      // before it, which may have committed. It is no item refusal: the
      // write fails with it, outcome unknown, as any required write does.
      if (!isAnsweredRefusal(error)) {
        write.reject(this.stop(error, true));
        return;
      }
      const status = (error as { status?: unknown }).status;
      answer = {
        results: [
          {
            status: typeof status === 'number' ? status : 400,
            error: (error as { name?: string }).name ?? 'refused',
            message: (error as Error).message,
          },
        ],
        allocated: 0,
      } as EventBatchResult;
    }
    try {
      write.verify(answer);
      write.resolve(answer);
    } catch (error) {
      write.reject(this.stop(error, true));
    }
  }

  private writeBatch(
    events: BatchEventRequest[],
    params:
      | Omit<CreateEventBatchParams, 'inBand' | 'expectedSeqInBand'>
      | undefined,
    required: boolean,
    verify?: (result: EventBatchResult) => void
  ): Promise<EventBatchResult> {
    const createBatch = this.world.events.createBatch;
    if (!createBatch) {
      return Promise.reject(
        new Error('InBandWriter.createBatch: the World has no createBatch')
      );
    }
    return this.serialize(events.length, async () => {
      this.assertMayWrite(events.map(({ event }) => event));
      const knownAtSend = this.knownMaxSlot;
      const position = this.sendPosition(params?.eventCount);
      try {
        this.beginSend(events.map(({ event }) => event));
        const request = { ...params, ...position, ...this.fenceParams() };
        const call = () =>
          createBatch.call(
            liveDelivery(this.world).events,
            this.runId,
            events,
            request
          );
        let result: EventBatchResult;
        try {
          result = await call();
        } catch (error) {
          result = await this.afterFailedSend(error, call);
        }
        this.noteComplete(
          position,
          result,
          result.results.map((item) =>
            item.error === undefined ? item.event : undefined
          )
        );
        // Without a reported count: the block was allocated whole (a
        // per-item failure leaves a hole the World seals, and that position
        // still counts), except items answered with an event at a slot this
        // writer knew before sending, which allocated nothing.
        const fresh = result.results.map(
          (item) =>
            item.error === undefined &&
            isNewSlot(item.event.eventId, knownAtSend)
        );
        const replayed = result.results.filter(
          (item, index) => item.error === undefined && !fresh[index]
        ).length;
        for (const item of result.results) {
          if (item.error === undefined) this.noteSlot(item.event.eventId);
        }
        this.answerSend();
        this.advance(result.allocated ?? events.length - replayed);
        const answered: EventBatchResult = {
          ...result,
          results: result.results.map((item, index) => {
            const request = events[index]?.event;
            return item.error === undefined && request
              ? {
                  ...item,
                  event: withWrittenEventData(
                    item.event,
                    request,
                    fresh[index] === true
                  ),
                }
              : item;
          }),
        };
        for (const item of answered.results) {
          if (item.error === undefined) this.accepted(item.event);
        }
        if (verify) {
          try {
            verify(answered);
          } catch (error) {
            throw this.stop(error, true);
          }
        }
        return answered;
      } catch (error) {
        this.answerSend();
        throw this.stop(error, required);
      }
    });
  }

  private fenceParams(): {
    inBand: true;
    expectedSeqInBand: number;
  } {
    if (this.expected === undefined) {
      throw new WorkflowRuntimeError(
        `InBandWriter for run "${this.runId}" wrote before adopting a log snapshot`
      );
    }
    return { inBand: true, expectedSeqInBand: this.expected };
  }

  private advance(positions: number): void {
    if (this.expected !== undefined) this.expected += positions;
  }

  /**
   * Positions a single accepted write allocated. The World's response does
   * not state it, so it is inferred: an event at a slot this writer already
   * knew to be allocated when it sent the write is an idempotent replay of
   * an earlier write (for example a deduplicated `hook_received`), which
   * allocated nothing. Slots learned while the write was in flight do not
   * count: the live feed can deliver the write's own events, and later
   * ones, before its response.
   */
  private allocatedBy(
    events: (Event | undefined)[],
    knownAtSend: number
  ): number {
    let allocated = 0;
    for (const event of events) {
      if (!event || isNewSlot(event.eventId, knownAtSend)) allocated++;
      if (event) this.noteSlot(event.eventId);
    }
    return allocated;
  }

  private noteSlot(eventId: string): void {
    const slot = eventIdToSlot(eventId);
    if (slot !== null && slot > this.knownMaxSlot) this.knownMaxSlot = slot;
  }

  /**
   * The position an in-band write names when it is sent: the one it was
   * decided from (a caller that names none gets the last full load's
   * `snapshot.seq`), raised to {@link completeThrough}. A write queued behind
   * others was decided from a position below theirs, and naming it would
   * have the World report back every event those writes made, which this
   * writer already has from their responses. Naming more than the decision
   * saw is safe because everything up to `completeThrough` has reached this
   * writer: a load, or a response whose report was complete.
   */
  private sendPosition(
    eventCount: number | undefined
  ): Pick<CreateEventParams, 'eventCount'> {
    const decided = eventCount ?? this.loadedSlot;
    if (decided === undefined) return {};
    return { eventCount: Math.max(decided, this.completeThrough) };
  }

  /**
   * Raises {@link completeThrough} past an accepted write whose response
   * reported everything below it: the write named a position, and its
   * skipped-slot report is neither incomplete nor truncated.
   */
  private noteComplete(
    position: Pick<CreateEventParams, 'eventCount'>,
    response: { hasMore?: boolean },
    events: (Event | undefined)[]
  ): void {
    if (position.eventCount === undefined) return;
    if (response.hasMore) return;
    for (const event of events) {
      const slot = event ? eventIdToSlot(event.eventId) : null;
      if (slot !== null && slot > this.completeThrough) {
        this.completeThrough = slot;
      }
    }
  }

  private stop(error: unknown, always = false): unknown {
    // A definite refusal (a 4xx other than the fence) allocated nothing on
    // the World, so the count stands and the caller may handle it. If the
    // World did allocate after all (world-vercel answers some 409s after it
    // allocated the position), the count moved past this writer's: its next
    // in-band write is refused as superseded, and the delivery stands down
    // with a wake, so the run continues from a fresh load. A required write
    // stops the writer either way.
    if (
      !always &&
      !InBandSupersededError.is(error) &&
      isDefiniteRefusal(error)
    ) {
      return error;
    }
    if (!this.stopped) {
      this.stopped = true;
      this.stoppedBy = error;
    }
    return InBandSupersededError.is(error)
      ? new OrchestratorSupersededError(error)
      : error;
  }

  /** Positions of the writes queued in this writer and not yet settled. */
  private pendingPositions = 0;
  /** The part of {@link pendingPositions} that run-ahead writes hold. */
  private aheadPositions = 0;

  private serialize<T>(positions: number, fn: () => Promise<T>): Promise<T> {
    // A write queued behind an open group of run-ahead writes closes it: a
    // later run-ahead write must not be sent ahead of this one.
    this.openGroup = undefined;
    this.pendingPositions += positions;
    this.queuedOperations++;
    const settle = () => {
      this.queuedOperations--;
      this.pendingPositions -= positions;
      // A run-ahead group leaves `pendingPositions` in `sendGroup`, and has
      // cleared this there.
      if (positions > 0) this.sending = undefined;
    };
    const guarded = async (): Promise<T> => {
      try {
        return await fn();
      } finally {
        settle();
      }
    };
    const run = this.tail.then(guarded, guarded);
    this.tail = run.catch(() => {});
    return run;
  }
}

/**
 * The committed event, with the payload this writer sent.
 *
 * A World may answer a create without the payload it stored, or with a lazy
 * reference to it instead of the bytes (world-vercel does both), while the
 * orchestrator folds its own writes into the log it replays from, and replay
 * needs the bytes. For a fresh write (it allocated a position) the event is
 * exactly what this writer sent, so the sent `eventData` wins. For a write
 * that converged on an event that already existed, the World's copy is the
 * canonical one, and only keys it left out are taken from the request.
 */
/** How many events a group of run-ahead writes would send. */
function groupSize(group: AheadWrite[]): number {
  return group.reduce((sum, write) => sum + write.events.length, 0);
}

/**
 * What a group of run-ahead writes counts against a World's batch byte
 * budget, as a creation batch is counted ({@link creationBatchBytes}).
 */
function groupBytes(group: AheadWrite[]): number {
  let bytes = 0;
  for (const write of group) {
    for (const item of write.events) bytes += creationBatchBytes(item.event);
  }
  return bytes;
}

/** A run-ahead write waiting in an open group (see {@link InBandWriter}). */
interface AheadWrite {
  kind: 'single' | 'batch';
  /**
   * A rate limit call's write, with an outcome of its own
   * ({@link InBandWriter.writeRate}): its refusal rejects it alone.
   */
  own?: boolean;
  /** How many times an `own` write was sent again ({@link RATE_RESEND_ERRORS}). */
  resends?: number;
  events: BatchEventRequest[];
  params: CreateEventParams | Omit<CreateEventBatchParams, 'inBand'>;
  verify: (result: EventResult | EventBatchResult) => void;
  resolve: (result: EventResult | EventBatchResult) => void;
  reject: (error: unknown) => void;
}

function isNewSlot(eventId: string, knownMaxSlot: number): boolean {
  const slot = eventIdToSlot(eventId);
  return slot === null || slot > knownMaxSlot;
}

export function withWrittenEventData<E extends Event>(
  event: E,
  request: CreateEventRequest,
  fresh: boolean
): E {
  if (event.eventType !== request.eventType) return event;
  const sent = (request as { eventData?: Record<string, unknown> }).eventData;
  if (!sent) return event;
  const stored =
    (event as { eventData?: Record<string, unknown> }).eventData ?? {};
  return {
    ...event,
    eventData: fresh ? { ...stored, ...sent } : { ...sent, ...stored },
  };
}

/**
 * Refusals of a rate limit call's write in a batch that say nothing was
 * committed for it, so the writer sends it again
 * ({@link InBandWriter.writeRate}) rather than failing the call:
 *
 * - `rate-batch-deferred` (503): the batch ran out of time to decide it,
 *   and reserved nothing;
 * - `rate-decision-failed` (503): the World could not decide its key's
 *   calls in this batch;
 * - `batch-earlier-position-failed` (409): an earlier in-band item of the
 *   batch was refused or did not commit, such as another call's
 *   `rate_acquired` before its slot.
 *
 * The last two can leave a slot reserved for the call (a key's write that
 * applied before it failed, an item decided before the one ahead of it
 * failed to commit). The call recorded nothing, so sending it again
 * reserves another: that slot is wasted, and the key is never
 * over-admitted.
 */
const RATE_RESEND_ERRORS: ReadonlySet<string> = new Set([
  'rate-batch-deferred',
  'rate-decision-failed',
  'batch-earlier-position-failed',
]);

/** The refusal of an item behind another item's refusal in the batch. */
const EARLIER_POSITION_FAILED = 'batch-earlier-position-failed';

/**
 * How many times a rate limit call's write is sent again, for a refusal of
 * its own (503), before it fails. A refusal behind another item's
 * (`batch-earlier-position-failed`) does not count: several wakes due
 * together while the World's clock is a little behind are each refused too
 * early in turn, and the last of them would otherwise run out of resends
 * and fail as a conflict, as if it were already acquired.
 */
const MAX_RATE_RESENDS = 2;

/**
 * The error a refused batch item stands for, as the single-event write would
 * have thrown it: what the delivery's handlers of a rate limit write look for.
 */
function refusalOf(
  item: { status: number; error: string; message: string },
  eventType: string | undefined
): Error {
  const message = `${eventType ?? 'Event'} refused in a batch (${item.status} ${item.error}): ${item.message}`;
  if (item.status === 409) return new EntityConflictError(message);
  if (item.status === 425) return new TooEarlyError(message, { retryAfter: 1 });
  return new WorkflowWorldError(message, { status: item.status });
}

/** A write's correlation id, for log lines; `''` for one without. */
function correlationIdOf(data: CreateEventRequest): string {
  const { correlationId } = data as { correlationId?: unknown };
  return typeof correlationId === 'string' ? correlationId : '';
}
