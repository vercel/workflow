/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"): orderings and endings of an abandoned call that the review
 * checked and found correct, kept as tests. All pass. They run real
 * workflows through the spec9 runtime on the append-only test World, on
 * both engines unless a test says otherwise, on a virtual clock.
 * `lock-disposable.review-failing.runtime.test.ts` holds the defects.
 */
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockRelease,
  emptyLockKeyState,
  type LockKeyState,
  lockEntryId,
  type SnapshotMetadata,
  SPEC_VERSION_LOCKS,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateWorkflowArguments } from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { __resetSnapshotLatchesForTests } from '../quickjs-delivery-shared.js';
import * as background from '../wait-until.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const ENGINES = ['node', 'quickjs'] as const;
const T0 = 1_900_000_000_000;

/** The lock store of the running test, shared with the "other runs". */
let lockStore = new Map<string, LockKeyState>();

/** What this run's and the other runs' calls were when `probe` ran. */
let probes: { runId: string; status: string }[][] = [];

registerStepFunction('rp_work', async (label: string) => `worked ${label}`);
registerStepFunction('rp_probe', async (key: string) => {
  probes.push(
    Object.values(lockStore.get(key)?.entries ?? {}).map((entry) => ({
      runId: entry.runId,
      status: entry.status,
    }))
  );
  return 'probed';
});

const header = `
  const experimental_lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("rp_work");
  const probe = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("rp_probe");`;

/**
 * The racing sleep is created before the lock call, so when both are due in
 * one delivery its \`wait_completed\` is written first and the race is lost.
 */
const sleepCreatedFirst = (afterTheBlock: string) => `${header}
  async function workflow(key) {
    const timeout = sleep("30s");
    await work("before");
    let skipped;
    {
      await using acquiring = experimental_lock(key, { lease: "1m" });
      const slot = await Promise.race([acquiring, timeout.then(() => null)]);
      skipped = slot === null;
    }
    ${afterTheBlock}
  }${registerWorkflow()}`;
const lostThenSleeps = sleepCreatedFirst(
  `await sleep("1h"); return { skipped, after: await work("after") };`
);
const lostThenReturns = sleepCreatedFirst(`return { skipped };`);

/** The documented pattern: the lock call is created before the sleep. */
const lockCreatedFirst = `${header}
  async function workflow(key) {
    let skipped;
    let held;
    {
      await using acquiring = experimental_lock(key, { lease: "1m" });
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      skipped = slot === null;
      if (slot !== null) held = await probe(key);
    }
    await sleep("1h");
    return { skipped, held, after: await work("after") };
  }${registerWorkflow()}`;

/** Gives up on one call; \`thenThrow\` ends the run with an error after it. */
const giveUpOnce = `${header}
  async function workflow(key, thenThrow) {
    let outcome;
    {
      await using acquiring = experimental_lock(key);
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      outcome = slot === null ? "skipped" : "held";
    }
    await sleep("1h");
    if (thenThrow) throw new Error("failed after giving up");
    return { outcome, after: await work("after") };
  }${registerWorkflow()}`;

/**
 * Holds \`key:x\` on a 1m lease, gives up on \`key\`, and is still asleep
 * when the lease of \`key:x\` runs out and \`key\` is granted.
 */
const heldSlotLosesItsLease = `${header}
  async function workflow(key) {
    const x = await experimental_lock(key + ":x", { lease: "1m" });
    {
      await using y = experimental_lock(key);
      await Promise.race([y, sleep("30s").then(() => null)]);
    }
    await sleep("10m");
    try {
      await work("after");
      return "no error";
    } catch (error) {
      return error.name;
    }
  }${registerWorkflow()}`;

/** A refused call in a block that awaits a step before it ends. */
const refusedCallThenAStep = `${header}
  async function workflow(key) {
    await using acquiring = experimental_lock(key);
    return await work("inside the block");
  }${registerWorkflow()}`;

