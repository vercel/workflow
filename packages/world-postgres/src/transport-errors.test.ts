import { WorkflowWorldError } from '@workflow/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  asTransportError,
  connectionLossOf,
  describeDatabaseError,
  isUncommittedConnectionLoss,
  retryOnConnectionLoss,
  withTransportErrors,
} from './transport-errors.js';

/** A driver error as `pg` raises it, optionally wrapped as Drizzle does. */
function pgError(message: string, code?: string) {
  return Object.assign(new Error(message), code ? { code } : {});
}
function drizzleWrapped(cause: unknown) {
  return Object.assign(
    new Error(
      'Failed query: insert into "workflow"."workflow_events" values ($1)\nparams: secret-payload'
    ),
    { cause }
  );
}

describe('connectionLossOf', () => {
  it.each([
    ['connection failure (08006)', pgError('connection failure', '08006')],
    [
      'admin shutdown (57P01)',
      pgError('terminating connection due to administrator command', '57P01'),
    ],
    [
      'a server starting up (57P03)',
      pgError('the database system is starting up', '57P03'),
    ],
    ['a reset socket', pgError('read ECONNRESET', 'ECONNRESET')],
    ['a refused socket', pgError('connect ECONNREFUSED', 'ECONNREFUSED')],
    ['a dropped client', pgError('Connection terminated unexpectedly')],
    [
      'a pool that could not connect',
      pgError('timeout exceeded when trying to connect'),
    ],
    ['a client connect timeout', pgError('timeout expired')],
    [
      'a lost connection behind a Drizzle error',
      drizzleWrapped(pgError('Connection terminated unexpectedly')),
    ],
  ])('recognizes %s', (_label, error) => {
    expect(connectionLossOf(error)).toBeDefined();
  });

  it.each([
    ['a serialization failure', pgError('could not serialize access', '40001')],
    ['a deadlock', pgError('deadlock detected', '40P01')],
    ['a unique violation', pgError('duplicate key value', '23505')],
    [
      'a client the World closed',
      pgError('Client was closed and is not queryable'),
    ],
    ['a plain error', new Error('nope')],
    ['a non-error', 'Connection terminated'],
  ])('does not take %s for connection loss', (_label, error) => {
    expect(connectionLossOf(error)).toBeUndefined();
  });
});

describe('asTransportError', () => {
  it('maps a lost connection to a TRANSPORT World error, without the statement or the client', () => {
    const driver = Object.assign(
      pgError('terminating connection due to administrator command', '57P01'),
      { client: { connectionParameters: { password: 'hunter2' } } }
    );
    const mapped = asTransportError(drizzleWrapped(driver));

    expect(WorkflowWorldError.is(mapped)).toBe(true);
    expect(mapped).toMatchObject({ code: 'TRANSPORT' });
    expect((mapped as Error).message).toBe(
      'PostgreSQL connection lost (57P01): terminating connection due to administrator command'
    );
    expect((mapped as Error).cause).toBeUndefined();
    expect(JSON.stringify(mapped)).not.toContain('hunter2');
    expect((mapped as Error).message).not.toContain('secret-payload');
  });

  it('leaves World errors and other errors as they are', () => {
    const world = new WorkflowWorldError('busy', { status: 503 });
    const other = pgError('duplicate key value', '23505');
    expect(asTransportError(world)).toBe(world);
    expect(asTransportError(other)).toBe(other);
  });
});

describe('withTransportErrors', () => {
  const lost = () => pgError('Connection terminated unexpectedly');

  it('maps a rejection and a synchronous throw, and keeps `this`', async () => {
    const target = {
      factor: 2,
      async double(n: number) {
        return n * this.factor;
      },
      async rejects(): Promise<never> {
        throw lost();
      },
      throws(): never {
        throw lost();
      },
    };
    const wrapped = withTransportErrors(target);

    await expect(wrapped.double(21)).resolves.toBe(42);
    await expect(wrapped.rejects()).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      code: 'TRANSPORT',
    });
    expect(() => wrapped.throws()).toThrow(
      expect.objectContaining({ code: 'TRANSPORT' })
    );
  });

  it('returns what a method that is not async returns, as it is', () => {
    const unsubscribe = () => {};
    const wrapped = withTransportErrors({
      subscribe: () => unsubscribe,
      label: 'events',
    });
    expect(wrapped.subscribe()).toBe(unsubscribe);
    expect(wrapped.label).toBe('events');
  });
});

describe('isUncommittedConnectionLoss', () => {
  it.each([
    ['ECONNREFUSED', pgError('connect ECONNREFUSED', 'ECONNREFUSED')],
    ['EHOSTUNREACH', pgError('connect EHOSTUNREACH', 'EHOSTUNREACH')],
    ['57P03', pgError('the database system is starting up', '57P03')],
    ['08001', pgError('unable to establish connection', '08001')],
    ['08004', pgError('rejected connection', '08004')],
    [
      'pool connect timeout',
      pgError('timeout exceeded when trying to connect'),
    ],
    ['client connect timeout', pgError('timeout expired')],
    [
      'terminated due to connection timeout',
      pgError('Connection terminated due to connection timeout'),
    ],
    [
      'previously errored client',
      pgError('Client has encountered a connection error and is not queryable'),
    ],
  ])('recognizes pre-send failure %s', (_label, error) => {
    expect(isUncommittedConnectionLoss(error)).toBe(true);
  });

  it.each([
    [
      '57P01 (may have committed before FATAL)',
      pgError('terminating connection due to administrator command', '57P01'),
    ],
    ['57P02', pgError('terminating connection due to crash', '57P02')],
    ['08006', pgError('connection failure', '08006')],
    ['ECONNRESET', pgError('read ECONNRESET', 'ECONNRESET')],
    ['ETIMEDOUT', pgError('read ETIMEDOUT', 'ETIMEDOUT')],
    [
      'Connection terminated unexpectedly',
      pgError('Connection terminated unexpectedly'),
    ],
    ['non-connection error', pgError('refused', 'P0001')],
  ])('treats %s as ambiguous or non-connection', (_label, error) => {
    expect(isUncommittedConnectionLoss(error)).toBe(false);
  });
});

