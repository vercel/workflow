import { randomBytes } from 'node:crypto';
import {
  FatalError,
  InBandSupersededError,
  RetryableError,
  WorkflowWorldError,
} from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import {
  type Event,
  type SnapshotMetadata,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  creationsOf,
  dataOf,
  eventsOf,
  expectRefusalRedelivery,
  ORCHESTRATOR_QUEUE,
  orchestratorMessagesOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import {
  MAX_IN_BAND_CREATION_BATCH_BYTES,
  MAX_MAX_INLINE_STEPS,
  MAX_RUN_AHEAD_DEPTH,
  RUN_AHEAD_DEPTH,
} from '../constants.js';
import {
  SLOT_GAP_RECHECK_ATTEMPTS,
  SLOT_GAP_RECHECK_BASE_DELAY_MS,
} from '../helpers.js';
import { wakeUpRun } from '../runs.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/** What the next checks of the inline deadline answer; the real one after. */
const inlineDeadlineAnswers = vi.hoisted((): boolean[] => []);
vi.mock('./deadline.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./deadline.js')>();
  return {
    ...original,
    mayStartInlineStep: (
      params: Parameters<typeof original.mayStartInlineStep>[0]
    ) => inlineDeadlineAnswers.shift() ?? original.mayStartInlineStep(params),
  };
});

// Run-ahead (runtime/out-of-band-observation.ts): at an inert boundary an
// inline step's outcome reaches the workflow before its write commits, so
// the next step's body can start while the previous step_completed is still
// in flight.

let currentWorld: AppendOnlyWorld | undefined;
/** Per body start: how many earlier steps' outcomes had not committed yet. */
let unconfirmedAtStart: number[] = [];
let bodiesStarted = 0;
let bodiesFinished = 0;
/** Per body start: how many step outcomes had committed. */
let completedAtStart: number[] = [];

registerStepFunction('ra_inc', async (n: number) => {
  bodiesStarted++;
  const world = currentWorld;
  if (world) {
    const outcomes = eventsOf(world, 'step_completed').length;
    completedAtStart.push(outcomes);
    // Every step before this one is `bodiesStarted - 1`.
    unconfirmedAtStart.push(bodiesStarted - 1 - outcomes);
  }
  bodiesFinished++;
  return n + 1;
});

const step = `globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_inc")`;

/** Holds `ra_gate`'s body until released; `entered` settles once it runs. */
let gate = withResolvers<void>();
let gateEntered = withResolvers<void>();
registerStepFunction('ra_gate', async () => {
  gateEntered.resolve();
  await gate.promise;
  return 'gated';
});

// A sleep the workflow awaits after an inline step that is still running
// when `run.wakeUp()` names it.
const sleepAroundGatedStep = `const gated = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_gate");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    const timer = sleep("1h");
    const value = await gated();
    await timer;
    return value;
  }${registerWorkflow()}`;

/** Per `ra_once` body start: whether its own `step_started` had committed. */
let onceStartDurable: boolean[] = [];
let onceBodies = 0;
// A step that allows no retries: not idempotent, so it must not run ahead of
// its start.
const once = Object.assign(
  async (n: number) => {
    onceBodies++;
    const world = currentWorld;
    if (world) {
      onceStartDurable.push(
        eventsOf(world, 'step_started').length >= onceBodies
      );
    }
    return n + 1;
  },
  { maxRetries: 0 }
);
registerStepFunction('ra_once', once);

const onceSequential = `const once = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_once");
  async function workflow(steps) {
    let n = 0;
    for (let i = 0; i < steps; i++) n = await once(n);
    return n;
  }${registerWorkflow()}`;

const sequential = `const inc = ${step};
  async function workflow(steps) {
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return n;
  }${registerWorkflow()}`;

registerStepFunction('ra_fatal', async () => {
  throw new FatalError('declined');
});
// A step that fails at once, then a step the workflow runs once it caught
// the failure.
const failThenContinue = `const fail = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_fatal");
  const inc = ${step};
  async function workflow() {
    try {
      await fail();
    } catch {
      return await inc(0);
    }
  }${registerWorkflow()}`;

// An open hook nobody awaits until the loop is done.
const unobservedHook = `const inc = ${step};
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(steps) {
    const hook = createHook({ token: "ra-unobserved" });
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return n;
  }${registerWorkflow()}`;

// A hook the workflow waits on while it runs steps, then a second loop
// after the hook resolved.
const observedHook = `const inc = ${step};
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(steps) {
    const hook = createHook({ token: "ra-observed" });
    let resolved = false;
    hook.then(() => { resolved = true; });
    let n = 0;
    while (!resolved && n < 50) n = await inc(n);
    for (let i = 0; i < steps; i++) n = await inc(n);
    return n;
  }${registerWorkflow()}`;

// A branch on the clock after a step, beside a hook nothing awaits.
let branchBodies: string[] = [];
registerStepFunction('ra_first', async () => 'first');
registerStepFunction('ra_early', async () => {
  branchBodies.push('early');
  return 'early';
});
registerStepFunction('ra_late', async () => {
  branchBodies.push('late');
  return 'late';
});
const clockBranch = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const first = useStep("ra_first");
  const early = useStep("ra_early");
  const late = useStep("ra_late");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(cutoff) {
    createHook({ token: "ra-clock" });
    await first();
    if (Date.now() < cutoff) return { path: "early", result: await early() };
    return { path: "late", result: await late() };
  }${registerWorkflow()}`;

// Steps, a hook the workflow parks on, then more steps.
const hookBetweenLoops = `const inc = ${step};
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(steps) {
    const hook = createHook({ token: "ra-snapshot" });
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    const payload = await hook;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return n + payload.add;
  }${registerWorkflow()}`;

const withAbortSignal = `const inc = ${step};
  async function workflow(steps) {
    const controller = new AbortController();
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return controller.signal.aborted ? -1 : n;
  }${registerWorkflow()}`;

// The child-run completion system hook (`child-run-completion.ts`), kept
// open between waits, with or without a `then()` waiting on it.
const withCompletionHook = (waiting: boolean) => `const inc = ${step};
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(steps) {
    const hook = createHook({ token: "wkf_child_run_completion:ra-parent", isSystem: true });
    await hook.getConflict();
    ${waiting ? 'hook.then(() => {});' : ''}
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return n;
  }${registerWorkflow()}`;

const withSleep = (duration: string) => `const inc = ${step};
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(steps) {
    const timer = sleep(${JSON.stringify(duration)});
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return n;
  }${registerWorkflow()}`;

// Steps until an unawaited sleep completes, then `after` more.
const stepsPastSleep = (duration: string) => `const inc = ${step};
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(after) {
    let woke = false;
    sleep(${JSON.stringify(duration)}).then(() => { woke = true; });
    let n = 0;
    while (!woke && n < 5000) n = await inc(n);
    for (let i = 0; i < after; i++) n = await inc(n);
    return n;
  }${registerWorkflow()}`;

/** How long `ra_slow`'s body runs: longer than `timeoutRace`'s sleep. */
const SLOW_STEP_MS = 2500;
const TIMEOUT_RACE_SLEEP_MS = 1500;
registerStepFunction('ra_slow', async () => {
  await new Promise((resolve) => setTimeout(resolve, SLOW_STEP_MS));
  return 'step';
});

// The timeout pattern: a sleep created up front, raced against an inline step
// that outlasts it, between runs of steps that run ahead.
const timeoutRace = `const inc = ${step};
  const slow = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_slow");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(steps) {
    const timer = sleep(${TIMEOUT_RACE_SLEEP_MS}).then(() => "sleep");
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    const winner = await Promise.race([timer, slow()]);
    for (let i = 0; i < steps; i++) n = await inc(n);
    return { winner, n };
  }${registerWorkflow()}`;

const sleepThenStep = `const inc = ${step};
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    await sleep("1h");
    return await inc(41);
  }${registerWorkflow()}`;

// An inline step that keeps running beside a loop of steps that run ahead.
let gateBodies = 0;
registerStepFunction('ra_gate_counted', async () => {
  gateBodies++;
  gateEntered.resolve();
  await gate.promise;
  return 'gated';
});
const gatedBesideLoop = `const inc = ${step};
  const gated = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_gate_counted");
  async function workflow(steps) {
    const pending = gated();
    let n = 0;
    for (let i = 0; i < steps; i++) n = await inc(n);
    return [await pending, n];
  }${registerWorkflow()}`;

// Two inline steps at once: one's outcome can run ahead while the other's
// start is still queued in the writer.
const parallelPair = `const inc = ${step};
  async function workflow() {
    const [a, b] = await Promise.all([inc(1), inc(10)]);
    return a + b;
  }${registerWorkflow()}`;

// An inline step whose first attempt fails, so its retry moves to its own
// message, beside an inline loop that runs until that step is done.
registerStepFunction('ra_retried', async () => {
  throw new RetryableError('transient', {
    retryAfter: new Date(Date.now() + 3_600_000),
  });
});
const loopBesideRetriedStep = `const inc = ${step};
  const retried = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_retried");
  async function workflow() {
    let done = false;
    const pending = retried().then(() => { done = true; });
    let n = 0;
    while (!done && n < 20) n = await inc(n);
    await pending;
    return n;
  }${registerWorkflow()}`;

let sizedBodies = 0;
registerStepFunction('ra_sized', async (input: string) => {
  sizedBodies++;
  return input.length;
});
// A fan-out after a first step, so its creations may run ahead.
const sizedFanOut = `const inc = ${step};
  const sized = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ra_sized");
  async function workflow(inputs) {
    const n = await inc(0);
    const lengths = await Promise.all(inputs.map((input) => sized(input)));
    return lengths.length + n;
  }${registerWorkflow()}`;

// A far-future sleep, then a fan-out of inline steps after a first step.
const fanOutBesideSleep = `const inc = ${step};
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(width) {
    const timer = sleep("1h");
    const n = await inc(0);
    const all = await Promise.all(Array.from({ length: width }, () => inc(n)));
    return all.length;
  }${registerWorkflow()}`;

// Two concurrent chains whose every step has its own name: a step outcome
// the workflow takes in out of slot order makes the chains draw each other's
// correlation ids, which a replay of the committed log reports as a divergence.
const CHAIN_STEPS = 5;
for (const chain of ['x', 'y']) {
  for (let i = 0; i < CHAIN_STEPS; i++) {
    const name = `ra_chain_${chain}_${i}`;
    registerStepFunction(name, async () => {
      // The chains' bodies return at different, interleaving moments.
      const ms = chain === 'x' ? (i % 2) * 7 : ((i + 1) % 3) * 5;
      if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
      return name;
    });
  }
}
const twoNamedChains = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  async function chain(name) {
    const out = [];
    for (let i = 0; i < ${CHAIN_STEPS}; i++) {
      out.push(await useStep("ra_chain_" + name + "_" + i)());
    }
    return out;
  }
  async function workflow() {
    return await Promise.all([chain("x"), chain("y")]);
  }${registerWorkflow()}`;

