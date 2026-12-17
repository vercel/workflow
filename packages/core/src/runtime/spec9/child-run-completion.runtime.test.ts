import { readFileSync } from 'node:fs';
import { SPEC_VERSION_RATE_LIMITS, type World } from '@workflow/world';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import type {
  AppendOnlyWorld,
  HeldMessage,
} from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { safetyCheckDelayMs } from '../child-run-completion.js';
import { notifyParentOfRunCompletion } from '../child-run-completion-notify.js';
import { Run } from '../run.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
// The harness World holds one run, so the parent and its child each get one.
// `Run`'s steps read through `getWorldLazy()`: inside `readingChild`, the
// parent's status read sees (and wakes) the child's World.
const { readingChild } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  return { readingChild: new AsyncLocalStorage<World>() };
});
vi.mock('../get-world-lazy.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../get-world-lazy.js')>();
  return {
    ...original,
    getWorldLazy: async () =>
      readingChild.getStore() ?? (await original.getWorldLazy()),
  };
});
vi.mock('../child-run-completion-notify.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../child-run-completion-notify.js')
  >()),
  notifyParentOfRunCompletion: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(notifyParentOfRunCompletion).mockReset();
  setWorld(undefined);
  childWorld = undefined;
});

/**
 * A spec 9 run that finishes resumes its parent's completion hook after its
 * terminal write, like the spec 8 engine
 * (`terminal-child-run-completion.test.ts`): the parent reads the child once
 * after registering the hook, so a resume that landed first and found no hook
 * could leave the parent waiting until its safety-net check.
 */
describe.each([
  'node',
  'quickjs',
] as const)('spec 9 terminal writes resume the parent completion hook (%s engine)', (engine) => {
  async function finish(body: string) {
    const { world, runId } = await setupOrchestratorRun(
      `async function workflow() { ${body} }${registerWorkflow()}`,
      [],
      {},
      engine
    );
    // How many terminal events were in the log when the parent was told.
    const terminalAtNotify: number[] = [];
    vi.mocked(notifyParentOfRunCompletion).mockImplementation(async () => {
      terminalAtNotify.push(
        eventsOf(world, 'run_completed').length +
          eventsOf(world, 'run_failed').length
      );
    });
    for (let i = 0; i < 20 && world.held.length > 0; i++) {
      await world.deliver(world.held[0]!);
    }
    return { runId, terminalAtNotify };
  }

  it('after run_completed', async () => {
    const { runId, terminalAtNotify } = await finish(`return 'done';`);

    expect(notifyParentOfRunCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ runId }),
      'completed'
    );
    expect(terminalAtNotify).toEqual([1]);
  });

  it('after run_failed', async () => {
    vi.spyOn(runtimeLogger, 'error').mockImplementation(() => {});
    const { terminalAtNotify } = await finish(
      `throw new Error('child failed');`
    );

    expect(notifyParentOfRunCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.anything(),
      'failed'
    );
    expect(terminalAtNotify).toEqual([1]);
  });
});

/** The World of the child the parent under test awaits. */
let childWorld: World | undefined;
/** What the child's `returnValue` read resolves with, once it finished. */
let childResult: (() => Promise<unknown>) | undefined;
// The real batched status read, as `run.returnValue` wires it.
registerStepFunction(
  'crk_readFinished',
  (...args: Parameters<typeof Run.readFinishedRunIds>) => {
    if (!childWorld) throw new Error('no child World');
    return readingChild.run(childWorld, () => Run.readFinishedRunIds(...args));
  }
);
registerStepFunction('crk_readValue', async () => await childResult?.());

