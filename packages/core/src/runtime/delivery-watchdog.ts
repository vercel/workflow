import { AsyncLocalStorage } from 'node:async_hooks';
import { DeliveryStalledError } from '@workflow/errors';
import { globalSingleton } from '@workflow/utils';
import {
  currentDeliveryWatch,
  DELIVERY_WATCHDOG_ENV,
  DeliveryWatch,
  deliveryAbandonedSignal,
  enclosingDeliveryGuard,
  ensureDeliveryWatchStorage,
  envNumber,
  MAX_DELIVERY_WATCH_TIMER_MS,
  pauseDeliveryWatch,
  throwIfDeliveryAbandoned,
} from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { getReplayTimeoutMs } from './constants.js';

/**
 * The delivery watchdog: an inactivity bound on one queue delivery, on a real
 * timer, so an await that never settles cannot hold the delivery (and its
 * queue message's lease) until the platform kills the invocation.
 *
 * The replay budget (`./replay-budget.ts`) is polled between loop iterations
 * and so cannot interrupt anything. This can: it races the whole handler.
 * When the delivery has made no progress for a whole limit of SDK time it
 *
 * 1. rejects the delivery with a {@link DeliveryStalledError}, which the
 *    World's queue retries: world-vercel releases the message for redelivery
 *    within seconds, the other Worlds redeliver it as they do any failed
 *    delivery, on their usual backoff;
 * 2. aborts the delivery's signal, after which the abandoned handler (still
 *    running in this process) is refused every event write and queue send,
 *    single or batched ({@link liveDelivery}), starts no step body
 *    ({@link assertDeliveryLive}), and gives up the in-process executions
 *    other deliveries would join ({@link untilDeliveryAbandoned});
 * 3. logs one error naming the operation that was still pending.
 *
 * SDK time is wall time less the waits that are long on purpose: user step
 * bodies ({@link enterStepBody}), timer-backed lingers, a World's intentional
 * waits, and a wait on another delivery's execution in this process
 * ({@link pauseDeliveryWatchdog}). The step's claim
 * write before a body and its outcome write after it do count.
 *
 * Progress is a tracked operation that succeeded: every `trace()` span of
 * the runtime and, on world-vercel, every World call. It sets the counted
 * time back to zero, so a delivery that runs thousands of steps inline is
 * never abandoned for the time its writes add up to. What is abandoned:
 *
 * - an operation that never settles (nothing after it completes);
 * - a retry loop whose every attempt fails (a failure is not progress), once
 *   the attempts and the unpaused waits between them fill the limit.
 *
 * Not caught: a hang beside operations of the same delivery that keep
 * succeeding. The runtime has no such background loop under a delivery's
 * async context today.
 */

/** Added to the replay timeout for the watchdog's default limit. */
export const DELIVERY_WATCHDOG_MARGIN_MS = 30_000;

/**
 * The watchdog's inactivity limit in ms of SDK time:
 * `WORKFLOW_DELIVERY_WATCHDOG_MS`, or the replay timeout plus
 * {@link DELIVERY_WATCHDOG_MARGIN_MS}. `0` disables it.
 *
 * It follows the replay timeout because a replay is the longest stretch a
 * healthy delivery spends without completing a tracked operation, and the
 * replay budget must be the one to end a replay that is merely slow (it
 * retries a bounded number of times and then fails the run; this would
 * redeliver it for as long as the queue allows). Both clocks stop for step
 * bodies and lingers, and this one also starts over on progress, so it never
 * reads more than the replay budget does. An explicit value below the replay
 * timeout gives that ordering up.
 *
 * Never more than a timer can wait ({@link MAX_DELIVERY_WATCH_TIMER_MS}).
 */
export function getDeliveryWatchdogMs(): number {
  return envNumber(
    DELIVERY_WATCHDOG_ENV,
    getReplayTimeoutMs() + DELIVERY_WATCHDOG_MARGIN_MS,
    { min: 0, max: MAX_DELIVERY_WATCH_TIMER_MS }
  );
}

/**
 * The live watches of this process and the step bodies running in it, by
 * run. A step body holds every watch of its run, not only the one its async
 * context names, and a watch that starts while the body runs is held from
 * its start: a delivery that waits on another delivery's execution of the
 * same step (the in-process single-flight) is waiting on that body too, and
 * a false expiry there would redeliver, possibly to another instance, a step
 * that is still running.
 */
interface RunWatches {
  watches: Set<DeliveryWatch>;
  /** One entry per running body: how to resume each watch it holds. */
  bodies: Set<Map<DeliveryWatch, () => void>>;
}

const state = globalSingleton('@workflow/core//deliveryWatchdog', 1, () => ({
  byRun: new Map<string, RunWatches>(),
}));