const STEPS = 6;

/**
 * Holds every step_completed write back before it commits, as a remote
 * World's round trip does, so a body that starts ahead of the previous
 * outcome sees it uncommitted.
 */
const slowOutcomes = {
  async beforeCreate(data: { eventType: string }) {
    if (data.eventType === 'step_completed') {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  },
};

/**
 * Holds every `step_completed` until `ahead` more step bodies have returned
 * (or the workflow has none left), so the writes they decide queue behind it
 * however slow the machine is. Bounded, so a runtime that stops running
 * ahead fails the test's assertions instead of hanging.
 */
function holdOutcomesUntilAhead(ahead: number) {
  // Per step, so a repair writing an outcome again does not move the target.
  const steps = new Set<unknown>();
  return async (data: { eventType: string; correlationId?: string }) => {
    if (data.eventType !== 'step_completed') return;
    steps.add(data.correlationId);
    const target = Math.min(steps.size + ahead, STEPS);
    const deadline = Date.now() + 2000;
    while (bodiesFinished < target && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    // A returned body's outcome reaches the writer a few ticks later.
    await new Promise((resolve) => setTimeout(resolve, 1));
  };
}

/** The workflow VM engine the run-ahead suite runs on. */
let engine: 'node' | 'quickjs' = 'node';

async function run(
  code: string,
  args: unknown[],
  options: ConstructorParameters<typeof AppendOnlyWorld>[0] = slowOutcomes
) {
  const setup = await setupOrchestratorRun(code, args, options, engine);
  currentWorld = setup.world;
  return setup;
}

/** The log as event types and step names, comparable across runs. */
function shape(events: readonly Event[]): string[] {
  return events.map((event) => {
    const name = dataOf(event)?.stepName;
    return name ? `${event.eventType}:${String(name)}` : event.eventType;
  });
}

/** Replays `world`'s committed log, up to its terminal event, in a fresh World. */
async function coldReplay(world: AppendOnlyWorld, code: string) {
  const cold = new AppendOnlyWorld();
  const run = await world.asWorld().runs.get(world.events[0]!.runId);
  const terminal = world.events.findIndex(
    (event) => event.eventType === 'run_completed'
  );
  cold.seedLog({ ...run, status: 'running' }, world.events.slice(0, terminal));
  setWorld(cold.asWorld());
  await workflowEntrypoint(code)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId: run.runId }));
  return { result: await runResult(cold), world: cold };
}

beforeEach(() => {
  unconfirmedAtStart = [];
  completedAtStart = [];
  bodiesStarted = 0;
  bodiesFinished = 0;
  onceStartDurable = [];
  onceBodies = 0;
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  // A step body's base URL comes from here instead of probing the local
  // port, which takes long enough to hide what these tests time.
  vi.stubEnv('VERCEL_URL', 'run-ahead.example.test');
});

afterEach(() => {
  vi.unstubAllEnvs();
  setWorld(undefined);
  currentWorld = undefined;
});

