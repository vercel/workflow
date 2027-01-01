import { globalSingleton } from '@workflow/utils';
import type { WorkflowInvokePayload } from '@workflow/world';
import { WAIT_TIMER_SEND_CONCURRENCY } from '../constants.js';
import { runBounded } from '../settle-all.js';
import {
  getNearDueWaitWindowSeconds,
  getWaitContinuationMaxDelaySeconds,
} from '../wait-continuation.js';
import { getOrchestratorRateWaitMs } from './live-feed.js';

type WaitContinuation = NonNullable<WorkflowInvokePayload['waitContinuation']>;

/**
 * The deadline (epoch ms) of the timer hop a sender at `nowMs` sends for a
 * wait due at `resumeAtMs`.
 *
 * A wait longer than one queue delay (`getWaitContinuationMaxDelaySeconds`)
 * is reached in hops, and the hops are anchored on the wait's deadline: the
 * last one is due at `resumeAtMs`, and each one before it one maximum delay
 * earlier. A sender sends the earliest hop that is still ahead of it, so
 * every sender within the same hop window computes the same deadline, and
 * with it the same idempotency key ({@link waitTimerMessage}): the timers
 * that the creating delivery, its redelivery, a delivery completing an
 * earlier wait of the chain and a hop's own redelivery send for one hop are
 * one message.
 *
 * `afterHopAtMs` is the deadline of the intermediate hop being delivered,
 * when the sender is one: the next hop then comes after it whatever the
 * sender's clock says, so a hop delivered a little early (the queue's clock
 * ahead of the host's) does not compute its own deadline again, whose key it
 * has spent.
 */
export function waitTimerHopAtMs(params: {
  resumeAtMs: number;
  nowMs: number;
  afterHopAtMs?: number;
}): number {
  const { resumeAtMs, nowMs, afterHopAtMs } = params;
  const maxMs = getWaitContinuationMaxDelaySeconds() * 1000;
  const remainingMs = resumeAtMs - nowMs;
  let hopAtMs =
    remainingMs <= maxMs
      ? resumeAtMs
      : resumeAtMs - (Math.ceil(remainingMs / maxMs) - 1) * maxMs;
  if (afterHopAtMs !== undefined) {
    hopAtMs = Math.max(hopAtMs, Math.min(resumeAtMs, afterHopAtMs + maxMs));
  }
  return hopAtMs;
}

/**
 * The last hop's delay, in whole seconds, of a wait's timer sent `remainingMs`
 * before the wait is due.
 *
 * A sleep's timer is due with the wait, so its delay rounds up. A rate limit
 * call (`kind: 'rate'`) further out than the in-process window (`windowMs`,
 * `getOrchestratorRateWaitMs`) wakes early instead, in the last window before
 * its slot: the delivery it wakes finds the slot within the window and waits
 * the rest in process, so the call goes ahead at its slot rather than up to
 * a second of rounding plus the queue's latency after it. That delivery
 * re-arms the timer before it waits (an early timer's re-arm), so a process
 * that dies in the wait still has the run woken.
 */
export function waitTimerDelaySeconds(params: {
  /** A lock call's backstop (`'lock'`) rounds up like a sleep. */
  kind?: 'wait' | 'rate' | 'lock';
  remainingMs: number;
  windowMs: number;
}): number {
  const { kind, remainingMs, windowMs } = params;
  if (kind === 'rate' && windowMs > 0 && remainingMs > windowMs) {
    return Math.max(1, Math.ceil((remainingMs - windowMs) / 1000));
  }
  return Math.max(0, Math.ceil(remainingMs / 1000));
}

