import { LockLostError } from '@workflow/errors';
import type { WorkflowOrchestratorContext } from '../private.js';

/** A slot of `experimental_lock()` the workflow holds, as its lease rule reads it. */
export interface HeldLockLease {
  key: string;
  fencingToken: number;
  /** When the slot's lease runs out (epoch ms), from its `lock_acquired`. */
  leaseExpiresAtMs: number;
}

/**
 * The slots the workflow holds, by lock call id: from the call's resolution
 * with its slot until the workflow calls the slot's `release()` (or its
 * `await using` block ends). Created on first use.
 */
export function heldLockLeases(
  ctx: WorkflowOrchestratorContext
): Map<string, HeldLockLease> {
  ctx.heldLockLeases ??= new Map();
  return ctx.heldLockLeases;
}

/**
 * The lease rule: once the lease of a slot the run still holds has passed,
 * nothing more runs under it. A step already running may finish, but a new
 * step, a sleep, a hook (created or awaited) or another lock call throws
 * `LockLostError` at its call site instead, before it draws an id or queues
 * anything, so it writes no event. Releasing stays allowed.
 *
 * "Now" is the workflow's deterministic clock (`Date.now()` inside the
 * workflow), which moves only to the times of logged events as they reach
 * workflow code, so every replay decides the same at the same point. The
 * QuickJS engine applies the same rule in its guest (`__lockLeaseLost`).
 *
 * Returns the error to throw, naming the first expired slot in the order the
 * slots were acquired, or `undefined` when none has expired.
 */
export function lockLeaseLost(
  ctx: WorkflowOrchestratorContext
): LockLostError | undefined {
  const held = ctx.heldLockLeases;
  if (held === undefined || held.size === 0) return undefined;
  const now = ctx.now?.() ?? ctx.globalThis.Date.now();
  for (const lease of held.values()) {
    if (now >= lease.leaseExpiresAtMs) {
      // A Date of the workflow's own realm, as the slot's is.
      return new LockLostError(
        lease.key,
        lease.fencingToken,
        new ctx.globalThis.Date(lease.leaseExpiresAtMs)
      );
    }
  }
  return undefined;
}
