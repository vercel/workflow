import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getNearDueWaitWindowSeconds,
  getWaitContinuationMaxDelaySeconds,
} from '../wait-continuation.js';
import { DEFAULT_ORCHESTRATOR_RATE_WAIT_MS } from './live-feed.js';
import {
  coalescedTimerHorizonMs,
  createWaitTimerSender,
  LOCK_TIMER_GRID_MS,
  LOCK_TIMER_MARGIN_MS,
  lockTimerAtMs,
  nearDueTimerIdempotencyKey,
  rearmsCoalescableTimer,
  SENT_NEAR_DUE_TIMER_KEYS_LIMIT,
  sendNearDueTimerOnce,
  waitTimerDelaySeconds,
  waitTimerHopAtMs,
  waitTimerIdempotencyKey,
  waitTimerMessage,
} from './wait-timer.js';

const HOP_MS = getWaitContinuationMaxDelaySeconds() * 1000;

describe('waitTimerHopAtMs', () => {
  const resumeAtMs = 10 * HOP_MS + 12_345;

  it('anchors the hops on the deadline, so every sender in one hop window computes the same one', () => {
    const windowStart = resumeAtMs - 3 * HOP_MS;
    const hop = waitTimerHopAtMs({ resumeAtMs, nowMs: windowStart });
    expect(hop).toBe(resumeAtMs - 2 * HOP_MS);
    for (const nowMs of [windowStart + 1, hop - 1, hop - 1000]) {
      expect(waitTimerHopAtMs({ resumeAtMs, nowMs })).toBe(hop);
    }
    // Past it, the next one.
    expect(waitTimerHopAtMs({ resumeAtMs, nowMs: hop })).toBe(hop + HOP_MS);
    // Within one hop of the deadline, the deadline itself.
    expect(waitTimerHopAtMs({ resumeAtMs, nowMs: resumeAtMs - HOP_MS })).toBe(
      resumeAtMs
    );
  });

  it('sends a hop delivered early the hop after it, not itself again', () => {
    const hop = resumeAtMs - 2 * HOP_MS;
    expect(
      waitTimerHopAtMs({ resumeAtMs, nowMs: hop - 500, afterHopAtMs: hop })
    ).toBe(hop + HOP_MS);
    // And a hop delivered late the one its clock is in.
    expect(
      waitTimerHopAtMs({
        resumeAtMs,
        nowMs: hop + HOP_MS + 1,
        afterHopAtMs: hop,
      })
    ).toBe(resumeAtMs);
  });
});

describe('waitTimerMessage', () => {
  const resumeAtMs = 10 * HOP_MS;
  const base = { correlationId: 'wait_a', resumeAtMs, seconds: 0 };

  it('marks every hop but the last and keys each by its deadline', () => {
    const nowMs = resumeAtMs - 2 * HOP_MS - 30_000;
    const first = waitTimerMessage({ ...base, nowMs });
    expect(first.hopAtMs).toBe(resumeAtMs - 2 * HOP_MS);
    expect(first.delaySeconds).toBe(30);
    expect(first.waitContinuation).toEqual({
      correlationId: 'wait_a',
      attempt: 0,
      resumeAtMs,
      hopAtMs: first.hopAtMs,
    });
    expect(first.idempotencyKey).toBe(
      waitTimerIdempotencyKey({
        correlationId: 'wait_a',
        resumeAtMs,
        hopAtMs: first.hopAtMs,
      })
    );
    const last = waitTimerMessage({
      ...base,
      seconds: 5,
      nowMs: resumeAtMs - 5000,
    });
    expect(last.hopAtMs).toBe(resumeAtMs);
    expect(last.delaySeconds).toBe(5);
    expect(last.waitContinuation).toEqual({
      correlationId: 'wait_a',
      attempt: 0,
    });
  });

  it('never delays a hop past one queue delay', () => {
    const hop = resumeAtMs - HOP_MS;
    const next = waitTimerMessage({
      ...base,
      seconds: Math.ceil((resumeAtMs - (hop - 5000)) / 1000),
      nowMs: hop - 5000,
      afterHopAtMs: hop,
    });
    expect(next.hopAtMs).toBe(resumeAtMs);
    expect(next.delaySeconds).toBe(getWaitContinuationMaxDelaySeconds());
  });

  it("gives a re-arm after an early timer its attempt's key", () => {
    const nowMs = resumeAtMs - 1000;
    const keys = [0, 1, 2].map(
      (attempt) =>
        waitTimerMessage({ ...base, seconds: 1, nowMs, attempt }).idempotencyKey
    );
    expect(new Set(keys).size).toBe(3);
  });

  it('keys a near-due re-arm apart from every hop', () => {
    const nowMs = resumeAtMs - 1000;
    const hop = waitTimerMessage({ ...base, seconds: 1, nowMs });
    expect(
      nearDueTimerIdempotencyKey({ correlationId: 'wait_a', resumeAtMs, nowMs })
    ).not.toBe(hop.idempotencyKey);
    // Even in the second of the deadline.
    expect(
      nearDueTimerIdempotencyKey({
        correlationId: 'wait_a',
        resumeAtMs,
        nowMs: resumeAtMs,
      })
    ).not.toBe(hop.idempotencyKey);
  });
});

