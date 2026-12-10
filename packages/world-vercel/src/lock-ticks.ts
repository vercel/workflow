import type { LockTickResult, WorldLocks } from '@workflow/world';
import { z } from 'zod';
import { decodeLockHandoffs } from './http-core.js';
import { type APIConfig, makeRequest } from './utils.js';

/**
 * The World's answer to a tick, read leniently: a malformed handoff is
 * dropped (its waiter keeps its fallback timer), and a malformed `next`
 * reads as none, which ends the chain on this deployment; the waiters'
 * fallback timers cover it.
 */
const LockTickResponseSchema = z
  .object({
    lockHandoffs: z.unknown().optional(),
    next: z.unknown().optional(),
  })
  .transform((body): LockTickResult => {
    const lockHandoffs = decodeLockHandoffs(body.lockHandoffs) ?? [];
    const next = body.next as { at?: unknown } | undefined;
    const at = next?.at;
    return {
      lockHandoffs,
      ...(typeof at === 'number' && Number.isFinite(at) && at >= 0
        ? { next: { at } }
        : {}),
    };
  });

/**
 * `WorldLocks.tick`: `POST /api/v5/lock-ticks` with `{ id, deploymentId }`.
 * A 400 (an id the World does not accept) surfaces as a `WorkflowWorldError`
 * with `status: 400`, like any other refusal.
 */
export function createLockTick(config?: APIConfig): WorldLocks['tick'] {
  return ({ id, deploymentId }) =>
    makeRequest({
      endpoint: '/v5/lock-ticks',
      options: { method: 'POST' },
      data: { id, deploymentId },
      config,
      schema: LockTickResponseSchema,
    });
}
