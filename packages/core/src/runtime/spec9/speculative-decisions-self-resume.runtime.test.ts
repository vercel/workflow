import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { afterEach, assert, expect, it, vi } from 'vitest';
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
import { handleInvocation } from '../invocations.js';
import { resumeHook } from '../resume-hook.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'speculative-self-resume';
const wakeRefusal = Object.assign(new Error('queue refused wake'), {
  status: 403,
});
const lostInvokeResponse = new Error('invoke response lost');
registerStepFunction('ssr_prepare', async (n: number) => n + 1);
registerStepFunction('ssr_resume', async () => {
  try {
    await resumeHook(TOKEN, 'poke');
  } catch (error) {
    if (error !== wakeRefusal && error !== lostInvokeResponse) throw error;
  }
});
const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const prepare = step("ssr_prepare"), resume = step("ssr_resume");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    let seen = 0;
    hook.then(() => { seen++; });
    let n = 0;
    for (let i = 0; i < 3; i++) n = await prepare(n);
    await resume();
    return seen;
  }${registerWorkflow()}`;

afterEach(() => {
  vi.unstubAllEnvs();
  setWorld(undefined);
});

// @lat: [[testing#Testing#Speculative decisions#Same-run hook receipt]]
it.each([
  { transport: 'write', outcome: 'its wake is published' },
  { transport: 'write', outcome: 'its wake is refused' },
  { transport: 'invoke', outcome: 'the executor accepts it' },
  { transport: 'invoke', outcome: 'the executor’s answer is lost' },
] as const)('consumes the step’s own hook receipt before its outcome ($transport: $outcome)', async ({
  transport,
  outcome,
}) => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'speculative-self-resume.example.test');
  const { world, runId } = await setupOrchestratorRun(source, [], {
    async beforeCreate(event) {
      if (event.eventType === 'step_completed') {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  });
  const adapter = world.asWorld();
  // The public resumeHook looks up the hook, then either commits its receipt
  // and publishes its wake, or hands the resume to the run's executor
  // (`World.invoke`). Supply the lookups missing from AppendOnlyWorld and
  // vary only how the resume travels and how it ends.
  const createdHook = () => {
    const hook = eventsOf(world, 'hook_created').find(
      (e) => dataOf(e)?.token === TOKEN
    );
    assert(hook?.correlationId, 'the workflow created the hook it resumes');
    return {
      runId,
      hookId: hook.correlationId,
      token: TOKEN,
      // Without it the resume takes the legacy write, which has no invoke.
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      createdAt: hook.createdAt,
      ownerId: 'owner',
      projectId: 'project',
      environment: 'test',
    };
  };
  adapter.hooks = {
    ...adapter.hooks,
    getByToken: async () => createdHook(),
    get: async () => createdHook(),
  };
  const publish = adapter.queue;
  let attemptedWakes = 0;
  adapter.queue = async (name, message, options) => {
    if ('hookResumeTiming' in message) {
      attemptedWakes++;
      if (outcome === 'its wake is refused') throw wakeRefusal;
    }
    return publish(name, message, options);
  };
  let invocations = 0;
  if (transport === 'invoke') {
    adapter.capabilities = { ...adapter.capabilities, invoke: true };
    // The executor commits the receipt before it answers, as a World's
    // queue handler does (`withRunInputs`).
    adapter.invoke = async (invokedRunId, input, options) => {
      invocations++;
      const result = await handleInvocation(
        adapter,
        invokedRunId,
        options?.idempotencyKey ?? '',
        input
      );
      if (outcome === 'the executor’s answer is lost') throw lostInvokeResponse;
      return result;
    };
  }
  setWorld(adapter);
  await world.runUntilIdle();
  expect(attemptedWakes).toBe(transport === 'write' ? 1 : 0);
  expect(invocations).toBe(transport === 'invoke' ? 1 : 0);
  expect(eventsOf(world, 'hook_received')).toHaveLength(1);
  expect(eventsOf(world, 'run_failed')).toHaveLength(0);
  const live = await runResult(world);

  const cold = new AppendOnlyWorld();
  const run = await adapter.runs.get(runId);
  const terminal = world.events.findIndex(
    (e) => e.eventType === 'run_completed'
  );
  cold.seedLog({ ...run, status: 'running' }, world.events.slice(0, terminal));
  setWorld(cold.asWorld());
  await workflowEntrypoint(source)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId }));
  await cold.runUntilIdle();
  expect(await runResult(cold)).toEqual(live);
  expect(live).toBe(1);
});
