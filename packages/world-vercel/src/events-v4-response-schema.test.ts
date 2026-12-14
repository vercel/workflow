import type { EventType } from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { MockAgent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CreateEventV4Input,
  createEventResponseSchema,
  createWorkflowRunEventV4,
  eventsApiVersion,
  getCreateEventResponseSchema,
  VercelEventWireSchema,
} from './events-v4.js';
import { WORKFLOW_SERVER_URL_OVERRIDE } from './utils.js';

vi.mock('./get-deadline.js', () => ({
  getDeadline: vi.fn(async () => undefined),
}));

const CREATED_AT = '2026-06-10T00:00:00.000Z';

const runningRun = {
  runId: 'wrun_1',
  status: 'running',
  deploymentId: 'dpl_1',
  workflowName: 'workflow',
  startedAt: CREATED_AT,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

const completedStep = {
  runId: 'wrun_1',
  stepId: 'step_1',
  stepName: 'step',
  status: 'completed',
  attempt: 1,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  errorRef: new Uint8Array([9]),
};

function responseBody(
  eventType: string,
  eventData: Record<string, unknown> = {},
  entities: Record<string, unknown> = {}
) {
  return {
    event: {
      eventType,
      specVersion: 2,
      correlationId: 'corr_1',
      eventId: 'evnt_1',
      runId: 'wrun_1',
      createdAt: CREATED_AT,
      ...(Object.keys(eventData).length > 0
        ? { eventData }
        : { eventData: {} }),
    },
    ...entities,
  };
}

async function postRaw(
  eventType: EventType,
  raw: Uint8Array,
  create: typeof createWorkflowRunEventV4 = createWorkflowRunEventV4
) {
  const origin = WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';
  const agent = new MockAgent();
  agent.disableNetConnect();
  agent
    .get(origin)
    .intercept({
      path: `/api/${eventsApiVersion(2)}/runs/wrun_1/events/${eventType}`,
      method: 'POST',
    })
    .reply(200, raw, {
      headers: {
        'x-wf-event-id': 'evnt_1',
        'x-wf-run-id': 'wrun_1',
        'x-wf-created-at': CREATED_AT,
      },
    });

  try {
    return await create(
      {
        runId: 'wrun_1',
        eventType,
        specVersion: 2,
        correlationId: 'corr_1',
        ...(eventType === 'run_started' ? { skipPreload: true as const } : {}),
      } as CreateEventV4Input & { eventType: typeof eventType },
      { token: 'test-token', dispatcher: agent }
    );
  } finally {
    await agent.close();
  }
}

function postEvent(
  eventType: EventType,
  body: unknown,
  create: typeof createWorkflowRunEventV4 = createWorkflowRunEventV4
) {
  return postRaw(eventType, encode(body), create);
}

function issuePaths(error: unknown): PropertyKey[][] {
  const cause = (error as { cause?: { issues?: { path: PropertyKey[] }[] } })
    .cause;
  return cause?.issues?.map((issue) => issue.path) ?? [];
}

function thrownIssues(error: unknown): unknown[] {
  const cause = (error as { cause?: { issues?: unknown[] } }).cause;
  return cause?.issues ?? [];
}

describe('v4 create-event response schemas', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodes a valid event, coerces dates, and deserializes the step', async () => {
    const result = await postEvent(
      'step_completed',
      responseBody(
        'step_completed',
        { result: new Uint8Array([1]) },
        { step: completedStep }
      )
    );

    expect(result.event.eventType).toBe('step_completed');
    expect(result.event.createdAt).toEqual(new Date(CREATED_AT));
    expect(result.step).toMatchObject({
      stepId: 'step_1',
      status: 'completed',
      error: new Uint8Array([9]),
    });
    expect(result.step).not.toHaveProperty('errorRef');
  });

  it('accepts an omitted step_completed payload', async () => {
    const result = await postEvent(
      'step_completed',
      responseBody('step_completed', { stepName: 'step' })
    );

    expect(result.event.eventType).toBe('step_completed');
    expect(result.event.eventData).toEqual({ stepName: 'step' });
  });

  it('requires run on run_created and startedAt on run_started', async () => {
    const created = await postEvent(
      'run_created',
      responseBody(
        'run_created',
        {
          deploymentId: 'dpl_1',
          workflowName: 'workflow',
          input: new Uint8Array(),
        },
        { run: runningRun }
      )
    );
    expect(created.run?.runId).toBe('wrun_1');
    expect(created.run?.startedAt).toEqual(new Date(CREATED_AT));

    await expect(
      postEvent(
        'run_created',
        responseBody('run_created', {
          deploymentId: 'dpl_1',
          workflowName: 'workflow',
          input: new Uint8Array(),
        })
      )
    ).rejects.toSatisfy(
      (error: unknown) =>
        issuePaths(error).some((path) => path.includes('run')) &&
        (error as { code?: string }).code === 'SCHEMA_VALIDATION'
    );

    const { startedAt: _startedAt, ...runWithoutStart } = runningRun;
    await expect(
      postEvent(
        'run_started',
        responseBody('run_started', {}, { run: runWithoutStart })
      )
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION' });

    const started = await postEvent(
      'run_started',
      responseBody('run_started', {}, { run: runningRun })
    );
    expect(started.run?.startedAt).toEqual(new Date(CREATED_AT));
  });

  it('requires startedAt on step_started and returns the deserialized step', async () => {
    await expect(
      postEvent(
        'step_started',
        responseBody('step_started', {}, { step: completedStep })
      )
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION' });

    const result = await postEvent(
      'step_started',
      responseBody(
        'step_started',
        {},
        { step: { ...completedStep, startedAt: CREATED_AT, status: 'running' } }
      )
    );
    expect(result.step?.startedAt).toEqual(new Date(CREATED_AT));
    expect(result.step).not.toHaveProperty('errorRef');
    expect(result.step?.error).toEqual(new Uint8Array([9]));
  });

  it('rejects an event type mismatch at event.eventType', async () => {
    await expect(
      postEvent('step_completed', responseBody('run_completed', {}))
    ).rejects.toMatchObject({
      code: 'SCHEMA_VALIDATION',
      message:
        'v4 createEvent: invalid response body (step_completed: event.eventType custom)',
    });

    try {
      await postEvent('step_completed', responseBody('run_completed', {}));
      expect.unreachable();
    } catch (error) {
      expect(issuePaths(error)).toContainEqual(['event', 'eventType']);
    }
  });

  it('accepts hook_conflict only as the hook_created exception', async () => {
    const conflict = responseBody('hook_conflict', {
      token: 'token',
      conflictingRunId: 'wrun_2',
    });

    const created = await postEvent('hook_created', conflict);
    expect(created.event.eventType).toBe('hook_conflict');

    await expect(postEvent('hook_received', conflict)).rejects.toSatisfy(
      (error: unknown) =>
        issuePaths(error).some(
          (path) =>
            path.length === 2 && path[0] === 'event' && path[1] === 'eventType'
        )
    );

    await expect(
      postEvent(
        'hook_created',
        responseBody('hook_received', { payload: new Uint8Array() })
      )
    ).rejects.toSatisfy((error: unknown) =>
      issuePaths(error).some(
        (path) =>
          path.length === 2 && path[0] === 'event' && path[1] === 'eventType'
      )
    );
  });

  it('accepts what a rate limit write commits in its place', async () => {
    const call = { key: 'k', limit: 1, periodMs: 1_000, expiresAt: CREATED_AT };
    const acquired = responseBody('rate_acquired', {
      ...call,
      acquireAt: CREATED_AT,
    });
    const waiting = responseBody('rate_created', {
      ...call,
      acquireAt: CREATED_AT,
      lateWakes: 1,
    });
    const failed = responseBody('rate_failed', {
      ...call,
      reason: 'max_wait',
      lateWakes: 2,
    });

    // A rate_created is answered with what its reservation decided.
    for (const body of [acquired, waiting, failed]) {
      const result = await postEvent('rate_created', body);
      expect(result.event.eventType).toBe(body.event.eventType);
    }
    // A late rate_acquired is reserved again: a new rate_created, or
    // rate_failed past its deadline.
    for (const body of [acquired, waiting, failed]) {
      const result = await postEvent('rate_acquired', body);
      expect(result.event.eventType).toBe(body.event.eventType);
    }
    // Nothing else stands in for one.
    await expect(
      postEvent('rate_acquired', responseBody('wait_completed', {}))
    ).rejects.toSatisfy((error: unknown) =>
      issuePaths(error).some(
        (path) =>
          path.length === 2 && path[0] === 'event' && path[1] === 'eventType'
      )
    );
  });

  it('reads a lock_failed of any reason, so the log stays readable', () => {
    for (const reason of [
      'waitlist_full',
      'concurrency_too_high',
      'reclaimed',
      'some_future_reason',
    ]) {
      const event = VercelEventWireSchema.safeParse({
        ...responseBody('lock_failed', {
          key: 'k',
          concurrency: 300,
          leaseTtlMs: 3_600_000,
          reason,
          ...(reason === 'concurrency_too_high' && { maxConcurrency: 256 }),
        }).event,
        specVersion: 11,
      });
      expect(event.success, reason).toBe(true);
      expect(event.data).toMatchObject({ eventData: { reason } });
    }
  });

  it('accepts what a lock write commits in its place', async () => {
    const call = { key: 'k', concurrency: 2, leaseTtlMs: 3_600_000 };
    const held = {
      fencingToken: 65,
      heldAt: CREATED_AT,
      leaseExpiresAt: CREATED_AT,
    };
    const acquired = responseBody('lock_acquired', { ...call, ...held });
    const waiting = responseBody('lock_created', {
      ...call,
      retryAt: CREATED_AT,
      creatorMessageId: 'msg_1',
    });
    const failed = responseBody('lock_failed', {
      ...call,
      reason: 'waitlist_full',
    });
    const tooHigh = responseBody('lock_failed', {
      ...call,
      reason: 'concurrency_too_high',
      maxConcurrency: 256,
    });
    // A reason this SDK does not know yet still reads.
    const unknown = responseBody('lock_failed', {
      ...call,
      reason: 'some_future_reason',
    });

    // A lock_created is answered with what the key's lock decided.
    for (const body of [acquired, waiting, failed, tooHigh, unknown]) {
      const result = await postEvent('lock_created', body);
      expect(result.event.eventType).toBe(body.event.eventType);
    }
    expect((await postEvent('lock_created', tooHigh)).event).toMatchObject({
      eventData: { reason: 'concurrency_too_high', maxConcurrency: 256 },
    });
    expect((await postEvent('lock_created', unknown)).event).toMatchObject({
      eventData: { reason: 'some_future_reason' },
    });
    const created = await postEvent('lock_created', waiting);
    expect(created.event).toMatchObject({
      eventData: { ...call, retryAt: new Date(CREATED_AT) },
    });

    // A claim after a wait holds, or fails if the call's entry ended.
    const claimed = responseBody('lock_acquired', {
      createdSlot: 4,
      ...call,
      ...held,
    });
    const ended = responseBody('lock_failed', {
      createdSlot: 4,
      ...call,
      reason: 'reclaimed',
    });
    for (const body of [claimed, ended]) {
      const result = await postEvent('lock_acquired', body);
      expect(result.event.eventType).toBe(body.event.eventType);
    }
    const result = await postEvent('lock_acquired', claimed);
    expect(result.event).toMatchObject({
      eventData: {
        createdSlot: 4,
        fencingToken: 65,
        heldAt: new Date(CREATED_AT),
        leaseExpiresAt: new Date(CREATED_AT),
      },
    });

    const released = await postEvent(
      'lock_released',
      responseBody('lock_released', {
        fencingToken: 65,
        released: false,
        leaseExpired: true,
      })
    );
    expect(released.event).toMatchObject({
      eventType: 'lock_released',
      eventData: { fencingToken: 65, released: false, leaseExpired: true },
    });

    // Nothing else stands in for one: a lock_acquired never commits a new
    // lock_created (a call still waiting is a 425), and a release commits
    // only itself.
    for (const [requested, body] of [
      ['lock_acquired', waiting],
      ['lock_released', failed],
      ['lock_created', responseBody('rate_acquired', {})],
    ] as const) {
      await expect(postEvent(requested, body)).rejects.toSatisfy(
        (error: unknown) =>
          issuePaths(error).some(
            (path) =>
              path.length === 2 &&
              path[0] === 'event' &&
              path[1] === 'eventType'
          )
      );
    }
  });

  it('surfaces the lock handoffs a write answers with', async () => {
    const handoffs = [
      {
        runId: 'wrun_2',
        correlationId: 'lock_01M7TV42E3D71ZYRJNTZ91XWA1',
        fencingToken: 129,
        deploymentId: 'dpl_2',
        workflowName: 'w',
      },
      { runId: 'wrun_3', correlationId: 'lock_2', fencingToken: 193 },
    ];
    const released = await postEvent('lock_released', {
      ...responseBody('lock_released', { fencingToken: 65, released: true }),
      lockHandoffs: handoffs,
    });
    expect(released.lockHandoffs).toEqual(handoffs);

    // A run's terminal write reclaims its calls inline, and answers with
    // the slots that freed.
    const completed = await postEvent('run_completed', {
      ...responseBody('run_completed', { output: new Uint8Array([1]) }),
      lockHandoffs: handoffs.slice(0, 1),
    });
    expect(completed.lockHandoffs).toEqual(handoffs.slice(0, 1));

    // A malformed entry is dropped, not a failed (committed) write.
    const lenient = await postEvent('lock_released', {
      ...responseBody('lock_released', { fencingToken: 65, released: true }),
      lockHandoffs: [{ runId: 'wrun_4' }, handoffs[1]],
    });
    expect(lenient.lockHandoffs).toEqual([handoffs[1]]);

    // Absent when there are none.
    const plain = await postEvent(
      'lock_released',
      responseBody('lock_released', { fencingToken: 65, released: true })
    );
    expect(plain.lockHandoffs).toBeUndefined();
  });

  it('surfaces the lock tick a waiting call is answered with', async () => {
    const queued = responseBody('lock_created', {
      key: 'k',
      concurrency: 1,
      leaseTtlMs: 60_000,
      retryAt: new Date('2026-06-10T00:15:00.000Z'),
    });
    const lockTick = { id: 'lt:p1:3f:07', at: 1_781_049_605_000 };
    const ticked = await postEvent('lock_created', { ...queued, lockTick });
    expect(ticked.lockTick).toEqual(lockTick);

    // A malformed tick is dropped, not a failed (committed) write: the
    // waiter keeps its fallback timer.
    for (const bad of [
      { id: 'has space', at: 1 },
      { id: 'lt:1', at: 'soon' },
      { id: 'lt:1' },
      'lt:1',
    ]) {
      const lenient = await postEvent('lock_created', {
        ...queued,
        lockTick: bad,
      });
      expect(lenient.lockTick).toBeUndefined();
      expect(lenient.event.eventType).toBe('lock_created');
    }

    // An older World sends none.
    const plain = await postEvent('lock_created', queued);
    expect(plain.lockTick).toBeUndefined();
  });

  it('surfaces a lock tick on a waiting call answered without a retryAt, and on any lock answer', async () => {
    const lockTick = { id: 'lt:p1:3f:07', at: 1_781_049_605_000 };
    // Queued with no retry time: the tick alone wakes the call.
    const untimed = await postEvent('lock_created', {
      ...responseBody('lock_created', {
        key: 'k',
        concurrency: 1,
        leaseTtlMs: 60_000,
      }),
      lockTick,
    });
    expect(untimed.lockTick).toEqual(lockTick);
    expect(untimed.event.eventType).toBe('lock_created');
    expect(
      (untimed.event as { eventData: Record<string, unknown> }).eventData
    ).not.toHaveProperty('retryAt');
    // Held, or released, while this deployment still has calls waiting on
    // the key: the answer names the tick too.
    const released = await postEvent('lock_released', {
      ...responseBody('lock_released', { fencingToken: 65, released: true }),
      lockTick,
    });
    expect(released.lockTick).toEqual(lockTick);
  });
});

