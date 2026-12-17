/**
 * In-process retry for event POSTs.
 *
 * undici's `RetryAgent` never retries a POST (a non-idempotent method), so a
 * trivially-recoverable transport blip (`UND_ERR_REQ_RETRY`, `ECONNRESET`, a
 * socket/headers timeout, a transient 5xx) bubbles straight out of an event
 * write. For a `step_completed`/`step_failed` write that means the queue message
 * is not acked, it redelivers, the workflow replays, and the step's user code is
 * re-executed with `attempt++` even though it already ran to completion once.
 *
 * That re-execution is avoidable, because the backend makes event writes
 * idempotent *in outcome*: the entity handlers run before the event-log row is
 * inserted, and state transitions are conditional writes that exclude
 * already-terminal states. A retry whose original already landed therefore
 * throws before any row is written and surfaces as a 409 for most types, which
 * the SDK maps to `EntityConflictError` and existing callers already handle (e.g.
 * the step executor swallows it as `{ type: 'skipped' }`). The two non-conflict
 * cases still resolve as plain success the caller already handles: `run_started`
 * early-returns the running run and `attr_set` replays the existing event (both
 * 200). So retrying the POST is safe: worst case we observe the outcome our own
 * first attempt caused.
 *
 * This module retries the POST in-process for the event types that are provably
 * idempotent-on-retry, and leaves the rest at a single attempt. The three
 * excluded types are NOT safe to blindly retry:
 *
 *   - `step_started`:  its handler does an unconditional `attempt += 1` with a
 *                       `.where()` that only excludes terminal states, so a
 *                       retried start double-increments the attempt counter.
 *   - `step_retrying`: re-applies `pending` (idempotent state) but its handler
 *                       does NOT throw on a duplicate, so a retry appends a
 *                       second event-log row.
 *   - `hook_received`: an ORDINARY hook write has no server-side guard, so a
 *                       retry appends a duplicate row and can re-deliver the
 *                       payload. The atomic lazy-resume shape (resumeId +
 *                       resumePayloadDigest) IS guarded (the server's
 *                       (runId, resumeId) claim converges a retry on the same
 *                       canonical event), so those writes opt back into the
 *                       standard policy via
 *                       {@link EventPostRetryOptions.idempotentHookResume}.
 *
 * Only transient/ambiguous transport failures are retried under that
 * eligibility matrix; definitive responses (409/410/425 and any other 4xx)
 * surface immediately, exactly as before.
 *
 * A 429 (`ThrottleError`) is handled by a separate in-process policy that
 * applies to EVERY event type: a genuine application 429 means the server
 * rejected the write outright (nothing landed), so none of the duplicate-row /
 * attempt-double-count hazards above apply (the same definitive-no-write
 * reasoning `retryStreamAppend` uses to retry 429 on stream PUTs). Firewall
 * challenges never reach here as `ThrottleError`: `errorForResponse` maps a
 * 429 + `x-vercel-mitigated: challenge` to a transport `WorkflowWorldError`
 * instead (see isFirewallChallenge429), so throttle retries cannot hot-loop
 * against the firewall. Each retry honors the server's `retryAfter`. How long
 * a POST keeps waiting depends on what giving up would throw away (see
 * ThrottleBudget): a write recording the outcome of a step body that already
 * ran waits for as long as the invocation has time left, because giving up
 * means re-running the body on redelivery. Every other write keeps the short
 * THROTTLE_RETRY_BUDGET_MS. Beyond either, the ThrottleError surfaces and the
 * queue's redelivery takes over.
 *
 * A `503 start-hook-run-pending` has a third policy, also for every event type.
 * The backend answers it to a write that reaches a run's start Hook (the
 * Hook a `start({ hook })` admission created) while the run itself is not
 * stored yet: admission across regions is two writes, and the second one has
 * not landed. Like a 429 it is a definitive no-write, and the run appears
 * shortly, so the POST is re-sent in-process after each Retry-After for up to
 * START_HOOK_RUN_PENDING_BUDGET_MS. Past that budget the 503 surfaces as an
 * ordinary retryable `WorkflowWorldError` carrying `retryAfter`; it is never
 * mapped to a Hook-specific error.
 *
 * This is the *only* retry loop on the event-write path, for both transports.
 * The WebSocket transport raises `code: 'TRANSPORT'` (the shape `utils.ts`
 * produces for a failed `fetch`), so it lands here rather than carrying a
 * second policy blind to `EVENT_RETRY_ELIGIBILITY`.
 */