/** The correct form: the slot is awaited, so the block runs under it. */
const slotAwaited = `${header}
  async function workflow(key) {
    await using slot = await experimental_lock(key);
    return await probe(key);
  }${registerWorkflow()}`;

/** Steps first (so a snapshot is due), then give up, sleep, and go on. */
const stepsThenGiveUp = `${header}
  async function workflow(key, steps) {
    for (let i = 0; i < steps; i++) await work("step " + i);
    const acquiring = experimental_lock(key, { lease: "10m" });
    let outcome;
    {
      await using abandoned = acquiring;
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      outcome = slot === null ? "skipped" : "held";
    }
    await sleep("1h");
    const after = await work("after");
    // Disposing once more, in the restored VM, does nothing.
    await acquiring[Symbol.asyncDispose]();
    return { outcome, after };
  }${registerWorkflow()}`;

/** Another run calling for `key` on the shared store: holding or queued. */
function otherRun(key: string, runId: string, store = lockStore) {
  const id = { runId, correlationId: 'lock_other' };
  const decision = decideLockAcquire(
    store.get(key) ?? emptyLockKeyState(),
    {
      ...id,
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
      wake: { workflowName: runId, deploymentId: 'dpl_other' },
    },
    Date.now()
  );
  store.set(key, decision.state);
  const entry = () =>
    store.get(key)?.entries[lockEntryId(runId, id.correlationId)];
  return {
    status: () => entry()?.status,
    /** Gives the slot back; answers the runs the World would wake. */
    release() {
      const released = decideLockRelease(
        store.get(key) ?? emptyLockKeyState(),
        id,
        entry()?.fencingToken ?? 0,
        Date.now()
      );
      store.set(key, released.state);
      return released.handoffs.map((handoff) => handoff.runId);
    },
  };
}

const eventTypes = (world: AppendOnlyWorld) =>
  world.events.map((event) => event.eventType);

/** The queue of the wake the World sends the other run `runId`. */
const wakeQueueOf = (runId: string) => `__wkf_workflow_${runId}`;

/** Delivers the earliest held message only. */
async function deliverNext(world: AppendOnlyWorld) {
  await world.runOnClock({ limit: 1 }).catch((error: Error) => {
    if (!/^still \d+ message/.test(error.message)) throw error;
  });
}

/**
 * Delivers until `done()`. The wakes the World sends the other runs are
 * dropped: this World keeps no such run.
 */
async function deliverUntil(
  world: AppendOnlyWorld,
  done: () => boolean,
  afterDelivery: () => Promise<void> = async () => {}
) {
  for (let i = 0; i < 500 && !done(); i++) {
    for (let at = world.held.length - 1; at >= 0; at--) {
      if (world.held[at]?.queueName !== ORCHESTRATOR_QUEUE) {
        world.held.splice(at, 1);
      }
    }
    if (world.held.length === 0) break;
    await deliverNext(world);
    await afterDelivery();
  }
  expect(done()).toBe(true);
}

const ended = (world: AppendOnlyWorld) => () =>
  eventsOf(world, 'run_completed').length +
    eventsOf(world, 'run_failed').length >
  0;

/**
 * Replays the committed log on a World that never saw the run: the replay
 * reaches the same result and writes no lock or step event again.
 */
async function coldReplay(world: AppendOnlyWorld, runId: string, code: string) {
  const completed = world.events.findIndex(
    (event) => event.eventType === 'run_completed'
  );
  expect(completed).toBeGreaterThan(0);
  const cold = new AppendOnlyWorld({ runSpecVersion: SPEC_VERSION_LOCKS });
  const run = await world.asWorld().runs.get(runId);
  cold.seedLog({ ...run, status: 'running' }, world.events.slice(0, completed));
  setWorld(cold.asWorld());
  await workflowEntrypoint(code)(new Request('https://example.test'));
  cold.enqueue(ORCHESTRATOR_QUEUE, { runId });
  await cold.runOnClock();
  expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
  expect(eventTypes(cold).slice(0, completed)).toEqual(
    eventTypes(world).slice(0, completed)
  );
  const written = eventTypes(cold).slice(completed);
  expect(
    written.filter(
      (type) => type.startsWith('lock_') || type.startsWith('step_')
    )
  ).toEqual([]);
  expect(written.at(-1)).toBe('run_completed');
  expect(await runResult(cold)).toEqual(await runResult(world));
}

