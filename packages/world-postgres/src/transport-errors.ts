import { WorkflowWorldError } from '@workflow/errors';

/**
 * SQLSTATE codes outside class `08` (connection exception) that mean the
 * server ended or refused the connection, not the statement: `57P01`
 * admin_shutdown, `57P02` crash_shutdown, `57P03` cannot_connect_now (a server
 * starting up or a standby being promoted during a failover).
 */
const CONNECTION_SQLSTATES = new Set(['57P01', '57P02', '57P03']);

/** Socket and DNS errors a connection to the server fails with. */
const SOCKET_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/**
 * Messages `pg` and pg-pool throw, without a code, for a connection that
 * ended or never opened. A client the World itself closed ("Client was closed
 * and is not queryable") is not among them: that is a shutdown, not a lost
 * connection.
 */
const CONNECTION_LOST_MESSAGES = [
  'Connection terminated',
  'Client has encountered a connection error and is not queryable',
  'timeout exceeded when trying to connect',
  'timeout expired',
];

/**
 * Connection-loss codes that guarantee a query never ran on the server (the
 * connection was never opened or was rejected during startup/shutdown).
 * Contrast with mid-flight errors (`ECONNRESET`, `ETIMEDOUT`, `08006`,
 * `57P01`), where an autocommit write may have committed before the reply was
 * lost.
 */
const UNCOMMITTED_CONNECTION_CODES = new Set([
  '08001',
  '08004',
  '57P03',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/** Messages `pg` / pg-pool throw before a query is ever sent to the server. */
const UNCOMMITTED_CONNECTION_MESSAGES = [
  'Client has encountered a connection error and is not queryable',
  'timeout exceeded when trying to connect',
  'timeout expired',
  'Connection terminated due to connection timeout',
];

/** Drizzle wraps a driver error in one of its own, so causes are followed. */
const MAX_CAUSE_DEPTH = 5;

/**
 * The error in `error`'s cause chain that says the connection to PostgreSQL
 * was lost or could not be opened, or `undefined` when none does. Contention
 * the World retries itself (serialization failures, deadlocks) and every
 * statement error are not connection loss.
 */
export function connectionLossOf(
  error: unknown
): { message: string; code?: string } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) return undefined;
    const { code, message } = current as { code?: unknown; message?: unknown };
    const text = typeof message === 'string' ? message : '';
    if (typeof code === 'string') {
      if (
        (code.length === 5 && code.startsWith('08')) ||
        CONNECTION_SQLSTATES.has(code) ||
        SOCKET_ERROR_CODES.has(code)
      ) {
        return { message: text, code };
      }
    }
    if (CONNECTION_LOST_MESSAGES.some((lost) => text.startsWith(lost))) {
      return { message: text };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * `error` as a retryable World error (`code: 'TRANSPORT'`) when it is a lost
 * connection ({@link connectionLossOf}), otherwise `error` itself.
 *
 * The runtime treats a transport error as transient: a delivery that hits one
 * is retried rather than failing its run. A write cut off this way has an
 * outcome nobody knows, which the in-band fence keeps safe even when the
 * connection dropped after the server ran the COMMIT: that attempt moved the
 * run's in-band count, so a later write sent with the old count is refused as
 * superseded.
 *
 * The mapped error names only the driver's message and code. The original is
 * not kept as its cause: a pg-pool error carries the client and its connection
 * parameters, the password included, and a Drizzle error's message holds the
 * statement and its parameters.
 */
export function asTransportError(error: unknown): unknown {
  if (WorkflowWorldError.is(error)) return error;
  const lost = connectionLossOf(error);
  if (!lost) return error;
  return new WorkflowWorldError(
    `PostgreSQL connection lost${lost.code ? ` (${lost.code})` : ''}: ${lost.message}`,
    { code: 'TRANSPORT' }
  );
}

/**
 * `target` with every method's lost-connection failure rethrown as a
 * transport error ({@link asTransportError}), whether the method rejects or
 * throws. A method that returns no promise (`events.subscribe`) keeps
 * returning its value as it is.
 */
export function withTransportErrors<T extends object>(target: T): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) {
    if (typeof value !== 'function') {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = function (this: unknown, ...args: unknown[]) {
      let result: unknown;
      try {
        result = value.apply(target, args);
      } catch (error) {
        throw asTransportError(error);
      }
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        return (result as Promise<unknown>).catch((error: unknown) => {
          throw asTransportError(error);
        });
      }
      return result;
    };
  }
  return wrapped as T;
}

