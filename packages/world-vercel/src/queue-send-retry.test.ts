import { AsyncLocalStorage } from 'node:async_hooks';
import { DeliveryWatch, ensureDeliveryWatchStorage } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUEUE_REQUEST_DEADLINE_CODE } from './queue-request-deadline.js';
import {
  QUEUE_SEND_MAX_ATTEMPTS,
  QUEUE_SEND_RETRY_BUDGET_MS,
  queueSendRetryDelayMs,
  withQueueSendRetry,
} from './queue-send-retry.js';

/** What undici's `fetch` rejects with when a pooled socket was closed. */
function socketClosed(): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('other side closed'), {
      code: 'UND_ERR_SOCKET',
    }),
  });
}

function connectionReset(): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });
}

function queueError(name: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(name), { name, ...extra });
}

describe('queueSendRetryDelayMs', () => {
  it.each([
    ['a closed pooled socket', socketClosed()],
    ['a connection reset', connectionReset()],
    [
      'the queue-request deadline',
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('Queue request exceeded its deadline'), {
          code: QUEUE_REQUEST_DEADLINE_CODE,
        }),
      }),
    ],
    ['a 5xx', queueError('InternalServerError')],
    ['a consumer-discovery 502', queueError('ConsumerDiscoveryError')],
    ['a 429 without Retry-After', queueError('TooManyRequestsError')],
  ])('re-sends after %s', (_, error) => {
    expect(queueSendRetryDelayMs(error, 0)).toBeGreaterThan(0);
  });

  it.each([
    ['a 400', queueError('BadRequestError')],
    ['a 401', queueError('UnauthorizedError')],
    ['a 403', queueError('ForbiddenError')],
    ['a 413', queueError('PayloadTooLargeError')],
    ['an unclassified error', new Error('boom')],
    ['a request that was never formed', new TypeError('Invalid URL')],
  ])('does not re-send after %s', (_, error) => {
    expect(queueSendRetryDelayMs(error, 0)).toBeUndefined();
  });

  it("waits out a 429's Retry-After up to a ceiling", () => {
    expect(
      queueSendRetryDelayMs(
        queueError('TooManyRequestsError', { retryAfter: 2 }),
        0
      )
    ).toBeGreaterThanOrEqual(2000);
    expect(
      queueSendRetryDelayMs(
        queueError('TooManyRequestsError', { retryAfter: 60 }),
        0
      )
    ).toBeUndefined();
  });
});

describe('withQueueSendRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('re-sends a send whose socket was closed, and returns its result', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(socketClosed())
      .mockResolvedValueOnce({ messageId: 'msg-1' });
    const onRetry = vi.fn();

    const result = withQueueSendRetry(send, { onRetry });
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual({ messageId: 'msg-1' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('throws the last error once its attempts run out', async () => {
    const send = vi.fn().mockImplementation(async () => {
      throw connectionReset();
    });

    const result = withQueueSendRetry(send);
    const settled = expect(result).rejects.toThrow('fetch failed');
    await vi.runAllTimersAsync();

    await settled;
    expect(send).toHaveBeenCalledTimes(QUEUE_SEND_MAX_ATTEMPTS);
  });

  it('reports a send that still failed after its re-sends', async () => {
    const send = vi.fn().mockImplementation(async () => {
      throw connectionReset();
    });
    const onExhausted = vi.fn();

    const result = withQueueSendRetry(send, { onExhausted });
    const settled = expect(result).rejects.toThrow('fetch failed');
    await vi.runAllTimersAsync();

    await settled;
    expect(onExhausted).toHaveBeenCalledOnce();
    expect(onExhausted.mock.calls[0]?.[1]).toBe(QUEUE_SEND_MAX_ATTEMPTS);
  });

  it('does not report a send that was never re-sent', async () => {
    const onExhausted = vi.fn();
    await expect(
      withQueueSendRetry(
        vi.fn().mockRejectedValue(queueError('BadRequestError')),
        { onExhausted }
      )
    ).rejects.toThrow('BadRequestError');
    expect(onExhausted).not.toHaveBeenCalled();
  });

  it('sends once when the queue refused the message', async () => {
    const send = vi.fn().mockRejectedValue(queueError('BadRequestError'));

    await expect(withQueueSendRetry(send)).rejects.toThrow('BadRequestError');
    expect(send).toHaveBeenCalledOnce();
  });

  it('starts no retry past its budget', async () => {
    // A send that hangs until its deadline, every time.
    const send = vi.fn().mockImplementation(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, QUEUE_SEND_RETRY_BUDGET_MS)
      );
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('deadline'), {
          code: QUEUE_REQUEST_DEADLINE_CODE,
        }),
      });
    });

    const result = withQueueSendRetry(send);
    const settled = expect(result).rejects.toThrow('fetch failed');
    await vi.runAllTimersAsync();

    await settled;
    expect(send).toHaveBeenCalledOnce();
  });
});

// The delivery watchdog abandons a delivery whose handler is still pending in
// the process. A request it has on the wire finishes; it starts no other.
describe('withQueueSendRetry in a delivery the watchdog abandoned', () => {
  const stalled = Object.assign(new Error('stalled'), {
    name: 'DeliveryStalledError',
  });
  const delivery = () => {
    ensureDeliveryWatchStorage(() => new AsyncLocalStorage<DeliveryWatch>());
    return new DeliveryWatch({ limitMs: 60_000, onExpire: () => {} });
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not re-send a send whose attempt in flight fails after the abandonment', async () => {
    const watch = delivery();
    const inFlight = Promise.withResolvers<string>();
    const send = vi.fn(() => inFlight.promise);
    const onRetry = vi.fn();
    // Started by the delivery, while it was live.
    const sent = watch.run(() => withQueueSendRetry(send, { onRetry }));
    const outcome = sent.catch((error: unknown) => error);

    watch.abort(stalled);
    // Read from a context that belongs to no delivery: the check is about
    // the delivery that started the send.
    inFlight.reject(socketClosed());
    await vi.runAllTimersAsync();

    expect(await outcome).toBe(stalled);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('does not re-send after a backoff the delivery was abandoned during', async () => {
    const watch = delivery();
    const send = vi.fn(async (): Promise<string> => {
      throw socketClosed();
    });
    const outcome = watch
      .run(() => withQueueSendRetry(send))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);

    watch.abort(stalled);
    await vi.runAllTimersAsync();
    expect(await outcome).toBe(stalled);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('starts no send at all once its delivery was abandoned', async () => {
    const watch = delivery();
    watch.abort(stalled);
    const send = vi.fn(async () => 'sent');
    await expect(watch.run(() => withQueueSendRetry(send))).rejects.toBe(
      stalled
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('still re-sends for a delivery that is live, and for another delivery', async () => {
    const abandoned = delivery();
    abandoned.abort(stalled);
    const live = delivery();
    let calls = 0;
    const send = vi.fn(async () => {
      if (++calls === 1) throw socketClosed();
      return 'sent';
    });
    // Started by the live delivery; continued while the abandoned one is
    // the current context.
    const sent = live.run(() => withQueueSendRetry(send));
    await abandoned.run(() => vi.runAllTimersAsync());
    await expect(sent).resolves.toBe('sent');
    expect(send).toHaveBeenCalledTimes(2);
    live.stop();
  });
});
