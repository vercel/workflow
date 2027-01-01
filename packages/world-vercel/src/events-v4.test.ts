import { Buffer } from 'node:buffer';
import {
  CorruptedEventLogError,
  EntityConflictError,
  PreconditionFailedError,
  RunExpiredError,
  StreamError,
  ThrottleError,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import type { AnyEventRequest } from '@workflow/world';
import { NODE_HTTP_ENV_VAR } from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AfterCommitError, isRetryableEventPostError } from './event-retry.js';
import { createWorkflowRunEventBatch, splitEventDataForV4 } from './events.js';
import {
  createWorkflowRunEventsBatchV4,
  createWorkflowRunEventV4,
  createWorkflowRunStartedEventV4,
  getEventsByCorrelationIdV4,
  getEventV4,
  getWorkflowRunEventsV4,
  throwForErrorResponse,
} from './events-v4.js';
import { encodeFrame, V4_FRAME_CONTENT_TYPE } from './frames.js';
import { getDeadline } from './get-deadline.js';
import {
  EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES,
  getEventsDispatcher,
} from './http-client.js';
import { RESPONSE_DEADLINE_CODE } from './response-deadline.js';
import { WORKFLOW_SERVER_URL_OVERRIDE } from './utils.js';

vi.mock('./get-deadline.js', () => ({
  getDeadline: vi.fn(async () => undefined),
}));

const CREATED_AT = '2026-06-10T00:00:00.000Z';

function createEventBody(
  event: AnyEventRequest,
  entities: Record<string, unknown> = {}
) {
  return encode({
    event: {
      ...event,
      eventId: 'evnt_1',
      runId: 'wrun_1',
      createdAt: CREATED_AT,
    },
    ...entities,
  });
}

const runningRun = {
  runId: 'wrun_1',
  status: 'running',
  deploymentId: 'dpl_1',
  workflowName: 'workflow',
  startedAt: CREATED_AT,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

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

  describe('lock refusals', () => {
    const handoff = {
      runId: 'wrun_2',
      correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
      fencingToken: 129,
      deploymentId: 'dpl_2',
      workflowName: 'w',
    };
    const retryAt = '2026-06-10T00:01:05.250Z';
    const notGranted = {
      success: false,
      error: 'lock-not-granted',
      message: 'lock_1 is still waiting for a slot',
      details: { retryAt, waitMs: 65_250 },
      lockHandoffs: [handoff],
    };
    const thrown = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      expect.unreachable();
    };

    it('maps 425 lock-not-granted to TooEarlyError with retryAt and the handoffs', () => {
      for (const [headers, body] of [
        [{ 'retry-after': '66' }, JSON.stringify(notGranted)],
        [
          { 'retry-after': '66', 'content-type': 'application/cbor' },
          encode(notGranted),
        ],
      ] as const) {
        const err = thrown(() =>
          throwForErrorResponse(425, headers, body, 'createEvent', 'http://x')
        );
        expect(TooEarlyError.is(err)).toBe(true);
        const tooEarly = err as TooEarlyError;
        expect(tooEarly.retryAfter).toBe(66);
        expect(tooEarly.retryAt).toEqual(new Date(retryAt));
        expect(tooEarly.lockHandoffs).toEqual([handoff]);
        expect(tooEarly.message).toBe('lock_1 is still waiting for a slot');
      }
    });

    it('maps 425 lock-not-granted with a top-level lockTick to TooEarlyError carrying it', () => {
      const lockTick = { id: 'lt:p1:3f:07', at: 1_781_049_605_000 };
      for (const [headers, body] of [
        [{ 'retry-after': '900' }, JSON.stringify({ ...notGranted, lockTick })],
        [
          { 'retry-after': '900', 'content-type': 'application/cbor' },
          encode({ ...notGranted, lockTick }),
        ],
        // Also read from `details`, though the World sends it at the top.
        [
          { 'retry-after': '900' },
          JSON.stringify({
            ...notGranted,
            details: { ...notGranted.details, lockTick },
          }),
        ],
      ] as const) {
        const err = thrown(() =>
          throwForErrorResponse(425, headers, body, 'createEvent', 'http://x')
        ) as TooEarlyError;
        expect(TooEarlyError.is(err)).toBe(true);
        expect(err.lockTick).toEqual(lockTick);
        expect(err.retryAt).toEqual(new Date(retryAt));
        expect(err.lockHandoffs).toEqual([handoff]);
      }
      // Absent (an older World) or malformed: no tick.
      expect(
        (thrown(() => call(425, JSON.stringify(notGranted))) as TooEarlyError)
          .lockTick
      ).toBeUndefined();
      expect(
        (
          thrown(() =>
            call(
              425,
              JSON.stringify({ ...notGranted, lockTick: { id: 'a b', at: 1 } })
            )
          ) as TooEarlyError
        ).lockTick
      ).toBeUndefined();
    });

    it('maps 425 lock-not-granted with a lockTick and no details or Retry-After to TooEarlyError with no retry time', () => {
      // A World that runs lock ticks answers a still-queued call that sent
      // `lockTicks` with the tick alone, beside the handoffs and the error:
      // no `details`, no `retryAt`, and no Retry-After header.
      const lockTick = { id: 'lt:p1:3f:07', at: 1_781_049_605_000 };
      const { details: _details, ...bare } = notGranted;
      for (const [headers, body] of [
        [{}, JSON.stringify({ ...bare, lockTick })],
        [{ 'content-type': 'application/cbor' }, encode({ ...bare, lockTick })],
      ] as const) {
        const err = thrown(() =>
          throwForErrorResponse(425, headers, body, 'createEvent', 'http://x')
        ) as TooEarlyError;
        expect(TooEarlyError.is(err)).toBe(true);
        expect(err.lockTick).toEqual(lockTick);
        expect(err.lockHandoffs).toEqual([handoff]);
        expect(err.retryAt).toBeUndefined();
        expect(err.retryAfter).toBeUndefined();
      }
    });

    it('maps 425 lock-not-granted with no handoffs to TooEarlyError without any', () => {
      const { lockHandoffs: _, ...alone } = notGranted;
      const err = thrown(() =>
        call(425, JSON.stringify(alone), { 'retry-after': '66' })
      ) as TooEarlyError;
      expect(TooEarlyError.is(err)).toBe(true);
      expect(err.retryAt).toEqual(new Date(retryAt));
      expect(err.lockHandoffs).toBeUndefined();
    });

    it('keeps any other 425 a plain TooEarlyError, as for step and rate pacing', () => {
      // Another 425 carrying lock-shaped fields is not read as a lock wait.
      const err = thrown(() =>
        call(
          425,
          JSON.stringify({ ...notGranted, error: 'retry-after-not-reached' }),
          { 'retry-after': '7' }
        )
      ) as TooEarlyError;
      expect(TooEarlyError.is(err)).toBe(true);
      expect(err.retryAfter).toBe(7);
      expect(err.retryAt).toBeUndefined();
      expect(err.lockHandoffs).toBeUndefined();
    });

    it('maps the 422 lock refusals to WorkflowWorldError, never EntityConflictError', () => {
      for (const code of [
        'lock-request-mismatch',
        'lock-acquired-without-lock-created',
        'lock-not-held',
        'lock-call-unknown',
      ]) {
        const err = thrown(() =>
          call(422, JSON.stringify({ error: code, message: code }))
        );
        expect(EntityConflictError.is(err)).toBe(false);
        expect(WorkflowWorldError.is(err)).toBe(true);
        expect((err as WorkflowWorldError).status).toBe(422);
        expect((err as WorkflowWorldError).code).toBe(code);
      }
    });

    it('maps 409 lock-already-acquired to EntityConflictError with its code', () => {
      const err = thrown(() =>
        call(
          409,
          JSON.stringify({ error: 'lock-already-acquired', message: 'taken' })
        )
      );
      expect(EntityConflictError.is(err)).toBe(true);
      expect((err as EntityConflictError).code).toBe('lock-already-acquired');
    });

    it('maps 503 lock-store-contended to a retryable WorkflowWorldError with retryAfter', () => {
      const err = thrown(() =>
        call(
          503,
          JSON.stringify({ error: 'lock-store-contended', message: 'busy' }),
          { 'retry-after': '2' }
        )
      );
      expect(WorkflowWorldError.is(err)).toBe(true);
      expect((err as WorkflowWorldError).status).toBe(503);
      expect((err as WorkflowWorldError).code).toBe('lock-store-contended');
      expect((err as WorkflowWorldError).retryAfter).toBe(2);
      expect(isRetryableEventPostError(err)).toBe(true);
    });

    it('maps the 400 lock refusals to the validation failure', () => {
      for (const code of [
        'lock-requires-spec-11',
        'lock-requires-in-band',
        'lock-acquired-in-band-only',
        'lock-released-in-band-only',
      ]) {
        const err = thrown(() =>
          call(400, JSON.stringify({ error: code, message: code }))
        );
        expect(WorkflowWorldError.is(err)).toBe(true);
        expect(EntityConflictError.is(err)).toBe(false);
        expect((err as WorkflowWorldError).status).toBe(400);
        expect((err as WorkflowWorldError).code).toBe(code);
      }
    });
  });

  it('keeps a useful message when the body is not JSON', () => {
    expect(() => call(500, 'plain text oops')).toThrowError(
      /createEvent failed: HTTP 500 plain text oops/
    );
  });

  it('reads message and code out of a CBOR body', () => {
    // A 412 that carries an event delta answers in CBOR so the delta's
    // payloads stay real bytes. Decoding it by content-type is what keeps the
    // message and code from being lost to a failed JSON.parse.
    try {
      throwForErrorResponse(
        412,
        { 'content-type': 'application/cbor' },
        encode({ message: 'Event log moved on' }),
        'createEvent',
        'http://x'
      );
      expect.unreachable();
    } catch (err) {
      expect(PreconditionFailedError.is(err)).toBe(true);
      expect((err as PreconditionFailedError).message).toBe(
        'Event log moved on'
      );
    }

    try {
      throwForErrorResponse(
        404,
        { 'content-type': 'application/cbor' },
        encode({ message: 'hook not found', code: 'not_found' }),
        'createEvent',
        'http://x'
      );
      expect.unreachable();
    } catch (err) {
      expect((err as WorkflowWorldError).code).toBe('not_found');
    }
  });

  it('keeps a CBOR 412 delta whose event payload is real bytes', () => {
    const result = new TextEncoder().encode('"done"');
    try {
      throwForErrorResponse(
        412,
        { 'content-type': 'application/cbor' },
        encode({
          message: 'Event log moved on',
          cursor: 'eid:evnt_missing',
          events: [
            {
              eventId: 'evnt_missing',
              runId: 'wrun_1',
              eventType: 'step_completed',
              correlationId: 'step_0',
              specVersion: 5,
              createdAt: '2026-06-10T00:00:00.000Z',
              eventData: { result },
            },
          ],
        }),
        'createEvent',
        'http://x'
      );
      expect.unreachable();
    } catch (err) {
      const details = (err as PreconditionFailedError).details as {
        events: Array<{ eventData: { result: unknown } }>;
        cursor?: string;
      };
      expect(details.cursor).toBe('eid:evnt_missing');
      // A JSON body would have mangled these bytes and the delta would have
      // been refused whole; CBOR round-trips them, so the client can merge.
      expect(details.events[0]?.eventData.result).toBeInstanceOf(Uint8Array);
      expect(
        new TextDecoder().decode(
          details.events[0]?.eventData.result as Uint8Array
        )
      ).toBe('"done"');
    }
  });

  it('falls back to the default message when a CBOR body will not decode', () => {
    // Undecodable bytes must not be appended to the message as mojibake.
    const garbage = new Uint8Array([0xff, 0xfe, 0xfd]);
    try {
      throwForErrorResponse(
        500,
        { 'content-type': 'application/cbor' },
        garbage,
        'createEvent',
        'http://x'
      );
      expect.unreachable();
    } catch (err) {
      expect((err as WorkflowWorldError).message).toBe(
        'v4 createEvent failed: HTTP 500'
      );
    }
  });

  it('still parses a JSON body delivered as bytes', () => {
    try {
      throwForErrorResponse(
        404,
        { 'content-type': 'application/json' },
        new TextEncoder().encode('{"message":"hook not found"}'),
        'createEvent',
        'http://x'
      );
      expect.unreachable();
    } catch (err) {
      expect((err as WorkflowWorldError).message).toBe('hook not found');
    }
  });
});

