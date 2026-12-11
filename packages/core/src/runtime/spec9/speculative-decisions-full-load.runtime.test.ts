/**
 * A full load of the log while an inline step's outcome is written ahead and
 * unanswered, as a whole delivery. The sequence is fixed with gates; the one
 * wait that is not a gate is checked by an assertion on the committed log.
 */
import { withResolvers } from '@workflow/utils';
import {
  type Event,
  eventIdToSlot,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowRun,
} from '@workflow/world';
import { ulid } from 'ulid';
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
} from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/**
 * How long the held read waits for the released body's outcome to be written
 * ahead. Nothing outside the delivery shows when that happens, so the test
 * asserts afterwards that the outcome was decided before the read answered.
 */
const OUTCOME_PLACED_MS = 100;
const TOKEN = 'speculative-full-load-hook';

let firstEntered = withResolvers<void>();
let firstRelease = withResolvers<void>();
let keeperEntered = withResolvers<void>();
let keeperRelease = withResolvers<void>();
let queuedEntered = withResolvers<void>();
let queuedRelease = withResolvers<void>();

registerStepFunction('sfl_first', async () => {
  firstEntered.resolve();
  await firstRelease.promise;
  return 'first';
});
registerStepFunction('sfl_second', async () => 'second');
registerStepFunction('sfl_keeper', async () => {
  keeperEntered.resolve();
  await keeperRelease.promise;
  return 'keeper';
});
registerStepFunction('sfl_after_keeper', async () => 'after-keeper');
registerStepFunction('sfl_trigger', async () => 'trigger');
registerStepFunction('sfl_queued', async () => {
  queuedEntered.resolve();
  await queuedRelease.promise;
  return 'queued';
});

// Four branches under an inline limit of three: `first`, `keeper` and
// `trigger` run in the delivery, `queued` goes to the queue. `trigger`
// returns at once, which sends the delivery's loop around while the other
// two bodies are still running.
const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const first = step("sfl_first"), second = step("sfl_second");
  const keeper = step("sfl_keeper"), afterKeeper = step("sfl_after_keeper");
  const trigger = step("sfl_trigger"), queued = step("sfl_queued");
  async function workflow() {
    const a = (async () => { await first(); return await second(); })();
    const k = (async () => { await keeper(); return await afterKeeper(); })();
    return await Promise.all([a, k, trigger(), queued()]);
  }${registerWorkflow()}`;

// The same branches, with the fourth one waiting on a hook in place of a
// queued step. Its payload resumes a branch that records a wait.
const hookSource = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const first = step("sfl_first"), second = step("sfl_second");
  const keeper = step("sfl_keeper"), afterKeeper = step("sfl_after_keeper");
  const trigger = step("sfl_trigger");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    const h = (async () => { await hook; await sleep("1ms"); return "hook"; })();
    const a = (async () => { await first(); return await second(); })();
    const k = (async () => { await keeper(); return await afterKeeper(); })();
    return await Promise.all([a, k, trigger(), h]);
  }${registerWorkflow()}`;

const slotOf = (event: Event): number => {
  const slot = eventIdToSlot(event.eventId);
  assert(slot !== null, `no slot in ${event.eventId}`);
  return slot;
};

beforeEach(() => {
  firstEntered = withResolvers<void>();
  firstRelease = withResolvers<void>();
  keeperEntered = withResolvers<void>();
  keeperRelease = withResolvers<void>();
  queuedEntered = withResolvers<void>();
  queuedRelease = withResolvers<void>();
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '3');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'speculative-full-load.example.test');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  firstRelease.resolve();
  keeperRelease.resolve();
  queuedRelease.resolve();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
});

/**
 * A first delivery that carries the run's input holds no read position, so
 * its first read is a full load: here the one before the pass that follows
 * `trigger`'s outcome, whose answer does not say what lies below it. While
 * that read is held:
 *
 * 1. another delivery starts `queued`, and its `step_started` takes the slot
 *    the orchestrator's next write is expected at;
 * 2. `first` returns, and its outcome is written ahead at that slot, behind
 *    the read.
 *
 * The read answers with the other delivery's event at the slot the outcome
 * was placed at. The workflow must still be handed the outcome of `first`,
 * and before `keeper`'s, which commits after it: otherwise `keeper`'s branch
 * draws the correlation id a replay gives to `second`.
 */