describe('retryOnConnectionLoss', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const lost = () => pgError('terminating connection', '57P01');

  it('tries again after a lost connection, waiting longer each time', async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(lost())
      .mockRejectedValueOnce(lost())
      .mockRejectedValueOnce(lost())
      .mockResolvedValue('released');
    const onRetry = vi.fn();
    const result = retryOnConnectionLoss(operation, {
      forMs: 60_000,
      onRetry,
      random: () => 0.5,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(operation).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(operation).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(199);
    expect(operation).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(operation).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(400);
    await expect(result).resolves.toBe('released');
    expect(operation).toHaveBeenCalledTimes(4);
    expect(onRetry).toHaveBeenCalledTimes(3);
  });

  it('applies ±20% jitter to the backoff delay', async () => {
    const lowOp = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(lost())
      .mockResolvedValue('ok');
    const low = retryOnConnectionLoss(lowOp, {
      forMs: 60_000,
      random: () => 0,
    });
    await vi.advanceTimersByTimeAsync(79);
    expect(lowOp).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(low).resolves.toBe('ok');
    expect(lowOp).toHaveBeenCalledTimes(2);

    const highOp = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(lost())
      .mockResolvedValue('ok');
    const high = retryOnConnectionLoss(highOp, {
      forMs: 60_000,
      random: () => 1,
    });
    await vi.advanceTimersByTimeAsync(119);
    expect(highOp).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(high).resolves.toBe('ok');
    expect(highOp).toHaveBeenCalledTimes(2);
  });

  it('waits at most 5 seconds between tries (before jitter)', async () => {
    const operation = vi.fn<() => Promise<void>>().mockRejectedValue(lost());
    const result = retryOnConnectionLoss(operation, {
      forMs: 60_000,
      random: () => 0.5,
    });
    result.catch(() => {});
    // 100, 200, 400, 800, 1600, 3200, then 5000 ms.
    await vi.advanceTimersByTimeAsync(6_300);
    expect(operation).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(operation).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(operation).toHaveBeenCalledTimes(8);
  });

  it('throws any other error at once, and respects a custom shouldRetry', async () => {
    const refused = pgError('lease release refused', 'P0001');
    const operation = vi.fn<() => Promise<void>>().mockRejectedValue(refused);
    await expect(
      retryOnConnectionLoss(operation, { forMs: 60_000 })
    ).rejects.toBe(refused);
    expect(operation).toHaveBeenCalledTimes(1);

    const ambiguous = pgError('Connection terminated unexpectedly');
    const nonIdempotent = vi
      .fn<() => Promise<void>>()
      .mockRejectedValue(ambiguous);
    await expect(
      retryOnConnectionLoss(nonIdempotent, {
        forMs: 60_000,
        shouldRetry: isUncommittedConnectionLoss,
      })
    ).rejects.toBe(ambiguous);
    expect(nonIdempotent).toHaveBeenCalledTimes(1);
  });

  it('gives up once the next try would start after forMs', async () => {
    const error = lost();
    const operation = vi.fn<() => Promise<void>>().mockRejectedValue(error);
    const result = retryOnConnectionLoss(operation, {
      forMs: 350,
      random: () => 0.5,
    });
    const settled = expect(result).rejects.toBe(error);
    // Tries at 0, 100 and 300 ms; the next would start at 700 ms.
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('gives up when the signal aborts during a wait without another try', async () => {
    const error = lost();
    const operation = vi.fn<() => Promise<void>>().mockRejectedValue(error);
    const controller = new AbortController();
    const result = retryOnConnectionLoss(operation, {
      forMs: Number.POSITIVE_INFINITY,
      signal: controller.signal,
      random: () => 0.5,
    });
    const settled = expect(result).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await settled;
    // Aborting during the wait rejects immediately without calling operation again.
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('stops immediately if onRetry aborts the signal', async () => {
    const error = lost();
    const operation = vi.fn<() => Promise<void>>().mockRejectedValue(error);
    const controller = new AbortController();
    const result = retryOnConnectionLoss(operation, {
      forMs: Number.POSITIVE_INFINITY,
      signal: controller.signal,
      onRetry: () => controller.abort(),
    });
    await expect(result).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
  });
});

describe('describeDatabaseError', () => {
  it('names only the message and code, not the client or Drizzle statement/params', () => {
    const error = Object.assign(
      pgError('connect ECONNREFUSED', 'ECONNREFUSED'),
      {
        client: { connectionParameters: { password: 'secret' } },
      }
    );
    expect(describeDatabaseError(error)).toBe(
      'connect ECONNREFUSED (ECONNREFUSED)'
    );
    expect(describeDatabaseError(pgError('refused', 'P0001'))).toBe(
      'refused (P0001)'
    );
    expect(
      describeDatabaseError(
        drizzleWrapped(pgError('duplicate key value', '23505'))
      )
    ).toBe('duplicate key value (23505)');
    const agg = Object.assign(new AggregateError([], ''), {
      code: 'ECONNREFUSED',
    });
    expect(describeDatabaseError(agg)).toBe('connection lost (ECONNREFUSED)');
    expect(describeDatabaseError('nope')).toBe('nope');
  });
});
