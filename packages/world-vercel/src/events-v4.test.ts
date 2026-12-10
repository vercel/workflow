import {
  EntityConflictError,
  RunExpiredError,
  ThrottleError,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import { NODE_HTTP_ENV_VAR } from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkflowRunEventV4,
  getEventV4,
  getWorkflowRunEventsV4,
  throwForErrorResponse,
} from './events-v4.js';
import { encodeFrame, V4_FRAME_CONTENT_TYPE } from './frames.js';
import {
  EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES,
  getEventsDispatcher,
} from './http-client.js';
import { REQUEST_TIMEOUT_MS } from './http-core.js';
import { RESPONSE_DEADLINE_CODE } from './response-deadline.js';
import { WORKFLOW_SERVER_URL_OVERRIDE } from './utils.js';

/**
 * The v4 client must preserve the typed-error contract of the v3
 * `makeRequest` path — the workflow runtime branches on these types
 * (`RunExpiredError.is`, `TooEarlyError.is`, the 404 → HookNotFoundError
 * translation in events.ts) for core retry/terminal-state control flow.
 */
describe('throwForErrorResponse', () => {
  const call = (
    status: number,
    body = '{"message":"boom"}',
    headers: Record<string, string> = {}
  ) => throwForErrorResponse(status, headers, body, 'createEvent', 'http://x');

  it('maps 409 to EntityConflictError', () => {
    expect(() => call(409)).toThrowError(EntityConflictError);
  });

  it('maps 410 to RunExpiredError (terminal run — runtime must not retry)', () => {
    expect(() => call(410)).toThrowError(RunExpiredError);
  });

  it('maps 425 to TooEarlyError with retryAfter from the header', () => {
    try {
      call(425, '{"message":"too early"}', { 'retry-after': '7' });
      expect.unreachable();
    } catch (err) {
      expect(TooEarlyError.is(err)).toBe(true);
      expect((err as TooEarlyError).retryAfter).toBe(7);
    }
  });

  it('maps 429 to ThrottleError with retryAfter from the header', () => {
    try {
      call(429, '{"message":"slow down"}', { 'retry-after': '30' });
      expect.unreachable();
    } catch (err) {
      expect(ThrottleError.is(err)).toBe(true);
      expect((err as ThrottleError).retryAfter).toBe(30);
    }
  });

  it('maps a firewall challenge (429 + x-vercel-mitigated: challenge) to a retryable TRANSPORT WorkflowWorldError, not ThrottleError', () => {
    // The hot event-write path (step_started included) must route a challenge
    // to the TRANSPORT path so the runtime rethrows it to the queue (backoff +
    // cap) rather than deferring it into an uncapped flat re-enqueue loop.
    try {
      call(429, '{"message":"rate limited"}', {
        'x-vercel-mitigated': 'challenge',
        'retry-after': '5',
      });
      expect.unreachable();
    } catch (err) {
      expect(ThrottleError.is(err)).toBe(false);
      expect(WorkflowWorldError.is(err)).toBe(true);
      expect((err as WorkflowWorldError).code).toBe('TRANSPORT');
      expect((err as WorkflowWorldError).status).toBe(429);
      expect((err as WorkflowWorldError).message).toContain(
        'x-vercel-mitigated=challenge'
      );
    }
  });

  it('maps 404 to WorkflowWorldError with status (hook → HookNotFoundError translation keys off this)', () => {
    try {
      call(404, '{"message":"hook not found","code":"not_found"}');
      expect.unreachable();
    } catch (err) {
      expect(WorkflowWorldError.is(err)).toBe(true);
      expect((err as WorkflowWorldError).status).toBe(404);
      expect((err as WorkflowWorldError).code).toBe('not_found');
      expect((err as WorkflowWorldError).message).toBe('hook not found');
    }
  });

  it('maps 5xx to WorkflowWorldError with status (runtime treats as retryable)', () => {
    try {
      call(503);
      expect.unreachable();
    } catch (err) {
      expect(WorkflowWorldError.is(err)).toBe(true);
      expect((err as WorkflowWorldError).status).toBe(503);
    }
  });

  it('keeps a useful message when the body is not JSON', () => {
    expect(() => call(500, 'plain text oops')).toThrowError(
      /createEvent failed: HTTP 500 plain text oops/
    );
  });
});

/**
 * Full HTTP round-trip through getWorkflowRunEventsV4 — exercises the
 * undici response-body → decodeFrames path that previously crashed in
 * Next.js webpack bundles (node:stream Readable.toWeb), and verifies
 * `config.dispatcher` is honored (it was silently ignored before).
 */
