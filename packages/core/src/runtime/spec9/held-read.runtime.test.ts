import { DeliveryStalledError } from '@workflow/errors';
import type { Event, ListEventsParams } from '@workflow/world';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { ORCHESTRATOR_READ_ATTEMPTS } from './read-deadline.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

// The orchestrator is a run's only reader of its log, so one incremental read
// that a remote World never answers (held in transit) would hold the whole
// run, with its events already committed. The read runs under a deadline
// (spec9/read-deadline.ts) and is sent again; a retry is answered.

const TOKEN = 'held-read-hook';
const loopWorkflow = `const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow() {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    const seen = [];
    for await (const payload of hook) {
      seen.push(payload);
      if (seen.length === 2) break;
    }
    return seen;
  }${registerWorkflow()}`;

const READ_TIMEOUT_MS = 100;

afterEach(() => {
  vi.unstubAllEnvs();
});

/** An incremental read: one from a position, as a pass's reads are. */
const isIncremental = (params: ListEventsParams) =>
  params.pagination?.cursor !== undefined &&
  params.pagination.sortOrder !== 'desc';

describe.each([
  'node',
  'quickjs',
] as const)('a held event log read (%s engine)', (engine) => {
  async function start(beforeList: (params: ListEventsParams) => unknown) {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '10000');
    vi.stubEnv(
      'WORKFLOW_ORCHESTRATOR_READ_TIMEOUT_MS',
      String(READ_TIMEOUT_MS)
    );
    return setupOrchestratorRun(
      loopWorkflow,
      [],
      {
        subscribe: true,
        beforeList: beforeList as (params: ListEventsParams) => void,
      },
      engine
    );
  }

  async function resume(
    world: Awaited<ReturnType<typeof start>>['world'],
    runId: string,
    payload: number
  ) {
    world.appendOutOfBand({
      eventType: 'hook_received',
      runId,
      correlationId: eventsOf(world, 'hook_created')[0]?.correlationId,
      eventData: {
        token: TOKEN,
        payload: await dehydrateStepReturnValue(payload, runId, undefined),
      },
    } as unknown as Partial<Event>);
  }

  it('sends a read the World never answers again, and finishes the run in the same delivery', async () => {
    const held: ListEventsParams[] = [];
    const {
      world,
      runId,
      start: message,
    } = await start((params) => {
      // The first incremental read is never answered, and its signal is
      // ignored: a World that cannot cancel is the harder case.
      if (isIncremental(params) && held.length === 0) {
        held.push(params);
        return new Promise(() => {});
      }
    });
    const delivery = world.deliver(message);
    await vi.waitFor(
      () => expect(eventsOf(world, 'hook_created')).toHaveLength(1),
      { timeout: 5000 }
    );
    for (const payload of [1, 2]) {
      await resume(world, runId, payload);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await delivery;

    expect(await runResult(world)).toEqual([1, 2]);
    expect(world.deliveries).toHaveLength(1);
    expect(held).toHaveLength(1);
    expect(held[0]?.signal?.aborted).toBe(true);
    // The retry asked for the position the held read asked for.
    const incremental = world.listCalls.filter((params) =>
      isIncremental(params as unknown as ListEventsParams)
    );
    expect(incremental[1]?.pagination).toEqual(held[0]?.pagination);
  });

  it('hands a read that is never answered to the queue once its attempts run out', async () => {
    let holding = true;
    let heldReads = 0;
    const {
      world,
      runId,
      start: message,
    } = await start((params) => {
      if (holding && isIncremental(params)) {
        heldReads++;
        return new Promise(() => {});
      }
    });
    const delivery = world.deliver(message).then(
      () => undefined,
      (error: unknown) => error
    );
    await vi.waitFor(
      () => expect(eventsOf(world, 'hook_created')).toHaveLength(1),
      { timeout: 5000 }
    );
    const failure = await delivery;

    expect(failure).toMatchObject({ code: 'TIMEOUT' });
    expect(heldReads).toBe(ORCHESTRATOR_READ_ATTEMPTS);
    // Redelivered, not failed: the run is still live.
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(world.held).toHaveLength(1);

    holding = false;
    for (const payload of [1, 2]) await resume(world, runId, payload);
    const redelivery = world.held[0];
    if (!redelivery) throw new Error('no redelivery');
    await world.deliver(redelivery);
    expect(await runResult(world)).toEqual([1, 2]);
  });
});

// The read deadline above covers the orchestrator's incremental reads. Every
// other await of a delivery (the full log load, the run read, an event write,
// a queue send) is bounded by the delivery watchdog
// (runtime/delivery-watchdog.ts): a World that never answers one of them gets
// the delivery rejected within the watchdog's budget, and the redelivery
// finishes the run.

