/**
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable"): what a lock call its run gave up on does to the OTHER runs
 * waiting for the key. Several runs share a key on the Local World, with the
 * real runtime, lock store and queue, on both engines and a virtual clock
 * (see `test-support/lock-runs-on-local-world.ts`, which also has the
 * workflow and its roles). `lock-run-end.test.ts` covers the ways the run
 * that gave up can end.
 */
import { LOCK_GRANT_GRACE_MS } from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import {
  gate,
  type LockRunRole,
  lockRunsOnLocalWorld,
  waitingAtGate,
} from '../test-support/lock-runs-on-local-world.js';
import { cancelRun } from './runs.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

describe.each([
  'node',
  'quickjs',
] as const)('review of #6109: abandoned lock calls and the other runs on the Local World (%s)', (engine) => {
  const runs = lockRunsOnLocalWorld(engine);
  const {
    start,
    seen,
    wrote,
    until,
    settle,
    advance,
    advanceUntil,
    statusOf,
    deliveriesOf,
    lockEventsOf,
    wakesLostFor,
    aHoldsBGaveUpCWaits,
  } = runs;

  it('B gave up and sleeps 1h: when A releases, one delivery of B claims and releases, and C has the slot with no wait', async () => {
    const { releaseA } = await aHoldsBGaveUpCWaits('sleeps', {
      after: 'sleep 1h',
    });
    const clock = Date.now();
    const bDeliveries = deliveriesOf('B');
    releaseA();
    await wrote('C', 'run_completed');
    await settle();

    expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B']);
    expect(lockEventsOf('B', 'C')).toEqual([
      'B lock_acquired',
      'B lock_released',
      'C lock_acquired',
      'C lock_released',
    ]);
    expect(seen('B', 'lock_released')[0]?.handoffs).toEqual(['C']);
    expect(deliveriesOf('B') - bDeliveries).toBe(1);
    // No timer was needed: the clock never moved.
    expect(Date.now()).toBe(clock);
    expect(seen('B', 'run_completed')).toEqual([]);
  }, 30_000);

  it('B gave up and is parked on a hook that never comes: B is still woken to claim and release, and C has the slot with no wait', async () => {
    const { releaseA } = await aHoldsBGaveUpCWaits('hook', {
      after: 'hook',
      token: `lock-multirun-${engine}`,
    });
    await wrote('B', 'hook_created');
    const clock = Date.now();
    releaseA();
    await wrote('C', 'run_completed');
    await settle();

    expect(lockEventsOf('B', 'C')).toEqual([
      'B lock_acquired',
      'B lock_released',
      'C lock_acquired',
      'C lock_released',
    ]);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  describe.each([
    { ending: 'completes', after: 'sleep 10s', status: 'completed' },
    { ending: 'fails', after: 'sleep 10s and fail', status: 'failed' },
    { ending: 'is cancelled', after: 'sleep 1h', status: 'cancelled' },
  ])('B gave up and $ending', ({ after, status }) => {
    /** Ends B: cancels it, or lets its 10s sleep pass. */
    async function endB(bRunId: string) {
      if (status === 'cancelled') await cancelRun(runs.world, bRunId);
      else await advance(10_000);
      await until(async () => (await statusOf(bRunId)) === status);
      await settle();
    }

    it('before the grant: the release of A goes straight to C', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits(
        `before-${status}`,
        { after }
      );
      await endB(bRunId);
      releaseA();
      await wrote('C', 'run_completed');

      expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['C']);
      expect(seen('B', 'lock_acquired')).toEqual([]);
    }, 30_000);

    it('while its call is granted and unclaimed (the wake lost): C has the slot as soon as B ends, with no grace', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits(
        `during-${status}`,
        { after }
      );
      wakesLostFor.add('B');
      releaseA();
      await wrote('A', 'lock_released');
      await settle();
      expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B']);
      expect(seen('B', 'wake:dropped').length).toBeGreaterThan(0);
      expect(seen('C', 'lock_acquired')).toEqual([]);

      const granted = Date.now();
      await endB(bRunId);
      await wrote('C', 'run_completed');
      // At most B's own 10s sleep went by, well inside the grace.
      expect(Date.now() - granted).toBeLessThanOrEqual(10_000);
      expect(Date.now() - granted).toBeLessThan(LOCK_GRANT_GRACE_MS);
    }, 30_000);

    it('after it claimed and released: C has the slot, and B ends as it would have', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits(
        `after-${status}`,
        { after }
      );
      releaseA();
      await wrote('C', 'run_completed');
      await settle();
      await endB(bRunId);

      expect(await statusOf(bRunId)).toBe(status);
      expect(lockEventsOf('B', 'C')).toEqual([
        'B lock_acquired',
        'B lock_released',
        'C lock_acquired',
        'C lock_released',
      ]);
    }, 30_000);
  });

  it('5 stale calls of B ahead of C: one delivery of B clears them all, then C is granted, then the call B waits for', async () => {
    const key = 'five-stale';
    await start('A', key, 'holder', { gate: `${key}:a` });
    await wrote('A', 'lock_acquired');
    await start('B', key, 'retries', { times: 5, gate: `${key}:b` });
    await wrote('B', 'lock_created');
    await advanceUntil(() => seen('B', 'wait_completed').length >= 5, 60_000);
    await until(() => waitingAtGate.has(`${key}:b`));
    expect(seen('B', 'lock_created')).toHaveLength(5);
    await start('C', key, 'waiter');
    await wrote('C', 'lock_created');
    // B's sixth call, the one it waits for, queues behind C.
    gate(`${key}:b`).open();
    await wrote('B', 'lock_created', 6);
    await settle();

    const clock = Date.now();
    const released = runs.log.length;
    gate(`${key}:a`).open();
    await wrote('C', 'lock_acquired');
    const untilCAcquired = runs.log.slice(
      released,
      runs.log.findIndex((e) => e.run === 'C' && e.type === 'lock_acquired')
    );
    await wrote('B', 'run_completed');
    await settle();

    expect(lockEventsOf('B', 'C')).toEqual([
      ...Array.from({ length: 5 }, () => [
        'B lock_acquired',
        'B lock_released',
      ]).flat(),
      'C lock_acquired',
      'C lock_released',
      'B lock_acquired',
      'B lock_released',
    ]);
    expect(
      untilCAcquired.filter((e) => e.run === 'B' && e.type === 'delivery')
    ).toHaveLength(1);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  it('concurrency 2: an abandoned call takes one of two freed slots for one claim and release, and both waiters behind it are granted with no wait', async () => {
    const key = 'two-slots';
    const two = { concurrency: 2 };
    await start('A1', key, 'holder', { ...two, gate: `${key}:a1` });
    await start('A2', key, 'holder', { ...two, gate: `${key}:a2` });
    await wrote('A1', 'lock_acquired');
    await wrote('A2', 'lock_acquired');
    await start('B', key, 'gives-up', { ...two, after: 'sleep 1h' });
    await wrote('B', 'wait_created');
    await advanceUntil(() => seen('B', 'wait_completed').length > 0, 10_000);
    await start('C', key, 'waiter', two);
    await wrote('C', 'lock_created');
    await start('D', key, 'waiter', two);
    await wrote('D', 'lock_created');
    await settle();

    const clock = Date.now();
    gate(`${key}:a1`).open();
    gate(`${key}:a2`).open();
    await wrote('C', 'run_completed');
    await wrote('D', 'run_completed');
    await settle();

    expect(lockEventsOf('B')).toEqual(['B lock_acquired', 'B lock_released']);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  // Calls on one key may ask for different concurrency. That is unusual but
  // allowed: each call is admitted against its own limit, and the line
  // stops at the first head that does not fit under its own. The rule is
  // not new in #6109, and it is what keeps a call with a small limit from
  // being starved by calls with larger ones. What giving up adds is that
  // the head holding up the line can be a call nobody wants any more.
  it('characterization (pre-existing): a stale call that asked for concurrency 1 keeps C from the free second slot while A holds the first, and the release of A grants both at once', async () => {
    const key = 'mixed-concurrency';
    const two = { concurrency: 2 };
    await start('A', key, 'holder', { ...two, gate: `${key}:a` });
    await wrote('A', 'lock_acquired');
    // B wants the key to itself, has to wait for A, and gives up.
    await start('B', key, 'gives-up', { concurrency: 1, after: 'sleep 1h' });
    await wrote('B', 'wait_created');
    await advanceUntil(() => seen('B', 'wait_completed').length > 0, 10_000);
    // One of the two slots is free, and C asks for one of two.
    await start('C', key, 'waiter', two);
    await wrote('C', 'lock_created');
    await settle();
    expect(seen('C', 'lock_acquired')).toEqual([]);

    // C asks again at its backstop, more than once, and is refused each
    // time: the line stops at B's call for as long as A holds.
    await advanceUntil(
      () => seen('C', 'lock_acquired:refused').length >= 2,
      10 * 60_000
    );
    expect(seen('C', 'lock_acquired')).toEqual([]);
    expect(seen('B', 'lock_acquired')).toEqual([]);

    const clock = Date.now();
    gate(`${key}:a`).open();
    await wrote('C', 'run_completed');
    await wrote('B', 'lock_released');
    await settle();

    // One write frees the head and the waiter behind it: C does not wait
    // for B to claim its stale call and give it back.
    expect(seen('A', 'lock_released')[0]?.handoffs).toEqual(['B', 'C']);
    expect(lockEventsOf('B')).toEqual(['B lock_acquired', 'B lock_released']);
    expect(lockEventsOf('C')).toEqual(['C lock_acquired', 'C lock_released']);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  it('B holds the key and gave up on a second call for it: its release hands the slot to its own stale call, which the same delivery releases, and C is granted', async () => {
    const key = 'self-handoff';
    await start('B', key, 'holds-and-gives-up', { gate: `${key}:b` });
    await wrote('B', 'lock_acquired');
    await wrote('B', 'wait_created');
    await advanceUntil(() => waitingAtGate.has(`${key}:b`), 10_000);
    await start('C', key, 'waiter');
    await wrote('C', 'lock_created');
    await settle();

    const clock = Date.now();
    const bDeliveries = deliveriesOf('B');
    const bWakes = seen('B', 'wake').length;
    gate(`${key}:b`).open();
    await wrote('C', 'run_completed');

    // The delivery that was running B's step did all of it.
    expect(deliveriesOf('B') - bDeliveries).toBe(0);
    expect(seen('B', 'wake').length - bWakes).toBe(0);
    expect(seen('B', 'lock_released').map((e) => e.handoffs)).toEqual([
      ['B'],
      ['C'],
    ]);
    expect(lockEventsOf('B', 'C')).toEqual([
      'B lock_acquired',
      'B lock_released',
      'B lock_acquired',
      'B lock_released',
      'C lock_acquired',
      'C lock_released',
    ]);
    expect(Date.now()).toBe(clock);
  }, 30_000);

  describe('the lease of the abandoned grant runs out between its claim and its release', () => {
    it('the release commits `released: false, leaseExpired: true`, B goes on, and C is granted', async () => {
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits('lease', {
        after: 'sleep 10s',
        lease: '1m',
      });
      let moved = false;
      runs.beforeWrite = (run, eventType) => {
        if (run !== 'B' || eventType !== 'lock_released' || moved) return;
        moved = true;
        vi.setSystemTime(Date.now() + 61_000);
      };
      releaseA();
      await wrote('B', 'lock_released');
      await wrote('C', 'run_completed');
      await advanceUntil(() => seen('B', 'run_completed').length > 0, 60_000);

      expect(seen('B', 'lock_released')[0]?.data).toMatchObject({
        released: false,
        leaseExpired: true,
      });
      expect(await statusOf(bRunId)).toBe('completed');
      expect(seen('C', 'lock_acquired')).toHaveLength(1);
    }, 30_000);

    it('and another run’s write has already closed the slot and handed it on: the release still commits, and B goes on', async () => {
      const key = 'lease-closed';
      const { bRunId, releaseA } = await aHoldsBGaveUpCWaits(key, {
        after: 'sleep 10s',
        lease: '1m',
      });
      let moved = false;
      runs.beforeWrite = async (run, eventType) => {
        if (run !== 'B' || eventType !== 'lock_released' || moved) return;
        moved = true;
        vi.setSystemTime(Date.now() + 61_000);
        // D's call is a write on the key: it closes B's slot as expired and
        // hands it to C before B's release lands.
        await start('D', key, 'waiter');
        await wrote('D', 'lock_created');
      };
      releaseA();
      await wrote('B', 'lock_released');
      await wrote('C', 'run_completed');
      await wrote('D', 'run_completed');
      await advanceUntil(() => seen('B', 'run_completed').length > 0, 60_000);

      expect(seen('B', 'lock_released')[0]?.data).toMatchObject({
        released: false,
        leaseExpired: true,
      });
      expect(await statusOf(bRunId)).toBe('completed');
    }, 30_000);
  });

  it('to the other runs, `await using` on the call is the same as the `acquiring.then((late) => late.release())` the docs had before', async () => {
    const queueEntries = ['delivery', 'wake', 'wake:dropped'];
    /** The writes of each run in order, and its wakes and deliveries. */
    const observe = async (key: string, bRole: LockRunRole) => {
      runs.forget();
      const { releaseA } = await aHoldsBGaveUpCWaits(
        key,
        { after: 'sleep 1h' },
        bRole
      );
      releaseA();
      await wrote('C', 'run_completed');
      await settle();
      return ['A', 'B', 'C'].map((run) => ({
        run,
        writes: runs.log
          .filter((e) => e.run === run && !queueEntries.includes(e.type))
          .map((e) => [e.type, ...e.handoffs.map((to) => `handed to ${to}`)]),
        wakes: seen(run, 'wake').length,
        deliveries: deliveriesOf(run),
      }));
    };
    const disposed = await observe('compare-disposed', 'gives-up');
    const workaround = await observe('compare-workaround', 'old-workaround');

    expect(disposed[1]?.writes).toContainEqual([
      'lock_released',
      'handed to C',
    ]);
    expect(disposed).toEqual(workaround);
  }, 30_000);
});