import {
  EntityConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  RunExpiredError,
  StreamError,
  ThrottleError,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import type { EventTypeSchema } from '@workflow/world';
import { abandonedDeliveryCheck, pauseDeliveryWatch } from '@workflow/world';
import type { z } from 'zod';
import { getDeadline } from './get-deadline.js';

/** Keeps caller-owned replay observer failures out of retry/classification. */
export class ReplayEventObserverError extends Error {
  constructor(readonly error: unknown) {
    super('Replay event observer failed', { cause: error });
    this.name = 'ReplayEventObserverError';
  }
}

/**
 * A failure after an event POST committed, while reading the replay log its
 * response streams back (the `run_started` / hook-preload suffix GET).
 * `withEventPostRetry` never re-sends the POST for it: the write already
 * landed, so re-sending would only re-stream the log prefix. The caller
 * unwraps it, and the original error reaches the queue's redelivery.
 */
export class AfterCommitError extends Error {
  constructor(readonly error: unknown) {
    super('Event log read after a committed write failed', { cause: error });
    this.name = 'AfterCommitError';
  }
}

/** Every event type the world knows about (includes the server-only
 * `hook_conflict`, which the SDK never POSTs). */
type WorkflowEventType = z.infer<typeof EventTypeSchema>;

/**
 * Event types written only after a step body has run, from step execution
 * (core's `executeStep`, which runs with the replay budget paused). Once the
 * body has run, a write the queue redelivers is not a resend: redelivery finds
 * the step still `running`, runs the body again (repeating its side effects),
 * and writes a new `step_started` that counts toward its max retries. These
 * are the writes the `invocation` throttle budget exists for.
 *
 * `step_failed` is left out: besides recording a body's failure, it is written
 * on the replay path for a step whose arguments failed to serialize (no body
 * ran), where a long wait would count against the replay budget. The runtime
 * marks the post-body ones instead (`CreateEventParams.afterStepBody`, passed
 * here as EventPostRetryOptions.afterStepBody).
 */
const STEP_OUTCOME_EVENT_TYPES: ReadonlySet<WorkflowEventType> = new Set([
  'step_completed',
  'step_retrying',
]);

/** Whether a POST of this event type gets the `invocation` throttle budget. */
export function recordsStepOutcome(eventType: WorkflowEventType): boolean {
  return STEP_OUTCOME_EVENT_TYPES.has(eventType);
}

export interface EventRetryPolicy {
  /** Whether a failed POST of this event type may be retried in-process. */
  retryable: boolean;
  /** Why, kept in code so the validated classification is self-documenting. */
  reason: string;
}

/**
 * Validated per-event idempotency-on-retry classification, derived from the
 * backend's event create handlers. `retryable: true` means
 * a retry whose original already landed produces no duplicate event row and no
 * double-applied state (it surfaces a 409 the SDK already handles).
 *
 * Declared `satisfies Record<WorkflowEventType, …>` so adding or removing a
 * world event type without classifying it is a compile error.
 */
export const EVENT_RETRY_ELIGIBILITY = {
  // Creates: conditional create → 409 EntityConflictError if it already exists.
  run_created: {
    retryable: true,
    reason: 'conditional create → 409 if exists',
  },
  step_created: {
    retryable: true,
    reason: 'conditional create → 409 if exists',
  },
  wait_created: {
    retryable: true,
    reason: 'conditional create → 409 if exists',
  },
  hook_created: {
    retryable: true,
    reason: 'transactional token uniqueness → 409 if exists',
  },
  // Run start: early-returns if already running, writes no duplicate row.
  run_started: {
    retryable: true,
    reason: 'early-returns if already running, no duplicate row',
  },
  // Terminal transitions: conditional `.where()` excludes terminal states →
  // 409 before the event row is written.
  run_completed: {
    retryable: true,
    reason: 'terminal-state guard → 409, no duplicate row',
  },
  run_failed: {
    retryable: true,
    reason: 'terminal-state guard → 409, no duplicate row',
  },
  run_cancelled: {
    retryable: true,
    reason: 'terminal-state guard → 409, no duplicate row',
  },
  step_completed: {
    retryable: true,
    reason: 'terminal-state guard → 409, no duplicate row',
  },
  step_failed: {
    retryable: true,
    reason: 'terminal-state guard → 409, no duplicate row',
  },
  wait_completed: {
    retryable: true,
    reason: 'waiting-state guard → 409, no duplicate row',
  },
  hook_disposed: {
    retryable: true,
    reason: 'conditional delete (exists) → 409, no duplicate row',
  },
  // Rate limit calls are in-band only: a retry whose original landed carries
  // a stale fence count, so the backend refuses it (412) before it reserves.
  rate_created: {
    retryable: true,
    reason: 'in-band fence → 412 before reserving, no duplicate row or slot',
  },
  rate_acquired: {
    retryable: true,
    reason: 'in-band fence → 412, or already-acquired guard → 409',
  },
  // Lock calls are written in-band only, and an in-band write never takes
  // the transient retry (`isEligibleForTransientRetry` refuses it before it
  // reads this table): its orchestrator replays and writes again under the
  // fence instead. Listed so the table stays exhaustive.
  lock_created: { retryable: false, reason: 'in-band only' },
  lock_acquired: { retryable: false, reason: 'in-band only' },
  lock_released: { retryable: false, reason: 'in-band only' },
  // True idempotency via a correlationId constraint that reuses the eventId.
  attr_set: {
    retryable: true,
    reason: 'correlationId constraint reuses eventId (idempotent replay)',
  },
  // NOT safe to retry; see the module comment.
  step_started: {
    retryable: false,
    reason: 'unconditional attempt increment → a retry double-counts attempts',
  },
  step_retrying: {
    retryable: false,
    reason: 'no duplicate guard → a retry appends a second event row',
  },
  hook_received: {
    retryable: false,
    reason:
      'no server guard → a retry duplicates the row / re-delivers payload. ' +
      'EXCEPTION: the atomic lazy-resume shape (resumeId + digest) is ' +
      'deduplicated server-side by the (runId, resumeId) claim, so those ' +
      'writes opt in via withEventPostRetry({ idempotentHookResume })',
  },
  // Server-originated; the SDK never POSTs it.
  hook_conflict: {
    retryable: false,
    reason: 'server-originated; never POSTed by the SDK',
  },
  // Server-originated: committed in place of a rate_created past its deadline.
  rate_failed: {
    retryable: false,
    reason: 'server-originated; never POSTed by the SDK',
  },
  // Server-originated: committed in place of a lock_created (waitlist full,
  // or concurrency above the World's maximum) or a lock_acquired whose call
  // ended.
  lock_failed: {
    retryable: false,
    reason: 'server-originated; never POSTed by the SDK',
  },
  // Server-originated sealed-log filler (specVersion 7); the SDK never
  // POSTs it. The server's read path writes it to seal an abandoned slot.
  noop: {
    retryable: false,
    reason: 'server-originated; never POSTed by the SDK',
  },
} satisfies Record<WorkflowEventType, EventRetryPolicy>;

/**
 * The error code of a `503` the backend answers to a write that reaches a
 * run's start Hook before the run is stored (see the module comment).
 */
export const START_HOOK_RUN_PENDING_CODE = 'start-hook-run-pending';
/**
 * In-process budget for `503 start-hook-run-pending` retries of one POST,
 * measured from its first attempt, so it counts the time the backend spends
 * polling for the run before each 503 as well as the waits between them.
 * Admission's second write normally lands within a second or two; this covers
 * a slow one without holding a `resumeHook()` caller for long.
 */
export const START_HOOK_RUN_PENDING_BUDGET_MS = 30_000;
/** Backoff when a `start-hook-run-pending` 503 carries no usable Retry-After. */
const DEFAULT_START_HOOK_RUN_PENDING_RETRY_AFTER_SECONDS = 1;

/** Whether `err` is the backend's `503 start-hook-run-pending`. */
export function isStartHookRunPendingError(
  err: unknown
): err is WorkflowWorldError {
  return (
    WorkflowWorldError.is(err) &&
    err.status === 503 &&
    err.code === START_HOOK_RUN_PENDING_CODE
  );
}

/** Up to this many retries after the initial attempt (3 attempts total). */
export const MAX_EVENT_POST_RETRIES = 2;

/**
 * Cumulative in-process wait budget for 429 (`ThrottleError`) retries of one
 * request under the `bounded` ThrottleBudget (and under `invocation` when the
 * deadline is unknown). Bounds the "no attempt tracking" failure mode: a
 * server that keeps 429ing cannot pin the invocation: once the budget cannot
 * cover the next `retryAfter`, the ThrottleError surfaces and the queue's
 * (delivery-counted, backed-off) redelivery takes over. Sized so a couple of
 * attempts fit at the Retry-After magnitudes the backend sends under write
 * contention (on the order of ~10s) while staying well inside a flow
 * invocation's duration limit.
 */
export const THROTTLE_RETRY_BUDGET_MS = 30_000;
/**
 * Time an `invocation` throttle budget leaves before the function's deadline,
 * as headroom for the resent request and the work that follows a landed write
 * (acking the step, queueing the continuation). It is not a bound on either:
 * v4 event requests carry no overall request timeout.
 */
export const THROTTLE_DEADLINE_RESERVE_MS = 15_000;
/**
 * Ceiling on an `invocation` throttle budget, so a missing or implausible
 * deadline cannot hold a write indefinitely. Above Vercel's 800s default
 * maximum duration, so on Vercel the deadline is what binds.
 */
export const THROTTLE_RETRY_MAX_BUDGET_MS = 15 * 60_000;
/** Backoff when a 429 carries no usable Retry-After. */
const DEFAULT_THROTTLE_RETRY_AFTER_SECONDS = 1;
/** Base backoff; doubles per attempt. Kept tiny: the goal is riding out a
 * brief blip inline, not waiting out an outage (that falls through to the
 * queue's redelivery). */
export const EVENT_POST_RETRY_BASE_MS = 100;
const EVENT_POST_RETRY_JITTER_MS = 50;

/** Transient transport error codes/names worth retrying. Mirrors undici's
 * default retryable `errorCodes` plus its timeout/retry codes. */
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_REQ_RETRY',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  // Names (undici/Node surface these on the error or its cause).
  // `TimeoutError` is our own per-request deadline (`AbortSignal.timeout` in
  // makeRequest), a genuinely ambiguous failure worth retrying. We deliberately
  // do NOT include `AbortError`: that is how an external/caller-supplied
  // cancellation surfaces (makeRequest composes the caller's signal via
  // `AbortSignal.any`), and re-issuing a write the caller asked to cancel
  // (stalling the abort by the full backoff budget) would be wrong.
  'TimeoutError',
  'RequestRetryError',
]);

