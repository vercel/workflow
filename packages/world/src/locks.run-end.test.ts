/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"): the run of a waiting (or abandoned) lock call ends, on the
 * decision functions world-local and world-postgres share. Adds to
 * `locks.abandon.test.ts`: a run that ends before its call landed, with
 * several calls, or past the grace; the waiter behind it ending; and what
 * the waiter falls back on when the handoff wakes nobody.
 *
 * None of this is caused by #6109. Tests named "characterization
 * (pre-existing):" record a cost as it is today, not a requirement.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockClose,
  decideLockRelease,
  emptyLockKeyState,
  LOCK_BACKSTOP_MS,
  LOCK_GRANT_GRACE_MS,
  LOCK_MAX_BACKSTOP_MS,
  LOCK_NEAR_HEAD_BACKSTOP_MS,
  LOCK_RETRY_SLACK_MS,
  type LockClosedCall,
  type LockKeyState,
  lockBackstopMs,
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
  /** How calls ended, kept with their runs as a World keeps them. */
  readonly closed = new Map<string, LockClosedCall>();

  private record(decision: {
    state: LockKeyState;
    handoffs: readonly { runId: string; correlationId: string }[];
    closed: readonly LockClosedCall[];
  }) {
    this.state = decision.state;
    this.handoffs = decision.handoffs.map(
      (handoff) => `${handoff.runId}#${handoff.correlationId}`
    );
    for (const call of decision.closed) {
      this.closed.set(lockEntryId(call.runId, call.correlationId), call);
    }
  }

  /** A call's first write, and every later ask (its claim, once granted). */
  acquire(runId: string, correlationId: string, nowMs: number) {
    const closed = this.closed.get(lockEntryId(runId, correlationId));
    const decision = decideLockAcquire(
      this.state,
      {
        runId,
        correlationId,
        concurrency: 1,
        leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
        wake: {},
        ...(closed && { closed }),
      },
      nowMs
    );
    this.record(decision);
    return decision.result;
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

  /**
   * The run ended: each of its calls is closed. Answers what a World
   * returns from the terminal write: the handoffs to other runs.
   */
  runEnded(runId: string, correlationIds: string[], nowMs: number) {
    const handoffs: string[] = [];
    for (const correlationId of correlationIds) {
      const closed = this.closed.get(lockEntryId(runId, correlationId));
      const decision = decideLockClose(
        this.state,
        { runId, correlationId, ...(closed && { closed }) },
        'reclaimed',
        nowMs
      );
      this.record(decision);
      handoffs.push(...this.handoffs);
    }
    return handoffs.filter((handoff) => !handoff.startsWith(`${runId}#`));
  }

  entry(runId: string, correlationId: string) {
    return this.state.entries[lockEntryId(runId, correlationId)];
  }
}

describe('the run of a waiting lock call ends', () => {
  it('before its call landed: a late acquire is answered as closed, and takes no slot and no place', () => {
    const key = new Key();
    key.acquire('A', 'a', T0);
    expect(key.runEnded('B', ['b'], T0 + 1)).toEqual([]);
    expect(key.acquire('B', 'b', T0 + 2)).toEqual({
      status: 'closed',
      reason: 'reclaimed',
    });
    expect(Object.keys(key.state.entries)).toEqual([lockEntryId('A', 'a')]);
  });

  it('with its call granted, unclaimed and long past the grace: the slot goes to the next waiter in that write', () => {
    const key = new Key();
    key.acquire('A', 'a', T0);
    key.acquire('B', 'b', T0 + 1);
    key.acquire('C', 'c', T0 + 2);
    key.release('A', 'a', T0 + 3);
    expect(key.handoffs).toEqual(['B#b']);
    const later = T0 + 10 * LOCK_GRANT_GRACE_MS;
    expect(key.runEnded('B', ['b'], later)).toEqual(['C#c']);
    expect(key.closed.get(lockEntryId('B', 'b'))?.reason).toBe('reclaimed');
    expect(key.acquire('C', 'c', later).status).toBe('held');
  });

  it('with three calls, the first granted: closing them hands the slot through its own calls and out, and only the other run is returned as a handoff', () => {
    const key = new Key();
    key.acquire('A', 'a', T0);
    for (const call of ['b1', 'b2', 'b3']) key.acquire('B', call, T0 + 1);
    key.acquire('C', 'c', T0 + 2);
    key.release('A', 'a', T0 + 3);
    expect(key.handoffs).toEqual(['B#b1']);
    expect(key.runEnded('B', ['b1', 'b2', 'b3'], T0 + 4)).toEqual(['C#c']);
    expect(Object.keys(key.state.entries)).toEqual([lockEntryId('C', 'c')]);
    expect(key.entry('C', 'c')?.status).toBe('granted');
  });

  it.each([
    'at the head of the queue',
    'granted the slot',
  ] as const)('the waiter behind a stale call ends while %s: the waiter behind it gets the slot', (when) => {
    const key = new Key();
    key.acquire('A', 'a', T0);
    key.acquire('B', 'stale', T0 + 1);
    key.acquire('C', 'c', T0 + 2);
    key.acquire('D', 'd', T0 + 3);
    key.release('A', 'a', T0 + 4);
    // B claims its stale call, and C is the head.
    expect(key.acquire('B', 'stale', T0 + 5).status).toBe('held');
    if (when === 'at the head of the queue') {
      expect(key.runEnded('C', ['c'], T0 + 6)).toEqual([]);
      key.release('B', 'stale', T0 + 7);
      expect(key.handoffs).toEqual(['D#d']);
    } else {
      key.release('B', 'stale', T0 + 6);
      expect(key.handoffs).toEqual(['C#c']);
      expect(key.runEnded('C', ['c'], T0 + 7)).toEqual(['D#d']);
    }
  });
});

