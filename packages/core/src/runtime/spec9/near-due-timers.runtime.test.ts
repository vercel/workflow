/**
 * The timers a fan-out of short sleeps costs when nothing coalesces its
 * orchestrator messages and no live feed carries step outcomes (world-local,
 * world-postgres, or world-vercel without the push transport): each step
 * outcome wakes the run in its own delivery. A suspending delivery arms the
 * waits due within the near-due window whatever chain they are in
 * (`getNearDueWaitWindowSeconds`), and that must stay a bounded cost per
 * wait, not one timer per wait per delivery.
 */
import { SPEC_VERSION_RATE_LIMITS } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import type { HeldMessage } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { getNearDueWaitWindowSeconds } from '../wait-continuation.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

registerStepFunction('near_due_step', async (n: number) => n);

/** Seconds each branch sleeps: within the near-due window once it is created. */
const SLEEP_SECONDS = 3;

const fanOutThenSleep = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("near_due_step");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow(n) {
    const done = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        await step(i);
        await sleep("${SLEEP_SECONDS}s");
        return i;
      })
    );
    return done.length;
  }${registerWorkflow()}`;

const isTimer = (message: unknown) =>
  (message as { waitContinuation?: unknown }).waitContinuation !== undefined;
const isStep = (message: unknown) =>
  (message as { stepId?: unknown }).stepId !== undefined;

type Order =
  /** Each step outcome's wake is delivered before the next step runs. */
  | 'one-outcome-per-delivery'
  /** Every step runs before the first wake. */
  | 'outcomes-first'
  /**
   * As `one-outcome-per-delivery`, with every orchestrator delivery a
   * coalesced re-run, as world-vercel reports one: each may hold a timer the
   * queue coalesced into it, so each arms every near-due wait.
   */
  | 'coalesced-reruns'
  /** As `coalesced-reruns`, with each delivery a quarter second later. */
  | 'coalesced-reruns-on-a-moving-clock';

/**
 * Runs a `width`-wide fan-out of `step(i); sleep()` to completion on a
 * clock that honours message delays, and counts its timers: the sends the
 * runtime made, and the timer messages the queue delivered (a keyed send the
 * queue deduplicated is never delivered).
 */
async function timersOf(
  engine: 'node' | 'quickjs',
  width: number,
  order: Order
) {
  const { world } = await setupOrchestratorRun(
    fanOutThenSleep,
    [width],
    {},
    engine
  );
  await world.runOnClock({
    prefer: (held: HeldMessage) =>
      order === 'outcomes-first' ? isStep(held.message) : !isStep(held.message),
    ...(order.startsWith('coalesced-reruns')
      ? {
          deliverAs: (held: HeldMessage) => {
            if (order === 'coalesced-reruns-on-a-moving-clock') {
              vi.setSystemTime(Date.now() + 250);
            }
            return isStep(held.message) ? held : { ...held, coalescedRerun: 1 };
          },
        }
      : {}),
  });
  expect(eventsOf(world, 'run_completed')).toHaveLength(1);
  expect(await runResult(world)).toBe(width);
  expect(eventsOf(world, 'wait_completed')).toHaveLength(width);
  return {
    sent: world.queueCalls.filter((call) => isTimer(call.message)).length,
    delivered: world.deliveries.filter((delivery) => isTimer(delivery.message))
      .length,
    deliveries: world.deliveries.length,
  };
}

beforeEach(() => {
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  // Every step runs from its own message.
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe.each([
  'node',
  'quickjs',
] as const)('near-due wait timers of a fan-out (%s engine)', (engine) => {
  it.each([
    'one-outcome-per-delivery',
    'outcomes-first',
    'coalesced-reruns',
    'coalesced-reruns-on-a-moving-clock',
  ] as const)('delivers timers in proportion to the width (%s)', async (order) => {
    const narrow = 20;
    const wide = 2 * narrow;
    for (const width of [narrow, wide]) {
      const counts = await timersOf(engine, width, order);
      if (order === 'coalesced-reruns-on-a-moving-clock') {
        // One re-arm per wait for each second of the sender's clock in
        // which the wait is near-due, at most.
        const perWait = getNearDueWaitWindowSeconds() + 1;
        expect(counts.sent).toBeLessThanOrEqual(perWait * width);
        expect(counts.delivered).toBeLessThanOrEqual(perWait * width);
        continue;
      }
      // At most one timer per wait from the delivery that owns its chain,
      // and one from the near-due safety net.
      expect(counts.sent).toBeLessThanOrEqual(2 * width);
      expect(counts.delivered).toBeLessThanOrEqual(2 * width);
      if (!order.startsWith('coalesced-reruns')) {
        // A first delivery holds no coalesced timer and re-arms nothing.
        expect(counts.sent).toBeLessThanOrEqual(width);
      }
    }
  }, 60_000);
});

/** Three calls in a row on one key, one every 2.5s: the last two wait. */
const threeRateCalls = `const rateLimit = globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")];
  async function workflow() {
    for (let i = 0; i < 3; i++) {
      await rateLimit({ key: "coalesced", limit: 1, period: "2500ms" });
    }
    return "done";
  }${registerWorkflow()}`;

/** A 1s sleep, then a 3s one. */
const twoSleeps = `const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    await sleep("1s");
    await sleep("3s");
    return "done";
  }${registerWorkflow()}`;

const timerOf = (message: unknown) =>
  (message as { waitContinuation?: { correlationId?: string } })
    .waitContinuation?.correlationId;
const keyOf = (held: HeldMessage) =>
  held.opts?.idempotencyKey as string | undefined;

/**
 * A wait's timer coalesced into a busy delivery, whose next re-run finds
 * the log where this process left it and the wait still ahead. Re-run N of
 * one invocation ends an earlier wait, opens the next one and suspends
 * cleanly. That wait's timer comes due before the wait (a rate call's is
 * sent a window early; a sleep's last hop can be delivered a little early)
 * while the delivery still holds the run, so the queue coalesces it. Re-run
 * N+1 covers it: the same invocation, which already ran its re-send pass,
 * on the delivery's original payload (the earlier wait's timer, or a plain
 * wake). Its acknowledgment is the last thing the queue holds for the run,
 * so it must leave the open wait woken.
 */
describe.each([
  'node',
  'quickjs',
] as const)('a wait whose timer was coalesced into a re-run with nothing new (%s engine)', (engine) => {
  describe.each([
    'completed-timer',
    'plain-wake',
  ] as const)('the delivery holding the run is a %s', (payload) => {
    /** Delivers re-runs N and N+1, the open wait's timers coalesced between them. */
    async function coalesceOpenWaitTimer(
      world: Awaited<ReturnType<typeof setupOrchestratorRun>>['world'],
      runId: string,
      start: HeldMessage,
      /** How long before the open wait is due re-run N+1 runs, at most. */
      earlyMs: number
    ) {
      await world.deliver(start);
      const firstTimer = world.held.find(
        (held) => timerOf(held.message) !== undefined
      );
      expect(firstTimer).toBeDefined();
      vi.setSystemTime(firstTimer!.dueAtMs!);
      // The delivery that holds the run from here on: the first wait's
      // timer, or a wake that the timer was coalesced into.
      world.tombstone(firstTimer!);
      const holder: HeldMessage =
        payload === 'completed-timer'
          ? firstTimer!
          : world.enqueue(ORCHESTRATOR_QUEUE, {
              runId,
              requestedAt: new Date(),
            });
      if (payload === 'plain-wake') world.tombstone(holder);
      const invocationStartedAt = Date.now();

      // Re-run N: ends the first wait, opens the second, suspends cleanly.
      await world.deliver({
        ...holder,
        coalescedRerun: 1,
        invocationStartedAt,
      });
      const open = [
        ...eventsOf(world, 'rate_created'),
        ...eventsOf(world, 'wait_created'),
      ].at(-1);
      const openId = open?.correlationId as string;
      const data = dataOf(open);
      const dueAtMs = new Date(
        (data?.acquireAt ?? data?.resumeAt) as Date
      ).getTime();
      expect(dueAtMs).toBeGreaterThan(Date.now());
      const timers = world.held.filter(
        (held) => timerOf(held.message) !== undefined
      );
      expect(timers.some((held) => timerOf(held.message) === openId)).toBe(
        true
      );
      // Every timer the run has comes due while the delivery holds the run,
      // the open wait's before the wait is: the queue coalesces them all.
      vi.setSystemTime(
        Math.max(
          Date.now(),
          dueAtMs - earlyMs,
          ...timers
            .filter((held) => timerOf(held.message) === openId)
            .map((held) => Math.min(held.dueAtMs!, dueAtMs - 1))
        )
      );
      expect(Date.now()).toBeLessThan(dueAtMs);
      const coalescedKeys = timers.map(keyOf);
      for (const timer of timers) world.tombstone(timer);
      expect(world.held).toHaveLength(0);
      const logLength = world.events.length;

      // Re-run N+1: nothing new in the log, the open wait still ahead.
      await world.deliver({
        ...holder,
        coalescedRerun: 2,
        invocationStartedAt,
      });

      // After the acknowledgment the wait has ended, or has a timer the
      // queue still holds, under a key no coalesced timer spent.
      const ended = world.events
        .slice(logLength)
        .some((event) => event.correlationId === openId);
      const rearmed = world.held.some(
        (held) =>
          timerOf(held.message) === openId &&
          !coalescedKeys.includes(keyOf(held))
      );
      expect(ended || rearmed).toBe(true);
      await world.runOnClock();
      expect(eventsOf(world, 'run_completed')).toHaveLength(1);
      expect(await runResult(world)).toBe('done');
    }

    it('wakes a rate call whose early timer was coalesced', async () => {
      // A 1s window rather than the default 5s, so the in-process wait of
      // the fixed path is short: a call 2.5s out wakes 2s in, half a
      // second before its slot.
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '1000');
      // The clock runs in real time between the jumps, so an in-process
      // wait reaches its slot.
      vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
      const { world, runId, start } = await setupOrchestratorRun(
        threeRateCalls,
        [],
        { runSpecVersion: SPEC_VERSION_RATE_LIMITS },
        engine
      );
      await coalesceOpenWaitTimer(world, runId, start, 500);
      expect(eventsOf(world, 'rate_acquired')).toHaveLength(3);
    }, 60_000);

    it('wakes a sleep whose last timer was coalesced a little early', async () => {
      const { world, runId, start } = await setupOrchestratorRun(
        twoSleeps,
        [],
        {},
        engine
      );
      await coalesceOpenWaitTimer(world, runId, start, 300);
      expect(eventsOf(world, 'wait_completed')).toHaveLength(2);
    }, 60_000);
  });
});