/**
 * Whether `error` is a connection loss that guarantees the statement did not
 * commit on PostgreSQL (connecting failed or the client refused to send it).
 * Safe for retrying a non-idempotent statement such as `takeWake`.
 */
export function isUncommittedConnectionLoss(error: unknown): boolean {
  const lost = connectionLossOf(error);
  if (!lost) return false;
  if (lost.code && UNCOMMITTED_CONNECTION_CODES.has(lost.code)) return true;
  return UNCOMMITTED_CONNECTION_MESSAGES.some((msg) =>
    lost.message.startsWith(msg)
  );
}

/** First wait of {@link retryOnConnectionLoss}, doubled after each try. */
const RETRY_FIRST_DELAY_MS = 100;
/** Longest wait between two tries of {@link retryOnConnectionLoss}. */
const RETRY_MAX_DELAY_MS = 5_000;

/**
 * Run `operation` again while `shouldRetry(error)` holds (by default,
 * {@link connectionLossOf}), waiting 100 ms, doubling to 5 s (with ±20%
 * jitter), between tries. Any other error is thrown at once. A retryable error
 * is thrown once the next try would start more than `forMs` after the first
 * one, or once `signal` aborts. Only for an operation safe to repeat under
 * `shouldRetry`: with the default predicate, the server may have committed a
 * try whose reply was lost.
 */
export async function retryOnConnectionLoss<T>(
  operation: () => Promise<T>,
  {
    forMs,
    signal,
    onRetry,
    shouldRetry = (error) => connectionLossOf(error) !== undefined,
    now = () => performance.now(),
    random = Math.random,
    unref = false,
  }: {
    forMs: number;
    signal?: AbortSignal;
    /** Called with the error before each wait. */
    onRetry?: (error: unknown) => void;
    /** Whether a thrown error should be retried. Defaults to {@link connectionLossOf}. */
    shouldRetry?: (error: unknown) => boolean;
    /** Monotonic clock in milliseconds; injectable for tests. */
    now?: () => number;
    /** Uniform random in `[0, 1)`; injectable for tests. */
    random?: () => number;
    /** Unref the retry timer so background retries do not keep the process alive. */
    unref?: boolean;
  }
): Promise<T> {
  const startedAt = now();
  for (let baseDelayMs = RETRY_FIRST_DELAY_MS; ; ) {
    try {
      return await operation();
    } catch (error) {
      const delayMs = Math.round(baseDelayMs * (0.8 + 0.4 * random()));
      if (
        !shouldRetry(error) ||
        signal?.aborted ||
        now() + delayMs - startedAt > forMs
      ) {
        throw error;
      }
      onRetry?.(error);
      await abortableDelay(delayMs, signal, unref);
      if (signal?.aborted) throw error;
      baseDelayMs = Math.min(baseDelayMs * 2, RETRY_MAX_DELAY_MS);
    }
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function abortableDelay(
  ms: number,
  signal?: AbortSignal,
  unref = false
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (unref) timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

function errorFields(value: unknown): {
  code?: string;
  message?: string;
  cause?: unknown;
} {
  if (typeof value !== 'object' || value === null) return {};
  const { code, message, cause } = value as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  return {
    code: typeof code === 'string' ? code : undefined,
    message:
      typeof message === 'string' && message !== '' ? message : undefined,
    cause,
  };
}

/**
 * A database error for a log line: its message and SQLSTATE or socket code
 * only. Never the error itself, which for a pg-pool error carries the
 * client's connection parameters, the password included, and for a Drizzle
 * wrapper carries the SQL statement and its parameters.
 */
export function describeDatabaseError(error: unknown): string {
  const lost = connectionLossOf(error);
  if (lost) {
    const text = lost.message || 'connection lost';
    return `${text}${lost.code ? ` (${lost.code})` : ''}`;
  }
  if (typeof error !== 'object' || error === null) return String(error);
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    const { code, message, cause } = errorFields(current);
    if (code) return `${message ?? 'database error'} (${code})`;
    if (cause === undefined) return message ?? 'unknown error';
    current = cause;
  }
  return errorFields(error).message ?? 'unknown error';
}