beforeEach(() => {
  lockStore = new Map();
  probes = [];
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
});

describe.each(
  ENGINES
)('review of #6109: an abandoned lock call, orderings and endings (%s)', (engine) => {
  /**
   * The run's call waits behind a holder, with another run behind it. The
   * holder lets go and the wake is lost, so the run finds its grant in the
   * delivery of its 30s timer, where the racing sleep is due as well.
   */
  async function grantAndSleepDueTogether(code: string, key: string) {
    const holder = otherRun(key, 'wrun_holder');
    let next: ReturnType<typeof otherRun> | undefined;
    const run = await setupOrchestratorRun(
      code,
      [key],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore,
        afterCommit: (committed) => {
          if (!next && committed.some((e) => e.eventType === 'lock_created')) {
            next = otherRun(key, 'wrun_next');
          }
        },
      },
      engine
    );
    await deliverUntil(
      run.world,
      () =>
        eventsOf(run.world, 'wait_created').length > 0 &&
        eventsOf(run.world, 'lock_created').length > 0
    );
    expect(holder.release()).toEqual([run.runId]);
    return { ...run, next: () => next };
  }

  it('`wait_completed` then `lock_acquired` in one delivery: the call is abandoned, its slot released at once, and the log replays', async () => {
    const { world, runId, next } = await grantAndSleepDueTogether(
      lostThenSleeps,
      'sleep-first'
    );
    await deliverNext(world);
    // One delivery lost the race, claimed the slot and gave it back while
    // starting the 1h sleep (the engines write those last two in either
    // order).
    const written = eventTypes(world).slice(-4);
    expect(written.slice(0, 2)).toEqual(['wait_completed', 'lock_acquired']);
    expect(written.slice(2).sort()).toEqual(['lock_released', 'wait_created']);
    // The next run has the slot and is woken.
    expect(next()?.status()).toBe('granted');
    expect(world.held.map((held) => held.queueName)).toContain(
      wakeQueueOf('wrun_next')
    );

    await deliverUntil(world, ended(world));
    expect(await runResult(world)).toEqual({
      skipped: true,
      after: 'worked after',
    });
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
    await coldReplay(world, runId, lostThenSleeps);
  }, 30_000);

  it('an abandoned grant in the last delivery of the run: no release is written, the end of the run reclaims the slot and wakes the next run', async () => {
    const { world, runId, next } = await grantAndSleepDueTogether(
      lostThenReturns,
      'last-delivery'
    );
    await deliverNext(world);
    expect(eventTypes(world).slice(-3)).toEqual([
      'wait_completed',
      'lock_acquired',
      'run_completed',
    ]);
    expect(await runResult(world)).toEqual({ skipped: true });
    expect(
      Object.values(lockStore.get('last-delivery')?.entries ?? {}).filter(
        (entry) => entry.runId === runId
      )
    ).toEqual([]);
    expect(next()?.status()).toBe('granted');
    expect(world.held.map((held) => held.queueName)).toContain(
      wakeQueueOf('wrun_next')
    );
    await coldReplay(world, runId, lostThenReturns);
  }, 30_000);

  // The engines decide this race differently, each the same way on every
  // replay: a run stays on one engine.
  it('the grant and the racing sleep due in one delivery, lock call created first: one release either way, and the log replays', async () => {
    const { world, runId } = await grantAndSleepDueTogether(
      lockCreatedFirst,
      'lock-first'
    );
    await deliverUntil(world, ended(world));
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
    const result = (await runResult(world)) as { skipped: boolean };
    if (result.skipped) {
      // The sleep won: the slot was given back before anything else ran.
      expect(probes).toEqual([]);
    } else {
      // The call won: the block's step ran while the run held the slot.
      expect(probes[0]).toContainEqual({ runId, status: 'held' });
    }
    expect(result).toEqual({
      skipped: engine === 'quickjs',
      held: engine === 'quickjs' ? undefined : 'probed',
      after: 'worked after',
    });
    await coldReplay(world, runId, lockCreatedFirst);
  }, 30_000);

  it('a delivery that dies between the claim and the release of an abandoned slot: the redelivery writes the release, once', async () => {
    const key = 'crash';
    const holder = otherRun(key, 'wrun_holder');
    let lost = 0;
    const { world, runId } = await setupOrchestratorRun(
      giveUpOnce,
      [key, false],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore,
        beforeCreate: (data) => {
          if (data.eventType === 'lock_released' && lost++ === 0) {
            throw new Error('injected: the lock_released write is lost');
          }
        },
      },
      engine
    );
    await deliverUntil(world, () => eventsOf(world, 'wait_created').length > 1);
    expect(holder.release()).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });

    // The delivery claims, then fails on the release write.
    await expect(world.runOnClock({ limit: 1 })).rejects.toThrow(
      'the lock_released write is lost'
    );
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);

    await deliverUntil(world, ended(world));
    expect(lost).toBe(2);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
    expect(await runResult(world)).toEqual({
      outcome: 'skipped',
      after: 'worked after',
    });
    await coldReplay(world, runId, giveUpOnce);
  }, 30_000);

  it('the run throws after giving up, with the grant not yet claimed: it fails with its own error and the key is free', async () => {
    const key = 'throws';
    const holder = otherRun(key, 'wrun_holder');
    const { world, runId } = await setupOrchestratorRun(
      giveUpOnce,
      [key, true],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore },
      engine
    );
    await deliverUntil(world, () => eventsOf(world, 'wait_created').length > 1);
    // Granted, and the wake is lost.
    expect(holder.release()).toEqual([runId]);
    await deliverUntil(world, ended(world));
    const [failed] = eventsOf(world, 'run_failed');
    expect(dataOf(failed)?.errorCode).toBe('USER_ERROR');
    expect(
      new TextDecoder().decode(dataOf(failed)?.error as Uint8Array)
    ).toContain('failed after giving up');
    expect(lockStore.get(key)?.entries ?? {}).toEqual({});
  }, 30_000);

  it('an abandoned grant is released though another slot of the run lost its lease, and `LockLostError` names only the slot the run held', async () => {
    const key = 'lease';
    const holder = otherRun(key, 'wrun_holder');
    const { world, runId } = await setupOrchestratorRun(
      heldSlotLosesItsLease,
      [key],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore },
      engine
    );
    await deliverUntil(world, () => eventsOf(world, 'wait_created').length > 1);
    // Four minutes past the lease of the slot the run holds.
    vi.setSystemTime(T0 + 5 * 60_000);
    expect(holder.release()).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    await deliverUntil(world, ended(world));

    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    const abandoned = eventsOf(world, 'lock_created')[0];
    const released = eventsOf(world, 'lock_released');
    expect(released).toHaveLength(1);
    expect(released[0]?.correlationId).toBe(abandoned?.correlationId);
    expect(dataOf(released[0])).toMatchObject({ released: true });
    expect(await runResult(world)).toBe('LockLostError');
  }, 30_000);

  it('`await using slot = await experimental_lock(key)` waits for the holder, and its block runs while the run holds the key', async () => {
    const key = 'awaited';
    const holder = otherRun(key, 'wrun_holder');
    const { world, runId } = await setupOrchestratorRun(
      slotAwaited,
      [key],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore },
      engine
    );
    await deliverNext(world);
    expect(probes).toEqual([]);
    expect(holder.release()).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    await deliverUntil(world, ended(world));
    expect(await runResult(world)).toBe('probed');
    expect(probes).toEqual([[{ runId, status: 'held' }]]);
  }, 30_000);
});