/**
 * Full HTTP round-trip through getWorkflowRunEventsV4 — exercises the
 * undici response-body → decodeFrames path that previously crashed in
 * Next.js webpack bundles (node:stream Readable.toWeb), and verifies
 * `config.dispatcher` is honored (it was silently ignored before).
 */
describe('getWorkflowRunEventsV4 over HTTP', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses a frame stream fetched via a custom dispatcher', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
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
          eventData: {
            deploymentId: 'dpl_1',
            workflowName: 'workflow',
            input: null,
          },
        },
        body
      ),
      encodeFrame(
        { _end: 1, next: 'cursor-2', hasMore: false },
        new Uint8Array(0)
      ),
    ]);

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const result = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      eventId: 'evnt_1',
      eventData: { input: body },
    });
    expect(result.cursor).toBe('cursor-2');
    agent.assertNoPendingInterceptors();
  });

  it('accepts a lazy step_completed frame whose payload metadata is unavailable', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true&remoteRefBehavior=lazy',
        method: 'GET',
      })
      .reply(
        200,
        Buffer.concat([
          encodeFrame(
            {
              eventId: 'evnt_53',
              runId: 'wrun_1',
              eventType: 'step_completed',
              correlationId: 'step_1',
              createdAt: CREATED_AT,
              eventData: { stepName: 'capture' },
            },
            new Uint8Array()
          ),
          encodeFrame(
            { _end: 1, next: 'eid:evnt_53', hasMore: false },
            new Uint8Array()
          ),
        ]),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    const result = await getWorkflowRunEventsV4(
      'wrun_1',
      { remoteRefBehavior: 'lazy' },
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.events).toEqual([
      expect.objectContaining({
        eventId: 'evnt_53',
        eventType: 'step_completed',
        eventData: { stepName: 'capture' },
      }),
    ]);
    agent.assertNoPendingInterceptors();
  });

  it('still rejects a resolved step_completed frame without event data', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true&remoteRefBehavior=resolve',
        method: 'GET',
      })
      .reply(
        200,
        encodeFrame(
          {
            eventId: 'evnt_53',
            runId: 'wrun_1',
            eventType: 'step_completed',
            correlationId: 'step_1',
            createdAt: CREATED_AT,
          },
          new Uint8Array()
        ),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        { remoteRefBehavior: 'resolve' },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION' });
    agent.assertNoPendingInterceptors();
  });

  // A permanently missing payload arrives as a terminal frame rather than a
  // truncated body, because a truncated body is what a dropped socket looks
  // like: the runtime cannot tell "retry me" from "this can never work" and
  // redelivers forever. One production run re-read a single missing payload
  // 12,932 times in 26 minutes before this frame existed.
  it('fails the run on a terminal payload-missing frame instead of retrying', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(
        200,
        Buffer.concat([
          encodeFrame(
            {
              eventId: 'evnt_1',
              runId: 'wrun_1',
              eventType: 'run_created',
              createdAt: CREATED_AT,
              eventData: {
                deploymentId: 'dpl_1',
                workflowName: 'workflow',
                input: null,
              },
            },
            new Uint8Array(0)
          ),
          encodeFrame(
            {
              _error: 1,
              code: 'payload-missing',
              message:
                'Event payload object is missing from storage: s3rf:t:p:production:wrun_1:wf:01ABC',
            },
            new Uint8Array(0)
          ),
        ]),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    const error = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    ).then(
      () => undefined,
      (err: unknown) => err
    );

    expect(CorruptedEventLogError.is(error)).toBe(true);
    expect((error as Error).message).toContain('s3rf:t:p:production:wrun_1');
    // The classification is what makes it terminal: the runtime only
    // redelivers a `WorkflowWorldError` with a 5xx status or a TRANSPORT /
    // TIMEOUT code (see `isRetryableWorldError`), and it maps
    // `CorruptedEventLogError` straight to the CORRUPTED_EVENT_LOG run
    // failure. Asserted in `packages/core` rather than here, since core is
    // not a dependency of this package.
    expect(WorkflowWorldError.is(error)).toBe(false);
    agent.assertNoPendingInterceptors();
  });

  it('treats an unknown terminal error code as terminal, not retryable', async () => {
    // Forward compatibility: a code this client has never heard of must not
    // become a redelivery loop just because it is unrecognized.
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(
        200,
        encodeFrame(
          { _error: 1, code: 'some-future-condition', message: 'nope' },
          new Uint8Array(0)
        ),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    const error = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    ).then(
      () => undefined,
      (err: unknown) => err
    );

    expect(WorkflowWorldError.is(error)).toBe(true);
    expect((error as Error).message).toContain('some-future-condition');
    // Neither a 5xx status nor a retryable code, so the runtime fails the run
    // rather than redelivering it.
    expect((error as WorkflowWorldError).status).toBeUndefined();
    expect((error as WorkflowWorldError).code).toBe('WORLD_CONTRACT_ERROR');
    agent.assertNoPendingInterceptors();
  });

  it.each([
    ['an unknown event type', { eventType: 'future_event', eventData: {} }],
    ['invalid event metadata', { eventType: 'run_created', eventData: {} }],
  ])('rejects %s', async (_description, meta) => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(
        200,
        Buffer.concat([
          encodeFrame(meta, new Uint8Array()),
          encodeFrame({ _end: 1, hasMore: false }, new Uint8Array()),
        ]),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      code: 'SCHEMA_VALIDATION',
    });
    agent.assertNoPendingInterceptors();
  });

  it('captures an explicit hasMore from the sentinel, independent of next', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    // The regression shape: a final page still carries a trailing `next`
    // cursor (incremental-load resume point) but hasMore is false.
    const frames = Buffer.concat([
      encodeFrame(
        {
          eventId: 'evnt_1',
          runId: 'wrun_1',
          eventType: 'run_created',
          createdAt: '2026-06-10T00:00:00.000Z',
          eventData: {
            deploymentId: 'dpl_1',
            workflowName: 'workflow',
            input: null,
          },
        },
        new Uint8Array(0)
      ),
      encodeFrame(
        { _end: 1, next: 'eid:last', hasMore: false },
        new Uint8Array(0)
      ),
    ]);

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const result = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.cursor).toBe('eid:last');
    expect(result.hasMore).toBe(false);
  });

  it('rejects an end frame without hasMore', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    const frames = encodeFrame(
      { _end: 1, next: 'cursor-2' },
      new Uint8Array(0)
    );

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      code: 'SCHEMA_VALIDATION',
    });
  });

  it('resumes a transport-failed full stream after its last complete event', async () => {
    let pull = 0;
    const firstFrame = encodeFrame(
      {
        eventId: 'evnt_1',
        runId: 'wrun_1',
        eventType: 'run_created',
        createdAt: CREATED_AT,
        eventData: {
          deploymentId: 'dpl_1',
          workflowName: 'workflow',
          input: null,
        },
      },
      new Uint8Array()
    );
    const streamFailure = new TypeError('fetch failed', {
      cause: Object.assign(new Error('HTTP/2: "stream timeout after 300"'), {
        code: 'UND_ERR_INFO',
      }),
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pull++ === 0) controller.enqueue(firstFrame);
              else controller.error(streamFailure);
            },
          }),
          { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          encodeFrame({ _end: 1, hasMore: false }, new Uint8Array()),
          { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
        )
      );

    const result = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      {
        token: 'test-token',
        dispatcher: {},
      }
    );

    expect(result.events.map((event) => event.eventId)).toEqual(['evnt_1']);
    expect(result.cursor).toBe('eid:evnt_1');
    expect(result.hasMore).toBe(false);
    const secondUrl = String(vi.mocked(globalThis.fetch).mock.calls[1]?.[0]);
    expect(secondUrl).toContain('cursor=eid%3Aevnt_1');
  });

  it('resumes a truncated full stream after its last complete event', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(
        200,
        encodeFrame(
          {
            eventId: 'evnt_1',
            runId: 'wrun_1',
            eventType: 'run_created',
            createdAt: CREATED_AT,
            eventData: {
              deploymentId: 'dpl_1',
              workflowName: 'workflow',
              input: null,
            },
          },
          new Uint8Array()
        ),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true&cursor=eid%3Aevnt_1',
        method: 'GET',
      })
      .reply(
        200,
        encodeFrame(
          {
            eventId: 'evnt_2',
            runId: 'wrun_1',
            eventType: 'run_started',
            createdAt: CREATED_AT,
          },
          new Uint8Array()
        ),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true&cursor=eid%3Aevnt_2',
        method: 'GET',
      })
      .reply(200, encodeFrame({ _end: 1, hasMore: false }, new Uint8Array()), {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const result = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.events.map((event) => event.eventId)).toEqual([
      'evnt_1',
      'evnt_2',
    ]);
    expect(result.cursor).toBe('eid:evnt_2');
    expect(result.hasMore).toBe(false);
    agent.assertNoPendingInterceptors();
  });

  it('limits truncated full-stream recovery to three continuations', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    for (const [cursor, eventId] of [
      [undefined, 'evnt_1'],
      ['eid:evnt_1', 'evnt_2'],
      ['eid:evnt_2', 'evnt_3'],
    ] as const) {
      agent
        .get(origin)
        .intercept({
          path:
            '/api/v4/runs/wrun_1/events?returnAll=true' +
            (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
          method: 'GET',
        })
        .reply(
          200,
          encodeFrame(
            {
              eventId,
              runId: 'wrun_1',
              eventType: 'run_started',
              createdAt: CREATED_AT,
            },
            new Uint8Array()
          ),
          { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
        );
    }

    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(
      'frame stream ended without the end-of-stream sentinel (1 events read)'
    );
    agent.assertNoPendingInterceptors();
  });

  it('surfaces a truncated stream that provides no recovery cursor', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();
    const completeFrame = encodeFrame(
      {
        eventId: 'evnt_1',
        runId: 'wrun_1',
        eventType: 'run_created',
        createdAt: CREATED_AT,
        eventData: {
          deploymentId: 'dpl_1',
          workflowName: 'workflow',
          input: null,
        },
      },
      new Uint8Array()
    );

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(200, completeFrame.slice(0, -1), {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });
    await expect(
      getWorkflowRunEventsV4(
        'wrun_1',
        {},
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      code: 'TRANSPORT',
    });
    agent.assertNoPendingInterceptors();
  });
});