/**
 * The timer message of a spec 9 wait, and its idempotency key.
 *
 * A wait longer than one queue delay is reached in hops
 * ({@link waitTimerHopAtMs}). Every hop but the last is an intermediate hop:
 * it carries the wait's deadline (`waitContinuation.resumeAtMs`), which
 * tells the World not to serialize or coalesce it (`isIntermediateWaitHop`
 * in `@workflow/world`), and its own (`waitContinuation.hopAtMs`), and its
 * delivery only sends the next hop (see `continueWaitHop` in `delivery.ts`).
 * The last hop, due with the wait, carries neither and is an ordinary
 * orchestrator message: if the queue coalesces it into a running delivery
 * of the run, that delivery's re-run finds the wait due and completes it.
 *
 * Every hop is keyed `wait:<correlationId>:<resumeAtMs>:<hopAtMs>`: the
 * wait, its deadline (a correlation id can be given a new deadline by a
 * replay after a creation that did not commit) and the hop's deadline. So
 * the timers every sender sends for one hop of one wait are deduplicated
 * by the queue instead of starting parallel hop chains.
 *
 * `attempt` counts the re-arms of a wait whose last timer was delivered
 * before the wait was due (clock skew between the queue and the host): that
 * delivery has spent the key of the hop due at `resumeAtMs`, so its re-arm
 * carries `:a<attempt>` (one more than the delivered timer's), and so does
 * every hop after it. A redelivery of the early timer computes the same
 * re-arm key. The near-due safety net keys its re-arms by the sender's
 * second instead ({@link nearDueTimerIdempotencyKey}).
 */
export function waitTimerMessage(params: {
  correlationId: string;
  resumeAtMs: number;
  /** Seconds until the wait is due, as the caller rounds them: the last hop's delay. */
  seconds: number;
  nowMs: number;
  attempt?: number;
  /** The deadline of the intermediate hop being delivered, on its delivery. */
  afterHopAtMs?: number;
}): {
  waitContinuation: WaitContinuation;
  delaySeconds: number;
  hopAtMs: number;
  idempotencyKey: string;
} {
  const {
    correlationId,
    resumeAtMs,
    seconds,
    nowMs,
    attempt = 0,
    afterHopAtMs,
  } = params;
  const maxSeconds = getWaitContinuationMaxDelaySeconds();
  const hopAtMs = waitTimerHopAtMs({ resumeAtMs, nowMs, afterHopAtMs });
  const intermediate = hopAtMs < resumeAtMs;
  const delaySeconds = Math.min(
    maxSeconds,
    intermediate ? Math.max(1, Math.ceil((hopAtMs - nowMs) / 1000)) : seconds
  );
  return {
    delaySeconds,
    hopAtMs,
    idempotencyKey: waitTimerIdempotencyKey({
      correlationId,
      resumeAtMs,
      hopAtMs,
      attempt,
    }),
    waitContinuation: {
      correlationId,
      attempt,
      ...(intermediate ? { resumeAtMs, hopAtMs } : {}),
    },
  };
}

/**
 * The idempotency key of one hop of a wait's timer (see
 * {@link waitTimerMessage}).
 */
export function waitTimerIdempotencyKey(params: {
  correlationId: string;
  resumeAtMs: number;
  hopAtMs: number;
  attempt?: number;
}): string {
  const { correlationId, resumeAtMs, hopAtMs, attempt = 0 } = params;
  return `wait:${correlationId}:${resumeAtMs}:${hopAtMs}${attempt > 0 ? `:a${attempt}` : ''}`;
}

/**
 * Whether a timer a delivery sends takes the near-due re-arm's key
 * ({@link nearDueTimerIdempotencyKey}) instead of its hop's: a wait's last
 * hop, sent by a delivery that may hold a timer the queue coalesced into it
 * (any delivery but its message's first), other than a timer delivery's
 * re-arm of its own wait (which carries the next attempt).
 *
 * The queue can coalesce a wait's last hop that came due before its wait
 * (clock skew, or a World that clamps the delay below a hop) into a
 * delivery that owns the wait's chain. That delivery finds the wait not yet
 * due and arms it again, while the queue still holds the coalesced hop's key,
 * which it never delivered: under that key the re-arm would be dropped and
 * the wait left with no timer. Intermediate hops are never coalesced
 * (`isIntermediateWaitHop` in `@workflow/world`), so they keep their key
 * from every sender, and a long wait's hops never form parallel chains.
 */
export function rearmsCoalescableTimer(params: {
  mayHoldCoalescedTimer: boolean;
  intermediate: boolean;
  attempt: number;
}): boolean {
  return (
    params.mayHoldCoalescedTimer && !params.intermediate && params.attempt === 0
  );
}

