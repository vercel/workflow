// Run-ahead at boundaries where another writer's event can land below the
// writes in flight, on a World that stores `consumedThrough`
// (`./consumption-order.ts`).
//
// The workflow has the shape of an agent session: a pump keeps awaiting an
// inbox hook and aborts a controller on every payload, while the main loop
// runs steps. Another writer resumes the hook while speculative step writes
// are in flight. Every case replays the committed log from cold and compares.
import { type Event, eventIdToSlot } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import { contextStorage } from '../../step/context-storage.js';
import { getStepMetadata } from '../../step/get-step-metadata.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { SPECULATIVE_DECISIONS_CONTEXT_KEY } from '../constants.js';
import { setWorld } from '../world.js';
import { consumptionOrder } from './consumption-order.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'lo-inbox';
/** A remote World's round trip, so consecutive writes overlap. */
const WRITE_MS = 20;
/** A sleep that ends while a loop of steps with slow writes still runs. */
const SLEEP_MS = 400;
/** More steps than a loop gets through before what it runs beside ends it. */
const LOOP_LIMIT = 200;
/** A sleep raced against a step that takes {@link RACE_STEP_MS}. */
const RACE_SLEEP_MS = 40;
const RACE_STEP_MS = 300;

let currentWorld: AppendOnlyWorld | undefined;
/** Step ids whose body ran. */
let bodies: string[] = [];
/** Per body start: earlier outcomes not committed yet. */
let unconfirmedAtStart: number[] = [];

function noteBody(): void {
  bodies.push(getStepMetadata().stepId);
  const world = currentWorld;
  if (world) {
    unconfirmedAtStart.push(
      bodies.length - 1 - eventsOf(world, 'step_completed').length
    );
  }
}

registerStepFunction('lo_effect', async (n: number) => {
  noteBody();
  return n + 1;
});

// Commits a payload for the inbox hook of its own run before it returns.
// `countsAsOwnWrite` records it as `resumeHook()` does when a step resumes a
// hook of its own run; without it the payload is another process's.
registerStepFunction(
  'lo_poke',
  async (countsAsOwnWrite: false | 'resume' | 'abort') => {
    noteBody();
    const world = currentWorld!;
    const written = resumeInbox(world, world.events[0]!.runId, 'poke');
    const context = contextStorage.getStore();
    // A step-initiated abort leaves its hook resume to be awaited before
    // the step completes.
    if (countsAsOwnWrite === 'abort') {
      context?.preCompletionOps.push(written.then(() => {}));
      return;
    }
    await written;
    if (countsAsOwnWrite === 'resume' && context?.ownRunWrites) {
      context.ownRunWrites.count++;
    }
  }
);

registerStepFunction('lo_slow_plain', async () => {
  noteBody();
  await new Promise((r) => setTimeout(r, RACE_STEP_MS));
  return 'slow';
});

/** The branch steps whose body ran, in order. */
let branchBodies: string[] = [];
for (const [name, value] of [
  ['lo_branch_a', 'a'],
  ['lo_branch_b', 'b'],
] as const) {
  registerStepFunction(name, async () => {
    branchBodies.push(name);
    return value;
  });
}

/** What a step adds once its signal fired, against 1 before. */
const ABORTED_INCREMENT = 100;
/** Bodies of `lo_slow` that return at once, before one waits for its signal. */
const QUICK_BODIES = 2;
/** How long an outcome held in flight waits for the body after it. */
const AHEAD_WAIT_MS = 2_000;
/** How long that body waits for its signal before it gives up. */
const ABORT_WAIT_MS = 10_000;
/** The same, where the signal is expected not to come while the body runs. */
const SHORT_ABORT_WAIT_MS = 300;
let abortWaitMs = ABORT_WAIT_MS;
/** Called once, when a `lo_slow` body starts waiting for its signal. */
let onWaitingBody: (() => void) | undefined;
/** Per waiting `lo_slow` body: what ended its wait. */
let slowRuns: ('abort' | 'timeout')[] = [];
registerStepFunction('lo_slow', async (n: number, signal: AbortSignal) => {
  noteBody();
  if (n < QUICK_BODIES) return n + 1;
  const waiting = onWaitingBody;
  onWaitingBody = undefined;
  waiting?.();
  slowRuns.push(
    await new Promise<'abort' | 'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), abortWaitMs);
      const stop = () => {
        clearTimeout(timer);
        resolve('abort');
      };
      signal.addEventListener('abort', stop);
      if (signal.aborted) stop();
    })
  );
  return n + (signal.aborted ? ABORTED_INCREMENT : 1);
});