/**
 * A correlation id names a step, hook or wait within *its* run, so the same
 * one appears in every slot-numbered run (`step_…001` is each run's first
 * step). The run id has to reach the backend for it to answer for one run.
 */
describe('getEventsByCorrelationIdV4 over HTTP', () => {
  it('sends the run id alongside the correlation id', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    const frames = Buffer.concat([
      encodeFrame(
        {
          eventId: 'evnt_1',
          runId: 'wrun_1',
          eventType: 'step_created',
          correlationId: 'step_001',
          createdAt: '2026-06-10T00:00:00.000Z',
          eventData: { stepName: 'testStep' },
        },
        new Uint8Array(0)
      ),
      encodeFrame({ _end: 1, hasMore: false }, new Uint8Array(0)),
    ]);

    // undici consults the matcher more than once per request (raw path and a
    // query-sorted normalization of it), so assert on the parsed query of
    // whatever it offered rather than on call counts or string equality.
    const requestedPaths: string[] = [];
    agent
      .get(origin)
      .intercept({
        path: (path) => {
          requestedPaths.push(path);
          return path.startsWith('/api/v4/events?');
        },
        method: 'GET',
      })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const result = await getEventsByCorrelationIdV4(
      'step_001',
      'wrun_1',
      { limit: 10 },
      { token: 'test-token', dispatcher: agent }
    );

    expect(requestedPaths.length).toBeGreaterThan(0);
    for (const path of requestedPaths) {
      const query = new URL(path, origin).searchParams;
      expect(query.get('correlationId')).toBe('step_001');
      expect(query.get('runId')).toBe('wrun_1');
      expect(query.get('limit')).toBe('10');
    }

    expect(result.events).toHaveLength(1);
    expect(result.events[0].runId).toBe('wrun_1');
    agent.assertNoPendingInterceptors();
  });
});

/**
 * getEventV4 returns after the first frame. The early return must cancel the
 * response body (releasing its undici socket) without corrupting the returned
 * value or hanging — the trailing frame below is never read.
 */
describe('getEventV4 over HTTP', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports a terminal payload-missing frame as a corrupted event log', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/evnt_1?remoteRefBehavior=resolve',
        method: 'GET',
      })
      .reply(
        200,
        encodeFrame(
          {
            _error: 1,
            code: 'payload-missing',
            message: 'Event payload object is missing from storage: ref_1',
          },
          new Uint8Array(0)
        ),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    await expect(
      getEventV4('wrun_1', 'evnt_1', 'resolve', {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toSatisfy(CorruptedEventLogError.is);
    agent.assertNoPendingInterceptors();
  });

  it('unwraps a post-header transport failure from an incomplete single-event frame', async () => {
    const transportFailure = new TypeError('fetch failed', {
      cause: Object.assign(new Error('HTTP/2: "stream timeout after 300"'), {
        code: 'UND_ERR_INFO',
      }),
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(transportFailure);
          },
        }),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      )
    );

    await expect(
      getEventV4('wrun_1', 'evnt_1', 'resolve', {
        token: 'test-token',
        dispatcher: {},
      })
    ).rejects.toSatisfy(StreamError.is);
  });

  it('returns the first frame and stops reading the rest', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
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
          eventData: {
            deploymentId: 'dpl_1',
            workflowName: 'workflow',
            input: null,
          },
        },
        body
      ),
      // Trailing bytes the reader must never need.
      encodeFrame({ eventId: 'evnt_unused' }, new Uint8Array(8)),
    ]);

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/evnt_1?remoteRefBehavior=resolve',
        method: 'GET',
      })
      .reply(200, frames, {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    const event = await getEventV4('wrun_1', 'evnt_1', 'resolve', {
      token: 'test-token',
      dispatcher: agent,
    });

    expect(event).toMatchObject({
      eventId: 'evnt_1',
      eventType: 'run_created',
      eventData: { input: body },
    });
    agent.assertNoPendingInterceptors();
  });
});

