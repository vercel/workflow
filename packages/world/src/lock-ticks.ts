import type { LockHandoff } from './locks.js';

/**
 * Lock ticks (`WorldCapabilities.lockTicks`): one recurring wake per waiting
 * lock queue and deployment, run by the runtime on the workflow queue,
 * instead of a backstop timer per waiting call.
 *
 * When a World that declares the capability answers a lock call, it may name
 * the tick that serves the key's queue ({@link LockTickRef}): on a waiting
 * call's answer (a committed `lock_created`, or a `TooEarlyError` for a
 * claim that still waits), and on any other lock answer while the
 * deployment still has calls waiting on the queue. A waiting call that sent
 * `lockTicks: true` is then answered without a `retryAt`, and has no timer
 * of its own: handoff wakes and the tick wake it. The run sends the tick's
 * message ({@link LockTickPayload}) to its own deployment's lock tick queue
 * (`getLockTickQueueName`), which the flow route consumes, before its
 * delivery acknowledges; a failed send fails the delivery, so it is
 * retried. Each tick asks the World which waiting calls it owes a slot
 * (`WorldLocks.tick`), the runtime wakes their runs, and re-arms the tick
 * while the World names a next one. An answer with a `retryAt` (a World
 * that sets one beside the tick) keeps the call's own timer as well.
 */

/** A tick the World named in a waiting call's answer. */
export interface LockTickRef {
  /**
   * Opaque, chosen by the World. Only `[A-Za-z0-9:_-]`, so it can go into
   * queue keys as it is.
   */
  id: string;
  /** When the tick should run, epoch ms. */
  at: number;
}

/** What `WorldLocks.tick` is asked. */
export interface LockTickParams {
  id: string;
  /** The deployment the tick runs on. */
  deploymentId: string;
}

/** The World's answer to a tick. */
export interface LockTickResult {
  /** The waiting calls the tick handed a slot to: the runtime wakes them. */
  lockHandoffs: LockHandoff[];
  /** Present while the queue still has waiters: when to tick again. */
  next?: { at: number };
}

/**
 * The lock tick method of a World that declares
 * `WorldCapabilities.lockTicks` (`World.locks`).
 */
export interface WorldLocks {
  /**
   * Run a tick: the World hands free slots of the tick's queue to its
   * waiting calls and returns them, with the next tick's time while the
   * queue still has waiters. Throws a `WorkflowWorldError` with `status: 400`
   * for an id it does not accept; any other failure is transient.
   */
  tick(params: LockTickParams): Promise<LockTickResult>;
}

/**
 * The step of the tick grid. A tick is sent for a grid point, and the
 * point is part of its idempotency key, so the waiters that arm one tick
 * within the same 5 seconds send one message, and a re-arm never repeats the
 * key of a tick that is already running. Coarse enough that a burst of
 * waiters collapses onto one message, fine enough to add at most 5 s to a
 * handoff the tick finds.
 */
export const LOCK_TICK_GRID_MS = 5_000;

/**
 * How far past the clock a re-arm goes at least: a tick delivered slightly
 * before its grid point by the receiving clock must not re-arm that same
 * point, which the queue would take for the message already running.
 */
export const LOCK_TICK_REARM_MARGIN_MS = 1_000;

/** `atMs` rounded up to the tick grid. */
export function lockTickGridTime(atMs: number): number {
  return Math.ceil(atMs / LOCK_TICK_GRID_MS) * LOCK_TICK_GRID_MS;
}

/**
 * When a tick re-arms itself: the World's next time, but never before the
 * first grid point after `nowMs + LOCK_TICK_REARM_MARGIN_MS`. Taken from the
 * clock on every run, coalesced re-runs included, and never from the
 * running tick's own grid point: a later tick may already have been
 * coalesced into this delivery, and a re-arm at its point would be dropped
 * as a duplicate of it, ending the chain.
 */
export function lockTickRearmAt(nextAtMs: number, nowMs: number): number {
  return lockTickGridTime(
    Math.max(nextAtMs, nowMs + LOCK_TICK_REARM_MARGIN_MS)
  );
}

/**
 * The idempotency key of a tick's message for one grid point
 * (`QueueOptions.idempotencyKey`), and the concurrency key a World whose
 * queue has one gives every message of the tick (world-vercel:
 * `experimental_concurrencyKey`), so one delivery per tick runs at a time.
 */
export function lockTickMessageKeys(
  id: string,
  gridTime: number
): { idempotencyKey: string; concurrencyKey: string } {
  return {
    idempotencyKey: `lock-tick:${id}:${gridTime}`,
    concurrencyKey: lockTickConcurrencyKey(id),
  };
}

/** See {@link lockTickMessageKeys}. */
export function lockTickConcurrencyKey(id: string): string {
  return `lock-tick:${id}`;
}

const LOCK_TICK_ID_PATTERN = /^[A-Za-z0-9:_-]{1,256}$/;

/** Whether `value` is a tick id the runtime may put in a queue key. */
export function isLockTickId(value: unknown): value is string {
  return typeof value === 'string' && LOCK_TICK_ID_PATTERN.test(value);
}

/**
 * The {@link LockTickRef} in a World's answer, or `undefined` when it is
 * absent or malformed: a malformed tick is dropped, as if the World named
 * none.
 */
export function decodeLockTickRef(value: unknown): LockTickRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, at } = value as { id?: unknown; at?: unknown };
  if (!isLockTickId(id)) return undefined;
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) {
    return undefined;
  }
  return { id, at };
}