/**
 * The idempotency key of a near-due re-arm: the timer a suspending delivery
 * that may hold a coalesced timer sends for an open wait due within the
 * near-due window, whatever chain the wait is in (`armNearDueTimers` in
 * `delivery.ts`, and the QuickJS engine's exit sweep).
 *
 * Without a key every such delivery sent one timer for every near-due wait,
 * and nothing deduplicated them: a fan-out whose waits came due one
 * delivery at a time sent a timer per wait per delivery. The key collapses
 * the re-arms of one wait, for one `resumeAt`, sent within the same second
 * of the sender's clock, into one message on every World (world-vercel
 * keeps a key for a day, world-local while its message lives, world-postgres
 * while its job exists).
 *
 * It has the shape of a hop's key ({@link waitTimerIdempotencyKey}) with the
 * sender's second, `s<second>`, in place of the hop's deadline. The second
 * is in it so that a re-arm can itself be re-armed: a re-arm reaches the
 * queue with a delay of at least a second, so the delivery it may be
 * coalesced into early, a little before its wait is due, sends its own
 * re-arm in a later second, under a fresh key. The hop's deadline would not
 * do: a near-due re-arm stands in for the wait's last hop, which the queue
 * coalesced into a delivery and never delivered, and whose key it still
 * holds, so a re-arm under that key would be dropped.
 */
export function nearDueTimerIdempotencyKey(params: {
  correlationId: string;
  resumeAtMs: number;
  nowMs: number;
}): string {
  const { correlationId, resumeAtMs, nowMs } = params;
  return `wait:${correlationId}:${resumeAtMs}:s${Math.floor(nowMs / 1000)}`;
}

/**
 * How long before its wait is due (ms) a wait's last timer can have come
 * due, and so have been coalesced into a running delivery of the run: a
 * rate limit call's is sent to arrive up to the in-process window early
 * ({@link waitTimerDelaySeconds}), and any last timer can arrive a little
 * before its wait on a host whose clock runs behind the queue's, which the
 * near-due window allows for (`getNearDueWaitWindowSeconds`).
 *
 * A delivery that may hold a coalesced timer does not take the no-op exit
 * while the run's earliest open wait is this close (`isNoopDelivery` in
 * `consumed-position.ts`): its acknowledgment would cover that timer and
 * leave the wait with none.
 */
export function coalescedTimerHorizonMs(): number {
  return getOrchestratorRateWaitMs() + getNearDueWaitWindowSeconds() * 1000;
}

/** How many near-due re-arm keys {@link sendNearDueTimerOnce} remembers. */
export const SENT_NEAR_DUE_TIMER_KEYS_LIMIT = 10_000;

// On `globalThis` (see `globalSingleton`): every bundled copy of this module
// in the process shares the keys it sent.
const sentNearDueTimerKeys = globalSingleton(
  '@workflow/core//sentNearDueTimerKeys',
  1,
  () => ({ keys: new Set<string>() })
);

/**
 * Sends a near-due re-arm (`send`) unless this process already sent one
 * under `key` ({@link nearDueTimerIdempotencyKey}), and says whether it
 * sent. Every coalesced re-run of a busy run's delivery arms every near-due
 * wait, and the queue would drop each repeat by its key anyway: this skips
 * the send itself, which a suspending delivery otherwise makes once per
 * near-due wait. A failed send is forgotten, so a later delivery retries it.
 * Bounded to the {@link SENT_NEAR_DUE_TIMER_KEYS_LIMIT} newest keys.
 */
export async function sendNearDueTimerOnce(
  key: string,
  send: () => Promise<void>
): Promise<boolean> {
  const { keys } = sentNearDueTimerKeys;
  if (keys.has(key)) return false;
  keys.add(key);
  try {
    await send();
  } catch (error) {
    keys.delete(key);
    throw error;
  }
  while (keys.size > SENT_NEAR_DUE_TIMER_KEYS_LIMIT) {
    const oldest = keys.values().next().value;
    if (oldest === undefined) break;
    keys.delete(oldest);
  }
  return true;
}

/** The finest step of a lock call's timer grid ({@link lockTimerAtMs}). */
export const LOCK_TIMER_GRID_MS = 60_000;
/** The coarsest step: the finest doubled this many times (64 minutes). */
export const LOCK_TIMER_MAX_GRID_LEVEL = 6;
/**
 * How far past the sender's clock a lock timer must be: a timer delivered
 * a little early (the queue's clock ahead of the host's) does not pick its
 * own point again, whose key it has spent.
 */