describe('getWorkflowRunEventsV4 over HTTP', () => {
  it('parses a frame stream fetched via a custom dispatcher', async () => {
    const origin = 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    const body = new TextEncoder().encode('payload-bytes');
    const frames = Buffer.concat([
      encodeFrame(
        {
          eventId: 'evnt_1',
          runId: 'wrun_1',
          eventType: 'run_created',
          createdAt: '2026-06-10T00:00:00.000Z',
          eventData: {},
        },
        body
      ),
      encodeFrame({ _end: 1, next: 'cursor-2' }, new Uint8Array(0)),
    ]);

    agent
      .get(origin)
      .intercept({ path: '/api/v4/runs/wrun_1/events', method: 'GET' })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const result = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.events).toHaveLength(1);
    expect(result.events[0].event.eventId).toBe('evnt_1');
    expect(new Uint8Array(result.events[0].body)).toEqual(body);
    expect(result.next).toBe('cursor-2');
    agent.assertNoPendingInterceptors();
  });

  it('throws when the stream ends without the end sentinel (truncated response)', async () => {
    const origin = 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    // A complete event frame but NO `{_end: 1}` sentinel — what a response
    // truncated on a frame boundary looks like. Returning this as a
    // successful page would silently drop events with hasMore=false.
    const frames = encodeFrame(
      {
        eventId: 'evnt_1',
        runId: 'wrun_1',
        eventType: 'run_created',
        createdAt: '2026-06-10T00:00:00.000Z',
        eventData: {},
      },
      new Uint8Array(0)
    );

    agent
      .get(origin)
      .intercept({ path: '/api/v4/runs/wrun_1/events', method: 'GET' })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(/end-of-stream sentinel/);
  });
});

/**
 * getEventV4 returns after the first frame. The early return must cancel the
 * response body (releasing its undici socket) without corrupting the returned
 * value or hanging — the trailing frame below is never read.
 */
describe('getEventV4 over HTTP', () => {
  it('returns the first frame and stops reading the rest', async () => {
    const origin = 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    const body = new TextEncoder().encode('event-payload');
    const frames = Buffer.concat([
      encodeFrame(
        {
          eventId: 'evnt_1',
          runId: 'wrun_1',
          eventType: 'run_created',
          createdAt: '2026-06-10T00:00:00.000Z',
          eventData: {},
        },
        body
      ),
      // Trailing bytes the reader must never need.
      encodeFrame({ eventId: 'evnt_unused' }, new Uint8Array(8)),
    ]);

    agent
      .get(origin)
      .intercept({ path: '/api/v4/runs/wrun_1/events/evnt_1', method: 'GET' })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const { event, body: returnedBody } = await getEventV4('wrun_1', 'evnt_1', {
      token: 'test-token',
      dispatcher: agent,
    });

    expect(event.eventId).toBe('evnt_1');
    expect(event.eventType).toBe('run_created');
    expect(new Uint8Array(returnedBody)).toEqual(body);
    agent.assertNoPendingInterceptors();
  });
});

describe('createWorkflowRunEventV4 over HTTP', () => {
  it('POSTs to the /events/:eventType alias and decodes the response', async () => {
    const origin = 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        // The event type rides in the URL purely as an observability hint
        // (access logs / traces); the frame meta stays authoritative.
        path: '/api/v4/runs/wrun_1/events/step_completed',
        method: 'POST',
      })
      .reply(200, encode({ step: { stepId: 'step_1', status: 'completed' } }), {
        headers: {
          'x-wf-event-id': 'evnt_1',
          'x-wf-run-id': 'wrun_1',
          'x-wf-created-at': '2026-06-10T00:00:00.000Z',
        },
      });

    const result = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'step_completed',
        specVersion: 2,
        correlationId: 'step_1',
        payload: new TextEncoder().encode('"result"'),
      },
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.eventId).toBe('evnt_1');
    expect(result.runId).toBe('wrun_1');
    expect(result.createdAt).toBe('2026-06-10T00:00:00.000Z');
    expect(result.body.step).toMatchObject({ stepId: 'step_1' });
    agent.assertNoPendingInterceptors();
  });

  it('forwards stateUpdatedAt in the frame meta (precondition guard)', async () => {
    const origin = 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    let capturedMeta: Record<string, unknown> | undefined;
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/wait_created',
        method: 'POST',
      })
      .reply(
        200,
        (opts: { body?: unknown }) => {
          const bytes = new Uint8Array(opts.body as ArrayBufferLike);
          const metaLen = new DataView(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength
          ).getUint32(0, false);
          capturedMeta = decode(bytes.subarray(4, 4 + metaLen)) as Record<
            string,
            unknown
          >;
          return encode({ wait: { waitId: 'wait_1' } });
        },
        {
          headers: {
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': '2026-06-10T00:00:00.000Z',
          },
        }
      );

    await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'wait_created',
        specVersion: 5,
        correlationId: 'wait_1',
        stateUpdatedAt: 1747742400000,
      },
      { token: 'test-token', dispatcher: agent }
    );

    expect(capturedMeta?.eventType).toBe('wait_created');
    expect(capturedMeta?.stateUpdatedAt).toBe(1747742400000);
    agent.assertNoPendingInterceptors();
  });

  it('omits stateUpdatedAt from the frame meta when not set', async () => {
    const origin = 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    let capturedMeta: Record<string, unknown> | undefined;
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/wait_created',
        method: 'POST',
      })
      .reply(
        200,
        (opts: { body?: unknown }) => {
          const bytes = new Uint8Array(opts.body as ArrayBufferLike);
          const metaLen = new DataView(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength
          ).getUint32(0, false);
          capturedMeta = decode(bytes.subarray(4, 4 + metaLen)) as Record<
            string,
            unknown
          >;
          return encode({ wait: { waitId: 'wait_1' } });
        },
        {
          headers: {
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': '2026-06-10T00:00:00.000Z',
          },
        }
      );

    await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'wait_created',
        specVersion: 5,
        correlationId: 'wait_1',
      },
      { token: 'test-token', dispatcher: agent }
    );

    expect(capturedMeta?.eventType).toBe('wait_created');
    expect('stateUpdatedAt' in (capturedMeta ?? {})).toBe(false);
    agent.assertNoPendingInterceptors();
  });
});