/** Walk an error and its `cause` chain collecting `code`/`name` markers.
 * `fetch()` (undici) wraps low-level failures in a `TypeError: fetch failed`
 * whose `cause` carries the real `code`, so the chain must be inspected. */
function collectErrorMarkers(err: unknown, depth = 0): string[] {
  if (depth > 5 || err === null || typeof err !== 'object') return [];
  const markers: string[] = [];
  const e = err as { code?: unknown; name?: unknown; cause?: unknown };
  if (typeof e.code === 'string') markers.push(e.code);
  if (typeof e.name === 'string') markers.push(e.name);
  if (e.cause) markers.push(...collectErrorMarkers(e.cause, depth + 1));
  return markers;
}

/**
 * Whether a failed event POST should be retried as a transient failure.
 * Retries transient/ambiguous transport failures and transient 5xx; never
 * retries a definitive response (409/410/425/429 and other 4xx). 429 is not
 * "transient" in this classification: `withEventPostRetry` gives it its own
 * budgeted, Retry-After-honoring policy.
 */
export function isRetryableEventPostError(err: unknown): boolean {
  // Observer code is caller-owned and runs only after a response frame has
  // been validated. Its errors are never evidence of a failed transport, even
  // when the original error happens to carry a retryable-looking code.
  if (err instanceof ReplayEventObserverError) return false;

  // Definitive, server-considered outcomes, never retried as *transient*.
  // (425 is left to the runtime's retry-after handling; 429 has its own
  // in-process policy in withEventPostRetry, gated by THROTTLE_RETRY_BUDGET_MS
  // rather than this transient classification.)
  if (
    EntityConflictError.is(err) ||
    // A takeover redirect is definitive for THIS target; the runtime's
    // resume path follows the token instead of re-issuing the write here.
    HookForceClaimedError.is(err) ||
    RunExpiredError.is(err) ||
    TooEarlyError.is(err) ||
    ThrottleError.is(err)
  ) {
    return false;
  }

  if (WorkflowWorldError.is(err) || StreamError.is(err)) {
    // Body parsed past the response but the write may have landed: safe to
    // retry for eligible events (a landed original re-surfaces as 409).
    if (err.code === 'PARSE_ERROR') return true;
    // A transport failure the world layer already classified as transient:
    // `utils.ts` sets this for a `fetch` failing with a
    // `TRANSIENT_TRANSPORT_ERROR_CODES` code, `events-v4.ts` for a WS socket
    // that died, refused a send, produced no correlatable reply or missed its
    // deadline. The frame was never acked in any of them. Keying on the code
    // rather than re-deriving transience from the cause chain is what lets one
    // policy serve both transports; it also collapses a drift, since
    // `UND_ERR_CONNECT`, `UND_ERR_CLOSED` and `EAI_AGAIN` are in utils.ts's set
    // but not in TRANSIENT_CODES below, so they counted as retryable for queue
    // redelivery yet were skipped in-process.
    //
    // `TIMEOUT` is deliberately excluded: utils.ts maps both a missed deadline
    // and a caller's `AbortError` onto that one code, so it must keep falling
    // through to the marker walk, which retries the former and refuses the
    // latter.
    if (err.code === 'TRANSPORT') return true;
    if (typeof err.status === 'number') {
      // Transient server errors; 4xx are definitive and not retried.
      return err.status >= 500 && err.status <= 599;
    }
    if (err.code === 'STREAM_ERROR') {
      // V4 classifies both pre-header and response-body transport failures
      // this way, including failures without a recognized low-level code.
      // It also wraps cancellation, which must never re-issue the write.
      // Keep TimeoutError retryable: that is our own request deadline.
      return !collectErrorMarkers(err).some((marker) =>
        [
          'AbortError',
          'ABORT_ERR',
          'UND_ERR_ABORTED',
          'ERR_HTTP2_STREAM_CANCEL',
        ].includes(marker)
      );
    }
    // No status (e.g. a timeout wrapped by makeRequest): fall through to the
    // transport-marker check on the error/cause chain.
  }

  return collectErrorMarkers(err).some((m) => TRANSIENT_CODES.has(m));
}