// @lat: [[testing#Testing#Speculative decisions#Full load beside an unanswered outcome]]
it('keeps an outcome written ahead during a full load ahead of the event read at its slot', async () => {
  const runId = `wrun_${ulid()}`;
  let staged = false;
  let readAnsweredAt = 0;
  const readAnswered = withResolvers<void>();
  const firstCommitted = withResolvers<void>();
  let queuedDelivery: Promise<unknown> | undefined;
  const startedOf = (stepName: string) => {
    const started = eventsOf(world, 'step_started').find(
      (event) => dataOf(event)?.stepName === stepName
    );
    assert(started, `no step_started of ${stepName}`);
    return started;
  };
  const isOutcomeOf = (event: Event, stepName: string) =>
    event.eventType === 'step_completed' &&
    event.correlationId === startedOf(stepName).correlationId;
  const world: AppendOnlyWorld = new AppendOnlyWorld({
    afterCommit(committed) {
      if (committed.some((event) => isOutcomeOf(event, 'sfl_first'))) {
        firstCommitted.resolve();
      }
    },
    async beforeList(params) {
      if (staged || params.pagination?.cursor) return;
      staged = true;
      try {
        await firstEntered.promise;
        await keeperEntered.promise;
        const stepMessage = world.held.find(
          (held) =>
            (held.message as { stepName?: string }).stepName === 'sfl_queued'
        );
        assert(stepMessage, 'the step over the inline limit was queued');
        queuedDelivery = world.deliver(stepMessage);
        await queuedEntered.promise;
        firstRelease.resolve();
        await new Promise((resolve) => setTimeout(resolve, OUTCOME_PLACED_MS));
        readAnsweredAt = Date.now();
        readAnswered.resolve();
      } catch (error) {
        readAnswered.reject(error);
        throw error;
      }
    },
  });
  const input = await dehydrateWorkflowArguments([], runId, undefined, []);
  const executionContext = { workflowVm: 'node' };
  world.seedRun({
    runId,
    workflowName: 'workflow',
    deploymentId: 'dpl_test',
    status: 'pending',
    executionContext,
    input,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as WorkflowRun);
  // The outcome of `trigger` is answered with an incomplete skipped-slot
  // report, so the pass after it reads the log before anything else.
  const asWorld = world.asWorld();
  const incomplete = <R extends object>(answer: R): R => ({
    ...answer,
    events: [],
    hasMore: true,
  });
  const create = asWorld.events.create.bind(asWorld.events);
  asWorld.events.create = (async (
    ...args: Parameters<typeof create>
  ): Promise<Awaited<ReturnType<typeof create>>> => {
    const answer = await create(...args);
    return answer.event && isOutcomeOf(answer.event, 'sfl_trigger')
      ? incomplete(answer)
      : answer;
  }) as typeof create;
  setWorld(asWorld);
  await workflowEntrypoint(source)(new Request('https://example.test'));
  const delivery = world.deliver(
    world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
      runInput: {
        input,
        deploymentId: 'dpl_test',
        workflowName: 'workflow',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        executionContext,
      },
    })
  );

  // The delivery goes on from the read, and the outcome of `first` commits.
  // Then `keeper` returns, and its branch takes its next step in this same
  // delivery.
  await readAnswered.promise;
  await firstCommitted.promise;
  keeperRelease.resolve();
  queuedRelease.resolve();
  await delivery;
  await queuedDelivery;
  await world.runUntilIdle();

  expect(eventsOf(world, 'run_failed')).toEqual([]);
  expect(await runResult(world)).toEqual([
    'second',
    'after-keeper',
    'trigger',
    'queued',
  ]);

  // The sequence above is the one that ran: the outcome of `first` was
  // decided while the full load was held, and it committed one slot above
  // the other delivery's `step_started`, with a mark below that event.
  const queuedStarted = startedOf('sfl_queued');
  const firstCompleted = world.events.find((event) =>
    isOutcomeOf(event, 'sfl_first')
  );
  assert(firstCompleted, 'the outcome of the first step committed');
  expect(+firstCompleted.createdAt).toBeLessThanOrEqual(readAnsweredAt);
  expect(slotOf(firstCompleted)).toBe(slotOf(queuedStarted) + 1);
  expect(firstCompleted.consumedThrough).toBeLessThan(slotOf(queuedStarted));

  // A replay of the committed log agrees with the live run.
  const cold = new AppendOnlyWorld();
  const run = await world.asWorld().runs.get(runId);
  cold.seedLog(
    { ...run, status: 'running' },
    world.events.slice(
      0,
      world.events.findIndex((event) => event.eventType === 'run_completed')
    )
  );
  setWorld(cold.asWorld());
  await workflowEntrypoint(source)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId }));
  await cold.runUntilIdle();
  expect(eventsOf(cold, 'run_failed')).toEqual([]);
  expect(await runResult(cold)).toEqual(await runResult(world));
});

