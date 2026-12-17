import { FatalError, ReplayDivergenceError } from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import { EventConsumerResult } from './events-consumer.js';
import type { StepInvocationQueueItem } from './global.js';
import { stepLogger } from './logger.js';
import {
  awaitEarlierDeliveries,
  registerDeliveryBarrier,
  scheduleWorkflowSuspension,
  type WorkflowOrchestratorContext,
} from './private.js';
import { replayPayloadEventKey } from './replay-payload-cache.js';
import type { Serializable } from './schemas.js';
import { markUseStepClosureFn } from './serialization/hardened.js';
import { serializeInstanceAtCallSite } from './serialization/reducers/class.js';
import { hydrateStepError, hydrateStepReturnValue } from './serialization.js';
import { WORKFLOW_TRACKED_PROMISE } from './symbols.js';
import { lockLeaseLost } from './workflow/lock-lease.js';

export type TrackedPromiseMeta =
  | {
      kind: 'step' | 'wait';
      correlationId: string;
      stepName?: string;
      resumeAtMs?: number;
      settled: boolean;
      ok: boolean;
      value: unknown;
    }
  | {
      kind: 'hook-next' | 'hook-iter-next' | 'hook-conflict';
      correlationId: string;
      settled: boolean;
      ok: boolean;
      value: unknown;
    }
  | {
      kind: 'derived';
      parent: Promise<unknown>;
      onFulfilled: unknown;
      onRejected: unknown;
      settled: boolean;
      ok: boolean;
      value: unknown;
    }
  | {
      kind: 'derived-finally';
      parent: Promise<unknown>;
      onFinally: unknown;
      settled: boolean;
      ok: boolean;
      value: unknown;
    };

