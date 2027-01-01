/**
 * The disposable `experimental_lock()` call on the Local World, driven by
 * the real runtime and world-local's own lock store and queue
 * (`spec9/lock-disposable.runtime.test.ts` covers it on the append-only test
 * World). The run holds a key, makes a second call on it that has to wait,
 * gives up on that call after a short sleep and disposes of it, then gives
 * the first slot back: the World hands the slot to the abandoned call, which
 * the runtime claims and releases at once. A step that runs past that slot's
 * lease, and the step after it, both run: the run never held it.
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

registerStepFunction('ldl_pass_lease', async () => {
  vi.setSystemTime(Date.now() + LEASE_MS + 30_000);
  return 'passed';
});
registerStepFunction('ldl_work', async (label: string) => `worked ${label}`);

const CODE = `
  const lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const passLease = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ldl_pass_lease");
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ldl_work");
  const disposeSymbol = typeof Symbol.asyncDispose === "symbol" ? Symbol.asyncDispose : Symbol.for("Symbol.asyncDispose");
  async function workflow(key) {
    const first = await lock(key, { lease: "1m" });
    let outcome;
    const acquiring = lock(key, { lease: "1m" });
    try {
      const second = await Promise.race([acquiring, sleep("1s").then(() => null)]);
      outcome = second === null ? "skipped" : "held";
    } finally {
      await acquiring[disposeSymbol]();
    }
    // Hands the slot to the abandoned call, which gives it back at once.
    await first.release();
    const late = await acquiring;
    const passed = await passLease();
    const after = await work("after");
    return { outcome, passed, after, lateToken: late.fencingToken };
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);`;

describe.each([
  'node',
  'quickjs',
] as const)('the disposable lock call on the Local World (%s)', (engine) => {
  let dataDir: string;
  let world: LocalWorld | undefined;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dataDir = await mkdtemp(join(tmpdir(), 'wf-lock-disposable-'));
  });

  afterEach(async () => {
    setWorld(undefined);
    await world?.close();
    world = undefined;
    vi.useRealTimers();
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('releases a slot granted after the call was disposed of, and never holds it', async () => {
    world = createWorld({ dataDir });
    world.registerHandler('__wkf_workflow_', workflowEntrypoint(CODE));
    setWorld(world as unknown as World);
    await world.start();
    const created = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_LOCKS,
      eventData: {
        deploymentId: 'dpl_lock_disposable',
        workflowName: 'workflow',
        input: await dehydrateWorkflowArguments(
          ['disposable'],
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
        expect(['completed', 'failed']).toContain(
          (await local.runs.get(runId)).status
        );
      },
      { timeout: 20_000, interval: 25 }
    );
    const { data } = await local.events.list({
      runId,
      pagination: { sortOrder: 'asc', limit: 1000 },
    });
    const events = data as Event[];
    const of = (type: string) => events.filter((e) => e.eventType === type);
    expect(of('run_failed')).toHaveLength(0);
    const completed = of('run_completed')[0] as Event & {
      eventData: { output: Uint8Array };
    };
    const result = (await hydrateWorkflowReturnValue(
      completed.eventData.output,
      runId,
      undefined,
      []
    )) as { lateToken: number };
    expect(result).toEqual({
      outcome: 'skipped',
      passed: 'passed',
      after: 'worked after',
      lateToken: expect.any(Number),
    });
    // Both slots were acquired and given back, the late one by its token.
    expect(of('lock_acquired')).toHaveLength(2);
    const released = of('lock_released') as (Event & {
      eventData: { fencingToken: number; released?: boolean };
    })[];
    expect(released).toHaveLength(2);
    expect(released[1]!.eventData).toMatchObject({
      fencingToken: result.lateToken,
      released: true,
    });
  }, 30_000);
});