/**
 * The same held full load, with a second orchestrator delivery beside the
 * first. While the first delivery's read is held:
 *
 * 1. a hook's payload commits, and the second delivery consumes it and
 *    records the wait its branch starts: an in-band write, which moves the
 *    fence;
 * 2. `first` returns in the first delivery, and its outcome is written ahead,
 *    behind the read, with a mark below the payload.
 *
 * The read answers with the fence as the second delivery left it. The first
 * delivery's outcome was decided under the fence before that, and a replay
 * would consume it ahead of the payload, where the second delivery's wait
 * does not fit. The World must refuse it, and the run still completes.
 */
// @lat: [[testing#Testing#Speculative decisions#Full load beside another orchestrator]]
it('does not write an outcome decided before a full load under the fence another delivery moved', async () => {
  const runId = `wrun_${ulid()}`;
  let staged = false;
  let secondDelivery: Promise<unknown> | undefined;
  const waitRecorded = withResolvers<void>();
  const readAnswered = withResolvers<void>();
  const world: AppendOnlyWorld = new AppendOnlyWorld({
    afterCommit(committed) {
      if (committed.some((event) => event.eventType === 'wait_created')) {
        waitRecorded.resolve();
      }
    },
    async beforeList(params) {
      if (staged || params.pagination?.cursor) return;
      staged = true;
      try {
        await firstEntered.promise;
        await keeperEntered.promise;
        const hook = eventsOf(world, 'hook_created')[0];
        assert(hook?.correlationId, 'the first delivery created the hook');
        world.appendOutOfBand({
          eventType: 'hook_received',
          runId,
          correlationId: hook.correlationId,
          eventData: {
            token: TOKEN,
            payload: await dehydrateStepReturnValue('go', runId, undefined),
          },
        } as unknown as Partial<Event>);
        secondDelivery = world.deliver(
          world.enqueue(ORCHESTRATOR_QUEUE, { runId })
        );
        await waitRecorded.promise;
        firstRelease.resolve();
        await new Promise((resolve) => setTimeout(resolve, OUTCOME_PLACED_MS));
        readAnswered.resolve();
      } catch (error) {
        readAnswered.reject(error);
        throw error;
      }
    },
  });
  const input = await dehydrateWorkflowArguments([], runId, undefined, []);
  const executionContext = { workflowVm: 'node' };
  world.seedRun({
    runId,
    workflowName: 'workflow',
    deploymentId: 'dpl_test',
    status: 'pending',
    executionContext,
    input,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as WorkflowRun);
  const asWorld = world.asWorld();
  const incomplete = <R extends object>(answer: R): R => ({
    ...answer,
    events: [],
    hasMore: true,
  });
  const triggerStarted = () =>
    eventsOf(world, 'step_started').find(
      (event) => dataOf(event)?.stepName === 'sfl_trigger'
    );
  const create = asWorld.events.create.bind(asWorld.events);
  asWorld.events.create = (async (
    ...args: Parameters<typeof create>
  ): Promise<Awaited<ReturnType<typeof create>>> => {
    const answer = await create(...args);
    return answer.event?.eventType === 'step_completed' &&
      answer.event.correlationId === triggerStarted()?.correlationId
      ? incomplete(answer)
      : answer;
  }) as typeof create;
  setWorld(asWorld);
  await workflowEntrypoint(hookSource)(new Request('https://example.test'));
  const delivery = world.deliver(
    world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
      runInput: {
        input,
        deploymentId: 'dpl_test',
        workflowName: 'workflow',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        executionContext,
      },
    })
  );

  await readAnswered.promise;
  keeperRelease.resolve();
  await delivery;
  await secondDelivery;
  await world.runUntilIdle();

  expect(eventsOf(world, 'run_failed')).toEqual([]);
  expect(await runResult(world)).toEqual([
    'second',
    'after-keeper',
    'trigger',
    'hook',
  ]);

  // The second delivery recorded its wait before the first one's outcome
  // could commit, and no outcome decided without the payload sits above it.
  const payload = eventsOf(world, 'hook_received')[0];
  assert(payload, 'the payload committed');
  const wait = eventsOf(world, 'wait_created')[0];
  assert(wait, 'the hook branch recorded its wait');
  expect(slotOf(wait)).toBeGreaterThan(slotOf(payload));
  expect(
    eventsOf(world, 'step_completed').filter(
      (event) =>
        slotOf(event) > slotOf(payload) &&
        event.consumedThrough !== undefined &&
        event.consumedThrough < slotOf(payload)
    )
  ).toEqual([]);
});
