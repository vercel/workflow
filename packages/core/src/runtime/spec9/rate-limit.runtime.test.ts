/**
 * `experimental_rateLimit()` driven end to end by the single orchestrator on
 * a World that reserves slots: a call whose slot is now goes ahead in the
 * same delivery, a call that has to wait sleeps on a timer until its slot and
 * records `rate_acquired`, and a call past its maxWait rejects.
 */
import { TooEarlyError } from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import {
  rateGraceMs,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  slotToEventId,
} from '@workflow/world';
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
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';
import { InBandWriter } from './in-band-writer.js';
import { getOrchestratorRateWaitMs } from './live-feed.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const ENGINES = ['node', 'quickjs'] as const;

const header = `const rateLimit = globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")];`;

/** `n` calls in a row on one key at one per second. */
const sequential = `${header}
  async function workflow(n) {
    const at = [];
    for (let i = 0; i < n; i++) {
      await rateLimit({ key: "upstream", limit: 1, period: "1s" });
      at.push(Date.now());
    }
    return at;
  }${registerWorkflow()}`;

/** `n` calls in a row on one key at 3 per second, with a full burst. */
const bursting = `${header}
  async function workflow(n) {
    for (let i = 0; i < n; i++) {
      await rateLimit({ key: "bursty", limit: 3, period: "1s", burst: 3 });
    }
    return n;
  }${registerWorkflow()}`;

/**
 * A call whose slot is 2s out raced against a 500ms sleep, so the sleep is
 * due well inside the in-process window.
 */
const racedAgainstSleep = `${header}
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    await rateLimit({ key: "raced", limit: 1, period: "2s" });
    return await Promise.race([
      rateLimit({ key: "raced", limit: 1, period: "2s" }).then(() => "rate limit"),
      sleep("500ms").then(() => "sleep"),
    ]);
  }${registerWorkflow()}`;

/** Two calls in a row on a key at one per minute. */
const twoPerMinute = `${header}
  async function workflow() {
    await rateLimit({ key: "shared", limit: 1, period: "1m" });
    await rateLimit({ key: "shared", limit: 1, period: "1m" });
    return "done";
  }${registerWorkflow()}`;

/** One call, its rejection caught. */
const caught = `${header}
  async function workflow() {
    try {
      await rateLimit({ key: "k", limit: 1, period: "1s" });
      return "granted";
    } catch (error) {
      return error.message;
    }
  }${registerWorkflow()}`;

/** Bad calls rejected in the workflow, then a good one. */
const refusedThenGranted = `${header}
  async function workflow() {
    const out = [];
    for (const options of [
      { key: "", limit: 1, period: "1s" },
      { key: "$sdk.internal", limit: 1, period: "1s" },
      { key: "k", limit: 1, period: "2d" },
      { key: "k", limit: 2, period: "1s", burst: 0 },
    ]) {
      try {
        await rateLimit(options);
        out.push("granted");
      } catch (error) {
        out.push(error.name + ": " + error.message);
      }
    }
    await rateLimit({ key: "$sdk.internal", limit: 1, period: "1s", allowReservedKey: true });
    out.push("granted");
    return out;
  }${registerWorkflow()}`;

