/**
 * The `experimental_lock()` lease rule, end to end on the single
 * orchestrator: once the lease of a slot the run still holds has passed on
 * the workflow's clock, a step that was already running may finish, but a
 * new step, a step's retry, a sleep, a hook (created or awaited) or another
 * lock call throws `LockLostError` where the workflow makes it, and writes
 * nothing. Releasing stays allowed, and a released slot never triggers the
 * rule. A cold replay of the log throws at the same point.
 *
 * Time moves forward only inside steps (`ll_pass_lease` sets the clock past
 * the lease while it runs), so the step's outcome is the first event the
 * workflow sees after the lease passed, as it would be for a step that ran
 * longer than the lease.
 */
import { SPEC_VERSION_LOCKS } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { getWorld, setWorld } from '../world.js';
import { getParkedQuickJSSnapshot } from './quickjs-parked-cache.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const ENGINES = ['node', 'quickjs'] as const;

const T0 = 1_900_000_000_000;
const LEASE_MS = 10 * 60_000;

/** How many times each step body ran. */
const ran = new Map<string, number>();
const count = (name: string) => ran.set(name, (ran.get(name) ?? 0) + 1);

// Runs past the lease: the clock moves 11 minutes while the body runs.
registerStepFunction('ll_pass_lease', async () => {
  count('ll_pass_lease');
  vi.setSystemTime(Date.now() + LEASE_MS + 60_000);
  return 'passed';
});
registerStepFunction('ll_work', async (label: string) => {
  count(`ll_work:${label}`);
  return `worked ${label}`;
});
// Fails its first attempt after running past the lease; would succeed after.
registerStepFunction('ll_flaky', async () => {
  count('ll_flaky');
  if ((ran.get('ll_flaky') ?? 0) === 1) {
    vi.setSystemTime(Date.now() + LEASE_MS + 60_000);
    throw new Error('flaky');
  }
  return 'flaky done';
});

const header = `
  const lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const passLease = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ll_pass_lease");
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ll_work");
  const flaky = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ll_flaky");
  function describeError(error) {
    return {
      name: error.name,
      message: error.message,
      key: error.key,
      fencingToken: error.fencingToken,
      leaseExpiresAt:
        error.leaseExpiresAt instanceof Date
          ? error.leaseExpiresAt.toISOString()
          : error.leaseExpiresAt,
      reason: error.reason,
    };
  }`;

/**
 * The step running when the lease passes finishes; the next one throws.
 * The workflow catches it, releases, and reconciles with a new step.
 */
const nextStepThrows = `${header}
  async function workflow(key) {
    const slot = await lock(key, { lease: "10m" });
    const passed = await passLease();
    let caught;
    try {
      await work("under-lock");
    } catch (error) {
      caught = describeError(error);
    }
    const released = await slot.release();
    const reconciled = await work("reconcile");
    return {
      passed,
      caught,
      released,
      reconciled,
      token: slot.fencingToken,
      lease: slot.leaseExpiresAt.toISOString(),
    };
  }${registerWorkflow()}`;

/** Steps scheduled together before the lease passed all finish. */
const parallelFinish = `${header}
  async function workflow(key) {
    const slot = await lock(key, { lease: "10m" });
    const results = await Promise.all([passLease(), work("a"), work("b")]);
    let caught;
    try {
      await work("after");
    } catch (error) {
      caught = error.name;
    }
    await slot.release();
    return { results, caught };
  }${registerWorkflow()}`;

/** A sleep, a hook (created, and awaited), and another lock, after expiry. */
const othersThrow = `${header}
  async function workflow(key) {
    const slot = await lock(key, { lease: "10m" });
    const early = createHook();
    await passLease();
    const caught = {};
    try {
      await sleep("1s");
      caught.sleep = "slept";
    } catch (error) {
      caught.sleep = error.name;
    }
    try {
      createHook();
      caught.createHook = "created";
    } catch (error) {
      caught.createHook = error.name;
    }
    try {
      await early;
      caught.awaitHook = "received";
    } catch (error) {
      caught.awaitHook = error.name;
    }
    try {
      await lock(key + ":other");
      caught.lock = "held";
    } catch (error) {
      caught.lock = error.name;
    }
    early.dispose();
    const released = await slot.release();
    return { caught, released };
  }${registerWorkflow()}`;

/** A slot released before the lease passed never triggers the rule. */
const releasedNeverTriggers = `${header}
  async function workflow(key) {
    const slot = await lock(key, { lease: "10m" });
    await slot.release();
    await passLease();
    return await work("after-release");
  }${registerWorkflow()}`;

/** Two slots: the one whose lease passed is named. */
const twoSlots = `${header}
  async function workflow(key) {
    const long = await lock(key + ":long", { lease: "1h" });
    const short = await lock(key + ":short", { lease: "1m" });
    await passLease();
    let caught;
    try {
      await work("after");
    } catch (error) {
      caught = describeError(error);
    }
    await short.release();
    // With the expired slot released, the slot still within its lease
    // lets work run again.
    const after = await work("after-short-release");
    await long.release();
    return { caught, after, shortToken: short.fencingToken };
  }${registerWorkflow()}`;