/**
 * Regression: v4 requests must go through the global `fetch`, not undici's
 * `request()`. Vercel's observability log viewer instruments the global
 * `fetch`; calling `undici.request()` directly bypassed it, so outgoing v4
 * event traffic stopped appearing in the log viewer (queue traffic, on
 * `fetch`, kept showing). See the beta.16 regression. This test fails if the
 * transport ever reverts to `undici.request()`.
 */
describe('v4 transport uses global fetch (observability)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes a v4 LIST through globalThis.fetch', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true',
        method: 'GET',
      })
      .reply(200, encodeFrame({ _end: 1, hasMore: false }, new Uint8Array(0)), {
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });

    // Spy passes through to the real fetch (which MockAgent intercepts at
    // the dispatcher layer) so we only assert the entry point was used.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: agent }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(String(calledUrl)).toContain('/api/v4/runs/wrun_1/events');
    agent.assertNoPendingInterceptors();

    // Cache-busting header must be set so Next.js fetch memoization / Data
    // Cache can't serve a stale/truncated event page (replay correctness).
    // See https://github.com/vercel/workflow/issues/618.
    const sentHeaders = new Headers(calledInit?.headers as HeadersInit);
    expect(sentHeaders.get('x-request-time')).toBeTruthy();
  });
});

describe('createWorkflowRunEventV4 over HTTP', () => {
  it.each([
    [
      'an empty body',
      () => new Response(),
      'WorkflowWorldError',
      'PARSE_ERROR',
    ],
    [
      'malformed CBOR',
      () => new Response(new Uint8Array([0xff, 0xfe, 0xfd])),
      'WorkflowWorldError',
      'PARSE_ERROR',
    ],
    [
      'a body read failure',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('socket closed'));
            },
          })
        ),
      'StreamError',
      'STREAM_ERROR',
    ],
  ])('classifies %s', async (_case, response, name, code) => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response());

    try {
      await expect(
        createWorkflowRunEventV4(
          {
            runId: 'wrun_1',
            eventType: 'step_completed',
            specVersion: 2,
            correlationId: 'step_1',
          },
          { token: 'test-token' }
        )
      ).rejects.toMatchObject({
        name,
        code,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('preserves a post-header StreamError while reading a materialized response', async () => {
    const transportFailure = new TypeError('fetch failed', {
      cause: Object.assign(new Error('HTTP/2: "stream timeout after 300"'), {
        code: 'UND_ERR_INFO',
      }),
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(transportFailure);
          },
        })
      )
    );

    await expect(
      createWorkflowRunEventV4(
        {
          runId: 'wrun_1',
          eventType: 'step_completed',
          specVersion: 2,
          correlationId: 'step_1',
        },
        { token: 'test-token', dispatcher: {} }
      )
    ).rejects.toSatisfy(StreamError.is);
  });

  it('POSTs to the /events/:eventType alias and decodes the response', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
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
      .reply(
        200,
        createEventBody(
          {
            eventType: 'step_completed',
            specVersion: 2,
            correlationId: 'step_1',
            eventData: { result: new Uint8Array() },
          },
          {
            step: {
              runId: 'wrun_1',
              stepId: 'step_1',
              stepName: 'step',
              status: 'completed',
              attempt: 1,
              createdAt: CREATED_AT,
              updatedAt: CREATED_AT,
            },
          }
        ),
        {
          headers: {
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': CREATED_AT,
          },
        }
      );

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

    expect(result.step).toMatchObject({ stepId: 'step_1' });
    agent.assertNoPendingInterceptors();
  });

  it('accepts hook_conflict from a hook_created request', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/hook_created',
        method: 'POST',
      })
      .reply(
        200,
        createEventBody({
          eventType: 'hook_conflict',
          specVersion: 5,
          correlationId: 'hook_1',
          eventData: { token: 'token', conflictingRunId: 'wrun_2' },
        }),
        {
          headers: {
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': CREATED_AT,
          },
        }
      );

    const result = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'hook_created',
        specVersion: 5,
        correlationId: 'hook_1',
      },
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.event.eventType).toBe('hook_conflict');
    agent.assertNoPendingInterceptors();
  });

  it('requests and decodes the event stream for run_started', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();
    const input = new TextEncoder().encode('"workflow input"');

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/run_started',
        method: 'POST',
        headers: { accept: V4_FRAME_CONTENT_TYPE },
      })
      .reply(
        200,
        Buffer.concat([
          encodeFrame(
            {
              eventId: 'evnt_1',
              runId: 'wrun_1',
              eventType: 'run_created',
              createdAt: CREATED_AT,
              eventData: {
                deploymentId: 'dpl_1',
                workflowName: 'workflow',
                input: new Uint8Array(),
              },
            },
            input
          ),
          encodeFrame(
            {
              eventId: 'evnt_2',
              runId: 'wrun_1',
              eventType: 'run_started',
              createdAt: CREATED_AT,
            },
            new Uint8Array()
          ),
          encodeFrame(
            { _end: 1, next: 'eid:evnt_2', hasMore: false },
            new Uint8Array()
          ),
        ]),
        {
          headers: {
            'content-type': V4_FRAME_CONTENT_TYPE,
            'x-wf-event-id': 'evnt_2',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': '2026-06-10T00:00:00.000Z',
            'x-wf-max-events': '10000',
          },
        }
      );

    const replayEventObserver = vi.fn();
    const result = await createWorkflowRunStartedEventV4(
      {
        runId: 'wrun_1',
        specVersion: 5,
      },
      { token: 'test-token', dispatcher: agent },
      replayEventObserver
    );

    expect(result.maxEvents).toBe(10000);
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toMatchObject({ eventData: { input } });
    expect(result.cursor).toBe('eid:evnt_2');
    expect(result.hasMore).toBe(false);
    expect(
      replayEventObserver.mock.calls.map(([event]) => event.eventId)
    ).toEqual(['evnt_1', 'evnt_2']);
    agent.assertNoPendingInterceptors();
  });

  it.each([
    ['continues a truncated run_started replay', 'eid:evnt_2', true],
    ['rejects a continuation without its trailing cursor', undefined, false],
    ['rejects an empty continuation cursor', '', false],
    ['rejects a non-advancing continuation cursor', 'eid:evnt_1', false],
  ])('%s', async (_name, suffixCursor, succeeds) => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/run_started',
        method: 'POST',
        headers: { accept: V4_FRAME_CONTENT_TYPE },
      })
      .reply(
        200,
        encodeFrame(
          {
            eventId: 'evnt_1',
            runId: 'wrun_1',
            eventType: 'run_created',
            createdAt: CREATED_AT,
            eventData: {
              deploymentId: 'dpl_1',
              workflowName: 'workflow',
              input: null,
            },
          },
          new Uint8Array()
        ),
        {
          headers: {
            'content-type': V4_FRAME_CONTENT_TYPE,
            'x-wf-max-events': '10000',
          },
        }
      );
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events?returnAll=true&cursor=eid%3Aevnt_1&remoteRefBehavior=resolve',
        method: 'GET',
      })
      .reply(
        200,
        Buffer.concat([
          encodeFrame(
            {
              eventId: 'evnt_2',
              runId: 'wrun_1',
              eventType: 'run_started',
              createdAt: CREATED_AT,
            },
            new Uint8Array()
          ),
          encodeFrame(
            {
              _end: 1,
              ...(suffixCursor !== undefined ? { next: suffixCursor } : {}),
              hasMore: false,
            },
            new Uint8Array()
          ),
        ]),
        { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
      );

    const request = createWorkflowRunStartedEventV4(
      { runId: 'wrun_1', specVersion: 5 },
      { token: 'test-token', dispatcher: agent }
    );
    if (succeeds) {
      const result = await request;
      expect(result.events.map((event) => event.eventId)).toEqual([
        'evnt_1',
        'evnt_2',
      ]);
      expect(result.cursor).toBe(suffixCursor);
    } else {
      await expect(request).rejects.toMatchObject({
        code: 'SCHEMA_VALIDATION',
        message: 'v4 listEvents: response did not advance cursor',
      });
    }
    agent.assertNoPendingInterceptors();
  });

  it('shares the three-continuation limit with a partial run_started POST', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/run_started',
        method: 'POST',
        headers: { accept: V4_FRAME_CONTENT_TYPE },
      })
      .reply(
        200,
        encodeFrame(
          {
            eventId: 'evnt_1',
            runId: 'wrun_1',
            eventType: 'run_created',
            createdAt: CREATED_AT,
            eventData: {
              deploymentId: 'dpl_1',
              workflowName: 'workflow',
              input: null,
            },
          },
          new Uint8Array()
        ),
        {
          headers: {
            'content-type': V4_FRAME_CONTENT_TYPE,
            'x-wf-max-events': '10000',
          },
        }
      );

    for (const [cursor, eventId] of [
      ['eid:evnt_1', 'evnt_2'],
      ['eid:evnt_2', 'evnt_3'],
      ['eid:evnt_3', 'evnt_4'],
    ] as const) {
      agent
        .get(origin)
        .intercept({
          path:
            '/api/v4/runs/wrun_1/events?returnAll=true' +
            `&cursor=${encodeURIComponent(cursor)}&remoteRefBehavior=resolve`,
          method: 'GET',
        })
        .reply(
          200,
          encodeFrame(
            {
              eventId,
              runId: 'wrun_1',
              eventType: 'run_started',
              createdAt: CREATED_AT,
            },
            new Uint8Array()
          ),
          { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
        );
    }

    await expect(
      createWorkflowRunStartedEventV4(
        { runId: 'wrun_1', specVersion: 5 },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(
      'frame stream ended without the end-of-stream sentinel (1 events read)'
    );
    agent.assertNoPendingInterceptors();
  });

  it('requires the event-stream response requested by run_started', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/run_started',
        method: 'POST',
        headers: { accept: V4_FRAME_CONTENT_TYPE },
      })
      .reply(200, encode({ run: { runId: 'wrun_1', status: 'running' } }), {
        headers: {
          'content-type': 'application/cbor',
          'x-wf-event-id': 'evnt_2',
          'x-wf-run-id': 'wrun_1',
          'x-wf-created-at': '2026-06-10T00:00:00.000Z',
        },
      });

    await expect(
      createWorkflowRunStartedEventV4(
        {
          runId: 'wrun_1',
          specVersion: 5,
        },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(
      `v4 createEvent: expected ${V4_FRAME_CONTENT_TYPE}, got application/cbor`
    );
    agent.assertNoPendingInterceptors();
  });

  it('keeps the CBOR response when run_started skips the preload', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    let capturedMeta: Record<string, unknown> | undefined;
    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/run_started',
        method: 'POST',
        headers: (headers) => headers.accept === '*/*',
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
          return createEventBody(
            { eventType: 'run_started', specVersion: 5 },
            { run: runningRun }
          );
        },
        {
          headers: {
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': '2026-06-10T00:00:00.000Z',
          },
        }
      );

    const result = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'run_started',
        specVersion: 5,
        skipPreload: true,
      },
      { token: 'test-token', dispatcher: agent }
    );

    expect(capturedMeta?.skipPreload).toBe(true);
    expect(result.run).toMatchObject({ status: 'running' });
    agent.assertNoPendingInterceptors();
  });

  it('surfaces the events a 412 carries as decoded PreconditionFailedError details', async () => {
    // A rejecting backend MAY return the events the client was missing, so the
    // replay restart needs no events.list round trip. They arrive as JSON, so
    // nested dates must come back as Date instances or the runtime crashes on
    // .getTime() deep in the replay.
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/wait_created',
        method: 'POST',
      })
      .reply(
        412,
        JSON.stringify({
          success: false,
          error: 'precondition-failed',
          code: 'precondition-failed',
          message: 'Run state is stale',
          cursor: 'eid:evnt_missing',
          events: [
            {
              eventId: 'evnt_missing',
              runId: 'wrun_1',
              eventType: 'wait_created',
              correlationId: 'wait_0',
              specVersion: 5,
              createdAt: '2026-06-10T00:00:00.000Z',
              eventData: { resumeAt: '2026-06-10T00:00:05.000Z' },
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } }
      );

    const error = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'wait_created',
        specVersion: 5,
        correlationId: 'wait_1',
        maxSlot: 3,
      },
      { token: 'test-token', dispatcher: agent }
    ).catch((err: unknown) => err);

    expect(PreconditionFailedError.is(error)).toBe(true);
    const details = (error as PreconditionFailedError).details as {
      events: Array<{
        eventId: string;
        eventData: { resumeAt: unknown };
      }>;
      cursor?: string;
    };
    expect(details.cursor).toBe('eid:evnt_missing');
    expect(details.events).toHaveLength(1);
    expect(details.events[0]?.eventId).toBe('evnt_missing');
    expect(details.events[0]?.eventData.resumeAt).toBeInstanceOf(Date);
    agent.assertNoPendingInterceptors();
  });

  it('ignores a 412 payload containing an unknown event type', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/wait_created',
        method: 'POST',
      })
      .reply(
        412,
        JSON.stringify({
          success: false,
          code: 'precondition-failed',
          message: 'Run state is stale',
          events: [
            {
              eventId: 'evnt_future',
              runId: 'wrun_1',
              eventType: 'future_event',
              createdAt: '2026-06-10T00:00:00.000Z',
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } }
      );

    const error = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'wait_created',
        specVersion: 5,
        correlationId: 'wait_1',
      },
      { token: 'test-token', dispatcher: agent }
    ).catch((err: unknown) => err);

    expect(PreconditionFailedError.is(error)).toBe(true);
    // Untrusted data on a failure path: dropped whole, so the client falls
    // back to the authoritative full reload.
    expect((error as PreconditionFailedError).details).toBeUndefined();
    agent.assertNoPendingInterceptors();
  });

  it('drops a 412 delta whose event payload came back JSON-mangled', async () => {
    // The 412 body is JSON, so a resolved payload field serializes to
    // `{type:'Buffer',data:[…]}` rather than bytes. EventSchema accepts that
    // shape, so it has to be rejected here or the runtime hydrates garbage
    // from it. One unusable event disqualifies the whole delta, including the
    // payload-less events beside it.
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/wait_created',
        method: 'POST',
      })
      .reply(
        412,
        JSON.stringify({
          success: false,
          code: 'precondition-failed',
          message: 'Run state is stale',
          cursor: 'eid:evnt_missing_2',
          events: [
            {
              eventId: 'evnt_missing_1',
              runId: 'wrun_1',
              eventType: 'wait_completed',
              specVersion: 5,
              createdAt: '2026-06-10T00:00:00.000Z',
              eventData: { resumeAt: '2026-06-10T00:00:05.000Z' },
            },
            {
              eventId: 'evnt_missing_2',
              runId: 'wrun_1',
              eventType: 'step_completed',
              correlationId: 'step_0',
              specVersion: 5,
              createdAt: '2026-06-10T00:00:01.000Z',
              // What JSON.stringify does to the resolved result bytes.
              eventData: {
                result: { type: 'Buffer', data: [100, 101, 118, 108] },
              },
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } }
      );

    const error = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'wait_created',
        specVersion: 5,
        correlationId: 'wait_1',
        maxSlot: 3,
      },
      { token: 'test-token', dispatcher: agent }
    ).catch((err: unknown) => err);

    expect(PreconditionFailedError.is(error)).toBe(true);
    expect((error as PreconditionFailedError).details).toBeUndefined();
    agent.assertNoPendingInterceptors();
  });

  it('keeps a 412 delta whose payload-bearing event has no payload', async () => {
    // A void step result carries no bytes at all, so there is nothing to
    // mangle and nothing to reject — the fast path must survive it.
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(origin)
      .intercept({
        path: '/api/v4/runs/wrun_1/events/wait_created',
        method: 'POST',
      })
      .reply(
        412,
        JSON.stringify({
          success: false,
          code: 'precondition-failed',
          message: 'Run state is stale',
          events: [
            {
              eventId: 'evnt_missing_1',
              runId: 'wrun_1',
              eventType: 'step_completed',
              correlationId: 'step_0',
              specVersion: 5,
              createdAt: '2026-06-10T00:00:01.000Z',
              eventData: { stepName: 'noop' },
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } }
      );

    const error = await createWorkflowRunEventV4(
      {
        runId: 'wrun_1',
        eventType: 'wait_created',
        specVersion: 5,
        correlationId: 'wait_1',
        maxSlot: 3,
      },
      { token: 'test-token', dispatcher: agent }
    ).catch((err: unknown) => err);

    expect(PreconditionFailedError.is(error)).toBe(true);
    const details = (error as PreconditionFailedError).details as {
      events: Array<{ eventId: string }>;
    };
    expect(details.events.map((event) => event.eventId)).toEqual([
      'evnt_missing_1',
    ]);
    agent.assertNoPendingInterceptors();
  });

  it('forwards maxSlot in the frame meta', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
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
          return createEventBody({
            eventType: 'wait_created',
            specVersion: 5,
            correlationId: 'wait_1',
            eventData: { resumeAt: CREATED_AT },
          });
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
        specVersion: 6,
        correlationId: 'wait_1',
        maxSlot: 12,
      },
      { token: 'test-token', dispatcher: agent }
    );

    expect(capturedMeta?.maxSlot).toBe(12);
    agent.assertNoPendingInterceptors();
  });

  it('omits maxSlot from the frame meta when not set', async () => {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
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
          return createEventBody({
            eventType: 'wait_created',
            specVersion: 5,
            correlationId: 'wait_1',
            eventData: { resumeAt: CREATED_AT },
          });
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

    expect('maxSlot' in (capturedMeta ?? {})).toBe(false);
    agent.assertNoPendingInterceptors();
  });
});