/** Two calls on a key at one per minute, the second willing to wait 1s. */
const timedOut = `${header}
  async function workflow() {
    await rateLimit({ key: "slow", limit: 1, period: "1m" });
    try {
      await rateLimit({ key: "slow", limit: 1, period: "1m", maxWait: "1s" });
      return "acquired";
    } catch (error) {
      return error.name + ":" + error.key;
    }
  }${registerWorkflow()}`;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe.each(
  ENGINES
)('experimental_rateLimit() on the single orchestrator (%s)', (engine) => {
  // A clock that only the queue moves: every wait is a timer, never an
  // in-process wait, which would wait on a clock that never moves.
  beforeEach(() => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  it('goes ahead at once when the slot is now, and waits for later slots', async () => {
    const { world } = await setupOrchestratorRun(
      sequential,
      [3],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();

    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    // The first call was answered in place; the other two waited.
    expect(eventsOf(world, 'rate_created')).toHaveLength(2);
    const acquired = eventsOf(world, 'rate_acquired');
    expect(acquired).toHaveLength(3);
    const slots = acquired.map((event) =>
      new Date(dataOf(event)?.acquireAt as Date).getTime()
    );
    // One per second, and never early.
    expect(slots[1]! - slots[0]!).toBe(1_000);
    expect(slots[2]! - slots[1]!).toBe(1_000);
    for (const event of acquired.slice(1)) {
      expect(event.createdAt.getTime()).toBeGreaterThanOrEqual(
        new Date(dataOf(event)?.acquireAt as Date).getTime()
      );
      // After a wait, it names its own rate_created.
      expect(dataOf(event)?.createdSlot).toEqual(expect.any(Number));
    }
    const at = (await runResult(world)) as number[];
    expect(at).toHaveLength(3);
  }, 60_000);

  it('lets a burst go at once, then waits one interval per call', async () => {
    const { world } = await setupOrchestratorRun(
      bursting,
      [4],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();

    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    // The burst of 3 was answered in place; only the 4th waited.
    expect(eventsOf(world, 'rate_created')).toHaveLength(1);
    const acquired = eventsOf(world, 'rate_acquired');
    expect(acquired).toHaveLength(4);
    // Every call carries its burst, the one that waited included.
    expect(acquired.map((event) => dataOf(event)?.burst)).toEqual([3, 3, 3, 3]);
    const slots = acquired.map((event) =>
      new Date(dataOf(event)?.acquireAt as Date).getTime()
    );
    expect(slots[1]).toBe(slots[0]);
    expect(slots[2]).toBe(slots[0]);
    expect(slots[3]! - slots[0]!).toBeGreaterThanOrEqual(333);
  }, 60_000);

  it('reserves a call again when its timer is delivered past the grace window', async () => {
    const { world } = await setupOrchestratorRun(
      sequential,
      [2],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    let delayed = false;
    await world.runOnClock({
      deliverAs: (held: HeldMessage) => {
        const timer = (held.message as { waitContinuation?: unknown })
          .waitContinuation;
        if (timer !== undefined && !delayed) {
          // A queue outage: the timer arrives well after the slot.
          delayed = true;
          vi.setSystemTime(Date.now() + rateGraceMs(1_000) + 2_000);
        }
        return held;
      },
    });

    expect(delayed).toBe(true);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    const waiting = eventsOf(world, 'rate_created')[0];
    const slot = new Date(dataOf(waiting)?.acquireAt as Date).getTime();
    const second = eventsOf(world, 'rate_acquired').find(
      (event) => event.correlationId === waiting!.correlationId
    );
    // Not on its old slot: reserved again, and granted at the new one.
    expect(dataOf(second)?.createdSlot).toBeUndefined();
    expect(
      new Date(dataOf(second)?.acquireAt as Date).getTime() - slot
    ).toBeGreaterThan(rateGraceMs(1_000));
  }, 60_000);

  it('waits again for a call reserved behind other runs after a late wake', async () => {
    const { world } = await setupOrchestratorRun(
      twoPerMinute,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    let delayed = false;
    await world.runOnClock({
      deliverAs: (held: HeldMessage) => {
        const timer = (held.message as { waitContinuation?: unknown })
          .waitContinuation;
        if (timer !== undefined && !delayed) {
          delayed = true;
          // The only waiting call's timer arrives past its grace, while
          // other runs hold the key's next slots: it is reserved again
          // behind them, as a new rate_created, and nothing else of this
          // run is pending to wake it.
          vi.setSystemTime(Date.now() + rateGraceMs(60_000) + 2_000);
          world.rateTats.set('shared', (Date.now() + 5 * 60_000) * 1000);
        }
        return held;
      },
    });

    expect(delayed).toBe(true);
    expect(await runResult(world)).toBe('done');
    const created = eventsOf(world, 'rate_created');
    expect(created).toHaveLength(2);
    expect(dataOf(created[1])?.lateWakes).toBe(1);
    // Granted at the new slot, behind the other runs.
    const last = eventsOf(world, 'rate_acquired').at(-1);
    expect(dataOf(last)?.createdSlot).toEqual(expect.any(Number));
  }, 60_000);

  it('rejects a call whose slot is past its maxWait, reserving nothing', async () => {
    const { world } = await setupOrchestratorRun(
      timedOut,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe('RateLimitMaxWaitError:slow');
    expect(eventsOf(world, 'rate_failed')).toHaveLength(1);
    // The failed call left the key where the first call put it.
    expect(world.rateTats.get('slow')).toBe(
      new Date(
        dataOf(eventsOf(world, 'rate_acquired')[0])?.acquireAt as Date
      ).getTime() *
        1000 +
        60_000_000
    );
  }, 60_000);

  it('rejects bad options in the workflow, before anything is written', async () => {
    const { world } = await setupOrchestratorRun(
      refusedThenGranted,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();

    const out = (await runResult(world)) as string[];
    expect(out).toHaveLength(5);
    expect(out[0]).toMatch(/^RangeError: .*non-empty/);
    expect(out[1]).toMatch(/^RangeError: .*reserved prefix/);
    expect(out[2]).toMatch(/^RangeError: .*24 hours/);
    expect(out[3]).toMatch(/^RangeError: .*burst must be a whole number/);
    expect(out[4]).toBe('granted');
    // Only the good call was written, and its id is the run's first.
    const created = world.events.filter((event) =>
      event.eventType.startsWith('rate_')
    );
    expect(created).toHaveLength(1);
    expect(dataOf(created[0])?.key).toBe('$sdk.internal');
  }, 60_000);

  it('rejects the call on a spec 8 run, before drawing an id', async () => {
    const { world } = await setupOrchestratorRun(
      caught,
      [],
      {
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR - 1,
      },
      engine
    );
    await world.runOnClock();
    expect(await runResult(world)).toMatch(/needs a run at spec version 10/);
    expect(
      world.events.filter((event) => event.eventType.startsWith('rate_'))
    ).toHaveLength(0);
  }, 60_000);

  it('fails a run below spec 10 with a clear error', async () => {
    const { world } = await setupOrchestratorRun(sequential, [1], {}, engine);
    await world.runOnClock();

    expect(eventsOf(world, 'rate_created')).toHaveLength(0);
    // Refused before it is written: the World is never asked.
    expect(eventsOf(world, 'run_failed')).toHaveLength(1);
    expect(world.rateTats.size).toBe(0);
  }, 60_000);
});

describe.each(
  ENGINES
)('waiting in process for a near rate limit slot (%s)', (engine) => {
  const isTimerFor = (message: unknown, correlationId: string) =>
    (message as { waitContinuation?: { correlationId?: string } })
      .waitContinuation?.correlationId === correlationId;

  it('goes ahead at its slot, with its queue timer sent first', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    // Two per second: each call after the first waits about 500ms.
    const halfSecond = sequential.replace(
      'limit: 1, period: "1s"',
      'limit: 2, period: "1s"'
    );
    const timerBeforeAcquired: boolean[] = [];
    let held: AppendOnlyWorld | undefined;
    const { world } = await setupOrchestratorRun(
      halfSecond,
      [3],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        beforeCreate: (data: { eventType: string; correlationId?: string }) => {
          if (data.eventType !== 'rate_acquired' || !data.correlationId) return;
          const id = data.correlationId;
          timerBeforeAcquired.push(
            held?.queueCalls.some((call) => isTimerFor(call.message, id)) ??
              false
          );
        },
      },
      engine
    );
    held = world;
    await world.runOnClock();

    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    const acquired = eventsOf(world, 'rate_acquired').slice(1);
    expect(acquired).toHaveLength(2);
    for (const event of acquired) {
      const slot = new Date(dataOf(event)?.acquireAt as Date).getTime();
      const lateMs = event.createdAt.getTime() - slot;
      // At its slot, not a whole-second queue delay after it.
      expect(lateMs).toBeGreaterThanOrEqual(0);
      expect(lateMs).toBeLessThan(400);
    }
    // The safety net: had the delivery died while it waited, the queue
    // would still have woken the run.
    expect(timerBeforeAcquired).toEqual([true, true]);
  }, 60_000);

  it('retries in process when the World clock is a little behind', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    const halfSecond = sequential.replace(
      'limit: 1, period: "1s"',
      'limit: 2, period: "1s"'
    );
    // The World's clock is 60 ms behind this one: past the in-process
    // wait's margin, so the first rate_acquired at the slot is too early.
    // A slow machine (Windows CI) can wake past the skew, so each call's
    // first rate_acquired is refused whenever it comes: the retry is always
    // exercised, and still lands at least the skew after the slot.
    const skewMs = 60;
    let refused = 0;
    const attempted = new Set<number>();
    let held: AppendOnlyWorld | undefined;
    const { world } = await setupOrchestratorRun(
      halfSecond,
      [3],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        beforeCreate: (data: {
          eventType: string;
          eventData?: { createdSlot?: number };
        }) => {
          const slot = data.eventData?.createdSlot;
          if (data.eventType !== 'rate_acquired' || slot === undefined) return;
          const created = held?.events.find(
            (event) => event.eventId === slotToEventId(slot)
          );
          const acquireAt = new Date(
            dataOf(created)?.acquireAt as Date
          ).getTime();
          const first = !attempted.has(slot);
          attempted.add(slot);
          if (first || Date.now() - skewMs < acquireAt) {
            refused++;
            throw new TooEarlyError('not due by the World clock', {
              retryAfter: 1,
            });
          }
        },
      },
      engine
    );
    held = world;
    await world.runOnClock();

    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(refused).toBeGreaterThan(0);
    for (const event of eventsOf(world, 'rate_acquired').slice(1)) {
      const slot = new Date(dataOf(event)?.acquireAt as Date).getTime();
      const lateMs = event.createdAt.getTime() - slot;
      // Retried in process, not a whole-second queue timer later.
      expect(lateMs).toBeGreaterThanOrEqual(skewMs);
      expect(lateMs).toBeLessThan(400);
    }
  }, 60_000);

  it('wakes early for a slot further out, and finishes the wait in process', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    // A 2s window rather than the default, so the test waits less.
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '2000');
    // The queue's clock jumps to each timer; between them it runs in real
    // time, so the woken delivery's in-process wait reaches the slot.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    // One per 3s: the second call's slot is 3s out, past the 2s window.
    const threeSeconds = sequential.replace('period: "1s"', 'period: "3s"');
    const { world } = await setupOrchestratorRun(
      threeSeconds,
      [2],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();

    const [, waited] = eventsOf(world, 'rate_acquired');
    expect(waited).toBeDefined();
    const slot = new Date(dataOf(waited)?.acquireAt as Date).getTime();
    const lateMs = waited!.createdAt.getTime() - slot;
    expect(lateMs).toBeGreaterThanOrEqual(0);
    expect(lateMs).toBeLessThan(400);
    const timers = world.queueCalls.filter(
      (call) =>
        (call.message as { waitContinuation?: unknown }).waitContinuation !==
        undefined
    );
    // Woken a second in, two before the slot, then re-armed for the slot
    // before the in-process wait.
    expect(timers[0]?.opts?.delaySeconds).toBe(1);
    expect(
      timers.some(
        (call) =>
          (call.message as { waitContinuation?: { attempt?: number } })
            .waitContinuation?.attempt === 1
      )
    ).toBe(true);
  }, 60_000);

  it('stops waiting in process for a slot when a sleep it races falls due first', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '5000');
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    const { world } = await setupOrchestratorRun(
      racedAgainstSleep,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe('sleep');
    // Completed at its own time, not held back until the call's slot: the
    // sleep is due 1.5s before it.
    const [completed] = eventsOf(world, 'wait_completed');
    const resumeAt = new Date(dataOf(completed)?.resumeAt as Date).getTime();
    expect(completed!.createdAt.getTime() - resumeAt).toBeLessThan(500);
  }, 60_000);

  it('leaves a slot further out than the window to the queue', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '100');
    vi.useFakeTimers({ toFake: ['Date'] });
    const { world } = await setupOrchestratorRun(
      sequential,
      [2],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
      },
      engine
    );
    await world.runOnClock();
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(2);
    // The one wait was a delivered timer.
    expect(
      world.deliveries.some(
        (delivery) =>
          (delivery.message as { waitContinuation?: unknown })
            .waitContinuation !== undefined
      )
    ).toBe(true);
  }, 60_000);
});

