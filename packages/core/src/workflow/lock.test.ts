import {
  LockConcurrencyTooHighError,
  LockFailedError,
  LockLostError,
  LockWaitlistFullError,
  ReplayDivergenceError,
} from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import {
  DEFAULT_LOCK_LEASE_MS,
  type Event,
  MAX_LOCK_KEY_BYTES,
  MAX_LOCK_LEASE_MS,
  MIN_LOCK_LEASE_MS,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { EventsConsumer } from '../events-consumer.js';
import { WorkflowSuspension } from '../global.js';
import type { LockSlot } from '../lock.js';
import type { WorkflowOrchestratorContext } from '../private.js';
import { ReplayPayloadCache } from '../replay-payload-cache.js';
import { createSeededNanoid } from '../seeded-nanoid.js';
import { createContext } from '../vm/index.js';
import { createLock } from './lock.js';

// The same fake context as `rate-limit.test.ts`.
function setupWorkflowContext(events: Event[]): WorkflowOrchestratorContext {
  const context = createContext({
    seed: 'test',
    fixedTimestamp: 1753481739458,
  });
  const ulid = monotonicFactory(() => context.globalThis.Math.random());
  const workflowStartedAt = context.globalThis.Date.now();
  const ctx: WorkflowOrchestratorContext = {
    suspensionGeneration: 0,
    runId: 'wrun_test',
    encryptionKey: undefined,
    replayPayloadCache: new ReplayPayloadCache(undefined),
    globalThis: context.globalThis,
    eventsConsumer: new EventsConsumer(events, {
      isDeliveryIdle: () => true,
      onUnconsumedEvent: (event) => {
        ctx.onWorkflowError(
          new ReplayDivergenceError(
            `Replay could not consume event: eventType=${event.eventType}, correlationId=${event.correlationId}, eventId=${event.eventId}.`,
            { eventId: event.eventId }
          )
        );
      },
      getPromiseQueue: () => Promise.resolve(),
    }),
    invocationsQueue: new Map(),
    generateUlid: () => ulid(workflowStartedAt),
    generateNanoid: createSeededNanoid(() => context.globalThis.Math.random()),
    onWorkflowError: vi.fn(),
    promiseQueue: Promise.resolve(),
    pendingDeliveries: 0,
    pendingDeliveryBarriers: new Map(),
  };
  return ctx;
}

// The first correlation id the context above draws.
const CID = 'lock_01K11TFZ62YS0YYFDQ3E8B9YCV';
const CALL = {
  key: 'stripe',
  concurrency: 1,
  leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
};
const LEASE_END = new Date('2026-01-01T01:00:00.000Z');
const HELD = {
  ...CALL,
  fencingToken: 7,
  heldAt: new Date('2026-01-01T00:00:00.000Z'),
  leaseExpiresAt: LEASE_END,
};

function event(
  eventType: string,
  eventData: Record<string, unknown>,
  index = 0
): Event {
  return {
    eventId: `evnt_${index}`,
    runId: 'wrun_123',
    eventType,
    correlationId: CID,
    eventData,
    createdAt: new Date(),
  } as Event;
}

function lockFor(events: Event[]) {
  const ctx = setupWorkflowContext(events);
  const errorReceived = withResolvers<Error>();
  ctx.onWorkflowError = errorReceived.resolve;
  return { ctx, errorReceived, lock: createLock(ctx, SPEC_VERSION_LOCKS) };
}

describe('createLock', () => {
  it('refuses a run below the single orchestrator, before drawing an id', async () => {
    const ctx = setupWorkflowContext([]);
    const lock = createLock(ctx, SPEC_VERSION_SINGLE_ORCHESTRATOR - 1);
    await expect(lock('stripe')).rejects.toThrow(/spec version 11/);
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it.each([
    ['', undefined, /non-empty/],
    [
      'k'.repeat(MAX_LOCK_KEY_BYTES + 1),
      undefined,
      new RegExp(`over the limit of ${MAX_LOCK_KEY_BYTES}`),
    ],
    ['k', { concurrency: 0 }, /concurrency/],
    ['k', { concurrency: 1.5 }, /concurrency/],
    ['k', { concurrency: Number.NaN }, /at least 1, got NaN$/],
    ['k', { concurrency: Number.POSITIVE_INFINITY }, /got Infinity$/],
    // Only an absent concurrency takes the default.
    ['k', { concurrency: null }, /at least 1, got null$/],
    // A refused value is shown only when it is a number: anything else by
    // its type, as it may come from encrypted input.
    ['k', { concurrency: '2' }, /at least 1, got a string$/],
    ['k', { concurrency: true }, /at least 1, got a boolean$/],
    ['k', { concurrency: {} }, /at least 1, got an object$/],
    ['x\ud800y', undefined, /well-formed UTF-16/],
    // The `$` namespace is reserved for Workflow SDK libraries.
    ['$sdk.internal', undefined, /reserved prefix "\$"/],
    ['$sdk.internal', { allowReservedKey: false }, /reserved prefix "\$"/],
    [
      'k',
      { concurrency: 2, priority: 5 },
      /unknown option\. The options are concurrency and lease\./,
    ],
    ['k', { lease: Number.NaN }, /invalid lease, got NaN\./],
    ['k', { lease: 1 }, /got 1 ms$/],
    ['k', { lease: MIN_LOCK_LEASE_MS - 1 }, /1 minute to 1 day/],
    ['k', { lease: MAX_LOCK_LEASE_MS + 1 }, /1 minute to 1 day/],
    ['k', { lease: '2d' }, /1 minute to 1 day/],
    ['k', { lease: 'soon' }, /invalid lease, got a string\./],
    ['k', { lease: '' }, /invalid lease, got a string\./],
    ['k', { lease: {} }, /invalid lease, got an object\./],
    ['k', { lease: null }, /invalid lease, got null\./],
    ['k', 'fast', /options object/],
  ])('refuses %o %o', async (key, options, message) => {
    const { lock, ctx } = lockFor([]);
    await expect(lock(key, options as never)).rejects.toThrow(message);
    if (options !== undefined && typeof options === 'object') {
      await expect(lock(key, options as never)).rejects.toBeInstanceOf(
        RangeError
      );
    }
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('never shows a refused value that is not a number, nor an unknown option name', async () => {
    const secret = 'sk_live_secret';
    for (const options of [
      { lease: secret },
      { lease: { token: secret } },
      { concurrency: secret },
      { concurrency: [secret] },
      { [secret]: 1 },
    ]) {
      const { lock } = lockFor([]);
      const error = await lock('k', options as never).catch((e: Error) => e);
      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).stack).not.toContain(secret);
    }
  });

  it('refuses a reserved key before drawing an id or writing anything', async () => {
    const { lock, ctx, errorReceived } = lockFor([]);
    const error = await lock('$sdk.internal').catch((e: Error) => e);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(
      'experimental_lock(): lock key "$sdk.internal" starts with the reserved prefix "$": that namespace is reserved for Workflow SDK libraries. Set { allowReservedKey: true } only if your caller is one.'
    );
    // Nothing queued, so the suspension has no lock_created to write.
    expect(ctx.invocationsQueue.size).toBe(0);
    // The next call draws the run's first id, as if the refused one was
    // never made.
    void lock('stripe');
    expect(await errorReceived.promise).toBeInstanceOf(WorkflowSuspension);
    expect([...ctx.invocationsQueue.keys()]).toEqual([CID]);
  });

  it('refuses an allowReservedKey that is not a boolean', async () => {
    const { lock, ctx } = lockFor([]);
    const error = await lock('$sdk.internal', {
      allowReservedKey: 'sk_secret',
    } as never).catch((e: Error) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toMatch(
      /allowReservedKey must be true or false, got a string$/
    );
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('queues a reserved key with allowReservedKey, carrying the opt-in', async () => {
    const { lock, ctx } = lockFor([]);
    void lock('$sdk.internal', { allowReservedKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.invocationsQueue.get(CID)).toEqual({
      type: 'lock',
      correlationId: CID,
      key: '$sdk.internal',
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
      allowReservedKey: true,
    });
    // A key that only contains `$` needs no opt-in, and sends none.
    const plain = lockFor([]);
    void plain.lock('a$b');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plain.ctx.invocationsQueue.get(CID)).not.toHaveProperty(
      'allowReservedKey'
    );
  });

  it('queues the call with its defaults, and suspends when the log holds nothing', async () => {
    const { lock, ctx, errorReceived } = lockFor([]);
    void lock('stripe');
    const error = await errorReceived.promise;
    expect(error).toBeInstanceOf(WorkflowSuspension);
    expect(ctx.invocationsQueue.get(CID)).toEqual({
      type: 'lock',
      correlationId: CID,
      key: 'stripe',
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
    });
  });

  it('takes the concurrency and a lease duration', async () => {
    const { lock, ctx } = lockFor([]);
    void lock('stripe', { concurrency: 5, lease: '10m' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.invocationsQueue.get(CID)).toMatchObject({
      concurrency: 5,
      leaseTtlMs: 600_000,
    });
  });

  it('takes the defaults for options given as undefined', async () => {
    const { lock, ctx } = lockFor([]);
    void lock('stripe', { concurrency: undefined, lease: undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.invocationsQueue.get(CID)).toMatchObject({
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
    });
  });

  it('resolves with its slot on a lock_acquired committed in place', async () => {
    const { lock, ctx } = lockFor([event('lock_acquired', HELD)]);
    const slot = await lock('stripe');
    expect(slot).toMatchObject({
      key: 'stripe',
      concurrency: 1,
      fencingToken: 7,
      leaseExpiresAt: LEASE_END,
    });
    expect(ctx.invocationsQueue.has(CID)).toBe(false);
  });

  it('waits on lock_created, then resolves on the lock_acquired that claims it', async () => {
    const { lock, ctx } = lockFor([
      event('lock_created', { ...CALL, retryAt: new Date() }, 0),
      event('lock_acquired', { ...HELD, createdSlot: 1 }, 1),
    ]);
    const slot = await lock('stripe');
    expect(slot.fencingToken).toBe(7);
    expect(ctx.invocationsQueue.has(CID)).toBe(false);
  });

  it('stays queued while only its lock_created is in the log', async () => {
    const { lock, ctx, errorReceived } = lockFor([
      event('lock_created', { ...CALL, retryAt: new Date() }),
    ]);
    void lock('stripe');
    expect(await errorReceived.promise).toBeInstanceOf(WorkflowSuspension);
    expect(ctx.invocationsQueue.get(CID)).toMatchObject({
      type: 'lock',
      hasCreatedEvent: true,
    });
  });

  it.each([
    ['waitlist_full', LockWaitlistFullError],
    // Never held: every other reason is a LockFailedError with the reason.
    ['expired', LockFailedError],
    ['reclaimed', LockFailedError],
    ['released', LockFailedError],
    ['withdrawn', LockFailedError],
    ['some_future_reason', LockFailedError],
  ])('rejects on lock_failed (%s)', async (reason, ErrorClass) => {
    const { lock } = lockFor([event('lock_failed', { ...CALL, reason })]);
    const error = await lock('stripe').catch((e) => e);
    expect(error).toBeInstanceOf(ErrorClass);
    // A lock_failed is never a LockLostError: that means held, then lost.
    expect(error).not.toBeInstanceOf(LockLostError);
    expect(error.key).toBe('stripe');
    if (ErrorClass === LockFailedError) {
      expect(error.reason).toBe(reason);
      expect(error.message).toMatch(
        new RegExp(`^Lock "stripe" failed before it was held \\(${reason}\\)`)
      );
    }
  });

  it("rejects with LockConcurrencyTooHighError, carrying the World's maximum", async () => {
    const { lock } = lockFor([
      event('lock_failed', {
        ...CALL,
        concurrency: 300,
        reason: 'concurrency_too_high',
        maxConcurrency: 256,
      }),
    ]);
    const error = await lock('stripe', { concurrency: 300 }).catch((e) => e);
    expect(error).toBeInstanceOf(LockConcurrencyTooHighError);
    expect(error).toMatchObject({
      key: 'stripe',
      concurrency: 300,
      maxConcurrency: 256,
    });
    expect(error.message).toContain(
      'Lock "stripe" asked for concurrency 300, but this World accepts at most 256'
    );
  });

  it('rejects with LockConcurrencyTooHighError when the World gives no maximum', async () => {
    const { lock } = lockFor([
      event('lock_failed', {
        ...CALL,
        concurrency: 300,
        reason: 'concurrency_too_high',
      }),
    ]);
    const error = await lock('stripe', { concurrency: 300 }).catch((e) => e);
    expect(error).toBeInstanceOf(LockConcurrencyTooHighError);
    expect(error.concurrency).toBe(300);
    expect(error.maxConcurrency).toBeUndefined();
  });

  it('rejects with LockFailedError on a reason it does not know, keeping the reason', async () => {
    const { lock } = lockFor([
      event('lock_failed', { ...CALL, reason: 'some_future_reason' }),
    ]);
    const error = await lock('stripe').catch((e) => e);
    expect(error).toBeInstanceOf(LockFailedError);
    expect(error).not.toBeInstanceOf(LockLostError);
    expect(error).toMatchObject({
      key: 'stripe',
      reason: 'some_future_reason',
    });
  });

  it('sets no maximum concurrency of its own: the World decides', async () => {
    const { lock, ctx, errorReceived } = lockFor([]);
    void lock('stripe', { concurrency: 1_000_000 });
    expect(await errorReceived.promise).toBeInstanceOf(WorkflowSuspension);
    expect(ctx.invocationsQueue.get(CID)).toMatchObject({
      type: 'lock',
      concurrency: 1_000_000,
    });
  });

  it('gives the slot back on release, and resolves on its lock_released', async () => {
    const { lock, ctx } = lockFor([
      event('lock_acquired', HELD, 0),
      event(
        'lock_released',
        { fencingToken: 7, released: true, leaseExpired: false },
        1
      ),
    ]);
    const slot = await lock('stripe');
    const released = slot.release();
    expect(ctx.invocationsQueue.get(CID)).toEqual({
      type: 'lock_release',
      correlationId: CID,
      key: 'stripe',
      fencingToken: 7,
    });
    await expect(released).resolves.toEqual({
      released: true,
      leaseExpired: false,
    });
    // Released once: calling again returns the same result, writing nothing.
    expect(slot.release()).toBe(released);
    expect(ctx.invocationsQueue.has(CID)).toBe(false);
  });

  it('reports a lease that ran out before the release', async () => {
    const { lock } = lockFor([
      event('lock_acquired', HELD, 0),
      event(
        'lock_released',
        { fencingToken: 7, released: false, leaseExpired: true },
        1
      ),
    ]);
    const slot = await lock('stripe');
    await expect(slot.release()).resolves.toEqual({
      released: false,
      leaseExpired: true,
    });
  });

  it('releases through its async disposers', async () => {
    const { lock } = lockFor([
      event('lock_acquired', HELD, 0),
      event('lock_released', { fencingToken: 7, released: true }, 1),
    ]);
    const slot = (await lock('stripe')) as LockSlot &
      Record<symbol, () => Promise<void>>;
    const dispose = slot[Symbol.for('Symbol.asyncDispose')]!;
    await dispose();
    const native = (Symbol as { asyncDispose?: symbol }).asyncDispose;
    if (native !== undefined) expect(slot[native]).toBe(dispose);
  });

  describe('the call is disposable', () => {
    type Disposable = Promise<LockSlot> & Record<symbol, () => Promise<void>>;
    const disposeOf = (call: Promise<LockSlot>) =>
      (call as Disposable)[Symbol.for('Symbol.asyncDispose')]!;

    it('has the disposer on the native symbol and the Symbol.for fallback', () => {
      const { lock } = lockFor([event('lock_acquired', HELD)]);
      const call = lock('stripe') as Disposable;
      const dispose = disposeOf(call);
      expect(dispose).toBeTypeOf('function');
      const native = (Symbol as { asyncDispose?: symbol }).asyncDispose;
      if (native !== undefined) expect(call[native]).toBe(dispose);
    });

    it('releases a held slot, once however often it is disposed', async () => {
      const { lock, ctx } = lockFor([
        event('lock_acquired', HELD, 0),
        event('lock_released', { fencingToken: 7, released: true }, 1),
      ]);
      const call = lock('stripe');
      const slot = await call;
      expect(ctx.heldLockLeases?.has(CID)).toBe(true);
      await disposeOf(call)();
      expect(ctx.heldLockLeases?.has(CID)).toBe(false);
      expect(ctx.invocationsQueue.has(CID)).toBe(false);
      // Again, through the call or the slot: the same release.
      await disposeOf(call)();
      await expect(slot.release()).resolves.toEqual({
        released: true,
        leaseExpired: false,
      });
    });

    it('gives a slot granted after it was disposed back at once, never holding it', async () => {
      const { lock, ctx } = lockFor([
        event('lock_created', { ...CALL, retryAt: new Date() }, 0),
        event('lock_acquired', { ...HELD, createdSlot: 1 }, 1),
        event('lock_released', { fencingToken: 7, released: true }, 2),
      ]);
      const call = lock('stripe');
      // Returns without waiting for the grant.
      await disposeOf(call)();
      await disposeOf(call)();
      const slot = await call;
      expect(slot.fencingToken).toBe(7);
      // Never held for the lease rule.
      expect(ctx.heldLockLeases?.has(CID) ?? false).toBe(false);
      // Already released, by the same release the slot's own uses.
      await expect(slot.release()).resolves.toEqual({
        released: true,
        leaseExpired: false,
      });
      expect(ctx.invocationsQueue.has(CID)).toBe(false);
    });

    it('queues the release of a late grant when the log has none yet', async () => {
      const { lock, ctx, errorReceived } = lockFor([
        event('lock_created', { ...CALL, retryAt: new Date() }, 0),
        event('lock_acquired', { ...HELD, createdSlot: 1 }, 1),
      ]);
      const call = lock('stripe');
      await disposeOf(call)();
      expect(await errorReceived.promise).toBeInstanceOf(WorkflowSuspension);
      expect(ctx.invocationsQueue.get(CID)).toEqual({
        type: 'lock_release',
        correlationId: CID,
        key: 'stripe',
        fencingToken: 7,
      });
      expect(ctx.heldLockLeases?.has(CID) ?? false).toBe(false);
    });

    it('does nothing after a rejection', async () => {
      const { lock, ctx } = lockFor([
        event('lock_failed', { ...CALL, reason: 'waitlist_full' }),
      ]);
      const call = lock('stripe');
      await expect(call).rejects.toBeInstanceOf(LockWaitlistFullError);
      await expect(disposeOf(call)()).resolves.toBeUndefined();
      await expect(disposeOf(call)()).resolves.toBeUndefined();
      expect(ctx.invocationsQueue.size).toBe(0);
    });

    it('handles the rejection of a call disposed of while it waited', async () => {
      const { lock } = lockFor([
        event('lock_created', { ...CALL, retryAt: new Date() }, 0),
        event('lock_failed', { ...CALL, reason: 'expired' }, 1),
      ]);
      const call = lock('stripe');
      await disposeOf(call)();
      await expect(call).rejects.toBeInstanceOf(LockFailedError);
    });

    it('does nothing for a call refused before it was made', async () => {
      const { lock, ctx } = lockFor([]);
      const call = lock('');
      await expect(call).rejects.toBeInstanceOf(RangeError);
      await expect(disposeOf(call)()).resolves.toBeUndefined();
      expect(ctx.invocationsQueue.size).toBe(0);
    });

    it('handles the rejection of a refused call disposed of without being awaited', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const { lock, ctx } = lockFor([]);
        // `await using acquiring = experimental_lock('$sdk.internal')` in a
        // block that ends without awaiting `acquiring`.
        const call = lock('$sdk.internal');
        expect(ctx.invocationsQueue.size).toBe(0);
        await expect(disposeOf(call)()).resolves.toBeUndefined();
        await expect(disposeOf(call)()).resolves.toBeUndefined();
        // Past the point where Node reports a rejection nothing handled.
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(unhandled).not.toHaveBeenCalled();
        expect(ctx.invocationsQueue.size).toBe(0);
        // A caller that awaits the call still gets the error.
        await expect(call).rejects.toBeInstanceOf(RangeError);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });
  });

  it('suspends to write the release when the log has no lock_released yet', async () => {
    const { lock, ctx, errorReceived } = lockFor([
      event('lock_acquired', HELD),
    ]);
    const slot = await lock('stripe');
    void slot.release();
    expect(await errorReceived.promise).toBeInstanceOf(WorkflowSuspension);
    expect(ctx.invocationsQueue.get(CID)).toMatchObject({
      type: 'lock_release',
    });
  });

  it('diverges on a different key', async () => {
    const { lock, errorReceived } = lockFor([
      event('lock_acquired', { ...HELD, key: 'other' }),
    ]);
    void lock('stripe');
    const error = await errorReceived.promise;
    expect(error).toBeInstanceOf(ReplayDivergenceError);
    expect(error.message).toMatch(/lock key "other"/);
  });

  it('diverges on a release of another token', async () => {
    const { lock, errorReceived } = lockFor([
      event('lock_acquired', HELD, 0),
      event('lock_released', { fencingToken: 8, released: true }, 1),
    ]);
    const slot = await lock('stripe');
    void slot.release();
    const error = await errorReceived.promise;
    expect(error).toBeInstanceOf(ReplayDivergenceError);
    expect(error.message).toMatch(/gives back token 8/);
  });

  it('diverges on an event of another kind', async () => {
    const { lock, errorReceived } = lockFor([event('wait_created', {})]);
    void lock('stripe');
    expect(await errorReceived.promise).toBeInstanceOf(ReplayDivergenceError);
  });
});
