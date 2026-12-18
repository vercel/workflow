/**
 * `code` on the error a request is aborted with when no response arrived
 * within `responseTimeoutMs` (see `instrumentedFetch`). Lives in its own module
 * because both `http-core.ts`, which raises it, and `http-client.ts`, whose
 * dispatcher recycler counts it, need it, and the second imports the first.
 */
export const RESPONSE_DEADLINE_CODE = 'WORKFLOW_RESPONSE_DEADLINE';

/**
 * The error a wait is ended with at its deadline. Named `TimeoutError` so the
 * request paths map it like an `AbortSignal.timeout()` abort, and coded so the
 * events dispatcher recycler and the wrappers can tell it apart.
 */
export function createDeadlineError(message: string): Error {
  return Object.assign(new Error(message), {
    name: 'TimeoutError',
    code: RESPONSE_DEADLINE_CODE,
  });
}

/** True for an error {@link createDeadlineError} made. */
export function isDeadlineError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === RESPONSE_DEADLINE_CODE
  );
}

/** A running timer that any number of waits can be raced against. */
export interface Deadline {
  /**
   * Settles with `pending`, or rejects with the deadline error once the timer
   * fires, whichever is first. A `pending` left behind is not cancelled here
   * and never raises an unhandled rejection.
   */
  race<T>(pending: PromiseLike<T>): Promise<T>;
  /** Disarms the timer. Waits already raced then only follow `pending`. */
  clear(): void;
  /** Whether the timer fired. */
  readonly expired: boolean;
}

/**
 * Starts a deadline that ends a wait by itself, without relying on an abort.
 *
 * An `AbortSignal` is not a bound: an abort does nothing to a request that has
 * not reached a connection (held in the pool queue, connecting, in the TLS
 * handshake), and some runtimes ignore it altogether. In production such
 * requests held an invocation until the platform killed it. Racing the wait
 * against a timer settles the wait whatever happens to the request.
 *
 * `onExpire` runs when the timer fires, before the raced waits reject: the
 * place to also abort the request, so one that can be cancelled is.
 */
export function startDeadline(
  timeoutMs: number,
  message: string | (() => string),
  onExpire?: (error: Error) => void
): Deadline {
  let expired = false;
  let reject: ((error: Error) => void) | undefined;
  const expiry = new Promise<never>((_resolve, rejectExpiry) => {
    reject = rejectExpiry;
  });
  // A deadline nobody is racing when it fires is not an unhandled rejection.
  expiry.catch(() => undefined);
  const timer = setTimeout(() => {
    expired = true;
    const error = createDeadlineError(
      typeof message === 'function' ? message() : message
    );
    try {
      onExpire?.(error);
    } finally {
      reject?.(error);
    }
  }, timeoutMs);
  // Never hold the process open for a deadline with nothing left to end.
  (timer as { unref?: () => void }).unref?.();
  return {
    race: (pending) => Promise.race([pending, expiry]),
    clear: () => clearTimeout(timer),
    get expired() {
      return expired;
    },
  };
}

/**
 * Awaits `pending` for at most `timeoutMs`: one wait under its own
 * {@link startDeadline}. `onLate` receives the value of a `pending` that
 * settles after the deadline ended the wait, to release what nobody will read.
 */
export async function withDeadline<T>(
  pending: PromiseLike<T>,
  timeoutMs: number,
  message: string | (() => string),
  options: {
    onExpire?: (error: Error) => void;
    onLate?: (value: T) => void;
  } = {}
): Promise<T> {
  const deadline = startDeadline(timeoutMs, message, options.onExpire);
  try {
    return await deadline.race(pending);
  } catch (error) {
    if (deadline.expired && options.onLate) {
      const { onLate } = options;
      Promise.resolve(pending).then(
        (late) => {
          try {
            onLate(late);
          } catch {
            // Releasing a late value is best effort.
          }
        },
        () => undefined
      );
    }
    throw error;
  } finally {
    deadline.clear();
  }
}

/**
 * Returns `response` with a body whose every read ends after `idleMs` without
 * data, whether or not anything cancels the underlying stream. `toError` maps
 * the deadline error to what the body's reader is failed with.
 *
 * The bound is on silence, not on the whole body, and the clock runs only
 * while the consumer is waiting for data: a body of any size that keeps
 * arriving, or one its consumer reads slowly, is never cut off. A response
 * without a readable body (a null-body status, a test double) is returned
 * as it is.
 */
export function withBodyIdleDeadline(
  response: Response,
  idleMs: number,
  toError: (cause: Error) => unknown
): Response {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await withDeadline(
            reader.read(),
            idleMs,
            `No response body data within the ${idleMs}ms body deadline`
          );
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        } catch (cause) {
          if (isDeadlineError(cause)) {
            // Best effort: the stream may be as unresponsive as its request.
            void reader.cancel(cause).catch(() => undefined);
            controller.error(toError(cause as Error));
          } else {
            controller.error(cause);
          }
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    // Pull only when the consumer asks, so an unread body starts no clock.
    { highWaterMark: 0 }
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