/** Three calls in a row on one key, one every 2.5s: the last two wait. */
const threeCalls = `${header}
  async function workflow() {
    for (let i = 0; i < 3; i++) {
      await rateLimit({ key: "busy", limit: 1, period: "2500ms" });
    }
    return "done";
  }${registerWorkflow()}`;

describe.each(
  ENGINES
)('a rate limit call whose early timer the queue coalesced (%s)', (engine) => {
  const timerOf = (message: unknown) =>
    (message as { waitContinuation?: { correlationId?: string } })
      .waitContinuation?.correlationId;

  // The incident this guards against, on a queue that coalesces like a VQS
  // concurrency key: a delivery (the timer of the run's previous call) opens
  // a call whose slot is further out than the in-process window, so its
  // timer is sent to arrive a window early. Wakes keep the delivery
  // re-running, and the timer comes due, before the slot, while it does:
  // the queue coalesces it. The re-runs that cover it find the log where
  // this process left it and the slot still ahead.
  it('goes ahead at its slot when re-runs with nothing new cover its timer', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    // A 1s window rather than the default 5s, so the in-process wait is
    // short: a call 2.5s out wakes 2s in, half a second before its slot.
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '1000');
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    let world!: AppendOnlyWorld;
    let runId!: string;
    const wake = () =>
      world
        .asWorld()
        .queue(ORCHESTRATOR_QUEUE as never, { runId, requestedAt: new Date() });
    /** Handler runs of the delivery that holds the run, so far. */
    let holderRuns = 0;
    let holding = false;
    const wakesSent = new Set<number>();
    let coalescedTimers = 0;
    let slot = 0;
    const setup = await setupOrchestratorRun(
      threeCalls,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        coalesce: true,
        beforeList: async (params) => {
          if (!holding) return;
          const pagination = params.pagination as
            | { sortOrder?: string; cursor?: string }
            | undefined;
          const tailRead = pagination?.sortOrder === 'desc';
          if (!tailRead) {
            if (pagination?.cursor !== undefined) return;
            // A full load starts a handler run that replays.
            holderRuns++;
            // A wake arrives during each of the first two handler runs, so
            // the delivery runs three times at least.
            if (holderRuns <= 2 && !wakesSent.has(holderRuns)) {
              wakesSent.add(holderRuns);
              await wake();
            }
            return;
          }
          if (coalescedTimers > 0) return;
          // The third handler run, at its no-op check: the open call's
          // timers have come due, half a second before its slot, and the
          // queue coalesced them into this delivery.
          const open = eventsOf(world, 'rate_created').at(-1);
          slot = new Date(dataOf(open)?.acquireAt as Date).getTime();
          const timers = world.held.filter(
            (held) => timerOf(held.message) !== undefined
          );
          expect(
            timers.some((held) => timerOf(held.message) === open?.correlationId)
          ).toBe(true);
          vi.setSystemTime(Math.max(Date.now(), slot - 500));
          for (const timer of timers) {
            expect(world.comeDue(timer)).toBe(true);
            coalescedTimers++;
          }
        },
      },
      engine
    );
    world = setup.world;
    runId = setup.runId;

    await world.deliver(setup.start);
    const first = world.held.find(
      (held) => timerOf(held.message) !== undefined
    );
    expect(first).toBeDefined();
    vi.setSystemTime(first!.dueAtMs!);
    holding = true;
    await world.deliver({ ...first!, invocationStartedAt: Date.now() });
    holding = false;

    expect(coalescedTimers).toBeGreaterThan(0);
    // Every message the run had was coalesced into that delivery, so its
    // acknowledgment left the call acquired or a timer for it in the queue.
    expect(eventsOf(world, 'rate_created')).toHaveLength(2);
    const acquired = eventsOf(world, 'rate_acquired');
    const rearmed = world.held.some(
      (held) => timerOf(held.message) !== undefined
    );
    expect(acquired.length === 2 || rearmed).toBe(true);
    await world.runOnClock();
    expect(await runResult(world)).toBe('done');
    const last = eventsOf(world, 'rate_acquired').at(-1);
    // At its slot, in process: not a queue timer's whole second later.
    expect(last!.createdAt.getTime() - slot).toBeLessThan(400);
  }, 60_000);
});

