/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"): what a lock call nobody waits for any more does to the other
 * calls on its key, on the decision functions world-local and world-postgres
 * share. The World is never told a call was abandoned, so these tests only
 * vary whether, and when, its run comes back to claim. Tests named
 * "characterization:" record a cost as it is today, not a requirement.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockClose,
  decideLockRelease,
  emptyLockKeyState,
  LOCK_GRANT_GRACE_MS,
  LOCK_NEAR_HEAD_BACKSTOP_MS,
  LOCK_RETRY_SLACK_MS,
  type LockKeyState,
  lockEntryId,
} from './locks.js';

const T0 = 1_900_000_000_000;

/** The longest an unclaimed grant is kept before it may go back to the queue. */
const GRANT_KEPT_MS = LOCK_NEAR_HEAD_BACKSTOP_MS + LOCK_RETRY_SLACK_MS;

/** One key, driven call by call as a World drives it. */
class Key {
  state: LockKeyState = emptyLockKeyState();
  /** The calls the last write handed a slot to, as `run#call`. */
  handoffs: string[] = [];

  private record(decision: {
    state: LockKeyState;
    handoffs: readonly { runId: string; correlationId: string }[];
  }) {
    this.state = decision.state;
    this.handoffs = decision.handoffs.map(
      (handoff) => `${handoff.runId}#${handoff.correlationId}`
    );
  }

  /** A call's first write, and every later ask (its claim, once granted). */
  acquire(
    runId: string,
    correlationId: string,
    nowMs: number,
    { concurrency = 1, maxWaiters = undefined as number | undefined } = {}
  ) {
    const decision = decideLockAcquire(
      this.state,
      {
        runId,
        correlationId,
        concurrency,
        leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
        wake: {},
      },
      nowMs,
      maxWaiters
    );
    this.record(decision);
    return decision.result;
  }

  /** Claims a granted call and gives its slot straight back. */
  claimAndRelease(runId: string, correlationId: string, nowMs: number) {
    const claimed = this.acquire(runId, correlationId, nowMs);
    expect(claimed.status).toBe('held');
    this.release(runId, correlationId, nowMs);
  }

  release(runId: string, correlationId: string, nowMs: number) {
    const token =
      this.state.entries[lockEntryId(runId, correlationId)]?.fencingToken ?? 0;
    const decision = decideLockRelease(
      this.state,
      { runId, correlationId },
      token,
      nowMs
    );
    this.record(decision);
    return decision.result;
  }

  /** The run of the call ended: the World reclaims the call. */
  reclaim(runId: string, correlationId: string, nowMs: number) {
    const decision = decideLockClose(
      this.state,
      { runId, correlationId },
      'reclaimed',
      nowMs
    );
    this.record(decision);
    return decision.closed.map((closed) => closed.reason);
  }

  status(runId: string, correlationId: string) {
    return this.state.entries[lockEntryId(runId, correlationId)]?.status;
  }
}

/**
 * A holds the key; B's `stale` calls wait behind it (B gave up on each); C
 * waits behind those.
 */
function staleCallsAhead(stale: number) {
  const key = new Key();
  expect(key.acquire('A', 'a', T0).status).toBe('held');
  for (let i = 1; i <= stale; i++) {
    expect(key.acquire('B', `stale${i}`, T0 + i).status).toBe('queued');
  }
  expect(key.acquire('C', 'c', T0 + 100).status).toBe('queued');
  return key;
}

describe('an abandoned call whose run comes to claim it', () => {
  it('costs the next waiter one claim and one release, with no wait', () => {
    const key = staleCallsAhead(1);
    const now = T0 + 1_000;
    key.release('A', 'a', now);
    expect(key.handoffs).toEqual(['B#stale1']);
    key.claimAndRelease('B', 'stale1', now);
    expect(key.handoffs).toEqual(['C#c']);
    expect(key.acquire('C', 'c', now).status).toBe('held');
  });

  it('hands each release of 5 stale calls of one run to the next stale call, then to the waiter behind them', () => {
    const key = staleCallsAhead(5);
    const now = T0 + 1_000;
    key.release('A', 'a', now);
    for (let i = 1; i <= 5; i++) {
      expect(key.handoffs).toEqual([`B#stale${i}`]);
      expect(key.acquire('C', 'c', now).status).toBe('queued');
      key.claimAndRelease('B', `stale${i}`, now);
    }
    expect(key.handoffs).toEqual(['C#c']);
  });

  it('with concurrency 2, takes one of two freed slots until claimed and released', () => {
    const key = new Key();
    const two = { concurrency: 2 };
    key.acquire('A1', 'a', T0, two);
    key.acquire('A2', 'a', T0, two);
    key.acquire('B', 'stale', T0 + 1, two);
    key.acquire('C', 'c', T0 + 2, two);
    key.acquire('D', 'd', T0 + 3, two);
    const now = T0 + 1_000;
    key.release('A1', 'a', now);
    expect(key.handoffs).toEqual(['B#stale']);
    key.release('A2', 'a', now);
    expect(key.handoffs).toEqual(['C#c']);
    // D is behind the unclaimed stale grant.
    expect(key.acquire('D', 'd', now, two).status).toBe('queued');
    key.claimAndRelease('B', 'stale', now);
    expect(key.handoffs).toEqual(['D#d']);
  });
});

