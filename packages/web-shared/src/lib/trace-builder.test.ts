import {
  LockConcurrencyTooHighError,
  LockFailedError,
  LockWaitlistFullError,
} from '@workflow/errors';
import type { Event, EventType, WorkflowRun } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import { otelTimeToMs } from '../components/workflow-traces/trace-time-utils';
import {
  buildTrace,
  filterSpanRawEvents,
  getEventSpanId,
} from './trace-builder';

const BASE_TIME = Date.parse('2026-01-01T00:00:00.000Z');

let nextId = 0;

function event(
  eventType: EventType,
  options: {
    correlationId?: string;
    at: number;
    externalAttemptId?: string;
    eventData?: Record<string, unknown>;
  }
): Event {
  nextId += 1;
  return {
    eventId: `evt_${nextId}`,
    runId: 'run_1',
    eventType,
    correlationId: options.correlationId,
    createdAt: new Date(BASE_TIME + options.at * 1000),
    occurredAt: new Date(BASE_TIME + options.at * 1000),
    eventData:
      options.eventData ??
      (eventType === 'step_created' ? { stepName: 'doWork' } : {}),
    externalAttemptId: options.externalAttemptId,
  } as unknown as Event;
}

const run = {
  runId: 'run_1',
  workflowName: 'demo',
  status: 'running',
  createdAt: new Date(BASE_TIME),
} as unknown as WorkflowRun;

