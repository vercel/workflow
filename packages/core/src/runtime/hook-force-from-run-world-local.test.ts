/**
 * `createHook({ experimental_force: { fromRunId } })` end to end on
 * world-local, on both workflow VM engines and both orchestrator specs: the
 * claim takes the token while the named run holds it, and a delayed claim
 * whose named run has since let the token go to an unrelated run takes
 * nothing and surfaces a catchable `HookConflictError`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type World,
} from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workflowEntrypoint } from '../runtime.js';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../serialization.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const SLOW_RUNNER = process.platform === 'win32';
if (SLOW_RUNNER) vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const TOKEN = 'session:handoff';

// Reports whether the guarded claim took the token, or how it was refused.
const WORKFLOW_CODE = `
  async function workflow(fromRunId) {
    const hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
      token: ${JSON.stringify(TOKEN)},
      experimental_force: { fromRunId },
    });
    let conflict;
    try {
      conflict = await hook.getConflict();
    } catch (error) {
      conflict = error;
    }
    if (conflict === null) return { owned: true };
    try {
      await hook;
      return { owned: "unexpected payload" };
    } catch (error) {
      return {
        name: error.name,
        forceRefusedReason: error.forceRefusedReason,
        conflictingRunId: error.conflictingRunId,
      };
    }
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);

  // Holds the token until a payload arrives or another run takes it.
  async function holder() {
    const hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
      token: ${JSON.stringify(TOKEN)},
    });
    try {
      await hook;
      return "payload";
    } catch (error) {
      return error.name;
    }
  }
  globalThis.__private_workflows.set("holder", holder);`;

describe('experimental_force: { fromRunId } on world-local', () => {
  let dataDir: string;
  let world: LocalWorld;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'wf-force-from-run-'));
    world = createWorld({ dataDir });
    world.registerHandler('__wkf_workflow_', workflowEntrypoint(WORKFLOW_CODE));
    setWorld(world as unknown as World);
    await world.start();
  });

  afterEach(async () => {
    setWorld(undefined);
    await world.close();
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  type Engine = 'node' | 'quickjs';

  async function startRun(
    workflowName: string,
    args: unknown[],
    specVersion: number,
    engine: Engine
  ): Promise<string> {
    const created = await world.events.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: {
        deploymentId: 'dpl_force_from_run',
        workflowName,
        input: await dehydrateWorkflowArguments(args, 'wrun_', undefined, []),
        ...(engine === 'quickjs' && {
          executionContext: { workflowVm: 'quickjs' },
        }),
      },
    });
    const runId = created.run!.runId;
    await world.queue(`__wkf_workflow_${workflowName}`, {
      runId,
      runSpecVersion: specVersion,
    });
    return runId;
  }

  const waitFor = <T>(check: () => Promise<T>) =>
    vi.waitFor(check, {
      timeout: SLOW_RUNNER ? 150_000 : 30_000,
      interval: 50,
    });

  async function result(runId: string) {
    const run = await waitFor(async () => {
      const current = await world.runs.get(runId);
      expect(current.status).toBe('completed');
      return current;
    });
    return hydrateWorkflowReturnValue(
      run.output as Uint8Array,
      runId,
      undefined,
      []
    );
  }

  /** Starts a run of `holder` and waits until it holds `TOKEN`. */
  async function holder(specVersion: number, engine: Engine) {
    const runId = await startRun('holder', [], specVersion, engine);
    await waitFor(async () => {
      expect((await world.hooks.getByToken(TOKEN)).runId).toBe(runId);
    });
    return runId;
  }

  const eventTypes = async (runId: string) =>
    (await world.events.list({ runId, pagination: {} })).data.map(
      (e) => e.eventType
    );

  const cases = [
    { specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM, engine: 'node' },
    { specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM, engine: 'quickjs' },
    { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR, engine: 'node' },
    { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR, engine: 'quickjs' },
  ] as const;

  it.each(
    cases
  )('takes the token from the named run (spec $specVersion, $engine)', async ({
    specVersion,
    engine,
  }) => {
    const source = await holder(specVersion, engine);

    const claimer = await startRun('workflow', [source], specVersion, engine);

    expect(await result(claimer)).toEqual({ owned: true });
    // The claimer released the token when it completed; its log records
    // where it took the token from.
    const created = (
      await world.events.list({ runId: claimer, pagination: {} })
    ).data.find((e) => e.eventType === 'hook_created');
    expect(created?.eventData).toMatchObject({
      token: TOKEN,
      forceClaimedFrom: { runId: source },
    });
    // The source was woken and its await rejected.
    expect(await result(source)).toBe('HookForceClaimedError');
  });

  it.each(
    cases
  )('a stale fromRunId takes nothing from the run that holds the token now (spec $specVersion, $engine)', async ({
    specVersion,
    engine,
  }) => {
    // The source held the token when the claimer learned its run ID, then
    // ended, and an unrelated run registered the token before the claim.
    const source = await holder(specVersion, engine);
    await world.events.create(source, {
      eventType: 'run_cancelled',
      specVersion,
    });
    const unrelated = await holder(specVersion, engine);
    const unrelatedLog = await eventTypes(unrelated);

    const claimer = await startRun('workflow', [source], specVersion, engine);

    expect(await result(claimer)).toEqual({
      name: 'HookConflictError',
      forceRefusedReason: 'owner-mismatch',
      conflictingRunId: unrelated,
    });
    const owner = await world.hooks.getByToken(TOKEN);
    expect(owner.runId).toBe(unrelated);
    expect(owner.claimedFrom).toBeUndefined();
    expect(await eventTypes(unrelated)).toEqual(unrelatedLog);
    expect((await world.runs.get(unrelated)).status).toBe('running');
  });
});
