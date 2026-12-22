import { describe, expect, test } from 'vitest';
import {
  ERROR_SLUGS,
  LockConcurrencyTooHighError,
  LockFailedError,
  LockLostError,
  LockWaitError,
  LockWaitlistFullError,
  TooEarlyError,
  WorkflowError,
} from './index.js';

describe('LockConcurrencyTooHighError', () => {
  test("carries the key, the concurrency asked for and the World's maximum", () => {
    const err = new LockConcurrencyTooHighError('stripe', 300, 256);
    expect(err).toBeInstanceOf(WorkflowError);
    expect(err.name).toBe('LockConcurrencyTooHighError');
    expect(err.key).toBe('stripe');
    expect(err.concurrency).toBe(300);
    expect(err.maxConcurrency).toBe(256);
    expect(ERROR_SLUGS.LOCK_CONCURRENCY_TOO_HIGH).toBe(
      'lock-concurrency-too-high'
    );
  });

  test('says what was asked for and what the World accepts', () => {
    const err = new LockConcurrencyTooHighError('stripe', 300, 256);
    expect(err.message).toBe(
      [
        'Lock "stripe" asked for concurrency 300, but this World accepts at most 256',
        '╰▶ docs: https://workflow-sdk.dev/err/lock-concurrency-too-high',
      ].join('\n')
    );
  });

  test('leaves maxConcurrency unset when the World did not send it', () => {
    const err = new LockConcurrencyTooHighError('stripe', 300);
    expect(err.maxConcurrency).toBeUndefined();
    expect(err.message).toMatch(
      /^Lock "stripe" asked for concurrency 300, which is more than this World accepts/
    );
  });

  test('is() recognizes it by name, across realms', () => {
    expect(
      LockConcurrencyTooHighError.is(new LockConcurrencyTooHighError('k', 2))
    ).toBe(true);
    const plain = Object.assign(new Error('x'), {
      name: 'LockConcurrencyTooHighError',
    });
    expect(LockConcurrencyTooHighError.is(plain)).toBe(true);
    expect(LockConcurrencyTooHighError.is(new LockWaitlistFullError('k'))).toBe(
      false
    );
    expect(LockConcurrencyTooHighError.is({ name: 'nope' })).toBe(false);
  });

  test('is registered on globalThis for revivers', () => {
    expect(
      (globalThis as Record<symbol, unknown>)[
        Symbol.for('@workflow/errors//LockConcurrencyTooHighError')
      ]
    ).toBe(LockConcurrencyTooHighError);
  });
});

describe('LockLostError', () => {
  test('carries the key, the fencing token and when the lease ran out', () => {
    const at = new Date('2026-12-11T10:00:00.000Z');
    const err = new LockLostError('stripe', 7, at);
    expect(err).toBeInstanceOf(WorkflowError);
    expect(err.name).toBe('LockLostError');
    expect(err.key).toBe('stripe');
    expect(err.fencingToken).toBe(7);
    expect(err.leaseExpiresAt).toBeInstanceOf(Date);
    expect(+err.leaseExpiresAt).toBe(+at);
    expect(err.reason).toBe('lease_expired');
    expect(ERROR_SLUGS.LOCK_LOST).toBe('lock-lost');
  });

  test('says when the lease ran out, and that nothing more runs under it', () => {
    const err = new LockLostError(
      'stripe',
      7,
      new Date('2026-12-11T10:00:00.000Z')
    );
    expect(err.message).toBe(
      [
        'Lock "stripe": its lease expired at 2026-12-11T10:00:00.000Z while held. A step that was already running could finish, but nothing more can run under it',
        '╰▶ docs: https://workflow-sdk.dev/err/lock-lost',
      ].join('\n')
    );
  });

  test('names no time it cannot read', () => {
    const err = new LockLostError('stripe', 7, new Date(Number.NaN));
    expect(err.message).toMatch(
      /^Lock "stripe": its lease expired at an unknown time while held/
    );
  });

  test('is() recognizes it by name, and not the other lock errors', () => {
    expect(LockLostError.is(new LockLostError('k', 1, new Date(0)))).toBe(true);
    expect(LockLostError.is(new LockFailedError('k', 'expired'))).toBe(false);
    expect(
      (globalThis as Record<symbol, unknown>)[
        Symbol.for('@workflow/errors//LockLostError')
      ]
    ).toBe(LockLostError);
  });
});

