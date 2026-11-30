/**
 * An `AbortController` created with `{ inBandOnly: true }` on world-local, end
 * to end. Run-ahead treats its hook as inert because only the orchestrator
 * resumes it, and the World enforces that: an out-of-band `hook_received` on
 * the hook is refused (`refusesOutOfBandHookReceived` in `@workflow/world`),
 * while the orchestrator's own, written when workflow code calls `abort()`,
 * is accepted.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HOOK_RESUME_IN_BAND_ONLY_CODE,
  isInBandOnlyAbortToken,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type World,
} from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../serialization.js';
import { resumeHook } from '../resume-hook.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const STEP_NAME = 'inBandOnlyAbortInc';
/** What a step adds once its signal is aborted, against 1 before. */
const ABORTED_INCREMENT = 100;
registerStepFunction(STEP_NAME, async (n: number, signal: AbortSignal) => {
  return n + (signal.aborted ? ABORTED_INCREMENT : 1);
});

const STEPS_BEFORE_GATE = 2;
const STEPS_AFTER_GATE = 2;

// The signal goes into every step, as an agent turn passes it. The run parks
// on an ordinary hook in the middle, which gives another writer time to try
// the controller's hook.
const workflowCode = (gateToken: string) => `
  const inc = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(STEP_NAME)});
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(abortAfterGate) {
    const controller = new AbortController({ inBandOnly: true });
    const gate = createHook({ token: ${JSON.stringify(gateToken)} });
    let n = 0;
    for (let i = 0; i < ${STEPS_BEFORE_GATE}; i++) n = await inc(n, controller.signal);
    await gate;
    if (abortAfterGate) controller.abort("from workflow code");
    for (let i = 0; i < ${STEPS_AFTER_GATE}; i++) n = await inc(n, controller.signal);
    return [n, controller.signal.aborted];
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);`;

describe('an in-band-only AbortController on world-local', () => {
  let dataDir: string;
  let world: LocalWorld | undefined;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'wf-local-in-band-abort-'));
    vi.stubEnv('VERCEL_URL', 'in-band-only-abort.example.test');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    setWorld(undefined);
    await world?.close();
    world = undefined;
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  /** Starts a run and waits until it parks on the gate hook. */
  async function runToGate(abortAfterGate: boolean) {
    const local = createWorld({ dataDir });
    world = local;
    const gateToken = `in-band-only-abort-gate-${Math.random().toString(36).slice(2)}`;
    const entrypoint = workflowEntrypoint(workflowCode(gateToken));
    local.registerHandler('__wkf_workflow_', (request) => entrypoint(request));
    setWorld(local as unknown as World);
    await local.start();
    const created = await local.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      eventData: {
        deploymentId: 'dpl_local_in_band_abort',
        workflowName: 'workflow',
        input: await dehydrateWorkflowArguments(
          [abortAfterGate],
          'wrun_',
          undefined,
          []
        ),
      },
    });
    const runId = created.run?.runId as string;
    await local.queue('__wkf_workflow_workflow', {
      runId,
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    const eventsOf = async () => (await local.events.list({ runId })).data;
    await vi.waitFor(
      async () => {
        const events = await eventsOf();
        expect(
          events.filter((event) => event.eventType === 'step_completed')
        ).toHaveLength(STEPS_BEFORE_GATE);
        expect(
          events.filter((event) => event.eventType === 'hook_created')
        ).toHaveLength(2);
      },
      { timeout: 30_000, interval: 25 }
    );
    return { local, runId, gateToken, eventsOf };
  }

  async function resultOf(local: LocalWorld, runId: string) {
    await vi.waitFor(
      async () => {
        expect((await local.runs.get(runId)).status).toBe('completed');
      },
      { timeout: 30_000, interval: 25 }
    );
    const run = await local.runs.get(runId);
    return hydrateWorkflowReturnValue(run.output as never, runId, undefined);
  }

  it("accepts the orchestrator's own resume when workflow code aborts", async () => {
    const { local, runId, gateToken } = await runToGate(true);
    await resumeHook(gateToken, { go: true });
    expect(await resultOf(local, runId)).toEqual([
      STEPS_BEFORE_GATE + STEPS_AFTER_GATE * ABORTED_INCREMENT,
      true,
    ]);
  }, 60_000);

  it('refuses a resume of the controller hook from any other writer', async () => {
    const { local, runId, gateToken, eventsOf } = await runToGate(false);
    const abortHook = (await eventsOf()).find(
      (event) =>
        event.eventType === 'hook_created' &&
        isInBandOnlyAbortToken(event.eventData.token)
    );
    expect(abortHook).toBeDefined();
    const token = (abortHook as { eventData: { token: string } }).eventData
      .token;
    const before = await eventsOf();

    // This version's `resumeHook()` refuses the token itself.
    await expect(resumeHook(token, { aborted: true })).rejects.toThrow(
      /inBandOnly/
    );
    // A writer that skips that check (an older SDK version, a direct World
    // call) is refused by the World.
    const direct = await local.events
      .create(runId, {
        eventType: 'hook_received',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        correlationId: abortHook?.correlationId as string,
        eventData: {
          token,
          payload: await dehydrateStepReturnValue(
            { aborted: true, reason: 'from elsewhere' },
            runId,
            undefined
          ),
        },
      })
      .catch((error: unknown) => error);
    expect(direct).toMatchObject({
      status: 409,
      code: HOOK_RESUME_IN_BAND_ONLY_CODE,
    });
    expect(await eventsOf()).toEqual(before);

    // The run goes on as if nothing had tried: no step saw an abort.
    await resumeHook(gateToken, { go: true });
    expect(await resultOf(local, runId)).toEqual([
      STEPS_BEFORE_GATE + STEPS_AFTER_GATE,
      false,
    ]);
  }, 60_000);
});