/**
 * `splitEventDataForV4` lifts allowlisted `eventData` fields into the frame
 * meta, and `buildPostFrameMeta` copies them onto the wire field-by-field.
 * `events.ts` spreads that meta into `CreateEventV4Input` (`...meta`), and a
 * spread bypasses TypeScript's excess-property check — so a field that
 * `buildPostFrameMeta` forgets to forward is dropped silently, with no build
 * error and no runtime warning.
 *
 * That is exactly how `encryptionPublicKey` went missing: the run's public key
 * was computed, put in the meta, spread into the v4 input, and then never
 * written to the frame. The server therefore never saw it, never stored it on
 * the run entity, and every cross-run writer fell back to the symmetric
 * envelope. The failure looked like "the server hasn't shipped the feature".
 */
describe('v4 POST frame meta forwards every field the splitter produces', () => {
  /** Decode `[u32_be meta_len][cbor_meta][u32_be body_len][body]`. */
  function decodeFrameMeta(body: unknown): Record<string, unknown> {
    const bytes =
      body instanceof Uint8Array
        ? body
        : new Uint8Array(body as ArrayBufferLike);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const metaLen = view.getUint32(0, false);
    return decode(bytes.subarray(4, 4 + metaLen)) as Record<string, unknown>;
  }

  async function postAndCaptureMeta(
    data: Parameters<typeof splitEventDataForV4>[0]
  ) {
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    const agent = new MockAgent();
    agent.disableNetConnect();

    let captured: Record<string, unknown> | undefined;
    agent
      .get(origin)
      .intercept({
        path: `/api/v4/runs/wrun_1/events/${data.eventType}`,
        method: 'POST',
      })
      .reply(
        200,
        (opts: { body?: unknown }) => {
          captured = decodeFrameMeta(opts.body);
          if (data.eventType !== 'run_started') {
            return createEventBody(data, { run: runningRun });
          }
          return Buffer.concat([
            encodeFrame(
              {
                eventId: 'evnt_0',
                runId: 'wrun_1',
                eventType: 'run_created',
                createdAt: CREATED_AT,
                eventData: {
                  deploymentId: 'dpl_1',
                  workflowName: 'workflow',
                  input: new Uint8Array(),
                },
              },
              new Uint8Array()
            ),
            encodeFrame(
              {
                eventId: 'evnt_1',
                runId: 'wrun_1',
                eventType: 'run_started',
                createdAt: CREATED_AT,
                eventData: {},
              },
              new Uint8Array()
            ),
            encodeFrame(
              { _end: 1, next: 'eid:evnt_1', hasMore: false },
              new Uint8Array()
            ),
          ]);
        },
        {
          headers: {
            ...(data.eventType === 'run_started'
              ? {
                  'content-type': V4_FRAME_CONTENT_TYPE,
                  'x-wf-max-events': '10000',
                }
              : {}),
            'x-wf-event-id': 'evnt_1',
            'x-wf-run-id': 'wrun_1',
            'x-wf-created-at': '2026-06-10T00:00:00.000Z',
          },
        }
      );

    const { payload, meta } = splitEventDataForV4(data);
    const input = { runId: 'wrun_1', specVersion: 5, payload, ...meta };
    const config = { token: 'test-token', dispatcher: agent };
    if (data.eventType === 'run_started') {
      await createWorkflowRunStartedEventV4(input, config);
    } else {
      await createWorkflowRunEventV4(
        { ...input, eventType: data.eventType },
        config
      );
    }

    return { meta, wireMeta: captured ?? {} };
  }

  it('carries encryptionPublicKey on run_created', async () => {
    const key = 'ozGYxJP2piL8HTY0EukzPVQsyjo8x4L5ZA1xsFWllmA=';
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'run_created',
      specVersion: 5,
      eventData: {
        deploymentId: 'dpl_1',
        workflowName: 'myWorkflow',
        encryptionPublicKey: key,
        input: new TextEncoder().encode('"in"'),
      },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    expect(meta.encryptionPublicKey).toBe(key);
    expect(wireMeta.encryptionPublicKey).toBe(key);
  });

  it('carries encryptionPublicKey on a resilient-start run_started', async () => {
    const key = 'QJI1dJ/7ZK8npKmpxjvCYPso0tS92pqjwTS3uAajd0E=';
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'run_started',
      specVersion: 5,
      eventData: {
        deploymentId: 'dpl_1',
        workflowName: 'myWorkflow',
        encryptionPublicKey: key,
      },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    expect(meta.encryptionPublicKey).toBe(key);
    expect(wireMeta.encryptionPublicKey).toBe(key);
  });

  it('carries a rate limit call, burst included, on rate_created', async () => {
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'rate_created',
      specVersion: 10,
      correlationId: 'rate_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: {
        key: 'openai',
        limit: 60,
        periodMs: 60_000,
        burst: 60,
        expiresAt: new Date('2026-12-01T00:00:00.000Z'),
      },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    expect(meta).toMatchObject({
      rateKey: 'openai',
      rateLimit: 60,
      ratePeriodMs: 60_000,
      rateBurst: 60,
    });
    expect(wireMeta).toMatchObject({
      rateKey: 'openai',
      rateLimit: 60,
      ratePeriodMs: 60_000,
      rateBurst: 60,
    });
  });

  it('carries the reserved-key opt-in on rate_created, and nothing without it', async () => {
    const request = (extra: Record<string, unknown>) =>
      ({
        eventType: 'rate_created',
        specVersion: 10,
        correlationId: 'rate_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: {
          key: '$sdk.internal',
          limit: 1,
          periodMs: 1_000,
          expiresAt: new Date('2026-12-01T00:00:00.000Z'),
          ...extra,
        },
      }) as unknown as Parameters<typeof splitEventDataForV4>[0];
    const allowed = await postAndCaptureMeta(
      request({ allowReservedKey: true })
    );
    expect(allowed.wireMeta).toMatchObject({ rateAllowReservedKey: true });
    const plain = await postAndCaptureMeta(request({}));
    expect(plain.wireMeta).not.toHaveProperty('rateAllowReservedKey');
  });

  it('carries a lock call and its creator on lock_created', async () => {
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'lock_created',
      specVersion: 11,
      correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: {
        key: 'stripe:acct_1',
        concurrency: 5,
        leaseTtlMs: 3_600_000,
        creatorMessageId: 'msg_creator',
      },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    const expected = {
      lockKey: 'stripe:acct_1',
      lockConcurrency: 5,
      lockLeaseTtlMs: 3_600_000,
      creatorMessageId: 'msg_creator',
    };
    expect(meta).toMatchObject(expected);
    expect(wireMeta).toMatchObject(expected);
    // The lock fields ride under their own names only.
    for (const field of ['rateKey', 'lockCreatedSlot', 'lockFencingToken']) {
      expect(wireMeta).not.toHaveProperty(field);
    }
  });

  it('carries lockTicks on lock_created when the runtime sets it, and nothing without it', async () => {
    const request = (extra: Record<string, unknown>) =>
      ({
        eventType: 'lock_created',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: {
          key: 'stripe:acct_1',
          concurrency: 5,
          leaseTtlMs: 3_600_000,
          ...extra,
        },
      }) as unknown as Parameters<typeof splitEventDataForV4>[0];
    const ticked = await postAndCaptureMeta(request({ lockTicks: true }));
    expect(ticked.meta).toMatchObject({ lockTicks: true });
    expect(ticked.wireMeta).toMatchObject({
      lockConcurrency: 5,
      lockLeaseTtlMs: 3_600_000,
      lockTicks: true,
    });
    const plain = await postAndCaptureMeta(request({}));
    expect(plain.wireMeta).not.toHaveProperty('lockTicks');
  });

  it('carries the reserved-key opt-in on lock_created as lockAllowReservedKey, and nothing without it', async () => {
    const request = (extra: Record<string, unknown>) =>
      ({
        eventType: 'lock_created',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: {
          key: '$sdk.internal',
          concurrency: 1,
          leaseTtlMs: 3_600_000,
          ...extra,
        },
      }) as unknown as Parameters<typeof splitEventDataForV4>[0];
    const allowed = await postAndCaptureMeta(
      request({ allowReservedKey: true })
    );
    expect(allowed.meta).toMatchObject({ lockAllowReservedKey: true });
    expect(allowed.wireMeta).toMatchObject({
      lockKey: '$sdk.internal',
      lockAllowReservedKey: true,
    });
    // Under the lock name only, not the rate one.
    expect(allowed.wireMeta).not.toHaveProperty('rateAllowReservedKey');
    expect(allowed.wireMeta).not.toHaveProperty('allowReservedKey');
    const plain = await postAndCaptureMeta(request({}));
    expect(plain.meta).not.toHaveProperty('lockAllowReservedKey');
    expect(plain.wireMeta).not.toHaveProperty('lockAllowReservedKey');
  });

  it('carries a priority on lock_created as lockPriority, only when it is not 0', async () => {
    const request = (extra: Record<string, unknown>) =>
      ({
        eventType: 'lock_created',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: {
          key: 'shared',
          concurrency: 5,
          leaseTtlMs: 3_600_000,
          ...extra,
        },
      }) as unknown as Parameters<typeof splitEventDataForV4>[0];
    for (const priority of [-600, -30, 1, 600]) {
      const sent = await postAndCaptureMeta(request({ priority }));
      expect(sent.meta).toMatchObject({ lockPriority: priority });
      expect(sent.wireMeta).toMatchObject({
        lockKey: 'shared',
        lockConcurrency: 5,
        lockLeaseTtlMs: 3_600_000,
        lockPriority: priority,
      });
      expect(sent.wireMeta).not.toHaveProperty('priority');
    }
    for (const extra of [{}, { priority: 0 }]) {
      const plain = await postAndCaptureMeta(request(extra));
      expect(plain.meta).not.toHaveProperty('lockPriority');
      expect(plain.wireMeta).not.toHaveProperty('lockPriority');
    }
    // Only lock_created sends it: a claim carries no priority.
    const claim = await postAndCaptureMeta({
      eventType: 'lock_acquired',
      specVersion: 11,
      correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: { createdSlot: 7, priority: 9 },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);
    expect(claim.wireMeta).not.toHaveProperty('lockPriority');
  });

  it('carries lockTicks on a lock_acquired claim when the runtime sets it', async () => {
    const request = (extra: Record<string, unknown>) =>
      ({
        eventType: 'lock_acquired',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: { createdSlot: 7, ...extra },
      }) as unknown as Parameters<typeof splitEventDataForV4>[0];
    const ticked = await postAndCaptureMeta(request({ lockTicks: true }));
    expect(ticked.wireMeta).toMatchObject({
      lockCreatedSlot: 7,
      lockTicks: true,
    });
    const plain = await postAndCaptureMeta(request({}));
    expect(plain.wireMeta).not.toHaveProperty('lockTicks');
  });

  it('carries the lock_created slot on lock_acquired, and nothing without it', async () => {
    const request = (eventData: Record<string, unknown>) =>
      ({
        eventType: 'lock_acquired',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData,
      }) as unknown as Parameters<typeof splitEventDataForV4>[0];
    const claim = await postAndCaptureMeta(request({ createdSlot: 7 }));
    expect(claim.meta).toMatchObject({ lockCreatedSlot: 7 });
    expect(claim.wireMeta).toMatchObject({ lockCreatedSlot: 7 });
    expect(claim.wireMeta).not.toHaveProperty('rateCreatedSlot');
    const bare = await postAndCaptureMeta(request({}));
    expect(bare.wireMeta).not.toHaveProperty('lockCreatedSlot');
  });

  it('carries the fencing token on lock_released', async () => {
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'lock_released',
      specVersion: 11,
      correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: { fencingToken: 129 },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    expect(meta).toMatchObject({ lockFencingToken: 129 });
    expect(wireMeta).toMatchObject({ lockFencingToken: 129 });
    expect(wireMeta).not.toHaveProperty('lockAcquiredSlot');
  });

  it('carries the lock_acquired slot on lock_released', async () => {
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'lock_released',
      specVersion: 11,
      correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: { fencingToken: 129, acquiredSlot: 12 },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    expect(meta).toMatchObject({ lockFencingToken: 129, lockAcquiredSlot: 12 });
    expect(wireMeta).toMatchObject({
      lockFencingToken: 129,
      lockAcquiredSlot: 12,
    });
    // The generic name stays off the wire.
    expect(wireMeta).not.toHaveProperty('acquiredSlot');
    expect(wireMeta).not.toHaveProperty('lockCreatedSlot');
  });

  it('keeps rate fields off lock events, and lock fields off rate events', () => {
    // `key` and `createdSlot` are generic names: each event type maps them
    // to its own wire field.
    const { meta: rate } = splitEventDataForV4({
      eventType: 'rate_acquired',
      specVersion: 10,
      correlationId: 'rate_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: { createdSlot: 3 },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);
    expect(rate).toMatchObject({ rateCreatedSlot: 3 });
    expect(rate).not.toHaveProperty('lockCreatedSlot');
  });

  // Generic guard: whatever the splitter decides belongs in the frame meta must
  // actually reach the wire. This fails for ANY field a future change adds to
  // the splitter but forgets in buildPostFrameMeta, not just this one.
  it('drops no meta field between the splitter and the wire', async () => {
    const { meta, wireMeta } = await postAndCaptureMeta({
      eventType: 'run_created',
      specVersion: 5,
      eventData: {
        deploymentId: 'dpl_1',
        workflowName: 'myWorkflow',
        encryptionPublicKey: 'ozGYxJP2piL8HTY0EukzPVQsyjo8x4L5ZA1xsFWllmA=',
        attributes: { foo: 'bar' },
        allowReservedAttributes: true,
        executionContext: { traceCarrier: {} },
        input: new TextEncoder().encode('"in"'),
      },
    } as unknown as Parameters<typeof splitEventDataForV4>[0]);

    const metaKeys = Object.keys(meta);
    // Guard the guard: if the splitter stops producing fields this test is
    // vacuous, so require it to have produced a meaningful set.
    expect(metaKeys.length).toBeGreaterThan(3);
    expect(Object.keys(wireMeta)).toEqual(expect.arrayContaining(metaKeys));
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
    vi.stubEnv('WORKFLOW_REQUEST_TIMEOUT_MS', '10000');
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
      await vi.advanceTimersByTimeAsync(9_999);
      const early = await Promise.race([read, Promise.resolve('pending')]);
      expect(early).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);

      const rejection = await read;
      expect(StreamError.is(rejection)).toBe(true);
      expect((rejection as Error).cause).toMatchObject({
        code: RESPONSE_DEADLINE_CODE,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rebuilds the shared pool after repeated pre-header stream timeouts', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(wedgedSessionError());

    // No `dispatcher` in the config: the request must resolve the shared one,
    // which is what the recycler owns.
    const before = getEventsDispatcher({ token: 'test-token' });

    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES; i++) {
      await expect(
        getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
      ).rejects.toSatisfy(StreamError.is);
      // Still the same pool until the threshold is reached.
      if (i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES - 1) {
        expect(getEventsDispatcher({ token: 'test-token' })).toBe(before);
      }
    }

    expect(getEventsDispatcher({ token: 'test-token' })).not.toBe(before);
  });

  it('resets the failure streak when a complete HTTP error response arrives', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockRejectedValueOnce(wedgedSessionError());
    fetchSpy.mockRejectedValueOnce(wedgedSessionError());
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 404 }));
    fetchSpy.mockRejectedValueOnce(wedgedSessionError());

    const before = getEventsDispatcher({ token: 'test-token' });
    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES - 1; i++) {
      await expect(
        getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
      ).rejects.toSatisfy(StreamError.is);
    }
    await expect(
      getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
    ).rejects.toSatisfy(StreamError.is);

    expect(getEventsDispatcher({ token: 'test-token' })).toBe(before);
  });

  it('counts a non-2xx response body timeout as a transport failure', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 20_000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockRejectedValueOnce(wedgedSessionError());
    fetchSpy.mockRejectedValueOnce(wedgedSessionError());
    fetchSpy.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(wedgedSessionError());
          },
        }),
        { status: 500 }
      )
    );

    const before = getEventsDispatcher({ token: 'test-token' });
    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES; i++) {
      await expect(
        getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
      ).rejects.toSatisfy(StreamError.is);
    }

    expect(getEventsDispatcher({ token: 'test-token' })).not.toBe(before);
  });

  it('classifies post-header stream timeouts and rebuilds the shared pool', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 40_000);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(wedgedSessionError());
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
      });
    });

    const before = getEventsDispatcher({ token: 'test-token' });
    for (let i = 0; i < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES; i++) {
      await expect(
        getWorkflowRunEventsV4('wrun_1', {}, { token: 'test-token' })
      ).rejects.toSatisfy(StreamError.is);
    }

    expect(getEventsDispatcher({ token: 'test-token' })).not.toBe(before);
  });

  it.each([
    'pre-header',
    'post-header',
  ])('keeps %s HTTP/2 session failures retryable and rebuilds the shared pool', async (phase) => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(
      now + (phase === 'pre-header' ? 60_000 : 80_000)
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
      expect(StreamError.is(rejection)).toBe(true);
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

  it('maps a bare `TypeError: fetch failed` to a StreamError', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed')
    );

    const rejection = await getWorkflowRunEventsV4(
      'wrun_1',
      {},
      { token: 'test-token', dispatcher: {} }
    ).catch((e) => e);

    expect(StreamError.is(rejection)).toBe(true);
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
      expect(StreamError.is(rejection)).toBe(false);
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
    expect(StreamError.is(rejection)).toBe(false);
  });

  it('maps an unrecognized post-header batch failure to a StreamError', async () => {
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
        { status: 200 }
      )
    );

    const rejection = await createWorkflowRunEventsBatchV4(
      {
        runId: 'wrun_1',
        events: [
          {
            runId: 'wrun_1',
            eventType: 'step_completed',
            specVersion: 6,
            correlationId: 'step_1',
          },
        ],
      },
      { token: 'test-token', dispatcher: {} }
    ).catch((error: unknown) => error);

    expect(StreamError.is(rejection)).toBe(true);
    expect(rejection).toMatchObject({
      code: 'STREAM_ERROR',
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

describe('V4 event-write retries after interrupted response bodies', () => {
  beforeEach(() => {
    vi.stubEnv(NODE_HTTP_ENV_VAR, '0');
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    [
      'HTTP/2 GOAWAY',
      Object.assign(new Error('session destroyed'), {
        code: 'ERR_HTTP2_GOAWAY_SESSION',
      }),
      true,
    ],
    ['an uncoded body failure', new Error('connection lost'), true],
    ['caller cancellation', new DOMException('cancelled', 'AbortError'), false],
  ] as const)('handles %s through the event-write retry policy', async (_label, cause, retryable) => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(cause);
            },
          }),
          { status: 200 }
        )
      )
      // The original write landed; a retry observes its terminal state.
      .mockResolvedValue(new Response('{}', { status: 409 }));
    const result = createWorkflowRunEventBatch(
      'wrun_1',
      [
        {
          event: {
            eventType: 'step_completed',
            specVersion: 6,
            correlationId: 'step_1',
          },
        },
      ],
      undefined,
      { token: 'test-token', dispatcher: {} }
    ).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const rejection = await result;
    expect(fetchSpy).toHaveBeenCalledTimes(retryable ? 2 : 1);
    if (retryable) {
      expect(EntityConflictError.is(rejection)).toBe(true);
    } else {
      expect(StreamError.is(rejection)).toBe(true);
      expect(rejection).toHaveProperty('cause', cause);
    }
  });
});

