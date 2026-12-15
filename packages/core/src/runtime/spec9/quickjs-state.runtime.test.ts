import { afterEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import * as recovery from '../../serialization/state-recovery.js';
import {
  dehydrateStepReturnValue,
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
import { getWorld, setWorld } from '../world.js';
import { getParkedQuickJSSnapshot } from './quickjs-parked-cache.js';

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
  'node',
] as const)('shares frozen versions written by %s across engines and step workers', async (engine) => {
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
  if (engine === 'quickjs')
    await vi.waitUntil(() => getParkedQuickJSSnapshot(active, runId));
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
  if (engine === 'quickjs') expect(rebuild).toHaveBeenCalledTimes(1);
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
