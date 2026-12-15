import { RUN_ERROR_CODES } from '@workflow/errors';
import { afterEach, expect, it, vi } from 'vitest';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  setupOrchestratorRun,
} from '../test-support/orchestrator-harness.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const MAX_RETRIES = 1;

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
});

it.each([
  8, 9,
])('rejects a stray inline start behind an unresumed hook on spec %i', async (runSpecVersion) => {
  vi.stubEnv('WORKFLOW_REPLAY_DIVERGENCE_MAX_RETRIES', String(MAX_RETRIES));
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MIN_EVENTS', '1');
  const code = `const hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
    async function workflow() { await hook({ token: "waiting" }); }
    ${registerWorkflow()}`;
  const { world, runId, start } = await setupOrchestratorRun(
    code,
    [],
    { runSpecVersion },
    'quickjs'
  );
  await world.deliver(start);
  expect(eventsOf(world, 'hook_created')).toHaveLength(1);
  const stray = world.appendOutOfBand({
    eventType: 'step_started',
    correlationId: 'step_01ZZZZZZZZZZZZZZZZZZZZZZZZ',
    eventData: { stepName: 'stray', inline: true, attempt: 1 },
  } as never);
  world.seqInBand = world.seq;
  world.enqueue(ORCHESTRATOR_QUEUE, { runId });
  await world.runUntilIdle();
  const failed = world.creates.find((c) => c.event.eventType === 'run_failed');
  expect(dataOf(failed?.event)?.errorCode).toBe(
    RUN_ERROR_CODES.CORRUPTED_EVENT_LOG
  );
  // The initial replay plus every recovery replay diverges at the stray.
  expect(failed?.params?.replayDivergenceEventIds).toEqual(
    Array(MAX_RETRIES + 1).fill(stray.eventId)
  );
  expect(eventsOf(world, 'run_completed')).toHaveLength(0);
});