function runWatches(runId: string): RunWatches {
  let run = state.byRun.get(runId);
  if (!run) {
    run = { watches: new Set(), bodies: new Set() };
    state.byRun.set(runId, run);
  }
  return run;
}

function forgetIfIdle(runId: string): void {
  const run = state.byRun.get(runId);
  if (run && run.watches.size === 0 && run.bodies.size === 0) {
    state.byRun.delete(runId);
  }
}

function register(runId: string | undefined, watch: DeliveryWatch): () => void {
  if (runId === undefined) return () => {};
  const run = runWatches(runId);
  run.watches.add(watch);
  // Held by the bodies of its run that are already running.
  for (const held of run.bodies) held.set(watch, watch.pause('step-body'));
  return () => {
    state.byRun.get(runId)?.watches.delete(watch);
    forgetIfIdle(runId);
  };
}

/** What a watched delivery is, for the error and the log line. */
export interface WatchedDelivery {
  runId?: string;
  /** `workflow`, `step`, or another message kind. */
  kind: string;
  stepId?: string;
  messageId?: string;
  attempt?: number;
}

/**
 * Runs one delivery's handler under the watchdog. Resolves or rejects with
 * the handler, unless the watchdog expires first: then it rejects with a
 * {@link DeliveryStalledError} and the handler's eventual outcome is dropped.
 * "Expires" is no progress for {@link getDeliveryWatchdogMs} of SDK time.
 */
export function runWithDeliveryWatchdog<T>(
  delivery: WatchedDelivery,
  handler: () => Promise<T>
): Promise<T> {
  const limitMs = getDeliveryWatchdogMs();
  if (limitMs <= 0) return handler();
  ensureDeliveryWatchStorage(() => new AsyncLocalStorage<DeliveryWatch>());

  return new Promise<T>((resolve, reject) => {
    let unregister = (): void => {};
    const watch = new DeliveryWatch({
      limitMs,
      // Under the World's settlement guard for this delivery, when it has one.
      parent: enclosingDeliveryGuard(),
      onExpire: (expired) => {
        const pending = expired.pendingOperations();
        const elapsedMs = expired.elapsed();
        const error = new DeliveryStalledError({
          runId: delivery.runId,
          deliveryKind: delivery.kind,
          elapsedMs,
          limitMs: expired.limitMs,
          pendingOperation: pending.at(-1)?.label,
        });
        unregister();
        expired.abort(error);
        runtimeLogger.error(
          'Queue delivery stalled: it made no progress within the delivery watchdog limit. ' +
            'Abandoning this delivery so the queue redelivers the message now, instead of once the invocation times out.',
          {
            workflowRunId: delivery.runId,
            deliveryKind: delivery.kind,
            stepId: delivery.stepId,
            messageId: delivery.messageId,
            attempt: delivery.attempt,
            elapsedSdkMs: Math.round(elapsedMs),
            limitMs: expired.limitMs,
            pendingOperation: pending.at(-1)?.label,
            // Newest first, bounded: the innermost pending operation is the
            // one that hung, the rest are the phases it hung inside.
            pendingOperations: pending
              .slice(-MAX_LOGGED_PENDING_OPERATIONS)
              .reverse()
              .map(({ label, pendingMs }) => `${label} (${pendingMs}ms)`),
          }
        );
        reject(error);
      },
    });
    unregister = register(delivery.runId, watch);
    const settle = (): void => {
      unregister();
      watch.stop();
    };
    let outcome: Promise<T>;
    try {
      outcome = watch.run(handler);
    } catch (error) {
      outcome = Promise.reject(error);
    }
    // After an expiry these settle a promise that already rejected: the
    // abandoned handler's outcome, whatever it is, is dropped here.
    outcome.then(
      (value) => {
        settle();
        resolve(value);
      },
      (error) => {
        settle();
        reject(error);
      }
    );
  });
}

const MAX_LOGGED_PENDING_OPERATIONS = 8;

/** The pause reason of a wait on another delivery's execution. */
export const JOINED_EXECUTION = 'joined-execution';

/** What the watchdog reads of a delivery's queue metadata. */
interface WatchedMetadata {
  messageId?: string;
  attempt?: number;
}

/**
 * Wraps the queue handler entry so every delivery (an orchestrator message, a
 * step message, a lock tick, a health check) runs under the watchdog.
 */
export function withDeliveryWatchdog<M extends WatchedMetadata, T>(
  handler: (message: unknown, metadata: M) => Promise<T>
): (message: unknown, metadata: M) => Promise<T> {
  return (message, metadata) =>
    runWithDeliveryWatchdog(describeDelivery(message, metadata), () =>
      handler(message, metadata)
    );
}