/** A retry that would start after the lease passed is not run. */
const retryNotRun = `${header}
  async function workflow(key) {
    const slot = await lock(key, { lease: "10m" });
    let caught;
    try {
      await flaky();
    } catch (error) {
      caught = describeError(error);
    }
    const released = await slot.release();
    return { caught, released };
  }${registerWorkflow()}`;

/** Ending the run while holding the expired slot is fine: it is reclaimed. */
const endsHolding = `${header}
  async function workflow(key) {
    const slot = await lock(key, { lease: "10m" });
    await passLease();
    return slot.fencingToken;
  }${registerWorkflow()}`;

/** The steps the run created, by label (`ll_work`) or name. */
function stepCreations(world: AppendOnlyWorld): string[] {
  return world.events
    .filter(
      (event) =>
        event.eventType === 'step_created' ||
        (event.eventType === 'step_started' && dataOf(event)?.inline === true)
    )
    .map((event) => String(dataOf(event)?.stepName));
}

/** Replays the committed log on a World that never saw the run. */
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
  return cold;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setWorld(undefined);
  ran.clear();
});

describe.each(ENGINES)('the lock lease rule (%s)', (engine) => {
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  });

  it('lets the running step finish, throws on the next one, and lets the workflow release and reconcile', async () => {
    const { world, runId } = await setupOrchestratorRun(
      nextStepThrows,
      ['k'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();

    const result = (await runResult(world)) as {
      passed: string;
      caught: Record<string, unknown>;
      released: unknown;
      reconciled: string;
      token: number;
      lease: string;
    };
    expect(result.passed).toBe('passed');
    expect(result.caught).toEqual({
      name: 'LockLostError',
      message: expect.stringMatching(
        new RegExp(
          `^Lock "k": its lease expired at ${result.lease.replace(/\./g, '\\.')} while held\\. A step that was already running could finish, but nothing more can run under it`
        )
      ),
      key: 'k',
      fencingToken: result.token,
      leaseExpiresAt: result.lease,
      reason: 'lease_expired',
    });
    expect(result.lease).toBe(new Date(T0 + LEASE_MS).toISOString());
    // Releasing after the lease passed is allowed, and says so.
    expect(result.released).toEqual({ released: false, leaseExpired: true });
    expect(result.reconciled).toBe('worked reconcile');
    // The refused step wrote nothing and never ran.
    expect(ran.get('ll_work:under-lock')).toBeUndefined();
    expect(stepCreations(world)).toEqual(['ll_pass_lease', 'll_work']);
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);

    // A replay throws at the same point: no divergence, no step run again.
    const cold = await coldReplay(world, runId, nextStepThrows);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(result);
    expect(stepCreations(cold)).toEqual(stepCreations(world));
  }, 60_000);

  it('decides the same with every step in the background, each outcome replayed by a fresh delivery', async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    const { world } = await setupOrchestratorRun(
      nextStepThrows,
      ['bg'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    const result = (await runResult(world)) as {
      caught: Record<string, unknown>;
      released: unknown;
      reconciled: string;
    };
    expect(result.caught).toMatchObject({
      name: 'LockLostError',
      key: 'bg',
    });
    expect(result.released).toEqual({ released: false, leaseExpired: true });
    expect(result.reconciled).toBe('worked reconcile');
    expect(ran.get('ll_work:under-lock')).toBeUndefined();
    expect(eventsOf(world, 'step_created')).toHaveLength(2);
  }, 60_000);

  it('lets every step scheduled before the lease passed finish', async () => {
    const { world } = await setupOrchestratorRun(
      parallelFinish,
      ['par'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toEqual({
      results: ['passed', 'worked a', 'worked b'],
      caught: 'LockLostError',
    });
    expect(ran.get('ll_work:after')).toBeUndefined();
    expect(eventsOf(world, 'step_completed')).toHaveLength(3);
  }, 60_000);

  it('throws on a sleep, a hook created or awaited, and another lock, writing none of them', async () => {
    const { world, runId } = await setupOrchestratorRun(
      othersThrow,
      ['others'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    const result = await runResult(world);
    expect(result).toEqual({
      caught: {
        sleep: 'LockLostError',
        createHook: 'LockLostError',
        awaitHook: 'LockLostError',
        lock: 'LockLostError',
      },
      released: { released: false, leaseExpired: true },
    });
    expect(eventsOf(world, 'wait_created')).toHaveLength(0);
    // Only the hook created before the lease passed.
    expect(eventsOf(world, 'hook_created')).toHaveLength(1);
    // Only the first lock call.
    expect(
      world.events.filter(
        (event) =>
          (event.eventType === 'lock_created' ||
            event.eventType === 'lock_acquired') &&
          dataOf(event)?.key === 'others:other'
      )
    ).toHaveLength(0);
    expect(eventsOf(world, 'lock_acquired')).toHaveLength(1);

    const cold = await coldReplay(world, runId, othersThrow);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(result);
  }, 60_000);

  it('never triggers for a slot released before its lease passed', async () => {
    const { world } = await setupOrchestratorRun(
      releasedNeverTriggers,
      ['released'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toBe('worked after-release');
    expect(eventsOf(world, 'lock_released')).toHaveLength(1);
    expect(dataOf(eventsOf(world, 'lock_released')[0])).toMatchObject({
      released: true,
    });
  }, 60_000);

  it('names the slot whose lease passed when the run holds several', async () => {
    const { world } = await setupOrchestratorRun(
      twoSlots,
      ['two'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    const result = (await runResult(world)) as {
      caught: Record<string, unknown>;
      after: string;
      shortToken: number;
    };
    expect(result.caught).toMatchObject({
      name: 'LockLostError',
      key: 'two:short',
      fencingToken: result.shortToken,
      leaseExpiresAt: new Date(T0 + 60_000).toISOString(),
    });
    expect(result.after).toBe('worked after-short-release');
  }, 60_000);

  it('fails a retry that would start after the lease passed, without running it', async () => {
    const { world, runId } = await setupOrchestratorRun(
      retryNotRun,
      ['retry'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    const result = (await runResult(world)) as {
      caught: Record<string, unknown>;
      released: unknown;
    };
    expect(result.caught).toMatchObject({
      name: 'LockLostError',
      key: 'retry',
      reason: 'lease_expired',
      leaseExpiresAt: new Date(T0 + LEASE_MS).toISOString(),
    });
    expect(result.released).toEqual({ released: false, leaseExpired: true });
    // The first attempt ran; its retry did not.
    expect(ran.get('ll_flaky')).toBe(1);
    expect(eventsOf(world, 'step_retrying')).toHaveLength(1);
    expect(eventsOf(world, 'step_failed')).toHaveLength(1);
    expect(dataOf(eventsOf(world, 'step_failed')[0])?.attempt).toBe(2);

    const cold = await coldReplay(world, runId, retryNotRun);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(result);
    expect(ran.get('ll_flaky')).toBe(1);
  }, 60_000);

  it.runIf(engine === 'quickjs').each([true, false])(
    'checks a lease acquired before the snapshot when redelivering an unfinished inline step (expired=%s)',
    async (expired) => {
      vi.stubEnv('WORKFLOW_QUICKJS_LIVE_PARKING', '0');
      vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MIN_EVENTS', '1');
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
      vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '0');
      const code = retryNotRun.replace(
        'await flaky();',
        `await createHook({token:'retry-trigger'}); await work('retry');`
      );
      let died = false;
      const { world, runId, start } = await setupOrchestratorRun(
        code,
        ['retry'],
        {
          runSpecVersion: SPEC_VERSION_LOCKS,
          beforeCreate(data) {
            if (!died && data.eventType === 'step_completed') {
              died = true;
              throw new Error('invocation died before the outcome');
            }
          },
        },
        engine
      );
      await world.deliver(start);
      const active = await getWorld();
      const parked = await vi.waitUntil(() =>
        getParkedQuickJSSnapshot(active, runId)
      );
      const hook = eventsOf(world, 'hook_created')[0];
      const payload = world.appendOutOfBand({
        eventType: 'hook_received',
        runId,
        correlationId: hook.correlationId,
        eventData: {
          token: 'retry-trigger',
          payload: await dehydrateStepReturnValue('go', runId, undefined),
        },
      });
      const wake = world.enqueue(ORCHESTRATOR_QUEUE, {
        runId,
        wakeEventId: payload.eventId,
        requestedAt: new Date(),
      });
      await world.deliver(wake).catch(() => {});
      expect(died).toBe(true);
      expect(eventsOf(world, 'step_completed')).toHaveLength(0);
      expect(getParkedQuickJSSnapshot(active, runId)).toBe(parked);
      vi.setSystemTime(T0 + (expired ? LEASE_MS + 1 : 1000));
      if (!world.held.some((m) => m.messageId === wake.messageId))
        world.held.push({ ...wake, deliveryCount: 2 });
      await world.runUntilIdle();
      expect(ran.get('ll_work:retry')).toBe(expired ? 1 : 2);
      expect(await runResult(world)).toMatchObject(
        expired
          ? {
              caught: {
                name: 'LockLostError',
                key: 'retry',
                reason: 'lease_expired',
              },
            }
          : { released: { released: true, leaseExpired: false } }
      );
      expect(await runResult(await coldReplay(world, runId, code))).toEqual(
        await runResult(world)
      );
    }
  );

  it('ends a run that still holds the expired slot, which is reclaimed', async () => {
    const { world } = await setupOrchestratorRun(
      endsHolding,
      ['ends'],
      { runSpecVersion: SPEC_VERSION_LOCKS },
      engine
    );
    await world.runOnClock();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(eventsOf(world, 'lock_released')).toHaveLength(0);
  }, 60_000);
});
