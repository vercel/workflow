import {
  FatalError,
  HookConflictError,
  HookForceClaimedError,
  ReplayDivergenceError,
  WorkflowRuntimeError,
} from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import type { Event } from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import {
  aliasSerializationClass,
  RUN_CLASS_ID,
} from '../class-serialization.js';
import { EventsConsumer } from '../events-consumer.js';
import { WorkflowSuspension } from '../global.js';
import {
  registerDeliveryBarrier,
  type WorkflowOrchestratorContext,
} from '../private.js';
import { ReplayPayloadCache } from '../replay-payload-cache.js';
import { Run } from '../runtime/run.js';
import { createSeededNanoid } from '../seeded-nanoid.js';
import { dehydrateStepReturnValue } from '../serialization.js';
import { createContext } from '../vm/index.js';
import { createWebhook } from './create-hook.js';
import { createCreateHook } from './hook.js';

// Helper to setup context to simulate a workflow run
function setupWorkflowContext(events: Event[]): WorkflowOrchestratorContext {
  const context = createContext({
    seed: 'test',
    fixedTimestamp: 1753481739458,
  });
  // In real workflow bundles the workflow-mode create-hook module aliases
  // the bundle's compiled Run class in the serialization class registry;
  // mirror that here so `hook.getConflict()` can construct the
  // conflicting run through the registry.
  aliasSerializationClass(RUN_CLASS_ID, Run, context.globalThis);
  const ulid = monotonicFactory(() => context.globalThis.Math.random());
  const workflowStartedAt = context.globalThis.Date.now();
  return {
    runId: 'wrun_test',
    encryptionKey: undefined,
    worldCapabilities: { hookRetention: { active: true } },
    replayPayloadCache: new ReplayPayloadCache(undefined),
    globalThis: context.globalThis,
    eventsConsumer: new EventsConsumer(events, {
      // Fake context: no deliveries are modeled, so the gate is a no-op here.
      isDeliveryIdle: () => true,
      onUnconsumedEvent: () => {},
      getPromiseQueue: () => Promise.resolve(),
    }),
    invocationsQueue: new Map(),
    generateUlid: () => ulid(workflowStartedAt),
    generateNanoid: createSeededNanoid(() => context.globalThis.Math.random()),
    onWorkflowError: vi.fn(),
    promiseQueue: Promise.resolve(),
    pendingDeliveries: 0,
    suspensionGeneration: 0,
  };
}

/**
 * Let the idle poll behind `scheduleWhenIdle` make progress. Each poll is one
 * `setTimeout(0)` turn (plus a `promiseQueue` hop while a delivery is held),
 * so a handful of explicit macrotask turns covers arming, re-polling against
 * a held delivery, and firing once it is released, without a wall-clock wait.
 */
