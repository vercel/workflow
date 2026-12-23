import { Buffer } from 'node:buffer';
import type { BatchEventRequest } from '@workflow/world';
import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { MockAgent } from 'undici';
import { describe, expect, it } from 'vitest';
import { createWorkflowRunEventBatch } from './events.js';
import { WORKFLOW_SERVER_URL_OVERRIDE } from './utils.js';

/**
 * POST /api/v4/runs/:runId/events/batch — the client wire half.
 *
 * What these tests pin down:
 *  - the request body is the events' single-POST frames back-to-back, in
 *    request order, with per-event meta and payload bytes and NO batch-level
 *    fence fields (the retired v2 design's expectedRunVersion / batchId /
 *    logicalCreatedAt must never reappear on the wire);
 *  - per-event results map through typed: successes validate against the
 *    same per-type schema as the single POST, failures pass through
 *    { status, error, message } untouched;
 *  - a malformed response (wrong results length, invalid item body) fails
 *    loudly as SCHEMA_VALIDATION rather than degrading into per-event
 *    failures;
 *  - retry eligibility is derived from the contained event types
 *    (batchIdempotent): a transient 5xx is retried in-process for a batch of
 *    entity-conditioned events, and NOT for one carrying a `step_started` —
 *    bare or as the second half of a born-running pair — because a retried
 *    pair's 409 cannot be told apart from the caller's own committed attempt.
 */

const ORIGIN = WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
const CREATED_AT = '2026-08-14T00:00:00.000Z';
const RUN_ID = 'wrun_1';

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

/** Slot-identity event id for `slot` (26-char zero-padded decimal body). */
const slotEventId = (slot: number): string =>
  `evnt_${String(slot).padStart(26, '0')}`;

function mockAgent(): MockAgent {
  const agent = new MockAgent();
  agent.disableNetConnect();
  return agent;
}

/** Parse the concatenated v4 frames of a batch request body. */
function decodeBatchFrames(
  body: Uint8Array
): { meta: Record<string, unknown>; payload: Uint8Array }[] {
  const frames: { meta: Record<string, unknown>; payload: Uint8Array }[] = [];
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let offset = 0;
  while (offset < body.byteLength) {
    const metaLen = view.getUint32(offset, false);
    const meta = decode(body.subarray(offset + 4, offset + 4 + metaLen));
    const bodyLen = view.getUint32(offset + 4 + metaLen, false);
    const payload = body.subarray(
      offset + 4 + metaLen + 4,
      offset + 4 + metaLen + 4 + bodyLen
    );
    frames.push({ meta, payload });
    offset += 4 + metaLen + 4 + bodyLen;
  }
  return frames;
}

/** The sequential-transition batch: completed(A), created(B), started(B). */
function transitionEvents(): BatchEventRequest[] {
  return [
    {
      event: {
        eventType: 'step_completed',
        specVersion: 6,
        correlationId: 'step_a',
        eventData: {
          stepName: 'step-a',
          workflowName: 'wf',
          result: utf8('"a-output"'),
        },
      },
      occurredAt: new Date('2026-08-14T00:00:01.000Z'),
    },
    {
      event: {
        eventType: 'step_created',
        specVersion: 6,
        correlationId: 'step_b',
        eventData: {
          stepName: 'step-b',
          workflowName: 'wf',
          input: utf8('"b-input"'),
        },
      },
      occurredAt: new Date('2026-08-14T00:00:02.000Z'),
    },
    {
      event: {
        eventType: 'step_started',
        specVersion: 6,
        correlationId: 'step_b',
        eventData: { stepName: 'step-b' },
      },
      occurredAt: new Date('2026-08-14T00:00:03.000Z'),
    },
  ];
}

const completedEvent = {
  eventId: slotEventId(8),
  runId: RUN_ID,
  eventType: 'step_completed',
  correlationId: 'step_a',
  createdAt: CREATED_AT,
  eventData: { stepName: 'step-a' },
};