describe('response schema boundaries', () => {
  const stepCompleted = responseBody(
    'step_completed',
    { result: new Uint8Array([1]) },
    { step: completedStep }
  );

  it('matches the uncompiled schema for values and full Zod issues over HTTP', async () => {
    const { startedAt: _startedAt, ...runWithoutStart } = runningRun;
    const valid = [
      ['step_completed', stepCompleted],
      [
        'run_created',
        responseBody(
          'run_created',
          {
            deploymentId: 'dpl_1',
            workflowName: 'workflow',
            input: new Uint8Array(),
          },
          { run: runningRun }
        ),
      ],
      [
        'hook_created',
        responseBody('hook_conflict', {
          token: 'token',
          conflictingRunId: 'wrun_2',
        }),
      ],
    ] as const;
    for (const [eventType, body] of valid) {
      const decoded = decode(encode(body));
      const baseline = createEventResponseSchema(eventType).parse(decoded);
      const compiled = getCreateEventResponseSchema(eventType).parse(decoded);
      const http = await postEvent(eventType, body);
      expect(compiled).toEqual(baseline);
      expect(http).toEqual(baseline);
    }

    const invalid = [
      ['step_completed', responseBody('run_completed', {})],
      [
        'run_created',
        responseBody('run_created', {
          deploymentId: 'dpl_1',
          workflowName: 'workflow',
          input: new Uint8Array(),
        }),
      ],
      [
        'run_started',
        responseBody('run_started', {}, { run: runWithoutStart }),
      ],
      [
        'step_started',
        responseBody('step_started', {}, { step: completedStep }),
      ],
      [
        'step_completed',
        responseBody(
          'step_completed',
          { result: new Uint8Array([1]) },
          { step: { ...completedStep, attempt: 'nope' } }
        ),
      ],
    ] as const;
    for (const [eventType, body] of invalid) {
      const decoded = decode(encode(body));
      const baseline = createEventResponseSchema(eventType).safeParse(decoded);
      const compiled =
        getCreateEventResponseSchema(eventType).safeParse(decoded);
      expect(baseline.success).toBe(false);
      expect(compiled.success).toBe(false);
      if (baseline.success || compiled.success) continue;
      expect(compiled.error.issues).toEqual(baseline.error.issues);
      await expect(postEvent(eventType, body)).rejects.toSatisfy(
        (error: unknown) => {
          expect(thrownIssues(error)).toEqual(baseline.error.issues);
          return true;
        }
      );
    }
  });

  it('rejects empty and malformed CBOR before schema validation', async () => {
    await expect(
      postRaw('step_completed', new Uint8Array())
    ).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      message: 'v4 createEvent: empty response body',
    });
    // 0x18 is a truncated CBOR uint. 0xff decodes as an empty map.
    await expect(
      postRaw('step_completed', new Uint8Array([0x18]))
    ).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      message: 'v4 createEvent: invalid CBOR response body',
    });
  });

  it('stores schemas, not response bodies', () => {
    const schema = getCreateEventResponseSchema('step_completed');
    const first = schema.parse(decode(encode(stepCompleted)));
    const second = schema.parse(
      decode(
        encode(
          responseBody(
            'step_completed',
            { result: new Uint8Array([2]) },
            { step: completedStep }
          )
        )
      )
    );
    expect(first.event.eventData).toEqual({ result: new Uint8Array([1]) });
    expect(second.event.eventData).toEqual({ result: new Uint8Array([2]) });
  });
});