let lateWakeWorld: AppendOnlyWorld | undefined;
registerStepFunction('rl_late_wake_step', async () => {
  // The delivery is held past the waiting call's slot and its grace (a
  // frozen instance), while other runs take the key's next slots.
  vi.setSystemTime(Date.now() + 60_000 + rateGraceMs(60_000) + 2_000);
  lateWakeWorld?.rateTats.set('late', (Date.now() + 5 * 60_000) * 1000);
  return 'done';
});

/** A call that waits a minute beside a step the delivery runs inline. */
const waitingCallBesideStep = `${header}
  const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("rl_late_wake_step");
  async function workflow() {
    await rateLimit({ key: "late", limit: 1, period: "1m" });
    const [, out] = await Promise.all([
      rateLimit({ key: "late", limit: 1, period: "1m" }),
      step(),
    ]);
    return out;
  }${registerWorkflow()}`;

describe.each(
  ENGINES
)('a rate limit call reserved again by the delivery that armed it (%s)', (engine) => {
  const timerOf = (message: unknown) =>
    (message as { waitContinuation?: { correlationId?: string } })
      .waitContinuation?.correlationId;

  afterEach(() => {
    lateWakeWorld = undefined;
  });

  // The delivery sent the call's timer for its first slot, then asked for
  // the slot past its grace: the World reserved the call again, with a
  // later slot, further out than the in-process window. The timer it sent
  // is for the old slot and may be gone by now (delivered, or coalesced
  // into this delivery), so the new slot needs a timer of its own.
  it('arms a timer for the new slot', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.useFakeTimers({ toFake: ['Date'] });
    const { world, start } = await setupOrchestratorRun(
      waitingCallBesideStep,
      [],
      { runSpecVersion: SPEC_VERSION_RATE_LIMITS },
      engine
    );
    lateWakeWorld = world;
    await world.deliver(start);

    const created = eventsOf(world, 'rate_created');
    expect(created).toHaveLength(2);
    expect(dataOf(created[1])?.lateWakes).toBe(1);
    const callId = created[1]!.correlationId as string;
    const oldSlot = new Date(dataOf(created[0])?.acquireAt as Date).getTime();
    const newSlot = new Date(dataOf(created[1])?.acquireAt as Date).getTime();
    // Further out than the in-process window, so only a timer wakes it.
    expect(newSlot - Date.now()).toBeGreaterThan(getOrchestratorRateWaitMs());
    const keyOf = (held: HeldMessage) =>
      String(held.opts?.idempotencyKey ?? '');
    const timers = world.held.filter(
      (held) => timerOf(held.message) === callId
    );
    // One for the first slot, sent before the step ran, and one for the new.
    expect(timers.some((held) => keyOf(held).includes(`:${oldSlot}:`))).toBe(
      true
    );
    expect(timers.some((held) => keyOf(held).includes(`:${newSlot}:`))).toBe(
      true
    );

    // The run completes on the new slot's timer alone.
    for (const timer of timers) {
      if (!keyOf(timer).includes(`:${newSlot}:`)) world.tombstone(timer);
    }
    await world.runOnClock();
    expect(await runResult(world)).toBe('done');
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(2);
  }, 60_000);
});

