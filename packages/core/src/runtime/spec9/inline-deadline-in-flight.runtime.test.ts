import { DeliveryStalledError } from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import type { Event } from '@workflow/world';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import {
  dataOf,
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { getDeliveryWatchdogMs } from '../delivery-watchdog.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/** The inline budget of the invocation under test. */
const INLINE_BUDGET_MS = 1_000;
/** How long a hung step waits for its signal before giving up on it. */
const HANG_LIMIT_MS = 6_000;

let bodyEntered = withResolvers<void>();
/** When `idl_after` ran, one entry per run of its body. */
const startedAfterSlow: number[] = [];
/** What the hung step saw of its signal. */
let observed: { aborted: boolean; reason: unknown } | undefined;

registerStepFunction('idl_hang', async (signal: AbortSignal) => {
  bodyEntered.resolve();
  await new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
    setTimeout(resolve, HANG_LIMIT_MS);
  });
  observed = { aborted: signal.aborted, reason: signal.reason };
  return 'step';
});

registerStepFunction('idl_slow', async () => {
  bodyEntered.resolve();
  await new Promise<void>((resolve) =>
    setTimeout(resolve, INLINE_BUDGET_MS * 2)
  );
  return 'slow';
});

// A hook wins a race against an inline step that only ends when it is
// aborted; the workflow aborts the loser and returns.
const hungStepWorkflow = `const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const hang = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("idl_hang");
  async function workflow() {
    const controller = new AbortController();
    const hook = createHook({ token: "idl-hook" });
    const winner = await Promise.race([
      hook.then(() => "hook"),
      hang(controller.signal),
    ]);
    controller.abort("hook resumed");
    return winner;
  }${registerWorkflow()}`;

registerStepFunction('idl_after', async () => {
  startedAfterSlow.push(Date.now());
  return 'after';
});

// The second step is created only once the first is done, past the budget.
const slowStepWorkflow = `const slow = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("idl_slow");
  const after = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("idl_after");
  async function workflow() {
    return (await slow()) + "+" + (await after());
  }${registerWorkflow()}`;

// A workflow with no steps, delivered once per engine before the timed tests.
const warmUpWorkflow = `async function workflow() {
    return "warm";
  }${registerWorkflow()}`;

/**
 * Waits until the step under test is running inline. The delivery hands a
 * step it could not start inside the inline budget to the queue and returns,
 * so a delivery that ends first fails here instead of leaving the test
 * waiting for a body that never runs in this invocation.
 */
async function stepEnteredInline(delivery: Promise<unknown>): Promise<void> {
  await Promise.race([
    bodyEntered.promise,
    delivery.then(() => {
      throw new Error(
        `The delivery ended without starting the step inline within its ${INLINE_BUDGET_MS}ms budget`
      );
    }),
  ]);
}

beforeEach(() => {
  bodyEntered = withResolvers<void>();
  observed = undefined;
  startedAfterSlow.length = 0;
  vi.stubEnv('WORKFLOW_V2_TIMEOUT_MS', String(INLINE_BUDGET_MS));
  vi.stubEnv('WORKFLOW_INLINE_STEP_DEADLINE_MARGIN_MS', '0');
});

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
});

describe.each([
  'node',
  'quickjs',
] as const)('an invocation past its inline budget (%s engine)', (engine) => {
  // The first delivery on an engine in a process pays the engine's cold start,
  // which for QuickJS is an order of magnitude more than a warm delivery and
  // on a loaded runner can outlast the inline budget before the step body
  // starts. Pay it before the timed deliveries.
  beforeAll(async () => {
    const { world, start } = await setupOrchestratorRun(
      warmUpWorkflow,
      [],
      {},
      engine
    );
    await world.deliver(start);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe('warm');
    setWorld(undefined);
  });

  it('keeps replaying while an inline step is in flight, so an event after the budget reaches the workflow', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      hungStepWorkflow,
      [],
      {},
      engine
    );

    const startedAt = Date.now();
    const delivery = world.deliver(start);
    await stepEnteredInline(delivery);
    await new Promise((resolve) => setTimeout(resolve, INLINE_BUDGET_MS * 1.5));
    const hook = eventsOf(world, 'hook_created').find(
      (event) => dataOf(event)?.token === 'idl-hook'
    );
    if (!hook) throw new Error('expected the racing hook to be created');
    world.appendOutOfBand({
      eventType: 'hook_received',
      correlationId: hook.correlationId,
      eventData: {
        token: dataOf(hook)?.token,
        payload: await dehydrateStepReturnValue('payload', runId, undefined),
      },
    } as Partial<Event>);
    await delivery;
    await world.runUntilIdle();

    // The workflow saw the hook and aborted the step in this invocation,
    // rather than the step running out its limit with the run deaf to events.
    expect(observed).toEqual({ aborted: true, reason: 'hook resumed' });
    expect(Date.now() - startedAt).toBeLessThan(HANG_LIMIT_MS);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(await runResult(world)).toBe('hook');
  });

  it('hands the run to the next delivery once a step that outlasted the budget finishes', async () => {
    const { world, start } = await setupOrchestratorRun(
      slowStepWorkflow,
      [],
      {},
      engine
    );

    const delivery = world.deliver(start);
    await stepEnteredInline(delivery);
    await delivery;
    // The first delivery ended when the slow step finished past the budget,
    // before the workflow's next step ran; a wake continues the run.
    expect(eventsOf(world, 'step_completed')).toHaveLength(1);
    expect(startedAfterSlow).toHaveLength(0);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);

    await world.runUntilIdle();
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(await runResult(world)).toBe('slow+after');
  });
});