async function settleTimers(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('createCreateHook', () => {
  it('should resolve with payload when hook_received event is received', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'hello' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
    ]);
    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });
    const result = await hook;
    expect(result).toEqual({ message: 'hello' });
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
  });

  it('should settle concurrent awaits with the same pending payload', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'hello' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
    ]);
    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });
    const results = await Promise.all([hook.then((v) => v), hook]);
    expect(results).toEqual([{ message: 'hello' }, { message: 'hello' }]);
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
  });

  it('should reject every await sharing a pending payload that fails to hydrate', async () => {
    const serialization = await import('../serialization.js');
    const hydrateError = new Error('hydrate failed');
    const hydrateSpy = vi
      .spyOn(serialization, 'hydrateStepReturnValue')
      .mockRejectedValueOnce(hydrateError);
    try {
      const ops: Promise<any>[] = [];
      const ctx = setupWorkflowContext([
        {
          eventId: 'evnt_0',
          runId: 'wrun_123',
          eventType: 'hook_received',
          correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
          eventData: {
            token: 'test-token',
            payload: await dehydrateStepReturnValue(
              { message: 'hello' },
              'wrun_test',
              undefined,
              ops
            ),
          },
          createdAt: new Date(),
        },
      ]);
      const createHook = createCreateHook(ctx);
      const hook = createHook({ token: 'test-token' });
      const results = await Promise.allSettled([hook.then((v) => v), hook]);
      expect(results).toEqual([
        { status: 'rejected', reason: hydrateError },
        { status: 'rejected', reason: hydrateError },
      ]);
      expect(hydrateSpy).toHaveBeenCalledTimes(1);
      expect(ctx.onWorkflowError).not.toHaveBeenCalled();
    } finally {
      hydrateSpy.mockRestore();
    }
  });

  // Which payload a concurrent await receives depends on whether the replay
  // consumed it before the await was made, so concurrent awaits of one hook
  // are unspecified in the docs. This pins the buffered side: each await
  // claims its own buffered payload.
  it('should give concurrent awaits successive payloads that were already buffered', async () => {
    const ops: Promise<any>[] = [];
    const received = async (eventId: string, message: string) => ({
      eventId,
      runId: 'wrun_123',
      eventType: 'hook_received' as const,
      correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
      eventData: {
        token: 'test-token',
        payload: await dehydrateStepReturnValue(
          { message },
          'wrun_test',
          undefined,
          ops
        ),
      },
      createdAt: new Date(),
    });
    const ctx = setupWorkflowContext([
      await received('evnt_0', 'first'),
      await received('evnt_1', 'second'),
    ]);
    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });
    // Let the replay walk buffer both payloads before anything awaits.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const results = await Promise.all([hook.then((v) => v), hook]);
    expect(results).toEqual([{ message: 'first' }, { message: 'second' }]);
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
  });

  it('should invoke workflow error handler when hook_created token mismatches the hook', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'wrong-token',
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    createHook({ token: 'expected-token' });

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(ReplayDivergenceError);
    expect(workflowError?.message).toContain('hook_created');
    expect(workflowError?.message).toContain('wrong-token');
    expect(workflowError?.message).toContain('expected-token');
  });

  it('should invoke workflow error handler when hook_received token mismatches the hook', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'wrong-token',
          payload: await dehydrateStepReturnValue(
            { message: 'hello' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'expected-token' });
    void hook.then((v) => v);

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(ReplayDivergenceError);
    expect(workflowError?.message).toContain('hook_received');
    expect(workflowError?.message).toContain('wrong-token');
    expect(workflowError?.message).toContain('expected-token');
  });

  it('should invoke workflow error handler when hook_disposed token mismatches the hook', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_disposed',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'wrong-token',
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    createHook({ token: 'expected-token' });

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(ReplayDivergenceError);
    expect(workflowError?.message).toContain('hook_disposed');
    expect(workflowError?.message).toContain('wrong-token');
    expect(workflowError?.message).toContain('expected-token');
  });

  it('should invoke workflow error handler when hook_conflict token mismatches the hook', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'wrong-token',
          conflictingRunId: 'wrun_conflicting',
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    createHook({ token: 'expected-token' });

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(ReplayDivergenceError);
    expect(workflowError?.message).toContain('hook_conflict');
    expect(workflowError?.message).toContain('wrong-token');
    expect(workflowError?.message).toContain('expected-token');
  });

  it('should throw WorkflowSuspension when no events are available', async () => {
    const ctx = setupWorkflowContext([]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    // Start awaiting the hook - it will process events asynchronously
    const _hookPromise = hook.then((v) => v);

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(WorkflowSuspension);
  });

  it('should invoke workflow error handler with ReplayDivergenceError for unexpected event type', async () => {
    // Simulate a corrupted event log where a hook receives an unexpected event type
    // (e.g., a step_completed event when expecting hook_created/hook_received/hook_disposed)
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'step_completed', // Wrong event type for a hook!
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          stepName: 'unexpectedStep',
          result: ['test'],
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    // Start awaiting the hook - it will process events asynchronously
    const _hookPromise = hook.then((v) => v);

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(ReplayDivergenceError);
    expect(workflowError?.message).toContain('Unexpected event type for hook');
    expect(workflowError?.message).toContain('hook_01K11TFZ62YS0YYFDQ3E8B9YCV');
    expect(workflowError?.message).toContain('step_completed');
  });

  it('should consume hook_created event and mark hasCreatedEvent on queue item', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_1',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { data: 'test' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });

    // After creating the hook, it should be in the queue
    expect(ctx.invocationsQueue.size).toBe(1);

    const result = await hook;

    // After hook_created is processed, the hook should remain in the queue with hasCreatedEvent flag
    expect(ctx.invocationsQueue.size).toBe(1);
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    expect(queueItem?.hasCreatedEvent).toBe(true);
    expect(result).toEqual({ data: 'test' });
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
  });

  it('should resolve getConflict with null when hook_created event is received', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {},
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    await expect(hook.getConflict()).resolves.toBeNull();

    expect(ctx.invocationsQueue.size).toBe(1);
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    expect(queueItem?.hasCreatedEvent).toBe(true);
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
  });

  it('should suspend when getConflict is awaited before hook creation is recorded', async () => {
    const ctx = setupWorkflowContext([]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    void (async () => {
      await hook.getConflict();
    })();

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(WorkflowSuspension);
    if (WorkflowSuspension.is(workflowError)) {
      expect(workflowError.hookCount).toBe(1);
      expect(workflowError.items[0]).toMatchObject({
        type: 'hook',
        hasConflictAwaiter: true,
      });
    }
  });

  describe.each([
    false,
    true,
  ])('pending registration awaiter: %s', (pending) => {
    it.each([
      {
        outcome: 'created',
        registration: {
          eventType: 'hook_created',
          eventData: { token: 'config' },
        },
        expected: null,
      },
      {
        outcome: 'conflict',
        registration: {
          eventType: 'hook_conflict',
          eventData: {
            token: 'config',
            conflictingRunId: 'wrun_conflicting_owner',
          },
        },
        expected: expect.any(Run),
      },
      {
        outcome: 'legacy conflict',
        registration: {
          eventType: 'hook_conflict',
          eventData: { token: 'config' },
        },
        expected: expect.any(HookConflictError),
      },
    ] as const)('orders late $outcome awaits behind the registration delivery', async ({
      registration,
      expected,
    }) => {
      const ctx = setupWorkflowContext([
        {
          ...registration,
          eventId: 'evnt_0',
          runId: 'wrun_test',
          correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
          createdAt: new Date(),
        },
      ]);
      ctx.pendingDeliveryBarriers = new Map();
      // Hold an earlier delivery after the serial queue has drained. This
      // is the window in which hasCreated/hasConflict is already true but
      // the registration acknowledgement cannot yet reach workflow code.
      const earlier = registerDeliveryBarrier(ctx, -1, 'step', {
        deliveredAt: 0,
      });
      const hook = createCreateHook(ctx)({ token: 'config' });
      const settled: unknown[] = [];
      const observe = (promise: Promise<unknown>) =>
        promise.then(
          (value) => {
            settled.push(value);
          },
          (error) => {
            settled.push(error);
          }
        );
      const observations: Promise<void>[] = [];
      if (pending) observations.push(observe(hook.getConflict()));
      try {
        await settleTimers();
        expect(ctx.eventsConsumer.eventIndex).toBe(1);
        observations.push(observe(hook.getConflict()));
        if (registration.eventType === 'hook_conflict') {
          observations.push(observe(hook.then((value) => value)));
        }
        await settleTimers();
        expect(settled).toEqual([]);
      } finally {
        earlier.markDelivered();
      }
      await Promise.all(observations);
      const registrationCount = pending ? 2 : 1;
      const expectedSettlements = Array.from(
        { length: registrationCount },
        () => expected
      );
      if (registration.eventType === 'hook_conflict')
        expectedSettlements.push(expect.any(HookConflictError));
      expect(settled).toEqual(expectedSettlements);
      expect(ctx.pendingDeliveryBarriers.size).toBe(0);
      expect(ctx.onWorkflowError).not.toHaveBeenCalled();
    });
  });

  // The hook consumer's suspension signal carries the generation guard (see
  // `scheduleWorkflowSuspension`), which is what lets the runtime resume a
  // retained VM over the `hook_created` (or `hook_conflict`) it just committed
  // instead of re-invoking. Without it, a signal armed at the boundary the
  // resume moved past would raise a suspension the workflow never reached —
  // carrying none of the work the resume kicked off, leaving the run dormant.
  it('drops a suspension signal armed for a boundary the run has moved past', async () => {
    const ctx = setupWorkflowContext([]);
    const errors: Error[] = [];
    ctx.onWorkflowError = (error) => {
      errors.push(error);
    };
    // Hold the idle gate so the signal is armed but cannot fire yet — the
    // window a resume lands in.
    ctx.pendingDeliveries = 1;

    const hook = createCreateHook(ctx)({ token: 'stale-signal' });
    void hook.getConflict();
    await settleTimers();
    expect(errors).toHaveLength(0);

    // What the runtime does when it resumes the parked VM.
    ctx.suspensionGeneration++;
    ctx.pendingDeliveries = 0;
    await settleTimers();

    expect(errors).toHaveLength(0);
  });

  it('still signals when the run has not moved past the boundary', async () => {
    // The control for the test above: the same held-then-released signal
    // reaches the runtime when the generation has not moved, so the guard
    // cannot be swallowing signals that are still wanted.
    const ctx = setupWorkflowContext([]);
    const errors: Error[] = [];
    ctx.onWorkflowError = (error) => {
      errors.push(error);
    };
    ctx.pendingDeliveries = 1;

    const hook = createCreateHook(ctx)({ token: 'live-signal' });
    void hook.getConflict();
    await settleTimers();
    expect(errors).toHaveLength(0);

    ctx.pendingDeliveries = 0;
    await settleTimers();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(WorkflowSuspension);
  });

  it('should resolve getConflict with the conflicting run when hook_conflict event is received', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'my-conflicting-token',
          conflictingRunId: 'wrun_conflicting_owner',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'my-conflicting-token' });

    const conflict = await hook.getConflict();
    expect(conflict).toBeInstanceOf(Run);
    expect(conflict?.runId).toBe('wrun_conflicting_owner');

    // Repeated awaits observe the same conflicting run instance
    await expect(hook.getConflict()).resolves.toBe(conflict);

    // Awaiting the hook payload itself still rejects with HookConflictError
    await expect(hook.then((v) => v)).rejects.toThrow(HookConflictError);
  });

  it('should reject getConflict with HookConflictError when the conflict event lacks conflictingRunId', async () => {
    // Simulates a hook_conflict event persisted by an old world that did
    // not record the owning run's ID. getConflict must never resolve with
    // a value that doesn't honor the Run contract, so it rejects instead.
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'my-conflicting-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'my-conflicting-token' });

    await expect(hook.getConflict()).rejects.toThrow(HookConflictError);
    // The fast-path for late awaits rejects the same way
    await expect(hook.getConflict()).rejects.toThrow(HookConflictError);
  });

  it('should not consume payloads when getConflict resolves', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {},
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_1',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          payload: await dehydrateStepReturnValue(
            { data: 'after-ready' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook<{ data: string }>();

    await expect(hook.getConflict()).resolves.toBeNull();
    await expect(hook).resolves.toEqual({ data: 'after-ready' });
  });

  it('should finish processing when hook_disposed event is received', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_disposed',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const _hook = createHook({ token: 'test-token' });

    // Wait for event processing (hook_disposed removes from invocationsQueue)
    await vi.waitFor(() => {
      expect(ctx.invocationsQueue.size).toBe(0);
    });

    // The hook consumer should have finished (returned EventConsumerResult.Finished)
    // and should not have called onWorkflowError with a RuntimeError
    const calls = (ctx.onWorkflowError as ReturnType<typeof vi.fn>).mock.calls;
    const runtimeErrors = calls.filter(
      ([err]) => err instanceof WorkflowRuntimeError
    );
    expect(runtimeErrors).toHaveLength(0);
  });

  it('should handle multiple hook_received events with iterator', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_1',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'first' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_2',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'second' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_3',
        runId: 'wrun_123',
        eventType: 'hook_disposed',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook<{ message: string }>({ token: 'test-token' });

    const payloads: { message: string }[] = [];
    for await (const payload of hook) {
      payloads.push(payload);
      if (payloads.length >= 2) break;
    }

    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toEqual({ message: 'first' });
    expect(payloads[1]).toEqual({ message: 'second' });
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
  });

  it('should include token in error message for unexpected event type', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'step_completed', // Wrong event type
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          stepName: 'unexpectedStep',
          result: ['test'],
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    // Create hook with a specific token
    const hook = createHook({ token: 'my-custom-token' });

    // Start awaiting the hook
    const _hookPromise = hook.then((v) => v);

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(ReplayDivergenceError);
    expect(workflowError?.message).toContain('my-custom-token');
  });

  it('should reject with HookConflictError when hook_conflict event is received', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'my-conflicting-token',
          conflictingRunId: 'wrun_conflicting',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'my-conflicting-token' });

    let error: unknown;
    try {
      await hook;
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(HookConflictError);
    expect((error as HookConflictError).message).toContain('already in use');
    expect((error as HookConflictError).token).toBe('my-conflicting-token');
    expect((error as HookConflictError).conflictingRunId).toBe(
      'wrun_conflicting'
    );
  });

  it('should reject multiple awaits when hook_conflict event is received (iterator case)', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'my-conflicting-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'my-conflicting-token' });

    // First await should reject
    await expect(hook).rejects.toThrow(HookConflictError);

    // Subsequent awaits should also reject (simulating iterator pattern)
    await expect(hook).rejects.toThrow(HookConflictError);
    await expect(hook).rejects.toThrow(HookConflictError);
  });

  it('should be no-op on replay when hook_disposed is in event log', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_1',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { data: 'test' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_2',
        runId: 'wrun_123',
        eventType: 'hook_disposed',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook<{ data: string }>({ token: 'test-token' });

    const result = await hook;
    expect(result).toEqual({ data: 'test' });

    // Dispose on replay — should be a no-op (item already removed from queue)
    hook.dispose();

    // hook_disposed is a terminal event, so the item should be removed from the queue
    expect(ctx.invocationsQueue.size).toBe(0);

    // Calling dispose again should also be safe (idempotent)
    hook.dispose();
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('should set disposed flag on queue item on first invocation', async () => {
    const ctx = setupWorkflowContext([]);

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    // Dispose before any events — should set disposed flag on queue item
    hook.dispose();

    expect(ctx.invocationsQueue.size).toBe(1);
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.disposed).toBe(true);
    }
  });

  it('should be idempotent when dispose is called multiple times', async () => {
    const ctx = setupWorkflowContext([]);

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    hook.dispose();
    hook.dispose();
    hook.dispose();

    // Queue should still have exactly one item
    expect(ctx.invocationsQueue.size).toBe(1);
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.disposed).toBe(true);
    }
  });

  it('should set disposed flag after hook_created replay but before hook_disposed replay', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    let _workflowError: Error | undefined;
    ctx.onWorkflowError = (err) => {
      _workflowError = err;
    };

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });

    // Wait for events to process (hook_created sets hasCreatedEvent on queue item)
    await vi.waitFor(() => {
      const item = ctx.invocationsQueue.get('hook_01K11TFZ62YS0YYFDQ3E8B9YCV');
      expect(item?.type === 'hook' && item.hasCreatedEvent).toBe(true);
    });

    // Dispose — hook_created was replayed but no hook_disposed in log
    hook.dispose();

    const queueItem = ctx.invocationsQueue.get(
      'hook_01K11TFZ62YS0YYFDQ3E8B9YCV'
    );
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.hasCreatedEvent).toBe(true);
      expect(queueItem.disposed).toBe(true);
    }
  });

  it('should continue yielding buffered payloads despite hook_disposed in event log', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_1',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'first' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_2',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'second' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_3',
        runId: 'wrun_123',
        eventType: 'hook_disposed',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook<{ message: string }>({ token: 'test-token' });

    // The iterator should yield both payloads even though hook_disposed
    // was eagerly processed by the event consumer before the iterator consumed them
    const payloads: { message: string }[] = [];
    for await (const payload of hook) {
      payloads.push(payload);
      // After consuming payloads, dispose to stop the iterator
      if (payloads.length >= 2) {
        hook.dispose();
      }
    }

    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toEqual({ message: 'first' });
    expect(payloads[1]).toEqual({ message: 'second' });

    // hook_disposed is a terminal event, so the item should be removed from the queue
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('should remove hook from invocations queue when hook_conflict event is received', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'my-conflicting-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'my-conflicting-token' });

    // Hook should initially be in the queue
    expect(ctx.invocationsQueue.size).toBe(1);

    // Try to await (will reject)
    try {
      await hook;
    } catch {
      // Expected to throw
    }

    // After processing conflict event, hook should be removed from queue
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('should produce correct WorkflowSuspension when dispose is called after hook_created replay', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    let _workflowError: Error | undefined;
    ctx.onWorkflowError = (err) => {
      _workflowError = err;
    };

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });

    // Wait for events to process (hook_created sets hasCreatedEvent on queue item)
    await vi.waitFor(() => {
      const item = ctx.invocationsQueue.values().next().value;
      expect(item?.type === 'hook' && item.hasCreatedEvent).toBe(true);
    });

    // Dispose after hook_created was replayed
    hook.dispose();

    // Create a suspension from current queue state
    const suspension = new WorkflowSuspension(
      ctx.invocationsQueue,
      ctx.globalThis
    );

    // Should count as a hook disposal, not a new hook creation
    expect(suspension.hookCount).toBe(0);
    expect(suspension.hookDisposedCount).toBe(1);
    expect(suspension.stepCount).toBe(0);

    // The queue item should have hasCreatedEvent=true and disposed=true
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.hasCreatedEvent).toBe(true);
      expect(queueItem.disposed).toBe(true);
    }
  });

  it('should produce correct WorkflowSuspension for dispose before first suspension', async () => {
    // Simulates: createHook() then dispose() with no events in the log (first run)
    const ctx = setupWorkflowContext([]);

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    // Dispose immediately — no events processed yet
    hook.dispose();

    // Create a suspension from current queue state
    const suspension = new WorkflowSuspension(
      ctx.invocationsQueue,
      ctx.globalThis
    );

    // The item has hasCreatedEvent=false, disposed=true
    // It should be counted as a disposal (not an active hook)
    expect(suspension.hookDisposedCount).toBe(1);
    expect(suspension.hookCount).toBe(0);

    // Verify the queue item flags
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.hasCreatedEvent).toBeUndefined();
      expect(queueItem.disposed).toBe(true);
    }
  });

  it('should handle multiple hooks where only one is disposed', async () => {
    const ctx = setupWorkflowContext([]);

    const createHook = createCreateHook(ctx);
    const hook1 = createHook({ token: 'token-a' });
    const _hook2 = createHook({ token: 'token-b' });

    // Only dispose the first hook
    hook1.dispose();

    expect(ctx.invocationsQueue.size).toBe(2);

    const suspension = new WorkflowSuspension(
      ctx.invocationsQueue,
      ctx.globalThis
    );

    // One active hook (needs creation), one disposed hook (needs creation + disposal)
    expect(suspension.hookCount).toBe(1);
    expect(suspension.hookDisposedCount).toBe(1);
  });

  it('should be safe to dispose a conflicted hook', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_conflict',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'my-conflicting-token',
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'my-conflicting-token' });

    // Await to trigger conflict processing
    try {
      await hook;
    } catch {
      // Expected to throw
    }

    // Queue should be empty (conflict deletes the item)
    expect(ctx.invocationsQueue.size).toBe(0);

    // Dispose should be safe — no item in queue, no crash
    hook.dispose();
    hook.dispose(); // Double dispose also safe

    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('should dispose via Symbol.dispose (using keyword pattern)', async () => {
    const ctx = setupWorkflowContext([]);

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    // Verify Symbol.dispose is set and callable
    const vmDispose = ctx.globalThis.Symbol.dispose;
    expect(vmDispose).toBeDefined();

    const disposeFn = (hook as any)[vmDispose!];
    expect(typeof disposeFn).toBe('function');

    // Call it — should behave same as hook.dispose()
    disposeFn();

    expect(ctx.invocationsQueue.size).toBe(1);
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.disposed).toBe(true);
    }

    // Calling hook.dispose() again should be idempotent (isDisposed already true)
    hook.dispose();
    expect(ctx.invocationsQueue.size).toBe(1);
  });

  it('should keep hook alive in queue when iterator breaks without dispose', async () => {
    const ops: Promise<any>[] = [];
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_1',
        runId: 'wrun_123',
        eventType: 'hook_received',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
          payload: await dehydrateStepReturnValue(
            { message: 'hello' },
            'wrun_test',
            undefined,
            ops
          ),
        },
        createdAt: new Date(),
      },
    ]);

    const createHook = createCreateHook(ctx);
    const hook = createHook<{ message: string }>({ token: 'test-token' });

    // Use iterator with break but no dispose()
    for await (const payload of hook) {
      expect(payload).toEqual({ message: 'hello' });
      break; // break without calling hook.dispose()
    }

    // Hook should still be in the queue with hasCreatedEvent but NOT disposed
    expect(ctx.invocationsQueue.size).toBe(1);
    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.hasCreatedEvent).toBe(true);
      expect(queueItem.disposed).toBeUndefined();
    }
  });

  it('should drain pending promises and trigger suspension when dispose is called while awaiting', async () => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData: {
          token: 'test-token',
        },
        createdAt: new Date(),
      },
    ]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    const hook = createHook({ token: 'test-token' });

    // Wait for events to process (hook_created sets hasCreatedEvent on queue item)
    await vi.waitFor(() => {
      const item = ctx.invocationsQueue.get('hook_01K11TFZ62YS0YYFDQ3E8B9YCV');
      expect(item?.type === 'hook' && item.hasCreatedEvent).toBe(true);
    });

    // Start awaiting — this pushes a resolver to promises[] since payloadsQueue is empty
    const _hookPromise = hook.then((v) => v);

    // Now dispose while the promise is pending — this should drain promises
    // and trigger suspension (not leave an orphaned promise)
    hook.dispose();

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(WorkflowSuspension);

    // The suspension should include the disposed hook
    if (WorkflowSuspension.is(workflowError)) {
      expect(workflowError.hookDisposedCount).toBe(1);
    }
  });

  it('should suspend when awaiting a disposed hook on first invocation', async () => {
    const ctx = setupWorkflowContext([]);

    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;

    const createHook = createCreateHook(ctx);
    const hook = createHook();

    // Dispose first
    hook.dispose();

    // Then await — the event log is empty, so this should trigger suspension
    const _hookPromise = hook.then((v) => v);

    const workflowError = await errorReceived.promise;
    expect(workflowError).toBeInstanceOf(WorkflowSuspension);

    // The suspension should include the disposed hook item
    if (WorkflowSuspension.is(workflowError)) {
      expect(workflowError.hookDisposedCount).toBe(1);
      expect(workflowError.hookCount).toBe(0);
    }
  });

  it('should set isWebhook: false by default on queue item', async () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);
    createHook();

    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.isWebhook).toBe(false);
    }
  });

  it('should set isWebhook: true when option is provided', async () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);
    createHook({ isWebhook: true });

    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.isWebhook).toBe(true);
    }
  });

  it('evaluates minimum retention with the same duration parser as sleep', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      createHook({ minRetention: 1_000 });

      const queueItem = ctx.invocationsQueue.values().next().value;
      expect(queueItem?.type).toBe('hook');
      if (queueItem?.type === 'hook') {
        expect(queueItem.tokenRetentionUntil).toEqual(new Date(1_001_000));
      }
    } finally {
      dateNow.mockRestore();
    }
  });

  it.each([
    ['missing', undefined],
    ['inactive', { hookRetention: { active: false } }],
  ])('rejects minimum retention when the capability is %s', (_state, capabilities) => {
    const ctx = setupWorkflowContext([]);
    ctx.worldCapabilities = capabilities;
    const createHook = createCreateHook(ctx);

    expect(() => createHook({ minRetention: '30d' })).toThrow(
      'The configured World does not support `minRetention` for Hooks.'
    );
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it.each([
    {
      name: 'uses the persisted retention deadline',
      eventData: {
        token: 'test-token',
        tokenRetentionUntil: new Date('2026-07-15T00:00:00.000Z'),
      },
      expected: new Date('2026-07-15T00:00:00.000Z'),
    },
    {
      name: 'keeps an old event without a retention deadline unchanged',
      eventData: { token: 'test-token' },
      expected: undefined,
    },
  ])('$name on replay', async ({ eventData, expected }) => {
    const ctx = setupWorkflowContext([
      {
        eventId: 'evnt_0',
        runId: 'wrun_123',
        eventType: 'hook_created',
        correlationId: 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV',
        eventData,
        createdAt: new Date(),
      },
    ]);
    const createHook = createCreateHook(ctx);
    const hook = createHook({
      token: 'test-token',
      minRetention: '30d',
    });

    await expect(hook.getConflict()).resolves.toBeNull();

    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.tokenRetentionUntil).toEqual(expected);
    }
  });

  it('accepts the deprecated experimental_minRetention alias', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      createHook({ experimental_minRetention: 1_000 });

      const queueItem = ctx.invocationsQueue.values().next().value;
      expect(queueItem?.type).toBe('hook');
      if (queueItem?.type === 'hook') {
        expect(queueItem.tokenRetentionUntil).toEqual(new Date(1_001_000));
      }
    } finally {
      dateNow.mockRestore();
    }
  });

  it('accepts both retention names when they agree', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);
    createHook({ minRetention: '30d', experimental_minRetention: '30d' });
    expect(ctx.invocationsQueue.size).toBe(1);
  });

  it('rejects both retention names when they disagree', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);

    expect(() =>
      createHook({ minRetention: '30d', experimental_minRetention: '1d' })
    ).toThrow(
      '`createHook()` was called with both `minRetention` and `experimental_minRetention` set to different values. `experimental_minRetention` is a deprecated alias for `minRetention`; pass only `minRetention`.'
    );
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('names the alias the caller passed when the capability is missing', () => {
    const ctx = setupWorkflowContext([]);
    ctx.worldCapabilities = undefined;
    const createHook = createCreateHook(ctx);

    expect(() => createHook({ experimental_minRetention: '30d' })).toThrow(
      'The configured World does not support `experimental_minRetention` for Hooks.'
    );
  });

  it('rejects minimum retention for a webhook hook', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);

    expect(() => createHook({ isWebhook: true, minRetention: '30d' })).toThrow(
      'Webhook hooks do not support `minRetention`.'
    );
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('should throw when an empty string token is provided', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);

    expect(() => createHook({ token: '' })).toThrow(
      '`createHook()` was called with an empty string token. Pass a non-empty token, or omit the `token` option to use a generated one.'
    );

    // The rejected hook must not be registered in the invocations queue.
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('should auto-generate a non-empty token when none is provided', () => {
    const ctx = setupWorkflowContext([]);
    const createHook = createCreateHook(ctx);
    const hook = createHook();

    expect(hook.token).toBeTruthy();
    expect(hook.token.length).toBeGreaterThan(0);

    const queueItem = ctx.invocationsQueue.values().next().value;
    expect(queueItem?.type).toBe('hook');
    if (queueItem?.type === 'hook') {
      expect(queueItem.token).toBe(hook.token);
    }
  });
});