registerStepFunction('rl_batch_step', async (n: number) => n + 1);

/** A step, a call on an idle key, then another step. */
const stepThenFreeCall = `${header}
  const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("rl_batch_step");
  async function workflow() {
    const one = await step(0);
    await rateLimit({ key: "idle", limit: 1000, period: "1s" });
    return await step(one);
  }${registerWorkflow()}`;

/**
 * A `beforeCreate` that holds the run's first `step_started` until the
 * workflow's rate limit call has reached the in-band writer. The step's
 * outcome then queues behind that write, and the call joins its batch,
 * however slow the machine. (A fixed write delay let a loaded one send the
 * outcome alone before the call was made.)
 */
function holdStepStartUntilRateCall() {
  const rateCallMade = withResolvers<void>();
  const create = InBandWriter.prototype.create;
  vi.spyOn(InBandWriter.prototype, 'create').mockImplementation(function (
    this: InBandWriter,
    ...args: Parameters<typeof create>
  ) {
    const result = create.apply(this, args);
    if (args[0].eventType === 'rate_created') rateCallMade.resolve();
    return result;
  } as typeof create);
  let held = false;
  return async (
    data: { eventType: string },
    _params: unknown,
    source?: { batch: boolean }
  ) => {
    if (held || source?.batch || data.eventType !== 'step_started') return;
    held = true;
    await rateCallMade.promise;
  };
}

