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
let bodies = 0;
const bodyWaiters: Array<() => void> = [];
registerStepFunction('partial_batch_increment', async (n: number) => {
  bodies++;
  for (const wake of bodyWaiters.splice(0)) wake();
  return n + 1;
});
/** Resolves once `count` step bodies have started in the current test. */
async function bodiesStarted(count: number): Promise<void> {
  while (bodies < count) {
    await new Promise<void>((wake) => bodyWaiters.push(wake));
  }
}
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
  { barrier: true, speculative: true },
  { barrier: true, speculative: false },
  { barrier: false, speculative: true },
  { barrier: false, speculative: false },
])('recovers from a refused step outcome (batch outcome barrier $barrier, speculative decisions $speculative)', async ({
  barrier,
  speculative,
}) => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', speculative ? '1' : '0');
  vi.stubEnv('VERCEL_URL', 'partial-batch.example.test');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  bodies = 0;
  let refusedStepId: string | undefined;
  let refusedInBatch = false;
  let heldFirstStart = false;
  const unavailable = 'Step outcome write temporarily unavailable';
  const { world, runId, start } = await setupOrchestratorRun(workflow, [], {
    batchOutcomeBarrier: barrier,
    // With speculative decisions the answer to the first step's start is
    // held until the second body has started: the workflow has then decided
    // the next step from the first outcome while a write is in flight, so
    // the writer can coalesce that outcome with the start decided from it.
    async afterCommit(committed) {
      if (
        speculative &&
        !heldFirstStart &&
        committed.some((e) => e.eventType === 'step_started')
      ) {
        heldFirstStart = true;
        await bodiesStarted(2);
      }
    },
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
        throw new Error(unavailable);
      }
    },
    // The first outcome sent in a batch is refused, and the World decides
    // what becomes of the items behind it.
    refuseBatched(event) {
      if (refusedStepId || event.eventType !== 'step_completed') {
        return undefined;
      }
      refusedStepId = event.correlationId;
      refusedInBatch = true;
      return { status: 503, error: 'event-write-failed', message: unavailable };
    },
  });
  await world.deliver(start).catch(() => {});
  expect(refusedStepId).toBeDefined();
  // Only a World that keeps the barrier is sent an outcome and the write
  // decided from it in one batch.
  expect(refusedInBatch).toBe(barrier && speculative);
  const outcomes = eventsOf(world, 'step_completed');
  expect(outcomes.some((e) => e.correlationId === refusedStepId)).toBe(false);
  // Nothing decided from the refused outcome is in the log.
  const refusedAt = world.events.findLastIndex(
    (e) => e.correlationId === refusedStepId
  );
  expect(
    world.events
      .slice(refusedAt + 1)
      .filter((e) => e.eventType.startsWith('step_'))
  ).toEqual([]);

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
