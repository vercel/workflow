/**
 * A step start the workflow never reached, committed as an in-band write.
 *
 * Shape: `first()` (inline step), `createHook()`, `await hook`, `second()`.
 * The log is left with the first delivery's writes (through `hook_created`)
 * followed directly by a `step_started` for `second` with no `hook_received`
 * below it: a decision nothing in the workflow could have made yet. The next
 * orchestrator delivery replays that log.
 *
 * Observed on the Vercel World: runs whose log has exactly this shape fail
 * with `CORRUPTED_EVENT_LOG` after the recovery replays, every divergence at
 * the stray start's slot. What writes the stray start is not known yet; the
 * same workflow run normally against this World (with and without the hook,
 * with and without coalescing and the live feed) completes on both engines.
 *
 * Both engines must identify the same stray slot on every recovery replay
 * and exhaust the budget within one delivery.
 */
import { HookNotFoundError, RUN_ERROR_CODES } from '@workflow/errors';
import {
  type Event,
  type Hook,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateWorkflowArguments } from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  ORCHESTRATOR_QUEUE as QUEUE,
  registerWorkflow,
} from '../../test-support/orchestrator-harness.js';
import { resumeHook } from '../resume-hook.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'stray-start-token';
const MAX_RETRIES = 3;

registerStepFunction('ss_first', async (input: { id: string }) => ({
  ...input,
  first: true,
}));
registerStepFunction('ss_second', async (prev: unknown, payload: unknown) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { prev, payload, second: true };
});
registerStepFunction('ss_third', async (prev: unknown) => ({
  prev,
  third: true,
}));

const HOOK_WORKFLOW = `const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const first = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_first");
  const second = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_second");
  async function workflow(input) {
    const prev = await first(input);
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    const payload = await hook;
    return await second(prev, payload);
  }${registerWorkflow()}`;

const NO_HOOK_WORKFLOW = `const first = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_first");
  const second = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_second");
  const third = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_third");
  async function workflow(input) {
    const prev = await first(input);
    const next = await second(prev, { value: 1.1 });
    return await third(next);
  }${registerWorkflow()}`;

type WorldOptions = ConstructorParameters<typeof AppendOnlyWorld>[0];

/** A World view over `world` with `hooks.getByToken`, for `resumeHook()`. */
function view(world: AppendOnlyWorld, runId: string): World {
  const base = world.asWorld();
  (base as { hooks: unknown }).hooks = {
    async getByToken(token: string): Promise<Hook> {
      const created = world.events.find(
        (e) => e.eventType === 'hook_created' && dataOf(e)?.token === token
      );
      if (!created) throw new HookNotFoundError(token);
      return {
        runId,
        hookId: created.correlationId as string,
        token,
        ownerId: 'owner_test',
        projectId: 'project_test',
        environment: 'production',
        createdAt: created.createdAt,
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        resumeContext: {
          deploymentId: 'dpl_test',
          workflowName: 'workflow',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          workflowCoreVersion: '5.0.0',
        },
      } as Hook;
    },
  };
  return base;
}

