/**
 * In-process retry for queue sends.
 *
 * Nothing else retries a send. The queue client's undici `RetryAgent` never
 * retries a POST, and `@vercel/queue` makes one `fetch` per send. So a send
 * that lands on a pooled connection the peer has already closed (a Fluid
 * instance thawed after its sockets went stale, a connection reset mid-flight)
 * fails within milliseconds, usually before the queue has processed it, and
 * the error goes straight to the caller.
 *
 * For most sends the caller recovers: a send inside a queue delivery fails the
 * delivery, and its redelivery sends again. `start()` cannot. Its `run_created`
 * write runs beside the send and has usually committed by the time the send
 * fails, so the failed start leaves a run that exists and was never queued. A
 * caller that retries (a step does, with a new run ID) starts a second run, and
 * the first stays pending for good.
 *
 * Re-sending is safe for every message this World sends, including one the
 * queue did receive before the failure: a step message or a wait timer carries
 * an idempotency key, so a re-send of one that did land is dropped by the
 * queue's deduplication; an orchestrator message carries none, and a duplicate
 * one is a spare wake, which every runtime tolerates (the queue delivers at
 * least once anyway). A held send (`experimental_hold`) whose first attempt
 * did land may come back deduplicated and not held; the original is then
 * delivered once its hold lapses, which costs latency, not correctness.
 *
 * Only transient failures are retried: a transport failure, this World's own
 * per-request deadline, a 5xx, a 429 and the queue's consumer-discovery 502.
 * A 4xx means the queue decided, and re-sending changes nothing. That includes
 * a 401: the token is read again for each attempt, but on Vercel it is the one
 * the current request carries, so a re-send would present the same token.
 */

import { abandonedDeliveryCheck } from '@workflow/world';
import { getTransientTransportCode } from './http-core.js';

/** Attempts per send, the first included. */
export const QUEUE_SEND_MAX_ATTEMPTS = 3;

/** Backoff before the n-th retry (index 0 is the first retry). */
export const QUEUE_SEND_RETRY_DELAYS_MS: readonly number[] = [100, 500];

/** Random spread added to each backoff, so concurrent senders do not align. */
const QUEUE_SEND_RETRY_JITTER_MS = 100;

/**
 * No retry starts once this long has passed since the first attempt. Leaves
 * room for one retry after a send that ran into the 30s queue-request
 * deadline, and none after two, so a hung queue holds a caller at most about
 * a minute rather than three deadlines' worth.
 */
export const QUEUE_SEND_RETRY_BUDGET_MS = 35_000;

/** Ceiling on a 429's `Retry-After` honored in-process. */
const QUEUE_SEND_MAX_RETRY_AFTER_MS = 5_000;

/**
 * `@vercel/queue`'s error classes, matched by `name`: a bundle can carry two
 * copies of the package, and `instanceof` fails across them.
 */
function queueErrorName(error: unknown): string | undefined {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * How long to wait before re-sending after `error`, or `undefined` when the
 * error is not worth a re-send.
 */
export function queueSendRetryDelayMs(
  error: unknown,
  retry: number
): number | undefined {
  const backoff =
    (QUEUE_SEND_RETRY_DELAYS_MS[
      Math.min(retry, QUEUE_SEND_RETRY_DELAYS_MS.length - 1)
    ] ?? 0) + Math.floor(Math.random() * QUEUE_SEND_RETRY_JITTER_MS);
  const name = queueErrorName(error);
  if (name === 'TooManyRequestsError') {
    const { retryAfter } = error as { retryAfter?: unknown };
    const retryAfterMs =
      typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter * 1000 : 0;
    // A longer wait is left to the caller: the queue asked for it.
    if (retryAfterMs > QUEUE_SEND_MAX_RETRY_AFTER_MS) return undefined;
    return Math.max(backoff, retryAfterMs);
  }
  if (
    // Any 5xx, and the queue's 502 when it could not discover the target
    // deployment's consumers.
    name === 'InternalServerError' ||
    name === 'ConsumerDiscoveryError' ||
    // A transport failure, including this World's queue-request deadline.
    getTransientTransportCode(error) !== undefined
  ) {
    return backoff;
  }
  return undefined;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `send`, re-running it after a transient failure (see the module
 * comment). The last error is thrown once the attempts or the budget run out.
 *
 * The budget gates starting a retry, not the send itself: a send that runs
 * into the 30s deadline, is retried and runs into it again holds its caller
 * for about a minute.
 *
 * No attempt starts once the queue delivery that began this send was
 * abandoned by the delivery watchdog: the send fails with the delivery's
 * `DeliveryStalledError` instead. That covers a first attempt (the settling
 * of a delivery sends from this World, outside the runtime's own check, and a
 * batch is sent in chunks) and a re-send after an attempt that was in flight
 * at the abandonment failed.
 */
export async function withQueueSendRetry<T>(
  send: () => Promise<T>,
  options: {
    onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
    /** Called once a send that was re-sent still failed, with its attempts. */
    onExhausted?: (error: unknown, attempts: number) => void;
  } = {}
): Promise<T> {
  const startedAt = Date.now();
  // The delivery this send belongs to, captured now.
  const assertDeliveryLive = abandonedDeliveryCheck();
  for (let attempt = 1; ; attempt++) {
    // Before every attempt, so also after the backoff below.
    assertDeliveryLive();
    try {
      return await send();
    } catch (error) {
      // Abandoned while the attempt was in flight: no backoff, no re-send.
      assertDeliveryLive();
      const delayMs =
        attempt < QUEUE_SEND_MAX_ATTEMPTS
          ? queueSendRetryDelayMs(error, attempt - 1)
          : undefined;
      if (
        delayMs === undefined ||
        Date.now() - startedAt + delayMs > QUEUE_SEND_RETRY_BUDGET_MS
      ) {
        if (attempt > 1) options.onExhausted?.(error, attempt);
        throw error;
      }
      options.onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}
