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
 * What `experimental_lock()` returns: the promise of the call's slot, which
 * can also be disposed, so `await using` gives the slot back on every exit
 * from the block, including one before the call was ever granted.
 *
 * It resolves and rejects as the call does. Disposing it:
 *
 * - once it has resolved, releases the slot and waits for the release, as
 *   disposing the slot does;
 * - while the call still waits, abandons the call and returns at once. The
 *   call keeps its place in the queue, and when its slot comes, the slot is
 *   given back straight away: the run never holds it, so its lease can never
 *   make the run throw `LockLostError`;
 * - once it has rejected, or when it was refused before it was made (such
 *   as for a bad key), does nothing.
 *
 * Disposing it again does nothing more. Once disposed, a rejection is
 * handled even if nothing awaited the call, so it never surfaces as an
 * unhandled rejection; awaiting the call still throws it.
 *
 * @example
 * ```ts
 * await using acquiring = experimental_lock(`sync:${accountId}`);
 * const slot = await Promise.race([acquiring, sleep('30s').then(() => null)]);
 * if (slot === null) return 'skipped'; // the slot is given back when it comes
 * await syncAccount(accountId, slot.fencingToken); // held
 * // released at the end of the block
 * ```
 */
export interface LockCall extends Promise<LockSlot> {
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
 * The returned promise is itself disposable (see {@link LockCall}). A call
 * keeps its place in the queue even when the workflow stops waiting for it,
 * as when it loses a `Promise.race()` against a timeout, and still takes its
 * slot when its turn comes. Hold the call itself with `await using`, and the
 * end of the block gives that slot back as soon as it comes, so the run never
 * holds it:
 *
 * ```ts
 * await using acquiring = experimental_lock('exporter');
 * const slot = await Promise.race([acquiring, sleep('1m').then(() => null)]);
 * if (slot === null) return 'busy';
 * await exportAll(slot.fencingToken); // held until the end of the block
 * ```
 *
 * Without that, a call the workflow stopped waiting for holds its slot like
 * any other once it comes, until its lease runs out or its run ends, and once
 * the lease runs out the run's next step, sleep, hook, lock or rate limit
 * call throws `LockLostError`, though the workflow never used the slot.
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
 * @param options - The key's `concurrency` and the slot's `lease`. See
 * {@link LockOptions}.
 * @returns The call's {@link LockCall}: a promise of its slot that can be
 * disposed.
 */
export function experimental_lock(
  key: string,
  options?: LockOptions
): LockCall {
  // Inside the workflow VM the implementation is stored on globalThis behind
  // a symbol, like `sleep()`'s.
  const lockFn = (globalThis as any)[WORKFLOW_LOCK];
  if (!lockFn) {
    // Rejects, as it always has, with a call whose disposal does nothing.
    try {
      throwNotInWorkflowContext(
        'experimental_lock()',
        'https://workflow-sdk.dev/docs/api-reference/workflow/lock',
        experimental_lock
      );
    } catch (error) {
      return rejectedLockCall(error);
    }
  }
  return lockFn(key, options);
}

/**
 * A call that rejected before it was made: disposing it does nothing, except
 * handle the rejection a block that never awaited the call leaves behind.
 */
function rejectedLockCall(error: unknown): LockCall {
  const call = Promise.reject(error) as LockCall;
  const dispose = async () => {
    call.catch(() => {});
  };
  if (typeof Symbol.asyncDispose === 'symbol') {
    Object.defineProperty(call, Symbol.asyncDispose, { value: dispose });
  }
  Object.defineProperty(call, Symbol.for('Symbol.asyncDispose'), {
    value: dispose,
  });
  return call;
}
