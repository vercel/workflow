import type { BatchEventRequest } from '@workflow/world';
import { afterEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import {
  dataOf,
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const token = 'partial-batch-stop';
registerStepFunction('partial_batch_increment', async (n: number) => n + 1);
const workflow = `const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('partial_batch_increment');
  const createHook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')];
  async function workflow() {
    let stop = false;
    createHook({ token: ${JSON.stringify(token)} }).then(() => { stop = true; });
    let n = 0;
    while (!stop && n < 20) n = await step(n);
    return n;
  }${registerWorkflow()}`;

afterEach(() => {
  vi.unstubAllEnvs();
  setWorld(undefined);
});

// @lat: [[testing#Testing#Speculative decisions#Partial event batches]]
it.each([
  false,
  true,
])('recovers from a refused step outcome on a World with per-entity batch ordering (speculative decisions %s)', async (speculative: boolean) => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', speculative ? '1' : '0');
  vi.stubEnv('VERCEL_URL', 'partial-batch.example.test');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  let refusedStepId: string | undefined;
  const { world, runId, start } = await setupOrchestratorRun(workflow, [], {
    // The next step is decided while the previous write is in flight, so
    // the writer can coalesce its start with the preceding step's outcome.
    createDelayMs: 45,
    beforeCreate(
      data: { eventType: string; correlationId?: string },
      _params,
      source
    ) {
      if (
        !source?.batch &&
        !refusedStepId &&
        data.eventType === 'step_completed'
      ) {
        refusedStepId = data.correlationId;
        throw new Error('Step outcome write temporarily unavailable');
      }
    },
  });
  const adapter = world.asWorld();
  const appendBatch = adapter.events.createBatch!.bind(adapter.events);
  adapter.events.createBatch = async (id, batch, params) => {
    const refused = batch.findIndex(
      ({ event }) => event.eventType === 'step_completed'
    );
    if (refusedStepId || refused < 0) return appendBatch(id, batch, params);
    refusedStepId = batch[refused]!.event.correlationId;

    // The spec 9 Storage.events contract permits independent outcomes for
    // distinct entities. Seal this failed item's slot and refuse subsequent
    // items for the same correlationId. Preserve other entities and marks.
    const stored = batch.map((item, index) =>
      index >= refused && item.event.correlationId === refusedStepId
        ? ({
            event: { eventType: 'noop', specVersion: 9 },
          } as unknown as BatchEventRequest)
        : item
    );
    const result = await appendBatch(id, stored, params);
    return {
      ...result,
      results: result.results.map((item, index) =>
        stored[index] === batch[index]
          ? item
          : {
              status: 503,
              error: 'event-write-failed',
              message: 'Step outcome write temporarily unavailable',
            }
      ),
    };
  };
  setWorld(adapter);
  await world.deliver(start).catch(() => {});
  expect(refusedStepId).toBeDefined();
  const outcomes = eventsOf(world, 'step_completed');
  expect(outcomes.some((e) => e.correlationId === refusedStepId)).toBe(false);

  // The hook arrives before redelivery. The retry should finish the step
  // awaiting its outcome, observe the stop, and complete the workflow.
  const hook = eventsOf(world, 'hook_created').find(
    (e) => dataOf(e)?.token === token
  )!;
  world.appendOutOfBand({
    eventType: 'hook_received',
    runId,
    correlationId: hook.correlationId,
    eventData: {
      token,
      payload: await dehydrateStepReturnValue('stop', runId, undefined),
    },
  });
  if (!world.held.some((message) => message.messageId === start.messageId)) {
    world.held.push({ ...start, deliveryCount: 2 });
  }
  await world.runUntilIdle();
  expect(
    eventsOf(world, 'run_failed').map((e) => dataOf(e)?.errorCode)
  ).toEqual([]);
  expect(await runResult(world)).toBe(1);
}, 15_000);