export interface StepOpTracker {
  onCreated?: (correlationId: string, meta: TrackedPromiseMeta) => void;
  onSettled?: (correlationId: string) => void;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

/**
 * Stamps continuation tracking metadata onto a workflow Promise and overrides
 * `.then`/`.finally` so derived chains (e.g. `step().then(fn)`,
 * `sleep(ms).then(...)`, `hook.then(...)`) stay checkpointable when their
 * callbacks are serializable (e.g. lambda-lifted closures).
 */
export function decorateTrackedPromise<T>(
  promise: Promise<T>,
  meta: TrackedPromiseMeta
): Promise<T> {
  Object.defineProperty(promise, WORKFLOW_TRACKED_PROMISE, {
    value: meta,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(promise, 'then', {
    value: function trackedThen(
      this: Promise<unknown>,
      onFulfilled?: ((value: any) => any) | null,
      onRejected?: ((reason: any) => any) | null
    ) {
      const childMeta: TrackedPromiseMeta = {
        kind: 'derived',
        parent: this,
        onFulfilled:
          typeof onFulfilled === 'function' ? onFulfilled : undefined,
        onRejected: typeof onRejected === 'function' ? onRejected : undefined,
        settled: false,
        ok: false,
        value: undefined,
      };
      const wrapHandler = (fn: (arg: any) => any) => (arg: any) => {
        try {
          const res = fn(arg);
          if (isThenable(res)) {
            Promise.prototype.then.call(
              Promise.resolve(res),
              (v: unknown) => {
                childMeta.settled = true;
                childMeta.ok = true;
                childMeta.value = v;
              },
              (e: unknown) => {
                childMeta.settled = true;
                childMeta.ok = false;
                childMeta.value = e;
              }
            );
          } else {
            childMeta.settled = true;
            childMeta.ok = true;
            childMeta.value = res;
          }
          return res;
        } catch (err) {
          childMeta.settled = true;
          childMeta.ok = false;
          childMeta.value = err;
          throw err;
        }
      };
      const child = Promise.prototype.then.call(
        this,
        typeof onFulfilled === 'function'
          ? wrapHandler(onFulfilled)
          : undefined,
        typeof onRejected === 'function' ? wrapHandler(onRejected) : undefined
      );
      return decorateTrackedPromise(child, childMeta);
    },
    enumerable: false,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(promise, 'finally', {
    value: function trackedFinally(
      this: Promise<unknown>,
      onFinally?: (() => any) | null
    ) {
      const child = Promise.prototype.finally.call(
        this,
        onFinally ?? undefined
      );
      const childMeta: TrackedPromiseMeta = {
        kind: 'derived-finally',
        parent: this,
        onFinally: typeof onFinally === 'function' ? onFinally : undefined,
        settled: false,
        ok: false,
        value: undefined,
      };
      Promise.prototype.then.call(
        child,
        (v: unknown) => {
          childMeta.settled = true;
          childMeta.ok = true;
          childMeta.value = v;
        },
        (e: unknown) => {
          childMeta.settled = true;
          childMeta.ok = false;
          childMeta.value = e;
        }
      );
      return decorateTrackedPromise(child, childMeta);
    },
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return promise;
}

/**
 * Reduces custom-serialized class instances among a step's top-level
 * arguments here, on the replayed path, so dehydrating the input later runs
 * no workflow code and keeps the retained VM (see
 * {@link serializeInstanceAtCallSite}). An instance passed in several
 * positions keeps one stand-in, so it still revives as one shared object.
 */
function serializeArgsAtCallSite<Args extends Serializable[]>(
  args: Args
): Args {
  let reduced: Map<unknown, unknown> | undefined;
  let out: Serializable[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === null || typeof arg !== 'object') continue;
    reduced ??= new Map();
    let replacement = reduced.get(arg);
    if (replacement === undefined) {
      replacement = serializeInstanceAtCallSite(arg);
      reduced.set(arg, replacement);
    }
    if (replacement !== arg) {
      out ??= [...args];
      out[i] = replacement as Serializable;
    }
  }
  return (out ?? args) as Args;
}

export function subscribeStepEvents<Result>(
  ctx: WorkflowOrchestratorContext,
  correlationId: string,
  stepName: string,
  resolve: (value: Result) => void,
  reject: (reason?: unknown) => void
): void {
  ctx.eventsConsumer.subscribeFor(correlationId, (event) => {
    if (!event) {
      scheduleWorkflowSuspension(ctx);
      return EventConsumerResult.NotConsumed;
    }

    if (event.correlationId !== correlationId) {
      return EventConsumerResult.NotConsumed;
    }

    stepLogger.debug('Step consumer event processing', {
      correlationId,
      stepName,
      eventType: event.eventType,
    });

    const eventStepName =
      'eventData' in event && event.eventData && 'stepName' in event.eventData
        ? event.eventData.stepName
        : undefined;

    if (typeof eventStepName === 'string' && eventStepName !== stepName) {
      ctx.promiseQueue = ctx.promiseQueue.then(() => {
        ctx.onWorkflowError(
          new ReplayDivergenceError(
            `Replay divergence: step event ${event.eventType} for ${correlationId} belongs to "${eventStepName}", but the current step consumer is "${stepName}"`,
            { eventId: event.eventId }
          )
        );
      });
      return EventConsumerResult.Finished;
    }

    if (event.eventType === 'step_created') {
      const queueItem = ctx.invocationsQueue.get(correlationId);
      if (!queueItem || queueItem.type !== 'step') {
        ctx.promiseQueue = ctx.promiseQueue.then(() => {
          reject(
            new ReplayDivergenceError(
              `Replay divergence: step ${correlationId} (${stepName}) created but not found in invocation queue`,
              { eventId: event.eventId }
            )
          );
        });
        return EventConsumerResult.Finished;
      }
      queueItem.hasCreatedEvent = true;
      return EventConsumerResult.Consumed;
    }

    if (event.eventType === 'step_started') {
      const queueItem = ctx.invocationsQueue.get(correlationId);
      if (queueItem && queueItem.type === 'step') {
        queueItem.hasCreatedEvent = true;
        const ownerMessageId =
          'eventData' in event &&
          event.eventData &&
          'ownerMessageId' in event.eventData &&
          typeof event.eventData.ownerMessageId === 'string'
            ? event.eventData.ownerMessageId
            : undefined;
        queueItem.ownerMessageId = ownerMessageId;
        queueItem.lastStartedAt = +event.createdAt;
      }
      return EventConsumerResult.Consumed;
    }

    if (event.eventType === 'step_retrying') {
      const queueItem = ctx.invocationsQueue.get(correlationId);
      if (queueItem && queueItem.type === 'step') {
        queueItem.sawRetrying = true;
        queueItem.ownerMessageId = undefined;
      }
      return EventConsumerResult.Consumed;
    }

    if (event.eventType === 'step_failed') {
      ctx.invocationsQueue.delete(event.correlationId);
      const eventIndex = ctx.eventsConsumer.eventIndex;
      const barrier = registerDeliveryBarrier(ctx, eventIndex, 'step', {
        deliveredAt: +event.createdAt,
      });
      let rejection: unknown;
      const earlierDelivered = awaitEarlierDeliveries(ctx, eventIndex, 'step');
      ctx.pendingDeliveries++;
      ctx.promiseQueue = ctx.promiseQueue.then(async () => {
        try {
          const prepared = await ctx.replayPayloadCache.prepareEventPayload(
            replayPayloadEventKey(event),
            'error',
            event.eventData.error
          );
          rejection = await hydrateStepError(
            event.eventData.error,
            ctx.runId,
            ctx.encryptionKey,
            ctx.globalThis,
            {},
            prepared
          );
        } catch (hydrateErr) {
          stepLogger.error('Failed to hydrate step_failed error', {
            correlationId: event.correlationId,
            error:
              hydrateErr instanceof Error
                ? hydrateErr.message
                : String(hydrateErr),
          });
          rejection = new FatalError(
            `Failed to hydrate step error: ${
              hydrateErr instanceof Error
                ? hydrateErr.message
                : String(hydrateErr)
            }`
          );
        } finally {
          ctx.pendingDeliveries--;
        }
        void earlierDelivered.then(() => {
          barrier.markDelivered();
          reject(rejection);
        });
      });
      return EventConsumerResult.Finished;
    }

    if (event.eventType === 'step_completed') {
      ctx.invocationsQueue.delete(event.correlationId);
      const completedEventKey = replayPayloadEventKey(event);
      const serializedResult = event.eventData.result;
      const eventIndex = ctx.eventsConsumer.eventIndex;
      const barrier = registerDeliveryBarrier(ctx, eventIndex, 'step', {
        deliveredAt: +event.createdAt,
      });
      let outcome: { ok: true; value: Result } | { ok: false; error: unknown };
      const earlierDelivered = awaitEarlierDeliveries(ctx, eventIndex, 'step');
      ctx.pendingDeliveries++;
      ctx.promiseQueue = ctx.promiseQueue.then(async () => {
        try {
          const hydratedResult = await ctx.replayPayloadCache.getStepResult(
            completedEventKey,
            async () => {
              const prepared = await ctx.replayPayloadCache.prepareEventPayload(
                completedEventKey,
                'result',
                serializedResult
              );
              return await hydrateStepReturnValue(
                serializedResult,
                ctx.runId,
                ctx.encryptionKey,
                ctx.globalThis,
                {},
                prepared
              );
            }
          );
          outcome = { ok: true, value: hydratedResult as Result };
        } catch (error) {
          outcome = { ok: false, error };
        } finally {
          ctx.pendingDeliveries--;
        }
        void earlierDelivered.then(() => {
          barrier.markDelivered();
          if (outcome.ok) {
            resolve(outcome.value);
          } else {
            reject(outcome.error);
          }
        });
      });
      return EventConsumerResult.Finished;
    }

    ctx.promiseQueue = ctx.promiseQueue.then(() => {
      ctx.onWorkflowError(
        new ReplayDivergenceError(
          `Replay divergence: Unexpected event type for step ${correlationId} (name: ${stepName}) "${event.eventType}"`,
          { eventId: event.eventId }
        )
      );
    });
    return EventConsumerResult.Finished;
  });
}

export function reattachStepPromise<Result = unknown>(
  ctx: WorkflowOrchestratorContext,
  correlationId: string,
  stepName: string,
  tracker?: StepOpTracker
): Promise<Result> {
  const { promise, resolve, reject } = withResolvers<Result>();
  const meta: TrackedPromiseMeta = {
    correlationId,
    kind: 'step',
    stepName,
    settled: false,
    ok: false,
    value: undefined,
  };
  decorateTrackedPromise(promise, meta);
  ctx.invocationsQueue.set(correlationId, {
    type: 'step',
    correlationId,
    stepName,
    args: [],
    hasCreatedEvent: true,
  });
  tracker?.onCreated?.(correlationId, meta);
  subscribeStepEvents<Result>(
    ctx,
    correlationId,
    stepName,
    (value) => {
      meta.settled = true;
      meta.ok = true;
      meta.value = value;
      tracker?.onSettled?.(correlationId);
      resolve(value);
    },
    (error) => {
      meta.settled = true;
      meta.ok = false;
      meta.value = error;
      tracker?.onSettled?.(correlationId);
      reject(error);
    }
  );
  return promise;
}

export function createUseStep(
  ctx: WorkflowOrchestratorContext,
  tracker?: StepOpTracker
) {
  return function useStep<Args extends Serializable[], Result>(
    stepName: string,
    closureVarsFn?: () => Record<string, Serializable>
  ) {
    // Use a regular function (not arrow) so we can capture `this` when invoked as a method
    const stepFunction = function (
      this: unknown,
      ...args: Args
    ): Promise<Result> {
      // A new step is protected work: once the lease of a lock slot the run
      // still holds has passed, it rejects instead of being queued, and
      // writes nothing (see `workflow/lock-lease.ts`).
      const lost = lockLeaseLost(ctx);
      if (lost) return Promise.reject(lost);

      const { promise, resolve, reject } = withResolvers<Result>();

      const correlationId = `step_${ctx.generateUlid()}`;
      const meta: TrackedPromiseMeta = {
        correlationId,
        kind: 'step',
        stepName,
        settled: false,
        ok: false,
        value: undefined,
      };
      decorateTrackedPromise(promise, meta);

      const queueItem: StepInvocationQueueItem = {
        type: 'step',
        correlationId,
        stepName,
        args: serializeArgsAtCallSite(args),
      };

      // Capture `this` value for method invocations (e.g., MyClass.method()).
      if (
        this !== undefined &&
        this !== null &&
        this !== globalThis &&
        this !== ctx.globalThis
      ) {
        queueItem.thisVal = this as Serializable;
      }

      // Invoke the closure variables function to get the closure scope
      const closureVars = closureVarsFn?.();
      if (closureVars) {
        queueItem.closureVars = closureVars;
      }

      ctx.invocationsQueue.set(correlationId, queueItem);
      tracker?.onCreated?.(correlationId, meta);

      stepLogger.debug('Step consumer setup', {
        correlationId,
        stepName,
        args,
      });
      subscribeStepEvents<Result>(
        ctx,
        correlationId,
        stepName,
        (value) => {
          meta.settled = true;
          meta.ok = true;
          meta.value = value;
          tracker?.onSettled?.(correlationId);
          resolve(value);
        },
        (error) => {
          meta.settled = true;
          meta.ok = false;
          meta.value = error;
          tracker?.onSettled?.(correlationId);
          reject(error);
        }
      );

      return promise;
    };

    // Ensure the "name" property matches the original step function name
    // Extract function name from stepName (format: "step//filepath//functionName")
    const functionName = stepName.split('//').pop();
    Object.defineProperty(stepFunction, 'name', {
      value: functionName,
    });

    // Add the step function identifier to the step function for serialization
    Object.defineProperty(stepFunction, 'stepId', {
      value: stepName,
      writable: false,
      enumerable: false,
      configurable: false,
    });

    // Store the closure variables function for serialization. Mark it so the
    // step-function reducer can tell a function that came through `useStep`
    // apart from one workflow code assigned over the property afterwards:
    // the reducer has to invoke whatever is there, and only the latter is
    // worth reporting. See `markUseStepClosureFn` for the limits of what
    // this proves.
    if (closureVarsFn) {
      markUseStepClosureFn(closureVarsFn);
      Object.defineProperty(stepFunction, '__closureVarsFn', {
        value: closureVarsFn,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    }

    // Override `.bind` so the bound function preserves the step proxy
    // metadata that `getStepFunctionReducer` relies on for serialization.
    // Without this override, `Function.prototype.bind` would return a new
    // function that doesn't inherit `stepId`, `__closureVarsFn`, or any
    // other own properties of the original proxy, so the StepFunction
    // reducer would refuse to serialize it (it'd look like a plain
    // function), and a `useStep(...).bind(this)` proxy that flowed
    // through workflow serialization would silently break.
    //
    // The override stashes three pieces of state on the bound function so
    // the round trip is faithful:
    //   - `stepId`: already set on the original proxy.
    //   - `__closureVarsFn`: only when the original proxy had one.
    //   - `__boundThis`: the receiver passed to `.bind(thisArg, …)`.
    //                            Always set (even when `thisArg` is
    //                            `null`/`undefined`) so the reducer can
    //                            distinguish "was bound" from "wasn't".
    //   - `__boundArgs`: only when the user supplied prefilled
    //                            arguments (`.bind(thisArg, x, y)`). The
    //                            SWC plugin only ever emits `.bind(this)`
    //                            today, so this is rare in practice; we
    //                            still capture it so the partial args
    //                            survive serialization rather than
    //                            silently disappearing on the step side.
    Object.defineProperty(stepFunction, 'bind', {
      value: function (
        this: typeof stepFunction,
        thisArg: unknown,
        ...partialArgs: unknown[]
      ) {
        const bound = Function.prototype.bind.call(
          this,
          thisArg,
          ...partialArgs
        );
        Object.defineProperty(bound, 'stepId', {
          value: stepName,
          writable: false,
          enumerable: false,
          configurable: false,
        });
        if (closureVarsFn) {
          Object.defineProperty(bound, '__closureVarsFn', {
            value: closureVarsFn,
            writable: false,
            enumerable: false,
            configurable: false,
          });
        }
        Object.defineProperty(bound, '__boundThis', {
          value: thisArg,
          writable: false,
          enumerable: false,
          configurable: false,
        });
        if (partialArgs.length > 0) {
          Object.defineProperty(bound, '__boundArgs', {
            value: partialArgs,
            writable: false,
            enumerable: false,
            configurable: false,
          });
        }
        return bound;
      },
      writable: false,
      enumerable: false,
      configurable: false,
    });

    return stepFunction;
  };
}