/**
 * The recycler in http-client only sees transport failures the v4 client
 * reports to it. This covers that wiring end to end: a `fetch()` that rejects
 * the way a wedged HTTP/2 session does must retire the shared events pool once
 * the failures reach the threshold. Without the `onTransportOutcome` hook in
 * `fetchV4` the recycler is never told anything and the pool lives forever.
 */
describe('v4 transport reports failures to the events recycler', () => {
  // There is only an undici pool to retire while the adapter owns one:
  // `WORKFLOW_NODE_HTTP` takes the request off undici and makes
  // getEventsDispatcher return `undefined`, so pin the flag off here.
  beforeEach(() => {
    vi.stubEnv(NODE_HTTP_ENV_VAR, '0');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Shape of a wedged-session rejection: `fetch` wraps undici's
  // InformationalError, so the code the recycler matches on is one `cause` down.
  const wedgedSessionError = () =>
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('HTTP/2: "stream timeout after 300"'), {
        code: 'UND_ERR_INFO',
      }),
    });

  // A read held in undici's pool has no stream and so no stream timeout. The
  // response deadline is the only thing that ends it.
  it('fails a read that gets no response within the request timeout', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal as AbortSignal;
            signal.addEventListener('abort', () => reject(signal.reason));
          })
      );

      // A caller-supplied dispatcher keeps this failure out of the shared
      // recycler's count, which the tests below assert on.
      const read = getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: {} }
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
      const early = await Promise.race([read, Promise.resolve('pending')]);
      expect(early).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);

      const rejection = await read;
      expect(WorkflowWorldError.is(rejection)).toBe(true);
      expect(rejection).toMatchObject({
        code: 'TIMEOUT',
        cause: { code: RESPONSE_DEADLINE_CODE },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rebuilds the shared pool after repeated stream timeouts', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(wedgedSessionError());

    // No `dispatcher` in the config: the request must resolve the shared one,
    // which is what the recycler owns.
    const before = getEventsDispatcher({ token: 'test-token' });

    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES; i++) {
      await expect(
        getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
      ).rejects.toMatchObject({
        name: 'WorkflowWorldError',
        code: 'TRANSPORT',
      });
      // Still the same pool until the threshold is reached.
      if (i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES - 1) {
        expect(getEventsDispatcher({ token: 'test-token' })).toBe(before);
      }
    }

    expect(getEventsDispatcher({ token: 'test-token' })).not.toBe(before);
  });

  it('rebuilds the shared pool when the response body times out after headers', async () => {
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    // The preceding test intentionally rebuilt the process-global pool. Move
    // beyond its anti-thrash cooldown so this test exercises its own threshold.
    vi.setSystemTime(now + 60_000);
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(wedgedSessionError());
            },
          }),
          {
            headers: {
              'content-type': V4_FRAME_CONTENT_TYPE,
              'x-wf-event-id': 'evnt_1',
              'x-wf-run-id': 'wrun_1',
              'x-wf-created-at': new Date().toISOString(),
            },
          }
        )
    );

    const before = getEventsDispatcher({ token: 'test-token' });

    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES; i++) {
      await expect(
        createWorkflowRunEventV4(
          {
            runId: 'wrun_1',
            eventType: 'run_created',
            specVersion: 3,
          },
          { token: 'test-token' }
        )
      ).rejects.toMatchObject({
        name: 'WorkflowWorldError',
        code: 'TRANSPORT',
        cause: expect.objectContaining({ message: 'fetch failed' }),
      });
      if (i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES - 1) {
        expect(getEventsDispatcher({ token: 'test-token' })).toBe(before);
      }
    }

    expect(getEventsDispatcher({ token: 'test-token' })).not.toBe(before);
  });

  it.each([
    'pre-header',
    'post-header',
  ])('keeps %s HTTP/2 session failures retryable and rebuilds the shared pool', async (phase) => {
    const now = Date.now();
    // The preceding tests rebuilt the process-global pool as late as
    // `now + 60_000`; stay clear of its anti-thrash cooldown.
    vi.spyOn(Date, 'now').mockReturnValue(
      now + (phase === 'pre-header' ? 100_000 : 120_000)
    );
    const error = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Session received GOAWAY'), {
        code: 'ERR_HTTP2_GOAWAY_SESSION',
      }),
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockImplementation(async () => {
        if (phase === 'pre-header') throw error;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(error);
            },
          }),
          { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
        );
      });

    // A completed response resets any failure streak from earlier requests
    // that used this process-wide pool, even when the HTTP status is an error.
    await expect(
      getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
    ).rejects.toMatchObject({ status: 404 });

    const before = getEventsDispatcher({ token: 'test-token' });
    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES; i++) {
      const rejection = await getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token' }
      ).catch((cause: unknown) => cause);
      expect(rejection).toMatchObject({
        name: 'WorkflowWorldError',
        code: 'TRANSPORT',
      });
      expect(rejection).toHaveProperty('cause', error);
      if (i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES - 1) {
        expect(getEventsDispatcher({ token: 'test-token' })).toBe(before);
      }
    }
    expect(getEventsDispatcher({ token: 'test-token' })).not.toBe(before);
  });
});