describe.each(
  ENGINES
)('a rate limit call beside run-ahead writes (%s)', (engine) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setWorld(undefined);
  });

  it('goes out in one batch with the step outcome before it', async () => {
    const { world } = await setupOrchestratorRun(
      stepThenFreeCall,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        rateEventsInBatch: true,
        beforeCreate: holdStepStartUntilRateCall(),
      },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe(2);
    expect(
      world.batches.some(
        (batch) =>
          batch.at(-1) === 'rate_created' && batch.includes('step_completed')
      )
    ).toBe(true);
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(1);
  }, 60_000);

  // @lat: [[testing#Testing#Speculative decisions#Rate limit call behind a refused outcome]]
  it.each([
    { barrier: true },
    { barrier: false },
  ])('commits nothing for a call made after a refused step outcome (batch outcome barrier $barrier)', async ({
    barrier,
  }) => {
    const unavailable = 'Step outcome write temporarily unavailable';
    const hold = holdStepStartUntilRateCall();
    let refused = false;
    let refusedInBatch = false;
    const { world, start } = await setupOrchestratorRun(
      stepThenFreeCall,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        rateEventsInBatch: true,
        batchOutcomeBarrier: barrier,
        async beforeCreate(data, params, source) {
          await hold(data, params, source);
          if (
            !source?.batch &&
            !refused &&
            data.eventType === 'step_completed'
          ) {
            refused = true;
            throw new Error(unavailable);
          }
        },
        // The first outcome sent in a batch is refused, and the World
        // decides what becomes of the items behind it.
        refuseBatched(event) {
          if (refused || event.eventType !== 'step_completed') return undefined;
          refused = true;
          refusedInBatch = true;
          return {
            status: 503,
            error: 'event-write-failed',
            message: unavailable,
          };
        },
      },
      engine
    );
    await world.deliver(start).catch(() => {});
    expect(refused).toBe(true);
    // Only a World that keeps the barrier is sent the outcome and the call
    // made after it in one batch.
    expect(refusedInBatch).toBe(barrier);
    expect(eventsOf(world, 'step_completed')).toHaveLength(0);
    // The call was made by a workflow that had consumed the refused
    // outcome, so nothing of it is in the log.
    expect(world.events.filter((e) => e.eventType.startsWith('rate_'))).toEqual(
      []
    );

    if (!world.held.some((message) => message.messageId === start.messageId)) {
      world.held.push({ ...start, deliveryCount: 2 });
    }
    await world.runOnClock();
    expect(
      eventsOf(world, 'run_failed').map((e) => dataOf(e)?.errorCode)
    ).toEqual([]);
    expect(await runResult(world)).toBe(2);
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(1);
  }, 60_000);

  it('still fails a run below spec 10 clearly when the call was batched', async () => {
    const { world } = await setupOrchestratorRun(
      stepThenFreeCall,
      [],
      {
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        rateEventsInBatch: true,
        beforeCreate: holdStepStartUntilRateCall(),
      },
      engine
    );
    await world.runOnClock();

    expect(world.batches).toContainEqual(['step_completed', 'rate_created']);
    const failed = eventsOf(world, 'run_failed');
    expect(failed).toHaveLength(1);
    expect(eventsOf(world, 'rate_created')).toHaveLength(0);
  }, 60_000);
});