// The pump never stops awaiting the hook. A payload stops the main loop and
// aborts the controller whose signal every step holds, so both an awaited
// user hook and an `AbortController` hook are open at every boundary.
const pumpWorkflow = (
  stepName: string
) => `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(stepName)});
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(limit, stopAfter) {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    const controller = new AbortController();
    let stop = false;
    const got = [];
    (async () => {
      for await (const payload of hook) {
        got.push(payload.id);
        if (got.length >= stopAfter) {
          stop = true;
          controller.abort();
        }
      }
    })();
    let n = 0;
    while (!stop && n < limit) n = await step(n, controller.signal);
    return [n, got];
  }${registerWorkflow()}`;

/**
 * Replays the run's committed log, up to `until` (its terminal event by
 * default), in a fresh World and a fresh VM, and returns that World.
 */
async function coldReplay(
  world: AppendOnlyWorld,
  code: string,
  options: {
    until?: number;
    map?: (event: Event) => Event;
    consumedThrough?: boolean;
    /** Replay on this engine, whatever engine the run was lived on. */
    engine?: 'node' | 'quickjs';
  } = {}
) {
  const cold = new AppendOnlyWorld(
    options.consumedThrough === false ? { consumedThrough: false } : {}
  );
  const liveRun = await world.asWorld().runs.get(world.events[0]!.runId);
  const run = options.engine
    ? {
        ...liveRun,
        executionContext: {
          ...liveRun.executionContext,
          workflowVm: options.engine,
        },
      }
    : liveRun;
  const terminal = world.events.findIndex(
    (event) => event.eventType === 'run_completed'
  );
  const events = world.events
    .slice(0, options.until ?? terminal)
    .map((event) => (options.map ? options.map(event) : event));
  cold.seedLog({ ...run, status: 'running' }, events);
  setWorld(cold.asWorld());
  currentWorld = cold;
  await workflowEntrypoint(code)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId: run.runId }));
  await cold.runUntilIdle();
  return cold;
}

const inboxHookId = (world: AppendOnlyWorld) =>
  eventsOf(world, 'hook_created').find((e) => dataOf(e)?.token === TOKEN)
    ?.correlationId;

async function resumeInbox(world: AppendOnlyWorld, runId: string, id: string) {
  return world.appendOutOfBand({
    eventType: 'hook_received',
    runId,
    correlationId: inboxHookId(world),
    eventData: {
      token: TOKEN,
      payload: await dehydrateStepReturnValue({ id }, runId, undefined),
    },
  } as unknown as Partial<Event>);
}

const slotOf = (event: Event): number => eventIdToSlot(event.eventId) ?? -1;

/** What the log and the process logs say about one finished run. */
function facts(
  world: AppendOnlyWorld,
  info: { mock: { calls: unknown[][] } },
  error: { mock: { calls: unknown[][] } }
) {
  const hookId = inboxHookId(world);
  const payloads = world.events.filter(
    (e) => e.eventType === 'hook_received' && e.correlationId === hookId
  );
  const started = eventsOf(world, 'step_started').map((e) => e.correlationId);
  const consumed = consumptionOrder(world.events);
  const firstPayload = payloads[0];
  return {
    payloads: payloads.length,
    marked: world.events.filter((e) => e.consumedThrough !== undefined).length,
    // Events at a higher slot than the payload that the workflow consumed
    // before it: decided without the payload, and replayed that way.
    consumedBeforePayload: firstPayload
      ? consumed
          .slice(0, consumed.indexOf(firstPayload))
          .filter((e) => slotOf(e) > slotOf(firstPayload)).length
      : 0,
    bodies: bodies.length,
    recordedSteps: new Set(started).size,
    duplicateStarts: started.length - new Set(started).size,
    unrecordedBodies: bodies.filter((id) => !started.includes(id)).length,
    ranAhead: Math.max(0, ...unconfirmedAtStart),
    stops: info.mock.calls.filter(([m]) =>
      String(m).includes('Run-ahead stopped')
    ).length,
    corruption: error.mock.calls.filter((call) =>
      call.some((part) => String(part).includes('possibleLogCorruption'))
    ).length,
  };
}

beforeEach(() => {
  bodies = [];
  branchBodies = [];
  unconfirmedAtStart = [];
  slowRuns = [];
  abortWaitMs = ABORT_WAIT_MS;
  onWaitingBody = undefined;
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'live-order.example.test');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
  currentWorld = undefined;
});