describe('throttled (429) event-log reads', () => {
  const frameResponse = (...frames: Uint8Array[]) =>
    new Response(Buffer.concat(frames), {
      headers: { 'content-type': V4_FRAME_CONTENT_TYPE },
    });
  const throttled = (retryAfter: number) =>
    new Response('{"message":"slow down"}', {
      status: 429,
      headers: { 'retry-after': String(retryAfter) },
    });
  const event = (eventId: string, eventType = 'run_started') =>
    encodeFrame(
      {
        eventId,
        runId: 'wrun_1',
        eventType,
        createdAt: CREATED_AT,
        ...(eventType === 'run_created'
          ? {
              eventData: {
                deploymentId: 'dpl_1',
                workflowName: 'workflow',
                input: null,
              },
            }
          : {}),
      },
      new Uint8Array()
    );
  const end = (next?: string) =>
    encodeFrame(
      { _end: 1, ...(next ? { next } : {}), hasMore: false },
      new Uint8Array()
    );
  const config = { token: 'test-token', dispatcher: {} };
  /** Advance fake time until `promise` settles (reads mix I/O and timers). */
  const settle = async <T>(promise: Promise<T>): Promise<T> => {
    let settled = false;
    const tracked = promise.finally(() => {
      settled = true;
    });
    for (let i = 0; i < 2_000 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return tracked;
  };
  const requestedUrls = () =>
    vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url));

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(getDeadline).mockResolvedValue(undefined);
    vi.restoreAllMocks();
  });

  it('resends a throttled continuation from its cursor, keeping the prefix', async () => {
    let pull = 0;
    const streamFailure = new TypeError('fetch failed', {
      cause: Object.assign(new Error('stream reset'), {
        code: 'UND_ERR_SOCKET',
      }),
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pull++ === 0) controller.enqueue(event('evnt_1'));
              else controller.error(streamFailure);
            },
          }),
          { headers: { 'content-type': V4_FRAME_CONTENT_TYPE } }
        )
      )
      .mockResolvedValueOnce(throttled(2))
      .mockResolvedValueOnce(frameResponse(event('evnt_2'), end('eid:evnt_2')));

    const result = getWorkflowRunEventsV4('wrun_1', {}, config);

    expect((await settle(result)).events.map((e) => e.eventId)).toEqual([
      'evnt_1',
      'evnt_2',
    ]);
    const urls = requestedUrls();
    expect(urls).toHaveLength(3);
    expect(urls[1]).toContain('cursor=eid%3Aevnt_1');
    expect(urls[2]).toContain('cursor=eid%3Aevnt_1');
  });

  it.each([
    ['from the start of the log', {}],
    ['past a held prefix', { cursor: 'eid:evnt_1' }],
  ])('keeps a read %s on the 30s budget', async (_name, params) => {
    vi.mocked(getDeadline).mockResolvedValue(new Date(Date.now() + 300_000));
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => throttled(14));

    const result = getWorkflowRunEventsV4('wrun_1', params, config).catch(
      (e: unknown) => e
    );

    expect(ThrottleError.is(await settle(result))).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('leaves an explicitly paginated read to its caller', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => throttled(1));

    await expect(
      getWorkflowRunEventsV4('wrun_1', { limit: 10 }, config)
    ).rejects.toSatisfy((e) => ThrottleError.is(e));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('marks a throttled run_started suffix as after-commit', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(event('evnt_1', 'run_created'), {
          headers: {
            'content-type': V4_FRAME_CONTENT_TYPE,
            'x-wf-max-events': '10000',
          },
        })
      )
      .mockImplementation(async () => throttled(20));

    const result = createWorkflowRunStartedEventV4(
      { runId: 'wrun_1', specVersion: 5 },
      config
    ).catch((e: unknown) => e);

    const err = await settle(result);
    expect(err).toBeInstanceOf(AfterCommitError);
    expect(ThrottleError.is((err as AfterCommitError).error)).toBe(true);
    const urls = requestedUrls();
    expect(urls[0]).toContain('/events/run_started');
    expect(urls.slice(1).every((url) => url.includes('cursor='))).toBe(true);
  });
});

describe('resolved hook delivery endpoint', () => {
  it.each([
    8, 9,
  ])('uses the spec %s deduplicated endpoint without falling back after refusal', async (specVersion) => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const origin =
      WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
    agent
      .get(origin)
      .intercept({
        path: `/api/v${specVersion >= 9 ? 5 : 4}/runs/wrun_1/events/hook_received/resolved`,
        method: 'POST',
      })
      .reply(404, JSON.stringify({ error: { message: 'Not found' } }));
    try {
      await expect(
        createWorkflowRunEventV4(
          {
            runId: 'wrun_1',
            eventType: 'hook_received',
            specVersion,
            correlationId: 'hook_1',
            payload: new Uint8Array([1, 2, 3]),
            requireHookResumeDedup: true,
            resumeId: 'resume_1',
            resumePayloadDigest: 'a'.repeat(64),
          },
          { token: 'test-token', dispatcher: agent }
        )
      ).rejects.toThrow();
      agent.assertNoPendingInterceptors();
    } finally {
      await agent.close();
    }
  });
});