// The decision that hands C the slot cannot give C a new retry time, and
// nothing is decided between writes. So when nobody wakes C, it comes at the
// retry time of its last ask.
describe('the end of a run hands the slot to a waiter nobody wakes', () => {
  /** A holds; B's `stale` calls wait; C waits behind them. Then B ends. */
  function bEndsAheadOfC(stale: number) {
    const key = new Key();
    key.acquire('A', 'a', T0);
    const calls = Array.from({ length: stale }, (_, i) => `stale${i + 1}`);
    for (const call of calls) key.acquire('B', call, T0);
    const c = key.acquire('C', 'c', T0);
    if (c.status !== 'queued') throw new Error('C should have to wait');
    return {
      key,
      cComesBackAt: c.retryAtMs,
      end() {
        key.release('A', 'a', T0);
        return key.runEnded('B', calls, T0);
      },
    };
  }

  it('characterization (pre-existing): right behind one stale call, the waiter comes a near-head backstop (65s) after it asked, and finds the grant', () => {
    const { key, cComesBackAt, end } = bEndsAheadOfC(1);
    expect(end()).toEqual(['C#c']);
    expect(cComesBackAt - T0).toBe(LOCK_NEAR_HEAD_BACKSTOP_MS);
    expect(key.acquire('C', 'c', cComesBackAt).status).toBe('held');
  });

  it('characterization (pre-existing): behind two stale calls, the waiter is now the head and granted, and still comes 5 minutes after it asked', () => {
    const { key, cComesBackAt, end } = bEndsAheadOfC(2);
    expect(end()).toEqual(['C#c']);
    expect(key.entry('C', 'c')).toMatchObject({
      status: 'granted',
      retryAtMs: cComesBackAt,
    });
    expect(cComesBackAt - T0).toBe(LOCK_BACKSTOP_MS);
  });

  it('characterization (pre-existing): the backstop is 65s within twice the concurrency of the head, 5 minutes from there, and up to an hour further back', () => {
    expect(lockBackstopMs(1, 1)).toBe(LOCK_NEAR_HEAD_BACKSTOP_MS);
    expect(lockBackstopMs(2, 1)).toBe(LOCK_BACKSTOP_MS);
    expect(lockBackstopMs(999, 1)).toBe(LOCK_BACKSTOP_MS);
    expect(lockBackstopMs(1_000, 1)).toBe(2 * LOCK_BACKSTOP_MS);
    expect(lockBackstopMs(11_000, 1)).toBe(LOCK_MAX_BACKSTOP_MS);
  });

  it('characterization (pre-existing): if another waiter asks meanwhile, the unwoken grant is sent back after 70s and that waiter takes the slot', () => {
    const { key, end } = bEndsAheadOfC(2);
    key.acquire('D', 'd', T0);
    expect(end()).toEqual(['C#c']);
    expect(key.acquire('D', 'd', T0 + GRANT_KEPT_MS - 1).status).toBe('queued');
    expect(key.acquire('D', 'd', T0 + GRANT_KEPT_MS).status).toBe('held');
    // C did nothing wrong, and is now behind D.
    expect(key.entry('C', 'c')?.status).toBe('queued');
  });
});