export const LOCK_TIMER_MARGIN_MS = 2_000;

/**
 * When to send a waiting lock call's backstop timer, given the retry time
 * the World just answered (`retryAtMs`), so that the call has one timer
 * chain however many deliveries ask for it.
 *
 * Every delivery of a run asks the World for each of its waiting lock calls
 * (a handoff's wake names no call), and every refusal carries a fresh retry
 * time, about one backstop after the ask. A timer sent for each answer would
 * start a new chain on every unrelated delivery. Instead the timer goes on a
 * grid of the call's own, anchored at its `lock_created`'s logged retry time
 * (`anchorMs`), whose step is the largest power-of-two multiple of
 * {@link LOCK_TIMER_GRID_MS} no longer than the time until `retryAtMs`: the
 * last point at or before `retryAtMs` and after the sender's clock. Every
 * delivery that asks within one step picks the same point, and a timer is
 * keyed by its point alone (`waitTimerIdempotencyKey` with no attempt), so
 * the queue keeps one message for all of them, and the chain's own timer,
 * which asks a step later, re-arms at the point the others already armed.
 * A coarser step's points are points of every finer one, so asks whose
 * answers fall into different steps converge within a few links.
 *
 * Never after `retryAtMs`: the World keeps a slot it handed to the call
 * until a little past the retry time it last answered, or a little over a
 * near-head backstop after the grant if that is sooner
 * (`lockGraceRanOut` in `@workflow/world`). A retry time too close for any
 * point (a lease about to run out) is used as it is.
 */
export function lockTimerAtMs(params: {
  anchorMs: number;
  retryAtMs: number;
  nowMs: number;
}): number {
  const { anchorMs, retryAtMs, nowMs } = params;
  const earliestMs = nowMs + LOCK_TIMER_MARGIN_MS;
  const remainingMs = retryAtMs - nowMs;
  if (
    !Number.isFinite(anchorMs) ||
    !Number.isFinite(retryAtMs) ||
    remainingMs < LOCK_TIMER_GRID_MS
  ) {
    return retryAtMs;
  }
  let level = Math.min(
    LOCK_TIMER_MAX_GRID_LEVEL,
    Math.floor(Math.log2(remainingMs / LOCK_TIMER_GRID_MS))
  );
  for (; level >= 0; level--) {
    const stepMs = LOCK_TIMER_GRID_MS * 2 ** level;
    const atMs =
      anchorMs + Math.floor((retryAtMs - anchorMs) / stepMs) * stepMs;
    if (atMs > earliestMs) return atMs;
  }
  return retryAtMs;
}

/** A wait whose timer a delivery sends. */
export interface WaitTimerTarget {
  correlationId: string;
  /** The wait's deadline (epoch ms). */
  resumeAtMs: number;
}

/** What {@link createWaitTimerSender} sends and how. */
export interface WaitTimerSender<W extends WaitTimerTarget> {
  /**
   * Sends the timer of `wait`, claimed or not: a re-arm (a rate call the
   * World refused as early) sends again a timer this delivery sent. Claims
   * the wait first; a failed send releases the claim and throws.
   */
  send(wait: W, options?: { nearDue?: boolean }): Promise<void>;
  /**
   * Sends the timers of `waits` that no send of this delivery claimed yet,
   * the first of a repeated wait, at most {@link WAIT_TIMER_SEND_CONCURRENCY}
   * in flight. Every one is claimed before any send starts, so no other
   * arming path sends a second timer for one still queued here. Resolves
   * once every send has settled, so each timer is out before the caller goes
   * on, and throws the first failure in list order.
   */
  sendAll(waits: readonly W[], options?: { nearDue?: boolean }): Promise<void>;
  /** Whether a send of this delivery claimed the timer of `correlationId`. */
  claimed(correlationId: string): boolean;
  /**
   * Drops the claim on `correlationId`'s timer: the wait got a new deadline
   * (a rate limit call the World reserved again, with a later slot), so the
   * timer this delivery sent no longer stands for it.
   */
  release(correlationId: string): void;
}