/** Rejects with `signal.reason`, clearing the timer, when `signal` aborts. */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Gated like the rest of world-vercel's HTTP layer (`DEBUG=workflow:*`). Keeps
 * in-process retries visible during a latency/outage investigation; otherwise a
 * step that quietly rode out a blip and one that exhausted its retries and fell
 * through to queue redelivery look identical in logs/traces. */
const RETRY_DEBUG_ENABLED =
  typeof process !== 'undefined' &&
  typeof process.env.DEBUG === 'string' &&
  (process.env.DEBUG.includes('workflow:') || process.env.DEBUG === '*');

function logRetry(message: string, fields: Record<string, unknown>): void {
  if (!RETRY_DEBUG_ENABLED) return;
  const suffix = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  console.debug(`[workflow:world-vercel:event-retry] ${message} ${suffix}`);
}

/** A concise identifier for the failure, for the debug line above. */
function errorMarker(err: unknown): string {
  if (WorkflowWorldError.is(err)) {
    return err.code ?? (err.status != null ? `status_${err.status}` : err.name);
  }
  return (
    collectErrorMarkers(err)[0] ?? (err instanceof Error ? err.name : 'unknown')
  );
}

export interface EventPostRetryOptions {
  /**
   * Narrow opt-in for `hook_received` writes carrying the atomic lazy-resume
   * idempotency pair (`resumeId` + `resumePayloadDigest`). Those writes are
   * deduplicated server-side by the `(runId, resumeId)` claim (a retry whose
   * original landed converges on the same canonical event instead of
   * appending a duplicate row), so they get the standard transient retry
   * policy. Legacy `hook_received` (no pair, or an incomplete one) stays
   * single-attempt per {@link EVENT_RETRY_ELIGIBILITY}; definitive 4xx
   * responses stay non-retryable regardless.
   */
  idempotentHookResume?: boolean;
  /** Resolved delivery retries only definite admission refusals, never uncertainty. */
  resolvedHookResume?: boolean;
  /**
   * Batch POST retry verdict, set by `createWorkflowRunEventBatch` from the
   * batch's CONTENTS. `true` means every event in the batch converges on a
   * retry of a committed attempt: entity-conditioned events (creates,
   * terminal transitions) re-reject with 409, and a `step_started` is fenced
   * by its born-running pair's create-claim, so the whole POST gets the
   * standard transient retry policy and a re-send converges to per-event
   * 409s with nothing written twice. `false` means at least one event does
   * NOT converge (a standalone bare `step_started` re-increments `attempt`,
   * a `step_retrying` re-patches its step), so the batch runs
   * single-attempt and recovery is left to queue redelivery. When set (a
   * batch call), this verdict REPLACES the per-type matrix entirely: the
   * matrix classifies single posts and its entry for any one type says
   * nothing about a mixed batch. Definitive 4xx responses stay
   * non-retryable regardless.
   */
  batchIdempotent?: boolean;
  /**
   * The write records the outcome of a step body this invocation already ran
   * (`CreateEventParams.afterStepBody`), so it gets the `invocation` throttle
   * budget whatever its event type. See STEP_OUTCOME_EVENT_TYPES for why
   * `step_failed` needs it.
   */
  afterStepBody?: boolean;
  /**
   * The write carries the in-band writer fence (`CreateEventParams.inBand`).
   * It gets no transient retry, whatever its event type: the backend checks
   * the fence when it allocates, before any entity condition, so a re-send of
   * an attempt that committed but lost its response is refused as
   * `InBandSupersededError` by its own first attempt instead of converging on
   * 409. Recovery is left to queue redelivery, which reloads the log. A 429
   * is still waited out, since a throttled write was never processed.
   */
  inBand?: boolean;
}

