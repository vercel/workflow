import type { StringValue } from 'ms';
import { throwNotInWorkflowContext } from './context-errors.js';
import { WORKFLOW_LOCK } from './symbols.js';

/** Options for one `experimental_lock()` call. */
export interface LockOptions {
  /**
   * How many calls on the key may hold a slot at once. Defaults to 1, a mutex.
   * Each call is admitted against the concurrency it asks for, so use the
   * same value wherever a key is used.
   */
  concurrency?: number;
  /**
   * How long the slot is held at most: a duration string like `"10m"` or
   * `"1h"`, or milliseconds. From 1 minute to 7 days; defaults to 1 hour.
   * A slot whose lease runs out frees itself for the next waiter, so a run
   * that dies holding it can't block the key for longer than this.
   */
  lease?: StringValue | number;
}

/** A held slot under a lock, from `experimental_lock()`. */
export interface LockSlot {
  /** The lock's key. */
  readonly key: string;
  /** How many calls the key admits at once, as this call asked. */
  readonly concurrency: number;
  /**
   * Unique per key, and higher than every token handed out before it on the
   * same slot. Pass it to a resource that must never see two holders at once
   * (a database row, an upstream API), so it can refuse a stale holder: one
   * whose lease ran out, or whose run was cancelled while a step still ran.
   */
  readonly fencingToken: number;
  /** When the slot frees itself if it isn't released first. */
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
 * its lease runs out. When the key already has 100,000 calls waiting, the call
 * rejects with `LockWaitlistFullError`.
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
 * are stored as-is in the run's events, so don't put personal data in them.
 * @param options - The key's `concurrency` and the slot's `lease`. See
 * {@link LockOptions}.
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