describe.each([
  'node',
  'quickjs',
] as const)('run-ahead against an append-only World (%s engine)', (vm) => {
  beforeEach(() => {
    engine = vm;
  });
  afterEach(() => {
    engine = 'node';
  });
  it('starts the next inline step before the previous step_completed commits, and leaves the same log', async () => {
    const { world } = await run(sequential, [STEPS]);
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(STEPS);
    expect(world.deliveries).toHaveLength(1);
    // Some body started with an earlier outcome still in flight.
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);

    // The same workflow with run-ahead off leaves the same log.
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '0');
    unconfirmedAtStart = [];
    bodiesStarted = 0;
    const off = await run(sequential, [STEPS]);
    await off.world.runUntilIdle();
    expect(await runResult(off.world)).toBe(STEPS);
    expect(unconfirmedAtStart.every((n) => n === 0)).toBe(true);
    expect(shape(world.events)).toEqual(shape(off.world.events));
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', String(RUN_AHEAD_DEPTH));

    // A cold replay of the run-ahead log decides the same way.
    const cold = await coldReplay(world, sequential);
    expect(cold.result).toBe(STEPS);
    // It runs no step again: every outcome is in the log.
    expect(eventsOf(cold.world, 'step_started')).toHaveLength(STEPS);
  });

  it('places speculative events at the slots they take when the live feed echoes a write before its answer', async () => {
    // A remote World pushes a committed event to the live feed apart from
    // the write's answer, so the echo of this delivery's own write can
    // arrive first. The position must be counted once: counted as both seen
    // and still pending, every later speculative event is placed past the
    // slot it takes.
    //
    // The order is fixed, not timed. The write that commits the second
    // step's start is echoed, and its answer is held until the third step's
    // body runs. By then the second outcome settled (the echo is taken in
    // there) and the third step's start was placed, with that write still
    // unanswered. The second start rather than the first: the feed starts
    // once the first step runs, so it offers every write from then on.
    const debug = vi
      .spyOn(runtimeLogger, 'debug')
      .mockImplementation(() => undefined);
    let starts = 0;
    let held = false;
    let heldUntilThirdBody = false;
    const { world } = await run(sequential, [STEPS], {
      subscribe: true,
      async afterCommit(committed) {
        starts += committed.filter(
          (event) => event.eventType === 'step_started'
        ).length;
        if (held || starts < 2) return;
        held = true;
        // Bounded, so an engine that waits for the answer before it starts
        // the next body fails the assertions below instead of hanging. The
        // bound never ends the hold in a passing run, however slow.
        const deadline = Date.now() + 10_000;
        while (bodiesStarted < 3 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        heldUntilThirdBody = bodiesStarted >= 3;
      },
    });
    await world.runUntilIdle();

    expect(held).toBe(true);
    // The third body started with that answer still held.
    expect(heldUntilThirdBody).toBe(true);
    expect(await runResult(world)).toBe(STEPS);
    expect(world.deliveries).toHaveLength(1);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
    // No other writer appended: nothing was placed at a wrong slot.
    expect(
      debug.mock.calls.filter(([message]) => message === 'Run-ahead repaired')
    ).toEqual([]);
    debug.mockRestore();

    const cold = await coldReplay(world, sequential);
    expect(cold.result).toBe(STEPS);
    expect(eventsOf(cold.world, 'step_started')).toHaveLength(STEPS);
  });

  it('hands concurrent chains their outcomes in slot order when the live feed echoes writes before their answers', async () => {
    const { world } = await run(twoNamedChains, [], {
      subscribe: true,
      createDelayMs: 20,
    });
    await world.runUntilIdle();

    const expected = ['x', 'y'].map((chain) =>
      Array.from({ length: CHAIN_STEPS }, (_, i) => `ra_chain_${chain}_${i}`)
    );
    expect(eventsOf(world, 'run_failed')).toEqual([]);
    expect(await runResult(world)).toEqual(expected);
    expect(world.deliveries).toHaveLength(1);

    // The committed log decides the same way from cold, running no step
    // again: the live run took each outcome in at the slot it committed at.
    const cold = await coldReplay(world, twoNamedChains);
    expect(eventsOf(cold.world, 'run_failed')).toEqual([]);
    expect(cold.result).toEqual(expected);
    expect(eventsOf(cold.world, 'step_started')).toHaveLength(2 * CHAIN_STEPS);
  });

  it('does not read a queued sibling start below a speculative outcome as a hole in the log', async () => {
    // The second step's start commits late, later than the slot-gap check's
    // re-reads could wait for it, so the first step's outcome is placed above
    // a position the writer has yet to fill. Separate start writes (no batch)
    // put the two starts behind the two creations, as on world-local.
    const reReadWindowMs = Array.from(
      { length: SLOT_GAP_RECHECK_ATTEMPTS },
      (_, attempt) => SLOT_GAP_RECHECK_BASE_DELAY_MS * 2 ** attempt
    ).reduce((sum, ms) => sum + ms, 0);
    let starts = 0;
    const { world } = await run(parallelPair, [], {
      noBatch: true,
      async beforeCreate(data: { eventType: string }) {
        if (data.eventType === 'step_started' && ++starts === 2) {
          await new Promise((resolve) =>
            setTimeout(resolve, 2 * reReadWindowMs)
          );
        }
      },
    });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(13);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(eventsOf(world, 'step_started')).toHaveLength(2);
  });

  it('sends the run-ahead writes queued behind one in flight as one batch', async () => {
    // Every write answers late, so the workflow always runs ahead of its
    // writes and the next ones queue behind the one in flight.
    const { world } = await run(sequential, [STEPS], { createDelayMs: 100 });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(STEPS);
    // A step's outcome and the next step's creation share a round trip.
    expect(
      world.batches.some((batch) => {
        const outcome = batch.indexOf('step_completed');
        return outcome !== -1 && batch.indexOf('step_started', outcome) !== -1;
      })
    ).toBe(true);
    // Fewer round trips than one per write.
    const writes = world.events.filter(
      (e) => e.eventType !== 'run_created' && e.eventType !== 'run_started'
    ).length;
    expect(world.createCalls).toBeLessThan(writes);
    // The log a cold replay reads decides the same way.
    const cold = await coldReplay(world, sequential);
    expect(cold.result).toBe(STEPS);
  });

  it("names the workflow on a step_failed batched with the next step's creation", async () => {
    // world-vercel stores a payload under the run's workflow name, and takes
    // the name of a batch from its events alone: a step_failed that does not
    // carry it is refused, the delivery fails, and the redelivery runs the
    // failed step's body again.
    const batched: { eventType: string; workflowName: unknown }[] = [];
    const { world } = await run(failThenContinue, [], {
      beforeCreate: async (data, _params, source) => {
        if (source?.batch) {
          batched.push({
            eventType: data.eventType,
            workflowName: data.eventData?.workflowName,
          });
        }
        if (
          data.eventType !== 'step_started' ||
          data.eventData?.stepName !== 'ra_fatal'
        ) {
          return;
        }
        // Hold the failing step's creation until the next step's body runs,
        // so its failure and the next step's creation queue behind it
        // however slow the machine is. Bounded, so a runtime that stops
        // running ahead fails the assertions below instead of hanging.
        const deadline = Date.now() + 2000;
        while (bodiesStarted < 1 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        // A started body's creation reaches the writer a few ticks earlier
        // or later.
        await new Promise((resolve) => setTimeout(resolve, 1));
      },
    });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(1);
    expect(world.deliveries).toHaveLength(1);
    // The failure leads the batch that carries the next step's creation.
    expect(
      world.batches.some((batch) => {
        const failure = batch.indexOf('step_failed');
        return failure !== -1 && batch.indexOf('step_started', failure) !== -1;
      })
    ).toBe(true);
    const failures = batched.filter((e) => e.eventType === 'step_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.workflowName).toBe(
      dataOf(world.events[0]!)?.workflowName
    );
    expect(failures[0]?.workflowName).toEqual(expect.any(String));
  });

  it('starts a step that allows no retries only once its step_started committed', async () => {
    const { world } = await run(onceSequential, [STEPS], {
      async beforeCreate(data) {
        await slowOutcomes.beforeCreate(data);
        if (data.eventType === 'step_started') {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      },
    });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(STEPS);
    expect(onceStartDurable).toHaveLength(STEPS);
    expect(onceStartDurable.every(Boolean)).toBe(true);
    expect(eventsOf(world, 'step_started')).toHaveLength(STEPS);
  });

  // A write queued behind others names the position its writer knows is
  // complete when it is sent, so the World does not report back the events
  // those earlier writes made.
  it("has no write report back the delivery's own earlier writes", async () => {
    const { world } = await run(sequential, [STEPS], { createDelayMs: 100 });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(STEPS);
    // Several writes queued behind one another (batched, so fewer than one
    // per event).
    expect(world.reportSpans.length).toBeGreaterThan(2);
    // With no other writer, every write names the slot right below it.
    expect(
      world.reportSpans.filter(
        ({ eventCount, firstSlot }) => firstSlot - 1 !== eventCount
      )
    ).toEqual([]);
  });

  // At the depth cap the outcome is awaited but still coalesces, so no
  // creation after the first goes out in a round trip of its own.
  it('sends no lone creation at the depth cap', async () => {
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '2');
    const { world } = await run(sequential, [STEPS], { createDelayMs: 100 });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(STEPS);
    // The first step's creation is one event and goes out as a single
    // write; every later one rides a batch with the outcome before it.
    const lone = world.batches.filter(
      (batch) => !batch.includes('step_completed')
    );
    expect(lone).toEqual([]);
    // The run's start, its completion, and its last outcome go alone.
    expect(world.createCalls).toBeLessThanOrEqual(STEPS + 3);
  });

  // A World orders a batch per entity, so one round trip carries several
  // steps: a step's creation and its outcome share a batch.
  it('sends several steps per batch', async () => {
    const { world } = await run(sequential, [STEPS], {
      beforeCreate: holdOutcomesUntilAhead(4),
    });
    await world.runUntilIdle();

    expect(await runResult(world)).toBe(STEPS);
    expect(
      world.batches.some(
        (batch) => batch.filter((type) => type === 'step_completed').length > 1
      )
    ).toBe(true);
    // Fewer round trips than steps, the run's start and completion
    // included.
    expect(world.createCalls).toBeLessThanOrEqual(STEPS);
    // The log a cold replay reads decides the same way.
    const cold = await coldReplay(world, sequential);
    expect(cold.result).toBe(STEPS);
  });

  // A creation the World refuses takes its outcome in the same batch with it.
  it('leaves no outcome without its creation when the World refuses the creation in a batch', async () => {
    let injected = false;
    let batchedCreations = 0;
    const { world, runId } = await run(sequential, [STEPS], {
      createDelayMs: 100,
      async beforeCreate(data, _params, source) {
        if (
          !injected &&
          data.eventType === 'step_started' &&
          (data as { eventData?: { inline?: boolean } }).eventData?.inline ===
            true &&
          source?.batch &&
          ++batchedCreations === 2
        ) {
          // The run ends between this batch's earlier items and this
          // creation: the creation is refused, and the World takes the
          // step's outcome behind it in the same batch with it.
          injected = true;
          world.appendOutOfBand({
            eventType: 'run_cancelled',
            runId,
          } as unknown as Partial<Event>);
        }
      },
    });
    await world.runUntilIdle();

    expect(injected).toBe(true);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    const created = new Set(creationsOf(world).map((e) => e.correlationId));
    for (const completed of eventsOf(world, 'step_completed')) {
      expect(created.has(completed.correlationId)).toBe(true);
    }
  });

  // The World fails every write for a while once run-ahead has outcomes in
  // flight. The writer sends the failed write again with the same count and
  // the delivery decides nothing until the writes queued behind it commit, so
  // the run finishes in the same delivery with every body run once.
  it('drains its writes while the World fails, and runs every step body once', async () => {
    const steps = 4 * RUN_AHEAD_DEPTH;
    let outcomeWrites = 0;
    let failuresLeft = 3;
    let bodiesAtFailure: number | undefined;
    let bodiesAtRecovery: number | undefined;
    const { world } = await run(sequential, [steps], {
      async beforeCreate(data) {
        if (data.eventType === 'step_completed') outcomeWrites++;
        // Fails once run-ahead has outcomes in flight, with bodies left.
        if (outcomeWrites < 2) return;
        if (failuresLeft > 0) {
          failuresLeft--;
          bodiesAtFailure ??= bodiesStarted;
          throw new WorkflowWorldError('unavailable', { status: 503 });
        }
        bodiesAtRecovery ??= bodiesStarted;
      },
    });
    await world.runUntilIdle();

    expect(failuresLeft).toBe(0);
    expect(bodiesAtFailure).toBeLessThan(steps);
    expect(await runResult(world)).toBe(steps);
    expect(world.deliveries).toHaveLength(1);
    expect(bodiesStarted).toBe(steps);
    expect(eventsOf(world, 'step_started')).toHaveLength(steps);
    // No body started while the World was failing.
    expect(bodiesAtRecovery).toBe(bodiesAtFailure);
    const cold = await coldReplay(world, sequential);
    expect(cold.result).toBe(steps);
    expect(eventsOf(cold.world, 'step_started')).toHaveLength(steps);
  });

  // A body still running when the World starts failing keeps running, and its
  // outcome commits once the World recovers, in the same delivery.
  it('writes the outcome of a body that ran through a World outage, and runs it once', async () => {
    gate = withResolvers<void>();
    gateEntered = withResolvers<void>();
    gateBodies = 0;
    let outage = false;
    let failedWrites = 0;
    const { world } = await run(gatedBesideLoop, [STEPS], {
      async beforeCreate() {
        if (!outage) return;
        failedWrites++;
        throw new WorkflowWorldError('unavailable', { status: 503 });
      },
    });
    const delivered = world.runUntilIdle();
    await gateEntered.promise;
    outage = true;
    await new Promise((resolve) => setTimeout(resolve, 300));
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 300));
    outage = false;
    await delivered;

    expect(failedWrites).toBeGreaterThan(0);
    expect(await runResult(world)).toEqual(['gated', STEPS]);
    expect(world.deliveries).toHaveLength(1);
    expect(gateBodies).toBe(1);
    expect(bodiesStarted).toBe(STEPS);
    expect(
      eventsOf(world, 'step_completed').filter(
        (e) => dataOf(e)?.stepName === 'ra_gate_counted'
      )
    ).toHaveLength(1);
  });

  it('keeps at most WORKFLOW_RUN_AHEAD_DEPTH steps unconfirmed', async () => {
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '1');
    const one = await run(sequential, [STEPS]);
    await one.world.runUntilIdle();
    expect(await runResult(one.world)).toBe(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBe(1);

    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', String(RUN_AHEAD_DEPTH));
    unconfirmedAtStart = [];
    bodiesStarted = 0;
    const two = await run(sequential, [STEPS]);
    await two.world.runUntilIdle();
    expect(Math.max(...unconfirmedAtStart)).toBeLessThanOrEqual(
      RUN_AHEAD_DEPTH
    );
  });

  it('runs ahead with an open hook nobody waits on', async () => {
    const { world } = await run(unobservedHook, [STEPS]);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
  });

  // A payload for a hook the workflow never awaits takes the slot a
  // speculative outcome was placed at. The repair rebuilds the log from the
  // writes' own responses, without reading it, and the retained session takes
  // the corrected log without a replay.
  it.runIf(vm === 'node')(
    'repairs a displaced speculative write without a log read, and keeps the session',
    async () => {
      // Shallow enough that the workflow is still running when the displaced
      // write's commit comes back, so a later pass carries out the repair.
      vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '2');
      const debug = vi.spyOn(runtimeLogger, 'debug');
      let injected = false;
      let outcomes = 0;
      const { world, runId } = await run(unobservedHook, [STEPS], {
        async beforeCreate(data) {
          await slowOutcomes.beforeCreate(data);
          // The second step's outcome is written ahead of the workflow, which
          // has moved on to the next step by then: inject below it.
          if (
            !injected &&
            data.eventType === 'step_completed' &&
            ++outcomes === 2
          ) {
            injected = true;
            world.appendOutOfBand({
              eventType: 'hook_received',
              runId,
              correlationId: eventsOf(world, 'hook_created')[0]?.correlationId,
              eventData: {
                token: 'ra-unobserved',
                payload: await dehydrateStepReturnValue(
                  'late',
                  runId,
                  undefined
                ),
              },
            } as unknown as Partial<Event>);
          }
        },
      });
      const listsAtStart = () => world.listCalls.length;
      await world.runUntilIdle();
      const calls = (message: string) =>
        debug.mock.calls
          .filter(([logged]) => logged === message)
          .map(([, fields]) => fields as Record<string, unknown>);
      const repairs = calls('Run-ahead repaired');
      const modes = calls('Starting workflow execution').map(
        (fields) => fields.executionMode
      );
      debug.mockRestore();

      expect(injected).toBe(true);
      expect(await runResult(world)).toBe(STEPS);
      expect(world.deliveries).toHaveLength(1);
      expect(repairs).toEqual([
        expect.objectContaining({ readLog: false, rebased: true }),
      ]);
      // No pass after the first replayed from scratch.
      expect(modes.slice(1).every((mode) => mode === 'retained')).toBe(true);
      void listsAtStart;
      // The corrected log replays to the same result from cold.
      const cold = await coldReplay(world, unobservedHook);
      expect(cold.result).toBe(STEPS);
    }
  );

  // The live QuickJS VM cannot take back an event it consumed, so a
  // speculative write another writer displaced ends the pass: the delivery
  // restarts in place from a fresh load, with run-ahead off for the rest of
  // it. An inert displacement is no hazard: nothing it decided is refused.
  it.runIf(vm === 'quickjs')(
    'restarts in place when an inert event displaces a speculative write, and stops nothing',
    async () => {
      vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '2');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const info = vi.spyOn(runtimeLogger, 'info');
      let injected = false;
      let outcomes = 0;
      const { world, runId } = await run(unobservedHook, [STEPS], {
        async beforeCreate(data) {
          await slowOutcomes.beforeCreate(data);
          if (
            !injected &&
            data.eventType === 'step_completed' &&
            ++outcomes === 2
          ) {
            injected = true;
            world.appendOutOfBand({
              eventType: 'hook_received',
              runId,
              correlationId: eventsOf(world, 'hook_created')[0]?.correlationId,
              eventData: {
                token: 'ra-unobserved',
                payload: await dehydrateStepReturnValue(
                  'late',
                  runId,
                  undefined
                ),
              },
            } as unknown as Partial<Event>);
          }
        },
      });
      await world.runUntilIdle();
      const restarts = info.mock.calls.filter(([message]) =>
        String(message).includes('continuing in place')
      );
      const hazards = errors.mock.calls.filter(([line]) =>
        String(line).includes('Run-ahead stopped: an event')
      );
      info.mockRestore();
      errors.mockRestore();

      expect(injected).toBe(true);
      expect(restarts).toHaveLength(1);
      expect(hazards).toEqual([]);
      expect(await runResult(world)).toBe(STEPS);
      expect(world.deliveries).toHaveLength(1);
      // Every step ran once: each outcome's start had committed.
      expect(eventsOf(world, 'step_started')).toHaveLength(STEPS);
      expect(bodiesStarted).toBe(STEPS);
      const cold = await coldReplay(world, unobservedHook);
      expect(cold.result).toBe(STEPS);
    }
  );

  // An event the session cannot take below what it consumed (here the run's
  // cancellation) sends the repaired log to a cold replay instead.
  it('leaves no outcome without its creation when a cancellation displaces a speculative write', async () => {
    const debug = vi.spyOn(runtimeLogger, 'debug');
    let injected = false;
    // Outcomes are held until the next body returned, so the next writes
    // queue behind them and coalesce however slow the machine is.
    const holdOutcome = holdOutcomesUntilAhead(1);
    const { world, runId } = await run(sequential, [STEPS], {
      async beforeCreate(data, _params, source) {
        if (!injected) await holdOutcome(data);
        if (!injected && data.eventType === 'step_completed' && source?.batch) {
          injected = true;
          world.appendOutOfBand({
            eventType: 'run_cancelled',
            runId,
          } as unknown as Partial<Event>);
        }
      },
    });
    await world.runUntilIdle();
    const modes = debug.mock.calls
      .filter(([logged]) => logged === 'Starting workflow execution')
      .map(([, fields]) => (fields as { executionMode: string }).executionMode);
    debug.mockRestore();

    expect(injected).toBe(true);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    // A World that refuses a cancelled run's creations but still takes its
    // outcomes leaves no outcome for a step it never created: a step's
    // creation and outcome never share a batch.
    const created = new Set(creationsOf(world).map((e) => e.correlationId));
    for (const completed of eventsOf(world, 'step_completed')) {
      expect(created.has(completed.correlationId)).toBe(true);
    }
    // The node engine's repair sends the session to a cold replay.
    if (vm === 'node') expect(modes[0]).toBe('replay');
  });

  // A hazard (an event that could change the workflow's path) below
  // speculative writes stops what the delivery decided from then on, but the
  // outcomes of steps it already ran, whose creation committed, are facts and
  // still get written. The delivery then continues in place from a fresh
  // load, without run-ahead, and runs none of them again.
  it('writes the outcomes of steps it already ran when a hazard stops run-ahead, and continues in place', async () => {
    const runAheadDepth = 2;
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', String(runAheadDepth));
    let injected = false;
    const code = withSleep('1h');
    // Until the hazard, outcomes are held until the next body returned, so
    // the next writes queue behind them and the first batch comes early
    // however slow the machine is. With a fixed delay instead, a loaded
    // runner wrote outcome after outcome alone, and run-ahead had started
    // every body by the time a batch carried the hazard.
    const holdOutcome = holdOutcomesUntilAhead(1);
    const { world, runId, start } = await run(code, [STEPS], {
      async beforeCreate(data, _params, source) {
        if (injected) await slowOutcomes.beforeCreate(data);
        else await holdOutcome(data);
        if (!injected && data.eventType === 'step_completed' && source?.batch) {
          injected = true;
          // The far-future sleep completed by another writer: run-ahead
          // treats a foreign wait_completed as a hazard.
          const wait = eventsOf(world, 'wait_created')[0];
          world.appendOutOfBand({
            eventType: 'wait_completed',
            runId,
            correlationId: wait?.correlationId,
            eventData: {},
          } as unknown as Partial<Event>);
        }
      },
    });
    // The run's logger prints errors through `console.error`.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Bodies started before the restart in place.
    let startedBeforeRestart: number | undefined;
    const info = vi.spyOn(runtimeLogger, 'info');
    info.mockImplementation((message) => {
      if (String(message).includes('continuing in place')) {
        startedBeforeRestart ??= bodiesStarted;
      }
    });
    // The delivery stops running ahead at the hazard, restarts in place and
    // finishes the run: one delivery, and no orchestrator message.
    expect(await world.deliver(start)).toBeUndefined();
    info.mockRestore();
    // The stop names itself a possible classification gap.
    const stops = errors.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('Run-ahead stopped: an event'));
    expect(stops).toHaveLength(1);
    expect(stops[0]).toContain('possibleLogCorruption');
    expect(stops[0]).toContain('wait_completed');
    errors.mockRestore();
    expect(startedBeforeRestart).toBeDefined();
    // Run-ahead stays off for the rest of the delivery (see
    // `MAX_RUN_AHEAD_RESTARTS`): each later body starts only once the
    // previous one's outcome committed.
    const afterRestart = completedAtStart.slice(startedBeforeRestart);
    expect(afterRestart.length).toBeGreaterThan(1);
    for (let i = 1; i < afterRestart.length; i++) {
      expect(afterRestart[i]).toBeGreaterThan(afterRestart[i - 1]!);
    }
    expect(injected).toBe(true);
    expect(world.deliveries).toHaveLength(1);
    expect(
      orchestratorMessagesOf(world).filter(
        (call) =>
          (call.message as { waitContinuation?: unknown }).waitContinuation ===
          undefined
      )
    ).toEqual([]);
    expect(await runResult(world)).toBe(STEPS);
    // Only steps whose speculative creation the stop refused ran twice: their
    // first run had no committed start, so nothing recorded it. One batch
    // carries at most the run-ahead depth of them.
    expect(bodiesStarted).toBeLessThanOrEqual(STEPS + runAheadDepth);
    const starts = eventsOf(world, 'step_started');
    expect(starts).toHaveLength(STEPS);
    for (const start of starts) {
      expect(
        eventsOf(world, 'step_completed').filter(
          (e) => e.correlationId === start.correlationId
        )
      ).toHaveLength(1);
    }
  });

  it.each([
    1, 2,
  ])('runs at most WORKFLOW_RUN_AHEAD_DEPTH (%i) bodies twice when a hazard stops a fan-out', async (runAheadDepth) => {
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', String(runAheadDepth));
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', String(MAX_MAX_INLINE_STEPS));
    const width = MAX_MAX_INLINE_STEPS - runAheadDepth + 1;
    let injected = false;
    const { world, runId, start } = await run(fanOutBesideSleep, [width], {
      async beforeCreate(data) {
        if (data.eventType !== 'step_completed' || injected) return;
        injected = true;
        // The first outcome is held while another writer completes the
        // far-future sleep: a hazard below whatever ran ahead of it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        world.appendOutOfBand({
          eventType: 'wait_completed',
          runId,
          correlationId: eventsOf(world, 'wait_created')[0]?.correlationId,
          eventData: {},
        } as unknown as Partial<Event>);
      },
    });
    await world.deliver(start);
    await world.runUntilIdle();
    expect(injected).toBe(true);
    expect(await runResult(world)).toBe(width);
    const steps = width + 1;
    expect(eventsOf(world, 'step_completed')).toHaveLength(steps);
    expect(bodiesStarted).toBeLessThanOrEqual(steps + runAheadDepth);
  });

  it('drains while the workflow waits on a hook, and runs ahead again once it resolved', async () => {
    const { world, runId } = await run(observedHook, [STEPS], {
      async beforeCreate(data) {
        await slowOutcomes.beforeCreate(data);
        // The hook's payload lands once the third step has completed.
        if (
          data.eventType === 'step_completed' &&
          eventsOf(world, 'step_completed').length === 2 &&
          eventsOf(world, 'hook_received').length === 0
        ) {
          const hookId = eventsOf(world, 'hook_created')[0]?.correlationId;
          world.appendOutOfBand({
            eventType: 'hook_received',
            runId,
            correlationId: hookId,
            eventData: {
              token: 'ra-observed',
              payload: await dehydrateStepReturnValue(
                { ok: true },
                runId,
                undefined
              ),
            },
          } as unknown as Partial<Event>);
        }
      },
    });
    await world.runUntilIdle();
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    const hookAt = world.events.findIndex(
      (e) => e.eventType === 'hook_received'
    );
    const before = eventsOf(world, 'step_completed').filter(
      (e) => world.events.indexOf(e) < hookAt
    ).length;
    // While the hook was awaited, no body started ahead of an outcome.
    expect(unconfirmedAtStart.slice(0, before).every((n) => n === 0)).toBe(
      true
    );
    // After it resolved, the loop ran ahead again.
    expect(Math.max(...unconfirmedAtStart.slice(before))).toBeGreaterThan(0);
  });

  // A VM snapshot is taken only once every speculative event the heap
  // consumed is confirmed at its position, so a restore replays nothing the
  // log does not hold.
  it.runIf(vm === 'quickjs')(
    'snapshots a VM that ran ahead only from a confirmed log, and the restored VM runs ahead again',
    async () => {
      vi.stubEnv('WORKFLOW_SNAPSHOT_THRESHOLD', '1');
      vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS', '0');
      let stored: { data: Uint8Array; metadata: SnapshotMetadata } | undefined;
      const saves: SnapshotMetadata[] = [];
      const { world, runId, start } = await run(hookBetweenLoops, [STEPS]);
      const snapshots: NonNullable<World['experimental_snapshots']> = {
        async save(_runId, data, metadata) {
          stored = { data, metadata };
          saves.push(metadata);
        },
        async load() {
          return stored ?? null;
        },
        async delete() {
          stored = undefined;
        },
      };
      setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
      const info = vi.spyOn(runtimeLogger, 'info');

      await world.deliver(start);
      expect(eventsOf(world, 'step_completed')).toHaveLength(STEPS);
      expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
      // The save runs off the response path (seal, compress, store).
      await vi.waitFor(() => expect(saves).toHaveLength(1), {
        timeout: 10_000,
        interval: 10,
      });

      unconfirmedAtStart = [];
      world.appendOutOfBand({
        eventType: 'hook_received',
        runId,
        correlationId: eventsOf(world, 'hook_created')[0]?.correlationId,
        eventData: {
          token: 'ra-snapshot',
          payload: await dehydrateStepReturnValue(
            { add: 100 },
            runId,
            undefined
          ),
        },
      } as unknown as Partial<Event>);
      world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
      await world.runUntilIdle();
      const restored = info.mock.calls.filter(
        ([message]) => message === 'QuickJS runtime: restored VM snapshot'
      );
      info.mockRestore();

      expect(restored.length).toBeGreaterThan(0);
      expect(await runResult(world)).toBe(2 * STEPS + 100);
      expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
      const cold = await coldReplay(world, hookBetweenLoops);
      expect(cold.result).toBe(2 * STEPS + 100);
      expect(eventsOf(cold.world, 'step_started')).toHaveLength(2 * STEPS);
    }
  );

  it.runIf(vm === 'quickjs')(
    'revalidates the parked prefix after a displaced write without relisting history',
    async () => {
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS', '0');
      vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '2');
      vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MIN_EVENTS', '1');
      const code = hookBetweenLoops.replace(
        'let n = 0;',
        `createHook({token: "other"}); let n = 0;`
      );
      let outcomes = 0;
      const { world, runId, start } = await run(code, [STEPS], {
        async beforeCreate(data) {
          await slowOutcomes.beforeCreate(data);
          if (data.eventType === 'step_completed' && ++outcomes === STEPS + 2) {
            await receive(1, 'other');
          }
        },
      });
      async function receive(index: number, token: string) {
        world.appendOutOfBand({
          eventType: 'hook_received',
          runId,
          correlationId: eventsOf(world, 'hook_created')[index]?.correlationId,
          eventData: {
            token,
            payload: await dehydrateStepReturnValue(
              { add: 100 },
              runId,
              undefined
            ),
          },
        } as unknown as Partial<Event>);
      }
      await world.deliver(start);
      const { getParkedQuickJSSnapshot } = await import(
        './quickjs-parked-cache.js'
      );
      const { getWorld } = await import('../world.js');
      const active = await getWorld();
      const parked = await vi.waitUntil(() =>
        getParkedQuickJSSnapshot(active, runId)
      );
      await receive(0, 'ra-snapshot');
      const before = world.listCalls.length;
      const info = vi.spyOn(runtimeLogger, 'info');
      world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
      await world.runUntilIdle();
      const restarts = info.mock.calls.filter(([message]) =>
        String(message).includes('continuing in place')
      );
      info.mockRestore();
      expect(restarts).toHaveLength(1);
      expect(await runResult(world)).toBe(2 * STEPS + 100);
      expect(bodiesStarted).toBe(2 * STEPS);
      const reads = world.listCalls
        .slice(before)
        .filter(
          (read) =>
            (read.pagination as { sortOrder?: string })?.sortOrder !== 'desc'
        );
      expect(reads.length).toBeGreaterThanOrEqual(2);
      expect(
        reads.filter(
          (read) =>
            (read.pagination as { cursor?: string }).cursor ===
            parked.metadata.eventsCursor
        )
      ).toHaveLength(2);
      for (const read of reads)
        expect(read.pagination).toMatchObject({ cursor: expect.any(String) });
      expect((await coldReplay(world, code)).result).toBe(2 * STEPS + 100);
    }
  );

  // The QuickJS clock advances on every event the VM reads, an unread hook
  // payload included. A payload another writer lands below a speculative
  // outcome is then not inert there: replay reads a later `Date.now()` after
  // the outcome than the workflow did when it ran ahead. A boundary whose
  // code read the clock past an unconfirmed speculative event decides only
  // once that event is confirmed, so the branch it takes is the one a
  // replay of the log takes.
  it('takes the branch a replay takes when an unread hook payload lands below an outcome the workflow read the clock after', async () => {
    vi.stubEnv('WORKFLOW_TURBO', '0');
    branchBodies = [];
    const cutoff = Date.now() + 1500;
    let injected = false;
    const { world, runId } = await run(clockBranch, [cutoff], {
      async beforeCreate(data) {
        if (injected || data.eventType !== 'step_completed') return;
        injected = true;
        // The outcome's write is still in flight past the cutoff, when
        // another writer appends the unread payload below it.
        while (Date.now() <= cutoff + 50) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        world.appendOutOfBand({
          eventType: 'hook_received',
          runId,
          correlationId: eventsOf(world, 'hook_created')[0]?.correlationId,
          eventData: {
            token: 'ra-clock',
            payload: await dehydrateStepReturnValue('late', runId, undefined),
          },
        } as unknown as Partial<Event>);
      },
    });
    await world.runUntilIdle();

    expect(injected).toBe(true);
    const live = (await runResult(world)) as { path: string; result: string };
    // The branch taken is the branch whose step ran and was consumed.
    expect(live.result).toBe(live.path);
    expect(branchBodies).toEqual([live.path]);
    // A replay of the committed log decides the same way.
    const cold = await coldReplay(world, clockBranch);
    expect(cold.result).toEqual(live);
  });

  // An open `AbortController` hook, or a hook the workflow waits on, makes a
  // boundary path-changing, unless the app allows speculative decisions on a
  // World that stores `consumedThrough`: a replay then consumes a hook event
  // where the live run did, and both engines run ahead.

  it('drains with an AbortController open', async () => {
    const { world } = await run(withAbortSignal, [STEPS]);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(unconfirmedAtStart.every((n) => n === 0)).toBe(true);
  });

  it('runs ahead with an AbortController open where the app allows speculative decisions', async () => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    const { world } = await run(withAbortSignal, [STEPS]);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
  });

  it('drains with an AbortController open on a World without consumedThrough, whatever the app allows', async () => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    const { world } = await run(withAbortSignal, [STEPS], {
      ...slowOutcomes,
      consumedThrough: false,
    });
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(unconfirmedAtStart.every((n) => n === 0)).toBe(true);
  });

  // Why the parent can keep its completion hook open between waits
  // (`child-run-completion.ts`): unlike an abort hook, it is path-changing
  // only while the dispatcher waits on its next payload.
  it('runs ahead with the child-run completion hook open and nothing waiting on it', async () => {
    const { world } = await run(withCompletionHook(false), [STEPS]);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
  });

  it('drains while something waits on the child-run completion hook', async () => {
    const { world } = await run(withCompletionHook(true), [STEPS]);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(unconfirmedAtStart.every((n) => n === 0)).toBe(true);
  });

  it('runs ahead while something waits on the child-run completion hook where the app allows speculative decisions', async () => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
    const { world } = await run(withCompletionHook(true), [STEPS]);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
  });

  it('treats an inline step retried on its own message as another writer, so the run replays to its own result', async () => {
    let injected = false;
    let outcomes = 0;
    const { world, runId, start } = await run(loopBesideRetriedStep, [], {
      async beforeCreate(data) {
        await slowOutcomes.beforeCreate(data);
        if (data.eventType !== 'step_completed') return;
        if (
          (data as { eventData?: { stepName?: string } }).eventData
            ?.stepName !== 'ra_inc'
        ) {
          return;
        }
        // The retried step's own message runs it while an outcome of the
        // loop is in flight.
        if (!injected && ++outcomes === 3) {
          injected = true;
          const retrying = eventsOf(world, 'step_retrying')[0];
          world.appendOutOfBand({
            eventType: 'step_started',
            correlationId: retrying?.correlationId,
            eventData: { stepName: 'ra_retried', attempt: 2 },
          } as unknown as Partial<Event>);
          world.appendOutOfBand({
            eventType: 'step_completed',
            correlationId: retrying?.correlationId,
            eventData: {
              stepName: 'ra_retried',
              workflowName: 'workflow',
              result: await dehydrateStepReturnValue('ok', runId, undefined),
            },
          } as unknown as Partial<Event>);
        }
      },
    });
    // Only the orchestrator's messages: the retry's own message is the
    // out-of-band writer above.
    await world.deliver(start);
    for (;;) {
      const wake = world.held.find(
        (held) => (held.message as { stepId?: string }).stepId === undefined
      );
      if (!wake) break;
      await world.deliver(wake);
    }
    expect(injected).toBe(true);
    const live = await runResult(world);
    const liveBodies = bodiesStarted;
    expect(live).toBeDefined();
    const cold = await coldReplay(world, loopBesideRetriedStep);
    expect(cold.result).toBe(live);
    // No body the replayed workflow does not call.
    expect(bodiesStarted).toBe(liveBodies);
    expect(liveBodies).toBe(eventsOf(world, 'step_completed').length - 1);
  });

  it('commits a fan-out whose inputs exceed one batch by bytes on the awaited path, and runs each body once', async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', String(MAX_MAX_INLINE_STEPS));
    vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', String(MAX_RUN_AHEAD_DEPTH));
    sizedBodies = 0;
    const width = MAX_MAX_INLINE_STEPS;
    // Random, so the inputs do not compress: together well over one
    // batch's byte budget, each well under it.
    const inputs = Array.from({ length: width }, () =>
      randomBytes(
        Math.ceil((2 * MAX_IN_BAND_CREATION_BATCH_BYTES) / width)
      ).toString('base64')
    );
    const { world, start } = await run(sizedFanOut, [inputs]);
    // The World refuses an oversized batch whole; a delivery that sent one
    // would fail, and every redelivery would decide the same way.
    expect(await world.deliver(start)).toBeUndefined();
    await world.runUntilIdle();
    expect(world.deliveries).toHaveLength(1);
    expect(await runResult(world)).toBe(width + 1);
    expect(sizedBodies).toBe(width);
  });

  it.each([
    'inline step limit',
    // Only the node engine plans after its run-ahead gate, so only there can
    // the deadline pass in between.
    ...(vm === 'node' ? ['inline deadline'] : []),
  ])('stops running ahead for in-flight inline steps once a parallel branch spills a step to the background (%s)', async (cause) => {
    const atDeadline = cause === 'inline deadline';
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', atDeadline ? '8' : '3');
    const branchBCount = atDeadline ? 1 : vm === 'node' ? 2 : 4;
    const firstBGate = withResolvers<void>();
    const secondAGate = withResolvers<void>();
    let secondAEnteredCount = 0;
    const secondAEntered = withResolvers<void>();
    const branchBSpilled = withResolvers<void>();
    registerStepFunction('ra_par_first_a', async () => 'a0');
    registerStepFunction('ra_par_first_b', async () => {
      await firstBGate.promise;
      if (atDeadline) {
        // The next boundary's gate finds time left, and its plan does not.
        inlineDeadlineAnswers.push(true, false);
      }
      return 'b0';
    });
    registerStepFunction('ra_par_second_a', async (label: string) => {
      secondAEnteredCount++;
      if (secondAEnteredCount === 2) secondAEntered.resolve();
      await secondAGate.promise;
      return label;
    });
    registerStepFunction('ra_par_second_b', async (label: string) => label);

    const parallelSpill = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
      const firstA = useStep("ra_par_first_a");
      const firstB = useStep("ra_par_first_b");
      const secondA = useStep("ra_par_second_a");
      const secondB = useStep("ra_par_second_b");
      async function branchA() {
        await firstA();
        return await Promise.all([secondA("a1"), secondA("a2")]);
      }
      async function branchB() {
        await firstB();
        return await Promise.all(
          Array.from({ length: ${branchBCount} }, (_, i) => secondB("b" + i))
        );
      }
      async function workflow() {
        return await Promise.all([branchA(), branchB()]);
      }${registerWorkflow()}`;

    let injected = false;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { world, runId, start } = await run(parallelSpill, [], {
        async beforeCreate(data) {
          if (
            data.eventType === 'step_created' &&
            (data as { eventData?: { stepName?: string } }).eventData
              ?.stepName === 'ra_par_second_b'
          ) {
            // Once the spilled background step creation commits, release branch A's
            // already-in-flight inline steps so they settle while it is open.
            queueMicrotask(() => branchBSpilled.resolve());
          }
          await slowOutcomes.beforeCreate(data);
          if (
            !injected &&
            data.eventType === 'step_completed' &&
            (data as { eventData?: { stepName?: string } }).eventData
              ?.stepName === 'ra_par_second_a'
          ) {
            const bg = eventsOf(world, 'step_created').find(
              (e) => dataOf(e)?.stepName === 'ra_par_second_b'
            );
            if (bg) {
              injected = true;
              world.appendOutOfBand({
                eventType: 'step_started',
                runId,
                correlationId: bg.correlationId,
                eventData: { stepName: 'ra_par_second_b', attempt: 1 },
              } as unknown as Partial<Event>);
              world.appendOutOfBand({
                eventType: 'step_completed',
                runId,
                correlationId: bg.correlationId,
                eventData: {
                  stepName: 'ra_par_second_b',
                  workflowName: 'workflow',
                  result: await dehydrateStepReturnValue(
                    'b_bg',
                    runId,
                    undefined
                  ),
                },
              } as unknown as Partial<Event>);
            }
          }
        },
      });

      const delivering = world.deliver(start);
      await secondAEntered.promise;
      firstBGate.resolve();
      await branchBSpilled.promise;
      secondAGate.resolve();
      await delivering;
      for (;;) {
        const wake = world.held.find(
          (held) => (held.message as { stepId?: string }).stepId === undefined
        );
        if (!wake) break;
        await world.deliver(wake);
      }

      expect(injected).toBe(true);
      const stops = errors.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('possibleLogCorruption'));
      expect(stops).toEqual([]);
      const expectedB = Array.from({ length: branchBCount }, (_, i) =>
        i === branchBCount - 1 ? 'b_bg' : `b${i}`
      );
      expect(await runResult(world)).toEqual([['a1', 'a2'], expectedB]);
      const cold = await coldReplay(world, parallelSpill);
      expect(cold.result).toEqual([['a1', 'a2'], expectedB]);
    } finally {
      inlineDeadlineAnswers.length = 0;
      firstBGate.resolve();
      secondAGate.resolve();
      errors.mockRestore();
    }
  });

  it('stops running ahead for in-flight inline steps once a parallel branch observes a hook', async () => {
    const firstBGate = withResolvers<void>();
    const secondAGate = withResolvers<void>();
    const secondAEntered = withResolvers<void>();
    const hookCreated = withResolvers<void>();
    registerStepFunction('ra_hook_first_a', async () => 'a0');
    registerStepFunction('ra_hook_first_b', async () => {
      await firstBGate.promise;
      return 'b0';
    });
    registerStepFunction('ra_hook_second_a', async () => {
      secondAEntered.resolve();
      await secondAGate.promise;
      return 'a1';
    });

    const parallelHook = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
      const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
      const firstA = useStep("ra_hook_first_a");
      const firstB = useStep("ra_hook_first_b");
      const secondA = useStep("ra_hook_second_a");
      async function workflow() {
        let hookResolved = false;
        async function branchA() {
          await firstA();
          await secondA();
          return hookResolved ? "seen" : "missed";
        }
        async function branchB() {
          await firstB();
          const hook = createHook({ token: "ra-par-hook" });
          hook.then(() => { hookResolved = true; });
        }
        const [a] = await Promise.all([branchA(), branchB()]);
        return a;
      }${registerWorkflow()}`;

    let injected = false;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { world, runId, start } = await run(parallelHook, [], {
        async beforeCreate(data) {
          if (data.eventType === 'hook_created') {
            queueMicrotask(() => hookCreated.resolve());
          }
          await slowOutcomes.beforeCreate(data);
          if (
            !injected &&
            data.eventType === 'step_completed' &&
            (data as { eventData?: { stepName?: string } }).eventData
              ?.stepName === 'ra_hook_second_a'
          ) {
            const hook = eventsOf(world, 'hook_created')[0];
            if (hook) {
              injected = true;
              world.appendOutOfBand({
                eventType: 'hook_received',
                runId,
                correlationId: hook.correlationId,
                eventData: {
                  token: 'ra-par-hook',
                  payload: await dehydrateStepReturnValue(
                    'hook_ok',
                    runId,
                    undefined
                  ),
                },
              } as unknown as Partial<Event>);
            }
          }
        },
      });

      const delivering = world.deliver(start);
      await secondAEntered.promise;
      firstBGate.resolve();
      await hookCreated.promise;
      secondAGate.resolve();
      await delivering;
      await world.runUntilIdle();

      expect(injected).toBe(true);
      const stops = errors.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('possibleLogCorruption'));
      expect(stops).toEqual([]);
      expect(await runResult(world)).toBe('seen');
      const cold = await coldReplay(world, parallelHook);
      expect(cold.result).toBe('seen');
    } finally {
      firstBGate.resolve();
      secondAGate.resolve();
      errors.mockRestore();
    }
  });

  it('stops running ahead for in-flight inline steps once a sibling inline step retries in the background', async () => {
    const siblingGate = withResolvers<void>();
    const siblingEntered = withResolvers<void>();
    const retryWritten = withResolvers<void>();
    registerStepFunction('ra_retry_sibling_a', async () => {
      await siblingEntered.promise;
      throw new RetryableError('transient', {
        retryAfter: new Date(Date.now() + 3_600_000),
      });
    });
    registerStepFunction('ra_retry_sibling_b', async () => {
      siblingEntered.resolve();
      await siblingGate.promise;
      return 'b1';
    });

    const parallelRetry = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
      const retrying = useStep("ra_retry_sibling_a");
      const sibling = useStep("ra_retry_sibling_b");
      async function workflow() {
        return await Promise.all([retrying(), sibling()]);
      }${registerWorkflow()}`;

    let injected = false;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { world, runId, start } = await run(parallelRetry, [], {
        async beforeCreate(data) {
          if (data.eventType === 'step_retrying') {
            queueMicrotask(() => retryWritten.resolve());
          }
          await slowOutcomes.beforeCreate(data);
          if (
            !injected &&
            data.eventType === 'step_completed' &&
            (data as { eventData?: { stepName?: string } }).eventData
              ?.stepName === 'ra_retry_sibling_b'
          ) {
            const retrying = eventsOf(world, 'step_retrying')[0];
            if (retrying) {
              injected = true;
              world.appendOutOfBand({
                eventType: 'step_started',
                runId,
                correlationId: retrying.correlationId,
                eventData: { stepName: 'ra_retry_sibling_a', attempt: 2 },
              } as unknown as Partial<Event>);
              world.appendOutOfBand({
                eventType: 'step_completed',
                runId,
                correlationId: retrying.correlationId,
                eventData: {
                  stepName: 'ra_retry_sibling_a',
                  workflowName: 'workflow',
                  result: await dehydrateStepReturnValue(
                    'a_retry',
                    runId,
                    undefined
                  ),
                },
              } as unknown as Partial<Event>);
            }
          }
        },
      });

      const delivering = world.deliver(start);
      await retryWritten.promise;
      siblingGate.resolve();
      await delivering;
      for (;;) {
        const wake = world.held.find(
          (held) => (held.message as { stepId?: string }).stepId === undefined
        );
        if (!wake) break;
        await world.deliver(wake);
      }

      expect(injected).toBe(true);
      const stops = errors.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('possibleLogCorruption'));
      expect(stops).toEqual([]);
      expect(await runResult(world)).toEqual(['a_retry', 'b1']);
      const cold = await coldReplay(world, parallelRetry);
      expect(cold.result).toEqual(['a_retry', 'b1']);
    } finally {
      siblingEntered.resolve();
      siblingGate.resolve();
      errors.mockRestore();
    }
  });

  it('drains beside a step another invocation runs', async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '1');
    const fanOut = `const inc = ${step};
      async function workflow() {
        const [a, b] = await Promise.all([inc(1), inc(2)]);
        let n = a + b;
        for (let i = 0; i < 3; i++) n = await inc(n);
        return n;
      }${registerWorkflow()}`;
    const { world } = await run(fanOut, []);
    // The background step's message goes out, but this test does not run
    // it until the orchestrator has suspended on it.
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(8);
    // The inline step that ran beside the background one did not run ahead.
    expect(unconfirmedAtStart[0]).toBe(0);
  });

  it('drains with a wait due within the invocation, and runs ahead with a far-future one', async () => {
    const due = await run(withSleep('1s'), [STEPS]);
    await due.world.deliver(due.start);
    expect(unconfirmedAtStart.every((n) => n === 0)).toBe(true);

    unconfirmedAtStart = [];
    bodiesStarted = 0;
    const far = await run(withSleep('30d'), [STEPS]);
    await far.world.deliver(far.start);
    expect(eventsOf(far.world, 'step_completed')).toHaveLength(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
  });

  it('runs ahead with a wait due inside the inline window but past the skew allowance', async () => {
    const { world, start } = await run(withSleep('90s'), [STEPS]);
    await world.deliver(start);
    expect(eventsOf(world, 'step_completed')).toHaveLength(STEPS);
    expect(Math.max(...unconfirmedAtStart)).toBeGreaterThan(0);
  });

  it('drains once a wait comes due mid-run-ahead, runs ahead again after it completes, and a replay decides the same', async () => {
    // The allowance is floored at MIN_RUN_AHEAD_WAIT_ALLOWANCE_MS (1 s), so
    // the 2.5 s wait starts 1.5 s outside it. The loop runs until the wait
    // completes, however fast the engine steps.
    vi.stubEnv('WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS', '50');
    const info = vi.spyOn(runtimeLogger, 'info');
    // The run's logger prints errors through `console.error`.
    const error = vi.spyOn(console, 'error');
    const source = stepsPastSleep('2500ms');
    const after = 20;
    const { world } = await run(source, [after]);
    await world.runUntilIdle();
    const steps = eventsOf(world, 'step_completed').length;
    expect(await runResult(world)).toBe(steps);

    const waitAt = world.events.findIndex(
      (e) => e.eventType === 'wait_completed'
    );
    expect(waitAt).toBeGreaterThan(0);
    const completedBefore = world.events
      .slice(0, waitAt)
      .filter((e) => e.eventType === 'step_completed').length;
    // The wait completed partway through the run.
    expect(completedBefore).toBeGreaterThan(0);
    expect(steps - completedBefore).toBeGreaterThanOrEqual(after);
    // Run-ahead before the wait came due, a drained boundary once it was,
    // and run-ahead again after it completed.
    const firstAhead = unconfirmedAtStart.findIndex((n) => n > 0);
    expect(firstAhead).toBeGreaterThanOrEqual(0);
    const drained = unconfirmedAtStart.indexOf(0, firstAhead);
    expect(drained).toBeGreaterThan(firstAhead);
    expect(
      Math.max(...unconfirmedAtStart.slice(Math.max(drained, completedBefore)))
    ).toBeGreaterThan(0);
    expect(
      info.mock.calls.some(([message]) =>
        String(message).includes('Run-ahead stopped')
      )
    ).toBe(false);
    expect(
      error.mock.calls.some(([line]) =>
        String(line).includes('possibleLogCorruption')
      )
    ).toBe(false);

    const cold = await coldReplay(world, source);
    expect(cold.result).toBe(steps);
  });

  it('completes a sleep that comes due while an inline step outlasts it, and a replay decides the same', async () => {
    // The floor puts the sleep outside the allowance when the race starts,
    // so the boundary is inert; it comes due while the slow body runs.
    vi.stubEnv('WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS', '50');
    const error = vi.spyOn(console, 'error');
    const { world } = await run(timeoutRace, [3]);
    await world.runUntilIdle();
    expect(await runResult(world)).toEqual({ winner: 'sleep', n: 6 });
    const waitCompleted = eventsOf(world, 'wait_completed')[0];
    const waitCreated = eventsOf(world, 'wait_created')[0];
    expect(waitCompleted).toBeDefined();
    // Completed when it came due, not once the slow step returned.
    expect(
      +new Date(waitCompleted!.createdAt) - +new Date(waitCreated!.createdAt)
    ).toBeLessThan(SLOW_STEP_MS);
    expect(
      error.mock.calls.some(([line]) =>
        String(line).includes('possibleLogCorruption')
      )
    ).toBe(false);
    const cold = await coldReplay(world, timeoutRace);
    expect(cold.result).toEqual({ winner: 'sleep', n: 6 });
  }, 20_000);

  it('stops with no orphan writes when the fence refuses a speculative write, and the redelivery completes', async () => {
    // Refuses the write that carries the third outcome, however the writer
    // groups its writes into batches.
    let outcomesSeen = 0;
    let committedAtRefusal: number | undefined;
    const { world, start } = await run(sequential, [STEPS], {
      async beforeCreate(data, params) {
        await slowOutcomes.beforeCreate(data);
        if (
          committedAtRefusal === undefined &&
          data.eventType === 'step_completed' &&
          ++outcomesSeen === 3
        ) {
          committedAtRefusal = world.events.length;
          throw new InBandSupersededError('in-band-superseded', {
            seq: world.seq,
            seqInBand: (params?.expectedSeqInBand ?? 0) + 1,
          });
        }
      },
    });

    expectRefusalRedelivery(world, await world.deliver(start), start, 0);
    // Nothing after the refused write reached the World, and every outcome
    // that did has its creation.
    expect(committedAtRefusal).toBeDefined();
    expect(world.events).toHaveLength(committedAtRefusal!);
    const created = new Set(creationsOf(world).map((e) => e.correlationId));
    for (const completed of eventsOf(world, 'step_completed')) {
      expect(created.has(completed.correlationId)).toBe(true);
    }

    // No other orchestrator exists: the redelivery the refused delivery
    // asked for finishes the run.
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(STEPS);
    expect(eventsOf(world, 'step_completed')).toHaveLength(STEPS);
  });
});

describe.each([
  'node',
  'quickjs',
] as const)('run.wakeUp() on a single-orchestrator run (%s engine)', (engine) => {
  it('enqueues a wake instead of writing, and the orchestrator completes the wait in-band', async () => {
    const { world, runId } = await setupOrchestratorRun(
      sleepThenStep,
      [],
      {},
      engine
    );
    currentWorld = world;
    await world.deliver(world.held[0]!);
    expect(eventsOf(world, 'wait_created')).toHaveLength(1);
    const wait = eventsOf(world, 'wait_created')[0]!;
    // Drop the hour-long timer: only the wake-up may complete the wait.
    world.held.splice(0);
    const writesBefore = world.creates.length;

    const result = await wakeUpRun(world.asWorld(), runId);

    expect(result).toEqual({ stoppedCount: 1 });
    expect(world.creates.length).toBe(writesBefore);
    expect(eventsOf(world, 'wait_completed')).toHaveLength(0);
    const wake = world.held.at(-1)?.message as {
      completeWaits?: string[];
    };
    expect(wake.completeWaits).toEqual([wait.correlationId]);

    await world.runUntilIdle();
    expect(await runResult(world)).toBe(42);
    const completed = world.creates.find(
      (c) => c.event.eventType === 'wait_completed'
    );
    expect(completed?.params?.inBand).toBe(true);
    expect(completed?.event.correlationId).toBe(wait.correlationId);
    expect(dataOf(completed?.event)?.resumeAt).toEqual(dataOf(wait)?.resumeAt);
    expect(completed?.event.specVersion).toBe(SPEC_VERSION_SINGLE_ORCHESTRATOR);
  });
});

describe.each([
  'node',
  'quickjs',
] as const)('run.wakeUp() while an orchestrator delivery of the run is running (%s engine)', (engine) => {
  beforeEach(() => {
    gate = withResolvers<void>();
    gateEntered = withResolvers<void>();
  });
  afterEach(() => {
    gate.resolve();
    vi.useRealTimers();
  });

  const isTimer = (message: unknown) =>
    (message as { waitContinuation?: unknown }).waitContinuation !== undefined;

  it('completes the sleep in a delivery after the running one, on a queue that holds the wake', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      sleepAroundGatedStep,
      [],
      {},
      engine
    );
    const running = world.deliver(start);
    await gateEntered.promise;
    const wait = eventsOf(world, 'wait_created')[0];
    expect(wait).toBeDefined();

    expect(await wakeUpRun(world.asWorld(), runId)).toEqual({
      stoppedCount: 1,
    });
    // The wake waits for the running delivery, as the Local World's per-run
    // gate keeps it.
    const wake = world.held.find(
      (held) =>
        (held.message as { completeWaits?: string[] }).completeWaits !==
        undefined
    );
    expect(wake?.opts?.coalesce).toBeUndefined();
    gate.resolve();
    expect(await running).toBeUndefined();
    expect(eventsOf(world, 'wait_completed')).toHaveLength(0);

    // Delivered after it, the wake completes the wait in-band, and the run
    // finishes without its hour-long timer.
    await world.deliver(wake!);
    expect(await runResult(world)).toBe('gated');
    const completed = world.creates.find(
      (c) => c.event.eventType === 'wait_completed'
    );
    expect(completed?.params?.inBand).toBe(true);
    expect(completed?.event.correlationId).toBe(wait?.correlationId);
    expect(world.held.every((held) => isTimer(held.message))).toBe(true);
  });

  it('may lose the wake on a coalescing queue, and the sleep then runs its full length', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      sleepAroundGatedStep,
      [],
      { coalesce: true },
      engine
    );
    const running = world.deliver(start);
    await gateEntered.promise;

    expect(await wakeUpRun(world.asWorld(), runId)).toEqual({
      stoppedCount: 1,
    });
    // Coalesced into the running delivery: never delivered, and the re-run
    // reads only the log.
    expect(world.coalescedMessages).toBe(1);
    gate.resolve();
    expect(await running).toBeUndefined();
    expect(eventsOf(world, 'wait_completed')).toHaveLength(0);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);

    // The run is not broken: its timer completes the sleep once it is due.
    const timer = world.held.find((held) => isTimer(held.message));
    expect(timer).toBeDefined();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await world.deliver(timer!);
    expect(await runResult(world)).toBe('gated');
  });
});