/**
 * How long a throttled request keeps waiting in-process, chosen by what giving
 * up would throw away.
 *
 * - `bounded`: at most THROTTLE_RETRY_BUDGET_MS of cumulative wait. For
 *   every request whose loss the queue recovers by resending it: starts,
 *   creates, run transitions, reads. These run on the workflow's replay path,
 *   whose wall-clock budget (core's `ReplayBudget`) a long wait would exhaust
 *   and turn into a replay timeout, and some are written from user request
 *   handlers (`start()`, `resumeHook()`) that should not be held for minutes.
 * - `invocation`: until the invocation's deadline, less
 *   THROTTLE_DEADLINE_RESERVE_MS, capped at THROTTLE_RETRY_MAX_BUDGET_MS. For
 *   a write that records a step body's outcome, made from step execution
 *   outside the replay budget (see STEP_OUTCOME_EVENT_TYPES and
 *   EventPostRetryOptions.afterStepBody). Falls back to `bounded` when the
 *   deadline is unknown.
 *
 * Either budget also stops before the deadline: a wait that would outlast the
 * invocation surfaces the 429 instead, so the queue's redelivery (which honors
 * Retry-After) owns the retry rather than a killed function.
 */
export type ThrottleBudget = 'bounded' | 'invocation';

/** The invocation's deadline in epoch ms, or `undefined` when unknowable. */
export async function resolveDeadlineMs(): Promise<number | undefined> {
  try {
    const deadline = await getDeadline();
    const ms = deadline?.getTime();
    return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
  } catch {
    // Outside a Vercel request context the deadline is unknowable.
    return undefined;
  }
}