describe('buildTrace', () => {
  it('adds caller-derived attributes to step span data', () => {
    const events = [
      event('run_created', { at: 0 }),
      event('run_started', { at: 0 }),
      event('step_created', { correlationId: 'step_a', at: 1 }),
      event('step_started', {
        correlationId: 'step_a',
        at: 2,
        externalAttemptId: 'attempt_first',
      }),
      event('step_retrying', { correlationId: 'step_a', at: 3 }),
      event('step_started', {
        correlationId: 'step_a',
        at: 4,
        externalAttemptId: 'attempt_latest',
      }),
    ];

    const trace = buildTrace(run, events, new Date(BASE_TIME + 5000), {
      getStepAttributes(stepEvents) {
        const latestStart = stepEvents
          .slice()
          .reverse()
          .find((candidate) => candidate.eventType === 'step_started') as
          | (Event & { externalAttemptId?: string })
          | undefined;
        return { externalAttemptId: latestStart?.externalAttemptId };
      },
    });
    const stepSpan = trace.spans.find((span) => span.resource === 'step');

    expect(stepSpan?.attributes.data).toMatchObject({
      externalAttemptId: 'attempt_latest',
    });
  });

  it('ends a step span on the terminal event the run acted on', () => {
    const events = [
      event('run_created', { at: 0 }),
      event('run_started', { at: 0 }),
      event('step_created', { correlationId: 'step_a', at: 1 }),
      event('step_started', { correlationId: 'step_a', at: 1 }),
      event('step_completed', { correlationId: 'step_a', at: 4 }),
      // A concurrent replay commits the same outcome much later. Measuring the
      // span against it would report a 20s step that ran for 3s.
      event('step_completed', { correlationId: 'step_a', at: 20 }),
    ];

    const trace = buildTrace(run, events, new Date(BASE_TIME + 30_000), {
      isCompleteHistory: true,
    });
    const stepSpan = trace.spans.find((span) => span.resource === 'step');

    expect(stepSpan).toBeDefined();
    expect(otelTimeToMs(stepSpan?.endTime ?? [0, 0])).toBe(BASE_TIME + 4000);
    expect(trace.knownDurationMs).toBe(4000);
  });

  it('keeps every event in the geometry when the log may be incomplete', () => {
    const events = [
      event('run_created', { at: 0 }),
      event('run_started', { at: 0 }),
      event('step_created', { correlationId: 'step_a', at: 1 }),
      event('step_started', { correlationId: 'step_a', at: 1 }),
      event('step_completed', { correlationId: 'step_a', at: 4 }),
      event('step_completed', { correlationId: 'step_a', at: 20 }),
    ];

    // Without the whole log there is no telling which of the two completions
    // the run acted on, so neither is dropped and the span covers both.
    const trace = buildTrace(run, events, new Date(BASE_TIME + 30_000));
    const stepSpan = trace.spans.find((span) => span.resource === 'step');

    expect(otelTimeToMs(stepSpan?.endTime ?? [0, 0])).toBe(BASE_TIME + 20_000);
    expect(trace.duplicateEventIds.size).toBe(0);
  });

  it('keeps sealed-position noops out of the geometry and its time bounds', () => {
    const events = [
      event('run_created', { at: 0 }),
      event('run_started', { at: 0 }),
      event('step_created', { correlationId: 'step_a', at: 1 }),
      event('step_started', { correlationId: 'step_a', at: 1 }),
      event('step_completed', { correlationId: 'step_a', at: 4 }),
      // A hole sealed by a reader long after the run went quiet. Its
      // createdAt is the SEALER's clock — letting it into the geometry would
      // stretch the trace to the sealer's schedule.
      event('noop', { correlationId: 'noop_5', at: 300 }),
    ];

    const trace = buildTrace(run, events, new Date(BASE_TIME + 400_000), {
      isCompleteHistory: true,
    });

    // No span for the noop's correlationId, and the trace's known duration
    // ends at the last real event, not at the seal.
    expect(trace.spans.some((span) => span.spanId === 'noop_5')).toBe(false);
    expect(trace.knownDurationMs).toBe(4000);

    // The run span's raw event list still shows the seal (greyed in the UI),
    // exactly like duplicate rows: real log rows, marked with the reason.
    const runRaw = filterSpanRawEvents(events, 'run', 'run_1');
    expect(runRaw.some((e) => e.eventType === 'noop')).toBe(true);
  });

  it('builds rate spans for waiting, immediate, and failed rate limit calls', () => {
    const rateCreated = event('rate_created', {
      correlationId: 'rate_wait',
      at: 1,
      eventData: {
        key: 'openai',
        limit: 60,
        periodMs: 60_000,
        burst: 5,
        acquireAt: new Date(BASE_TIME + 3000),
        expiresAt: new Date(BASE_TIME + 60_000),
      },
    });
    const rateAcquired = event('rate_acquired', {
      correlationId: 'rate_wait',
      at: 3,
      eventData: {
        key: 'openai',
        limit: 60,
        periodMs: 60_000,
        acquireAt: new Date(BASE_TIME + 3000),
        createdSlot: 3,
      },
    });
    const rateImmediate = event('rate_acquired', {
      correlationId: 'rate_now',
      at: 4,
      eventData: {
        key: 'stripe',
        limit: 10,
        periodMs: 1_000,
        acquireAt: new Date(BASE_TIME + 4000),
      },
    });
    const rateFailed = event('rate_failed', {
      correlationId: 'rate_err',
      at: 5,
      eventData: {
        key: 'openai',
        limit: 60,
        periodMs: 60_000,
        expiresAt: new Date(BASE_TIME + 5000),
        reason: 'max_wait',
        lateWakes: 2,
      },
    });
    const rateOpen = event('rate_created', {
      correlationId: 'rate_open',
      at: 6,
      eventData: {
        key: 'github',
        limit: 5,
        periodMs: 10_000,
        acquireAt: new Date(BASE_TIME + 9000),
        expiresAt: new Date(BASE_TIME + 60_000),
      },
    });

    const events = [
      event('run_created', { at: 0 }),
      event('run_started', { at: 0 }),
      rateCreated,
      rateAcquired,
      rateImmediate,
      rateFailed,
      rateOpen,
    ];

    const trace = buildTrace(run, events, new Date(BASE_TIME + 20_000), {
      isCompleteHistory: true,
    });

    const rateSpans = trace.spans.filter((span) => span.resource === 'rate');
    expect(rateSpans.map((span) => span.spanId)).toEqual([
      'rate_wait',
      'rate_now',
      'rate_err',
      'rate_open',
    ]);

    const waited = rateSpans[0];
    expect(waited.name).toBe('openai');
    expect(waited.status.code).toBe(0);
    expect(otelTimeToMs(waited.startTime)).toBe(BASE_TIME + 1000);
    expect(otelTimeToMs(waited.endTime)).toBe(BASE_TIME + 3000);
    expect(waited.attributes.data).toMatchObject({
      rateId: 'rate_wait',
      key: 'openai',
      limit: 60,
      periodMs: 60_000,
      burst: 5,
      status: 'acquired',
    });

    const immediate = rateSpans[1];
    expect(immediate.name).toBe('stripe');
    expect(otelTimeToMs(immediate.startTime)).toBe(BASE_TIME + 4000);
    expect(otelTimeToMs(immediate.endTime)).toBe(BASE_TIME + 4000);
    expect(immediate.attributes.data).toMatchObject({
      rateId: 'rate_now',
      key: 'stripe',
      status: 'acquired',
    });

    const failed = rateSpans[2];
    expect(failed.status.code).toBe(2);
    expect(failed.attributes.data).toMatchObject({
      rateId: 'rate_err',
      status: 'failed',
      reason: 'max_wait',
      lateWakes: 2,
      error: {
        message: expect.stringContaining(
          'https://workflow-sdk.dev/docs/errors/rate-limit-max-wait'
        ),
      },
    });
    expect(waited.attributes.data).not.toHaveProperty('error');

    const open = rateSpans[3];
    expect(otelTimeToMs(open.startTime)).toBe(BASE_TIME + 6000);
    expect(otelTimeToMs(open.endTime)).toBe(BASE_TIME + 9000);
    expect(open.attributes.data).toMatchObject({
      rateId: 'rate_open',
      status: 'waiting',
    });

    // Rate events belong to their own spans, not the root run span.
    const runRaw = filterSpanRawEvents(events, 'run', 'run_1');
    expect(runRaw.map((e) => e.eventType)).toEqual([
      'run_created',
      'run_started',
    ]);
    expect(
      filterSpanRawEvents(events, 'rate', 'rate_wait').map((e) => e.eventType)
    ).toEqual(['rate_created', 'rate_acquired']);
    expect(getEventSpanId(rateCreated)).toBe('rate_wait');
    expect(getEventSpanId(rateImmediate)).toBe('rate_now');
    expect(getEventSpanId(rateFailed)).toBe('rate_err');
  });
});

