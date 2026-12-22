/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"): run B gave up on a lock call, so its stale call stands
 * between the holder A and the waiter C. What happens to C when B ends, or
 * never runs again? On the Local World with the real runtime, both engines,
 * virtual clock (see `test-support/lock-runs-on-local-world.ts`).
 *
 * Nothing here is caused by #6109: the World cannot tell an abandoned call
 * from a waiting one. Tests named "characterization (pre-existing):" record
 * a cost as it is today, not a requirement; update them when it is fixed.
 * `lock-run-end.review-failing.test.ts` holds what should change.
 */
import {
  LOCK_GRANT_GRACE_MS,
  LOCK_NEAR_HEAD_BACKSTOP_MS,
  MIN_LOCK_LEASE_MS,
} from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import {
  gate,
  lockRunsOnLocalWorld,
} from '../test-support/lock-runs-on-local-world.js';
import { getRun } from './run.js';
import { cancelRun, cancelRuns } from './runs.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

describe.each([
  'node',
  'quickjs',
] as const)('review of #6109: the run that gave up on a lock call ends, or never runs again (Local World, %s)', (engine) => {
  const runs = lockRunsOnLocalWorld(engine);
  const {
    start,
    seen,
    wrote,
    until,
    settle,
    advanceUntil,
    statusOf,
    wakesLostFor,
    dead,
    aHoldsBGaveUpCWaits,
  } = runs;

  /** A releases and B's wake is lost: B's grant stands unclaimed. */
  async function grantBWithItsWakeLost(releaseA: () => void) {
    wakesLostFor.add('B');
    releaseA();
    await wrote('A', 'lock_released');
    await settle();
    expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B']);
    expect(seen('C', 'lock_acquired')).toEqual([]);
  }

  /**
   * A releases and B claims its grant (`lock_acquired`); B's release is
   * held back until `letTheReleaseThrough()`.
   */
  async function bClaimsAndItsReleaseIsHeldBack(releaseA: () => void) {
    let letTheReleaseThrough = () => {};
    const through = new Promise<void>((resolve) => {
      letTheReleaseThrough = resolve;
    });
    let reached = false;
    runs.beforeWrite = async (run, eventType) => {
      if (run !== 'B' || eventType !== 'lock_released' || reached) return;
      reached = true;
      await through;
    };
    releaseA();
    await until(() => reached);
    expect(seen('B', 'lock_acquired')).toHaveLength(1);
    expect(seen('B', 'lock_released')).toEqual([]);
    return letTheReleaseThrough;
  }

  describe.each([
    {
      path: 'cancelRun()',
      cancel: (runId: string) => cancelRun(runs.world, runId),
    },
    {
      path: 'cancelRuns() (the bulk cancel of the CLI and the web UI)',
      cancel: async (runId: string) => {
        const result = await cancelRuns(runs.world, [runId]);
        expect(result.summary.cancelled).toBe(1);
      },
    },
    {
      path: 'getRun(id).cancel()',
      cancel: (runId: string) => getRun(runId).cancel(),
    },
  ])('B is cancelled through $path', ({ cancel }) => {
    it('while its abandoned call is queued: the place is dropped, and the release of A goes straight to C', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits('queued');
      const clock = Date.now();

      await cancel(bRunId);
      expect(await statusOf(bRunId)).toBe('cancelled');
      releaseA();
      await wrote('C', 'run_completed');

      expect(seen('B', 'run_cancelled')[0]?.handoffs).toEqual([]);
      expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['C']);
      expect(Date.now()).toBe(clock);
    }, 30_000);

    it('while its abandoned call is granted and unclaimed: the cancel hands the slot to C and the canceller wakes C, with no wait', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits('granted');
      await grantBWithItsWakeLost(releaseA);
      const clock = Date.now();

      await cancel(bRunId);
      await wrote('C', 'run_completed');

      expect(seen('B', 'run_cancelled')[0]?.handoffs).toEqual(['C']);
      expect(seen('C', 'wake').length).toBeGreaterThan(0);
      expect(await statusOf(bRunId)).toBe('cancelled');
      expect(Date.now()).toBe(clock);
    }, 30_000);

    it('after it claimed its abandoned grant and before its release landed: the cancel frees the slot for C with no wait, and the late release is refused and let go', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits('claimed');
      const letTheReleaseThrough =
        await bClaimsAndItsReleaseIsHeldBack(releaseA);
      const clock = Date.now();

      await cancel(bRunId);
      await wrote('C', 'run_completed');
      expect(seen('B', 'run_cancelled')[0]?.handoffs).toEqual(['C']);
      expect(Date.now()).toBe(clock);

      letTheReleaseThrough();
      await wrote('B', 'lock_released:refused');
      await settle();
      expect(await statusOf(bRunId)).toBe('cancelled');
      expect(seen('B', 'run_failed')).toEqual([]);
      expect(seen('C', 'lock_acquired')).toHaveLength(1);
    }, 30_000);
  });

  it('the reverse: C is cancelled while it has the grant B handed it (its wake lost), and D, behind C, has the slot with no wait', async () => {
    const { cRunId, releaseA } = await aHoldsBGaveUpCWaits('reverse');
    await start('D', 'reverse', 'waiter');
    await wrote('D', 'lock_created');
    await settle();
    wakesLostFor.add('C');
    releaseA();
    await wrote('B', 'lock_released');
    await settle();
    expect(seen('B', 'lock_released')[0]?.handoffs).toEqual(['C']);
    expect(seen('C', 'lock_acquired')).toEqual([]);
    const clock = Date.now();

    await cancelRun(runs.world, cRunId);
    await wrote('D', 'run_completed');

    expect(seen('C', 'run_cancelled')[0]?.handoffs).toEqual(['D']);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  it('`deleteDataMany` skips B while it has not finished: its abandoned call stays, and is claimed and released as usual', async () => {
    const { bRunId, releaseA } = await aHoldsBGaveUpCWaits('delete-data');
    const deleted = await runs.world.runs.deleteDataMany?.({
      runIds: [bRunId],
    });
    expect(deleted?.results[0]?.outcome).toBe('skipped');
    const clock = Date.now();

    releaseA();
    await wrote('C', 'run_completed');

    expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B']);
    expect(seen('B', 'lock_released')[0]?.handoffs).toEqual(['C']);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  // The Local World has no tick: only a waiter's own timer looks at a quiet
  // key. C queued right behind the head, so that timer is a near-head
  // backstop (65s) after it asked.
  it('characterization (pre-existing): B is ended by a writer that wakes nobody (a direct World write): the slot is handed to C in that write, and C claims it only at its own backstop timer', async () => {
    const { bRunId, releaseA } = await aHoldsBGaveUpCWaits('no-wake');
    await grantBWithItsWakeLost(releaseA);

    expect(await runs.cancelWithNoWake(bRunId)).toEqual(['C']);
    await settle();
    expect(seen('C', 'lock_acquired')).toEqual([]);

    const waited = await advanceUntil(
      () => seen('C', 'lock_acquired').length > 0,
      10 * 60_000
    );
    expect(waited).toBeGreaterThan(LOCK_GRANT_GRACE_MS);
    expect(waited).toBeLessThanOrEqual(LOCK_NEAR_HEAD_BACKSTOP_MS);
  }, 60_000);

  // Nothing closes the calls of a run that never ends: only its end would.
  // An unclaimed grant is kept for the grace (60s) and until its run's last
  // retry time plus 5s, then goes to the back of the queue, with no count
  // of how often. C's own timer (every 65s) falls just short of that the
  // first time, so C needs two looks: about 125s.
  it('characterization (pre-existing): B never runs again and never ends (its deployment gone, say): its stale call is handed the slot on every lap of the queue, and each waiter behind it waits out the grace', async () => {
    const key = 'never-runs-again';
    const { bRunId, releaseA } = await aHoldsBGaveUpCWaits(key);
    dead.add('B');
    releaseA();
    await wrote('A', 'lock_released');
    expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B']);

    const cWaited = await advanceUntil(
      () => seen('C', 'lock_acquired').length > 0,
      10 * 60_000
    );
    expect(cWaited).toBeGreaterThan(LOCK_NEAR_HEAD_BACKSTOP_MS);
    expect(cWaited).toBeLessThanOrEqual(2 * LOCK_NEAR_HEAD_BACKSTOP_MS);
    await wrote('C', 'run_completed');
    await settle();
    // B's call went to the back, and C's release hands it the slot again.
    expect(seen('C', 'lock_released')[0]?.handoffs).toEqual(['B']);
    expect(await statusOf(bRunId)).toBe('running');

    await start('D', key, 'waiter');
    await wrote('D', 'lock_created');
    const dWaited = await advanceUntil(
      () => seen('D', 'lock_acquired').length > 0,
      10 * 60_000
    );
    expect(dWaited).toBeGreaterThanOrEqual(LOCK_GRANT_GRACE_MS);
    expect(dWaited).toBeLessThanOrEqual(LOCK_NEAR_HEAD_BACKSTOP_MS);
    await wrote('D', 'run_completed');
    await settle();
    expect(seen('D', 'lock_released')[0]?.handoffs).toEqual(['B']);
  }, 60_000);

  // The lease here is the shortest there is (1 minute); it is 1h by default
  // and can be 24h.
  it('characterization (pre-existing): B claims its abandoned grant and never runs again before the release: the slot is parked for the whole lease', async () => {
    const key = 'never-releases';
    const lease = { lease: '1m' };
    expect(MIN_LOCK_LEASE_MS).toBe(60_000);
    await start('A', key, 'holder', { ...lease, gate: `${key}:a` });
    await wrote('A', 'lock_acquired');
    const bRunId = await start('B', key, 'gives-up', {
      ...lease,
      after: 'sleep 1h',
    });
    await wrote('B', 'wait_created');
    await advanceUntil(() => seen('B', 'wait_completed').length > 0, 10_000);
    await start('C', key, 'waiter', lease);
    await wrote('C', 'lock_created');
    await settle();

    // B's process is gone from its release write on.
    runs.beforeWrite = (run, eventType) => {
      if (run === 'B' && eventType === 'lock_released') dead.add('B');
    };
    gate(`${key}:a`).open();
    await wrote('B', 'lock_acquired');
    await until(() => dead.has('B'));
    await settle();
    expect(seen('B', 'lock_released')).toEqual([]);

    const waited = await advanceUntil(
      () => seen('C', 'lock_acquired').length > 0,
      10 * 60_000
    );
    expect(waited).toBeGreaterThanOrEqual(MIN_LOCK_LEASE_MS);
    expect(waited).toBeLessThanOrEqual(
      MIN_LOCK_LEASE_MS + LOCK_NEAR_HEAD_BACKSTOP_MS
    );
    expect(await statusOf(bRunId)).toBe('running');
  }, 60_000);
});