/**
 * Cumulative 429 wait accounting for one logical request: an event POST, an
 * event-log read, or a stream write/close.
 * Each call waits out one 429's `retryAfter` (seconds;
 * DEFAULT_THROTTLE_RETRY_AFTER_SECONDS when absent) so the caller can
 * re-attempt, or rethrows the 429 without waiting once the wait would exceed
 * the budget. Aborting `signal` ends a wait early by rejecting with its
 * reason. `target` completes the log line "Throttled (429) <target>".
 *
 * The deadline is read on the first 429 only, so the unthrottled path never
 * pays for it. `beforeWait` runs only when a retry fits, allowing HTTP callers
 * to cancel a rejected body while preserving the final response on exhaustion.
 */
export function createThrottleWaiter(
  target: string,
  budget: ThrottleBudget,
  beforeWait?: () => Promise<void>
): (err: { retryAfter?: number }, signal?: AbortSignal) => Promise<void> {
  let waitedMs = 0;
  let limit: { budgetMs: number; deadlineMs: number | undefined } | undefined;
  return async (err, signal) => {
    const waitMs =
      Math.max(
        1,
        typeof err.retryAfter === 'number'
          ? err.retryAfter
          : DEFAULT_THROTTLE_RETRY_AFTER_SECONDS
      ) * 1000;
    if (limit === undefined) {
      const deadlineMs = await resolveDeadlineMs();
      limit = {
        budgetMs:
          budget === 'invocation' && deadlineMs !== undefined
            ? THROTTLE_RETRY_MAX_BUDGET_MS
            : THROTTLE_RETRY_BUDGET_MS,
        deadlineMs,
      };
    }
    const outlastsInvocation =
      limit.deadlineMs !== undefined &&
      Date.now() + waitMs > limit.deadlineMs - THROTTLE_DEADLINE_RESERVE_MS;
    if (waitedMs + waitMs > limit.budgetMs || outlastsInvocation) {
      logRetry('throttle retry budget exhausted; surfacing to the queue', {
        target,
        budget,
        waitedMs,
        retryAfter: err.retryAfter,
        outlastsInvocation,
      });
      throw err;
    }
    waitedMs += waitMs;
    // Visible (not debug-gated): this stalls the invocation for whole
    // seconds, which would otherwise read as unexplained latency.
    console.warn(
      `[workflow] Throttled (429) ${target}; retrying in-process in ${waitMs / 1000}s`
    );
    await beforeWait?.();
    // Long on purpose (up to the invocation's remaining time for a step's
    // outcome write): not time the delivery watchdog counts. Abandoning the
    // delivery here would run a finished step body again on redelivery.
    const resumeDeliveryWatch = pauseDeliveryWatch('throttle-wait');
    try {
      await sleep(waitMs, signal);
    } finally {
      resumeDeliveryWatch();
    }
  };
}

