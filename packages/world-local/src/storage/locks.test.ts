/**
 * `experimental_lock()` on the Local World: a `lock_created` asks its key for
 * a slot in the write's transaction and commits the decision in its place, a
 * `lock_acquired` claims a slot handed to a waiting call, a `lock_released`
 * gives one back, and a run that ends gives back every call it made.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EntityConflictError,
  LOCK_REFUSAL_CODES,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  type AnyEventRequest,
  type Event,
  type EventResult,
  eventIdToSlot,
  type LockEntry,
  lockEntryId,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_RATE_LIMITS,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseFor } from '../db/index.js';
import { createWorld } from '../index.js';
import { createStorage } from '../storage.js';
import { Store } from './store.js';

/**
 * A waitlist cap a test sets for the World's lock decisions, in place of
 * `MAX_LOCK_WAITERS`: filling the real cap (100,000 waiters) makes every
 * write on the key parse and decide over all of them, which takes a minute
 * on a loaded CI runner.
 */
const lockLimits = vi.hoisted(() => ({
  maxWaiters: undefined as number | undefined,
}));
vi.mock('@workflow/world', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@workflow/world')>();
  return {
    ...actual,
    decideLockAcquire: (
      ...[state, request, nowMs]: Parameters<typeof actual.decideLockAcquire>
    ) =>
      actual.decideLockAcquire(
        state,
        request,
        nowMs,
        lockLimits.maxWaiters ?? actual.MAX_LOCK_WAITERS
      ),
  };
});

let testDir: string;
let storage: ReturnType<typeof createStorage>;

beforeEach(async () => {
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wl-lock-'));
  storage = createStorage(testDir);
});

afterEach(async () => {
  vi.useRealTimers();
  lockLimits.maxWaiters = undefined;
  databaseFor(testDir).close();
  await fs.rm(testDir, { recursive: true, force: true });
});

const serialized = (value: unknown) =>
  ({ data: JSON.stringify(value), encoding: 'json' }) as never;

type Storage = ReturnType<typeof createStorage>;

async function createRun(
  specVersion: number = SPEC_VERSION_LOCKS,
  on: Storage = storage
) {
  const created = await on.events.create('', {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'dpl_lock',
      workflowName: 'lockWorkflow',
      input: serialized([]),
    },
  } as AnyEventRequest);
  const runId = created.event?.runId as string;
  await inBand(runId, { eventType: 'run_started', specVersion }, on);
  return runId;
}

/** An in-band write carrying the run's current fence count. */
async function inBand(
  runId: string,
  data: Record<string, unknown>,
  on: Storage = storage
) {
  const page = await on.events.list({ runId });
  return on.events.create(runId, data as AnyEventRequest, {
    inBand: true,
    expectedSeqInBand: page.snapshot?.seqInBand,
  });
}

let calls = 0;
const nextId = () => `lock_${String(++calls).padStart(26, '0')}`;

function lockCreated(
  overrides: Record<string, unknown> = {},
  correlationId = nextId()
) {
  return {
    eventType: 'lock_created',
    specVersion: SPEC_VERSION_LOCKS,
    correlationId,
    eventData: {
      key: 'db',
      concurrency: 1,
      leaseTtlMs: 60 * 60_000,
      creatorMessageId: 'msg_1',
      ...overrides,
    },
  };
}

/** The `lock_acquired` a waiting call writes once woken. */
function lockAcquired(waiting: Event, createdSlot = slotOf(waiting)) {
  return {
    eventType: 'lock_acquired',
    specVersion: SPEC_VERSION_LOCKS,
    correlationId: waiting.correlationId,
    eventData: { createdSlot },
  };
}

function lockReleased(correlationId: string, fencingToken: number) {
  return {
    eventType: 'lock_released',
    specVersion: SPEC_VERSION_LOCKS,
    correlationId,
    eventData: { fencingToken },
  };
}

const slotOf = (event: Event) => eventIdToSlot(event.eventId) as number;

