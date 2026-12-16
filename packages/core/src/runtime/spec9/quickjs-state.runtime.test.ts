import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorld } from '@workflow/world-local';
import { afterEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import * as recovery from '../../serialization/state-recovery.js';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
  prepareReplayPayload,
} from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { runWorkflowWithQuickJS as runSpec8 } from '../spec8/quickjs-entrypoint.js';
import { getWorld, setWorld } from '../world.js';
import {
  getParkedQuickJSSnapshot,
  takeParkedInlineState,
} from './quickjs-parked-cache.js';

registerStepFunction(
  'frozen_append',
  async (items: readonly object[], content: string) => {
    if (!Object.isFrozen(items) || !Object.isFrozen(items[0]))
      throw new Error('mutable input');
    return Object.freeze([...items, Object.freeze({ content })]);
  }
);

const code = `
const append = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("frozen_append");
const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
async function workflow() {
  const start = Object.freeze([Object.freeze({content:"a".repeat(4096)})]);
  const first = await append(start, "one");
  const payload = await createHook({token:"state"});
  const updated = Object.freeze([...first, Object.freeze({content:payload})]);
  const next = await append(updated, "two");
  const last = await append(next, "three");
  return [Object.isFrozen(first), Object.isFrozen(next[2]), first[0] === last[0], last[2].content, last.length];
}${registerWorkflow()}`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

it.each([
  'quickjs',
  'cold-mirror',
  'node',
] as const)('shares frozen versions written by %s across engines and step workers', async (mode) => {
  const engine = mode === 'cold-mirror' ? 'quickjs' : mode;
  const other = engine === 'quickjs' ? 'node' : 'quickjs';
  vi.stubEnv('WORKFLOW_VM', other);
  vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MIN_EVENTS', '1');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
  const rebuild = vi.spyOn(recovery, 'recoverStateContext');
  const { world, runId, start } = await setupOrchestratorRun(
    code,
    [],
    {},
    engine
  );
  await world.deliver(start);
  const active = await getWorld();
  if (engine === 'quickjs') {
    const parked = await vi.waitUntil(() =>
      getParkedQuickJSSnapshot(active, runId)
    );
    if (mode === 'cold-mirror') {
      if ('session' in parked.data) throw new Error('Expected parked bytes');
      expect(takeParkedInlineState(active, runId, parked.data)).toBeDefined();
      expect(takeParkedInlineState(active, runId, parked.data)).toBeUndefined();
    }
  }
  const before = world.listCalls.length;
  const text = 'b'.repeat(1024);
  const hook = eventsOf(world, 'hook_created')[0];
  const event = world.appendOutOfBand({
    eventType: 'hook_received',
    runId,
    correlationId: hook.correlationId,
    eventData: {
      token: 'state',
      payload: await dehydrateStepReturnValue(text, runId, undefined),
    },
  });
  await world.deliver(
    world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      wakeEventId: event.eventId,
      requestedAt: new Date(),
    })
  );
  expect(await runResult(world)).toEqual([true, true, true, text, 5]);
  if (engine === 'quickjs') {
    expect(rebuild).toHaveBeenCalledTimes(mode === 'cold-mirror' ? 1 : 0);
    if (mode === 'quickjs') {
      const forward = world.listCalls
        .slice(before)
        .filter(
          (call) =>
            (call.pagination as { sortOrder?: string })?.sortOrder !== 'desc'
        );
      expect(forward.length).toBeGreaterThan(0);
      for (const call of forward)
        expect(call.pagination).toMatchObject({ cursor: expect.any(String) });
    }
  }
  const outputs = await Promise.all(
    eventsOf(world, 'step_completed').map(async (row) => {
      const prepared = await prepareReplayPayload(
        dataOf(row)?.result as Uint8Array,
        undefined
      );
      return new TextDecoder().decode(prepared.data as Uint8Array);
    })
  );
  expect(outputs[0]).toContain('"full"');
  expect(outputs[1]).toContain('"patch"');
  expect(outputs[2]).toContain('"patch"');
  expect(outputs[2].length).toBeLessThan(1024);
  const inputs = eventsOf(world, 'step_started').map((row) =>
    new TextDecoder().decode(dataOf(row)?.input as Uint8Array)
  );
  expect(inputs[1]).toContain('StateSrcV1');
  expect(inputs[2]).toContain('"ref"');
  const cold = new AppendOnlyWorld();
  const run = await world.asWorld().runs.get(runId);
  cold.seedLog(
    {
      ...run,
      status: 'running',
      executionContext: { ...run.executionContext, workflowVm: other },
    },
    world.events.slice(
      0,
      world.events.findIndex((event) => event.eventType === 'run_completed')
    )
  );
  setWorld(cold.asWorld());
  await workflowEntrypoint(code)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId }));
  expect(await runResult(cold)).toEqual(await runResult(world));
});

it('uses the spec 8 inline mirror for dependent steps', async () => {
  const rebuild = vi.spyOn(recovery, 'recoverStateContext');
  const source = code.replace(
    'await createHook({token:"state"})',
    '"from workflow"'
  );
  const dir = await mkdtemp(join(tmpdir(), 'quickjs-state-'));
  const world = createWorld({ dataDir: dir });
  setWorld(world);
  try {
    const input = await dehydrateWorkflowArguments([], 'run', undefined);
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: 8,
      eventData: { deploymentId: 'dpl_test', workflowName: 'workflow', input },
    });
    if (!run) throw new Error('Missing run');
    await world.events.create(run.runId, {
      eventType: 'run_started',
      specVersion: 8,
      eventData: {},
    });
    await runSpec8({
      workflowName: 'workflow',
      workflowRun: await world.runs.get(run.runId),
      workflowCode: source,
    });
    const completed = await world.runs.get(run.runId, { resolveData: 'all' });
    expect(completed.status).toBe('completed');
    expect(
      await hydrateWorkflowReturnValue(completed.output, run.runId, undefined)
    ).toEqual([true, true, true, 'from workflow', 5]);
    expect(rebuild).not.toHaveBeenCalled();
  } finally {
    await world.close?.();
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});