/**
 * Wait accounting for `503 start-hook-run-pending` retries of one POST, like
 * createThrottleWaiter but with its own START_HOOK_RUN_PENDING_BUDGET_MS. Each
 * call waits out one 503's `retryAfter` (seconds) so the caller can re-send,
 * or rethrows the 503 once the wait would exceed the budget or outlast the
 * invocation. The rethrown error always carries a `retryAfter`, so a caller
 * that turns it into a retry (a step's `RetryableError`, the queue's
 * redelivery) waits as long as the backend asked.
 */
export function createStartHookRunPendingWaiter(
  target: string,
  /** When the POST's first attempt was sent. */
  startedAtMs: number = Date.now()
): (err: WorkflowWorldError) => Promise<void> {
  let waitedMs = 0;
  let deadline: { ms: number | undefined } | undefined;
  return async (err) => {
    err.retryAfter ??= DEFAULT_START_HOOK_RUN_PENDING_RETRY_AFTER_SECONDS;
    const waitMs = Math.max(1, err.retryAfter) * 1000;
    deadline ??= { ms: await resolveDeadlineMs() };
    const outlastsInvocation =
      deadline.ms !== undefined &&
      Date.now() + waitMs > deadline.ms - THROTTLE_DEADLINE_RESERVE_MS;
    if (
      Date.now() + waitMs - startedAtMs > START_HOOK_RUN_PENDING_BUDGET_MS ||
      outlastsInvocation
    ) {
      logRetry('start Hook run still pending; surfacing as retryable', {
        target,
        waitedMs,
        retryAfter: err.retryAfter,
        outlastsInvocation,
      });
      throw err;
    }
    waitedMs += waitMs;
    logRetry('start Hook run pending; retrying in-process', {
      target,
      waitMs,
      waitedMs,
    });
    await sleep(waitMs);
  };
}

function throttleBudgetFor(
  eventType: WorkflowEventType,
  options?: EventPostRetryOptions
): ThrottleBudget {
  // Batches carry replay-path fan-out (creates and starts), never a step's
  // outcome, and their first event says nothing about the rest.
  if (options?.batchIdempotent !== undefined) return 'bounded';
  return options?.afterStepBody === true || recordsStepOutcome(eventType)
    ? 'invocation'
    : 'bounded';
}

/** Whether this event type may retry transient failures in-process, including
 * the narrow `hook_received` lazy-resume opt-in (see EventPostRetryOptions). */
function isEligibleForTransientRetry(
  eventType: WorkflowEventType,
  options?: EventPostRetryOptions
): boolean {
  if (options?.resolvedHookResume === true) return false;
  if (options?.inBand === true) return false;
  // A batch call always carries an explicit verdict derived from every event
  // it contains; the per-type matrix (keyed on the batch's FIRST event) must
  // not override it in either direction.
  if (options?.batchIdempotent !== undefined) {
    return options.batchIdempotent;
  }
  return (
    (eventType === 'hook_received' && options?.idempotentHookResume === true) ||
    (EVENT_RETRY_ELIGIBILITY[eventType]?.retryable ?? false)
  );
}

/**
 * Waits out one definitive no-write answer to an event POST (a 429, or a
 * `503 start-hook-run-pending`), resolving `true` so the caller re-sends it
 * whatever the event type's transient eligibility, or `false` for any other
 * failure. Each answer draws on its own per-POST budget and rethrows once that
 * is spent.
 */