// The module is compiled into real workflow bundles; it has no runtime
// imports, so its transpiled source runs in the VM as is.
const completionModule = ts.transpileModule(
  readFileSync(new URL('../child-run-completion.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
).outputText;

/** A parent that awaits `returnValue` of the child it is handed. */
const parentCode = `
const __completion = (function () { var exports = {}; ${completionModule}; return exports; })();
const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
const readFinished = useStep("crk_readFinished");
const readValue = useStep("crk_readValue");
async function workflow(childRunId) {
  return await __completion.awaitChildRunCompletion(
    childRunId,
    globalThis[Symbol.for("WORKFLOW_CONTEXT")].workflowRunId,
    () => readValue(childRunId),
    (...args) => readFinished(...args)
  );
}${registerWorkflow()}`;

/** A child whose second call on the key waits a second for its slot. */
const childCode = `
const rateLimit = globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")];
async function workflow() {
  await rateLimit({ key: "upstream", limit: 1, period: "1s" });
  await rateLimit({ key: "upstream", limit: 1, period: "1s" });
  return "child done";
}${registerWorkflow()}`;

/**
 * The incident this backstop exists for: a child suspended on a queued
 * `experimental_rateLimit()` call, and the one message that would have woken
 * it at its slot never arrived. Nothing else re-drives the child, and the
 * parent's safety-net read used to see it as `running` every time and move
 * on, so one lost wake held the parent open until someone cancelled it.
 */
describe.each([
  'node',
  'quickjs',
] as const)("the parent's safety check re-kicks a stalled child (%s engine)", (engine) => {
  const MINUTE = 60_000;
  const dueAt = (held: HeldMessage) => held.dueAtMs ?? +held.createdAt;
  const isTimer = (held: HeldMessage) =>
    (held.message as { waitContinuation?: unknown }).waitContinuation !==
    undefined;

  /** Delivers `world`'s messages that are due now, as its queue would. */
  async function deliverDue(world: AppendOnlyWorld) {
    setWorld(world.asWorld());
    for (let i = 0; i < 50; i++) {
      const next = world.held.find((held) => dueAt(held) <= Date.now());
      if (!next) return;
      await world.deliver(next);
    }
    throw new Error('the run never settled');
  }

  it('wakes a child whose only wake was lost, and the parent finishes', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});

    // The child runs up to its queued call, and its timer is lost.
    const child = await setupOrchestratorRun(
      childCode,
      [],
      { runSpecVersion: SPEC_VERSION_RATE_LIMITS },
      engine
    );
    await deliverDue(child.world);
    expect(eventsOf(child.world, 'rate_created')).toHaveLength(1);
    expect(child.world.held.length).toBeGreaterThan(0);
    expect(child.world.held.every(isTimer)).toBe(true);
    child.world.held.length = 0;
    childResult = () => runResult(child.world);

    // A minute later its parent starts waiting on it.
    vi.setSystemTime(Date.now() + MINUTE);
    const parent = await setupOrchestratorRun(
      parentCode,
      [child.runId],
      {},
      engine
    );
    childWorld = child.world.asWorld();
    await deliverDue(parent.world);
    // Still running: the first read only reports, and wakes nobody.
    expect(eventsOf(parent.world, 'wait_created')).toHaveLength(1);
    expect(child.world.held).toHaveLength(0);
    const wakesBefore = child.world.queueCalls.length;

    // Nothing moves until the parent's first safety check. That read finds
    // the child unfinished and idle, and sends it a plain wake.
    vi.setSystemTime(Date.now() + safetyCheckDelayMs(0) - MINUTE);
    await deliverDue(parent.world);
    expect(child.world.held).toHaveLength(0);
    vi.setSystemTime(Date.now() + MINUTE);
    await deliverDue(parent.world);
    expect(child.world.queueCalls.slice(wakesBefore)).toEqual([
      {
        queueName: '__wkf_workflow_workflow',
        message: {
          runId: child.runId,
          requestedAt: expect.any(Date),
          runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        },
        opts: {
          deploymentId: 'dpl_test',
          specVersion: SPEC_VERSION_RATE_LIMITS,
        },
      },
    ]);
    expect(runtimeLogger.warn).toHaveBeenCalledWith(
      'Re-kicked stalled child run',
      expect.objectContaining({
        workflowRunId: child.runId,
        lastEventType: 'rate_created',
        status: 'running',
      })
    );
    expect(eventsOf(parent.world, 'run_completed')).toHaveLength(0);

    // The wake is all the child needed: it takes its slot and finishes.
    for (let i = 0; i < 20 && child.world.held.length > 0; i++) {
      vi.setSystemTime(Math.max(Date.now(), ...child.world.held.map(dueAt)));
      await deliverDue(child.world);
    }
    expect(eventsOf(child.world, 'run_completed')).toHaveLength(1);
    expect(await runResult(child.world)).toBe('child done');

    // The harness child has no parent stamped, so no notification: the
    // parent's next safety check reads it as finished.
    vi.setSystemTime(Date.now() + safetyCheckDelayMs(1));
    await deliverDue(parent.world);
    expect(await runResult(parent.world)).toBe('child done');
    // Two safety checks, each a read that asked for the kick; the first
    // read, of a newly awaited child, did not.
    const reads = parent.world.events.filter(
      (event) =>
        (event.eventType === 'step_created' ||
          (event.eventType === 'step_started' &&
            dataOf(event)?.inline === true)) &&
        dataOf(event)?.stepName === 'crk_readFinished'
    );
    expect(reads).toHaveLength(3);
  }, 60_000);
});
