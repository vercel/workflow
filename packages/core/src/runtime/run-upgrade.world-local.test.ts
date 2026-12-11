/**
 * `upgradeRun()` against a real world-local: a run started on one version of
 * a workflow is moved, mid-flight, onto a changed version, and continues
 * from where it stopped. The two versions are two workflow bundles behind the
 * same queue prefix, swapped between the start and the upgrade, the way a
 * new deployment replaces the code that serves `deploymentId: 'latest'`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RetryableError } from '@workflow/errors';
import {
  type Event,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type World,
} from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import { workflowEntrypoint } from '../runtime.js';
import { resumeHook } from './resume-hook.js';
import { Run } from './run.js';
import {
  REPLAY_IDENTITY_CONTEXT_KEY,
  RUN_UPGRADE_CANCEL_REASON,
  UPGRADED_FROM_CONTEXT_KEY,
} from './run-upgrade.js';
import { upgradeRun, wakeUpRun } from './runs.js';
import { start } from './start.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const calls: Record<string, number> = {};
const count = (name: string) => {
  calls[name] = (calls[name] ?? 0) + 1;
};
registerStepFunction('upgrade_charge', async (orderId: string) => {
  count('upgrade_charge');
  return `charge:${orderId}`;
});
registerStepFunction('upgrade_ship', async (charge: string, note: string) => {
  count('upgrade_ship');
  return `ship:${charge}:${note}`;
});
/** Never returns until the test releases it: a step still running. */
const slowBodies: Array<() => void> = [];
const releaseSlow = () => {
  for (const release of slowBodies.splice(0)) release();
};
registerStepFunction('upgrade_slow', async () => {
  count('upgrade_slow');
  await new Promise<void>((resolve) => slowBodies.push(resolve));
  return 'slow';
});

/**
 * Fails its first two attempts: the first (the old run's) with a long
 * backoff, so its retry message is still queued when the run is upgraded,
 * the second (the new run's) with a short one.
 */
registerStepFunction('upgrade_flaky', async () => {
  count('upgrade_flaky');
  if (calls.upgrade_flaky === 1) {
    throw new RetryableError('down', { retryAfter: '60s' });
  }
  if (calls.upgrade_flaky === 2) {
    throw new RetryableError('still down', { retryAfter: '1s' });
  }
  return 'flaky';
});

const registry = (name: string) =>
  `;globalThis.__private_workflows = new Map([[${JSON.stringify(name)}, ${name}]]);`;

const steps = `
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const charge = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("upgrade_charge");
  const ship = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("upgrade_ship");
  const slow = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("upgrade_slow");
  const flaky = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("upgrade_flaky");`;

/** v1 waits for an approval, then ships with a v1 note. */
const HOOK_V1 = `${steps}
  async function workflow(orderId) {
    const charged = await charge(orderId);
    const approval = await createHook();
    return await ship(charged, "v1:" + approval.by);
  }${registry('workflow')}`;

/** v2 makes the same calls up to the approval, then ships with a v2 note. */
const HOOK_V2 = HOOK_V1.replace('"v1:"', '"v2:"');

/** v1 reads the clock after its step, then sleeps. */
const SLEEP_V1 = `${steps}
  async function workflow(orderId, duration) {
    const charged = await charge(orderId);
    const at = Date.now();
    await sleep(duration);
    return { charged, at, version: "v1" };
  }${registry('workflow')}`;

const SLEEP_V2 = SLEEP_V1.replace('version: "v1"', 'version: "v2"');

/** A step still running when the run is upgraded. */
const SLOW_V1 = `${steps}
  async function workflow(orderId) {
    const charged = await charge(orderId);
    const slowed = await slow();
    return await ship(charged, slowed + ":v1");
  }${registry('workflow')}`;

const SLOW_V2 = SLOW_V1.replace('":v1"', '":v2"');

/** A step backing off between retries when the run is upgraded. */
const FLAKY_V1 = `${steps}
  async function workflow(orderId) {
    const charged = await charge(orderId);
    const flaked = await flaky();
    return await ship(charged, flaked + ":v1");
  }${registry('workflow')}`;