function createNoWriteWaiter(
  eventType: WorkflowEventType,
  options?: EventPostRetryOptions
): (err: unknown) => Promise<boolean> {
  const target = `writing ${eventType} event`;
  const startedAtMs = Date.now();
  const waitOutThrottle = createThrottleWaiter(
    target,
    throttleBudgetFor(eventType, options)
  );
  // Created on the first `start-hook-run-pending` only.
  let waitOutRunPending:
    | ((err: WorkflowWorldError) => Promise<void>)
    | undefined;
  return async (err) => {
    if (
      ThrottleError.is(err) ||
      (options?.resolvedHookResume === true &&
        WorkflowWorldError.is(err) &&
        err.status === 503 &&
        err.code === 'run-spec-version-changed' &&
        err.retryAfter !== undefined)
    ) {
      await waitOutThrottle(err);
      return true;
    }
    if (isStartHookRunPendingError(err)) {
      waitOutRunPending ??= createStartHookRunPendingWaiter(
        target,
        startedAtMs
      );
      await waitOutRunPending(err);
      return true;
    }
    return false;
  };
}

/**
 * Run an event POST, retrying transient transport failures in-process when the
 * event type is idempotent-on-retry, and 429 throttles in-process for every
 * event type (a 429 is a definitive no-write; see the module comment) within
 * the event type's ThrottleBudget. Other definitive responses run/throw on the
 * first attempt, preserving existing behavior.
 *
 * No attempt starts once the queue delivery that began this write was
 * abandoned by the delivery watchdog: the write then fails with the
 * delivery's `DeliveryStalledError` instead of waiting or re-sending. An
 * attempt already on the wire finishes. The runtime refuses an abandoned
 * delivery's writes before they get here; this covers the attempts that start
 * later, after one that was in flight at the abandonment failed.
 */
export async function withEventPostRetry<T>(
  fn: () => Promise<T>,
  eventType: WorkflowEventType,
  options?: EventPostRetryOptions
): Promise<T> {
  const retryable = isEligibleForTransientRetry(eventType, options);
  // Throttle (and start Hook run-pending) waits draw on per-POST budgets
  // instead of the transient attempt counter, so a throttled write keeps its
  // full transient-blip allowance (and vice versa).
  const waitOutNoWrite = createNoWriteWaiter(eventType, options);
  let retried = false;
  // The delivery this write belongs to, captured now: every later attempt
  // is checked against it.
  const assertDeliveryLive = abandonedDeliveryCheck();
  for (let attempt = 0; ; ) {
    // Before every attempt, so also after every wait below.
    assertDeliveryLive();
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AfterCommitError) throw err;
      // Abandoned while the attempt was in flight: no wait, no re-send.
      assertDeliveryLive();
      if (
        options?.resolvedHookResume === true &&
        retried &&
        (HookNotFoundError.is(err) ||
          HookForceClaimedError.is(err) ||
          RunExpiredError.is(err) ||
          (WorkflowWorldError.is(err) &&
            (err.status === 400 || err.status === 404)))
      ) {
        // A refusal only proves THIS send wrote nothing. Never let it hide
        // an earlier send and enable a lookup followed by a claim-less write.
        throw new WorkflowWorldError(
          'Resolved hook delivery was refused after an earlier send; its outcome may be uncertain',
          {
            code: 'HOOK_RESUME_RETRY_REFUSED',
            status: WorkflowWorldError.is(err) ? err.status : undefined,
            cause: err,
          }
        );
      }
      if (await waitOutNoWrite(err)) {
        retried = true;
        continue;
      }
      if (!retryable || !isRetryableEventPostError(err)) {
        throw err;
      }
      if (attempt >= MAX_EVENT_POST_RETRIES) {
        // Out of retries on a still-transient failure: surface it so the queue
        // redelivers (the worst-case fallthrough the in-process retry rode
        // against).
        logRetry(
          'exhausted in-process retries; surfacing for queue redelivery',
          {
            eventType,
            attempts: attempt + 1,
            error: errorMarker(err),
          }
        );
        throw err;
      }
      const backoff =
        EVENT_POST_RETRY_BASE_MS * 2 ** attempt +
        Math.floor(Math.random() * EVENT_POST_RETRY_JITTER_MS);
      attempt++;
      logRetry('retrying event POST after transient failure', {
        eventType,
        attempt,
        backoffMs: backoff,
        error: errorMarker(err),
      });
      await sleep(backoff);
      retried = true;
    }
  }
}