function committed(result: { event?: Event }): Event {
  if (!result.event) throw new Error('no event committed');
  return result.event;
}

function tokenOf(event: Event): number {
  if (event.eventType !== 'lock_acquired') throw new Error('not held');
  return event.eventData.fencingToken!;
}

/** The refusal a write threw. */
async function refusal(write: Promise<unknown>): Promise<WorkflowWorldError> {
  const error = await write.then(
    () => {
      throw new Error('the write was accepted');
    },
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(WorkflowWorldError);
  return error as WorkflowWorldError;
}

/** A key's state as the World stores it (untagged unless `tag` is given). */
function lockState(key: string, tag?: string) {
  return new Store(databaseFor(testDir), tag).getLockState(key);
}

/** How a run's lock call ended, as the World keeps it with the run. */
function closedOf(runId: string, correlationId: string, tag?: string) {
  return new Store(databaseFor(testDir), tag).getLockCall(runId, correlationId)
    ?.closed;
}

async function complete(runId: string): Promise<EventResult> {
  return inBand(runId, {
    eventType: 'run_completed',
    specVersion: SPEC_VERSION_LOCKS,
    eventData: { output: serialized(null) },
  });
}

describe('locks on the Local World', () => {
  it('commits lock_acquired in place of a call that holds a slot at once', async () => {
    const runId = await createRun();
    const event = committed(await inBand(runId, lockCreated()));
    expect(event.eventType).toBe('lock_acquired');
    if (event.eventType !== 'lock_acquired') return;
    expect(event.eventData).toMatchObject({
      key: 'db',
      concurrency: 1,
      leaseTtlMs: 60 * 60_000,
      fencingToken: 1,
    });
    expect(event.eventData.leaseExpiresAt!.getTime()).toBe(
      event.eventData.heldAt!.getTime() + 60 * 60_000
    );
    // The request's creatorMessageId is not part of a held call.
    expect(event.eventData).not.toHaveProperty('creatorMessageId');
  });

  it('sets no maximum concurrency of its own', async () => {
    const runId = await createRun();
    for (const concurrency of [257, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const key = `big:${concurrency}`;
      const correlationId = nextId();
      const held = committed(
        await inBand(runId, lockCreated({ key, concurrency }, correlationId))
      );
      expect(held.eventType).toBe('lock_acquired');
      expect(held.eventData).toMatchObject({ key, concurrency });
      const released = committed(
        await inBand(runId, lockReleased(correlationId, tokenOf(held)))
      );
      expect(released.eventData).toMatchObject({ released: true });
    }
  });

  it('commits lock_created with retryAt for a call that has to wait', async () => {
    const runId = await createRun();
    committed(await inBand(runId, lockCreated()));
    const before = Date.now();
    const waiting = committed(await inBand(runId, lockCreated()));
    expect(waiting.eventType).toBe('lock_created');
    if (waiting.eventType !== 'lock_created') return;
    expect(waiting.eventData.retryAt!.getTime()).toBeGreaterThan(before);
    // Kept, so the creating message arms the call's backstop.
    expect(waiting.eventData.creatorMessageId).toBe('msg_1');
  });

  it('runs no lock ticks: no capability, no World.locks, no lockTick on a wait', async () => {
    // A data directory of its own: the World writes its queue key there in
    // the background, which would race this test's cleanup of `testDir`.
    const worldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wl-lock-caps-'));
    const world = createWorld({ dataDir: worldDir });
    expect(world.capabilities?.locks).toBe(true);
    expect(world.capabilities?.lockTicks).toBeUndefined();
    expect(world.locks).toBeUndefined();
    await world.close?.();
    const runId = await createRun();
    committed(await inBand(runId, lockCreated()));
    const waiting = await inBand(runId, lockCreated());
    expect(committed(waiting).eventType).toBe('lock_created');
    expect(waiting.lockTick).toBeUndefined();
  });

  it('hands a released slot to the waiters in order, and returns the handoffs', async () => {
    const a = await createRun();
    const b = await createRun();
    const c = await createRun();
    const held = committed(await inBand(a, lockCreated()));
    const first = committed(await inBand(b, lockCreated()));
    const second = committed(await inBand(c, lockCreated()));
    expect([first.eventType, second.eventType]).toEqual([
      'lock_created',
      'lock_created',
    ]);

    const released = await inBand(
      a,
      lockReleased(held.correlationId, tokenOf(held))
    );
    expect(committed(released).eventData).toEqual({
      fencingToken: 1,
      released: true,
      leaseExpired: false,
    });
    // The first waiter, not the second, with where to wake it.
    expect(released.lockHandoffs).toEqual([
      {
        runId: b,
        correlationId: first.correlationId,
        fencingToken: 2,
        deploymentId: 'dpl_lock',
        workflowName: 'lockWorkflow',
      },
    ]);

    const claimed = committed(await inBand(b, lockAcquired(first)));
    expect(claimed.eventType).toBe('lock_acquired');
    expect(claimed.eventData).toMatchObject({
      createdSlot: slotOf(first),
      key: 'db',
      concurrency: 1,
      fencingToken: 2,
    });

    const next = await inBand(
      b,
      lockReleased(claimed.correlationId, tokenOf(claimed))
    );
    expect(next.lockHandoffs).toMatchObject([
      { runId: c, correlationId: second.correlationId, fencingToken: 3 },
    ]);
    expect(tokenOf(committed(await inBand(c, lockAcquired(second))))).toBe(3);
  });

  it('refuses a lock_acquired with TooEarlyError while the call still waits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const runId = await createRun();
    committed(await inBand(runId, lockCreated()));
    const waiting = committed(await inBand(runId, lockCreated()));
    if (waiting.eventType !== 'lock_created') throw new Error('not waiting');

    const error = await refusal(inBand(runId, lockAcquired(waiting)));
    expect(error).toBeInstanceOf(TooEarlyError);
    const tooEarly = error as TooEarlyError;
    expect(tooEarly.retryAt).toBeInstanceOf(Date);
    expect(tooEarly.retryAt!.getTime()).toBeGreaterThan(Date.now());
    expect(tooEarly.retryAfter).toBe(
      Math.max(1, Math.ceil((tooEarly.retryAt!.getTime() - Date.now()) / 1000))
    );
    // Nothing was committed: the call is still the lock_created.
    const page = await storage.events.list({ runId });
    expect(page.data.at(-1)?.eventId).toBe(waiting.eventId);
  });

  it('refuses a lock_acquired whose createdSlot is not its own lock_created', async () => {
    const runId = await createRun();
    committed(await inBand(runId, lockCreated()));
    const waiting = committed(await inBand(runId, lockCreated()));
    const other = committed(await inBand(runId, lockCreated()));

    for (const createdSlot of [1, slotOf(other), 999]) {
      const error = await refusal(
        inBand(runId, lockAcquired(waiting, createdSlot))
      );
      expect(error.code).toBe(LOCK_REFUSAL_CODES.ACQUIRED_WITHOUT_CREATED);
      expect(error.status).toBe(422);
    }
    // A call the run never created.
    const unknown = await refusal(
      inBand(runId, {
        ...lockAcquired(waiting),
        correlationId: 'lock_unknown',
      })
    );
    expect(unknown.code).toBe(LOCK_REFUSAL_CODES.CALL_UNKNOWN);
    // Asked for with another key than it was created with.
    const mismatch = await refusal(
      inBand(runId, {
        ...lockAcquired(waiting),
        eventData: { createdSlot: slotOf(waiting), key: 'other' },
      })
    );
    expect(mismatch.code).toBe(LOCK_REFUSAL_CODES.REQUEST_MISMATCH);
  });

  it('refuses a lock_acquired for a call already acquired', async () => {
    const a = await createRun();
    const b = await createRun();
    const held = committed(await inBand(a, lockCreated()));
    const waiting = committed(await inBand(b, lockCreated()));
    await inBand(a, lockReleased(held.correlationId, tokenOf(held)));
    committed(await inBand(b, lockAcquired(waiting)));
    const error = await refusal(inBand(b, lockAcquired(waiting)));
    expect(error).toBeInstanceOf(EntityConflictError);
    expect(error.code).toBe('lock-already-acquired');
  });

  it('releases by token, accepts a retried release, and refuses a wrong token', async () => {
    const runId = await createRun();
    const held = committed(await inBand(runId, lockCreated()));
    const release = lockReleased(held.correlationId, tokenOf(held));

    const wrong = await refusal(
      inBand(runId, lockReleased(held.correlationId, tokenOf(held) + 1))
    );
    expect(wrong.code).toBe(LOCK_REFUSAL_CODES.NOT_HELD);
    expect(wrong.status).toBe(422);

    expect(committed(await inBand(runId, release)).eventData).toEqual({
      fencingToken: 1,
      released: true,
      leaseExpired: false,
    });
    // Its retry converges on the same answer and frees nothing more.
    expect(committed(await inBand(runId, release)).eventData).toEqual({
      fencingToken: 1,
      released: true,
      leaseExpired: false,
    });
    const unknown = await refusal(
      inBand(runId, lockReleased('lock_unknown', 1))
    );
    expect(unknown.code).toBe(LOCK_REFUSAL_CODES.CALL_UNKNOWN);
    // The key is free again.
    expect(committed(await inBand(runId, lockCreated())).eventType).toBe(
      'lock_acquired'
    );
  });

  it('reports a release after the lease ran out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const runId = await createRun();
    const held = committed(
      await inBand(runId, lockCreated({ leaseTtlMs: 60_000 }))
    );
    vi.setSystemTime(Date.now() + 60_000);
    expect(
      committed(
        await inBand(runId, lockReleased(held.correlationId, tokenOf(held)))
      ).eventData
    ).toEqual({ fencingToken: 1, released: false, leaseExpired: true });
  });

  it('answers a release long after another write expired the lease', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = await createRun();
    const b = await createRun();
    const held = committed(
      await inBand(a, lockCreated({ leaseTtlMs: 60_000 }))
    );
    // Another run's write, past the lease, closes it and takes the slot.
    vi.setSystemTime(Date.now() + 60_000);
    expect(committed(await inBand(b, lockCreated())).eventType).toBe(
      'lock_acquired'
    );
    expect(lockState('db').entries[lockEntryId(a, held.correlationId)]).toBe(
      undefined
    );
    // Weeks later, the run releases: the result kept with its run answers.
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60_000);
    expect(
      committed(
        await inBand(a, lockReleased(held.correlationId, tokenOf(held)))
      ).eventData
    ).toEqual({ fencingToken: 1, released: false, leaseExpired: true });
  });

  it('keeps a key state to its open calls, so a write costs the same however many calls came before', async () => {
    const store = new Store(databaseFor(testDir), undefined);
    // The median of `cycles` acquire + release cycles on `key`, each of a
    // fresh run, so a run's own growing log does not weigh in.
    const cycle = async (key: string, cycles: number) => {
      const times: number[] = [];
      for (let i = 0; i < cycles; i++) {
        const runId = await createRun();
        const started = performance.now();
        const held = committed(await inBand(runId, lockCreated({ key })));
        await inBand(runId, lockReleased(held.correlationId, tokenOf(held)));
        times.push(performance.now() - started);
      }
      return times.sort((x, y) => x - y)[Math.floor(cycles / 2)]!;
    };
    // 10,000 calls of other runs on `busy`, all ended, as a busy week of
    // history leaves them (written straight to the store in one
    // transaction, for speed: one commit per write takes minutes on Windows).
    const state = store.getLockState('busy');
    store.db.transact(() => {
      for (let i = 0; i < 10_000; i++) {
        state.lastToken += 1;
        store.recordLockCall(`wrun_past${i}`, 'lock_1', {
          key: 'busy',
          concurrency: 1,
          leaseTtlMs: 60 * 60_000,
        });
        store.closeLockCalls([
          {
            runId: `wrun_past${i}`,
            correlationId: 'lock_1',
            reason: 'released',
            fencingToken: state.lastToken,
            closedAtMs: Date.now(),
          },
        ]);
      }
    });
    store.setLockState('busy', state);
    await cycle('empty', 5);
    await cycle('busy', 5);
    const empty = await cycle('empty', 21);
    const busy = await cycle('busy', 21);
    console.log(
      `lock cycle: empty key ${empty.toFixed(2)} ms, after 10,000 calls ${busy.toFixed(2)} ms`
    );
    // What made a write cost more with history was the key's state carrying
    // every past call, so a write re-read and re-wrote all of them: the busy
    // key's state must be the size of an empty key's (a few more digits in
    // its token). That is deterministic; the timing below is only a loose
    // backstop, since a shared CI runner can be several times slower for
    // one batch of writes than the next, and the old cost was ~100x.
    const sizeOf = (key: string) =>
      JSON.stringify(store.getLockState(key)).length;
    expect(sizeOf('busy')).toBeLessThanOrEqual(sizeOf('empty') + 16);
    expect(busy).toBeLessThan(empty * 20 + 20);
    expect(Object.keys(store.getLockState('busy').entries)).toEqual([]);
    expect(store.getLockState('busy').lastToken).toBe(10_000 + 5 + 21);
  }, 120_000);

  it('records what each call asked for with its run', async () => {
    const runId = await createRun();
    const held = committed(await inBand(runId, lockCreated()));
    const store = new Store(databaseFor(testDir), undefined);
    expect(store.getLockCall(runId, held.correlationId)).toMatchObject({
      key: 'db',
      concurrency: 1,
      leaseTtlMs: 60 * 60_000,
    });
  });

  it('refuses a second lock_created for a call, taking no second slot', async () => {
    const runId = await createRun();
    const call = { concurrency: 2 };
    committed(await inBand(runId, lockCreated(call, 'lock_DUP')));
    await expect(inBand(runId, lockCreated(call, 'lock_DUP'))).rejects.toThrow(
      EntityConflictError
    );
    // The key's second slot is still free.
    expect(committed(await inBand(runId, lockCreated(call))).eventType).toBe(
      'lock_acquired'
    );
  });

  it('commits lock_failed in place of a call when the waitlist is full', async () => {
    const runId = await createRun();
    const held = committed(await inBand(runId, lockCreated({ key: 'full' })));
    // The waitlist filled to its cap by other runs (a small cap, so the
    // test needs no 100,000 waiters: the decision only compares the two).
    lockLimits.maxWaiters = 50;
    const store = new Store(databaseFor(testDir), undefined);
    const state = store.getLockState('full');
    for (let i = 0; i < lockLimits.maxWaiters; i++) {
      const entry: LockEntry = {
        runId: `wrun_waiter${i}`,
        correlationId: 'lock_w',
        status: 'queued',
        concurrency: 1,
        leaseTtlMs: 60 * 60_000,
        wake: {},
        seq: ++state.lastSeq,
      };
      state.entries[lockEntryId(entry.runId, entry.correlationId)] = entry;
    }
    store.setLockState('full', state);

    const failed = committed(await inBand(runId, lockCreated({ key: 'full' })));
    expect(failed.eventType).toBe('lock_failed');
    expect(failed.eventData).toMatchObject({
      key: 'full',
      reason: 'waitlist_full',
    });
    // It took no place in the queue; when its run ends, it is closed anyway
    // (a tombstone), so nothing it asked for later takes a slot.
    await complete(runId);
    expect(closedOf(runId, failed.correlationId)).toMatchObject({
      reason: 'reclaimed',
    });
    expect(closedOf(runId, held.correlationId)).toMatchObject({
      reason: 'reclaimed',
      fencingToken: 1,
    });
    const after = lockState('full');
    expect(after.entries[lockEntryId(runId, failed.correlationId)]).toBe(
      undefined
    );
    expect(after.entries[lockEntryId(runId, held.correlationId)]).toBe(
      undefined
    );
  });

  it('commits lock_failed for a waiting call whose entry ended', async () => {
    const runId = await createRun();
    committed(await inBand(runId, lockCreated()));
    const waiting = committed(await inBand(runId, lockCreated()));
    // Its call withdrawn behind its back: its entry leaves the key's state
    // and its row keeps how it ended.
    const store = new Store(databaseFor(testDir), undefined);
    const state = store.getLockState('db');
    delete state.entries[lockEntryId(runId, waiting.correlationId)];
    store.setLockState('db', state);
    store.closeLockCalls([
      {
        runId,
        correlationId: waiting.correlationId,
        reason: 'withdrawn',
        closedAtMs: Date.now(),
      },
    ]);

    const failed = committed(await inBand(runId, lockAcquired(waiting)));
    expect(failed.eventType).toBe('lock_failed');
    expect(failed.eventData).toMatchObject({
      createdSlot: slotOf(waiting),
      key: 'db',
      reason: 'withdrawn',
    });
  });

  it('reclaims a run that ends, handing its slot to a waiter of another run', async () => {
    const a = await createRun();
    const b = await createRun();
    const held = committed(await inBand(a, lockCreated()));
    // Run A also waits on another key behind B: its place is dropped too.
    committed(await inBand(b, lockCreated({ key: 'other' })));
    const queuedOnOther = committed(
      await inBand(a, lockCreated({ key: 'other' }))
    );
    const waiting = committed(await inBand(b, lockCreated()));

    const ended = await complete(a);
    expect(ended.lockHandoffs).toEqual([
      {
        runId: b,
        correlationId: waiting.correlationId,
        fencingToken: 2,
        deploymentId: 'dpl_lock',
        workflowName: 'lockWorkflow',
      },
    ]);
    expect(closedOf(a, held.correlationId)).toMatchObject({
      reason: 'reclaimed',
    });
    expect(closedOf(a, queuedOnOther.correlationId)).toMatchObject({
      reason: 'reclaimed',
    });
    expect(lockState('db').entries[lockEntryId(a, held.correlationId)]).toBe(
      undefined
    );

    expect(tokenOf(committed(await inBand(b, lockAcquired(waiting))))).toBe(2);
    // The ended run's late writes take nothing.
    await expect(inBand(a, lockAcquired(queuedOnOther))).rejects.toThrow(
      EntityConflictError
    );
    await expect(inBand(a, lockCreated())).rejects.toThrow(EntityConflictError);
  });

  it('reclaims a run cancelled out of band', async () => {
    const a = await createRun();
    const b = await createRun();
    committed(await inBand(a, lockCreated()));
    const waiting = committed(await inBand(b, lockCreated()));
    const cancelled = await storage.events.create(a, {
      eventType: 'run_cancelled',
      specVersion: SPEC_VERSION_LOCKS,
    } as AnyEventRequest);
    expect(cancelled.lockHandoffs).toMatchObject([
      { runId: b, correlationId: waiting.correlationId },
    ]);
  });

  it('refuses lock events it may not decide', async () => {
    const spec10 = await createRun(SPEC_VERSION_RATE_LIMITS);
    await expect(inBand(spec10, lockCreated())).rejects.toThrow(
      /spec version 11/
    );

    const runId = await createRun();
    await expect(
      storage.events.create(runId, lockCreated() as AnyEventRequest)
    ).rejects.toThrow(/in-band/);
    const failed = await refusal(
      inBand(runId, {
        eventType: 'lock_failed',
        specVersion: SPEC_VERSION_LOCKS,
        correlationId: 'lock_x',
        eventData: { reason: 'waitlist_full' },
      })
    );
    expect(failed.status).toBe(400);
    for (const bad of [
      { key: '' },
      { concurrency: 0 },
      { leaseTtlMs: 1_000 },
    ]) {
      const error = await refusal(inBand(runId, lockCreated(bad)));
      expect(error.status).toBe(400);
    }
    // None of those took a slot.
    expect(committed(await inBand(runId, lockCreated())).eventType).toBe(
      'lock_acquired'
    );
  });

  it('refuses a reserved $ key unless the call opts in', async () => {
    const runId = await createRun();
    const error = await refusal(
      inBand(runId, lockCreated({ key: '$sdk.internal' }))
    );
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/reserved prefix "\$"/);
    // The refused call took no slot and recorded nothing.
    expect(lockState('$sdk.internal').entries).toEqual({});
    const allowed = committed(
      await inBand(
        runId,
        lockCreated({ key: '$sdk.internal', allowReservedKey: true })
      )
    );
    expect(allowed.eventType).toBe('lock_acquired');
    // The opt-in is the request's, not part of the committed call.
    expect(allowed.eventData).not.toHaveProperty('allowReservedKey');
    // Only a leading `$` is reserved.
    expect(
      committed(await inBand(runId, lockCreated({ key: 'a$b' }))).eventType
    ).toBe('lock_acquired');
  });

  describe('priority', () => {
    it('declares capabilities.lockPriority', async () => {
      const worldDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wl-lock-priority-caps-')
      );
      const world = createWorld({ dataDir: worldDir });
      expect(world.capabilities?.lockPriority).toBe(true);
      await world.close?.();
    });

    it('accepts a priority from -600 to 600, and refuses anything else with a 400', async () => {
      const runId = await createRun();
      for (const priority of [-601, 601, 1.5, '5', null]) {
        const error = await refusal(
          inBand(runId, lockCreated({ key: 'p', priority }))
        );
        expect(error.status).toBe(400);
        expect(error.message).toMatch(
          /lock priority must be a whole number of seconds from -600 to 600/
        );
      }
      // Refused before the key is touched.
      expect(lockState('p').entries).toEqual({});
      for (const priority of [-600, 0, 600]) {
        const held = committed(
          await inBand(runId, lockCreated({ key: `p${priority}`, priority }))
        );
        expect(held.eventType).toBe('lock_acquired');
      }
    });

    it('serves a higher priority first, echoing it, and records it with the call', async () => {
      const a = await createRun();
      const b = await createRun();
      const c = await createRun();
      const held = committed(await inBand(a, lockCreated()));
      const plain = committed(await inBand(b, lockCreated({ priority: 0 })));
      const urgent = committed(await inBand(c, lockCreated({ priority: 60 })));
      expect(plain.eventData).not.toHaveProperty('priority');
      expect(urgent.eventType).toBe('lock_created');
      expect(urgent.eventData).toMatchObject({ priority: 60 });
      const store = new Store(databaseFor(testDir), undefined);
      expect(store.getLockCall(c, urgent.correlationId)).toMatchObject({
        priority: 60,
      });
      expect(store.getLockCall(b, plain.correlationId)).not.toHaveProperty(
        'priority'
      );
      const released = await inBand(
        a,
        lockReleased(held.correlationId, tokenOf(held))
      );
      expect(released.lockHandoffs).toMatchObject([
        { runId: c, correlationId: urgent.correlationId },
      ]);
      const claimed = committed(await inBand(c, lockAcquired(urgent)));
      expect(claimed.eventType).toBe('lock_acquired');
      expect(claimed.eventData).toMatchObject({ priority: 60 });
    });

    it('holds a negative priority at once on an idle key', async () => {
      const runId = await createRun();
      const held = committed(
        await inBand(runId, lockCreated({ key: 'idle', priority: -600 }))
      );
      expect(held.eventType).toBe('lock_acquired');
      expect(held.eventData).toMatchObject({ priority: -600 });
    });

    it('refuses a repeat of a call with another priority', async () => {
      const runId = await createRun();
      const store = new Store(databaseFor(testDir), undefined);
      // A call recorded with a priority, then asked for with another (or
      // none), and one recorded without, asked for with one.
      for (const [recorded, asked] of [
        [60, 0],
        [60, 30],
        [undefined, 5],
      ] as const) {
        const correlationId = nextId();
        store.recordLockCall(runId, correlationId, {
          key: 'mismatch',
          concurrency: 1,
          leaseTtlMs: 60 * 60_000,
          ...(recorded !== undefined && { priority: recorded }),
        });
        const error = await refusal(
          inBand(
            runId,
            lockCreated({ key: 'mismatch', priority: asked }, correlationId)
          )
        );
        expect(error.status).toBe(422);
        expect(error.code).toBe(LOCK_REFUSAL_CODES.REQUEST_MISMATCH);
        expect(error.message).toMatch(/another priority/);
      }
      expect(lockState('mismatch').entries).toEqual({});
      // A claim that names another priority than its lock_created's.
      committed(await inBand(runId, lockCreated({ key: 'claim' })));
      const waiting = committed(
        await inBand(runId, lockCreated({ key: 'claim', priority: 10 }))
      );
      const error = await refusal(
        inBand(runId, {
          ...lockAcquired(waiting),
          eventData: { createdSlot: slotOf(waiting), priority: 20 },
        })
      );
      expect(error.status).toBe(422);
      expect(error.code).toBe(LOCK_REFUSAL_CODES.REQUEST_MISMATCH);
    });

    it('keeps the order of a stored queue from before priorities', async () => {
      const a = await createRun();
      const held = committed(await inBand(a, lockCreated({ key: 'old' })));
      // A waiter as a release before priorities stored it: a seq, no
      // queuedAtMs, no priority.
      const store = new Store(databaseFor(testDir), undefined);
      const state = store.getLockState('old');
      const legacy: LockEntry = {
        runId: 'wrun_legacy',
        correlationId: 'lock_legacy',
        status: 'queued',
        concurrency: 1,
        leaseTtlMs: 60 * 60_000,
        wake: {},
        seq: state.lastSeq + 1,
      };
      state.lastSeq += 1;
      state.entries[lockEntryId(legacy.runId, legacy.correlationId)] = legacy;
      store.setLockState('old', state);
      // A new call, however high its priority, joined after it.
      const b = await createRun();
      const urgent = committed(
        await inBand(b, lockCreated({ key: 'old', priority: 600 }))
      );
      expect(urgent.eventType).toBe('lock_created');
      const released = await inBand(
        a,
        lockReleased(held.correlationId, tokenOf(held))
      );
      expect(released.lockHandoffs).toMatchObject([
        { runId: 'wrun_legacy', correlationId: 'lock_legacy' },
      ]);
    });
  });

  it('keeps two keys independent', async () => {
    const runId = await createRun();
    expect(committed(await inBand(runId, lockCreated())).eventType).toBe(
      'lock_acquired'
    );
    const other = committed(await inBand(runId, lockCreated({ key: 'cache' })));
    expect(other.eventType).toBe('lock_acquired');
    // Each key counts its own tokens.
    expect(tokenOf(other)).toBe(1);
    expect(committed(await inBand(runId, lockCreated())).eventType).toBe(
      'lock_created'
    );
  });

  it('keeps each tag (project and environment) to its own keys', async () => {
    const tenantA = createStorage(testDir, 'tenant-a');
    const tenantB = createStorage(testDir, 'tenant-b');
    const a = await createRun(SPEC_VERSION_LOCKS, tenantA);
    const b = await createRun(SPEC_VERSION_LOCKS, tenantB);
    const untagged = await createRun();
    for (const [runId, on] of [
      [a, tenantA],
      [b, tenantB],
      [untagged, storage],
    ] as const) {
      expect(committed(await inBand(runId, lockCreated(), on)).eventType).toBe(
        'lock_acquired'
      );
    }
    expect(committed(await inBand(a, lockCreated(), tenantA)).eventType).toBe(
      'lock_created'
    );
    expect(lockState('db', 'tenant-a').lastToken).toBe(1);
    expect(lockState('db', 'tenant-b').lastToken).toBe(1);
  });
});