describe('createWebhook', () => {
  it('should throw when a token option is passed', () => {
    expect(() => (createWebhook as any)({ token: 'anything' })).toThrow(
      '`createWebhook()` does not accept a `token` option. Webhook tokens are always generated for you. Use `createHook()` with `resumeHook()` for deterministic token patterns.'
    );
  });

  describe('experimental_force', () => {
    const HOOK_ID = 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV';
    const forceCapable = {
      hookRetention: { active: true },
      hookForceClaim: true,
    };

    it('threads `force` onto the queue item', () => {
      const ctx = setupWorkflowContext([]);
      ctx.worldCapabilities = forceCapable;
      const createHook = createCreateHook(ctx);
      createHook({ token: 'shared', experimental_force: true });
      const queueItem = ctx.invocationsQueue.values().next().value;
      expect(queueItem?.type).toBe('hook');
      if (queueItem?.type === 'hook') {
        expect(queueItem.force).toBe(true);
        expect(queueItem.token).toBe('shared');
      }
    });

    it('does not put `force` on the queue item when not requested', () => {
      const ctx = setupWorkflowContext([]);
      const createHook = createCreateHook(ctx);
      createHook({ token: 'shared' });
      const queueItem = ctx.invocationsQueue.values().next().value;
      expect(queueItem?.type).toBe('hook');
      if (queueItem?.type === 'hook') {
        expect(queueItem.force).toBeUndefined();
      }
    });

    it('requires an explicit token', () => {
      const ctx = setupWorkflowContext([]);
      ctx.worldCapabilities = forceCapable;
      const createHook = createCreateHook(ctx);
      expect(() => createHook({ experimental_force: true })).toThrow(
        /`experimental_force: true` but no `token`/
      );
      expect(ctx.invocationsQueue.size).toBe(0);
    });

    it('is not available on webhooks', () => {
      const ctx = setupWorkflowContext([]);
      ctx.worldCapabilities = forceCapable;
      const createHook = createCreateHook(ctx);
      expect(() =>
        createHook({ token: 't', isWebhook: true, experimental_force: true })
      ).toThrow(/Webhook hooks do not support `experimental_force`/);
    });

    it.each([
      ['missing', { hookRetention: { active: true } }],
      ['false', { hookRetention: { active: true }, hookForceClaim: false }],
    ])('rejects when the capability is %s', (_state, capabilities) => {
      const ctx = setupWorkflowContext([]);
      ctx.worldCapabilities = capabilities;
      const createHook = createCreateHook(ctx);
      expect(() =>
        createHook({ token: 'shared', experimental_force: true })
      ).toThrow(
        'The configured World does not support `experimental_force` for Hooks.'
      );
      expect(ctx.invocationsQueue.size).toBe(0);
    });

    it('rejects an awaiter with HookForceClaimedError on hook_disposed{forceClaimedBy}', async () => {
      const ctx = setupWorkflowContext([
        {
          eventId: 'evnt_0',
          runId: 'wrun_victim',
          eventType: 'hook_created',
          correlationId: HOOK_ID,
          eventData: { token: 'shared' },
          createdAt: new Date(),
        },
        {
          eventId: 'evnt_1',
          runId: 'wrun_victim',
          eventType: 'hook_disposed',
          correlationId: HOOK_ID,
          eventData: {
            token: 'shared',
            forceClaimedBy: { runId: 'wrun_claimer', hookId: 'hook_claimer' },
          },
          createdAt: new Date(),
        },
      ]);
      const createHook = createCreateHook(ctx);
      const hook = createHook({ token: 'shared' });
      const error = await hook.then(
        () => undefined,
        (err: unknown) => err
      );
      expect(HookForceClaimedError.is(error)).toBe(true);
      expect(error).toMatchObject({
        token: 'shared',
        claimedByRunId: 'wrun_claimer',
        claimedByHookId: 'hook_claimer',
      });
      // Every later await rejects the same way; dispose() is a no-op (the
      // disposal is already journaled) and never re-enters the queue.
      await expect(hook).rejects.toSatisfy((e) => HookForceClaimedError.is(e));
      expect(ctx.invocationsQueue.size).toBe(0);
      hook.dispose();
      expect(ctx.invocationsQueue.size).toBe(0);
      expect(ctx.onWorkflowError).not.toHaveBeenCalled();
    });

    it('delivers payloads received before the takeover, then rejects', async () => {
      const ops: Promise<any>[] = [];
      const ctx = setupWorkflowContext([
        {
          eventId: 'evnt_0',
          runId: 'wrun_victim',
          eventType: 'hook_created',
          correlationId: HOOK_ID,
          eventData: { token: 'shared' },
          createdAt: new Date(),
        },
        {
          eventId: 'evnt_1',
          runId: 'wrun_victim',
          eventType: 'hook_received',
          correlationId: HOOK_ID,
          eventData: {
            token: 'shared',
            payload: await dehydrateStepReturnValue(
              { n: 1 },
              'wrun_test',
              undefined,
              ops
            ),
          },
          createdAt: new Date(),
        },
        {
          eventId: 'evnt_2',
          runId: 'wrun_victim',
          eventType: 'hook_disposed',
          correlationId: HOOK_ID,
          eventData: {
            token: 'shared',
            forceClaimedBy: { runId: 'wrun_claimer', hookId: 'hook_claimer' },
          },
          createdAt: new Date(),
        },
      ]);
      const createHook = createCreateHook(ctx);
      const hook = createHook<{ n: number }>({ token: 'shared' });
      const received: unknown[] = [];
      let thrown: unknown;
      try {
        for await (const payload of hook) {
          received.push(payload);
        }
      } catch (err) {
        thrown = err;
      }
      expect(received).toEqual([{ n: 1 }]);
      expect(HookForceClaimedError.is(thrown)).toBe(true);
      expect(ctx.onWorkflowError).not.toHaveBeenCalled();
    });

    it('settles getConflict() with null when the takeover beat the creation into the log', async () => {
      // A cross-region victim whose hook_created journal was refused by the
      // takeover: the log holds only the disposal. The hook was registered
      // — it just no longer holds the token.
      const ctx = setupWorkflowContext([
        {
          eventId: 'evnt_0',
          runId: 'wrun_victim',
          eventType: 'hook_disposed',
          correlationId: HOOK_ID,
          eventData: {
            token: 'shared',
            forceClaimedBy: { runId: 'wrun_claimer', hookId: 'hook_claimer' },
          },
          createdAt: new Date(),
        },
      ]);
      const createHook = createCreateHook(ctx);
      const hook = createHook({ token: 'shared' });
      await expect(hook.getConflict()).resolves.toBeNull();
      await expect(hook).rejects.toSatisfy((e) => HookForceClaimedError.is(e));
    });

    it('turns a hook_conflict on a forced hook into a FatalError (unsupported World)', async () => {
      const ctx = setupWorkflowContext([
        {
          eventId: 'evnt_0',
          runId: 'wrun_claimer',
          eventType: 'hook_conflict',
          correlationId: HOOK_ID,
          eventData: { token: 'shared', conflictingRunId: 'wrun_victim' },
          createdAt: new Date(),
        },
      ]);
      ctx.worldCapabilities = forceCapable;
      const createHook = createCreateHook(ctx);
      const hook = createHook({ token: 'shared', experimental_force: true });
      const error = await hook.then(
        () => undefined,
        (err: unknown) => err
      );
      expect(error).toBeInstanceOf(FatalError);
      expect((error as Error).message).toContain('experimental_force');
      expect((error as Error).message).toContain('wrun_victim');
      expect(HookConflictError.is(error)).toBe(false);
      await expect(hook.getConflict()).rejects.toBeInstanceOf(FatalError);
    });

    it.each([
      'victim-spec-version',
    ] as const)('keeps a hook_conflict the World marked as declined on purpose (%s) an ordinary HookConflictError', async (forceRefusedReason) => {
      // `forceRefusedReason` says the World implements forcing but would not
      // take this token: the run holding it predates involuntary disposal.
      // That is the everyday conflict the caller can catch and route, not a
      // misconfiguration.
      const ctx = setupWorkflowContext([
        {
          eventId: 'evnt_0',
          runId: 'wrun_claimer',
          eventType: 'hook_conflict',
          correlationId: HOOK_ID,
          eventData: {
            token: 'shared',
            conflictingRunId: 'wrun_legacy_victim',
            forceRefusedReason,
          },
          createdAt: new Date(),
        },
      ]);
      ctx.worldCapabilities = forceCapable;
      const createHook = createCreateHook(ctx);
      const hook = createHook({ token: 'shared', experimental_force: true });
      const error = await hook.then(
        () => undefined,
        (err: unknown) => err
      );
      expect(HookConflictError.is(error)).toBe(true);
      expect(error).not.toBeInstanceOf(FatalError);
      expect((error as HookConflictError).conflictingRunId).toBe(
        'wrun_legacy_victim'
      );
      const conflict = await hook.getConflict();
      expect(conflict?.runId).toBe('wrun_legacy_victim');
    });
  });
});