const stepA = {
  runId: RUN_ID,
  stepId: 'step_a',
  stepName: 'step-a',
  status: 'completed',
  attempt: 1,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

const createdEvent = {
  eventId: slotEventId(9),
  runId: RUN_ID,
  eventType: 'step_created',
  correlationId: 'step_b',
  createdAt: CREATED_AT,
  eventData: { stepName: 'step-b' },
};

const startedEvent = {
  eventId: slotEventId(10),
  runId: RUN_ID,
  eventType: 'step_started',
  correlationId: 'step_b',
  createdAt: CREATED_AT,
  eventData: { stepName: 'step-b' },
};

const stepB = {
  runId: RUN_ID,
  stepId: 'step_b',
  stepName: 'step-b',
  status: 'running',
  attempt: 1,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  startedAt: CREATED_AT,
};

const fullSuccessBody = () =>
  encode({
    results: [
      {
        status: 200,
        event: {
          ...completedEvent,
          eventData: { ...completedEvent.eventData, result: undefined },
        },
        step: stepA,
      },
      { status: 200, event: createdEvent, step: { ...stepB } },
      { status: 200, event: startedEvent, step: { ...stepB } },
    ],
  });

describe('createWorkflowRunEventBatch', () => {
  it.each([
    [true, 'none', true],
    [false, 'none', false],
    [true, 'all', false],
  ] as const)('requests compact receipts only for opted-in lazy batches (%s, %s)', async (omitStepPayloadEcho, resolveData, requested) => {
    const agent = mockAgent();
    let frames: ReturnType<typeof decodeBatchFrames> = [];
    const events = ['step_a', 'step_b'].map((correlationId) => ({
      event: {
        eventType: 'step_completed' as const,
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        correlationId,
        eventData: {
          stepName: 'step-a',
          workflowName: 'wf',
          result: utf8('"output"'),
        },
      },
    }));
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v5/runs/${RUN_ID}/events/batch`,
        method: 'POST',
        body: (raw) => {
          frames = decodeBatchFrames(
            new Uint8Array(Buffer.from(raw, 'binary'))
          );
          return true;
        },
      })
      .reply(
        200,
        encode({
          allocated: 2,
          results: events.map(({ event }, index) => ({
            status: 200,
            event: {
              ...completedEvent,
              correlationId: event.correlationId,
              eventId: slotEventId(8 + index),
              eventData: {
                stepName: 'step-a',
                consumedThrough: 7,
                ...(!requested && { result: event.eventData.result }),
              },
            },
          })),
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );
    const answer = await createWorkflowRunEventBatch(
      RUN_ID,
      events,
      {
        inBand: true,
        expectedSeqInBand: 7,
        eventCount: 7,
        resolveData,
        omitStepPayloadEcho,
      },
      { token: 'test-token', dispatcher: agent }
    );
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      expect(frame.meta.omitStepPayloadEcho).toBe(requested ? true : undefined);
      expect(frame.payload).toEqual(utf8('"output"'));
    }
    expect(answer.results.map((r) => r.event?.consumedThrough)).toEqual([7, 7]);
    if (requested)
      expect(answer.results[0].event?.eventData).not.toHaveProperty('result');
  });

  it('encodes one single-POST frame per event, in order, with no fence fields', async () => {
    const agent = mockAgent();
    let requestBody: Uint8Array | undefined;
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
        body: (raw) => {
          requestBody = new Uint8Array(Buffer.from(raw, 'binary'));
          return true;
        },
      })
      .reply(200, fullSuccessBody(), {
        headers: { 'content-type': 'application/cbor' },
      });

    const result = await createWorkflowRunEventBatch(
      RUN_ID,
      transitionEvents(),
      undefined,
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.results).toHaveLength(3);
    expect(result.results[0]?.event).toStrictEqual({
      ...completedEvent,
      createdAt: new Date(CREATED_AT),
      eventData: { ...completedEvent.eventData, result: undefined },
    });
    expect(result.results[1]?.event).toStrictEqual({
      ...createdEvent,
      createdAt: new Date(CREATED_AT),
    });
    expect(requestBody).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: asserted above
    const frames = decodeBatchFrames(requestBody!);
    expect(frames).toHaveLength(3);
    expect(frames.map((frame) => frame.meta.eventType)).toEqual([
      'step_completed',
      'step_created',
      'step_started',
    ]);
    expect(frames.map((frame) => frame.meta.correlationId)).toEqual([
      'step_a',
      'step_b',
      'step_b',
    ]);
    // Payload bytes ride the frame body; step_started has none.
    expect(new TextDecoder().decode(frames[0].payload)).toBe('"a-output"');
    expect(new TextDecoder().decode(frames[1].payload)).toBe('"b-input"');
    expect(frames[2].payload.byteLength).toBe(0);
    // Each frame carries its own client event time (the source of the
    // durable createdAt under slot identity).
    for (const frame of frames) {
      expect(frame.meta.occurredAt).toBeInstanceOf(Date);
    }
    // The retired fence design must never reappear on the wire.
    for (const frame of frames) {
      expect(frame.meta).not.toHaveProperty('expectedRunVersion');
      expect(frame.meta).not.toHaveProperty('batchId');
      expect(frame.meta).not.toHaveProperty('logicalCreatedAt');
    }
    agent.assertNoPendingInterceptors();
  });

  it('names the workflow on a payload frame that precedes the only frame naming it', async () => {
    const agent = mockAgent();
    let requestBody: Uint8Array | undefined;
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v5/runs/${RUN_ID}/events/batch`,
        method: 'POST',
        body: (raw) => {
          requestBody = new Uint8Array(Buffer.from(raw, 'binary'));
          return true;
        },
      })
      .reply(
        200,
        encode({
          results: [
            { status: 409, error: 'conflict', message: 'not under test' },
            { status: 409, error: 'conflict', message: 'not under test' },
            { status: 409, error: 'conflict', message: 'not under test' },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    // A failed inline step's outcome, then what the workflow does next: a
    // wait and the next inline step's creation. Only the last names the
    // workflow.
    await createWorkflowRunEventBatch(
      RUN_ID,
      [
        {
          event: {
            eventType: 'step_failed',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            correlationId: 'step_a',
            eventData: {
              stepName: 'step-a',
              attempt: 1,
              error: utf8('"boom"'),
            },
          },
        },
        {
          event: {
            eventType: 'wait_created',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            correlationId: 'wait_a',
            eventData: { resumeAt: new Date(CREATED_AT) },
          },
        },
        {
          event: {
            eventType: 'step_started',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            correlationId: 'step_b',
            eventData: {
              stepName: 'step-b',
              workflowName: 'wf',
              input: utf8('"b-input"'),
              inline: true,
              attempt: 1,
            },
          },
        },
      ],
      { inBand: true, expectedSeqInBand: 4 },
      { token: 'test-token', dispatcher: agent }
    );

    expect(requestBody).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: asserted above
    const frames = decodeBatchFrames(requestBody!);
    expect(frames.map((frame) => frame.meta.eventType)).toEqual([
      'step_failed',
      'wait_created',
      'step_started',
    ]);
    // The payload frame takes the name; a frame with no payload is left as
    // its event wrote it.
    expect(frames.map((frame) => frame.meta.workflowName)).toEqual([
      'wf',
      undefined,
      'wf',
    ]);
  });

  it('puts per-event computeInstanceId in the frame meta, and omits it when unset', async () => {
    // A pre-claimed inline pair sets computeInstanceId on the step_started
    // half only, so the batched claim attributes the executing instance the
    // way the single POST's CreateEventParams does. Batch encoding is a
    // separate path from the single-event POST, so assert it on the wire.
    const agent = mockAgent();
    let requestBody: Uint8Array | undefined;
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
        body: (raw) => {
          requestBody = new Uint8Array(Buffer.from(raw, 'binary'));
          return true;
        },
      })
      .reply(
        200,
        encode({
          results: [
            { status: 200, event: createdEvent, step: { ...stepB } },
            { status: 200, event: startedEvent, step: { ...stepB } },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    const pair = transitionEvents().slice(1);
    pair[1] = { ...pair[1], computeInstanceId: 'ci_instance_1' };

    await createWorkflowRunEventBatch(RUN_ID, pair, undefined, {
      token: 'test-token',
      dispatcher: agent,
    });

    expect(requestBody).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: asserted above
    const frames = decodeBatchFrames(requestBody!);
    expect(frames).toHaveLength(2);
    // The created half carries no compute attribution; the claim does.
    expect(frames[0].meta).not.toHaveProperty('computeInstanceId');
    expect(frames[1].meta.computeInstanceId).toBe('ci_instance_1');
    agent.assertNoPendingInterceptors();
  });

  it('maps per-event outcomes: successes typed, failures passed through', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        200,
        encode({
          results: [
            {
              status: 409,
              error: 'conflict',
              message: 'step step_a already completed',
            },
            { status: 200, event: createdEvent, step: { ...stepB } },
            { status: 200, event: startedEvent, step: { ...stepB } },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    const { results } = await createWorkflowRunEventBatch(
      RUN_ID,
      transitionEvents(),
      undefined,
      { token: 'test-token', dispatcher: agent }
    );

    expect(results[0]).toEqual({
      status: 409,
      error: 'conflict',
      message: 'step step_a already completed',
    });
    expect(results[1].status).toBe(200);
    expect(results[1].event?.eventId).toBe(slotEventId(9));
    expect(results[2].status).toBe(200);
    expect(results[2].step?.status).toBe('running');
    agent.assertNoPendingInterceptors();
  });

  it('fails loudly when results length does not match the submitted frames', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        200,
        encode({
          results: [{ status: 200, event: completedEvent, step: stepA }],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    await expect(
      createWorkflowRunEventBatch(RUN_ID, transitionEvents(), undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({
      name: 'WorkflowWorldError',
      code: 'SCHEMA_VALIDATION',
    });
  });

  it('fails loudly on an invalid success-item body, naming the index', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        200,
        encode({
          results: [
            { status: 200, event: completedEvent, step: stepA },
            { status: 200 }, // missing event — protocol violation
            { status: 200, event: startedEvent, step: { ...stepB } },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    await expect(
      createWorkflowRunEventBatch(RUN_ID, transitionEvents(), undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({
      code: 'SCHEMA_VALIDATION',
      message: expect.stringContaining('index 1'),
    });
  });

  it('maps a request-level 400 to a typed WorkflowWorldError', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        400,
        JSON.stringify({
          success: false,
          error: 'invalid-event-batch',
          message: 'boom',
        }),
        { headers: { 'content-type': 'application/json' } }
      );

    await expect(
      createWorkflowRunEventBatch(RUN_ID, transitionEvents(), undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({ name: 'WorkflowWorldError', status: 400 });
  });

  it('retries a transient 5xx in-process for an entity-conditioned batch', async () => {
    const agent = mockAgent();
    const pool = agent.get(ORIGIN);
    pool
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(503, JSON.stringify({ message: 'unavailable' }), {
        headers: { 'content-type': 'application/json' },
      });
    pool
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        200,
        encode({
          results: [
            { status: 200, event: completedEvent, step: stepA },
            { status: 200, event: createdEvent, step: { ...stepB } },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    // A terminal transition plus a create: both re-reject with 409 on a
    // retry of a committed attempt, and their callers already read a 409 as
    // "someone got here first" — so nothing is lost by re-attempting.
    const { results } = await createWorkflowRunEventBatch(
      RUN_ID,
      transitionEvents().slice(0, 2),
      undefined,
      { token: 'test-token', dispatcher: agent }
    );
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    agent.assertNoPendingInterceptors();
  });

  it('rejects an empty batch without touching the network', async () => {
    await expect(
      createWorkflowRunEventBatch(RUN_ID, [], undefined, {
        token: 'test-token',
        dispatcher: mockAgent(),
      })
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('createWorkflowRunEventBatch — retry-convergence and attribution', () => {
  it('rejects hook_received without touching the network', async () => {
    await expect(
      createWorkflowRunEventBatch(
        RUN_ID,
        [
          {
            event: {
              eventType: 'hook_received',
              specVersion: 6,
              correlationId: 'hook_1',
              eventData: { payload: utf8('"delivery"') },
            },
          },
        ],
        undefined,
        { token: 'test-token', dispatcher: mockAgent() }
      )
    ).rejects.toMatchObject({ status: 400 });
  });

  it('threads requestId to per-frame vercelId and honors resolveData', async () => {
    const agent = mockAgent();
    let requestBody: Uint8Array | undefined;
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
        body: (raw) => {
          requestBody = new Uint8Array(Buffer.from(raw, 'binary'));
          return true;
        },
      })
      .reply(200, fullSuccessBody(), {
        headers: { 'content-type': 'application/cbor' },
      });

    await createWorkflowRunEventBatch(
      RUN_ID,
      transitionEvents(),
      { requestId: 'req_attrib_1', resolveData: 'all' },
      { token: 'test-token', dispatcher: agent }
    );

    // biome-ignore lint/style/noNonNullAssertion: interceptor ran
    const frames = decodeBatchFrames(requestBody!);
    for (const frame of frames) {
      expect(frame.meta.vercelId).toBe('req_attrib_1');
      expect(frame.meta.remoteRefBehavior).toBe('resolve');
    }
    agent.assertNoPendingInterceptors();
  });

  it('does NOT retry a transient 5xx when the batch carries a born-running pair', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(503, JSON.stringify({ message: 'unavailable' }), {
        headers: { 'content-type': 'application/json' },
      });

    // created(step_b) + started(step_b) IS retry-convergent on the wire — the
    // pair's create fences it — but the 409 it converges to is ambiguous to
    // the caller: indistinguishable from "my own first attempt committed the
    // pair". The pre-claim caller reads a pair 409 as a lost claim and skips
    // the body, which would strand a running step it actually owns until its
    // ownership lease expires. Single-attempt; redelivery recovers it.
    await expect(
      createWorkflowRunEventBatch(RUN_ID, transitionEvents(), undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({ status: 503 });
    agent.assertNoPendingInterceptors();
  });

  it('does NOT retry a transient 5xx for an in-band batch, even an entity-conditioned one', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(503, JSON.stringify({ message: 'unavailable' }), {
        headers: { 'content-type': 'application/json' },
      });

    // The same batch the convergence test above retries. Fenced, a re-send of
    // a committed attempt is refused by that attempt's own allocation
    // (in-band-superseded) instead of converging on 409, so it runs once.
    await expect(
      createWorkflowRunEventBatch(
        RUN_ID,
        transitionEvents().slice(0, 2),
        { inBand: true, expectedSeqInBand: 2 },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toMatchObject({ status: 503 });
    agent.assertNoPendingInterceptors();
  });

  it('does NOT retry a transient 5xx when the batch carries a bare step_started', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(503, JSON.stringify({ message: 'unavailable' }), {
        headers: { 'content-type': 'application/json' },
      });

    // started(step_b) does NOT follow its own step_created — a bare claim
    // whose retry would re-increment attempt, so the POST is single-attempt.
    const events: BatchEventRequest[] = [
      {
        event: {
          eventType: 'step_created',
          specVersion: 6,
          correlationId: 'step_a',
          eventData: {
            stepName: 'step-a',
            workflowName: 'wf',
            input: utf8('"a-input"'),
          },
        },
      },
      {
        event: {
          eventType: 'step_started',
          specVersion: 6,
          correlationId: 'step_b',
          eventData: { stepName: 'step-b' },
        },
      },
    ];

    await expect(
      createWorkflowRunEventBatch(RUN_ID, events, undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({ status: 503 });
    // The single interceptor was consumed exactly once — no in-process retry.
    agent.assertNoPendingInterceptors();
  });

  it('fails loudly when a success item is not literal status 200', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        200,
        encode({
          results: [
            { status: 200, event: completedEvent, step: stepA },
            // Non-200 without error/message: neither a well-formed failure
            // nor a success — must not be re-labeled a 200 by the body parse.
            { status: 500, event: createdEvent, step: { ...stepB } },
            { status: 200, event: startedEvent, step: { ...stepB } },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    await expect(
      createWorkflowRunEventBatch(RUN_ID, transitionEvents(), undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({
      code: 'SCHEMA_VALIDATION',
      message: expect.stringContaining('index 1'),
    });
  });

  it('fails loudly when a result carries a different event type than submitted', async () => {
    const agent = mockAgent();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v4/runs/${RUN_ID}/events/batch`,
        method: 'POST',
      })
      .reply(
        200,
        encode({
          results: [
            { status: 200, event: completedEvent, step: stepA },
            // A wait_created event answering the step_created frame.
            {
              status: 200,
              event: {
                eventId: slotEventId(9),
                runId: RUN_ID,
                eventType: 'wait_created',
                correlationId: 'step_b',
                createdAt: CREATED_AT,
                eventData: { resumeAt: CREATED_AT },
              },
              wait: {
                runId: RUN_ID,
                waitId: 'step_b',
                status: 'pending',
                resumeAt: CREATED_AT,
                createdAt: CREATED_AT,
                updatedAt: CREATED_AT,
              },
            },
            { status: 200, event: startedEvent, step: { ...stepB } },
          ],
        }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    await expect(
      createWorkflowRunEventBatch(RUN_ID, transitionEvents(), undefined, {
        token: 'test-token',
        dispatcher: agent,
      })
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION' });
  });
  it('takes what the World committed in place of a batched rate event', async () => {
    const call = {
      key: 'k',
      limit: 10,
      periodMs: 1_000,
      expiresAt: new Date(CREATED_AT),
    };
    const events: BatchEventRequest[] = [
      {
        event: {
          eventType: 'rate_created',
          specVersion: 10,
          correlationId: 'rate_01M7TV42E3D71ZYRJNTZ91XWA1',
          eventData: call,
        } as never,
      },
    ];
    const answer = (eventType: string) => ({
      status: 200,
      event: {
        eventType,
        specVersion: 10,
        correlationId: 'rate_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventId: slotEventId(4),
        runId: RUN_ID,
        createdAt: CREATED_AT,
        eventData: { ...call, acquireAt: CREATED_AT },
      },
    });
    for (const committed of ['rate_acquired', 'rate_created']) {
      const agent = mockAgent();
      let frames: { meta: Record<string, unknown> }[] = [];
      agent
        .get(ORIGIN)
        .intercept({
          path: `/api/v5/runs/${RUN_ID}/events/batch`,
          method: 'POST',
        })
        .reply(
          200,
          (opts) => {
            frames = decodeBatchFrames(
              new Uint8Array(Buffer.from(opts.body as Uint8Array))
            );
            return encode({ results: [answer(committed)] });
          },
          { headers: { 'content-type': 'application/cbor' } }
        );
      const { results } = await createWorkflowRunEventBatch(
        RUN_ID,
        events,
        undefined,
        { token: 'test-token', dispatcher: agent }
      );
      expect(results[0]?.event?.eventType).toBe(committed);
      // The call rides on the frame as on a single write.
      expect(frames[0]?.meta).toMatchObject({ rateKey: 'k', rateLimit: 10 });
    }
  });

  it('refuses a lock event without touching the network, alone or beside others', async () => {
    const lockEvents: BatchEventRequest['event'][] = [
      {
        eventType: 'lock_created',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: { key: 'k', concurrency: 1, leaseTtlMs: 60_000 },
      },
      {
        eventType: 'lock_acquired',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: { createdSlot: 4 },
      },
      {
        eventType: 'lock_released',
        specVersion: 11,
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        eventData: { fencingToken: 65 },
      },
    ] as never;
    const rateEvent = {
      eventType: 'rate_created',
      specVersion: 11,
      correlationId: 'rate_01M7TV42E3D71ZYRJNTZ91XWA1',
      eventData: {
        key: 'k',
        limit: 10,
        periodMs: 1_000,
        expiresAt: new Date(CREATED_AT),
      },
    } as never;
    for (const event of lockEvents) {
      for (const batch of [[{ event }], [{ event: rateEvent }, { event }]]) {
        // mockAgent() refuses any request, so a send would fail differently.
        await expect(
          createWorkflowRunEventBatch(RUN_ID, batch, undefined, {
            token: 'test-token',
            dispatcher: mockAgent(),
          })
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining(
            `${event.eventType} cannot be batched`
          ),
        });
      }
    }
  });
});