describe('rearmsCoalescableTimer', () => {
  it("takes the near-due key only for a last hop from a delivery that may hold one, other than a timer's own re-arm", () => {
    const base = {
      mayHoldCoalescedTimer: true,
      intermediate: false,
      attempt: 0,
    };
    expect(rearmsCoalescableTimer(base)).toBe(true);
    expect(
      rearmsCoalescableTimer({ ...base, mayHoldCoalescedTimer: false })
    ).toBe(false);
    expect(rearmsCoalescableTimer({ ...base, intermediate: true })).toBe(false);
    expect(rearmsCoalescableTimer({ ...base, attempt: 1 })).toBe(false);
  });
});

describe('nearDueTimerIdempotencyKey', () => {
  const base = { correlationId: 'wait_a', resumeAtMs: 10_000, nowMs: 5_000 };

  it('is one key per wait, deadline and second of the sender', () => {
    const key = nearDueTimerIdempotencyKey(base);
    expect(nearDueTimerIdempotencyKey({ ...base, nowMs: 5_999 })).toBe(key);
    expect(nearDueTimerIdempotencyKey({ ...base, nowMs: 6_000 })).not.toBe(key);
    expect(
      nearDueTimerIdempotencyKey({ ...base, resumeAtMs: 10_001 })
    ).not.toBe(key);
    expect(
      nearDueTimerIdempotencyKey({ ...base, correlationId: 'wait_b' })
    ).not.toBe(key);
  });
});

describe('coalescedTimerHorizonMs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("covers a rate call's early timer and the near-due window", () => {
    // The in-process window a rate call's timer arrives early by, plus the
    // near-due window that allows for a timer delivered early.
    const windowMs = DEFAULT_ORCHESTRATOR_RATE_WAIT_MS;
    const nearDueMs = getNearDueWaitWindowSeconds() * 1000;
    expect(coalescedTimerHorizonMs()).toBe(windowMs + nearDueMs);
    // Every early delay `waitTimerDelaySeconds` picks comes due within it.
    for (const remainingMs of [
      windowMs + 1,
      windowMs + 1_500,
      2 * windowMs,
      3_600_000,
    ]) {
      const delayMs =
        waitTimerDelaySeconds({ kind: 'rate', remainingMs, windowMs }) * 1000;
      expect(remainingMs - delayMs).toBeLessThanOrEqual(
        coalescedTimerHorizonMs()
      );
    }
  });

  it('follows the configured windows', () => {
    const defaultNearDueMs = getNearDueWaitWindowSeconds() * 1000;
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '0');
    expect(coalescedTimerHorizonMs()).toBe(defaultNearDueMs);
    const rateWaitMs = 20_000;
    const nearDueSeconds = 8;
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', String(rateWaitMs));
    vi.stubEnv(
      'WORKFLOW_NEAR_ELAPSED_WAIT_THRESHOLD_SECONDS',
      String(nearDueSeconds)
    );
    expect(coalescedTimerHorizonMs()).toBe(rateWaitMs + nearDueSeconds * 1000);
  });
});

