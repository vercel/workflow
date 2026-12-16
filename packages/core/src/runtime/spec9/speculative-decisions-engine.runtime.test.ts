/**
 * Which engine replays a run that makes speculative decisions, on a workflow
 * whose path depends on the clock. The two engines read the workflow clock
 * by different rules (see the README, "The clock gate"), and a log written
 * with marks makes the readings differ, so only a run that records its
 * engine makes speculative decisions.
 */
import { withResolvers } from '@workflow/utils';
import { type Event, eventIdToSlot } from '@workflow/world';
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const WAKE_TOKEN = 'speculative-engine-wake';
const RACE_TOKEN = 'speculative-engine-race';
/**
 * How far apart the test keeps the times of the events the workflow's two
 * clock readings come from: the racing payload is this much older than the
 * creation it lands below, and the workflow compares against half of it.
 * The first delivery runs with the system clock twice this far back, so the
 * payload is still newer than everything that delivery wrote.
 */
const GAP_MS = 60_000;

let secondCreated = withResolvers<void>();

registerStepFunction('sde_second', async () => {
  // Returns once its own creation has committed, so its outcome is decided
  // with the creation, and the payload below it, in the log.
  await secondCreated.promise;
  return 'second';
});
registerStepFunction('sde_early', async () => 'early');
registerStepFunction('sde_late', async () => 'late');

