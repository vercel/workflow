import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abandonedDeliveryCheck,
  DeliveryWatch,
  ensureDeliveryWatchStorage,
  MAX_DELIVERY_WATCH_TIMER_MS,
} from './delivery-watch.js';

const LIMIT_MS = 1_000;

function watchOf(options: {
  limitMs?: number;
  parent?: DeliveryWatch;
  marginOverInnerMs?: number;
}) {
  const onExpire = vi.fn((expired: DeliveryWatch) => expired.abort('expired'));
  const watch = new DeliveryWatch({
    limitMs: options.limitMs ?? LIMIT_MS,
    parent: options.parent,
    marginOverInnerMs: options.marginOverInnerMs,
    onExpire,
  });
  return { watch, onExpire };
}

describe('DeliveryWatch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('inactivity', () => {
    it('counts from zero again whenever a tracked operation succeeds', async () => {
      const { watch, onExpire } = watchOf({});
      // 60 limits of SDK time in all, never one limit without progress.
      for (let i = 0; i < 100; i++) {
        const settle = watch.track('world.events.create');
        await vi.advanceTimersByTimeAsync(LIMIT_MS * 0.6);
        settle();
        expect(watch.elapsed()).toBe(0);
      }
      expect(onExpire).not.toHaveBeenCalled();

      // Then nothing completes for a whole limit.
      await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
      expect(onExpire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });

    it('does not take a failed operation for progress', async () => {
      const { watch, onExpire } = watchOf({});
      // A retry loop against a backend that is down: every attempt fails.
      for (let i = 0; i < 4; i++) {
        const settle = watch.track('world.events.create');
        await vi.advanceTimersByTimeAsync(LIMIT_MS / 4 - 1);
        settle(false);
      }
      expect(onExpire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });

    it('expires on an operation that never settles, whatever settled before it', async () => {
      const { watch, onExpire } = watchOf({});
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      watch.track('world.runs.get')();
      watch.track('world.events.list');
      await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
      expect(onExpire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });

    it('counts progress once per operation, and none after the watch stopped', async () => {
      const { watch, onExpire } = watchOf({});
      const settle = watch.track('world.events.create');
      settle();
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      // A second call of the same settle function is not a second progress.
      settle();
      expect(watch.elapsed()).toBe(LIMIT_MS / 2);
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });

    it('keeps paused time out of the count, and progress made while paused still resets it', async () => {
      const { watch, onExpire } = watchOf({});
      await vi.advanceTimersByTimeAsync(LIMIT_MS / 2);
      const resume = watch.pause('step-body');
      const settle = watch.track('stream.write');
      await vi.advanceTimersByTimeAsync(LIMIT_MS * 10);
      settle();
      resume();
      expect(watch.elapsed()).toBe(0);
      await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
      expect(onExpire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });

    it("resets the enclosing guard with the runtime's watch", async () => {
      const guard = watchOf({ limitMs: LIMIT_MS, marginOverInnerMs: 500 });
      const inner = watchOf({ parent: guard.watch });
      for (let i = 0; i < 10; i++) {
        const settle = inner.watch.track('world.events.create');
        await vi.advanceTimersByTimeAsync(LIMIT_MS * 0.9);
        settle();
      }
      expect(inner.onExpire).not.toHaveBeenCalled();
      expect(guard.onExpire).not.toHaveBeenCalled();
      expect(guard.watch.elapsed()).toBe(0);
    });
  });

  describe('a limit longer than a timer can wait', () => {
    it('never arms a timer past the maximum delay', async () => {
      const armed = vi.spyOn(globalThis, 'setTimeout');
      const { onExpire } = watchOf({ limitMs: 9_999_999_999 });
      await vi.advanceTimersByTimeAsync(60_000);
      // `setTimeout` runs a longer delay after 1ms: armed as asked, the
      // watch re-armed every millisecond.
      expect(armed).toHaveBeenCalledTimes(1);
      for (const [, delay] of armed.mock.calls) {
        expect(delay).toBeLessThanOrEqual(MAX_DELIVERY_WATCH_TIMER_MS);
      }
      expect(onExpire).not.toHaveBeenCalled();
    });

    it('still expires at its limit, over more than one timer', async () => {
      const { onExpire } = watchOf({
        limitMs: MAX_DELIVERY_WATCH_TIMER_MS + LIMIT_MS,
      });
      await vi.advanceTimersByTimeAsync(MAX_DELIVERY_WATCH_TIMER_MS);
      expect(onExpire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect(onExpire).toHaveBeenCalledTimes(1);
    });
  });

  describe('abandonedDeliveryCheck', () => {
    it('is about the delivery it was taken in, wherever it is called from', () => {
      ensureDeliveryWatchStorage(() => new AsyncLocalStorage<DeliveryWatch>());
      const abandoned = watchOf({}).watch;
      const live = watchOf({}).watch;
      const ofAbandoned = abandoned.run(() => abandonedDeliveryCheck());
      const ofLive = live.run(() => abandonedDeliveryCheck());
      const ofNone = abandonedDeliveryCheck();

      expect(() => ofAbandoned()).not.toThrow();
      abandoned.abort('stalled');

      // Called from the live delivery's context, and from none.
      expect(() => live.run(() => ofAbandoned())).toThrow('stalled');
      expect(() => ofAbandoned()).toThrow('stalled');
      // Called from the abandoned delivery's context.
      expect(() => abandoned.run(() => ofLive())).not.toThrow();
      expect(() => abandoned.run(() => ofNone())).not.toThrow();
      // A delivery that settled is not one that was abandoned.
      live.stop();
      expect(() => ofLive()).not.toThrow();
    });
  });
});