/** `n` calls at once on one key at two per second. */
const fanOut = `${header}
  async function workflow(n) {
    await Promise.all(
      Array.from({ length: n }, () =>
        rateLimit({ key: "fan", limit: 2, period: "1s" })
      )
    );
    return n;
  }${registerWorkflow()}`;

/** Two calls at once on each of two keys at one per second. */
const fanOutTwoKeys = `${header}
  async function workflow() {
    await Promise.all(
      ["a", "a", "b", "b"].map((key) =>
        rateLimit({ key, limit: 1, period: "1s" })
      )
    );
    return 4;
  }${registerWorkflow()}`;

/** Two calls at once on each of five keys at one per second. */
const fanOutFiveKeys = `${header}
  async function workflow() {
    await Promise.all(
      ["a", "a", "b", "b", "c", "c", "d", "d", "e", "e"].map((key) =>
        rateLimit({ key, limit: 1, period: "1s" })
      )
    );
    return 10;
  }${registerWorkflow()}`;

describe.each(ENGINES)('rate limit calls made at once (%s)', (engine) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setWorld(undefined);
  });

  it('writes every call in one batch, each slot one interval after the last', async () => {
    const { world } = await setupOrchestratorRun(
      fanOut,
      [4],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        rateEventsInBatch: true,
      },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe(4);
    expect(world.batches).toContainEqual([
      'rate_created',
      'rate_created',
      'rate_created',
      'rate_created',
    ]);
    const acquired = eventsOf(world, 'rate_acquired');
    expect(acquired).toHaveLength(4);
    const slots = acquired
      .map((event) => new Date(dataOf(event)?.acquireAt as Date).getTime())
      .sort((a, b) => a - b);
    expect(slots.slice(1).map((slot, i) => slot - slots[i]!)).toEqual([
      500, 500, 500,
    ]);
  }, 60_000);

  it('writes the wakes due together in one batch', async () => {
    const { world } = await setupOrchestratorRun(
      fanOutTwoKeys,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        rateEventsInBatch: true,
      },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe(4);
    // One call per key went at once; the other per key waited one second,
    // both to the same slot.
    expect(eventsOf(world, 'rate_created')).toHaveLength(2);
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(4);
    expect(world.batches).toContainEqual(['rate_acquired', 'rate_acquired']);
  }, 60_000);

  it('gets every call through when the first wake of each batch is too early', async () => {
    // Five wakes are due together. The World refuses the first rate_acquired
    // of each batch as too early (its clock a little behind), and every item
    // after it as behind a refused outcome: each call is sent again until it
    // lands, and none is taken for already acquired.
    let refused = 0;
    const debug = vi.spyOn(runtimeLogger, 'debug');
    const { world } = await setupOrchestratorRun(
      fanOutFiveKeys,
      [],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        rateEventsInBatch: true,
        refuseBatchedRate: (event, index) => {
          if (event.eventType !== 'rate_acquired' || index !== 0) {
            return undefined;
          }
          refused++;
          return { status: 425, error: 'rate-acquire-too-early' };
        },
      },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe(10);
    expect(refused).toBeGreaterThan(0);
    expect(
      world.batches.some(
        (batch) => batch.filter((type) => type === 'rate_acquired').length > 1
      )
    ).toBe(true);
    // No call ran out of resends behind the others' refusals, which would
    // fail it as a conflict (as if already acquired).
    expect(
      debug.mock.calls.filter(([message]) =>
        String(message).includes('out of resends')
      )
    ).toEqual([]);
    // Each call went ahead exactly once.
    const acquired = eventsOf(world, 'rate_acquired');
    expect(acquired).toHaveLength(10);
    expect(new Set(acquired.map((event) => event.correlationId)).size).toBe(10);
  }, 60_000);

  it("sends the waiting calls' timers at once, each out before it waits", async () => {
    const debug = vi.spyOn(runtimeLogger, 'debug');
    let world: AppendOnlyWorld | undefined;
    // How many timers were out in the queue as each in-process wait for a
    // slot began: node logs it, QuickJS records a `rate_slot_wait`
    // checkpoint.
    const timersOutAtWait: number[] = [];
    debug.mockImplementation((message, fields) => {
      if (
        String(message).startsWith(
          'Waiting in process for a rate limit slot'
        ) ||
        (message === 'QUICKJS_VM_DIAG' &&
          (fields as { checkpoint?: string } | undefined)?.checkpoint ===
            'rate_slot_wait')
      ) {
        timersOutAtWait.push(world?.waitTimersOut ?? -1);
      }
    });
    ({ world } = await setupOrchestratorRun(
      fanOut,
      [4],
      {
        runSpecVersion: SPEC_VERSION_RATE_LIMITS,
        rateEventsInBatch: true,
        queueDelayMs: 30,
      },
      engine
    ));
    await world.runOnClock();

    expect(await runResult(world)).toBe(4);
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(4);
    // Each wait for a slot arms at least the timer of the call it waits for,
    // and waits only once that is out: the i-th wait has at least i + 1 out.
    // A send not waited on reaches the queue after the wait began.
    expect(timersOutAtWait.length).toBeGreaterThan(0);
    expect(timersOutAtWait.every((out, i) => out >= i + 1)).toBe(true);
    // Every timer a delivery sent was out before it ended.
    expect(world.queueInFlightAtDeliveryEnd.every((n) => n === 0)).toBe(true);
    if (engine === 'node') {
      // On node each of the three waiting calls has a timer of its own, all
      // out before the first wait, sent side by side. (QuickJS arms the
      // earliest one per pass.)
      expect(timersOutAtWait[0]).toBe(3);
      expect(world.maxQueueInFlight).toBeGreaterThan(1);
    }
  }, 60_000);

  it('writes each call on its own turn on a World without the capability', async () => {
    const { world } = await setupOrchestratorRun(
      fanOut,
      [3],
      { runSpecVersion: SPEC_VERSION_RATE_LIMITS },
      engine
    );
    await world.runOnClock();

    expect(await runResult(world)).toBe(3);
    expect(world.batches.flat()).not.toContain('rate_created');
    expect(eventsOf(world, 'rate_acquired')).toHaveLength(3);
  }, 60_000);
});