// Calls on one key may ask for different concurrency: each is admitted
// against its own limit, and the line stops at the first head that does not
// fit under its own, so that a call with a small limit is not starved by
// calls with larger ones. An abandoned call is such a head like any other.
describe('an abandoned call that asked for a smaller concurrency than the calls around it', () => {
  it('characterization (pre-existing): at the head, it keeps a waiter behind it from a free slot that waiter would fit in, until the holder releases', () => {
    const key = new Key();
    const two = { concurrency: 2 };
    // A holds one of two slots. B asks for the key to itself, so it waits,
    // and B gives up on that call.
    expect(key.acquire('A', 'a', T0, two).status).toBe('held');
    expect(key.acquire('B', 'stale', T0 + 1, { concurrency: 1 }).status).toBe(
      'queued'
    );
    // One slot is free and C would fit in it, but the line stops at B's call.
    expect(key.acquire('C', 'c', T0 + 2, two).status).toBe('queued');
    expect(key.acquire('C', 'c', T0 + 60 * 60_000 - 1, two).status).toBe(
      'queued'
    );

    // A's release hands a slot to each of them in the same write: C does
    // not wait for B to claim and release.
    const now = T0 + 60 * 60_000 - 1;
    key.release('A', 'a', now);
    expect(key.handoffs).toEqual(['B#stale', 'C#c']);
    expect(key.acquire('C', 'c', now, two).status).toBe('held');
    key.claimAndRelease('B', 'stale', now);
    expect(key.status('C', 'c')).toBe('held');
  });

  it.each([
    2, 3,
  ])('control: a call that asks for concurrency %d takes the free slot at once, so it is never a head that blocks', (concurrency) => {
    const key = new Key();
    const two = { concurrency: 2 };
    expect(key.acquire('A', 'a', T0, two).status).toBe('held');
    expect(key.acquire('B', 'b', T0 + 1, { concurrency }).status).toBe('held');
    // The key is full now; C gets the slot as soon as B gives its own back.
    expect(key.acquire('C', 'c', T0 + 2, two).status).toBe('queued');
    key.release('B', 'b', T0 + 3);
    expect(key.handoffs).toEqual(['C#c']);
  });
});

describe('an abandoned call whose run ends', () => {
  it('before the grant: its place is dropped and the release goes straight to the next waiter', () => {
    const key = staleCallsAhead(1);
    expect(key.reclaim('B', 'stale1', T0 + 500)).toEqual(['reclaimed']);
    expect(key.handoffs).toEqual([]);
    key.release('A', 'a', T0 + 1_000);
    expect(key.handoffs).toEqual(['C#c']);
  });

  it('while granted and unclaimed: the reclaim hands the slot on in the same write, with no grace', () => {
    const key = staleCallsAhead(1);
    key.release('A', 'a', T0 + 1_000);
    expect(key.handoffs).toEqual(['B#stale1']);
    expect(key.reclaim('B', 'stale1', T0 + 1_001)).toEqual(['reclaimed']);
    expect(key.handoffs).toEqual(['C#c']);
    expect(key.acquire('C', 'c', T0 + 1_001).status).toBe('held');
  });

  it('after the claim and before the release: the reclaim frees the slot at once', () => {
    const key = staleCallsAhead(1);
    key.release('A', 'a', T0 + 1_000);
    expect(key.acquire('B', 'stale1', T0 + 1_000).status).toBe('held');
    key.reclaim('B', 'stale1', T0 + 1_001);
    expect(key.handoffs).toEqual(['C#c']);
  });
});