// A step races a hook's payload, and the workflow reads the clock after
// each. Which of two steps it then calls depends on the two readings. It
// returns the step it chose with what that step returned.
const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const second = step("sde_second");
  const early = step("sde_early"), late = step("sde_late");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const wake = createHook({ token: ${JSON.stringify(WAKE_TOKEN)} });
    const race = createHook({ token: ${JSON.stringify(RACE_TOKEN)} });
    const atPayload = race.then(() => Date.now());
    await wake;
    await second();
    const afterStep = Date.now();
    const payloadAt = await atPayload;
    const chosen = afterStep - payloadAt >= ${GAP_MS / 2} ? "late" : "early";
    return [chosen, chosen === "late" ? await late() : await early()];
  }${registerWorkflow()}`;

const slotOf = (event: Event): number => {
  const slot = eventIdToSlot(event.eventId);
  assert(slot !== null, `no slot in ${event.eventId}`);
  return slot;
};
const stepNameOf = (event: { eventData?: unknown }) =>
  (event.eventData as { stepName?: string } | undefined)?.stepName;

beforeEach(() => {
  secondCreated = withResolvers<void>();
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'speculative-engine.example.test');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  secondCreated.resolve();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
});

/**
 * Lives the run on the node engine. The first delivery creates both hooks
 * and waits. The second is woken by the first hook's payload and creates
 * `second`. The racing payload lands below that creation, with a time
 * {@link GAP_MS} before it.
 */
async function live(engine: 'node' | null) {
  const payload = await dehydrateStepReturnValue(
    { ok: true },
    'unused',
    undefined
  );
  const hookEvent = (token: string) => {
    const created = eventsOf(world, 'hook_created').find(
      (event) => dataOf(event)?.token === token
    );
    assert(created, `hook ${token} was created`);
    return {
      eventType: 'hook_received',
      runId,
      correlationId: created.correlationId,
      eventData: { token, payload },
    } as unknown as Partial<Event>;
  };
  let raced: Event | undefined;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() - 2 * GAP_MS);
  const { world, runId, start } = await setupOrchestratorRun(
    source,
    [],
    {
      beforeCreate(event, params) {
        if (raced || stepNameOf(event) !== 'sde_second') return;
        // A creation written ahead carries the time the workflow used.
        const createdAt = +(params?.occurredAt ?? new Date());
        raced = world.appendOutOfBand(
          hookEvent(RACE_TOKEN),
          new Date(createdAt - GAP_MS)
        );
      },
      afterCommit(committed) {
        if (committed.some((event) => stepNameOf(event) === 'sde_second')) {
          secondCreated.resolve();
        }
      },
    },
    engine
  );
  await world.deliver(start);
  await world.runUntilIdle();
  world.appendOutOfBand(hookEvent(WAKE_TOKEN));
  vi.useRealTimers();

  await world.deliver(world.enqueue(ORCHESTRATOR_QUEUE, { runId }));
  await world.runUntilIdle();
  assert(raced, 'the racing payload was written');
  expect(eventsOf(world, 'run_failed')).toEqual([]);
  const created = eventsOf(world, 'step_started').find(
    (event) => stepNameOf(event) === 'sde_second'
  );
  assert(created, 'the step was created');
  expect(slotOf(raced)).toBeLessThan(slotOf(created));
  return { world, runId, raced, created };
}

/**
 * Replays the run's committed log from cold, with the run's own stamp or
 * the one given.
 */
async function replay(
  world: AppendOnlyWorld,
  runId: string,
  executionContext?: Record<string, unknown>
) {
  const cold = new AppendOnlyWorld();
  const run = await world.asWorld().runs.get(runId);
  cold.seedLog(
    {
      ...run,
      ...(executionContext ? { executionContext } : {}),
      status: 'running',
    },
    world.events.slice(
      0,
      world.events.findIndex((event) => event.eventType === 'run_completed')
    )
  );
  setWorld(cold.asWorld());
  await workflowEntrypoint(source)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId }));
  await cold.runUntilIdle();
  return cold;
}

/**
 * The run records no engine, so the process that handles a delivery picks
 * one, and here a replay runs on QuickJS after the run was lived on node.
 * The run makes no speculative decisions: its log carries no mark, both
 * engines read it in slot order, and both read the same clock.
 */
// @lat: [[testing#Testing#Speculative decisions#Run with no recorded engine]]
it('makes no speculative decisions on a run that records no engine, so either engine replays it', async () => {
  const { world, runId } = await live(null);
  expect(
    world.events.filter((event) => event.consumedThrough !== undefined)
  ).toEqual([]);
  expect(await runResult(world)).toEqual(['late', 'late']);

  vi.stubEnv('WORKFLOW_VM', 'quickjs');
  const cold = await replay(world, runId);
  expect(eventsOf(cold, 'run_failed')).toEqual([]);
  expect(await runResult(cold)).toEqual(await runResult(world));
});

/**
 * The run records the node engine and makes speculative decisions: the
 * creation of `second` is written ahead with a mark below the racing
 * payload, so the workflow consumes the payload after it. A replay stays on
 * node whatever `WORKFLOW_VM` says where it runs.
 *
 * The same log on QuickJS, which only a changed stamp reaches, reads a
 * later clock at the payload (its clock moves on the creation, node's does
 * not) and chooses the other step. It must reject the mismatched step
 * instead of returning the first one's outcome as the second one's.
 */
// @lat: [[testing#Testing#Speculative decisions#Run that records its engine]]
it('replays a run that records its engine on that engine, whatever engine the process names', async () => {
  const { world, runId, raced, created } = await live('node');
  expect(created.consumedThrough).toBeLessThan(slotOf(raced));
  expect(await runResult(world)).toEqual(['late', 'late']);

  vi.stubEnv('WORKFLOW_VM', 'quickjs');
  const cold = await replay(world, runId);
  expect(eventsOf(cold, 'run_failed')).toEqual([]);
  expect(await runResult(cold)).toEqual(await runResult(world));

  const run = await world.asWorld().runs.get(runId);
  const changed = await replay(world, runId, {
    ...run.executionContext,
    workflowVm: 'quickjs',
  });
  const failed = eventsOf(changed, 'run_failed');
  expect(failed).toHaveLength(1);
  expect(dataOf(failed[0])?.errorCode).toBe('CORRUPTED_EVENT_LOG');
  expect(eventsOf(changed, 'run_completed')).toHaveLength(0);

  const aligned = await replay(world, runId, {
    ...run.executionContext,
    workflowVm: 'quickjs',
    quickjsClock: 'delivery',
  });
  expect(eventsOf(aligned, 'run_failed')).toEqual([]);
  expect(await runResult(aligned)).toEqual(await runResult(world));
});