describe('hook.close()', () => {
  const HOOK = 'hook_01K11TFZ62YS0YYFDQ3E8B9YCV';
  let slot = 0;

  const created = (): Event => ({
    eventId: `evnt_${slot++}`,
    runId: 'wrun_test',
    eventType: 'hook_created',
    correlationId: HOOK,
    eventData: { token: 'test-token' },
    createdAt: new Date(),
  });
  const received = async (message: string): Promise<Event> => ({
    eventId: `evnt_${slot++}`,
    runId: 'wrun_test',
    eventType: 'hook_received',
    correlationId: HOOK,
    eventData: {
      token: 'test-token',
      payload: await dehydrateStepReturnValue(
        { message },
        'wrun_test',
        undefined,
        []
      ),
    },
    createdAt: new Date(),
  });
  const disposed = (): Event => ({
    eventId: `evnt_${slot++}`,
    runId: 'wrun_test',
    eventType: 'hook_disposed',
    correlationId: HOOK,
    eventData: { token: 'test-token' },
    createdAt: new Date(),
  });

  async function collect(hook: AsyncIterable<{ message: string }>) {
    const out: string[] = [];
    for await (const payload of hook) out.push(payload.message);
    return out;
  }

  it('marks the hook disposed so the same hook_disposed write releases the token', () => {
    const ctx = setupWorkflowContext([]);
    const hook = createCreateHook(ctx)({ token: 'test-token' });
    hook.close();
    const item = ctx.invocationsQueue.get(HOOK);
    expect(item?.type === 'hook' && item.disposed).toBe(true);
  });

  it('lets `for await` yield every payload received before hook_disposed, then end', async () => {
    const ctx = setupWorkflowContext([
      created(),
      await received('a'),
      await received('b'),
      disposed(),
    ]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    hook.close();
    expect(await collect(hook)).toEqual(['a', 'b']);
    expect(ctx.onWorkflowError).not.toHaveBeenCalled();
    expect(ctx.invocationsQueue.size).toBe(0);
  });

  it('drains payloads that land after close() but before hook_disposed in the log', async () => {
    const ctx = setupWorkflowContext([
      created(),
      await received('a'),
      await received('late-but-before-disposal'),
      disposed(),
    ]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    const first = await hook;
    hook.close();
    expect([first.message, ...(await collect(hook))]).toEqual([
      'a',
      'late-but-before-disposal',
    ]);
  });

  it('does not deliver a hook_received logged after hook_disposed', async () => {
    const ctx = setupWorkflowContext([
      created(),
      await received('a'),
      disposed(),
      await received('after-disposal'),
    ]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    hook.close();
    expect(await collect(hook)).toEqual(['a']);
  });

  it('suspends instead of ending while hook_disposed is not in the log yet', async () => {
    const ctx = setupWorkflowContext([created(), await received('a')]);
    const errorReceived = withResolvers<Error>();
    ctx.onWorkflowError = errorReceived.resolve;
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    hook.close();
    const out: string[] = [];
    let ended = false;
    void (async () => {
      for await (const payload of hook) out.push(payload.message);
      ended = true;
    })();
    const error = await errorReceived.promise;
    expect(WorkflowSuspension.is(error)).toBe(true);
    if (WorkflowSuspension.is(error)) {
      expect(error.hookDisposedCount).toBe(1);
    }
    expect(out).toEqual(['a']);
    expect(ended).toBe(false);
  });

  it('settles an awaiter that was already waiting when hook_disposed is consumed', async () => {
    const ctx = setupWorkflowContext([created(), disposed()]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    const waiting = hook.then(
      () => 'resolved',
      (err: Error) => err.name
    );
    hook.close();
    expect(await waiting).toBe('HookClosedError');
  });

  it('ends a `for await` loop that was already waiting when close() is called', async () => {
    const ctx = setupWorkflowContext([created(), disposed()]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    const looping = collect(hook);
    await settleTimers();
    hook.close();
    const r = await looping.then(
      (v) => ['ok', v],
      (e) => ['err', e?.name]
    );
    expect(r).toEqual(['ok', []]);
  });

  it('flags an awaiter registered before close() as waiting for the disposal', async () => {
    const ctx = setupWorkflowContext([created()]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    void hook.then(
      () => undefined,
      () => undefined
    );
    await settleTimers();
    hook.close();
    const item = ctx.invocationsQueue.get(HOOK);
    expect(item?.type === 'hook' && item.hasCloseAwaiter).toBe(true);
  });

  it('makes `await hook` reject with HookClosedError once the backlog is drained', async () => {
    const ctx = setupWorkflowContext([
      created(),
      await received('a'),
      disposed(),
    ]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    hook.close();
    expect((await hook).message).toBe('a');
    const error = await hook.then(
      () => undefined,
      (err: Error) => err
    );
    expect(error?.name).toBe('HookClosedError');
    expect(error?.message).toContain('test-token');
  });

  it('leaves dispose() unchanged: `for await` stops without the backlog', async () => {
    const ctx = setupWorkflowContext([
      created(),
      await received('a'),
      await received('b'),
      disposed(),
    ]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    hook.dispose();
    expect(await collect(hook)).toEqual([]);
  });

  it('turns into a plain dispose when dispose() follows close()', async () => {
    const ctx = setupWorkflowContext([
      created(),
      await received('a'),
      await received('b'),
      disposed(),
    ]);
    const hook = createCreateHook(ctx)<{ message: string }>({
      token: 'test-token',
    });
    hook.close();
    const out: string[] = [];
    for await (const payload of hook) {
      out.push(payload.message);
      hook.dispose();
    }
    expect(out).toEqual(['a']);
  });

  it('replays to the same payloads every time', async () => {
    const log = [
      created(),
      await received('a'),
      await received('b'),
      disposed(),
      await received('c'),
    ];
    const runs: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const ctx = setupWorkflowContext(log);
      const hook = createCreateHook(ctx)<{ message: string }>({
        token: 'test-token',
      });
      const first = await hook;
      hook.close();
      runs.push([first.message, ...(await collect(hook))]);
    }
    expect(runs).toEqual([
      ['a', 'b'],
      ['a', 'b'],
      ['a', 'b'],
    ]);
  });
});
