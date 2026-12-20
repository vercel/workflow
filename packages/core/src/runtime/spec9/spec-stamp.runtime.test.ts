import { RUN_ERROR_CODES, WorkflowRunNotFoundError } from '@workflow/errors';
import {
  messageRunSpecVersion,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { getWorld, setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

registerStepFunction('ss_add', async (a: number, b: number) => a + b);

const workflowCode = `const add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_add");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    const a = await add(1, 2);
    await sleep("1h");
    const b = await add(a, 3);
    return b;
  }${registerWorkflow()}`;

beforeEach(() => {
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  // Every step runs from its own message, so step invocations wake the run.
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  setWorld(undefined);
});

const emptyWorkflow = `async function workflow() { return 'done'; }${registerWorkflow()}`;

it('requeues on the World that owns the run, with its stored version, even after a route was cached', async () => {
  const { world, start, runId } = await setupOrchestratorRun(
    emptyWorkflow,
    [],
    { runSpecVersion: SPEC_VERSION_RATE_LIMITS }
  );
  const cached = await getWorld();
  cached.capabilities = { ...cached.capabilities, maxConcurrency: true };
  const active = world.asWorld();
  active.capabilities = cached.capabilities;
  setWorld(active);
  vi.spyOn(active, 'queue').mockRejectedValueOnce(new Error('queue offline'));
  await expect(world.deliver(start)).rejects.toThrow('queue offline');
  expect(eventsOf(world, 'run_started')).toHaveLength(0);
  await world.runUntilIdle();
  expect(world.queueCalls).toMatchObject([
    {
      queueName: start.queueName,
      message: { runId, runSpecVersion: SPEC_VERSION_RATE_LIMITS },
      opts: { deploymentId: 'dpl_test', specVersion: SPEC_VERSION_RATE_LIMITS },
    },
  ]);
  expect(await runResult(world)).toBe('done');
});

it('never replays an unkeyed wake when the routing read misses the run', async () => {
  const { world, start, runId } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = { ...adapter.capabilities, maxConcurrency: true };
  const missing = new WorkflowRunNotFoundError(runId);
  vi.spyOn(adapter.runs, 'get').mockRejectedValueOnce(missing);
  await expect(world.deliver(start)).rejects.toThrow(WorkflowRunNotFoundError);
  expect(world.creates).toHaveLength(0);
  await world.runUntilIdle();
  expect(world.queueCalls).toHaveLength(1);
  expect(await runResult(world)).toBe('done');
});

it('leaves a misrouted unstamped wake to the deployment guard', async () => {
  vi.stubEnv('WORKFLOW_DEPLOYMENT_MISMATCH_MAX_RETRIES', '0');
  const { world, start } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = {
    ...adapter.capabilities,
    maxConcurrency: true,
    deploymentAffinity: true,
  };
  adapter.getDeploymentId = async () => 'dpl_elsewhere';
  await world.deliver(start);
  expect(world.queueCalls).toHaveLength(0);
  expect(eventsOf(world, 'run_failed')).toMatchObject([
    { eventData: { errorCode: RUN_ERROR_CODES.DEPLOYMENT_MISMATCH } },
  ]);
});

describe.each([
  'node',
  'quickjs',
] as const)('spec stamps on a spec 9 run (%s engine)', (engine) => {
  it('stamps every message it sends with the run spec version', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Every message the run's deliveries send names its spec version, so
    // the World can key and serialize it without reading the run.
    const { world } = await setupOrchestratorRun(workflowCode, [], {}, engine);
    const before = world.queueCalls.length;
    for (let i = 0; i < 20 && world.held.length > 0; i++) {
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      await world.deliver(world.held[0]!);
    }
    expect(await runResult(world)).toBe(6);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);

    const sent = world.queueCalls.slice(before);
    // Step outcomes woke the run, and on the node engine the sleep armed a
    // timer. (The QuickJS replay clock trails the faked Date here, so its
    // sleep's resumeAt is already past when it is created, and the delivery
    // completes it without a timer.)
    expect(
      sent.some((call) => (call.message as { stepId?: string }).stepId)
    ).toBe(true);
    expect(
      sent.some(
        (call) =>
          (call.message as { waitContinuation?: unknown }).waitContinuation
      )
    ).toBe(engine === 'node');
    expect(
      sent.some(
        (call) =>
          !(call.message as { stepId?: string }).stepId &&
          !(call.message as { waitContinuation?: unknown }).waitContinuation
      )
    ).toBe(true);
    for (const call of sent) {
      expect(messageRunSpecVersion(call.message)).toBe(
        SPEC_VERSION_SINGLE_ORCHESTRATOR
      );
    }
  });
});
