/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"): defects found on the PR head, one test each. EVERY TEST IN
 * THIS FILE FAILS on the PR head. Each asserts what a correct implementation
 * should do; the comment above it says what happens today. All run real
 * workflows through the spec9 runtime, as `lock-disposable.runtime.test.ts`
 * does, with no real-time waits.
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
import { registerStepFunction } from '../../private.js';
import type { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const ENGINES = ['node', 'quickjs'] as const;
const T0 = 1_900_000_000_000;

/**
 * The lock store of the running test, and what the `critical` step saw in
 * it. `critical(key, label)` stands for work that must only run while its
 * run holds `key`: it records every call on the key at the moment it runs.
 */
let lockStore = new Map<string, LockKeyState>();
let criticalRuns: {
  label: string;
  calls: { runId: string; status: string }[];
}[] = [];

registerStepFunction('rf_critical', async (key: string, label: string) => {
  criticalRuns.push({
    label,
    calls: Object.values(lockStore.get(key)?.entries ?? {}).map((entry) => ({
      runId: entry.runId,
      status: entry.status,
    })),
  });
  return `ran ${label}`;
});
registerStepFunction('rf_work', async (label: string) => `worked ${label}`);

/** The `critical` steps that ran while `runId` did not hold the key. */
const ranWithoutTheSlot = (runId: string) =>
  criticalRuns
    .filter(
      (run) =>
        !run.calls.some(
          (call) => call.runId === runId && call.status === 'held'
        )
    )
    .map((run) => ({
      step: run.label,
      thisRun:
        run.calls.find((call) => call.runId === runId)?.status ?? 'no call',
      otherRuns: run.calls
        .filter((call) => call.runId !== runId)
        .map((call) => call.status),
    }));

const header = `
  const experimental_lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const critical = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("rf_critical");
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("rf_work");`;

/** `await using lock = experimental_lock(key)`: the inner `await` is missing. */
const missingInnerAwait = `${header}
  async function workflow(key) {
    await using lock = experimental_lock(key);
    return await critical(key, "body of the block");
  }${registerWorkflow()}`;

/** The documented give-up pattern, moved into a helper that returns the slot. */
const giveUpInAHelper = `${header}
  async function tryLock(key) {
    await using acquiring = experimental_lock(key);
    return await Promise.race([acquiring, sleep("30s").then(() => null)]);
  }
  async function workflow(key) {
    const slot = await tryLock(key);
    if (slot === null) return "skipped";
    try {
      return await critical(key, "after tryLock() returned a slot");
    } finally {
      await slot.release();
    }
  }${registerWorkflow()}`;

/** A refused call in an \`await using\` block that awaits a step. */
const refusedCallThenAStep = `${header}
  async function workflow(key) {
    await using acquiring = experimental_lock(key);
    return await work("inside the block");
  }${registerWorkflow()}`;

/**
 * A call with a \`.then()\` continuation is given up on by the block that
 * raced it, and is awaited once more after the slot was granted and given
 * back. Either fix is accepted: the continuation and the late \`await\` see
 * a rejection, or a slot marked \`released: true\`.
 */
const awaitersOfAnAbandonedCall = `${header}
  const underTheSlot = (label) => (slot) =>
    slot.released === true ? "slot marked released" : critical(slot.key, label);
  const rejected = () => "rejected";
  async function workflow(key) {
    const acquiring = experimental_lock(key);
    const continuation = acquiring.then(underTheSlot(".then() continuation"), rejected);
    {
      await using abandoned = acquiring;
      await Promise.race([acquiring, sleep("30s").then(() => null)]);
    }
    await sleep("1h");
    const late = await acquiring.then(underTheSlot("late await"), rejected);
    return { continuation: await continuation, late };
  }${registerWorkflow()}`;

/** Try for the slot, give up after 30s, try again. */
const retryLoop = `${header}
  async function workflow(key) {
    for (let attempt = 1; ; attempt++) {
      await using acquiring = experimental_lock(key);
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      if (slot !== null) return { attempt, fencingToken: slot.fencingToken };
    }
  }${registerWorkflow()}`;

/** Another run calling for `key` on the shared store: holding or queued. */
function otherRun(key: string, runId: string) {
  const id = { runId, correlationId: 'lock_other' };
  const decision = decideLockAcquire(
    lockStore.get(key) ?? emptyLockKeyState(),
    {
      ...id,
      concurrency: 1,
      leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
      wake: { workflowName: runId, deploymentId: 'dpl_other' },
    },
    Date.now()
  );
  lockStore.set(key, decision.state);
  const entry = () =>
    lockStore.get(key)?.entries[lockEntryId(runId, id.correlationId)];
  return {
    status: () => entry()?.status,
    /** Gives the slot back; answers the runs the World would wake. */
    release() {
      const released = decideLockRelease(
        lockStore.get(key) ?? emptyLockKeyState(),
        id,
        entry()?.fencingToken ?? 0,
        Date.now()
      );
      lockStore.set(key, released.state);
      return released.handoffs.map((handoff) => handoff.runId);
    },
  };
}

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
async function deliverUntil(world: AppendOnlyWorld, done: () => boolean) {
  for (let i = 0; i < 2000 && !done(); i++) {
    for (let at = world.held.length - 1; at >= 0; at--) {
      if (world.held[at]?.queueName !== ORCHESTRATOR_QUEUE) {
        world.held.splice(at, 1);
      }
    }
    if (world.held.length === 0) break;
    await deliverNext(world);
  }
  expect(done()).toBe(true);
}

const ended = (world: AppendOnlyWorld) => () =>
  eventsOf(world, 'run_completed').length +
    eventsOf(world, 'run_failed').length >
  0;

beforeEach(() => {
  lockStore = new Map();
  criticalRuns = [];
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe.each(
  ENGINES
)('review of #6109: defects of the disposable lock call (%s)', (engine) => {
  // Today: the block's step runs at once while the other run holds the key,
  // the unawaited call is abandoned at the end of the block and the run
  // completes: no `lock_acquired`, no error. Before this PR the same line
  // was a compile error (TS2851) and failed the run with a `TypeError`, so
  // the step never ran.
  it('`await using lock = experimental_lock(key)` without the inner `await` does not run the block while another run holds the key', async () => {
    const holder = otherRun('missing-await', 'wrun_holder');
    expect(holder.status()).toBe('held');
    const { world, runId } = await setupOrchestratorRun(
      missingInnerAwait,
      ['missing-await'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore },
      engine
    );
    await deliverUntil(world, ended(world));

    // Passes when the block waits for the slot, and when the run fails
    // before the step (as it did before the PR).
    expect(ranWithoutTheSlot(runId)).toEqual([]);
  }, 30_000);

  // Today: the helper's block ends when it returns, so `lock_released` is
  // written before the caller's step starts. The caller gets a slot that
  // looks live (a fencing token, a lease in the future, `release()` answers
  // `{ released: true }`) and works without the key.
  it('a helper that returns the result of the documented give-up race hands its caller a slot that is still held', async () => {
    const { world, runId } = await setupOrchestratorRun(
      giveUpInAHelper,
      ['helper'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore },
      engine
    );
    await deliverUntil(world, ended(world));

    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(ranWithoutTheSlot(runId)).toEqual([]);
  }, 30_000);

  // Today: once the slot is granted to the abandoned call and given back,
  // the continuation and the late `await` both resolve with a slot that
  // looks live, and both steps run while the next run has the key.
  it('a `.then()` continuation or a later `await` of an abandoned call is not handed a slot that looks live', async () => {
    const key = 'awaiters';
    const holder = otherRun(key, 'wrun_holder');
    let next: ReturnType<typeof otherRun> | undefined;
    const { world, runId } = await setupOrchestratorRun(
      awaitersOfAnAbandonedCall,
      [key],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore,
        // Another run queues behind this run's call.
        afterCommit: (committed) => {
          if (!next && committed.some((e) => e.eventType === 'lock_created')) {
            next = otherRun(key, 'wrun_next');
          }
        },
      },
      engine
    );
    // The race is lost, the block ends, the run starts its 1h sleep.
    await deliverUntil(world, () => eventsOf(world, 'wait_created').length > 1);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);

    // The holder lets go: the abandoned call is granted and given back, so
    // the next run has the key from here on.
    expect(holder.release()).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    await deliverUntil(world, ended(world));
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(next?.status()).toBe('granted');

    expect(ranWithoutTheSlot(runId)).toEqual([]);
  }, 30_000);

  // Today, after 10 lost races behind a holder: 11 calls of the run are
  // queued on the key, and every delivery asks the World again for each of
  // them (107 refused claims in 19 deliveries, growing as N squared). When
  // the holder lets go the run is granted its 10 stale calls first, one
  // claim and one release each, and gets its real slot with token 12.
  it('a retry loop keeps one open call on the key, and its real call does not wait behind its own stale ones', async () => {
    const LOST_RACES = 10;
    const key = 'retry-loop';
    const holder = otherRun(key, 'wrun_holder');
    const { world, runId } = await setupOrchestratorRun(
      retryLoop,
      [key],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore },
      engine
    );
    await deliverUntil(
      world,
      () => eventsOf(world, 'wait_completed').length >= LOST_RACES
    );
    const waiting = {
      openCallsOfTheRunOnTheKey: Object.values(
        lockStore.get(key)?.entries ?? {}
      ).filter((entry) => entry.runId === runId).length,
      refusedClaimsPerDelivery:
        world.lockAcquiredRequests.length / world.deliveries.length,
    };

    expect(holder.release()).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    await deliverUntil(world, ended(world));
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    const { fencingToken } = (await runResult(world)) as {
      fencingToken: number;
    };

    expect({
      ...waiting,
      // The holder had token 1; each grant in between takes one more.
      grantsOfStaleCallsBeforeTheRealOne: fencingToken - 2,
    }).toEqual({
      // The call the loop is racing right now, and no other.
      openCallsOfTheRunOnTheKey: 1,
      // One open call is asked about at most once in a delivery.
      refusedClaimsPerDelivery: expect.toSatisfy(
        (perDelivery: number) => perDelivery <= 1,
        'at most 1'
      ),
      grantsOfStaleCallsBeforeTheRealOne: 0,
    });
  }, 30_000);
});

// The docs and the JSDoc of this PR say that the rejection of a call that was
// disposed of "never surfaces as an unhandled rejection". Today: the handler
// is attached when the call is disposed of, which is too late when the block
// awaits anything first, so Node reports one `unhandledRejection` (fatal
// under Node's default). Node engine only: on QuickJS the rejection stays in
// the guest and nothing reaches the host process, which
// `lock-disposable.review-pins.runtime.test.ts` checks.
describe('review of #6109: a refused call in an `await using` block that awaits a step (node)', () => {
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
    // Only this test listens, so the report is counted here and nowhere else.
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const unhandled: string[] = [];
    process.on('unhandledRejection', (reason) => {
      unhandled.push((reason as Error)?.name ?? String(reason));
    });
    try {
      const { world } = await setupOrchestratorRun(
        refusedCallThenAStep,
        [key],
        { runSpecVersion: SPEC_VERSION_LOCKS, lockStore, ...options },
        'node'
      );
      await deliverUntil(world, ended(world));
      expect(await runResult(world)).toBe('worked inside the block');
      // Past the point where Node reports a rejection nothing handled.
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const listener of others) {
        process.on('unhandledRejection', listener);
      }
    }

    expect(unhandled).toEqual([]);
  }, 30_000);
});
