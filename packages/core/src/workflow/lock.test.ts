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
  type WorldCapabilities,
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
import { LOCK_PRIORITY_UNSUPPORTED_MESSAGE } from './lock-call.js';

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

function lockFor(
  events: Event[],
  /** `null`: a World that declares no capabilities at all. */
  worldCapabilities: WorldCapabilities | null = { lockPriority: true }
) {
  const ctx = setupWorkflowContext(events);
  ctx.worldCapabilities = worldCapabilities ?? undefined;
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
      { concurrency: 2, weight: 5 },
      /unknown option\. The options are concurrency, lease and priority\./,
    ],
    // A priority is a whole number of seconds from -600 to 600.
    ['k', { priority: -601 }, /from -600 to 600, got -601$/],
    ['k', { priority: 601 }, /from -600 to 600, got 601$/],
    ['k', { priority: 1.5 }, /from -600 to 600, got 1\.5$/],
    ['k', { priority: Number.NaN }, /from -600 to 600, got NaN$/],
    ['k', { priority: '5' }, /from -600 to 600, got a string$/],
    ['k', { priority: null }, /from -600 to 600, got null$/],
    ['k', { priority: {} }, /from -600 to 600, got an object$/],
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

  it.each([
    -600, -1, 1, 600,
  ])('queues a priority of %d, carrying it', async (priority) => {
    const { lock, ctx } = lockFor([]);
    void lock('stripe', { priority });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.invocationsQueue.get(CID)).toEqual({
      type: 'lock',
      correlationId: CID,
      key: 'stripe',
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
      priority,
    });
  });

  it.each([
    0,
    -0,
    undefined,
  ])('sends no priority for %o, the default', async (priority) => {
    // Not even on a World that can't order by priority: 0 is the default.
    const { lock, ctx } = lockFor([], {});
    void lock('stripe', { priority });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.invocationsQueue.get(CID)).not.toHaveProperty('priority');
  });

  it('refuses a priority on a World without capabilities.lockPriority, before drawing an id', async () => {
    for (const capabilities of [{}, { lockPriority: false }, null]) {
      const { lock, ctx, errorReceived } = lockFor([], capabilities);
      const error = await lock('stripe', { priority: 10 }).catch(
        (e: Error) => e
      );
      expect(error).toBeInstanceOf(RangeError);
      expect((error as Error).message).toBe(LOCK_PRIORITY_UNSUPPORTED_MESSAGE);
      expect(ctx.invocationsQueue.size).toBe(0);
      // The next call draws the run's first id.
      void lock('stripe');
      expect(await errorReceived.promise).toBeInstanceOf(WorkflowSuspension);
      expect([...ctx.invocationsQueue.keys()]).toEqual([CID]);
    }
    // Junk is refused as junk first, whatever the World.
    const { lock } = lockFor([], {});
    await expect(lock('stripe', { priority: 601 })).rejects.toThrow(
      /from -600 to 600/
    );
  });

  it("resolves on events that echo the call's priority", async () => {
    const { lock } = lockFor([
      event('lock_created', { ...CALL, priority: 60 }, 0),
      event('lock_acquired', { ...HELD, priority: 60, createdSlot: 1 }, 1),
    ]);
    const slot = await lock('stripe', { priority: 60 });
    expect(slot.fencingToken).toBe(7);
  });

  it.each([
    [
      'another priority',
      { priority: 30 },
      60,
      /has priority 30, but the current call has priority 60/,
    ],
    [
      'a priority the call no longer has',
      { priority: 60 },
      undefined,
      /has priority 60, but the current call has priority 0/,
    ],
    [
      'no priority for a call that has one',
      {},
      60,
      /has priority 0, but the current call has priority 60/,
    ],
  ])('diverges on %s', async (_name, recorded, priority, message) => {
    for (const eventType of ['lock_created', 'lock_acquired', 'lock_failed']) {
      const { lock, errorReceived } = lockFor([
        event(eventType, {
          ...(eventType === 'lock_acquired' ? HELD : CALL),
          ...(eventType === 'lock_failed' && { reason: 'waitlist_full' }),
          ...recorded,
        }),
      ]);
      void lock('stripe', { priority }).catch(() => {});
      const error = await errorReceived.promise;
      expect(error).toBeInstanceOf(ReplayDivergenceError);
      expect(error.message).toMatch(message);
    }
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