/** The watchdog budget of the delivery that stalls. */
const WATCHDOG_MS = 400;

let stepBodies = 0;
registerStepFunction('held_await_step', async (n: number) => {
  stepBodies++;
  return n + 1;
});

const stepsWorkflow = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("held_await_step");
  async function workflow() {
    const [a, b] = await Promise.all([step(1), step(2)]);
    return await step(a + b);
  }${registerWorkflow()}`;

type HoldOptions = NonNullable<Parameters<typeof setupOrchestratorRun>[2]>;

/** What the World never answers, as the options that hold it while `holding()`. */
const HELD_AWAITS: [
  name: string,
  hold: (holding: () => boolean) => HoldOptions,
  env?: Record<string, string>,
][] = [
  [
    'the full log load',
    (holding) => ({
      beforeList: (params: ListEventsParams) =>
        holding() && params.pagination?.cursor === undefined
          ? new Promise<void>(() => {})
          : undefined,
    }),
  ],
  [
    'runs.get',
    (holding) => ({
      beforeRunGet: () => (holding() ? new Promise<void>(() => {}) : undefined),
    }),
  ],
  [
    'events.create',
    (holding) => ({
      beforeCreate: (data) =>
        holding() && data.eventType === 'run_started'
          ? new Promise<void>(() => {})
          : undefined,
    }),
  ],
  [
    'a queue send',
    (holding) => ({
      beforeQueue: () => (holding() ? new Promise<void>(() => {}) : undefined),
    }),
    // Every step goes to the queue, so the first delivery sends.
    { WORKFLOW_MAX_INLINE_STEPS: '0' },
  ],
];

describe.each([
  'node',
  'quickjs',
] as const)('an await the World never settles (%s engine)', (engine) => {
  it.each(
    HELD_AWAITS
  )('rejects the delivery within the watchdog budget when %s is held, and the redelivery finishes the run', async (_name, hold, env) => {
    stepBodies = 0;
    for (const [key, value] of Object.entries(env ?? {})) {
      vi.stubEnv(key, value);
    }
    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', String(WATCHDOG_MS));
    const logged = vi.spyOn(runtimeLogger, 'error');
    let holding = true;
    const { world, runId, start } = await setupOrchestratorRun(
      stepsWorkflow,
      [],
      hold(() => holding),
      engine
    );

    const startedAt = Date.now();
    const failure = await world.deliver(start).then(
      () => undefined,
      (error: unknown) => error
    );
    const tookMs = Date.now() - startedAt;

    expect(DeliveryStalledError.is(failure)).toBe(true);
    expect(failure).toMatchObject({
      runId,
      deliveryKind: 'workflow',
      limitMs: WATCHDOG_MS,
    });
    // Within the budget, not at the invocation's deadline.
    expect(tookMs).toBeGreaterThanOrEqual(WATCHDOG_MS - 20);
    expect(tookMs).toBeLessThan(WATCHDOG_MS + 5_000);
    // One log line, naming the delivery.
    const stalledLogs = logged.mock.calls.filter(([message]) =>
      String(message).startsWith('Queue delivery stalled')
    );
    expect(stalledLogs).toHaveLength(1);
    expect(stalledLogs[0]?.[1]).toMatchObject({
      workflowRunId: runId,
      deliveryKind: 'workflow',
      attempt: 1,
    });
    // Redelivered, not failed: the run is still live, and the same message
    // is back in the queue as its next delivery attempt.
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    const redelivery = world.held.find(
      (held) => held.messageId === start.messageId
    );
    expect(redelivery?.deliveryCount).toBe(2);

    // The World answers again; the redelivery has the default budget.
    holding = false;
    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '');
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(6);
    expect(stepBodies).toBe(3);
    logged.mockRestore();
  });

  it('refuses the writes of the abandoned handler once its held read is answered', async () => {
    stepBodies = 0;
    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', String(WATCHDOG_MS));
    let release: (() => void) | undefined;
    const { world, start } = await setupOrchestratorRun(
      stepsWorkflow,
      [],
      {
        beforeList: (params: ListEventsParams) =>
          release === undefined && params.pagination?.cursor === undefined
            ? new Promise<void>((resolve) => {
                release = resolve;
              })
            : undefined,
      },
      engine
    );
    const failure = await world.deliver(start).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(DeliveryStalledError.is(failure)).toBe(true);

    // The read is answered after the delivery was abandoned: its handler is
    // still running in this process, and goes on to write.
    const eventsBefore = world.events.length;
    const queuedBefore = world.held.length;
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(world.events).toHaveLength(eventsBefore);
    expect(world.held).toHaveLength(queuedBefore);
    expect(stepBodies).toBe(0);

    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '');
    await world.runUntilIdle();
    expect(await runResult(world)).toBe(6);
    expect(stepBodies).toBe(3);
  });
});
