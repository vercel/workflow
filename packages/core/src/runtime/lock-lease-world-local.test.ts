/**
 * The `experimental_lock()` lease rule on the Local World, driven by the real
 * runtime and world-local's own lock store and queue: it is enforced by the
 * SDK, so it behaves as on the append-only test World
 * (`spec9/lock-lease.runtime.test.ts`). A step that runs past the lease
 * finishes; the next step throws `LockLostError` and writes nothing; a
 * release after that reports the lease ran out; a retry that would start
 * after the lease passed fails with `LockLostError` without running.
 *
 * Time moves forward only inside steps (the fake clock jumps past the lease
 * while a body runs), as for a step that ran longer than the lease.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Event, World } from '@workflow/world';
import { SPEC_VERSION_LOCKS } from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import { workflowEntrypoint } from '../runtime.js';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../serialization.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const LEASE_MS = 60_000;

const ran = new Map<string, number>();
const count = (name: string) => ran.set(name, (ran.get(name) ?? 0) + 1);

registerStepFunction('lwl_pass_lease', async () => {
  count('lwl_pass_lease');
  vi.setSystemTime(Date.now() + LEASE_MS + 30_000);
  return 'passed';
});
registerStepFunction('lwl_work', async (label: string) => {
  count(`lwl_work:${label}`);
  return `worked ${label}`;
});
registerStepFunction('lwl_flaky', async () => {
  count('lwl_flaky');
  if (ran.get('lwl_flaky') === 1) {
    vi.setSystemTime(Date.now() + LEASE_MS + 30_000);
    throw new Error('flaky');
  }
  return 'flaky done';
});

const CODE = `
  const lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const passLease = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lwl_pass_lease");
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lwl_work");
  const flaky = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lwl_flaky");
  async function workflow(key, mode) {
    const slot = await lock(key, { lease: "1m" });
    const caught = {};
    if (mode === "retry") {
      try {
        await flaky();
      } catch (error) {
        caught.retry = error.name + ":" + error.fencingToken;
      }
    } else {
      await passLease();
      try {
        await work("under-lock");
      } catch (error) {
        caught.step = error.name + ":" + error.fencingToken;
      }
      try {
        await sleep("1s");
      } catch (error) {
        caught.sleep = error.name;
      }
    }
    const released = await slot.release();
    const reconciled = await work("reconcile");
    return { caught, released, reconciled, token: slot.fencingToken };
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);`;

describe.each([
  'node',
  'quickjs',
] as const)('the lock lease rule on the Local World (%s)', (engine) => {
  let dataDir: string;
  let world: LocalWorld | undefined;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dataDir = await mkdtemp(join(tmpdir(), 'wf-lock-lease-'));
  });

  afterEach(async () => {
    setWorld(undefined);
    await world?.close();
    world = undefined;
    vi.useRealTimers();
    ran.clear();
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  async function run(mode: 'step' | 'retry') {
    world = createWorld({ dataDir });
    world.registerHandler('__wkf_workflow_', workflowEntrypoint(CODE));
    setWorld(world as unknown as World);
    await world.start();
    const created = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_LOCKS,
      eventData: {
        deploymentId: 'dpl_lock_lease',
        workflowName: 'workflow',
        input: await dehydrateWorkflowArguments(
          [`lease:${mode}`, mode],
          'wrun_',
          undefined,
          []
        ),
        executionContext: { workflowVm: engine },
      },
    });
    const runId = created.run?.runId as string;
    await world.queue('__wkf_workflow_workflow', { runId });
    const local = world;
    await vi.waitFor(
      async () => {
        expect((await local.runs.get(runId)).status).toBe('completed');
      },
      { timeout: 20_000, interval: 25 }
    );
    const { data } = await local.events.list({
      runId,
      pagination: { sortOrder: 'asc', limit: 1000 },
    });
    const completed = data.find(
      (event: Event) => event.eventType === 'run_completed'
    ) as Event & { eventData: { output: Uint8Array } };
    const result = (await hydrateWorkflowReturnValue(
      completed.eventData.output,
      runId,
      undefined,
      []
    )) as {
      caught: Record<string, string>;
      released: unknown;
      reconciled: string;
      token: number;
    };
    return { events: data as Event[], result };
  }

  it('lets the running step finish and throws on the next step and a sleep', async () => {
    const { events, result } = await run('step');
    expect(result).toEqual({
      caught: {
        step: `LockLostError:${result.token}`,
        sleep: 'LockLostError',
      },
      released: { released: false, leaseExpired: true },
      reconciled: 'worked reconcile',
      token: result.token,
    });
    expect(ran.get('lwl_work:under-lock')).toBeUndefined();
    expect(events.filter((e) => e.eventType === 'wait_created')).toHaveLength(
      0
    );
  }, 30_000);

  it('fails a retry that would start after the lease passed, without running it', async () => {
    const { events, result } = await run('retry');
    expect(result.caught).toEqual({ retry: `LockLostError:${result.token}` });
    expect(result.released).toEqual({ released: false, leaseExpired: true });
    expect(ran.get('lwl_flaky')).toBe(1);
    expect(events.filter((e) => e.eventType === 'step_retrying')).toHaveLength(
      1
    );
  }, 30_000);
});