async function setup(
  engine: 'node' | 'quickjs',
  code: string,
  runId: string,
  options: WorldOptions = {}
) {
  const world = new AppendOnlyWorld(options);
  world.seedRun({
    runId,
    workflowName: 'workflow',
    deploymentId: 'dpl_test',
    status: 'pending',
    executionContext: { workflowVm: engine },
    input: await dehydrateWorkflowArguments(
      [{ id: 'input-1' }],
      runId,
      undefined,
      []
    ),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as WorkflowRun);
  setWorld(view(world, runId));
  await workflowEntrypoint(code)(new Request('https://example.test'));
  return world;
}

const label = (event: Event) => {
  const stepName = dataOf(event)?.stepName;
  return stepName ? `${event.eventType}:${stepName}` : event.eventType;
};

beforeEach(() => {
  // The test resumes the hook only after the first delivery returns.
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_REPLAY_DIVERGENCE_MAX_RETRIES', String(MAX_RETRIES));
});

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  'node',
  'quickjs',
] as const)('a stray in-band step start (%s engine)', (engine) => {
  describe('the same workflow without a stray start completes', () => {
    const worlds: Record<string, WorldOptions> = {
      plain: {},
      coalescing: { coalesce: true },
      'live feed': { coalesce: true, subscribe: true },
      'delayed live feed': {
        coalesce: true,
        subscribe: true,
        subscribeDelayMs: 40,
        createDelayMs: 15,
      },
    };
    for (const [name, options] of Object.entries(worlds)) {
      it(`with a hook (${name})`, async () => {
        const runId = `wrun_ss_${Math.random().toString(36).slice(2)}`;
        const world = await setup(engine, HOOK_WORKFLOW, runId, options);
        world.enqueue(QUEUE, { runId, requestedAt: new Date() });
        await world.runUntilIdle();
        await resumeHook(TOKEN, { ok: true });
        await world.runUntilIdle();
        expect(world.events.map(label)).toEqual([
          'run_created',
          'run_started',
          'step_started:ss_first',
          'step_completed:ss_first',
          'hook_created',
          'hook_received',
          'step_started:ss_second',
          'step_completed:ss_second',
          'run_completed',
        ]);
      });

      it(`without a hook (${name})`, async () => {
        const runId = `wrun_ss_${Math.random().toString(36).slice(2)}`;
        const world = await setup(engine, NO_HOOK_WORKFLOW, runId, options);
        world.enqueue(QUEUE, { runId, requestedAt: new Date() });
        await world.runUntilIdle();
        expect(world.events.map(label)).not.toContain('run_failed');
        expect(world.events.map(label).at(-1)).toBe('run_completed');
      });
    }
  });

  it(
    'fails the run with CORRUPTED_EVENT_LOG at the stray slot',
    {
      timeout: 60_000,
    },
    async () => {
      const runId = `wrun_ss_${Math.random().toString(36).slice(2)}`;

      // A healthy run of the same run id, for the exact `step_started` an
      // orchestrator writes for `second` (correlation ids are derived from
      // the run id, so it is the start the workflow would make).
      const healthy = await setup(engine, HOOK_WORKFLOW, runId, {
        coalesce: true,
        subscribe: true,
      });
      healthy.enqueue(QUEUE, { runId, requestedAt: new Date() });
      await healthy.runUntilIdle();
      await resumeHook(TOKEN, { ok: true });
      await healthy.runUntilIdle();
      const secondStart = healthy.events.find(
        (e) => label(e) === 'step_started:ss_second'
      );
      expect(secondStart).toBeDefined();

      // The same run, never resumed: the first delivery leaves the log at
      // `hook_created`, then the stray start commits as an in-band write.
      const world = await setup(engine, HOOK_WORKFLOW, runId, {
        coalesce: true,
        subscribe: true,
      });
      world.enqueue(QUEUE, { runId, requestedAt: new Date() });
      await world.runUntilIdle();
      expect(world.events.map(label).at(-1)).toBe('hook_created');
      const { eventId: _eventId, ...stray } = secondStart as Event;
      const strayEvent = world.appendOutOfBand(stray);
      world.seqInBand = world.seq;

      // Any later delivery of the run (a wake, a redelivery) replays it.
      const deliveries = world.deliveries.length;
      await world.deliver(world.enqueue(QUEUE, { runId }));
      expect(world.deliveries).toHaveLength(deliveries + 1);
      expect(world.held).toHaveLength(0);

      expect(world.events.map(label)).toEqual([
        'run_created',
        'run_started',
        'step_started:ss_first',
        'step_completed:ss_first',
        'hook_created',
        'step_started:ss_second',
        'run_failed',
      ]);
      const run = await world.asWorld().runs.get(runId);
      expect(run.status).toBe('failed');
      const failed = world.creates.find(
        (c) => c.event.eventType === 'run_failed'
      );
      expect(dataOf(failed?.event)?.errorCode).toBe(
        RUN_ERROR_CODES.CORRUPTED_EVENT_LOG
      );
      // The initial replay plus every recovery replay.
      expect(failed?.params?.replayDivergenceCount).toBe(MAX_RETRIES + 1);
      expect(failed?.params?.replayDivergenceEventIds).toEqual(
        Array(MAX_RETRIES + 1).fill(strayEvent.eventId)
      );
    }
  );
});