/**
 * The timer sends of one spec 9 delivery, as both engines (the node
 * orchestrator in `delivery.ts` and the QuickJS one in
 * `quickjs-entrypoint.ts`) make them: the attempt a timer delivery's re-arm
 * of its own wait carries, the hop's message and key
 * ({@link waitTimerMessage}), the near-due key on a delivery that may hold a
 * coalesced timer ({@link rearmsCoalescableTimer},
 * {@link sendNearDueTimerOnce}), and the set of waits this delivery sent a
 * timer for (`claimed`), with its rollback on a failed send.
 *
 * Which waits get a timer, and when (owned chains, before a creation or a
 * completion commits, near-due sweeps), stays at each engine's call sites:
 * a timer's order against the delivery's commits is what makes it safe.
 */
export function createWaitTimerSender<W extends WaitTimerTarget>(params: {
  /** The wait timer this delivery is, when it is one. */
  waitContinuation:
    | Pick<WaitContinuation, 'correlationId' | 'attempt'>
    | undefined;
  /**
   * Whether this delivery may hold an orchestrator message the queue
   * coalesced into it (any delivery but its message's first).
   */
  mayHoldCoalescedTimer: boolean;
  /** The last hop's delay of `wait`'s timer sent at `nowMs`, in seconds. */
  secondsFor: (wait: W, nowMs: number) => number;
  /** Queues one timer message under `idempotencyKey`. */
  queue: (
    waitContinuation: WaitContinuation,
    delaySeconds: number,
    idempotencyKey: string
  ) => Promise<void>;
  /**
   * The waits this delivery sent a timer for, when the engine shares the set
   * with another sender. Default: a set of its own.
   */
  claimed?: Set<string>;
  /** Called once a timer went out, or a near-due one was already out. */
  onSent?: (wait: W, sent: { delaySeconds: number; nearDue: boolean }) => void;
}): WaitTimerSender<W> {
  const claimed = params.claimed ?? new Set<string>();

  const send = async (
    wait: W,
    options: { nearDue?: boolean } = {}
  ): Promise<void> => {
    claimed.add(wait.correlationId);
    // Untimed lock waits are woken by the World. A timed lock uses
    // one key per grid point, even on a re-arm or near-due sweep.
    if (!Number.isFinite(wait.resumeAtMs)) return;
    const lock = wait.correlationId.startsWith('lock_');
    const nowMs = Date.now();
    // The wait this timer delivery is for is still open: its timer came
    // before the wait was due and spent its key, so the re-arm takes the
    // next attempt's.
    const attempt =
      !lock && params.waitContinuation?.correlationId === wait.correlationId
        ? params.waitContinuation.attempt + 1
        : 0;
    const timer = waitTimerMessage({
      correlationId: wait.correlationId,
      resumeAtMs: wait.resumeAtMs,
      seconds: params.secondsFor(wait, nowMs),
      nowMs,
      attempt,
    });
    const nearDue =
      !lock &&
      (options.nearDue === true ||
        rearmsCoalescableTimer({
          mayHoldCoalescedTimer: params.mayHoldCoalescedTimer,
          intermediate: timer.waitContinuation.resumeAtMs !== undefined,
          attempt,
        }));
    try {
      if (nearDue) {
        const key = nearDueTimerIdempotencyKey({
          correlationId: wait.correlationId,
          resumeAtMs: wait.resumeAtMs,
          nowMs,
        });
        await sendNearDueTimerOnce(key, () =>
          params.queue(timer.waitContinuation, timer.delaySeconds, key)
        );
      } else {
        await params.queue(
          timer.waitContinuation,
          timer.delaySeconds,
          timer.idempotencyKey
        );
      }
    } catch (error) {
      claimed.delete(wait.correlationId);
      throw error;
    }
    params.onSent?.(wait, { delaySeconds: timer.delaySeconds, nearDue });
  };

  return {
    send,
    async sendAll(waits, options) {
      const unclaimed = new Map<string, W>();
      for (const wait of waits) {
        const id = wait.correlationId;
        if (!claimed.has(id) && !unclaimed.has(id)) unclaimed.set(id, wait);
      }
      for (const id of unclaimed.keys()) claimed.add(id);
      await runBounded(
        [...unclaimed.values()].map((wait) => () => send(wait, options)),
        WAIT_TIMER_SEND_CONCURRENCY
      );
    },
    claimed: (correlationId) => claimed.has(correlationId),
    release: (correlationId) => {
      claimed.delete(correlationId);
    },
  };
}