/** Reads what the error and log line name, without parsing the message. */
function describeDelivery(
  message: unknown,
  metadata: WatchedMetadata
): WatchedDelivery {
  const fields =
    typeof message === 'object' && message !== null
      ? (message as { runId?: unknown; stepId?: unknown })
      : {};
  const runId = typeof fields.runId === 'string' ? fields.runId : undefined;
  const stepId = typeof fields.stepId === 'string' ? fields.stepId : undefined;
  return {
    runId,
    kind:
      stepId !== undefined
        ? 'step'
        : runId !== undefined
          ? 'workflow'
          : 'other',
    stepId,
    messageId: metadata.messageId,
    attempt: metadata.attempt,
  };
}

/**
 * Marks a user step body of `runId` as running, which holds every watchdog of
 * that run in this process (the current delivery's, and any that starts
 * meanwhile) until the returned function is called. Called as the body is
 * entered; the returned function goes in a `finally` around the body's await.
 */
export function enterStepBody(runId: string): () => void {
  const run = runWatches(runId);
  const held = new Map<DeliveryWatch, () => void>();
  const current = currentDeliveryWatch();
  for (const watch of current ? [...run.watches, current] : run.watches) {
    if (!held.has(watch)) held.set(watch, watch.pause('step-body'));
  }
  run.bodies.add(held);
  let left = false;
  return () => {
    if (left) return;
    left = true;
    run.bodies.delete(held);
    for (const resume of held.values()) resume();
    forgetIfIdle(runId);
  };
}

/**
 * Holds the current delivery's watchdog over a wait that is long on purpose
 * (a timer-backed linger). Call the returned function when the wait ends.
 *
 * Also held over a wait on another delivery's execution in this process
 * ({@link JOINED_EXECUTION}): that execution has its own watchdog, which
 * sees the waits it pauses for (a linger, a rate slot, a throttled write)
 * where the joiner's would count them and abandon a delivery whose winner is
 * only waiting. A winner that hangs is abandoned by its own watchdog, which
 * settles what it shared (see {@link untilDeliveryAbandoned}) and so ends
 * the joiner's wait.
 */
export function pauseDeliveryWatchdog(reason: string): () => void {
  return pauseDeliveryWatch(reason);
}

/**
 * Throws the delivery's {@link DeliveryStalledError} when the delivery this
 * code runs in was abandoned. Called ahead of every event write and queue
 * send of a delivery, and ahead of a step body, so a handler that outlived
 * its delivery cannot act underneath the redelivery.
 */
export function assertDeliveryLive(): void {
  throwIfDeliveryAbandoned();
}

/**
 * `world`, for an event write or a queue send of a delivery, single or
 * batched: throws first when the delivery was abandoned (see
 * {@link assertDeliveryLive}). Written
 * `liveDelivery(world).events.create(...)` at the call.
 *
 * This checks once, as the call is made. A call that is in flight at the
 * abandonment finishes; what could start a request for it afterwards is a
 * retry below this line, and those make the same check themselves before
 * each attempt: the spec 9 writer's resend (`InBandWriter`), and
 * world-vercel's event write and queue send retries (`abandonedDeliveryCheck`
 * in `@workflow/world`). A World that re-sends writes in process must do the
 * same.
 */
export function liveDelivery<W>(world: W): W {
  throwIfDeliveryAbandoned();
  return world;
}

/**
 * `execution`, unless the delivery this code runs in is abandoned first: then
 * it rejects with the delivery's {@link DeliveryStalledError}, and what
 * `execution` does later is dropped.
 *
 * For an execution a delivery starts and shares with the other deliveries of
 * its process (the step single-flight, a run's active execution, a run's
 * input admission). The redelivery of an abandoned delivery usually lands on
 * the same warm instance. Were the shared entry still the promise that hung,
 * it would join it and stall in turn, every time. Sharing this instead lets
 * the owner's `finally` evict the entry on abandonment and releases the
 * deliveries that had already joined.
 */
export function untilDeliveryAbandoned<T>(execution: Promise<T>): Promise<T> {
  const signal = deliveryAbandonedSignal();
  if (!signal) return execution;
  return new Promise<T>((resolve, reject) => {
    const abandon = (): void => reject(signal.reason);
    const done = (): void => signal.removeEventListener('abort', abandon);
    // Attached either way, so a late rejection of `execution` is handled.
    execution.then(
      (value) => {
        done();
        resolve(value);
      },
      (error) => {
        done();
        reject(error);
      }
    );
    if (signal.aborted) abandon();
    else signal.addEventListener('abort', abandon, { once: true });
  });
}
