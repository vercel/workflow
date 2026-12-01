import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowSuspension } from './global.js';
import {
  scheduleWorkflowSuspension,
  type WorkflowOrchestratorContext,
} from './private.js';

/** The fields `scheduleWorkflowSuspension` reads, on a context it can use. */
function context(): WorkflowOrchestratorContext & {
  onWorkflowError: ReturnType<typeof vi.fn>;
} {
  return {
    suspensionGeneration: 0,
    pendingDeliveries: 0,
    pendingDeliveryBarriers: new Map(),
    promiseQueue: Promise.resolve(),
    invocationsQueue: new Map(),
    globalThis,
    onWorkflowError: vi.fn(),
  } as unknown as WorkflowOrchestratorContext & {
    onWorkflowError: ReturnType<typeof vi.fn>;
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
afterEach(() => {
  vi.restoreAllMocks();
});

describe('scheduleWorkflowSuspension', () => {
  it('runs one idle poll for every signal of a generation', async () => {
    const ctx = context();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const signals = 50;
    for (let i = 0; i < signals; i++) scheduleWorkflowSuspension(ctx);
    expect(timers).toHaveBeenCalledTimes(1);
    timers.mockRestore();
    await vi.waitFor(() => expect(ctx.onWorkflowError).toHaveBeenCalled());
    await tick();
    expect(ctx.onWorkflowError).toHaveBeenCalledTimes(1);
    expect(ctx.onWorkflowError.mock.calls[0]?.[0]).toBeInstanceOf(
      WorkflowSuspension
    );
  });

  it('starts a new poll once the previous one raised its suspension', async () => {
    const ctx = context();
    scheduleWorkflowSuspension(ctx);
    await vi.waitFor(() =>
      expect(ctx.onWorkflowError).toHaveBeenCalledTimes(1)
    );
    // Same generation (nothing accepted the suspension): a later signal is
    // raised again, as it was before polls were shared.
    scheduleWorkflowSuspension(ctx);
    await vi.waitFor(() =>
      expect(ctx.onWorkflowError).toHaveBeenCalledTimes(2)
    );
  });

  it('ends the poll of a past generation without waiting for idle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const ctx = context();
      // Not idle: a delivery is in flight. Signals share one pending poll.
      ctx.pendingDeliveries = 1;
      for (let i = 0; i < 50; i++) scheduleWorkflowSuspension(ctx);
      expect(timers).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      vi.runOnlyPendingTimers();
      await ctx.promiseQueue;
      expect(timers).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      expect(ctx.onWorkflowError).not.toHaveBeenCalled();

      ctx.suspensionGeneration++;
      // The next poll observes the new generation and ends, even though the
      // delivery is still in flight. It schedules no replacement timer.
      vi.runOnlyPendingTimers();
      await ctx.promiseQueue;
      expect(ctx.suspensionPollGeneration).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(20);
      expect(timers).toHaveBeenCalledTimes(2);
      expect(ctx.onWorkflowError).not.toHaveBeenCalled();

      // The new generation's signal gets its own poll and raises once idle.
      scheduleWorkflowSuspension(ctx);
      expect(vi.getTimerCount()).toBe(1);
      ctx.pendingDeliveries = 0;
      vi.runOnlyPendingTimers();
      expect(ctx.onWorkflowError).toHaveBeenCalledTimes(1);
      expect(ctx.onWorkflowError.mock.calls[0]?.[0]).toBeInstanceOf(
        WorkflowSuspension
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
    }
  });
});