describe('LockFailedError', () => {
  test("carries the key and the World's reason", () => {
    const err = new LockFailedError('stripe', 'some_future_reason');
    expect(err).toBeInstanceOf(WorkflowError);
    expect(err).not.toBeInstanceOf(LockLostError);
    expect(err.name).toBe('LockFailedError');
    expect(err.key).toBe('stripe');
    expect(err.reason).toBe('some_future_reason');
    expect(err.message).toMatch(
      /^Lock "stripe" failed before it was held \(some_future_reason\)/
    );
    expect(err.message).toContain(
      `docs: https://workflow-sdk.dev/err/${ERROR_SLUGS.LOCK_FAILED}`
    );
    expect(ERROR_SLUGS.LOCK_FAILED).toBe('lock-failed');
  });

  test('is() recognizes it by name, and not the other lock errors', () => {
    expect(LockFailedError.is(new LockFailedError('k', 'r'))).toBe(true);
    expect(LockFailedError.is(new LockLostError('k', 1, new Date(0)))).toBe(
      false
    );
    expect(
      (globalThis as Record<symbol, unknown>)[
        Symbol.for('@workflow/errors//LockFailedError')
      ]
    ).toBe(LockFailedError);
  });
});

describe('LockWaitError', () => {
  test('is a LockFailedError with reason held, and its own message and slug', () => {
    const err = new LockWaitError('drain:1');
    expect(err).toBeInstanceOf(LockFailedError);
    expect(err).toBeInstanceOf(WorkflowError);
    expect(err.name).toBe('LockWaitError');
    expect(err.key).toBe('drain:1');
    expect(err.reason).toBe('held');
    expect(err.message).toBe(
      [
        'Lock "drain:1" had no free slot, and the call asked not to wait for one ({ wait: false })',
        '╰▶ docs: https://workflow-sdk.dev/err/lock-wait',
      ].join('\n')
    );
    expect(ERROR_SLUGS.LOCK_WAIT).toBe('lock-wait');
  });

  test('is() recognizes it by name; LockFailedError.is() also accepts it', () => {
    const err = new LockWaitError('k');
    expect(LockWaitError.is(err)).toBe(true);
    expect(LockFailedError.is(err)).toBe(true);
    expect(LockWaitError.is(new LockFailedError('k', 'held'))).toBe(false);
    expect(LockWaitError.is(new LockWaitlistFullError('k'))).toBe(false);
    expect(
      (globalThis as Record<symbol, unknown>)[
        Symbol.for('@workflow/errors//LockWaitError')
      ]
    ).toBe(LockWaitError);
  });
});

describe('a lock key in an error message', () => {
  test('is escaped, so a key with line breaks forges no log line', () => {
    const esc = String.fromCharCode(27);
    const key = `k\n[workflow-sdk] forged\r${esc}[2K`;
    for (const err of [
      new LockWaitlistFullError(key),
      new LockLostError(key, 3, new Date(0)),
      new LockConcurrencyTooHighError(key, 300),
      new LockConcurrencyTooHighError(key, 300, 256),
      new LockFailedError(key, 'some_reason'),
      new LockWaitError(key),
    ]) {
      // The message's own lines: what it says, then its docs link.
      const [said, ...rest] = err.message.split('\n');
      expect(said).toContain(JSON.stringify(key));
      expect(rest.every((line) => line.includes('docs:'))).toBe(true);
      expect(err.message).not.toContain('\r');
      expect(err.message).not.toContain(esc);
      // The key itself is kept as it was.
      expect(err.key).toBe(key);
    }
  });
});

describe('TooEarlyError lockTick', () => {
  test('carries the lock tick of a waiting call, and none without one', () => {
    const tick = { id: 'lt:1', at: 1_900_000_000_000 };
    expect(
      new TooEarlyError('waiting', { retryAfter: 900, lockTick: tick }).lockTick
    ).toEqual(tick);
    expect(
      new TooEarlyError('waiting', { retryAfter: 1 }).lockTick
    ).toBeUndefined();
  });
});