// How a run comes to allow speculative decisions, and what that covers.
// Both engines run ahead. When another writer's event lands below writes in
// flight, the node engine takes it in place; QuickJS restarts the delivery
// from a fresh load, once, and both replay to what the run already wrote.
describe.each([
  'node',
  'quickjs',
] as const)('a run that allows speculative decisions (%s engine)', (engine) => {
  /** A step whose outcome another invocation writes. */
  const BACKGROUND = 'lo_background';
  registerStepFunction(BACKGROUND, async () => 'background');

  // `kind` picks what is open beside the loop of inline steps: the pump's
  // awaited hook and `AbortController`, a step another invocation runs, or
  // a sleep that ends while the loop runs.
  const besideWorkflow = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const step = useStep("lo_effect"), background = useStep(${JSON.stringify(BACKGROUND)});
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(kind, limit) {
    let stop = false;
    const seen = [];
    const done = (what) => { seen.push(what); stop = true; };
    let first;
    if (kind === "hook") {
      const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
      const controller = new AbortController();
      (async () => { for await (const payload of hook) { controller.abort(); done(payload.id); } })();
    } else if (kind === "background") {
      // Created with the loop's first step: one of the two runs elsewhere.
      first = step(0);
      background().then(done);
    }
    let n = first ? await first : 0;
    if (kind === "sleep") {
      // Started after a first step, so the time the run takes to get going
      // is not part of the sleep.
      n = await step(n);
      sleep(${JSON.stringify(`${SLEEP_MS}ms`)}).then(() => done("slept"));
    }
    while (!stop && n < limit) n = await step(n);
    return [n, seen];
  }${registerWorkflow()}`;

  async function run(
    kind: 'hook' | 'background' | 'sleep',
    options: {
      stamp?: boolean;
      replayOn?: 'node' | 'quickjs';
      /** The run is expected to run ahead of its writes. */
      runsAhead?: boolean;
    } = {}
  ) {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    // One inline step at a time, so the second step of the first boundary
    // goes to another invocation.
    if (kind === 'background') vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '1');
    let injected = false;
    /** `step_completed` writes the delivery sent so far. */
    let outcomesSent = 0;
    // The outcome of the loop's first step. Beside a sleep, the boundary
    // after the step before the loop also creates the sleep, and a boundary
    // with a new wait commits its creations first, in order behind that
    // outcome, so no body can start ahead of it.
    const firstLoopOutcome = kind === 'sleep' ? 1 : 0;
    const { world, runId, start } = await setupOrchestratorRun(
      besideWorkflow,
      [kind, LOOP_LIMIT],
      {
        async beforeCreate(data: { eventType: string }) {
          if (data.eventType !== 'step_completed') return;
          // In a run expected to run ahead, the loop's first outcome stays
          // in flight until the body after it has started, so the run is
          // ahead of the write whatever the pace of the event loop: beside
          // a hook the loop runs only a few steps before the payload ends
          // it, and on a loaded machine each of those writes can commit
          // before the next body starts. A run that does not run ahead
          // never starts that body, and the write goes through once the
          // wait gives up.
          const outcome = outcomesSent++;
          if (options.runsAhead && outcome === firstLoopOutcome) {
            await vi
              .waitFor(
                () => expect(bodies.length).toBeGreaterThan(outcome + 1),
                { timeout: AHEAD_WAIT_MS, interval: 1 }
              )
              .catch(() => {});
          }
          await new Promise((r) => setTimeout(r, WRITE_MS));
          if (injected || eventsOf(world, 'step_completed').length < 3) return;
          injected = true;
          if (kind === 'hook') await resumeInbox(world, runId, 'm1');
          if (kind === 'background') {
            // The other invocation's writes, while outcomes are in flight.
            const created = world.events.find(
              (e) =>
                e.eventType === 'step_created' &&
                dataOf(e)?.stepName === BACKGROUND
            );
            expect(created).toBeDefined();
            for (const eventType of ['step_started', 'step_completed']) {
              world.appendOutOfBand({
                eventType,
                runId,
                correlationId: created?.correlationId,
                eventData: {
                  stepName: BACKGROUND,
                  ...(eventType === 'step_started'
                    ? { attempt: 1 }
                    : {
                        workflowName: 'workflow',
                        result: await dehydrateStepReturnValue(
                          'background',
                          runId,
                          undefined
                        ),
                      }),
                },
              } as unknown as Partial<Event>);
            }
          }
        },
      },
      engine
    );
    // As `start({ allowSpeculativeDecisions })` stamps the run.
    if (options.stamp !== undefined) {
      const stamped = await world.asWorld().runs.get(runId);
      (stamped.executionContext as Record<string, unknown>)[
        SPECULATIVE_DECISIONS_CONTEXT_KEY
      ] = options.stamp;
    }
    currentWorld = world;
    // Only the orchestrator's messages: the background step's own message
    // is the writer above.
    await world.deliver(start);
    for (;;) {
      const wake = world.held.find(
        (held) => (held.message as { stepId?: string }).stepId === undefined
      );
      if (!wake) break;
      await world.deliver(wake);
    }
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const ahead = Math.max(0, ...unconfirmedAtStart.slice(1));
    const liveBodies = bodies.length;
    const cold = await coldReplay(world, besideWorkflow, {
      ...(options.replayOn ? { engine: options.replayOn } : {}),
    });
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(live);
    expect(bodies.length).toBe(liveBodies);
    expect(f.corruption + f.unrecordedBodies + f.duplicateStarts).toBe(0);
    // The QuickJS engine's restart on a displaced write is logged as a stop.
    expect(f.stops).toBeLessThanOrEqual(engine === 'quickjs' ? 1 : 0);
    return { live, f, ahead };
  }

  const EXPECTED = { hook: 'm1', background: 'background', sleep: 'slept' };

  describe.each([
    'hook',
    'background',
    'sleep',
  ] as const)('beside %s', (kind) => {
    it('runs ahead where the run was started with the option, and a replay agrees', async () => {
      const { live, f, ahead } = await run(kind, {
        stamp: true,
        runsAhead: true,
      });
      expect(live[1]).toEqual([EXPECTED[kind]]);
      expect(ahead).toBeGreaterThan(0);
      expect(f.marked).toBeGreaterThan(0);
    });

    it('waits for its writes otherwise, and writes no marks', async () => {
      const { live, f, ahead } = await run(kind);
      expect(live[1]).toEqual([EXPECTED[kind]]);
      expect(ahead).toBe(0);
      expect(f.marked).toBe(0);
    });
  });

  // A run with no stamped engine replays on whichever engine its handler
  // uses. QuickJS writes no marks, and reads them.
  it.each([
    'hook',
    'background',
    'sleep',
  ] as const)('a log written beside %s replays the same on the other engine', async (kind) => {
    const { live } = await run(kind, {
      stamp: true,
      runsAhead: true,
      replayOn: engine === 'node' ? 'quickjs' : 'node',
    });
    expect(live[1]).toEqual([EXPECTED[kind]]);
  });

  // A step and a sleep race, and the sleep's completion is still being
  // written when the step returns. The workflow consumes the completion when
  // it commits, so the step's outcome must not be handed over, or marked, as
  // if it came first: a replay would settle the race the other way and never
  // ask for the step the log holds.
  it('writes an outcome made while a sleep completion is in flight behind it', async () => {
    const raceWorkflow = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const slow = useStep("lo_slow_plain"), step = useStep("lo_effect");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    let n = 0;
    for (let i = 0; i < 2; i++) n = await step(n);
    const won = await Promise.race([
      slow().then(() => "step"),
      sleep(${JSON.stringify(`${RACE_SLEEP_MS}ms`)}).then(() => "sleep"),
    ]);
    if (won === "sleep") n = await step(n);
    return [won, n];
  }${registerWorkflow()}`;
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { world } = await setupOrchestratorRun(
      raceWorkflow,
      [],
      {
        async beforeCreate(data: { eventType: string }) {
          // The completion is in flight from when the sleep ends until
          // after the step has returned.
          if (data.eventType === 'wait_completed') {
            await new Promise((r) => setTimeout(r, RACE_STEP_MS));
          }
        },
      },
      engine
    );
    currentWorld = world;
    await world.runUntilIdle();
    error.mockRestore();
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    const live = await runResult(world);
    expect(live).toEqual(['sleep', 3]);
    const cold = await coldReplay(world, raceWorkflow);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(live);
  });

  it('follows the environment of the process that runs a run with no stamp', async () => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    const { ahead, f } = await run('hook', { runsAhead: true });
    expect(ahead).toBeGreaterThan(0);
    expect(f.marked).toBeGreaterThan(0);
  });

  it('keeps a run that was started without it off, whatever the environment', async () => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    const { ahead, f } = await run('hook', { stamp: false });
    expect(ahead).toBe(0);
    expect(f.marked).toBe(0);
  });

  it('is off for every run where the environment says 0', async () => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '0');
    const { ahead, f } = await run('hook', { stamp: true });
    expect(ahead).toBe(0);
    expect(f.marked).toBe(0);
  });
});

