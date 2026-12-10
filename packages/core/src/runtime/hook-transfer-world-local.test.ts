/**
 * Hook transfers end to end on world-local, on both workflow VM engines and
 * both orchestrator specs: forced creations from one suspension that name the
 * same run take their tokens in one `events.transferHooks` write, all or
 * none, and wake the run they took them from.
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

const TOKENS = ['session:inbox', 'slack:alice', 'email:alice'];

// Creates one forced hook per token, all naming `fromRunId`, in one
// suspension, and reports for each whether it took the token or how it was
// refused.
const WORKFLOW_CODE = `
  async function workflow(fromRunId, tokens) {
    const hooks = tokens.map((token) =>
      globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
        token,
        experimental_force: { fromRunId },
      })
    );
    return Promise.all(
      hooks.map(async (hook) => {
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
      })
    );
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);

  // Holds every token until a payload arrives or another run takes it.
  async function holder(tokens) {
    const hooks = tokens.map((token) =>
      globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token })
    );
    return Promise.all(
      hooks.map(async (hook) => {
        try {
          await hook;
          return "payload";
        } catch (error) {
          return error.name;
        }
      })
    );
  }
  globalThis.__private_workflows.set("holder", holder);`;

describe('hook transfers on world-local', () => {
  let dataDir: string;
  let world: LocalWorld;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'wf-hook-transfer-'));
    world = createWorld({ dataDir });
    world.registerHandler('__wkf_workflow_', workflowEntrypoint(WORKFLOW_CODE));
    setWorld(world as unknown as World);
    await world.start();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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
        deploymentId: 'dpl_hook_transfer',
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

  const owner = async (token: string) =>
    (await world.hooks.getByToken(token)).runId;

  /** Starts a run of `holder` and waits until it holds every token. */
  async function holder(tokens: string[], specVersion: number, engine: Engine) {
    const runId = await startRun('holder', [tokens], specVersion, engine);
    await waitFor(async () => {
      for (const token of tokens) expect(await owner(token)).toBe(runId);
    });
    return runId;
  }

  const eventTypes = async (runId: string) =>
    (await world.events.list({ runId, pagination: {} })).data.map(
      (e) => e.eventType
    );

  /** The hook writes the claimer sent: transfers, and single creations. */
  function spyOnHookWrites(claimer: () => string | undefined) {
    const transfers = vi.spyOn(world.events, 'transferHooks');
    const create = vi.spyOn(world.events, 'create');
    return {
      transfers: () =>
        transfers.mock.calls.filter(([runId]) => runId === claimer()),
      singleCreations: () =>
        create.mock.calls.filter(
          ([runId, data]) =>
            runId === claimer() && data.eventType === 'hook_created'
        ),
    };
  }

  const cases = [
    { specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM, engine: 'node' },
    { specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM, engine: 'quickjs' },
    { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR, engine: 'node' },
    { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR, engine: 'quickjs' },
  ] as const;

  it.each(
    cases
  )('takes every token from the named run in one write (spec $specVersion, $engine)', async ({
    specVersion,
    engine,
  }) => {
    const source = await holder(TOKENS, specVersion, engine);
    let claimer: string | undefined;
    const writes = spyOnHookWrites(() => claimer);

    claimer = await startRun('workflow', [source, TOKENS], specVersion, engine);

    expect(await result(claimer)).toEqual(TOKENS.map(() => ({ owned: true })));
    expect(writes.transfers()).toHaveLength(1);
    expect(writes.transfers()[0]![1]).toHaveLength(TOKENS.length);
    expect(writes.singleCreations()).toEqual([]);
    const created = (
      await world.events.list({ runId: claimer, pagination: {} })
    ).data.filter((e) => e.eventType === 'hook_created');
    expect(created.map((e) => e.eventData)).toEqual(
      TOKENS.map((token) =>
        expect.objectContaining({
          token,
          forceClaimedFrom: expect.objectContaining({ runId: source }),
        })
      )
    );
    // The source was woken and every one of its awaits rejected.
    expect(await result(source)).toEqual(
      TOKENS.map(() => 'HookForceClaimedError')
    );
  });

  it.each(
    cases
  )('takes no token when one has moved to an unrelated run (spec $specVersion, $engine)', async ({
    specVersion,
    engine,
  }) => {
    // The claimer learned the source's run ID while the source held every
    // token. Before the claim, the last one went to an unrelated run.
    const source = await holder(TOKENS.slice(0, -1), specVersion, engine);
    const unrelated = await holder(TOKENS.slice(-1), specVersion, engine);
    const sourceLog = await eventTypes(source);
    const unrelatedLog = await eventTypes(unrelated);

    const claimer = await startRun(
      'workflow',
      [source, TOKENS],
      specVersion,
      engine
    );

    expect(await result(claimer)).toEqual([
      ...TOKENS.slice(0, -1).map(() => ({
        name: 'HookConflictError',
        forceRefusedReason: 'transfer-refused',
        conflictingRunId: source,
      })),
      {
        name: 'HookConflictError',
        forceRefusedReason: 'owner-mismatch',
        conflictingRunId: unrelated,
      },
    ]);
    // Nothing moved, and neither holder heard anything.
    for (const token of TOKENS.slice(0, -1)) {
      expect(await owner(token)).toBe(source);
    }
    expect(await owner(TOKENS.at(-1)!)).toBe(unrelated);
    expect(await eventTypes(source)).toEqual(sourceLog);
    expect(await eventTypes(unrelated)).toEqual(unrelatedLog);
    expect((await world.runs.get(source)).status).toBe('running');
    expect((await world.runs.get(unrelated)).status).toBe('running');
  });
});