/**
 * A rejection from `fetch` means no response was produced, which is a
 * transport failure regardless of what the cause chain says. Left raw, a
 * `TypeError: fetch failed` reaches the runtime as an ordinary throw:
 * `classifyRunError` reads it as USER_ERROR and the queue never redelivers
 * the run, so a backend blip fails the run and blames customer code.
 */
describe('v4 transport wraps pre-response failures the allowlist misses', () => {
  beforeEach(() => {
    vi.stubEnv(NODE_HTTP_ENV_VAR, '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('maps a bare `TypeError: fetch failed` to a TRANSPORT failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed')
    );

    const rejection = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: {} }
    ).catch((e) => e);

    expect(rejection).toMatchObject({
      name: 'WorkflowWorldError',
      code: 'TRANSPORT',
    });
    expect(rejection.message).toContain('transport failure');
  });

  it.skipIf(WORKFLOW_SERVER_URL_OVERRIDE !== '')(
    'rejects a credential-bearing backend URL without dispatch or retry',
    async () => {
      vi.stubEnv(
        'VERCEL_WORKFLOW_SERVER_URL',
        'http://user:password@127.0.0.1'
      );
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const rejection = await getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token' }
      ).catch((error: unknown) => error);

      expect(rejection).toMatchObject({
        name: 'TypeError',
        message: 'HTTP(S) URLs with embedded credentials are unsupported',
      });
      expect(WorkflowWorldError.is(rejection)).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it('preserves unsupported headers from the backend configuration as non-retryable', async () => {
    vi.stubEnv('VERCEL_WORKFLOW_SERVER_URL', 'http://127.0.0.1:12345');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const rejection = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      {
        token: 'test-token',
        headers: { Expect: '100-continue' },
      }
    ).catch((error: unknown) => error);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect(fetchSpy.mock.results[0].value).rejects.toBe(rejection);
    expect(rejection).toMatchObject({
      name: 'TypeError',
      cause: { code: 'UND_ERR_NOT_SUPPORTED' },
    });
    expect(WorkflowWorldError.is(rejection)).toBe(false);
  });

  it('maps an unrecognized post-header write failure to a TRANSPORT failure', async () => {
    const sessionFailure = Object.assign(
      new Error('The session has been destroyed'),
      { code: 'ERR_HTTP2_GOAWAY_SESSION' }
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(sessionFailure);
          },
        }),
        {
          status: 200,
          headers: {
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': '2026-06-10T00:00:00.000Z',
          },
        }
      )
    );

    const rejection = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'step_completed',
        specVersion: 6,
        correlationId: 'step_1',
      },
      { token: 'test-token', dispatcher: {} }
    ).catch((error: unknown) => error);

    expect(rejection).toMatchObject({
      name: 'WorkflowWorldError',
      code: 'TRANSPORT',
      cause: sessionFailure,
    });
  });

  it('rethrows a request-construction fault unchanged', async () => {
    const constructionFault = Object.assign(
      new TypeError('Failed to parse URL from nonsense'),
      {
        cause: Object.assign(new TypeError('Invalid URL'), {
          code: 'ERR_INVALID_URL',
        }),
      }
    );
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(constructionFault);

    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: {} }
      )
    ).rejects.toBe(constructionFault);
  });
});
