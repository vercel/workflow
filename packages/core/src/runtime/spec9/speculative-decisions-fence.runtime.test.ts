import { withResolvers } from '@workflow/utils';
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import { getStepMetadata } from '../../step/get-step-metadata.js';
import {
  creationsOf,
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const calls: { operation: string; stepId: string }[] = [];
const externalResults = new Map<string, string>();
const TOKEN = 'speculative-fence-switch';

// An external API that stores the first result under the caller's idempotency key.
function performOperation(operation: string) {
  const { stepId } = getStepMetadata();
  calls.push({ operation, stepId });
  if (!externalResults.has(stepId)) externalResults.set(stepId, operation);
  return externalResults.get(stepId);
}

registerStepFunction('sf_prepare', async () => 1);
registerStepFunction('sf_a', async () => performOperation('a'));
registerStepFunction('sf_b', async () => performOperation('b'));

const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const prepare = step("sf_prepare"), a = step("sf_a"), b = step("sf_b");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    const first = await Promise.race([prepare().then(() => 'a'), hook.then(() => 'b')]);
    return first === 'a' ? await a() : await b();
  }${registerWorkflow()}`;

beforeEach(() => {
  calls.length = 0;
  externalResults.clear();
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', undefined);
  vi.stubEnv('VERCEL_URL', 'speculative-fence.example.test');
});
afterEach(() => {
  vi.unstubAllEnvs();
  setWorld(undefined);
});

// @lat: [[testing#Testing#Speculative decisions#Overlapping branch effects]]
it.each([
  true,
  false,
])('records the winning branch when two deliveries overlap (speculative decisions %s)', async (allow) => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', allow ? '1' : '0');
  const outcomeStarted = withResolvers<void>();
  const releaseOutcome = withResolvers<void>();
  let holdFirstOutcome = true;
  const { world, runId, start } = await setupOrchestratorRun(source, [], {
    async beforeCreate(event) {
      if (holdFirstOutcome && event.eventType === 'step_completed') {
        holdFirstOutcome = false;
        outcomeStarted.resolve();
        await releaseOutcome.promise;
      }
    },
  });
  const first = world.deliver(start);
  let second: Promise<unknown> | undefined;
  try {
    // An opted-in delivery can execute A while its prepare outcome is in flight.
    await outcomeStarted.promise;
    if (allow) await vi.waitFor(() => expect(calls[0]?.operation).toBe('a'));

    const hook = eventsOf(world, 'hook_created')[0];
    assert(hook?.correlationId, 'the first delivery created the switch hook');
    world.appendOutOfBand({
      eventType: 'hook_received',
      runId,
      correlationId: hook.correlationId,
      eventData: {
        token: TOKEN,
        payload: await dehydrateStepReturnValue('switch', runId, undefined),
      },
    });
    // The second delivery reads the hook receipt and commits B. Its write
    // advances the fence before the first delivery's outcome reaches the store.
    second = world.deliver(world.enqueue(ORCHESTRATOR_QUEUE, { runId }));
    await vi.waitFor(() =>
      expect(
        creationsOf(world).some((e) => dataOf(e)?.stepName === 'sf_b')
      ).toBe(true)
    );
  } finally {
    releaseOutcome.resolve();
    await Promise.all([first, second]);
  }
  await world.runUntilIdle();

  const creations = creationsOf(world);
  expect(creations.some((e) => dataOf(e)?.stepName === 'sf_a')).toBe(false);
  const b = creations.find((e) => dataOf(e)?.stepName === 'sf_b');
  assert(b?.correlationId, 'the second delivery recorded branch B');
  const branchCalls = allow ? ['a', 'b'] : ['b'];
  // Both functions occupy the same workflow ordinal. A downstream API
  // keyed by the documented stepId can return A's cached result to B.
  expect(calls).toEqual(
    branchCalls.map((operation) => ({ operation, stepId: b.correlationId }))
  );
  expect([...externalResults.values()]).toEqual([branchCalls[0]]);
  expect(await runResult(world)).toBe(branchCalls[0]);
});

// @lat: [[testing#Testing#Speculative decisions#Awaited inline starts]]
it('waits for the inline step start when speculative decisions are enabled but optimistic inline start is disabled', async () => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', '0');
  const startedWithoutCreation: string[] = [];
  registerStepFunction('sf_confirmed_start', async () => {
    const { stepId } = getStepMetadata();
    if (!creationsOf(world).some((e) => e.correlationId === stepId)) {
      startedWithoutCreation.push(stepId);
    }
    return true;
  });
  const workflow = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("sf_confirmed_start");
    const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
    async function workflow() {
      const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
      void hook.then(() => {});
      return await step();
    }${registerWorkflow()}`;
  const { world } = await setupOrchestratorRun(workflow, [], {
    async beforeCreate(event) {
      // Leave the start uncommitted until the next turn.
      if (event.eventType === 'step_started') {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
  });
  await world.runUntilIdle();
  expect(await runResult(world)).toBe(true);
  expect(startedWithoutCreation).toEqual([]);
});
