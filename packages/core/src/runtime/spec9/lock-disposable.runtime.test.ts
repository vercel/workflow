/**
 * The call `experimental_lock()` returns is disposable, end to end on the
 * single orchestrator and on both engines: `await using acquiring =
 * experimental_lock(key)` gives the slot back on every exit from the block,
 * including when the workflow stopped waiting for the call. A slot granted
 * after the call was disposed of is released at once, never counts toward
 * the lease rule, and goes on to the next waiter. A cold replay of each log
 * writes nothing twice and does not diverge.
 *
 * The workflows here dispose the way `await using` compiles for a runtime
 * without it: a `finally` that awaits the call's disposer, looked up on
 * `Symbol.asyncDispose` (or the `Symbol.for` fallback). The node engine also
 * runs the native syntax.
 */
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockRelease,
  emptyLockKeyState,
  eventIdToSlot,
  type LockKeyState,
  lockEntryId,
  SPEC_VERSION_LOCKS,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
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

/**
 * Promise rejections the QuickJS guest left without a handler, less those
 * that got one later. The runtime does not ask QuickJS for this, so the VMs
 * these tests create and restore are given a tracker that counts them.
 */
const guestRejections = vi.hoisted(() => ({ unhandled: 0 }));
vi.mock('quickjs-wasi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('quickjs-wasi')>();
  const tracked = (options: unknown) =>
    options !== null &&
    typeof options === 'object' &&
    !ArrayBuffer.isView(options) &&
    !(options instanceof ArrayBuffer) &&
    !(options instanceof WebAssembly.Module)
      ? {
          ...options,
          onUnhandledRejection: (
            _promise: unknown,
            _reason: unknown,
            isHandled: boolean
          ) => {
            guestRejections.unhandled += isHandled ? -1 : 1;
          },
        }
      : options;
  const QuickJS = new Proxy(actual.QuickJS, {
    get(target, property, receiver) {
      if (property === 'create') {
        return (options?: unknown) => target.create(tracked(options) as never);
      }
      if (property === 'restore') {
        return (snapshot: unknown, options?: unknown) =>
          target.restore(snapshot as never, tracked(options) as never);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { ...actual, QuickJS };
});

const ENGINES = ['node', 'quickjs'] as const;

const T0 = 1_900_000_000_000;

registerStepFunction('ld_work', async (label: string) => `worked ${label}`);
registerStepFunction('ld_fail', async () => {
  throw new Error('sync failed');
});

const header = `
  const lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ld_work");
  const fail = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ld_fail");
  const disposerOf = (value) =>
    value[typeof Symbol.asyncDispose === "symbol" ? Symbol.asyncDispose : Symbol.for("Symbol.asyncDispose")] ||
    value[Symbol.for("Symbol.asyncDispose")];
  const dispose = (value) => disposerOf(value).call(value);`;

/**
 * The intended usage: race the call against a 30s sleep, skip on a timeout,
 * and otherwise work under the slot. After the block the run sleeps an hour,
 * well past the lease of a slot granted late, and runs one more step.
 */
const raceAndGiveUp = `${header}
  async function workflow(key) {
    let outcome;
    const acquiring = lock(key, { lease: "10m" });
    try {
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      if (slot === null) {
        outcome = "skipped";
      } else {
        outcome = await work("held " + slot.fencingToken);
      }
    } finally {
      await dispose(acquiring);
    }
    // Disposing again does nothing more.
    await dispose(acquiring);
    await sleep("1h");
    const after = await work("after");
    return { outcome, after };
  }${registerWorkflow()}`;

/** As above, but the run ends right after it gives up. */
const raceAndReturn = `${header}
  async function workflow(key) {
    const acquiring = lock(key);
    try {
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      if (slot === null) return "skipped";
      return await work("held");
    } finally {
      await dispose(acquiring);
    }
  }${registerWorkflow()}`;

/**
 * The race won by the lock: the slot is held inside the block (its step runs
 * before the release) and released at its end, once however often the call
 * and the slot are disposed.
 */
const raceWon = `${header}
  async function workflow(key) {
    const acquiring = lock(key);
    let token;
    let outcome;
    try {
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      if (slot === null) return "skipped";
      token = slot.fencingToken;
      outcome = await work("held " + token);
    } finally {
      await dispose(acquiring);
    }
    await dispose(acquiring);
    const slot = await acquiring;
    await dispose(slot);
    const again = await slot.release();
    return { token, outcome, again };
  }${registerWorkflow()}`;

/** An error thrown inside the block still releases the slot. */
const throwsInside = `${header}
  async function workflow(key) {
    let caught;
    try {
      const acquiring = lock(key);
      try {
        const slot = await acquiring;
        await fail(slot.fencingToken);
      } finally {
        await dispose(acquiring);
      }
    } catch (error) {
      caught = error.message;
    }
    // The key is free again: a second call holds it at once.
    const next = await lock(key);
    await next.release();
    return { caught, next: next.fencingToken };
  }${registerWorkflow()}`;

/** Disposing a call the World refused does nothing, and does not throw. */
const disposedAfterRejection = `${header}
  async function workflow(key) {
    const acquiring = lock(key);
    let caught;
    try {
      await acquiring;
    } catch (error) {
      caught = error.name;
    }
    await dispose(acquiring);
    await dispose(acquiring);
    // So does disposing a call refused before it was made.
    const refused = lock("");
    const refusedName = await refused.then(() => "held", (error) => error.name);
    await dispose(refused);
    return { caught, refused: refusedName };
  }${registerWorkflow()}`;

/**
 * `await using acquiring = experimental_lock(badKey)` in a block that ends
 * without awaiting `acquiring`: the call is refused (a reserved key) before
 * anything is queued, and disposing it leaves no unhandled rejection.
 */
const refusedUnawaited = `${header}
  async function workflow(key) {
    const acquiring = lock("$" + key);
    try {
      return "left";
    } finally {
      await dispose(acquiring);
      await dispose(acquiring);
    }
  }${registerWorkflow()}`;

/** `await using slot = await experimental_lock(key)`, as compiled. */
const slotDisposed = `${header}
  async function workflow(key) {
    let token;
    const slot = await lock(key);
    try {
      token = slot.fencingToken;
      await work("under " + token);
    } finally {
      await dispose(slot);
    }
    return token;
  }${registerWorkflow()}`;

/** The native syntax, for the call and for the slot (node engine). */
const nativeAwaitUsing = `${header}
  async function workflow(key) {
    let skipped;
    {
      await using acquiring = lock(key);
      const slot = await Promise.race([acquiring, sleep("30s").then(() => null)]);
      skipped = slot === null;
      await work("held " + slot.fencingToken);
    }
    let second;
    {
      await using slot = await lock(key);
      second = slot.fencingToken;
    }
    return { skipped, second };
  }${registerWorkflow()}`;

/** Deliver the earliest held message only, leaving the rest held. */
async function deliverNext(world: {
  runOnClock(options: { limit: number }): Promise<void>;
}) {
  await world.runOnClock({ limit: 1 }).catch((error: Error) => {
    if (!/^still \d+ message/.test(error.message)) throw error;
  });
}

/** Another run calling for `key` on the shared store: holding or queued. */
function otherRun(
  store: Map<string, LockKeyState>,
  key: string,
  runId: string,
  workflowName: string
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
    entry: () => store.get(key)!.entries[lockEntryId(runId, 'lock_other')],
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

/** The event types the run wrote, in log order. */
const eventTypes = (world: AppendOnlyWorld) =>
  world.events.map((event) => event.eventType);

/**
 * Replays the committed log on a World that never saw the run: the replay
 * must reach the same result, and write nothing the log already holds.
 */
async function coldReplay(
  world: AppendOnlyWorld,
  runId: string,
  code: string,
  lockStore?: Map<string, LockKeyState>
) {
  const completed = world.events.findIndex(
    (event) => event.eventType === 'run_completed'
  );
  expect(completed).toBeGreaterThan(0);
  const cold = new AppendOnlyWorld({
    runSpecVersion: SPEC_VERSION_LOCKS,
    lockStore,
  });
  const run = await world.asWorld().runs.get(runId);
  cold.seedLog({ ...run, status: 'running' }, world.events.slice(0, completed));
  setWorld(cold.asWorld());
  await workflowEntrypoint(code)(new Request('https://example.test'));
  cold.enqueue(ORCHESTRATOR_QUEUE, { runId });
  await cold.runOnClock();
  expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
  // The log replays as it is, and the replay writes no lock event or step
  // again. (A sleep the run raced and left behind may complete on the cold
  // World's later clock before the run's completion is written again.)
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
  return cold;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe.each(ENGINES)('the disposable lock call (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  it('gives a slot granted after the race was lost back at once, without LockLostError past its lease, and the next waiter gets it', async () => {
    const store = new Map<string, LockKeyState>();
    const holder = otherRun(store, 'raced', 'wrun_holder', 'holder');
    expect(holder.state.status).toBe('held');
    let next: ReturnType<typeof otherRun> | undefined;
    const { world, runId } = await setupOrchestratorRun(
      raceAndGiveUp,
      ['raced'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        lockStore: store,
        // Another run queues behind this one's call.
        afterCommit: (committed) => {
          if (!next && committed.some((e) => e.eventType === 'lock_created')) {
            next = otherRun(store, 'raced', 'wrun_next', 'next');
          }
        },
      },
      engine
    );
    // The call queues; the 30s sleep wins; the block ends and the run
    // starts its hour-long sleep.
    for (let i = 0; i < 20 && eventsOf(world, 'wait_created').length < 2; i++) {
      await deliverNext(world);
    }
    expect(eventsOf(world, 'lock_created')).toHaveLength(1);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(next?.entry()?.status).toBe('queued');

    // The holder lets go: the slot goes to the abandoned call.
    expect(holder.release().map((h) => h.runId)).toEqual([runId]);
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    for (
      let i = 0;
      i < 20 && eventsOf(world, 'lock_released').length === 0;
      i++
    ) {
      await deliverNext(world);
    }
    // Claimed and given back while the run still sleeps, with the release a
    // `release()` writes: the token and the claim's log slot.
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    const [acquired] = eventsOf(world, 'lock_acquired');
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      fencingToken: dataOf(acquired)?.fencingToken,
      acquiredSlot: eventIdToSlot(acquired!.eventId),
      released: true,
      leaseExpired: false,
    });
    // The next waiter has the slot now, and its run is woken (a run this
    // World does not keep, so its wake is set aside).
    expect(next?.entry()?.status).toBe('granted');
    const wake = world.held.findIndex(
      (held) => held.queueName === '__wkf_workflow_next'
    );
    expect(wake).toBeGreaterThan(-1);
    world.held.splice(wake, 1);

    // The hour passes the late slot's lease; the step after it still runs.
    await world.runOnClock();
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(await runResult(world)).toEqual({
      outcome: 'skipped',
      after: 'worked after',
    });
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);

    await coldReplay(world, runId, raceAndGiveUp);
  }, 60_000);

  it('returns at once when the run gives up and ends, leaving the call to its end', async () => {
    const store = new Map<string, LockKeyState>();
    otherRun(store, 'ends', 'wrun_holder', 'holder');
    const { world, runId } = await setupOrchestratorRun(
      raceAndReturn,
      ['ends'],
      { runSpecVersion: SPEC_VERSION_LOCKS, lockStore: store },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toBe('skipped');
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(0);
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);
    // The run's end closes the waiting call.
    const created = eventsOf(world, 'lock_created')[0]!;
    expect(
      world.lockClosed.get(lockEntryId(runId, created.correlationId!))?.reason
    ).toBe('reclaimed');

    // Replayed where the key is still held, as it was when the run ended.
    const coldStore = new Map<string, LockKeyState>();
    otherRun(coldStore, 'ends', 'wrun_holder', 'holder');
    await coldReplay(world, runId, raceAndReturn, coldStore);
  }, 60_000);

  it('holds the slot inside the block and releases it once at its end', async () => {
    const { world, runId } = await setupOrchestratorRun(
      raceWon,
      ['won'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      token: 1,
      outcome: 'worked held 1',
      again: { released: true, leaseExpired: false },
    });
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
    // The step ran under the slot: its outcome is logged before the release.
    const types = eventTypes(world);
    expect(types.indexOf('step_completed')).toBeGreaterThan(-1);
    expect(types.indexOf('step_completed')).toBeLessThan(
      types.indexOf('lock_released')
    );
    expect(world.lockKeys.get('won')!.entries).toEqual({});

    await coldReplay(world, runId, raceWon);
  }, 60_000);

  it('releases when an error is thrown inside the block', async () => {
    const { world, runId } = await setupOrchestratorRun(
      throwsInside,
      ['thrown'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      caught: expect.stringContaining('sync failed'),
      next: 2,
    });
    expect(eventsOf(world, 'lock_released')).toHaveLength(2);
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      fencingToken: 1,
      released: true,
    });

    await coldReplay(world, runId, throwsInside);
  }, 60_000);

  it('does nothing when disposed after a rejection', async () => {
    const { world, runId } = await setupOrchestratorRun(
      disposedAfterRejection,
      ['refused'],
      {
        runSpecVersion: SPEC_VERSION_LOCKS,
        refuseLock: () => ({ reason: 'waitlist_full' }),
      },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      caught: 'LockWaitlistFullError',
      refused: 'RangeError',
    });
    expect(eventsOf(world, 'lock_failed')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);

    await coldReplay(world, runId, disposedAfterRejection);
  }, 60_000);

  it('leaves no unhandled rejection when a refused call is disposed of without being awaited', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    guestRejections.unhandled = 0;
    try {
      const { world, runId } = await setupOrchestratorRun(
        refusedUnawaited,
        ['reserved'],
        { runSpecVersion: SPEC_VERSION_LOCKS },
        engine
      );
      await world.runOnClock();
      expect(await runResult(world)).toBe('left');
      // Refused before anything was queued: no lock event at all.
      expect(
        eventTypes(world).filter((type) => type.startsWith('lock_'))
      ).toEqual([]);
      await coldReplay(world, runId, refusedUnawaited);
      // Past the point where Node reports a rejection nothing handled.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      expect(guestRejections.unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  }, 60_000);

  it('still releases a slot held with `await using slot = await experimental_lock()`', async () => {
    const { world, runId } = await setupOrchestratorRun(
      slotDisposed,
      ['slot'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toBe(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);

    await coldReplay(world, runId, slotDisposed);
  }, 60_000);
});

describe('the disposable lock call with native `await using` (node)', () => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  it('releases the call and the slot at the end of their blocks', async () => {
    const { world, runId } = await setupOrchestratorRun(
      nativeAwaitUsing,
      ['native'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      'node'
    );
    await world.runOnClock();
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(await runResult(world)).toEqual({ skipped: false, second: 2 });
    expect(eventsOf(world, 'lock_released')).toHaveLength(2);

    await coldReplay(world, runId, nativeAwaitUsing);
  }, 60_000);
});