describe('sendNearDueTimerOnce', () => {
  const uniqueKey = () => `wait:test:${Math.random()}`;

  it('sends a key once per process', async () => {
    const key = uniqueKey();
    const send = vi.fn(async () => {});
    expect(await sendNearDueTimerOnce(key, send)).toBe(true);
    expect(await sendNearDueTimerOnce(key, send)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('forgets a key whose send failed', async () => {
    const key = uniqueKey();
    await expect(
      sendNearDueTimerOnce(key, async () => {
        throw new Error('queue unavailable');
      })
    ).rejects.toThrow('queue unavailable');
    const send = vi.fn(async () => {});
    expect(await sendNearDueTimerOnce(key, send)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('remembers only the newest keys', async () => {
    const first = uniqueKey();
    await sendNearDueTimerOnce(first, async () => {});
    for (let i = 0; i < SENT_NEAR_DUE_TIMER_KEYS_LIMIT; i++) {
      await sendNearDueTimerOnce(uniqueKey(), async () => {});
    }
    const send = vi.fn(async () => {});
    expect(await sendNearDueTimerOnce(first, send)).toBe(true);
  });
});

describe('waitTimerDelaySeconds', () => {
  it('rounds a sleep up to its deadline', () => {
    expect(waitTimerDelaySeconds({ remainingMs: 2_500, windowMs: 2_000 })).toBe(
      3
    );
    expect(
      waitTimerDelaySeconds({
        kind: 'wait',
        remainingMs: 9_000,
        windowMs: 2_000,
      })
    ).toBe(9);
  });

  it('wakes a rate limit call in the last window before its slot', () => {
    // 2.5s out: woken after 1s, with 1.5s left for the in-process wait.
    expect(
      waitTimerDelaySeconds({
        kind: 'rate',
        remainingMs: 2_500,
        windowMs: 2_000,
      })
    ).toBe(1);
    // 10s out: woken after 8s, with 2s left.
    expect(
      waitTimerDelaySeconds({
        kind: 'rate',
        remainingMs: 10_000,
        windowMs: 2_000,
      })
    ).toBe(8);
    // Never earlier than the window: at most one window left on waking.
    for (let remainingMs = 2_001; remainingMs < 60_000; remainingMs += 337) {
      const seconds = waitTimerDelaySeconds({
        kind: 'rate',
        remainingMs,
        windowMs: 2_000,
      });
      expect(remainingMs - seconds * 1_000).toBeLessThanOrEqual(2_000);
      expect(remainingMs - seconds * 1_000).toBeGreaterThan(1_000);
    }
  });

  it('rounds up as before when the call is within the window, or it is off', () => {
    expect(
      waitTimerDelaySeconds({
        kind: 'rate',
        remainingMs: 1_500,
        windowMs: 2_000,
      })
    ).toBe(2);
    expect(
      waitTimerDelaySeconds({ kind: 'rate', remainingMs: 2_500, windowMs: 0 })
    ).toBe(3);
  });
});

describe('lockTimerAtMs', () => {
  const anchorMs = 1_900_000_065_000;
  const near = 65_000;

  it('gives every ask within one step the same point, never after the retry time', () => {
    const points = new Set<number>();
    // Asks a second apart through one grid step, each answered a near-head
    // backstop later.
    for (let t = 1; t < LOCK_TIMER_GRID_MS; t += 1_000) {
      const nowMs = anchorMs + LOCK_TIMER_GRID_MS + t - 5_000;
      const at = lockTimerAtMs({ anchorMs, retryAtMs: nowMs + near, nowMs });
      expect(at).toBeLessThanOrEqual(nowMs + near);
      expect(at).toBeGreaterThan(nowMs + LOCK_TIMER_MARGIN_MS);
      points.add(at);
    }
    // Two points at most: a step's asks straddle one boundary.
    expect(points.size).toBeLessThanOrEqual(2);
  });

  it("re-arms the chain's next link where a later ask already armed it", () => {
    const link = anchorMs + 3 * LOCK_TIMER_GRID_MS;
    const fromLink = lockTimerAtMs({
      anchorMs,
      retryAtMs: link + 200 + near,
      nowMs: link + 200,
    });
    const fromWake = lockTimerAtMs({
      anchorMs,
      retryAtMs: link + 30_000 + near,
      nowMs: link + 30_000,
    });
    expect(fromLink).toBe(link + LOCK_TIMER_GRID_MS);
    expect(fromWake).toBe(fromLink);
  });

  it('spaces a far waiter by a coarser step', () => {
    const nowMs = anchorMs + 10_000;
    const at = lockTimerAtMs({
      anchorMs,
      retryAtMs: nowMs + 60 * 60_000,
      nowMs,
    });
    expect(at - nowMs).toBeGreaterThanOrEqual(30 * 60_000);
    expect(at).toBeLessThanOrEqual(nowMs + 60 * 60_000);
    expect((at - anchorMs) % (32 * LOCK_TIMER_GRID_MS)).toBe(0);
  });

  it('takes a retry time too close for the grid as it is', () => {
    const nowMs = anchorMs + 5_000;
    expect(lockTimerAtMs({ anchorMs, retryAtMs: nowMs + 3_000, nowMs })).toBe(
      nowMs + 3_000
    );
    // The logged retry time itself, before it is due: the anchor.
    expect(
      lockTimerAtMs({ anchorMs, retryAtMs: anchorMs, nowMs: anchorMs - near })
    ).toBe(anchorMs);
  });
});

describe('createWaitTimerSender', () => {
  const NOW_MS = 1_000 * HOP_MS;
  type Wait = { correlationId: string; resumeAtMs: number; seconds: number };
  const wait = (correlationId: string, seconds = 5): Wait => ({
    correlationId: `${correlationId}:${Math.random()}`,
    resumeAtMs: NOW_MS + seconds * 1000,
    seconds,
  });
  const sender = (
    overrides: Partial<Parameters<typeof createWaitTimerSender<Wait>>[0]> = {}
  ) => {
    const queued: { correlationId: string; attempt: number; key: string }[] =
      [];
    const timers = createWaitTimerSender<Wait>({
      waitContinuation: undefined,
      mayHoldCoalescedTimer: false,
      secondsFor: (w) => w.seconds,
      queue: async (timer, _delaySeconds, key) => {
        queued.push({
          correlationId: timer.correlationId,
          attempt: timer.attempt,
          key,
        });
      },
      ...overrides,
    });
    return { timers, queued };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips untimed locks and keeps a single grid key on a near-due lock retry', async () => {
    const w = wait('lock_key');
    const { timers, queued } = sender({
      waitContinuation: { correlationId: w.correlationId, attempt: 2 },
      mayHoldCoalescedTimer: true,
    });
    await timers.send({ ...w, resumeAtMs: Infinity });
    expect(queued).toHaveLength(0);
    await timers.send(w, { nearDue: true });
    expect(queued).toEqual([
      {
        correlationId: w.correlationId,
        attempt: 0,
        key: waitTimerMessage({ ...w, nowMs: NOW_MS, attempt: 0 })
          .idempotencyKey,
      },
    ]);
  });

  it('sends each wait once, keyed by its hop, and skips waits already claimed', async () => {
    const [a, b, c] = [wait('a'), wait('b'), wait('c')];
    const claimed = new Set([c.correlationId]);
    const { timers, queued } = sender({ claimed });
    await timers.sendAll([a, b, a, c]);
    expect(queued).toEqual(
      [a, b].map((w) => ({
        correlationId: w.correlationId,
        attempt: 0,
        key: waitTimerMessage({ ...w, nowMs: NOW_MS }).idempotencyKey,
      }))
    );
    expect([a, b, c].every((w) => claimed.has(w.correlationId))).toBe(true);
    await timers.sendAll([a, b]);
    expect(queued).toHaveLength(2);
  });

  it('claims every wait before the first send starts', async () => {
    const waits = [wait('a'), wait('b')];
    const seen: boolean[] = [];
    const { timers } = sender({
      queue: async () => {
        seen.push(waits.every((w) => timers.claimed(w.correlationId)));
      },
    });
    await timers.sendAll(waits);
    expect(seen).toEqual([true, true]);
  });

  it('releases the claim of a failed send and throws', async () => {
    const [ok, failing] = [wait('ok'), wait('failing')];
    const onSent = vi.fn();
    const { timers } = sender({
      onSent,
      queue: async (timer) => {
        if (timer.correlationId === failing.correlationId) {
          throw new Error('queue unavailable');
        }
      },
    });
    await expect(timers.sendAll([ok, failing])).rejects.toThrow(
      'queue unavailable'
    );
    expect(timers.claimed(ok.correlationId)).toBe(true);
    expect(timers.claimed(failing.correlationId)).toBe(false);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(ok, {
      delaySeconds: ok.seconds,
      nearDue: false,
    });
  });

  it('sends a released wait again, for its new deadline', async () => {
    const call = wait('rate');
    const { timers, queued } = sender();
    await timers.sendAll([call]);
    // Reserved again with a later slot: the claim was for the old one.
    const again = { ...call, resumeAtMs: call.resumeAtMs + 60_000 };
    await timers.sendAll([again]);
    expect(queued).toHaveLength(1);
    timers.release(call.correlationId);
    expect(timers.claimed(call.correlationId)).toBe(false);
    await timers.sendAll([again]);
    expect(queued.map((timer) => timer.key)).toEqual([
      waitTimerMessage({ ...call, nowMs: NOW_MS }).idempotencyKey,
      waitTimerMessage({ ...again, nowMs: NOW_MS }).idempotencyKey,
    ]);
  });

  it("re-arms the timer delivery's own wait under the next attempt's key", async () => {
    const own = wait('own');
    const other = wait('other');
    const { timers, queued } = sender({
      waitContinuation: { correlationId: own.correlationId, attempt: 2 },
    });
    await timers.sendAll([own, other]);
    expect(queued.map((q) => q.attempt)).toEqual([3, 0]);
    expect(queued[0].key).toBe(
      waitTimerMessage({ ...own, nowMs: NOW_MS, attempt: 3 }).idempotencyKey
    );
  });

  it('keys a near-due re-arm by the second, so a repeat within it is one message', async () => {
    const w = wait('near-due');
    const first = sender();
    const second = sender();
    await first.timers.send(w, { nearDue: true });
    await second.timers.send(w, { nearDue: true });
    expect(first.queued).toEqual([
      {
        correlationId: w.correlationId,
        attempt: 0,
        key: nearDueTimerIdempotencyKey({ ...w, nowMs: NOW_MS }),
      },
    ]);
    expect(second.queued).toEqual([]);
    expect(second.timers.claimed(w.correlationId)).toBe(true);
  });
});
