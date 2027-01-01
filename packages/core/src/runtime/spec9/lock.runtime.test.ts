/**
 * `experimental_lock()` driven end to end by the single orchestrator on a
 * World that keeps locks: a call on a free key holds at once, a call on a
 * held key waits and claims the slot a handoff gives it (or its backstop
 * finds), a release hands the slot on and wakes the waiter's run, and a run
 * that ends holding a slot has it reclaimed.
 */
import { RUN_ERROR_CODES } from '@workflow/errors';
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockRelease,
  emptyLockKeyState,
  eventIdToSlot,
  type LockHandoff,
  type LockKeyState,
  lockEntryId,
  SPEC_VERSION_LOCKS,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { hydrateRunError } from '../../serialization.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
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
      ["k", { lease: "25h" }],
      ["k", { lease: "7d" }],
      ["x\\ud800y", undefined],
      ["k", { concurrency: null }],
      ["k", { concurrency: NaN }],
      ["k", { concurrency: 2, priority: 5 }],
      ["$sdk.internal", undefined],
      ["$sdk.internal", { allowReservedKey: false }],
    ]) {
      try {
        await lock(key, options);
        out.push("held");
      } catch (error) {
        out.push(error.name + ": " + error.message);
      }
    }
    return out;
  }${registerWorkflow()}`;

/** A reserved key with the opt-in, held and released. */
const reservedHeld = `${header}
  async function workflow() {
    const slot = await lock("$sdk.internal", { allowReservedKey: true });
    await slot.release();
    return slot.key;
  }${registerWorkflow()}`;

/** A call the World refuses: what the workflow catches. */
const refusedByWorld = `${header}
  async function workflow(key) {
    try {
      await lock(key, { concurrency: 300 });
      return "held";
    } catch (error) {
      return {
        name: error.name,
        message: error.message,
        key: error.key,
        concurrency: error.concurrency,
        maxConcurrency: error.maxConcurrency,
        reason: error.reason,
      };
    }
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
    // The release names the call's own lock_acquired by log slot.
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      fencingToken: 1,
      acquiredSlot: eventIdToSlot(acquired.eventId),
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
    // Its release names the lock_acquired it claimed, not its lock_created.
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      fencingToken: 2,
      acquiredSlot: eventIdToSlot(acquired.eventId),
    });
    expect(eventIdToSlot(acquired.eventId)).not.toBe(
      dataOf(acquired)?.createdSlot
    );
    expect((await runResult(world)) as { token: number }).toMatchObject({
      token: 2,
    });
  }, 60_000);

  it('arms the lock tick a World that runs them names, and marks its lock_created', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'ticked');
    const { world, runId } = await setupOrchestratorRun(
      holdAndRelease,
      ['ticked'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        lockTicks: { tickInMs: 7_000 },
      },
      engine
    );
    await deliverNext(world);
    expect(world.lockCreatedRequests).toEqual([
      expect.objectContaining({ key: 'ticked', lockTicks: true }),
    ]);
    // The queued answer named the tick: armed once, on this deployment's
    // lock tick queue, for the first grid point at or after the World's time.
    expect(world.lockTickSends).toEqual([
      {
        id: 'lt-ticked',
        deploymentId: 'dpl_test',
        idempotencyKey: `lock-tick:lt-ticked:${T0 + 10_000}`,
        delaySeconds: 10,
      },
    ]);
    // An answer with a `retryAt` (a World that sets one beside the tick):
    // the call's own timer is armed as before, at that time.
    expect(dataOf(eventsOf(world, 'lock_created')[0])?.retryAt).toEqual(
      expect.any(Date)
    );
    expect(lockTimers(world)).toHaveLength(1);

    // A delivery that asks while the call still waits is refused with a
    // 425 that names the tick too, and arms it again (the queue collapses
    // the duplicate).
    world.enqueue('__wkf_workflow_workflow', {
      runId,
      runSpecVersion: SPEC_VERSION_LOCKS,
    });
    await deliverNext(world);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(world.lockTickSends).toHaveLength(2);
    expect(world.lockTickSends[1]?.id).toBe('lt-ticked');

    holder.release();
    world.enqueue('__wkf_workflow_workflow', {
      runId,
      runSpecVersion: SPEC_VERSION_LOCKS,
    });
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    // The flow route ran the tick message it was sent, on this deployment.
    expect(world.lockTickRuns).toContainEqual({
      id: 'lt-ticked',
      deploymentId: 'dpl_test',
    });
  }, 60_000);

  it('sends no lockTicks and arms nothing on a World without lock ticks', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'plain');
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['plain'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await deliverNext(world);
    expect(world.lockCreatedRequests).toHaveLength(1);
    expect(world.lockCreatedRequests[0]).not.toHaveProperty('lockTicks');
    holder.release();
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(world.lockTickSends).toEqual([]);
  }, 60_000);

  // The namespace the flow route was built with is the one its trigger
  // consumes: ticks and handoff wakes go there, whatever the env says at
  // runtime; the env only applies to a route built without one.
  it.each([
    { built: 'app', env: undefined, prefix: '__app_wkf_workflow_' },
    { built: 'app', env: 'other', prefix: '__app_wkf_workflow_' },
    { built: undefined, env: 'fromenv', prefix: '__fromenv_wkf_workflow_' },
    { built: undefined, env: undefined, prefix: '__wkf_workflow_' },
  ])('sends lock ticks and handoff wakes on the route’s queue namespace (built with $built, env $env)', async ({
    built,
    env,
    prefix,
  }) => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', env);
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'spaced');
    const owed: LockHandoff[] = [];
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['spaced'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        lockTicks: { untimed: true, onTick: () => owed.splice(0) },
      },
      engine,
      built !== undefined ? { namespace: built } : undefined
    );
    await deliverNext(world);
    expect(world.lockTickSends).toHaveLength(1);
    // Another run waits behind this one, for the handoff of its release.
    otherRun(store, 'spaced', 'wrun_waiter', 'waiter');
    // A slot freed with no wake behind it: the tick hands it on.
    owed.push(...holder.release());
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(world.lockTickRuns).not.toHaveLength(0);
    const sentTo = world.queueCalls.map((call) => call.queueName);
    // The tick (armed and re-armed), the tick's wake of this run, and the
    // wake its release's handoff owes the waiter.
    expect(sentTo).toContain(`${prefix}$lock-ticks`);
    expect(sentTo).toContain(`${prefix}workflow`);
    expect(sentTo).toContain(`${prefix}waiter`);
    expect(sentTo.filter((name) => !name.startsWith(prefix))).toEqual([]);
  }, 60_000);

  /** The timers the runtime sent for lock calls. */
  const lockTimers = (world: { queueCalls: readonly { message: unknown }[] }) =>
    world.queueCalls.filter((call) =>
      (
        call.message as { waitContinuation?: { correlationId?: string } }
      ).waitContinuation?.correlationId?.startsWith('lock_')
    );

  it('waits with no timer of its own when the World answers without a retryAt, and the tick wakes it', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'untimed');
    const owed: LockHandoff[] = [];
    const { world, runId } = await setupOrchestratorRun(
      holdAndRelease,
      ['untimed'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        lockTicks: { untimed: true, onTick: () => owed.splice(0) },
      },
      engine
    );
    await deliverNext(world);
    const [created] = eventsOf(world, 'lock_created');
    expect(dataOf(created)).not.toHaveProperty('retryAt');
    expect(world.lockTickSends).toHaveLength(1);
    expect(lockTimers(world)).toEqual([]);

    // A delivery that asks while the call still waits is refused with a
    // 425 that names the tick and no retry time: the tick is armed again,
    // and still no timer.
    world.enqueue('__wkf_workflow_workflow', {
      runId,
      runSpecVersion: SPEC_VERSION_LOCKS,
    });
    await deliverNext(world);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(world.lockTickSends).toHaveLength(2);
    expect(lockTimers(world)).toEqual([]);
    // The claim is marked too, as the World reads it with the call's.
    expect(world.lockAcquiredRequests).toEqual([
      expect.objectContaining({ lockTicks: true }),
    ]);

    // A slot freed with no wake behind it: the tick hands it on.
    owed.push(...holder.release());
    await world.runOnClock();
    expect(world.lockTickRuns).not.toHaveLength(0);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(lockTimers(world)).toEqual([]);
  }, 60_000);

  it('fails the delivery when the lock tick cannot be armed, and arms it on the redelivery', async () => {
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'unarmed');
    const owed: LockHandoff[] = [];
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['unarmed'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        lockTicks: { untimed: true, failArm: 1, onTick: () => owed.splice(0) },
      },
      engine
    );
    await expect(world.runOnClock({ limit: 1 })).rejects.toThrow(
      'queue unavailable'
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('the delivery will be retried'),
      expect.objectContaining({ lockTickId: 'lt-unarmed' })
    );
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    expect(world.lockTickSends).toEqual([]);

    // The redelivery asks the World again, which names the tick again, and
    // arms it. Its call is not written twice.
    await deliverNext(world);
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    expect(world.lockTickSends).toHaveLength(1);
    expect(lockTimers(world)).toEqual([]);

    owed.push(...holder.release());
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    warn.mockRestore();
  }, 60_000);

  it('arms the tick a held lock_acquired or a lock_released names', async () => {
    const { world } = await setupOrchestratorRun(
      holdAndRelease,
      ['answered'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: new Map(),
        lockTicks: { untimed: true, everyAnswer: true },
      },
      engine
    );
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    // Held at once (a lock_acquired in place of the lock_created), then
    // released: each answer named the tick, and each was armed.
    expect(eventsOf(world, 'lock_created')).toHaveLength(0);
    expect(world.lockTickSends.map((send) => send.id)).toEqual([
      'lt-answered',
      'lt-answered',
    ]);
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

  it('holds a call with a large concurrency: the SDK sets no maximum', async () => {
    const { world } = await setupOrchestratorRun(
      holdAndRelease.replace('concurrency: 1,', 'concurrency: 1000000,'),
      ['big'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(dataOf(eventsOf(world, 'lock_acquired')[0])).toMatchObject({
      key: 'big',
      concurrency: 1_000_000,
    });
    expect(await runResult(world)).toMatchObject({ token: 1, key: 'big' });
  }, 60_000);

  it.each([
    [
      { reason: 'concurrency_too_high', maxConcurrency: 256 },
      {
        name: 'LockConcurrencyTooHighError',
        concurrency: 300,
        maxConcurrency: 256,
        message: expect.stringContaining(
          'Lock "k" asked for concurrency 300, but this World accepts at most 256'
        ),
      },
    ],
    [
      { reason: 'concurrency_too_high' },
      { name: 'LockConcurrencyTooHighError', concurrency: 300 },
    ],
    [{ reason: 'waitlist_full' }, { name: 'LockWaitlistFullError' }],
    [
      { reason: 'some_future_reason' },
      { name: 'LockFailedError', reason: 'some_future_reason' },
    ],
  ])(
    'rejects a call the World refuses with %o',
    async (refusal, expected) => {
      const { world } = await setupOrchestratorRun(
        refusedByWorld,
        ['k'],
        { runSpecVersion: SPEC_VERSION_LOCKS, refuseLock: () => refusal },
        engine
      );
      await world.runOnClock();
      expect(eventsOf(world, 'lock_failed')).toHaveLength(1);
      const result = (await runResult(world)) as Record<string, unknown>;
      expect(result).toMatchObject({ key: 'k', ...expected });
      if (!('maxConcurrency' in expected)) {
        expect(result.maxConcurrency).toBeUndefined();
      }
    },
    60_000
  );

  it('rejects bad calls in the workflow before writing anything', async () => {
    const { world } = await setupOrchestratorRun(
      refused,
      [],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual([
      expect.stringMatching(/^RangeError: .*non-empty/),
      expect.stringMatching(/^RangeError: .*at least 1, got 0$/),
      expect.stringMatching(/^RangeError: .*1 minute to 1 day/),
      expect.stringMatching(/^RangeError: .*1 minute to 1 day/),
      expect.stringMatching(/^RangeError: .*1 minute to 1 day/),
      // A lone surrogate, as `slice()` through an emoji leaves.
      expect.stringMatching(/^RangeError: .*well-formed UTF-16/),
      // Only an absent concurrency takes the default.
      expect.stringMatching(/^RangeError: .*at least 1, got null$/),
      expect.stringMatching(/^RangeError: .*at least 1, got NaN$/),
      expect.stringMatching(
        /^RangeError: .*unknown option\. The options are concurrency, lease and wait\.$/
      ),
      // The reserved namespace, without the opt-in or with it set to false.
      expect.stringMatching(/^RangeError: .*reserved prefix "\$"/),
      expect.stringMatching(/^RangeError: .*reserved prefix "\$"/),
    ]);
    expect(world.events.some((e) => e.eventType.startsWith('lock_'))).toBe(
      false
    );
  }, 60_000);

  it('sends a reserved key with its opt-in on the lock_created', async () => {
    const { world } = await setupOrchestratorRun(
      reservedHeld,
      [],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toBe('$sdk.internal');
    expect(world.lockCreatedRequests).toEqual([
      expect.objectContaining({ key: '$sdk.internal', allowReservedKey: true }),
    ]);
    // The opt-in is the request's only: the committed event does not keep it.
    expect(dataOf(eventsOf(world, 'lock_acquired')[0])).not.toHaveProperty(
      'allowReservedKey'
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

/** Wait on one key, then give it back. */
const waitsForOne = `${header}
  async function workflow(key) {
    const slot = await lock(key);
    await slot.release();
    return slot.fencingToken;
  }${registerWorkflow()}`;

/** Wait on two keys at once, then give both back. */
const waitsForTwo = `${header}
  async function workflow(a, b) {
    const slots = await Promise.all([lock(a), lock(b)]);
    for (const slot of slots) await slot.release();
    return slots.map((slot) => slot.fencingToken);
  }${registerWorkflow()}`;

/** The lock timers the queue holds, by call. */
function lockTimers(world: {
  held: { message: unknown }[];
}): Map<string, number> {
  const out = new Map<string, number>();
  for (const held of world.held) {
    const cid = (
      held.message as { waitContinuation?: { correlationId?: string } }
    ).waitContinuation?.correlationId;
    if (cid?.startsWith('lock_')) out.set(cid, (out.get(cid) ?? 0) + 1);
  }
  return out;
}

describe.each(ENGINES)('lock backstop timers (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  /**
   * Runs a run waiting on `keys` (each held by another run) for ten minutes
   * of the queue's clock, with a plain wake of the run (a step outcome's, a
   * hook's) at each of `wakesAtS`, then frees the keys and finishes it.
   * Returns the deliveries made in the ten minutes and the lock timers held
   * at every two minutes.
   */
  async function waitTenMinutes(
    code: string,
    keys: string[],
    wakesAtS: number[]
  ) {
    const store = new Map<string, LockKeyState>();
    const holders = keys.map((key, i) =>
      otherRun(store, key, `wrun_holder_${i}`, `holder_${i}`)
    );
    const { world, runId } = await setupOrchestratorRun(
      code,
      keys,
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    const t0 = Date.now();
    await deliverNext(world);
    expect(eventsOf(world, 'lock_created')).toHaveLength(keys.length);
    for (const at of wakesAtS) {
      const wake = world.enqueue(ORCHESTRATOR_QUEUE, {
        runId,
        requestedAt: new Date(),
      });
      wake.dueAtMs = t0 + at * 1000;
    }
    const start = world.deliveries.length;
    const timersAt: number[] = [];
    for (let minute = 2; minute <= 10; minute += 2) {
      const until = t0 + minute * 60_000;
      while (
        world.held.length > 0 &&
        Math.min(...world.held.map((h) => h.dueAtMs ?? 0)) <= until
      ) {
        await deliverNext(world);
      }
      vi.setSystemTime(until);
      timersAt.push(
        [...lockTimers(world).values()].reduce((sum, n) => sum + n, 0)
      );
    }
    const deliveries = world.deliveries.length - start;
    const perCall = [...lockTimers(world).values()];
    for (const holder of holders) holder.release();
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    return { deliveries, timersAt, perCall };
  }

  it('keeps one timer chain per waiting call however many wakes ask it', async () => {
    const alone = await waitTenMinutes(waitsForOne, ['one'], []);
    const woken = await waitTenMinutes(
      waitsForOne,
      ['one'],
      [10, 20, 30, 40, 50]
    );
    // One timer for the call, at every check.
    expect(alone.timersAt).toEqual([1, 1, 1, 1, 1]);
    expect(woken.timersAt).toEqual([1, 1, 1, 1, 1]);
    // A delivery per backstop (9 in ten minutes). The wakes cost a delivery
    // each and add no chain: before, each left one more (6 chains, 55).
    expect(woken.deliveries).toBeLessThanOrEqual(alone.deliveries + 5 + 1);
  }, 60_000);

  it('keeps one chain per call when a run waits on two at once', async () => {
    const alone = await waitTenMinutes(waitsForOne, ['one'], []);
    const two = await waitTenMinutes(waitsForTwo, ['a', 'b'], [10, 30]);
    // Each call's timer delivery asks the other call too: that ask arms the
    // timer the other already has. Before, the chains doubled every
    // backstop (58 timers and 254 deliveries in ten minutes).
    expect(two.timersAt).toEqual([2, 2, 2, 2, 2]);
    expect(two.perCall).toEqual([1, 1]);
    expect(two.deliveries).toBeLessThanOrEqual(2 * alone.deliveries + 2 + 1);
  }, 60_000);

  it('keeps the chain when its timer is coalesced into another delivery', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'merged');
    const { world, runId } = await setupOrchestratorRun(
      waitsForOne,
      ['merged'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await deliverNext(world);
    const [timer] = world.held;
    expect(lockTimers(world).size).toBe(1);
    // Due, but coalesced into a delivery of the run: it arrives as a plain
    // re-run, which no longer knows it was the call's timer.
    world.held.splice(world.held.indexOf(timer!), 1);
    vi.setSystemTime(timer!.dueAtMs!);
    await world.deliver({
      ...timer!,
      message: { runId, requestedAt: new Date() },
      coalescedRerun: 1,
    });
    expect([...lockTimers(world).values()]).toEqual([1]);
    holder.release();
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
  }, 60_000);
});

/**
 * Gives up waiting after 30s, but keeps the call's promise and gives the
 * slot back once it comes (the pattern the docs show for a timeout).
 */
const racesALock = `${header}
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(key) {
    const acquiring = lock(key);
    const first = await Promise.race([
      acquiring,
      sleep("30s").then(() => null),
    ]);
    if (first === null) {
      acquiring.then((slot) => slot.release());
      await sleep("1h");
      return "gave up";
    }
    await first.release();
    return "held";
  }${registerWorkflow()}`;

describe.each(ENGINES)('a lock call raced against a sleep (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  it('gives the slot back once it comes, while the run still sleeps', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'raced');
    const { world, runId } = await setupOrchestratorRun(
      racesALock,
      ['raced'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    // The call queues; the 30s sleep wins the race.
    while (eventsOf(world, 'wait_completed').length === 0) {
      await deliverNext(world);
    }
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    // The holder lets go: its write hands the slot to the raced call, and
    // its World wakes the run.
    expect(holder.release().map((h) => h.runId)).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    while (eventsOf(world, 'lock_released').length === 0) {
      await deliverNext(world);
    }
    // Claimed, and given back by the kept promise, with the run still in
    // its hour-long sleep.
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      released: true,
      leaseExpired: false,
    });
    expect(store.get('raced')!.entries).toEqual({});
    await world.runOnClock();
    expect(await runResult(world)).toBe('gave up');
  }, 60_000);
});

/** Hold a key, then sleep with it. */
const holdsAndSleeps = `${header}
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(key) {
    const slot = await lock(key);
    await sleep("1d");
    return slot.fencingToken;
  }${registerWorkflow()}`;

describe('a terminal write outside the delivery (node)', () => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  /** A run holding `key` and asleep, with another run waiting on the key. */
  async function holdingRun(key: string) {
    const store = new Map<string, LockKeyState>();
    const { world, runId } = await setupOrchestratorRun(
      holdsAndSleeps,
      [key],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      'node'
    );
    await deliverNext(world);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(otherRun(store, key, 'wrun_waiter', 'waiter').state.status).toBe(
      'queued'
    );
    const wakes = () =>
      world.queueCalls.filter((c) => c.queueName === '__wkf_workflow_waiter');
    return { world, runId, wakes };
  }

  it('wakes the waiter the max-deliveries failure handed the slot to', async () => {
    const { world, runId, wakes } = await holdingRun('capped');
    const { spec9Orchestrator } = await import('./delivery.js');
    const written = await spec9Orchestrator.writeMaxDeliveriesFailure(
      world.asWorld(),
      runId,
      {
        error: new Uint8Array(),
        errorCode: RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED,
      },
      undefined
    );
    expect(written).not.toBe('superseded');
    expect(eventsOf(world, 'run_failed')).toHaveLength(1);
    expect(wakes()).toHaveLength(1);
  }, 60_000);

  it('wakes the waiter of a max-deliveries failure on the route’s namespace', async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
    const { world, runId } = await holdingRun('capped-spaced');
    const { spec9Orchestrator } = await import('./delivery.js');
    await spec9Orchestrator.writeMaxDeliveriesFailure(
      world.asWorld(),
      runId,
      {
        error: new Uint8Array(),
        errorCode: RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED,
      },
      undefined,
      'app'
    );
    expect(
      world.queueCalls.filter(
        (c) => c.queueName === '__app_wkf_workflow_waiter'
      )
    ).toHaveLength(1);
  }, 60_000);

  it('wakes the waiter a fatal setup failure handed the slot to', async () => {
    const { world, runId, wakes } = await holdingRun('fatal');
    const { recordFatalRunError } = await import('../delivery.js');
    await recordFatalRunError({
      world: world.asWorld(),
      workflowRun: undefined,
      runId,
      workflowName: 'workflow',
      requestId: undefined,
      err: new Error('setup'),
      errorCode: RUN_ERROR_CODES.RUNTIME_ERROR,
      logMessage: 'test',
    });
    expect(eventsOf(world, 'run_failed')).toHaveLength(1);
    expect(wakes()).toHaveLength(1);
  }, 60_000);
});

registerStepFunction('lk_take_slot', async () => 'taken');

/** Cancels the run from inside its step, as `run.cancel()` mid-step does. */
let cancelMidStep: (() => Promise<void>) | undefined;
registerStepFunction('lk_cancelled_mid_step', async () => {
  await cancelMidStep?.();
  return 'done';
});

/** Hold a key across a step the run is cancelled in, then give it back. */
const releasedAfterCancel = `${header}
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lk_cancelled_mid_step");
  async function workflow(key) {
    const slot = await lock(key);
    await work();
    await slot.release();
    return "released";
  }${registerWorkflow()}`;

/** Return the slot itself. */
const returnsTheSlot = `${header}
  async function workflow(key) {
    const slot = await lock(key);
    return { slot };
  }${registerWorkflow()}`;

/** Pass the slot to a step, and report what that did. */
const passesTheSlot = `${header}
  const take = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lk_take_slot");
  async function workflow(key) {
    const slot = await lock(key);
    try {
      await take(slot);
      return "passed";
    } catch (error) {
      await slot.release();
      return error.name + ": " + error.message;
    }
  }${registerWorkflow()}`;

describe.each(ENGINES)('a lock slot leaving its run (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  it('lets a release go that comes after the run was cancelled', async () => {
    const errors = vi.spyOn(runtimeLogger, 'error');
    const warnings = vi.spyOn(runtimeLogger, 'warn');
    const infos = vi.spyOn(runtimeLogger, 'info');
    const { world, runId } = await setupOrchestratorRun(
      releasedAfterCancel,
      ['cancelled'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    cancelMidStep = async () => {
      await world.asWorld().events.create(runId, {
        eventType: 'run_cancelled',
        specVersion: SPEC_VERSION_LOCKS,
      } as never);
    };
    try {
      await world.runOnClock();
    } finally {
      cancelMidStep = undefined;
    }
    // The cancel reclaimed the slot, so the release had nothing to give back.
    expect(world.run.status).toBe('cancelled');
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    // The node engine sees the cancel when the step ends and writes no
    // release; QuickJS runs on to the release, which the World refuses.
    if (engine === 'quickjs') {
      expect(infos).toHaveBeenCalledWith(
        'experimental_lock() release came after the run ended, so its lock was already released',
        expect.objectContaining({ workflowRunId: runId })
      );
    }
    const refusedRelease = (spy: typeof errors) =>
      spy.mock.calls.some((call) =>
        JSON.stringify(call).includes('release was refused by the World')
      );
    expect(refusedRelease(errors)).toBe(false);
    expect(refusedRelease(warnings)).toBe(false);
  }, 60_000);

  it('fails the run with an error that names the slot when returned', async () => {
    const { world, runId } = await setupOrchestratorRun(
      returnsTheSlot,
      ['returned'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    const [failed] = eventsOf(world, 'run_failed');
    const error = (await hydrateRunError(
      dataOf(failed)!.error as Uint8Array,
      runId,
      undefined
    )) as Error;
    expect(error.name).toBe('SerializationError');
    expect(error.message).toContain(
      'a lock slot from experimental_lock() cannot leave its workflow run'
    );
  }, 60_000);

  it('rejects the step call with an error that names the slot', async () => {
    const { world } = await setupOrchestratorRun(
      passesTheSlot,
      ['passed'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toMatch(
      /^SerializationError: .*a lock slot from experimental_lock\(\) cannot leave its workflow run/
    );
  }, 60_000);
});

/**
 * `{ wait: false }`: tries the key once and records the outcome, then sleeps,
 * so a later delivery replays the call from its committed event and must
 * reach the same outcome.
 */
const noWait = `${header}
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(key, concurrency) {
    let outcome;
    try {
      const slot = await lock(key, { wait: false, concurrency });
      outcome = { held: slot.fencingToken };
      await slot.release();
    } catch (error) {
      outcome = { name: error.name, key: error.key, reason: error.reason };
    }
    await sleep("1s");
    return outcome;
  }${registerWorkflow()}`;

/** `await using` on a `{ wait: false }` call: a refusal binds nothing. */
const noWaitUsing = `${header}
  async function workflow(key) {
    try {
      await using slot = await lock(key, { wait: false });
      return { held: slot.fencingToken };
    } catch (error) {
      return { name: error.name, reason: error.reason };
    }
  }${registerWorkflow()}`;

describe.each(
  ENGINES
)('experimental_lock() with { wait: false } (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  /** The run's own entries left on `key`: none, if it never queued. */
  const ownEntries = (
    world: { lockKeys: Map<string, LockKeyState> },
    key: string,
    runId: string
  ) =>
    Object.values(world.lockKeys.get(key)?.entries ?? {}).filter(
      (entry) => entry.runId === runId
    );

  it('holds a free key at once, sending wait: false, and replays the same slot', async () => {
    const { world, runId } = await setupOrchestratorRun(
      noWait,
      ['free', 1],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({ held: 1 });
    expect(world.lockCreatedRequests).toEqual([
      expect.objectContaining({ key: 'free', wait: false }),
    ]);
    // A normal hold, answered in place; the request field is not kept.
    expect(eventsOf(world, 'lock_created')).toHaveLength(0);
    const [acquired] = eventsOf(world, 'lock_acquired');
    expect(dataOf(acquired)).toMatchObject({ key: 'free', fencingToken: 1 });
    expect(dataOf(acquired)).not.toHaveProperty('wait');
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
    // Replayed past the sleep without writing the call again.
    expect(world.lockCreatedRequests).toHaveLength(1);
    expect(eventsOf(world, 'wait_completed')).toHaveLength(1);
    expect(ownEntries(world, 'free', runId)).toEqual([]);
  }, 60_000);

  it('rejects with LockWaitError on a held key, queues nothing, and replays the same refusal', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'taken');
    expect(holder.state.status).toBe('held');
    const { world, runId } = await setupOrchestratorRun(
      noWait,
      ['taken', 1],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      name: 'LockWaitError',
      key: 'taken',
      reason: 'held',
    });
    const [failed] = eventsOf(world, 'lock_failed');
    expect(dataOf(failed)).toMatchObject({ key: 'taken', reason: 'held' });
    // Never queued: no waiting lock_created, no entry, no backstop or tick.
    expect(eventsOf(world, 'lock_created')).toHaveLength(0);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(ownEntries(world, 'taken', runId)).toEqual([]);
    expect(
      world.queueCalls.filter((call) =>
        (
          call.message as { waitContinuation?: { correlationId?: string } }
        ).waitContinuation?.correlationId?.startsWith('lock_')
      )
    ).toEqual([]);
    expect(world.lockTickSends).toEqual([]);
    expect(world.lockCreatedRequests).toHaveLength(1);
    expect(eventsOf(world, 'wait_completed')).toHaveLength(1);
    // The holder is untouched.
    expect(holder.release()).toEqual([]);
  }, 60_000);

  it('rejects with LockWaitError when a slot is free but another call is queued', async () => {
    const store = new Map<string, LockKeyState>();
    otherRun(store, 'line', 'wrun_holder');
    const waiter = otherRun(store, 'line', 'wrun_waiter');
    expect(waiter.state.status).toBe('queued');
    const { world, runId } = await setupOrchestratorRun(
      noWait,
      // Room for two, one held: free by its own concurrency, but a call is
      // already waiting, so a newcomer may not pass it.
      ['line', 2],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      name: 'LockWaitError',
      key: 'line',
      reason: 'held',
    });
    expect(ownEntries(world, 'line', runId)).toEqual([]);
    // The queue is as it was: one holder, one waiter.
    expect(
      Object.values(store.get('line')!.entries)
        .map((entry) => `${entry.runId}:${entry.status}`)
        .sort()
    ).toEqual(['wrun_holder:held', 'wrun_waiter:queued']);
  }, 60_000);

  it('binds nothing with await using when the key is held', async () => {
    const store = new Map<string, LockKeyState>();
    otherRun(store, 'using');
    const { world } = await setupOrchestratorRun(
      noWaitUsing,
      ['using'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      name: 'LockWaitError',
      reason: 'held',
    });
    // Nothing was held, so nothing is released.
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);
  }, 60_000);

  it('releases at the end of an await using block when admitted', async () => {
    const { world } = await setupOrchestratorRun(
      noWaitUsing,
      ['using-free'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({ held: 1 });
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
  }, 60_000);

  it('refuses wait: false on a World without lockNoWait, writing nothing', async () => {
    const gated = `${header}
      async function workflow(key) {
        try {
          await lock(key, { wait: false });
          return "held";
        } catch (error) {
          return error.name + ": " + error.message;
        }
      }${registerWorkflow()}`;
    const { world } = await setupOrchestratorRun(
      gated,
      ['gated'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockNoWait: false },
      engine
    );
    await world.runOnClock();
    // Thrown in the workflow, before an id is drawn.
    expect(await runResult(world)).toBe(
      'RangeError: experimental_lock(): the configured World does not support { wait: false }.'
    );
    expect(world.lockCreatedRequests).toEqual([]);
    expect(world.events.some((e) => e.eventType.startsWith('lock_'))).toBe(
      false
    );
  }, 60_000);
});
