import type { StringValue } from 'ms';
import { throwNotInWorkflowContext } from './context-errors.js';
import { WORKFLOW_LOCK } from './symbols.js';

/** Options for one `experimental_lock()` call. */
export interface LockOptions {
  /**
   * How many calls on the key may hold a slot at once. Defaults to 1, a mutex.
   * Each call is admitted against the concurrency it asks for, so use the
   * same value wherever a key is used. A whole number of at least 1; the SDK
   * sets no maximum, but a World may, and refuses a call above its own with
   * `LockConcurrencyTooHighError`.
   */
  concurrency?: number;
  /**
   * How long the slot is held at most: a duration string like `"10m"` or
   * `"1h"`, or milliseconds. From 1 minute to 1 day; defaults to 1 hour.
   * A slot whose lease runs out frees itself for the next waiter, so a run
   * that dies holding it can't block the key for longer than this. A step
   * already running then may finish, but anything else the run starts while
   * it holds the slot (a step, a step's retry, a sleep, a hook, a lock or
   * rate limit call) throws `LockLostError` instead; releasing still works.
   */
  lease?: StringValue | number;
  /**
   * Whether to wait for a slot. Defaults to `true`: a call that can't hold a
   * slot at once waits in the key's queue.
   *
   * With `false`, the call takes a slot only if one is free right now and no
   * other call is already waiting for one. Otherwise it rejects with
   * `LockWaitError` at once, and takes no slot and no place in the queue, so
   * it is safe to call again later. A slot it does take is held like any
   * other: same fencing token, lease and release.
   *
   * Only `true` and `false` are accepted; anything else throws a
   * `TypeError`. `false` throws a `RangeError` on a World that doesn't
   * support it, before anything is recorded.
   */
  wait?: boolean;
  /**
   * Allow a `key` that starts with `$`.
   *
   * **Do not set this in application code.** The `$` namespace is reserved
   * for Workflow SDK utilities and libraries, which rely on owning those keys
   * (and the slots behind them). A workflow that locks a reserved key can
   * starve those libraries' calls, or be starved by them, and may break when
   * a future SDK release starts using that key. Without this option, a `$`
   * key throws a `RangeError` before anything is recorded.
   */
  allowReservedKey?: boolean;
}

/** A held slot under a lock, from `experimental_lock()`. */
export interface LockSlot {
  /** The lock's key. */
  readonly key: string;
  /** How many calls the key admits at once, as this call asked. */
  readonly concurrency: number;
  /**
   * Unique per key, and increasing with each slot the key hands out (under
   * very heavy concurrency on one key, slots handed out close together can
   * get theirs in either order). Pass it to a
   * resource that must never see two holders at once (a database row, an
   * upstream API), so it can refuse a stale holder: one whose lease ran out,
   * or whose run was cancelled while a step still ran.
   *
   * A large number: exact as a `number`, but too large for a 32-bit integer,
   * so the resource that stores it needs a 64-bit integer column (such as
   * Postgres `bigint`).
   */
  readonly fencingToken: number;
  /**
   * When the slot frees itself if it isn't released first. From then on,
   * the run can start nothing more under the slot: it throws `LockLostError`.
   */
  readonly leaseExpiresAt: Date;
  /**
   * Give the slot back, so the next waiter gets it. Resolves once the release
   * is recorded; `leaseExpired` is `true` when the lease had already run out
   * (the slot went to the next waiter then). Calling it again returns the
   * same result. `await using` calls it at the end of the block.
   */
  release(): Promise<{ released: boolean; leaseExpired: boolean }>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Hold one of at most `concurrency` slots on a key shared by every run of the
 * project and environment, inside a workflow.
 *
 * Resolves with the slot once it is held. A call that can't hold one at once
 * waits, first come first served, without a deadline: the run suspends like
 * `sleep()` and resumes when a slot is handed to it. Give the slot back with
 * `release()`, or hold it with `await using` so it is released at the end of
 * the block. A slot a run never releases is freed when the run ends, or when
 * its lease runs out. When the key already has about 100,000 calls waiting,
 * the call rejects with `LockWaitlistFullError`; when it asks for more
 * `concurrency` than the World accepts, with `LockConcurrencyTooHighError`;
 * when it ends before it holds a slot for any other reason, with
 * `LockFailedError`. Once the slot's lease has run out while the run holds
 * it, the next step, sleep, hook, lock or rate limit call throws
 * `LockLostError`, while a step already running finishes.
 *
 * With `{ wait: false }`, the call never waits: it takes a slot only if one
 * is free right now and no other call is waiting, and otherwise rejects at
 * once with `LockWaitError` (a `LockFailedError`), holding nothing:
 *
 * ```ts
 * try {
 *   await using slot = await experimental_lock(`drain:${id}`, { wait: false });
 *   await drainWebhooks(id, slot.fencingToken);
 * } catch (error) {
 *   if (LockWaitError.is(error)) return 'held';
 *   throw error;
 * }
 * ```
 *
 * A call keeps its place in the queue even when the workflow stops waiting
 * for it, so don't `Promise.race()` it against a timeout: the call still
 * takes its slot when its turn comes, and holds it until its lease runs out
 * or its run ends. The run holds that slot like any other: once its lease
 * runs out, the run's next step, sleep, hook, lock or rate limit call throws
 * `LockLostError`, though the workflow never used the slot. To give up
 * waiting, keep the promise and give the slot back once it resolves:
 *
 * ```ts
 * const acquiring = experimental_lock('exporter');
 * const slot = await Promise.race([acquiring, sleep('1m').then(() => null)]);
 * if (slot === null) {
 *   acquiring.then((late) => late.release());
 *   return 'busy';
 * }
 * await using held = slot;
 * ```
 *
 * A slot belongs to its run: it can't be returned from the workflow or
 * passed to a step or `start()`. Pass its `fencingToken` instead.
 *
 * Experimental: needs runs created at spec version 11, the default on a World
 * that keeps locks (unless `WORKFLOW_SPEC_VERSION` selects an earlier version).
 *
 * @example
 * ```ts
 * export async function syncAccount(accountId: string) {
 *   'use workflow';
 *   await using slot = await experimental_lock(`stripe:${accountId}`, {
 *     concurrency: 1,
 *     lease: '10m',
 *   });
 *   await syncWithStripe(accountId, slot.fencingToken);
 * }
 * ```
 *
 * @param key - What is limited. From 1 character to 512 bytes (UTF-8). Keys
 * that start with `$` are reserved for Workflow SDK libraries and are refused
 * unless `allowReservedKey` is set. Keys are stored as-is in the run's events,
 * so don't put personal data in them.
 * @param options - The key's `concurrency`, the slot's `lease`, and whether
 * to `wait` for a slot. See {@link LockOptions}.
 */
export async function experimental_lock(
  key: string,
  options?: LockOptions
): Promise<LockSlot> {
  // Inside the workflow VM the implementation is stored on globalThis behind
  // a symbol, like `sleep()`'s.
  const lockFn = (globalThis as any)[WORKFLOW_LOCK];
  if (!lockFn) {
    throwNotInWorkflowContext(
      'experimental_lock()',
      'https://workflow-sdk.dev/docs/api-reference/workflow/lock',
      experimental_lock
    );
  }
  return lockFn(key, options);
}
