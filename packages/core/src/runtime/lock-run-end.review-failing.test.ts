/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"). THE TEST IN THIS FILE FAILS TODAY, on both engines. It
 * asserts what a fix should give; the comment above it says what happens
 * now. The defect is PRE-EXISTING lock behaviour, not caused by #6109, which
 * only makes several calls of one run ahead of a waiter an ordinary thing.
 * `lock-run-end.test.ts` holds the passing cases, on the same harness.
 */
import {
  LOCK_NEAR_HEAD_BACKSTOP_MS,
  LOCK_RETRY_SLACK_MS,
} from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import { lockRunsOnLocalWorld } from '../test-support/lock-runs-on-local-world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

describe.each([
  'node',
  'quickjs',
] as const)('review of #6109: a reclaim that wakes nobody (Local World, %s)', (engine) => {
  const runs = lockRunsOnLocalWorld(engine);
  const { seen, wrote, settle, advanceUntil, wakesLostFor } = runs;

  // Today: C waits 300s. C asked from two places back, where the World told
  // it to come again in 5 minutes (up to 1h further back). B's end made C
  // the head and handed it the slot, but no write tells C its place
  // changed, and the Local and Postgres Worlds have no tick, so the slot
  // idles until C's old timer.
  //
  // The bound, 70s, is the near-head backstop plus the retry slack: what a
  // lost wake costs a waiter at the head, which C is, and as long as the
  // World keeps an unclaimed grant before it would take it away from C.
  it('B (two stale calls ahead of C) is ended by a writer that wakes nobody: C, now the head and granted the slot, claims it within a near-head backstop', async () => {
    const { bRunId, releaseA } = await runs.aHoldsBGaveUpCWaits('far-back', {
      times: 2,
    });
    wakesLostFor.add('B');
    releaseA();
    await wrote('A', 'lock_released');
    await settle();
    expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B']);

    // The terminal write hands C the slot.
    expect(await runs.cancelWithNoWake(bRunId)).toEqual(['C']);

    const waited = await advanceUntil(
      () => seen('C', 'lock_acquired').length > 0,
      10 * 60_000
    );
    expect(waited).toBeLessThanOrEqual(
      LOCK_NEAR_HEAD_BACKSTOP_MS + LOCK_RETRY_SLACK_MS
    );
  }, 60_000);
});