// The delivery watchdog (runtime/delivery-watchdog.ts) bounds a delivery's
// SDK time, which a step body is not part of: a body may run for as long as
// the platform lets the invocation live. The writes around it are SDK time.

/** How long the long step's body runs, in (faked) ms. */
const LONG_BODY_MS = 10 * 60_000;
let longBodyMs = LONG_BODY_MS;
let longBodies = 0;
let longBodyEntered = withResolvers<void>();

registerStepFunction('idl_ten_minutes', async () => {
  longBodies++;
  longBodyEntered.resolve();
  if (longBodyMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, longBodyMs));
  }
  return 'long';
});

const longStepWorkflow = `const long = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("idl_ten_minutes");
  async function workflow() {
    return await long();
  }${registerWorkflow()}`;

/** One turn of the real event loop, which the faked clock does not drive. */
const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Advances the faked clock by `ms`, letting real I/O settle on the way. */
async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 5_000) {
    await vi.advanceTimersByTimeAsync(Math.min(left, 5_000));
    await realTurn();
  }
}

describe.each([
  'node',
  'quickjs',
] as const)('the delivery watchdog and a long inline step (%s engine)', (engine) => {
  beforeEach(() => {
    longBodyMs = LONG_BODY_MS;
    longBodies = 0;
    longBodyEntered = withResolvers<void>();
    // The step is started inline and the delivery waits on it.
    vi.stubEnv('WORKFLOW_V2_TIMEOUT_MS', String(LONG_BODY_MS * 3));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Delivers the run and runs the long body to its end on the faked clock. */
  async function deliverThroughBody(
    options: Parameters<typeof setupOrchestratorRun>[2] = {}
  ) {
    const run = await setupOrchestratorRun(
      longStepWorkflow,
      [],
      options,
      engine
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const outcome: { done: boolean; value?: unknown; error?: unknown } = {
      done: false,
    };
    run.world.deliver(run.start).then(
      (value) => Object.assign(outcome, { done: true, value }),
      (error) => Object.assign(outcome, { done: true, error })
    );
    while (longBodies === 0) {
      if (outcome.done) throw new Error('The step was not started inline');
      await vi.advanceTimersByTimeAsync(1);
      await realTurn();
    }
    // Ten minutes in user code: more than twice the watchdog's budget.
    expect(LONG_BODY_MS).toBeGreaterThan(getDeliveryWatchdogMs() * 2);
    await advance(LONG_BODY_MS);
    return { ...run, outcome };
  }

  it('lets a step body run for ten minutes', async () => {
    const { world, outcome } = await deliverThroughBody();
    for (let i = 0; i < 100 && !outcome.done; i++) await advance(100);

    expect(outcome.done).toBe(true);
    expect(outcome.error).toBeUndefined();
    vi.useRealTimers();
    await world.runUntilIdle();
    expect(await runResult(world)).toBe('long');
    expect(longBodies).toBe(1);
  });

  it('rejects the delivery when the step_completed write after the body is held', async () => {
    let holding = true;
    const { world, runId, start, outcome } = await deliverThroughBody({
      beforeCreate: (data) =>
        holding && data.eventType === 'step_completed'
          ? new Promise<void>(() => {})
          : undefined,
    });
    const watchdogMs = getDeliveryWatchdogMs();

    // The body's ten minutes were not counted: the outcome write gets (most
    // of) the whole budget.
    await advance(watchdogMs - 30_000);
    expect(outcome.done).toBe(false);
    await advance(30_000);

    expect(DeliveryStalledError.is(outcome.error)).toBe(true);
    const stalled = outcome.error as DeliveryStalledError;
    expect(stalled).toMatchObject({ runId, deliveryKind: 'workflow' });
    expect(stalled.elapsedMs).toBeGreaterThanOrEqual(watchdogMs);
    expect(stalled.elapsedMs).toBeLessThan(watchdogMs + 5_000);
    expect(eventsOf(world, 'step_completed')).toHaveLength(0);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);

    // The redelivery runs the step again (its outcome never committed) and
    // finishes the run.
    vi.useRealTimers();
    holding = false;
    longBodyMs = 0;
    expect(
      world.held.find((held) => held.messageId === start.messageId)
        ?.deliveryCount
    ).toBe(2);
    await world.runUntilIdle();
    expect(await runResult(world)).toBe('long');
    expect(longBodies).toBe(2);
  });
});