// On the node engine these two leave one `unhandledRejection` each, which
// `lock-disposable.review-failing.runtime.test.ts` shows. On QuickJS the
// rejection stays in the guest.
describe('review of #6109: a refused call in an `await using` block that awaits a step (quickjs)', () => {
  it.each([
    { refusal: 'a reserved `$` key', key: '$reserved', options: {} },
    {
      refusal: 'a `lock_failed` from the World',
      key: 'full',
      options: { refuseLock: () => ({ reason: 'waitlist_full' }) },
    },
  ])('refused by $refusal: no `unhandledRejection` reaches the process', async ({
    key,
    options,
  }) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { world } = await setupOrchestratorRun(
        refusedCallThenAStep,
        [key],
        { runSpecVersion: SPEC_VERSION_LOCKS, lockStore, ...options },
        'quickjs'
      );
      await deliverUntil(world, ended(world));
      expect(await runResult(world)).toBe('worked inside the block');
      // Past the point where Node reports a rejection nothing handled.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  }, 30_000);
});

describe('review of #6109: an abandoned lock call across a QuickJS snapshot restore', () => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    __resetSnapshotLatchesForTests();
  });

  it.each([
    'stored snapshot',
    'parked cache',
  ] as const)('a VM restored from the %s still knows the call was disposed of: the grant is released at once', async (source) => {
    if (source === 'stored snapshot') {
      vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '0');
    }
    const key = 'snapshot';
    const holder = otherRun(key, 'wrun_holder');
    const runId = 'wrun_review_snapshot';
    const world = new AppendOnlyWorld({
      runSpecVersion: SPEC_VERSION_LOCKS,
      lockStore,
    });
    world.seedRun({
      runId,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: { workflowVm: 'quickjs', snapshotThreshold: 1 },
      input: await dehydrateWorkflowArguments([key, 6], runId, undefined, []),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as WorkflowRun);

    let stored: { data: Uint8Array; metadata: SnapshotMetadata } | undefined;
    let loads = 0;
    const snapshots: NonNullable<World['experimental_snapshots']> = {
      async save(_runId, data, metadata) {
        stored = { data: new Uint8Array(data), metadata: { ...metadata } };
      },
      async load() {
        if (!stored) return null;
        loads++;
        return {
          data: new Uint8Array(stored.data),
          metadata: { ...stored.metadata },
        };
      },
      async delete() {
        stored = undefined;
      },
    };
    setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
    await workflowEntrypoint(stepsThenGiveUp)(
      new Request('https://example.test')
    );
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });

    // Snapshots are saved after the response: wait for each save.
    const saving: Promise<unknown>[] = [];
    vi.spyOn(background, 'safeWaitUntil').mockImplementation((promise) => {
      saving.push(promise.catch(() => {}));
    });
    const saved = async () => {
      while (saving.length > 0) await Promise.all(saving.splice(0));
    };

    // The race is lost, the call is disposed of, the run sleeps its hour.
    await deliverUntil(
      world,
      () => eventsOf(world, 'wait_created').length > 1,
      saved
    );
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    // The stored heap was taken after the dispose (past the racing sleep's
    // completion), so the restored VM reads the mark from the heap.
    expect(stored?.metadata.eventCount).toBeGreaterThan(
      eventTypes(world).indexOf('wait_completed')
    );
    const loadsBefore = loads;
    __resetSnapshotLatchesForTests();

    expect(holder.release()).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    await deliverUntil(
      world,
      () => eventsOf(world, 'lock_released').length > 0,
      saved
    );
    // Claimed and given back while the run still sleeps.
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    if (source === 'stored snapshot') {
      expect(loads).toBeGreaterThan(loadsBefore);
    }

    await deliverUntil(world, ended(world), saved);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(await runResult(world)).toEqual({
      outcome: 'skipped',
      after: 'worked after',
    });
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
  }, 30_000);
});
