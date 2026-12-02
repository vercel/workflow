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
import { resumeHook } from '../resume-hook.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'speculative-self-resume';
const wakeRefusal = Object.assign(new Error('queue refused wake'), {
  status: 403,
});
registerStepFunction('ssr_prepare', async (n: number) => n + 1);
registerStepFunction('ssr_resume', async () => {
  try {
    await resumeHook(TOKEN, 'poke');
  } catch (error) {
    if (error !== wakeRefusal) throw error;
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
  'published',
  'refused',
] as const)('consumes the step’s own hook receipt before its outcome when its wake is %s', async (wake) => {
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
  // The public resumeHook looks up the hook, commits its receipt, then publishes
  // its wake. Supply the lookup missing from AppendOnlyWorld and vary only the wake.
  adapter.hooks = {
    ...adapter.hooks,
    async getByToken(token) {
      const hook = eventsOf(world, 'hook_created').find(
        (e) => dataOf(e)?.token === token
      );
      assert(hook?.correlationId, 'the workflow created the hook it resumes');
      return {
        runId,
        hookId: hook.correlationId,
        token,
        createdAt: hook.createdAt,
        ownerId: 'owner',
        projectId: 'project',
        environment: 'test',
      };
    },
  };
  const publish = adapter.queue;
  let attemptedWakes = 0;
  adapter.queue = async (name, message, options) => {
    if ('hookResumeTiming' in message) {
      attemptedWakes++;
      if (wake === 'refused') throw wakeRefusal;
    }
    return publish(name, message, options);
  };
  setWorld(adapter);
  await world.runUntilIdle();
  expect(attemptedWakes).toBe(1);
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