describe('an abandoned call whose run does not come (its wake lost, or the run unreachable)', () => {
  it('keeps the slot idle for the grace, then goes to the back of the queue: it is not dropped', () => {
    const key = staleCallsAhead(1);
    const granted = T0 + 1_000;
    key.release('A', 'a', granted);
    expect(key.handoffs).toEqual(['B#stale1']);
    expect(
      key.acquire('C', 'c', granted + LOCK_GRANT_GRACE_MS - 1).status
    ).toBe('queued');
    expect(key.acquire('C', 'c', granted + GRANT_KEPT_MS).status).toBe('held');
    expect(key.status('B', 'stale1')).toBe('queued');
  });

  it('a release for a grant that went back to the queue is answered as not held, and the new holder keeps the slot', () => {
    const key = staleCallsAhead(1);
    const granted = T0 + 1_000;
    key.release('A', 'a', granted);
    expect(key.acquire('C', 'c', granted + GRANT_KEPT_MS).status).toBe('held');
    expect(key.release('B', 'stale1', granted + GRANT_KEPT_MS + 1)).toEqual({
      notHeld: true,
    });
    expect(key.status('C', 'c')).toBe('held');
  });

  it('characterization: stale calls count against the waitlist, so one run can fill it for every other run', () => {
    const key = new Key();
    const limit = { maxWaiters: 3 };
    key.acquire('A', 'a', T0, limit);
    for (let i = 1; i <= 3; i++) {
      expect(key.acquire('B', `stale${i}`, T0 + i, limit).status).toBe(
        'queued'
      );
    }
    expect(key.acquire('C', 'c', T0 + 10, limit).status).toBe('waitlist_full');
  });

  it('characterization: the idle window ends only on a write to the key', () => {
    const key = staleCallsAhead(1);
    const granted = T0 + 1_000;
    key.release('A', 'a', granted);
    // Nothing is decided between writes: the grant stands until someone asks.
    expect(key.status('B', 'stale1')).toBe('granted');
    expect(key.acquire('C', 'c', granted + 60 * 60_000).status).toBe('held');
  });

  // Each write past the grace sends one unclaimed grant to the back and hands
  // the slot to the head, which is the same run's next stale call.
  it.each([
    1, 3, 5,
  ])('characterization: %d stale calls of one absent run cost the waiter behind them that many grace windows', (stale) => {
    const key = staleCallsAhead(stale);
    const granted = T0 + 1_000;
    key.release('A', 'a', granted);
    // C asks every second; B never comes.
    let waitedMs = 0;
    while (key.acquire('C', 'c', granted + waitedMs).status !== 'held') {
      waitedMs += 1_000;
      expect(waitedMs).toBeLessThanOrEqual(60 * 60_000);
    }
    expect(waitedMs).toBeGreaterThanOrEqual(stale * LOCK_GRANT_GRACE_MS);
    expect(waitedMs).toBeLessThanOrEqual(stale * GRANT_KEPT_MS);
    // Every stale call is still queued, now behind C.
    for (let i = 1; i <= stale; i++) {
      expect(key.status('B', `stale${i}`)).toBe('queued');
    }
  });

  it('characterization: an unclaimed call idles the slot for a grace on every lap of the queue', () => {
    const key = new Key();
    key.acquire('A', 'a', T0);
    key.acquire('B', 'stale', T0 + 1);
    let now = T0 + 1_000;
    let holder = 'A';
    for (let lap = 1; lap <= 20; lap++) {
      // A new waiter queues behind the stale call; the holder releases.
      const waiter = `W${lap}`;
      expect(key.acquire(waiter, 'w', now).status).toBe('queued');
      key.release(holder, holder === 'A' ? 'a' : 'w', now);
      expect(key.handoffs).toEqual(['B#stale']);
      // Nobody claims: the waiter is refused until the grace is over.
      expect(
        key.acquire(waiter, 'w', now + LOCK_GRANT_GRACE_MS - 1).status
      ).toBe('queued');
      now += GRANT_KEPT_MS;
      expect(key.acquire(waiter, 'w', now).status).toBe('held');
      expect(key.status('B', 'stale')).toBe('queued');
      holder = waiter;
    }
  });
});

describe('an abandoned grant that was claimed, and the lease', () => {
  it('a claim with no release holds the slot for the lease: only the release, the end of the run or the lease frees it', () => {
    const key = staleCallsAhead(1);
    const claimed = T0 + 1_000;
    key.release('A', 'a', claimed);
    expect(key.acquire('B', 'stale1', claimed).status).toBe('held');
    expect(
      key.acquire('C', 'c', claimed + DEFAULT_LOCK_LEASE_MS - 1).status
    ).toBe('queued');
    expect(key.acquire('C', 'c', claimed + DEFAULT_LOCK_LEASE_MS).status).toBe(
      'held'
    );
  });

  it('a release that lands after the lease ran out commits `released: false, leaseExpired: true` and hands the slot on', () => {
    const key = staleCallsAhead(1);
    const claimed = T0 + 1_000;
    key.release('A', 'a', claimed);
    expect(key.acquire('B', 'stale1', claimed).status).toBe('held');
    expect(
      key.release('B', 'stale1', claimed + DEFAULT_LOCK_LEASE_MS + 1)
    ).toEqual({ released: false, leaseExpired: true });
    expect(key.handoffs).toEqual(['C#c']);
  });

  it('a release after another write closed the expired slot is answered from the closed call, and the new holder keeps the slot', () => {
    const key = staleCallsAhead(1);
    const claimed = T0 + 1_000;
    key.release('A', 'a', claimed);
    const slot = key.acquire('B', 'stale1', claimed);
    expect(slot.status).toBe('held');
    // C's ask closes B's slot as expired and takes it.
    const taken = decideLockAcquire(
      key.state,
      {
        runId: 'C',
        correlationId: 'c',
        concurrency: 1,
        leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
        wake: {},
      },
      claimed + DEFAULT_LOCK_LEASE_MS + 1
    );
    expect(taken.result.status).toBe('held');
    const closed = taken.closed.find((call) => call.runId === 'B');
    expect(closed?.reason).toBe('expired');
    const late = decideLockRelease(
      taken.state,
      { runId: 'B', correlationId: 'stale1', closed },
      (slot as { fencingToken: number }).fencingToken,
      claimed + DEFAULT_LOCK_LEASE_MS + 2
    );
    expect(late.result).toEqual({ released: false, leaseExpired: true });
    expect(late.state.entries[lockEntryId('C', 'c')]?.status).toBe('held');
  });
});