const FLAKY_V2 = FLAKY_V1.replace('":v1"', '":v2"');

async function eventsOf(world: World, runId: string): Promise<Event[]> {
  const events: Event[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await world.events.list({
      runId,
      pagination: { sortOrder: 'asc', cursor },
    });
    events.push(...page.data);
    if (!page.hasMore || !page.cursor) return events;
    cursor = page.cursor;
  }
}

async function until<T>(
  read: () => Promise<T | undefined>,
  what: string,
  timeoutMs = 20_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const firstOf = async (world: World, runId: string, type: string) =>
  (await eventsOf(world, runId)).find((e) => e.eventType === type);

describe.each([
  { engine: 'node' as const },
  { engine: 'quickjs' as const },
])('upgradeRun on world-local ($engine)', ({ engine }) => {
  let dataDir: string;
  let world: LocalWorld;

  beforeEach(async () => {
    for (const key of Object.keys(calls)) delete calls[key];
    dataDir = await mkdtemp(join(tmpdir(), 'wf-run-upgrade-'));
    world = createWorld({ dataDir });
    setWorld(world as unknown as World);
  });

  afterEach(async () => {
    releaseSlow();
    setWorld(undefined);
    await world.close();
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  function deploy(code: string) {
    world.registerHandler('__wkf_workflow_', workflowEntrypoint(code));
  }

  async function startRun(code: string, args: unknown[]) {
    deploy(code);
    const run = await start({ workflowId: 'workflow' }, args, {
      world: world as unknown as World,
      runtime: engine,
    });
    return run.runId;
  }

  it('continues on the new code without re-running finished steps, and keeps hook tokens', async () => {
    const oldRunId = await startRun(HOOK_V1, ['o1']);
    const oldHook = await until(
      () => firstOf(world, oldRunId, 'hook_created'),
      'the hook'
    );
    const token = (oldHook.eventData as { token: string }).token;
    expect(calls.upgrade_charge).toBe(1);

    deploy(HOOK_V2);
    const newRunId = await upgradeRun(world as unknown as World, oldRunId);
    expect(newRunId).not.toBe(oldRunId);

    const oldRun = await world.runs.get(oldRunId);
    expect(oldRun.status).toBe('cancelled');
    const cancelled = await firstOf(world, oldRunId, 'run_cancelled');
    expect(
      (cancelled?.eventData as { cancelReason?: string }).cancelReason
    ).toBe(RUN_UPGRADE_CANCEL_REASON);

    const newRun = await world.runs.get(newRunId);
    expect(newRun.executionContext?.[UPGRADED_FROM_CONTEXT_KEY]).toBe(oldRunId);
    expect(newRun.executionContext?.[REPLAY_IDENTITY_CONTEXT_KEY]).toEqual({
      runId: oldRunId,
      deploymentId: oldRun.deploymentId,
    });
    expect(newRun.specVersion).toBeGreaterThanOrEqual(
      SPEC_VERSION_SINGLE_ORCHESTRATOR
    );

    // The hook moved to the new run under the same token, so the old
    // run's webhook URL or token keeps working.
    const hook = await until(
      () => world.hooks.getByToken(token).catch(() => undefined),
      'the hook on the new run'
    );
    expect(hook.runId).toBe(newRunId);

    await resumeHook(token, { by: 'alice' });
    const result = await new Run(newRunId).returnValue;
    expect(result).toBe('ship:charge:o1:v2:alice');
    expect(calls.upgrade_charge).toBe(1);
    expect(calls.upgrade_ship).toBe(1);
  });

  it('keeps an open sleep, with its deadline and timer, and replays under the old identity and clock', async () => {
    const oldRunId = await startRun(SLEEP_V1, ['o2', '2s']);
    const oldWait = await until(
      () => firstOf(world, oldRunId, 'wait_created'),
      'the sleep'
    );

    deploy(SLEEP_V2);
    const upgradedAt = Date.now();
    const newRunId = await upgradeRun(world as unknown as World, oldRunId);

    // The open sleep moved over with its original deadline, and the new
    // run's workflow matched it: it drew the correlation id the old run
    // drew, so it replays the old run's random stream.
    const oldResumeAt = new Date(
      (oldWait.eventData as { resumeAt: Date }).resumeAt
    ).getTime();
    const newWaits = (await eventsOf(world, newRunId)).filter(
      (e) => e.eventType === 'wait_created'
    );
    expect(newWaits).toHaveLength(1);
    expect(newWaits[0].correlationId).toBe(oldWait.correlationId);
    expect(
      new Date((newWaits[0].eventData as { resumeAt: Date }).resumeAt).getTime()
    ).toBe(oldResumeAt);

    // Nobody wakes it: the new run's first delivery armed its timer, and it
    // completes at the old deadline.
    const result = (await new Run(newRunId).returnValue) as {
      charged: string;
      at: number;
      version: string;
    };
    const completed = await firstOf(world, newRunId, 'wait_completed');
    if (!completed) throw new Error('expected a wait_completed event');
    expect(new Date(completed.createdAt).getTime()).toBeGreaterThanOrEqual(
      oldResumeAt
    );
    expect(result.version).toBe('v2');
    expect(result.charged).toBe('charge:o2');
    expect(calls.upgrade_charge).toBe(1);

    // The clock the new code read comes from the old run's history (its
    // step outcome at the earliest), not from the time of the upgrade.
    const oldStepDone = (await eventsOf(world, oldRunId)).find(
      (e) => e.eventType === 'step_completed'
    );
    if (!oldStepDone) throw new Error('expected a step_completed event');
    expect(result.at).toBeGreaterThanOrEqual(
      new Date(oldStepDone.createdAt).getTime()
    );
    expect(result.at).toBeLessThan(upgradedAt);
  });

  it('runs a step that had not finished again on the new code', async () => {
    const oldRunId = await startRun(SLOW_V1, ['o3']);
    await until(
      async () => (calls.upgrade_slow === 1 ? true : undefined),
      'the slow step to start'
    );

    deploy(SLOW_V2);
    const newRunId = await upgradeRun(world as unknown as World, oldRunId);
    await until(
      async () => (calls.upgrade_slow === 2 ? true : undefined),
      'the slow step to start again on the new run'
    );
    releaseSlow();
    const result = await new Run(newRunId).returnValue;
    expect(result).toBe('ship:charge:o3:slow:v2');
    expect(calls.upgrade_charge).toBe(1);
  });

  it("sends its own step messages, not ones the old run's queued messages would swallow", async () => {
    // The old run's retry of `flaky` waits 60s in the queue under a key
    // built from the step's correlation id. The new run draws the same
    // correlation id, so its own retry message would carry the same key and
    // be dropped as a duplicate, unless the key names the new run.
    const oldRunId = await startRun(FLAKY_V1, ['o5']);
    await until(
      async () =>
        (await eventsOf(world, oldRunId)).some(
          (e) => e.eventType === 'step_retrying'
        )
          ? true
          : undefined,
      'the first retry'
    );

    deploy(FLAKY_V2);
    const newRunId = await upgradeRun(world as unknown as World, oldRunId);
    const result = await new Run(newRunId).returnValue;
    expect(result).toBe('ship:charge:o5:flaky:v2');
    expect(calls.upgrade_flaky).toBe(3);
    expect(calls.upgrade_charge).toBe(1);
  });

  it('cancels the new run when it could not be queued, so the upgrade can be repeated', async () => {
    const oldRunId = await startRun(HOOK_V1, ['o5']);
    const oldHook = await until(
      () => firstOf(world, oldRunId, 'hook_created'),
      'the hook'
    );
    const token = (oldHook.eventData as { token: string }).token;

    deploy(HOOK_V2);
    // Fail only the upgraded run's first message: cancelling the old run
    // sends its own.
    const queue = world.queue.bind(world);
    let failedRunId: string | undefined;
    const spy = vi
      .spyOn(world, 'queue')
      .mockImplementation(async (name, payload, opts) => {
        const message = payload as { runId?: string; recovery?: boolean };
        if (message.recovery && failedRunId === undefined) {
          failedRunId = message.runId;
          throw new Error('queue unavailable');
        }
        return queue(name, payload, opts);
      });
    await expect(
      upgradeRun(world as unknown as World, oldRunId)
    ).rejects.toThrow(/upgrading it again is safe: queue unavailable/);
    spy.mockRestore();

    if (!failedRunId) throw new Error('expected the upgrade to queue a run');
    expect((await world.runs.get(failedRunId)).status).toBe('cancelled');

    const newRunId = await upgradeRun(world as unknown as World, oldRunId);
    const hook = await until(
      () =>
        world.hooks
          .getByToken(token)
          .then((h) => (h.runId === newRunId ? h : undefined))
          .catch(() => undefined),
      'the hook on the second new run'
    );
    expect(hook.runId).toBe(newRunId);
    await resumeHook(token, { by: 'bob' });
    expect(await new Run(newRunId).returnValue).toBe('ship:charge:o5:v2:bob');
    expect(calls.upgrade_charge).toBe(1);
  });

  it('refuses a run with retention 0, leaving it running', async () => {
    deploy(SLEEP_V1);
    const { runId } = await start({ workflowId: 'workflow' }, ['o6', '1h'], {
      world: world as unknown as World,
      runtime: engine,
      experimental_retention: 0,
    });
    await until(() => firstOf(world, runId, 'wait_created'), 'the sleep');

    await expect(upgradeRun(world as unknown as World, runId)).rejects.toThrow(
      /cannot be upgraded: it keeps no data after it ends/
    );
    expect((await world.runs.get(runId)).status).toBe('running');
  });

  it('leaves the run as it was when the target does not support upgrades', async () => {
    const runId = await startRun(SLEEP_V1, ['o7', '1h']);
    await until(() => firstOf(world, runId, 'wait_created'), 'the sleep');
    const before = (await eventsOf(world, runId)).length;

    // Another deployment whose capability probe gets no answer.
    const current = await world.getDeploymentId();
    vi.spyOn(world, 'getDeploymentId').mockResolvedValue(current);
    const queue = world.queue.bind(world);
    vi.spyOn(world, 'queue').mockImplementation(async (name, payload, opts) => {
      if ((payload as { __healthCheck?: boolean }).__healthCheck) {
        throw new Error('no route to the target');
      }
      return queue(name, payload, opts);
    });

    await expect(
      upgradeRun(world as unknown as World, runId, {
        deploymentId: `${current}-next`,
      })
    ).rejects.toThrow(/it was left as it was: .*does not support run upgrades/);
    vi.restoreAllMocks();

    expect((await world.runs.get(runId)).status).toBe('running');
    expect((await eventsOf(world, runId)).length).toBe(before);
  });

  it('refuses a run on a World that does not scope correlation ids by run', async () => {
    const runId = await startRun(SLEEP_V1, ['o8', '1h']);
    await until(() => firstOf(world, runId, 'wait_created'), 'the sleep');
    const unscoped = Object.create(world, {
      capabilities: {
        value: { ...world.capabilities, runScopedCorrelationIds: undefined },
      },
    }) as World;

    await expect(upgradeRun(unscoped, runId)).rejects.toThrow(
      /cannot be upgraded: this World does not keep/
    );
    expect((await world.runs.get(runId)).status).toBe('running');
  });

  it('refuses a run that already finished, writing nothing', async () => {
    const runId = await startRun(SLEEP_V1, ['o4', '1h']);
    await until(() => firstOf(world, runId, 'wait_created'), 'the sleep');
    await wakeUpRun(world as unknown as World, runId);
    await new Run(runId).returnValue;
    const before = (await eventsOf(world, runId)).length;

    await expect(upgradeRun(world as unknown as World, runId)).rejects.toThrow(
      /cannot be upgraded: it already completed/
    );
    expect((await eventsOf(world, runId)).length).toBe(before);
  });
});
