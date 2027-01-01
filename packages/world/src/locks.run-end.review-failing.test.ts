/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"). THE TEST IN THIS FILE FAILS TODAY. It asserts what a fix
 * should give; the comment above it says what happens now. The defect is
 * PRE-EXISTING lock behaviour, not caused by #6109: with #6109 a run leaves
 * one such call for each `await using` block it gave up in, where before it
 * left at most the one call it was waiting on.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCK_LEASE_MS,
  decideLockAcquire,
  decideLockRelease,
  emptyLockKeyState,
  type LockKeyState,
  lockEntryId,
} from './locks.js';

const T0 = 1_900_000_000_000;

describe('a lock call whose run never comes and never ends', () => {
  // Today: handed the slot on 20 laps of 20. An unclaimed grant is sent to
  // the back of the queue with no count of how often, and only the end of
  // its run removes it. A run whose deployment is gone never ends, so every
  // waiter that queues behind its call waits out the grace (60s or more of
  // idle slot), for as long as the key is used.
  //
  // The bound, 3 laps, is arbitrary and generous: the code has no number to
  // hold it to, and any limit passes this test with room to spare.
  it('stops being handed the slot after a few laps of the queue that it did not claim', () => {
    const LAPS = 20;
    let state: LockKeyState = emptyLockKeyState();
    let handedTo: string[] = [];
    const ask = (runId: string, nowMs: number) => {
      const decision = decideLockAcquire(
        state,
        {
          runId,
          correlationId: 'call',
          concurrency: 1,
          leaseTtlMs: DEFAULT_LOCK_LEASE_MS,
          wake: {},
        },
        nowMs
      );
      state = decision.state;
      return decision.result.status;
    };
    const release = (runId: string, nowMs: number) => {
      const decision = decideLockRelease(
        state,
        { runId, correlationId: 'call' },
        state.entries[lockEntryId(runId, 'call')]?.fencingToken ?? 0,
        nowMs
      );
      state = decision.state;
      handedTo = decision.handoffs.map((handoff) => handoff.runId);
    };

    let now = T0;
    let holder = 'first';
    expect(ask(holder, now)).toBe('held');
    // The call nobody will claim.
    expect(ask('gone', now)).toBe('queued');

    let lapsHandedToTheCallNobodyClaims = 0;
    for (let lap = 1; lap <= LAPS; lap++) {
      // A new waiter queues, and the holder releases.
      const waiter = `waiter ${lap}`;
      expect(ask(waiter, now)).toBe('queued');
      release(holder, now);
      if (handedTo.includes('gone')) lapsHandedToTheCallNobodyClaims++;
      // The waiter asks every second until it holds the slot.
      while (ask(waiter, now) !== 'held') now += 1_000;
      holder = waiter;
    }

    expect(lapsHandedToTheCallNobodyClaims).toBeLessThanOrEqual(3);
  });
});
