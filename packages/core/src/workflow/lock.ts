import {
  LockConcurrencyTooHighError,
  LockFailedError,
  LockWaitlistFullError,
  ReplayDivergenceError,
} from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import {
  eventIdToSlot,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { EventConsumerResult } from '../events-consumer.js';
import type {
  LockInvocationQueueItem,
  LockReleaseInvocationQueueItem,
} from '../global.js';
import type { LockOptions, LockSlot } from '../lock.js';
import {
  awaitEarlierDeliveries,
  registerDeliveryBarrier,
  scheduleWorkflowSuspension,
  type WorkflowOrchestratorContext,
} from '../private.js';
import { LOCK_SLOT_BRAND } from '../serialization/errors.js';
import { lockSpecVersionMessage, resolveLockCall } from './lock-call.js';
import { heldLockLeases, lockLeaseLost } from './lock-lease.js';

type ReleaseResult = { released: boolean; leaseExpired: boolean };

/**
 * The error a `lock_failed` rejects the call with, by its reason. A full
 * waitlist and too high a concurrency have errors of their own; every other
 * reason (`expired`, `reclaimed`, `released`, `withdrawn`, or one this SDK
 * does not know) means the call ended before it ever held a slot, and
 * rejects with a `LockFailedError` carrying the World's reason. A slot that
 * was held and then lost its lease is a `LockLostError`, which the runtime
 * throws itself (see `lock-lease.ts`), never from a World event.
 */
export function lockFailedError(
  call: { key: string; concurrency: number },
  eventData: { reason: string; maxConcurrency?: number }
): Error {
  switch (eventData.reason) {
    case 'waitlist_full':
      return new LockWaitlistFullError(call.key);
    case 'concurrency_too_high':
      return new LockConcurrencyTooHighError(
        call.key,
        call.concurrency,
        eventData.maxConcurrency
      );
    default:
      return new LockFailedError(call.key, eventData.reason);
  }
}

/**
 * `experimental_lock()` in the workflow VM. One call is one correlation id,
 * `lock_<ulid>`, and settles on the events the World committed for it:
 *
 * - `lock_acquired`: the call holds a slot. The World committed it in place
 *   of the `lock_created` (held at once), or the orchestrator wrote it to
 *   claim the slot a handoff gave it. The call resolves with its slot.
 * - `lock_created`: the call waits in the key's queue. It
 *   stays pending, and the run suspends until a slot is handed to it.
 * - `lock_failed`: the key's waitlist was full, or the call ended before it
 *   held a slot. The call rejects.
 *
 * The slot's `release()` writes `lock_released` under the same correlation
 * id, and resolves on it.
 */
export function createLock(
  ctx: WorkflowOrchestratorContext,
  runSpecVersion: number | undefined
) {
  // Ordered like a step result: resolving the call resumes a branch that may
  // draw the next id (see `sleep.ts` for the shape).
  const settleInOrder = (event: { createdAt: Date }, settle: () => void) => {
    const eventIndex = ctx.eventsConsumer.eventIndex;
    const barrier = registerDeliveryBarrier(ctx, eventIndex, 'step', {
      deliveredAt: +event.createdAt,
    });
    const earlierDelivered = awaitEarlierDeliveries(ctx, eventIndex, 'step');
    const queueAtResolution = ctx.promiseQueue;
    void queueAtResolution
      .then(() => earlierDelivered)
      .then(() => {
        barrier.markDelivered();
        settle();
      });
  };

  const diverged = (event: { eventId: string }, message: string) => {
    ctx.promiseQueue = ctx.promiseQueue.then(() => {
      ctx.onWorkflowError(
        new ReplayDivergenceError(`Replay divergence: ${message}`, {
          eventId: event.eventId,
        })
      );
    });
    return EventConsumerResult.Finished;
  };

  /** Give a held slot back: `lock_released` under the call's id. */
  const release = (
    correlationId: string,
    key: string,
    fencingToken: number,
    acquiredSlot: number | null
  ): Promise<ReleaseResult> => {
    const { promise, resolve } = withResolvers<ReleaseResult>();
    const item: LockReleaseInvocationQueueItem = {
      type: 'lock_release',
      correlationId,
      key,
      fencingToken,
      ...(acquiredSlot !== null && { acquiredSlot }),
    };
    ctx.invocationsQueue.set(correlationId, item);
    ctx.eventsConsumer.subscribe((event) => {
      if (!event) {
        scheduleWorkflowSuspension(ctx);
        return EventConsumerResult.NotConsumed;
      }
      if (event.correlationId !== correlationId) {
        return EventConsumerResult.NotConsumed;
      }
      if (event.eventType !== 'lock_released') {
        return diverged(
          event,
          `Unexpected event type for the release of lock ${correlationId} "${event.eventType}"`
        );
      }
      if (event.eventData.fencingToken !== fencingToken) {
        return diverged(
          event,
          `lock_released for ${correlationId} gives back token ${event.eventData.fencingToken}, but the call holds ${fencingToken}`
        );
      }
      ctx.invocationsQueue.delete(correlationId);
      const result = {
        released: event.eventData.released ?? true,
        leaseExpired: event.eventData.leaseExpired ?? false,
      };
      settleInOrder(event, () => resolve(result));
      return EventConsumerResult.Finished;
    });
    return promise;
  };

  const slotOf = (
    correlationId: string,
    call: { key: string; concurrency: number },
    held: {
      fencingToken: number;
      leaseExpiresAt: Date;
      /** The log slot of the call's `lock_acquired`, if its id has one. */
      acquiredSlot: number | null;
    }
  ): LockSlot => {
    let released: Promise<ReleaseResult> | undefined;
    const releaseOnce = () => {
      // Released from here on: the lease rule no longer reads this slot,
      // whether or not its lease has passed. Releasing is always allowed.
      ctx.heldLockLeases?.delete(correlationId);
      released ??= release(
        correlationId,
        call.key,
        held.fencingToken,
        held.acquiredSlot
      );
      return released;
    };
    // Branded, so a slot returned from the workflow or passed to a step
    // fails serialization with an error that names it.
    Object.defineProperty(releaseOnce, Symbol.for(LOCK_SLOT_BRAND), {
      value: true,
    });
    const slot = {
      key: call.key,
      concurrency: call.concurrency,
      fencingToken: held.fencingToken,
      leaseExpiresAt: held.leaseExpiresAt,
      release: releaseOnce,
    } as LockSlot;
    // `await using` looks the disposer up on the VM's own Symbol, and code
    // compiled for runtimes without it on `Symbol.for('Symbol.asyncDispose')`.
    const dispose = async () => {
      await releaseOnce();
    };
    const vmSymbol = ctx.globalThis.Symbol as SymbolConstructor & {
      asyncDispose?: symbol;
    };
    if (vmSymbol.asyncDispose !== undefined) {
      Object.defineProperty(slot, vmSymbol.asyncDispose, { value: dispose });
    }
    Object.defineProperty(slot, Symbol.for('Symbol.asyncDispose'), {
      value: dispose,
    });
    return slot;
  };

  return async function lockImpl(
    key: string,
    options?: LockOptions
  ): Promise<LockSlot> {
    // Only the single orchestrator drives lock calls. Whether the run is at
    // spec 11 is the World's to say when the call's `lock_created` is
    // written, as for rate limits: it refuses a lock event on a run stamped
    // below 11.
    if ((runSpecVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR) {
      throw new Error(lockSpecVersionMessage(runSpecVersion));
    }
    const call = resolveLockCall(key, options, ctx.worldCapabilities);
    // Acquiring another lock is protected work: refused once the lease of a
    // slot the run still holds has passed (see `lock-lease.ts`).
    const lost = lockLeaseLost(ctx);
    if (lost) throw lost;

    const { promise, resolve, reject } = withResolvers<LockSlot>();
    const correlationId = `lock_${ctx.generateUlid()}`;
    const item: LockInvocationQueueItem = {
      type: 'lock',
      correlationId,
      ...call,
    };
    ctx.invocationsQueue.set(correlationId, item);

    ctx.eventsConsumer.subscribe((event) => {
      // Nothing more in the log: the call is waiting for a slot, or has not
      // been written yet.
      if (!event) {
        scheduleWorkflowSuspension(ctx);
        return EventConsumerResult.NotConsumed;
      }
      if (event.correlationId !== correlationId) {
        return EventConsumerResult.NotConsumed;
      }

      if (
        (event.eventType === 'lock_created' ||
          event.eventType === 'lock_acquired' ||
          event.eventType === 'lock_failed') &&
        event.eventData?.key !== undefined
      ) {
        if (event.eventData.key !== call.key) {
          return diverged(
            event,
            `${event.eventType} for ${correlationId} is for lock key ${JSON.stringify(event.eventData.key)}, but the current call is for ${JSON.stringify(call.key)}`
          );
        }
        // An event that repeats the call repeats its priority too (only when
        // it is not 0): a replay that asks for another one diverged.
        const recordedPriority = event.eventData.priority ?? 0;
        if (recordedPriority !== (call.priority ?? 0)) {
          return diverged(
            event,
            `${event.eventType} for ${correlationId} has priority ${recordedPriority}, but the current call has priority ${call.priority ?? 0}`
          );
        }
      }

      // Queued: wait for the `lock_acquired`.
      if (event.eventType === 'lock_created') {
        item.hasCreatedEvent = true;
        return EventConsumerResult.Consumed;
      }

      if (event.eventType === 'lock_acquired') {
        const { fencingToken, leaseExpiresAt } = event.eventData;
        if (fencingToken === undefined || leaseExpiresAt === undefined) {
          return diverged(
            event,
            `lock_acquired for ${correlationId} carries no fencing token or lease`
          );
        }
        ctx.invocationsQueue.delete(correlationId);
        const slot = slotOf(correlationId, call, {
          fencingToken,
          // A Date of the workflow's own realm, so `instanceof Date` holds
          // inside the workflow as it does on the QuickJS engine.
          leaseExpiresAt: new ctx.globalThis.Date(+new Date(leaseExpiresAt)),
          acquiredSlot: eventIdToSlot(event.eventId),
        });
        settleInOrder(event, () => {
          // Held from the moment the workflow gets the slot.
          heldLockLeases(ctx).set(correlationId, {
            key: call.key,
            fencingToken,
            leaseExpiresAtMs: +new Date(leaseExpiresAt),
          });
          resolve(slot);
        });
        return EventConsumerResult.Finished;
      }

      if (event.eventType === 'lock_failed') {
        ctx.invocationsQueue.delete(correlationId);
        const { eventData } = event;
        settleInOrder(event, () => reject(lockFailedError(call, eventData)));
        return EventConsumerResult.Finished;
      }

      return diverged(
        event,
        `Unexpected event type for lock call ${correlationId} "${event.eventType}"`
      );
    });

    return promise;
  };
}
