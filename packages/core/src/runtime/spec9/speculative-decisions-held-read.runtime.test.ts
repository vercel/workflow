/**
 * A read of the log while an inline step's outcome is written ahead and its
 * step not yet taken in, as a whole delivery. The sequence is fixed with
 * gates; the one wait that is not a gate is checked by an assertion on the
 * committed log.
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

/**
 * How long the held read waits for the released body's outcome to be written
 * ahead. Nothing outside the delivery shows when that happens, so the test
 * asserts afterwards that the outcome was decided before the read answered.
 */
const OUTCOME_PLACED_MS = 100;
const AWAITED_TOKEN = 'speculative-held-read-awaited';
const OPEN_TOKEN = 'speculative-held-read-open';

let slowEntered = withResolvers<void>();
let slowRelease = withResolvers<void>();

registerStepFunction('shr_slow', async () => {
  slowEntered.resolve();
  await slowRelease.promise;
  return 'slow';
});
registerStepFunction('shr_after_slow', async () => 'after-slow');
registerStepFunction('shr_after_hook', async () => 'after-hook');
registerStepFunction('shr_trigger', async () => 'trigger');
registerStepFunction('shr_quick', async () => 'quick');

// Two branches each take one more step once they are resumed: one by a hook's
// payload, one by the outcome of `slow`. The third creates a second hook and
// then a step that returns at once, which sends the delivery's loop around
// while the body of `slow` is still running.
const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const slow = step("shr_slow"), afterSlow = step("shr_after_slow");
  const afterHook = step("shr_after_hook");
  const trigger = step("shr_trigger"), quick = step("shr_quick");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(AWAITED_TOKEN)} });
    const viaHook = hook.then(() => afterHook());
    const viaSlow = (async () => { await slow(); return await afterSlow(); })();
    const viaTrigger = (async () => {
      await trigger();
      createHook({ token: ${JSON.stringify(OPEN_TOKEN)} });
      return await quick();
    })();
    return await Promise.all([viaHook, viaSlow, viaTrigger]);
  }${registerWorkflow()}`;

const slotOf = (event: Event): number => {
  const slot = eventIdToSlot(event.eventId);
  assert(slot !== null, `no slot in ${event.eventId}`);
  return slot;
};

beforeEach(() => {
  slowEntered = withResolvers<void>();
  slowRelease = withResolvers<void>();
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'speculative-held-read.example.test');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  slowRelease.resolve();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
});

/**
 * The second hook's `hook_created` commits above the first hook's payload,
 * and its answer does not say what lies below it, so the delivery reads the
 * log before its next pass. That read is held, and while it is:
 *
 * 1. `slow` returns, and its outcome is written ahead. Its mark names what
 *    the log held then, which is neither the payload nor the `hook_created`;
 * 2. the read answers with both.
 *
 * The step of `slow` has settled but is not taken in, so the log the read
 * leaves holds the payload and not the outcome. The workflow must still be
 * handed the outcome first, as the mark has every replay do: otherwise the
 * hook's branch draws the correlation id a replay gives to `afterSlow`.
 */
// @lat: [[testing#Testing#Speculative decisions#Read beside an outcome not yet taken in]]
it('hands the workflow an outcome written ahead during a read before the events the read brought', async () => {
  let staged = false;
  let readAnsweredAt = 0;
  let openHookCommitted = false;
  const outcomePlaced = withResolvers<void>();
  const tokenOf = (event: { eventData?: unknown }) =>
    (event.eventData as { token?: string } | undefined)?.token;
  const stepNameOf = (event: { eventData?: unknown }) =>
    (event.eventData as { stepName?: string } | undefined)?.stepName;
  const { world, runId, start } = await setupOrchestratorRun(source, [], {
    async beforeCreate(event) {
      if (event.eventType === 'hook_created' && tokenOf(event) === OPEN_TOKEN) {
        // The payload of the first hook commits just below this write.
        await slowEntered.promise;
        const awaited = eventsOf(world, 'hook_created').find(
          (created) => dataOf(created)?.token === AWAITED_TOKEN
        );
        assert(awaited, 'the first hook was created');
        world.appendOutOfBand({
          eventType: 'hook_received',
          runId,
          correlationId: awaited.correlationId,
          eventData: {
            token: AWAITED_TOKEN,
            payload: await dehydrateStepReturnValue(
              { ok: true },
              runId,
              undefined
            ),
          },
        } as unknown as Partial<Event>);
      }
      if (
        (event.eventType === 'step_created' ||
          event.eventType === 'step_started') &&
        stepNameOf(event) === 'shr_quick'
      ) {
        // The writer sends one write at a time, so nothing written ahead
        // commits until the outcome of `slow` has been decided: the log
        // then holds no confirmed event above the payload.
        await outcomePlaced.promise;
      }
    },
    afterCommit(committed) {
      if (
        committed.some(
          (event) =>
            event.eventType === 'hook_created' && tokenOf(event) === OPEN_TOKEN
        )
      ) {
        openHookCommitted = true;
      }
    },
    async beforeList() {
      if (staged || !openHookCommitted) return;
      staged = true;
      try {
        slowRelease.resolve();
        await new Promise((resolve) => setTimeout(resolve, OUTCOME_PLACED_MS));
        readAnsweredAt = Date.now();
      } finally {
        outcomePlaced.resolve();
      }
    },
  });
  // The second hook's creation is answered with an incomplete skipped-slot
  // report, so the delivery reads the log before its next pass.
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
    return answer.event?.eventType === 'hook_created' &&
      tokenOf(answer.event) === OPEN_TOKEN
      ? incomplete(answer)
      : answer;
  }) as typeof create;
  setWorld(asWorld);

  await world.deliver(start);
  await world.runUntilIdle();

  expect(eventsOf(world, 'run_failed')).toEqual([]);
  expect(await runResult(world)).toEqual(['after-hook', 'after-slow', 'quick']);

  // The sequence above is the one that ran: the outcome of `slow` was
  // decided while the read was held, with a mark below the payload, and it
  // committed above the payload.
  const payload = eventsOf(world, 'hook_received')[0];
  assert(payload, 'the payload committed');
  const slowStarted = eventsOf(world, 'step_started').find(
    (event) => dataOf(event)?.stepName === 'shr_slow'
  );
  const slowCompleted = world.events.find(
    (event) =>
      event.eventType === 'step_completed' &&
      event.correlationId === slowStarted?.correlationId
  );
  assert(slowCompleted, 'the outcome of the slow step committed');
  expect(staged).toBe(true);
  expect(+slowCompleted.createdAt).toBeLessThanOrEqual(readAnsweredAt);
  expect(payload.consumedThrough).toBeUndefined();
  expect(slowCompleted.consumedThrough).toBeLessThan(slotOf(payload));
  expect(slotOf(slowCompleted)).toBeGreaterThan(slotOf(payload));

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
