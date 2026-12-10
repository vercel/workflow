import { withResolvers } from '@workflow/utils';
import { afterEach, assert, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import {
  creationsOf,
  dataOf,
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';
import {
  START_REFUSED_WARNING,
  START_UNANSWERED_WARNING,
} from './step-executor.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'speculative-ack-switch';
const effects: string[] = [];
registerStepFunction('ack_prepare', async () => true);
registerStepFunction('ack_a', async () => {
  effects.push('a');
  return 'a';
});
registerStepFunction('ack_b', async () => {
  effects.push('b');
  return 'b';
});
const workflow = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const prepare = step("ack_prepare"), a = step("ack_a"), b = step("ack_b");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    const first = await Promise.race([prepare().then(() => 'a'), hook.then(() => 'b')]);
    return first === 'a' ? await a() : await b();
  }${registerWorkflow()}`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

// @lat: [[testing#Testing#Speculative decisions#Lost event-write acknowledgment]]
it.each([
  { allow: true, loseAck: false, executed: ['a'], recorded: 'a' },
  { allow: true, loseAck: true, executed: ['a', 'b'], recorded: 'b' },
  // A body that waits for its start never runs for a branch the log lacks.
  {
    allow: true,
    awaitStart: true,
    loseAck: true,
    executed: ['b'],
    recorded: 'b',
  },
  { allow: false, loseAck: true, executed: ['b'], recorded: 'b' },
])('recovers after the prepare start commits (speculation $allow, awaited start $awaitStart, lost write response $loseAck)', async ({
  allow,
  awaitStart = false,
  loseAck,
  executed,
  recorded,
}) => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', allow ? '1' : '0');
  vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', awaitStart ? '0' : undefined);
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'speculative-ack.example.test');
  effects.length = 0;
  const warn = vi.spyOn(runtimeLogger, 'warn');
  const committedStart = withResolvers<void>();
  const releaseResponse = withResolvers<void>();
  const connectionReset = new Error('connection reset after commit');
  let delayed = false;
  const { world, runId, start } = await setupOrchestratorRun(workflow, [], {
    async afterCommit(events) {
      if (
        delayed ||
        !events.some(
          (e) =>
            e.eventType === 'step_started' &&
            dataOf(e)?.stepName === 'ack_prepare'
        )
      ) {
        return;
      }
      delayed = true;
      committedStart.resolve();
      await releaseResponse.promise;
      if (loseAck) throw connectionReset;
    },
  });
  const first = world.deliver(start);
  try {
    await committedStart.promise;
    if (allow && !awaitStart) {
      await vi.waitFor(() => expect(effects).toEqual(['a']));
    }
    const hook = eventsOf(world, 'hook_created')[0];
    assert(hook?.correlationId);
    // Only the prepare start is durable. A's side effect can already have
    // happened, although its creation is queued behind the unanswered POST.
    expect(creationsOf(world).map((e) => dataOf(e)?.stepName)).toEqual([
      'ack_prepare',
    ]);
    expect(eventsOf(world, 'step_completed')).toHaveLength(0);
    world.appendOutOfBand({
      eventType: 'hook_received',
      runId,
      correlationId: hook.correlationId,
      eventData: {
        token: TOKEN,
        payload: await dehydrateStepReturnValue('switch', runId, undefined),
      },
    });
  } finally {
    releaseResponse.resolve();
    await first.catch((error: unknown) => {
      if (!loseAck || error !== connectionReset) throw error;
    });
  }
  // The prepare start is in the log. A delivery that ran its body without
  // hearing so reports the start's outcome as unknown, never as refused.
  const startWarnings = (message: string) =>
    warn.mock.calls
      .filter(([logged]) => logged === message)
      .map(([, fields]) => (fields as { stepName?: string }).stepName);
  expect(startWarnings(START_REFUSED_WARNING)).toEqual([]);
  if (allow && !awaitStart && loseAck) {
    expect(startWarnings(START_UNANSWERED_WARNING)).toContain('ack_prepare');
  } else {
    expect(startWarnings(START_UNANSWERED_WARNING)).toEqual([]);
  }
  await world.runUntilIdle();
  expect(eventsOf(world, 'run_failed')).toHaveLength(0);
  expect(effects).toEqual(executed);
  const branchCreations = creationsOf(world)
    .map((e) => dataOf(e)?.stepName)
    .filter((name) => name !== 'ack_prepare');
  expect(branchCreations).toEqual([`ack_${recorded}`]);
  expect(await runResult(world)).toBe(recorded);
});