describe('buildTrace lock spans', () => {
  const at = (seconds: number) => new Date(BASE_TIME + seconds * 1000);
  const call = { key: 'db-migrations', concurrency: 2, leaseTtlMs: 60_000 };
  const held = (fencingToken: number, heldAtS: number, leaseS: number) => ({
    ...call,
    fencingToken,
    heldAt: at(heldAtS),
    leaseExpiresAt: at(leaseS),
  });
  const runStart = () => [
    event('run_created', { at: 0 }),
    event('run_started', { at: 0 }),
  ];
  const lockSpans = (trace: ReturnType<typeof buildTrace>) =>
    trace.spans.filter((span) => span.resource === 'lock');
  const bounds = (span: { startTime: unknown; endTime: unknown }) => [
    otelTimeToMs(span.startTime as Parameters<typeof otelTimeToMs>[0]) -
      BASE_TIME,
    otelTimeToMs(span.endTime as Parameters<typeof otelTimeToMs>[0]) -
      BASE_TIME,
  ];
  const completedRun = (completedAtS: number) =>
    ({
      ...run,
      status: 'completed',
      completedAt: at(completedAtS),
    }) as unknown as WorkflowRun;

  it('keeps a waiting call open to the latest known event', () => {
    const events = [
      ...runStart(),
      event('lock_created', {
        correlationId: 'lock_wait',
        at: 1,
        eventData: { ...call, retryAt: at(30) },
      }),
      event('step_created', { correlationId: 'step_other', at: 5 }),
    ];
    const [span] = lockSpans(buildTrace(run, events, at(20)));

    expect(span.spanId).toBe('lock_wait');
    expect(span.name).toBe('db-migrations');
    expect(span.status.code).toBe(0);
    expect(bounds(span)).toEqual([1000, 5000]);
    expect(span.attributes.data).toMatchObject({
      lockId: 'lock_wait',
      key: 'db-migrations',
      concurrency: 2,
      leaseTtlMs: 60_000,
      status: 'waiting',
      retryAt: at(30),
    });
    expect(span.attributes.data).not.toHaveProperty('acquiredAt');
  });

  it('shows a priority other than 0, from whichever event echoes it', () => {
    const events = [
      ...runStart(),
      event('lock_created', {
        correlationId: 'lock_p',
        at: 1,
        eventData: { ...call, priority: -30, retryAt: at(30) },
      }),
      event('lock_acquired', {
        correlationId: 'lock_now_p',
        at: 2,
        eventData: { ...held(5, 2, 62), priority: 600 },
      }),
      event('lock_acquired', {
        correlationId: 'lock_zero',
        at: 3,
        eventData: { ...held(6, 3, 63), priority: 0 },
      }),
    ];
    const spans = lockSpans(buildTrace(run, events, at(10)));
    const data = (id: string) =>
      spans.find((span) => span.spanId === id)?.attributes.data;
    expect(data('lock_p')).toMatchObject({ priority: -30 });
    expect(data('lock_now_p')).toMatchObject({ priority: 600 });
    expect(data('lock_zero')).not.toHaveProperty('priority');
    expect(data('lock_zero')).toMatchObject({ concurrency: 2 });
  });

  it('keeps a slot still held by a live run open, unexpired', () => {
    const events = [
      ...runStart(),
      event('lock_acquired', {
        correlationId: 'lock_live',
        at: 2,
        eventData: held(4, 2, 62),
      }),
      event('step_started', { correlationId: 'step_a', at: 6 }),
    ];
    const [span] = lockSpans(buildTrace(run, events, at(10)));

    expect(bounds(span)).toEqual([2000, 6000]);
    expect(span.attributes.data).toMatchObject({
      status: 'held',
      fencingToken: 4,
      acquiredAt: at(2),
      leaseExpiresAt: at(62),
    });
  });

  it('spans a waited call from lock_created through its release', () => {
    const events = [
      ...runStart(),
      event('lock_created', {
        correlationId: 'lock_q',
        at: 1,
        eventData: { ...call, retryAt: at(30) },
      }),
      event('lock_acquired', {
        correlationId: 'lock_q',
        at: 3,
        eventData: { ...held(7, 3, 63), createdSlot: 3 },
      }),
      event('lock_released', {
        correlationId: 'lock_q',
        at: 8,
        eventData: {
          fencingToken: 7,
          acquiredSlot: 4,
          released: true,
          leaseExpired: false,
        },
      }),
    ];
    const [span] = lockSpans(buildTrace(run, events, at(20)));

    expect(bounds(span)).toEqual([1000, 8000]);
    expect(span.attributes.data).toMatchObject({
      status: 'released',
      outcome: 'Released',
      acquiredAt: at(3),
      releasedAt: at(8),
      fencingToken: 7,
      released: true,
      leaseExpired: false,
    });
    expect(span.attributes.data).not.toHaveProperty('completedAt');
    expect(span.attributes.data).not.toHaveProperty('retryAt');
    expect(span.attributes.data).not.toHaveProperty('error');
  });

  it('starts an immediate grant at its lock_acquired, with no wait', () => {
    const events = [
      ...runStart(),
      event('lock_acquired', {
        correlationId: 'lock_now',
        at: 2,
        eventData: held(1, 2, 62),
      }),
      event('lock_released', {
        correlationId: 'lock_now',
        at: 4,
        eventData: { fencingToken: 1, released: true, leaseExpired: false },
      }),
    ];
    const [span] = lockSpans(buildTrace(run, events, at(20)));

    expect(bounds(span)).toEqual([2000, 4000]);
    expect(span.attributes.data).toMatchObject({
      status: 'released',
      createdAt: at(2),
      acquiredAt: at(2),
    });
  });

  it('marks a release that came after the lease ran out', () => {
    const events = [
      ...runStart(),
      event('lock_acquired', {
        correlationId: 'lock_late',
        at: 1,
        eventData: held(2, 1, 5),
      }),
      event('lock_released', {
        correlationId: 'lock_late',
        at: 9,
        eventData: { fencingToken: 2, released: false, leaseExpired: true },
      }),
    ];
    const [span] = lockSpans(buildTrace(run, events, at(20)));

    expect(bounds(span)).toEqual([1000, 9000]);
    expect(span.attributes.data).toMatchObject({
      status: 'released',
      outcome: 'Released after lease expired',
      released: false,
      leaseExpired: true,
    });
  });

  it('ends a slot never released at the run end when the run ended first', () => {
    const events = [
      ...runStart(),
      event('lock_acquired', {
        correlationId: 'lock_kept',
        at: 1,
        eventData: held(3, 1, 61),
      }),
      event('run_completed', { at: 12 }),
    ];
    const [span] = lockSpans(
      buildTrace(completedRun(12), events, at(100), {
        isCompleteHistory: true,
      })
    );

    expect(bounds(span)).toEqual([1000, 12_000]);
    expect(span.attributes.data).toMatchObject({
      status: 'reclaimed',
      outcome: 'Freed when the run ended',
    });
  });

  it('ends a slot never released at its lease expiry when that came first', () => {
    const events = [
      ...runStart(),
      event('lock_acquired', {
        correlationId: 'lock_lapsed',
        at: 1,
        eventData: held(3, 1, 6),
      }),
      event('run_completed', { at: 12 }),
    ];
    const [completed] = lockSpans(
      buildTrace(completedRun(12), events, at(100))
    );
    expect(bounds(completed)).toEqual([1000, 6000]);
    expect(completed.attributes.data).toMatchObject({
      status: 'expired',
      outcome: 'Lease expired before release',
    });

    // A live run past the lease: the slot is gone even though nothing said so.
    const [live] = lockSpans(buildTrace(run, events.slice(0, 3), at(10)));
    expect(bounds(live)).toEqual([1000, 6000]);
    expect(live.attributes.data).toMatchObject({ status: 'expired' });
  });

  it('caps a held slot at latestKnownTime while a completed run is still paging in', () => {
    const events = [
      ...runStart(),
      event('lock_acquired', {
        correlationId: 'lock_partial',
        at: 1,
        eventData: held(3, 1, 61),
      }),
      event('step_created', { correlationId: 'step_a', at: 5 }),
    ];
    const [span] = lockSpans(
      buildTrace(completedRun(120), events, at(200), {
        isCompleteHistory: false,
      })
    );

    expect(bounds(span)).toEqual([1000, 5000]);
    expect(span.attributes.data).toMatchObject({
      status: 'held',
      outcome: 'Held',
    });
  });

  it('fails each reason class with the SDK error message and docs link', () => {
    const failure = (
      correlationId: string,
      eventData: Record<string, unknown>,
      created?: boolean
    ) => [
      ...(created
        ? [
            event('lock_created', {
              correlationId,
              at: 1,
              eventData: { ...call, retryAt: at(30) },
            }),
          ]
        : []),
      event('lock_failed', {
        correlationId,
        at: created ? 4 : 1,
        eventData: { ...call, ...eventData },
      }),
    ];
    const events = [
      ...runStart(),
      ...failure('lock_full', { reason: 'waitlist_full' }),
      ...failure('lock_big', {
        reason: 'concurrency_too_high',
        concurrency: 500,
        maxConcurrency: 64,
      }),
      ...failure('lock_big_nomax', {
        reason: 'concurrency_too_high',
        concurrency: 500,
      }),
      ...failure('lock_expired', { reason: 'expired', createdSlot: 3 }, true),
      ...failure('lock_reclaimed', { reason: 'reclaimed' }, true),
      ...failure('lock_future', { reason: 'some_new_reason' }),
    ];
    const spans = new Map(
      lockSpans(buildTrace(run, events, at(20))).map((span) => [
        span.spanId,
        span,
      ])
    );
    const errorOf = (id: string) =>
      (spans.get(id)?.attributes.data as { error?: { message: string } }).error
        ?.message;

    for (const span of spans.values()) {
      expect(span.status.code).toBe(2);
      expect(span.attributes.data).toMatchObject({ status: 'failed' });
    }
    expect(errorOf('lock_full')).toBe(
      new LockWaitlistFullError('db-migrations').message
    );
    expect(errorOf('lock_big')).toBe(
      new LockConcurrencyTooHighError('db-migrations', 500, 64).message
    );
    expect(errorOf('lock_big_nomax')).toBe(
      new LockConcurrencyTooHighError('db-migrations', 500).message
    );
    expect(errorOf('lock_expired')).toBe(
      new LockFailedError('db-migrations', 'expired').message
    );
    expect(errorOf('lock_reclaimed')).toBe(
      new LockFailedError('db-migrations', 'reclaimed').message
    );
    expect(errorOf('lock_future')).toBe(
      new LockFailedError('db-migrations', 'some_new_reason').message
    );
    expect(errorOf('lock_full')).toContain(
      'https://workflow-sdk.dev/err/lock-waitlist-full'
    );
    expect(errorOf('lock_big')).toContain(
      'https://workflow-sdk.dev/err/lock-concurrency-too-high'
    );
    expect(errorOf('lock_expired')).toContain(
      'https://workflow-sdk.dev/err/lock-failed'
    );
    expect(spans.get('lock_big')?.attributes.data).toMatchObject({
      reason: 'concurrency_too_high',
      maxConcurrency: 64,
    });

    // Refused at once: a 0ms span. After a wait: lock_created to lock_failed.
    expect(bounds(spans.get('lock_full') as never)).toEqual([1000, 1000]);
    expect(bounds(spans.get('lock_expired') as never)).toEqual([1000, 4000]);
  });

  it('gives each of several locks in one run its own span and events', () => {
    const firstCreated = event('lock_created', {
      correlationId: 'lock_a',
      at: 1,
      eventData: { ...call, retryAt: at(30) },
    });
    const secondAcquired = event('lock_acquired', {
      correlationId: 'lock_b',
      at: 2,
      eventData: { ...held(9, 2, 62), key: 'billing', concurrency: 1 },
    });
    const secondReleased = event('lock_released', {
      correlationId: 'lock_b',
      at: 5,
      eventData: { fencingToken: 9, released: true, leaseExpired: false },
    });
    const events = [
      ...runStart(),
      firstCreated,
      secondAcquired,
      event('lock_acquired', {
        correlationId: 'lock_a',
        at: 3,
        eventData: { ...held(5, 3, 63), createdSlot: 3 },
      }),
      secondReleased,
      event('lock_released', {
        correlationId: 'lock_a',
        at: 7,
        eventData: { fencingToken: 5, released: true, leaseExpired: false },
      }),
    ];
    const trace = buildTrace(run, events, at(20), { isCompleteHistory: true });
    const spans = lockSpans(trace);

    expect(
      spans.map((span) => [span.spanId, span.name, ...bounds(span)])
    ).toEqual([
      ['lock_a', 'db-migrations', 1000, 7000],
      ['lock_b', 'billing', 2000, 5000],
    ]);
    expect(spans[1].attributes.data).toMatchObject({ fencingToken: 9 });

    // Lock events belong to their own spans, not the root run span.
    expect(
      filterSpanRawEvents(events, 'run', 'run_1').map((e) => e.eventType)
    ).toEqual(['run_created', 'run_started']);
    expect(
      filterSpanRawEvents(events, 'lock', 'lock_b').map((e) => e.eventType)
    ).toEqual(['lock_acquired', 'lock_released']);
    expect(getEventSpanId(firstCreated)).toBe('lock_a');
    expect(getEventSpanId(secondReleased)).toBe('lock_b');
  });
});
