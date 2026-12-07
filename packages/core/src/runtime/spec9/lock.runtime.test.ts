/**
 * `experimental_lock()` driven end to end by the single orchestrator on a
 * World that keeps locks: a call on a free key holds at once, a call on a
 * held key waits and claims the slot a handoff gives it (or its backstop
 * finds), a release hands the slot on and wakes the waiter's run, and a run
 * that ends holding a slot has it reclaimed.
 */
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockRelease,
  emptyLockKeyState,
  type LockKeyState,
  lockEntryId,
  SPEC_VERSION_LOCKS,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import {
  dataOf,
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const ENGINES = ['node', 'quickjs'] as const;

const header = `const lock = globalThis[Symbol.for("WORKFLOW_LOCK")];`;

/** Hold a key, then give it back, returning the token and the release. */
const holdAndRelease = `${header}
  async function workflow(key) {
    const slot = await lock(key, { concurrency: 1, lease: "10m" });
    const released = await slot.release();
    return { token: slot.fencingToken, key: slot.key, released };
  }${registerWorkflow()}`;

/** Hold a key and release it through the slot's async disposer. */
const disposed = `${header}
  async function workflow(key) {
    const slot = await lock(key);
    await slot[Symbol.for("Symbol.asyncDispose")]();
    return slot.fencingToken;
  }${registerWorkflow()}`;

/** What the workflow sees of a held slot's lease. */
const leaseSeen = `${header}
  async function workflow(key) {
    const slot = await lock(key);
    await slot.release();
    return {
      isDate: slot.leaseExpiresAt instanceof Date,
      at: slot.leaseExpiresAt,
    };
  }${registerWorkflow()}`;

/** Hold a key and end the run without releasing it. */
const heldToTheEnd = `${header}
  async function workflow(key) {
    const slot = await lock(key);
    return slot.fencingToken;
  }${registerWorkflow()}`;

/** Two calls on one key with room for one: the second waits for the first. */
const twoInTurn = `${header}
  async function workflow(key) {
    const first = await lock(key);
    const second = lock(key);
    await first.release();
    const held = await second;
    await held.release();
    return [first.fencingToken, held.fencingToken];
  }${registerWorkflow()}`;

/** Bad calls rejected in the workflow. */
const refused = `${header}
  async function workflow() {
    const out = [];
    for (const [key, options] of [
      ["", undefined],
      ["k", { concurrency: 0 }],
      ["k", { lease: "10s" }],
      ["k", { lease: "8d" }],
    ]) {
      try {
        await lock(key, options);
        out.push("held");
      } catch (error) {
        out.push(error.name);
      }
    }
    return out;
  }${registerWorkflow()}`;

const T0 = 1_900_000_000_000;

/** Deliver the earliest held message only, leaving the rest held. */
async function deliverNext(world: {
  runOnClock(options: { limit: number }): Promise<void>;
}) {
  await world.runOnClock({ limit: 1 }).catch((error: Error) => {
    if (!/^still \d+ message/.test(error.message)) throw error;
  });
}

/** Another run, holding `key` (or waiting for it) on the shared store. */
function otherRun(
  store: Map<string, LockKeyState>,
  key: string,
  runId = 'wrun_other',
  workflowName = 'other'
) {
  const decision = decideLockAcquire(
    store.get(key) ?? emptyLockKeyState(),
    {
      runId,
      correlationId: 'lock_other',
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
      wake: { workflowName, deploymentId: 'dpl_other' },
    },
    Date.now()
  );
  store.set(key, decision.state);
  return {
    state: decision.result,
    release() {
      const entry = store.get(key)!.entries[lockEntryId(runId, 'lock_other')]!;
      const released = decideLockRelease(
        store.get(key)!,
        { runId, correlationId: 'lock_other' },
        entry.fencingToken!,
        Date.now()
      );
      store.set(key, released.state);
      return released.handoffs;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe.each(
  ENGINES
)('experimental_lock() on the single orchestrator (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  it('holds a free key at once and gives it back', async () => {
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['k1'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();

    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    // Answered in place: no lock_created in the log.
    expect(eventsOf(world, 'lock_created')).toHaveLength(0);
    const [acquired] = eventsOf(world, 'lock_acquired');
    expect(dataOf(acquired)).toMatchObject({
      key: 'k1',
      concurrency: 1,
      leaseTtlMs: 600_000,
      fencingToken: 1,
    });
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      fencingToken: 1,
      released: true,
      leaseExpired: false,
    });
    expect(await runResult(world)).toEqual({
      token: 1,
      key: 'k1',
      released: { released: true, leaseExpired: false },
    });
    // Nothing left held on the key.
    expect(world.lockKeys.get('k1')!.entries).toEqual({});
    expect([...world.lockClosed.values()].map((c) => c.reason)).toEqual([
      'released',
    ]);
  }, 60_000);

  it('gives the lease as a Date of the workflow', async () => {
    const { world } = await setupOrchestratorRun(
      leaseSeen,
      ['lease'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    const leaseExpiresAt = dataOf(eventsOf(world, 'lock_acquired')[0])
      ?.leaseExpiresAt as Date;
    // `instanceof Date` holds inside the workflow on both engines.
    expect(await runResult(world)).toEqual({
      isDate: true,
      at: leaseExpiresAt,
    });
  }, 60_000);

  it('releases through the async disposer', async () => {
    const { world } = await setupOrchestratorRun(
      disposed,
      ['k2'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toBe(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
  }, 60_000);

  it('waits for a held key, and claims the slot when the holder gives it back', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'busy');
    expect(holder.state.status).toBe('held');
    const { world, runId } = await setupOrchestratorRun(
      holdAndRelease,
      ['busy'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    // The first delivery queues the call and suspends.
    await deliverNext(world);
    const [created] = eventsOf(world, 'lock_created');
    expect(dataOf(created)?.retryAt).toEqual(expect.any(Date));
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);

    // The holder releases; its runtime wakes this run with a plain message.
    const handoffs = holder.release();
    expect(handoffs.map((h) => h.runId)).toEqual([runId]);
    world.enqueue('__wkf_workflow_workflow', {
      runId,
      runSpecVersion: SPEC_VERSION_LOCKS,
    });
    // The wake alone claims the slot, before the backstop timer is due: the
    // run's log has nothing new (the grant is the World's lock state), so
    // the delivery must not take it for a no-op.
    const readsBefore = world.listCalls.length;
    await deliverNext(world);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    // Nor does it read the log tail to find that out.
    expect(
      world.listCalls
        .slice(readsBefore)
        .filter(
          (call) =>
            (call.pagination as { sortOrder?: string } | undefined)
              ?.sortOrder === 'desc'
        )
    ).toEqual([]);
    await world.runOnClock();

    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    const [acquired] = eventsOf(world, 'lock_acquired');
    // After a wait, it names its own lock_created and holds the handed token.
    expect(dataOf(acquired)).toMatchObject({
      fencingToken: 2,
      createdSlot: expect.any(Number),
    });
    expect((await runResult(world)) as { token: number }).toMatchObject({
      token: 2,
    });
  }, 60_000);

  it('finds a slot nobody woke it for at its backstop', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'quiet');
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['quiet'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await deliverNext(world);
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    // The release's wake is lost: only the backstop timer is left.
    holder.release();
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(dataOf(eventsOf(world, 'lock_acquired')[0])?.fencingToken).toBe(2);
  }, 60_000);

  it('keeps waiting, and asks again at the retry time, while the key stays held', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'long');
    const { world, runId } = await setupOrchestratorRun(
      holdAndRelease,
      ['long'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await deliverNext(world);
    // A wake that finds the key still held: the claim is answered 425 and
    // nothing is committed.
    world.enqueue('__wkf_workflow_workflow', { runId });
    await deliverNext(world);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    holder.release();
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
  }, 60_000);

  it('wakes the run its release hands the slot to', async () => {
    const store = new Map<string, LockKeyState>();
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['handoff'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        // Another run joins the queue right after this one holds the key.
        afterCommit: (committed) => {
          if (committed.some((e) => e.eventType === 'lock_acquired')) {
            otherRun(store, 'handoff', 'wrun_waiter', 'waiter');
          }
        },
      },
      engine
    );
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    const wakes = world.queueCalls.filter(
      (call) => call.queueName === '__wkf_workflow_waiter'
    );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.message).toMatchObject({ runId: 'wrun_waiter' });
    expect(wakes[0]!.opts).toMatchObject({ deploymentId: 'dpl_other' });
    expect(
      store.get('handoff')!.entries[lockEntryId('wrun_waiter', 'lock_other')]!
        .status
    ).toBe('granted');
  }, 60_000);

  it('claims a slot its own release handed to its other call, in the same delivery', async () => {
    const { world } = await setupOrchestratorRun(
      twoInTurn,
      ['own'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(await runResult(world)).toEqual([1, 2]);
    // The second call waited, then claimed with its own lock_created's slot.
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(2);
    // Its own handoff needed no wake through the queue.
    expect(
      world.queueCalls.filter(
        (c) => (c.message as { runId?: string }).runId === 'wrun_other'
      )
    ).toHaveLength(0);
  }, 60_000);

  it('has a slot it never gave back reclaimed when the run ends', async () => {
    const store = new Map<string, LockKeyState>();
    const { world, runId } = await setupOrchestratorRun(
      heldToTheEnd,
      ['kept'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        afterCommit: (committed) => {
          if (committed.some((e) => e.eventType === 'lock_acquired')) {
            otherRun(store, 'kept', 'wrun_waiter', 'waiter');
          }
        },
      },
      engine
    );
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);
    expect(
      world.lockClosed.get(
        lockEntryId(runId, eventsOf(world, 'lock_acquired')[0]!.correlationId!)
      )?.reason
    ).toBe('reclaimed');
    // The terminal write's reclaim handed the slot on, and its waiter is woken.
    expect(
      world.queueCalls.filter((c) => c.queueName === '__wkf_workflow_waiter')
    ).toHaveLength(1);
  }, 60_000);

  it('rejects bad calls in the workflow before writing anything', async () => {
    const { world } = await setupOrchestratorRun(
      refused,
      [],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual([
      'RangeError',
      'RangeError',
      'RangeError',
      'RangeError',
    ]);
    expect(world.events.some((e) => e.eventType.startsWith('lock_'))).toBe(
      false
    );
  }, 60_000);

  it('fails the run when the World refuses lock events below spec 11', async () => {
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['k'],
      { runSpecVersion: SPEC_VERSION_LOCKS - 1 },
      engine
    );
    await world.runOnClock();
    // The World refuses the write and asks no lock for a slot; the run fails.
    expect(eventsOf(world, 'run_failed')).toHaveLength(1);
    expect(world.events.some((e) => e.eventType.startsWith('lock_'))).toBe(
      false
    );
    expect(world.lockKeys.size).toBe(0);
  }, 60_000);
});

/** Moves the (faked) clock past a waiting lock call's 65s backstop. */
registerStepFunction('lk_past_backstop', async () => {
  vi.setSystemTime(Date.now() + 70_000);
  return 'moved';
});
/** Runs long enough for a hot loop of passes to show. */
registerStepFunction('lk_slow', async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
  return 'slow';
});

/** A waiting lock call beside two inline steps, one moving the clock. */
const lockBesideInlineSteps = `${header}
  const pastBackstop = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lk_past_backstop");
  const slow = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lk_slow");
  async function workflow(key) {
    const pending = lock(key);
    const done = await Promise.all([pastBackstop(), slow()]);
    const slot = await pending;
    await slot.release();
    return done;
  }${registerWorkflow()}`;

// The QuickJS engine times a waiting lock call by the retry time the World
// last answered with already (`timerOf` in `quickjs-entrypoint.ts`).
describe('a waiting lock call whose backstop passes during an inline step (node)', () => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('waits for the retry time the World answered with, not the logged one', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'inline');
    const passes = vi.spyOn(runtimeLogger, 'debug');
    const { world } = await setupOrchestratorRun(
      lockBesideInlineSteps,
      ['inline'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      'node'
    );
    // One delivery: the call queues, both steps run inline, the first moves
    // the clock past the call's logged retry time, and the claim it makes
    // then is refused with a later one. The slow step is still running.
    await deliverNext(world);
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(eventsOf(world, 'step_completed')).toHaveLength(2);
    // A pass per settled step and per claim, not one per tick while the slow
    // step runs against the elapsed logged retry time.
    const started = passes.mock.calls.filter(
      ([message]) => message === 'Starting workflow execution'
    );
    expect(started.length).toBeLessThan(10);

    holder.release();
    await world.runOnClock();
    expect(await runResult(world)).toEqual(['moved', 'slow']);
  }, 60_000);
});