// The cost of the option. A step's body starts before its creation commits,
// and before the outcome it was decided on commits. If those writes are lost
// and a payload is recorded meanwhile, the retry takes the branch the payload
// selects, and the step that ran is in no log.
describe('a step whose creation is lost beside a payload (node engine)', () => {
  /** Steps the workflow awaits before it picks a branch. */
  const WARM_STEPS = 2;
  const branchWorkflow = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const warm = useStep("lo_effect"), a = useStep("lo_branch_a"), b = useStep("lo_branch_b");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    let foo = false;
    hook.then(() => { foo = true; });
    let n = 0;
    for (let i = 0; i < ${WARM_STEPS}; i++) n = await warm(n);
    return foo ? ["b", await b(n)] : ["a", await a(n)];
  }${registerWorkflow()}`;

  async function run(speculative: boolean) {
    if (speculative) vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    // The event store goes down while the second warm-up outcome is being
    // written: that write and every later one of the delivery is lost, and
    // a payload for the hook is recorded in the meantime.
    let outage: PromiseWithResolvers<void> | undefined;
    let firstDelivery = true;
    let outcomes = 0;
    const { world, runId, start } = await setupOrchestratorRun(
      branchWorkflow,
      [],
      {
        async beforeCreate(data: { eventType: string }) {
          if (!firstDelivery) return;
          if (outage) {
            await outage.promise;
            throw new Error('event store unavailable');
          }
          if (data.eventType !== 'step_completed' || ++outcomes < WARM_STEPS) {
            return;
          }
          outage = Promise.withResolvers<void>();
          // A run that decides ahead of its writes has started step A by
          // the time the outage is over.
          if (speculative) {
            await vi.waitFor(() =>
              expect(branchBodies).toContain('lo_branch_a')
            );
          }
          await resumeInbox(world, runId, 'm1');
          outage.resolve();
          throw new Error('event store unavailable');
        },
      }
    );
    currentWorld = world;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await world.deliver(start).catch(() => {});
    firstDelivery = false;
    if (!world.held.some((held) => held.messageId === start.messageId)) {
      world.held.push({ ...start, deliveryCount: 2 });
    }
    await world.runUntilIdle();
    error.mockRestore();
    const recorded = new Set(
      eventsOf(world, 'step_started').map((e) => dataOf(e)?.stepName)
    );
    return { result: await runResult(world), recorded };
  }

  it('runs and never records it where the run allows speculative decisions', async () => {
    const { result, recorded } = await run(true);
    expect(result).toEqual(['b', 'b']);
    expect(branchBodies).toEqual(['lo_branch_a', 'lo_branch_b']);
    expect(recorded.has('lo_branch_a')).toBe(false);
  });

  it('runs no step it does not record where the run does not', async () => {
    // The workflow waits for the outcome that was lost, so it had picked no
    // branch. The retry takes the same branch and step A never ran.
    const { result, recorded } = await run(false);
    expect(result).toEqual(['b', 'b']);
    expect(branchBodies).toEqual(['lo_branch_b']);
    expect(recorded.has('lo_branch_a')).toBe(false);
  });
});

describe('run-ahead beside an awaited hook, with consumedThrough (node engine)', () => {
  // The pump's `AbortController` is open at every boundary, so these run
  // under the app-wide default.
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  });

  it.each([
    2, 3, 5,
  ])('a payload that lands below speculative writes after outcome %i is consumed after them, live and on replay', async (at) => {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_effect');
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(source, [50, 1], {
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        if (!injected && eventsOf(world, 'step_completed').length >= at) {
          injected = true;
          await resumeInbox(world, runId, 'm1');
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const liveBodies = bodies.length;
    const cold = await coldReplay(world, source);

    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(live[1]).toEqual(['m1']);
    // The hook was awaited the whole time, and the loop still ran ahead.
    expect(f.ranAhead).toBeGreaterThan(0);
    expect(f.marked).toBeGreaterThan(0);
    // The payload sits below events the workflow consumed before it.
    expect(f.consumedBeforePayload).toBeGreaterThan(0);
    // Nothing was stopped, discarded or run twice.
    expect(f.stops).toBe(0);
    expect(f.corruption).toBe(0);
    expect(f.unrecordedBodies).toBe(0);
    expect(f.duplicateStarts).toBe(0);
    expect(f.bodies).toBe(f.recordedSteps);
    expect(live[0]).toBe(f.recordedSteps);
    // A cold replay of the committed log decides the same, and runs no body.
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(live);
    expect(bodies.length).toBe(liveBodies);
    expect(eventsOf(cold, 'step_created')).toHaveLength(
      eventsOf(world, 'step_created').length
    );
  });

  it('a replay that ignores the marks decides differently from the log', async () => {
    const source = pumpWorkflow('lo_effect');
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(source, [50, 1], {
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        if (!injected && eventsOf(world, 'step_completed').length >= 3) {
          injected = true;
          await resumeInbox(world, runId, 'm1');
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const live = await runResult(world);
    vi.stubEnv('WORKFLOW_REPLAY_DIVERGENCE_MAX_RETRIES', '0');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cold = await coldReplay(world, source, {
      map: ({ consumedThrough: _, ...event }) => event as Event,
    });
    // In slot order the payload stops the loop before steps the log already
    // holds, which a replay cannot place.
    const failed = eventsOf(cold, 'run_failed');
    const result = failed.length === 0 ? await runResult(cold) : undefined;
    expect(
      failed.length > 0 || JSON.stringify(result) !== JSON.stringify(live)
    ).toBe(true);
    error.mockRestore();
  });

  // A payload for a step that is already running. `lands` is when another
  // writer commits it: as the body starts, while the delivery's writes for
  // the steps before it are in flight (so it takes a position the log holds
  // a speculative event at), or once those writes have settled.
  const LANDS = [
    'while writes are in flight',
    'once the writes settled',
  ] as const;
  async function steerRunningStep(
    engine: 'node' | 'quickjs',
    lands: (typeof LANDS)[number]
  ) {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_slow');
    /** `step_completed` writes the delivery sent so far. */
    let outcomesSent = 0;
    const { world, runId } = await setupOrchestratorRun(
      source,
      [6, 1],
      {
        subscribe: true,
        async beforeCreate(data: { eventType: string }) {
          if (data.eventType !== 'step_completed') return;
          // The outcome of a quick body stays in flight until the body after
          // it has started, so the delivery is ahead of the write whatever
          // the pace of the event loop. A delivery that does not run ahead
          // never starts that body, and the write goes through once the wait
          // gives up.
          const outcome = outcomesSent++;
          if (outcome < QUICK_BODIES) {
            await vi
              .waitFor(
                () => expect(bodies.length).toBeGreaterThan(outcome + 1),
                { timeout: AHEAD_WAIT_MS, interval: 1 }
              )
              .catch(() => {});
          }
          await new Promise((r) => setTimeout(r, WRITE_MS));
        },
      },
      engine
    );
    currentWorld = world;
    let inFlightAtResume = -1;
    const resumed = new Promise<void>((resolve, reject) => {
      onWaitingBody = () => {
        (async () => {
          if (lands === 'once the writes settled') {
            await vi.waitFor(
              () =>
                expect(eventsOf(world, 'step_completed')).toHaveLength(
                  QUICK_BODIES
                ),
              { timeout: ABORT_WAIT_MS }
            );
          }
          inFlightAtResume =
            QUICK_BODIES - eventsOf(world, 'step_completed').length;
          await resumeInbox(world, runId, 'steer');
        })().then(resolve, reject);
      };
    });
    await world.runUntilIdle();
    await resumed;
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const cold = await coldReplay(world, source);
    expect(live[1]).toEqual(['steer']);
    expect(f.corruption + f.unrecordedBodies + f.duplicateStarts).toBe(0);
    expect(await runResult(cold)).toEqual(live);
    return { f, inFlightAtResume };
  }

  it.each(
    LANDS
  )('aborts the step in flight when a payload arrives %s, and a replay agrees', async (lands) => {
    const { f, inFlightAtResume } = await steerRunningStep('node', lands);
    // The body in flight saw the abort and returned on it.
    expect(slowRuns).toEqual(['abort']);
    expect(f.ranAhead).toBeGreaterThan(0);
    expect(f.stops).toBe(0);
    if (lands === 'while writes are in flight') {
      expect(inFlightAtResume).toBeGreaterThan(0);
    } else {
      expect(inFlightAtResume).toBe(0);
    }
  }, 20_000);

  it('on QuickJS, aborts the step in flight when a payload arrives once the writes settled', async () => {
    await steerRunningStep('quickjs', 'once the writes settled');
    expect(slowRuns).toEqual(['abort']);
  }, 20_000);

  // QuickJS restarts the delivery when another writer's event takes the
  // position of a write in flight, and a restart waits for the bodies that
  // are running. The payload reaches the workflow when the step returns.
  it('on QuickJS, a payload that arrives while writes are in flight reaches the workflow after the running step', async () => {
    abortWaitMs = SHORT_ABORT_WAIT_MS;
    const { inFlightAtResume } = await steerRunningStep(
      'quickjs',
      'while writes are in flight'
    );
    expect(inFlightAtResume).toBeGreaterThan(0);
    expect(slowRuns).toEqual(['timeout']);
  }, 20_000);

  it('consumes two payloads that land back to back in order', async () => {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_effect');
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(source, [50, 2], {
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        if (!injected && eventsOf(world, 'step_completed').length >= 3) {
          injected = true;
          await resumeInbox(world, runId, 'm1');
          await resumeInbox(world, runId, 'm2');
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const cold = await coldReplay(world, source);
    expect(live[1]).toEqual(['m1', 'm2']);
    expect(
      f.stops + f.corruption + f.unrecordedBodies + f.duplicateStarts
    ).toBe(0);
    expect(await runResult(cold)).toEqual(live);
  });

  it('keeps running ahead after a payload that does not stop the loop', async () => {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_effect');
    const LIMIT = 40;
    let injected = 0;
    const { world, runId } = await setupOrchestratorRun(source, [LIMIT, 99], {
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        // A payload every few outcomes, for the whole run.
        const done = eventsOf(world, 'step_completed').length;
        if (done >= (injected + 1) * 4 && injected < 5) {
          injected++;
          await resumeInbox(world, runId, `m${injected}`);
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const starts = [...unconfirmedAtStart];
    const cold = await coldReplay(world, source);
    expect(live).toEqual([LIMIT, ['m1', 'm2', 'm3', 'm4', 'm5']]);
    expect(f.bodies).toBe(LIMIT);
    expect(
      f.stops + f.corruption + f.unrecordedBodies + f.duplicateStarts
    ).toBe(0);
    // Bodies still start ahead of unconfirmed outcomes after the last payload.
    const lastPayload = world.events.findLast(
      (e) => e.eventType === 'hook_received'
    )!;
    const startedAfter = eventsOf(world, 'step_started').filter(
      (e) => slotOf(e) > slotOf(lastPayload)
    ).length;
    expect(startedAfter).toBeGreaterThan(2);
    expect(Math.max(...starts.slice(-startedAfter + 1))).toBeGreaterThan(0);
    expect(await runResult(cold)).toEqual(live);
  });

  // @lat: [[testing#Testing#Speculative decisions#Payload after the workflow returned]]
  it.each(
    (['node', 'quickjs'] as const).flatMap((liveEngine) =>
      (['node', 'quickjs'] as const).flatMap((replayEngine) =>
        [true, false].map((speculative) => ({
          liveEngine,
          replayEngine,
          speculative,
        }))
      )
    )
  )('returns the same value live on $liveEngine and replayed on $replayEngine for a payload that lands after the return (speculative decisions $speculative)', async ({
    liveEngine,
    replayEngine,
    speculative,
  }) => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', speculative ? '1' : '0');
    const source = pumpWorkflow('lo_effect');
    const LIMIT = 12;
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(
      source,
      [LIMIT, 1],
      {
        async beforeCreate(data: {
          eventType: string;
          correlationId?: string;
        }) {
          // The payload commits after the workflow returned and below the
          // run's completion: beside the last step's outcome when that is
          // written ahead, else beside the completion itself.
          const last = speculative
            ? data.eventType === 'step_completed' &&
              data.correlationId === bodies[LIMIT - 1]
            : data.eventType === 'run_completed';
          if (data.eventType === 'step_completed') {
            await new Promise((r) => setTimeout(r, WRITE_MS));
          }
          if (!injected && last) {
            injected = true;
            await resumeInbox(world, runId, 'late');
          }
        },
      },
      liveEngine
    );
    currentWorld = world;
    await world.runUntilIdle();
    const live = await runResult(world);
    const payload = eventsOf(world, 'hook_received');
    const completion = eventsOf(world, 'run_completed');
    const cold = await coldReplay(world, source, { engine: replayEngine });
    expect(payload).toHaveLength(1);
    expect(completion).toHaveLength(1);
    expect(slotOf(payload[0]!)).toBeLessThan(slotOf(completion[0]!));
    // The workflow returns its payload array by reference, so an engine
    // that fed the payload to the settled workflow would show it here.
    expect(live).toEqual([LIMIT, []]);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(live);
  });

  it('leaves a payload that lands after the workflow returned unconsumed, live and on replay', async () => {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_effect');
    const LIMIT = 12;
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(source, [LIMIT, 1], {
      async beforeCreate(data: { eventType: string; correlationId?: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        // The last step's outcome is about to be sent. The workflow was
        // handed it when the body returned, a round trip ago, and has
        // returned; the payload commits below the outcome all the same.
        if (!injected && data.correlationId === bodies[LIMIT - 1]) {
          injected = true;
          await resumeInbox(world, runId, 'late');
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const cold = await coldReplay(world, source);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(live).toEqual([LIMIT, []]);
    expect(f.payloads).toBe(1);
    expect(f.consumedBeforePayload).toBeGreaterThan(0);
    expect(
      f.stops + f.corruption + f.unrecordedBodies + f.duplicateStarts
    ).toBe(0);
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    expect(await runResult(cold)).toEqual(live);
  });

  it('a delivery that takes over after the payload landed consumes it after the marked events', async () => {
    const source = pumpWorkflow('lo_effect');
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(source, [50, 1], {
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        if (!injected && eventsOf(world, 'step_completed').length >= 3) {
          injected = true;
          await resumeInbox(world, runId, 'm1');
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const payload = world.events.find((e) => e.eventType === 'hook_received')!;
    // The log as it stood when the last event decided without the payload
    // committed: the first orchestrator dies there, having consumed the
    // payload in its VM at most.
    const decidedWithout = world.events.filter(
      (e) =>
        e.consumedThrough !== undefined &&
        e.consumedThrough < slotOf(payload) &&
        slotOf(e) > slotOf(payload)
    );
    expect(decidedWithout.length).toBeGreaterThan(0);
    const until =
      world.events.indexOf(decidedWithout[decidedWithout.length - 1]!) + 1;
    const stepsBefore = world.events
      .slice(0, until)
      .filter((e) => e.eventType === 'step_created').length;
    bodies = [];
    const cold = await coldReplay(world, source, { until });
    expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
    const [n, got] = (await runResult(cold)) as [number, string[]];
    expect(got).toEqual(['m1']);
    // It goes on from the steps the log holds and creates none of them
    // again. A step whose outcome had not committed runs again, as after
    // any crash.
    expect(n).toBeGreaterThanOrEqual(stepsBefore);
    const started = eventsOf(cold, 'step_created').map((e) => e.correlationId);
    expect(new Set(started).size).toBe(started.length);
  });

  // A payload that commits while a step's body runs. Whether the workflow
  // sees it before the step's result depends on who wrote it.
  describe('a payload committed during a step', () => {
    const pokeWorkflow = `const warm = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lo_effect");
  const poke = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lo_poke");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(countsAsOwnWrite) {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    let seen = 0;
    (async () => { for await (const _ of hook) seen++; })();
    let n = 0;
    for (let i = 0; i < 3; i++) n = await warm(n);
    await poke(countsAsOwnWrite);
    return seen;
  }${registerWorkflow()}`;

    async function run(
      countsAsOwnWrite: false | 'resume' | 'abort',
      options: { consumedThrough?: boolean } = {}
    ) {
      const { world } = await setupOrchestratorRun(
        pokeWorkflow,
        [countsAsOwnWrite],
        {
          ...options,
          async beforeCreate(data: { eventType: string }) {
            if (data.eventType === 'step_completed') {
              await new Promise((r) => setTimeout(r, WRITE_MS));
            }
          },
        }
      );
      currentWorld = world;
      await world.runUntilIdle();
      const live = await runResult(world);
      const cold = await coldReplay(world, pokeWorkflow, options);
      expect(eventsOf(cold, 'run_failed')).toHaveLength(0);
      expect(await runResult(cold)).toEqual(live);
      return live;
    }

    it.each([
      'resume',
      'abort',
    ] as const)('written by the step itself (%s), it is consumed before the step result', async (how) => {
      // `resumeHook()` on a hook of the step's own run, or a step-initiated
      // abort: the outcome goes the awaited way.
      expect(await run(how)).toBe(1);
    });

    it('written by another process, it is consumed after the step result', async () => {
      // The orchestrator handed the result to the workflow when the body
      // returned, before it could know of the payload. A replay agrees.
      expect(await run(false)).toBe(0);
    });

    it('written by another process on a World without the capability, it is consumed first', async () => {
      // The outcome waits for its commit, whose report names the payload.
      expect(await run(false, { consumedThrough: false })).toBe(1);
    });
  });

  it('does not run ahead beside an awaited hook on a World without the capability', async () => {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_effect');
    let injected = false;
    const { world, runId } = await setupOrchestratorRun(source, [50, 1], {
      consumedThrough: false,
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType !== 'step_completed') return;
        await new Promise((r) => setTimeout(r, WRITE_MS));
        if (!injected && eventsOf(world, 'step_completed').length >= 3) {
          injected = true;
          await resumeInbox(world, runId, 'm1');
        }
      },
    });
    currentWorld = world;
    await world.runUntilIdle();
    const live = (await runResult(world)) as [number, string[]];
    const f = facts(world, info, error);
    const cold = await coldReplay(world, source, { consumedThrough: false });
    expect(live[1]).toEqual(['m1']);
    expect(f.ranAhead).toBe(0);
    expect(f.marked).toBe(0);
    expect(f.stops + f.corruption).toBe(0);
    expect(await runResult(cold)).toEqual(live);
  });

  it('turns itself off for a World that declares the capability and drops the mark', async () => {
    const info = vi.spyOn(runtimeLogger, 'info');
    const error = vi.spyOn(console, 'error');
    const source = pumpWorkflow('lo_effect');
    const { world } = await setupOrchestratorRun(source, [8, 1], {
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType === 'step_completed') {
          await new Promise((r) => setTimeout(r, WRITE_MS));
        }
      },
      consumedThrough: 'declared-only',
    });
    currentWorld = world;
    await world.runUntilIdle();
    const f = facts(world, info, error);
    // The first marked write stops the delivery, which starts again from the
    // log with run-ahead off; later deliveries in this process never mark.
    expect(f.stops).toBe(1);
    expect(f.corruption).toBe(0);
    expect(((await runResult(world)) as [number, string[]])[0]).toBe(8);
  });
});
