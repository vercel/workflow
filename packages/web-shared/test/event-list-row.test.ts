import type { Event } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import { DUPLICATE_EVENT_MESSAGE } from '../src/lib/duplicate-events.js';
import {
  buildEventLookups,
  buildEventRow,
} from '../src/lib/event-list-model.js';

const stepFailed = {
  eventId: 'evnt_step_failed',
  eventType: 'step_failed',
  correlationId: 'step_1',
  createdAt: new Date(2026, 0, 1),
} as Event;

describe('buildEventRow', () => {
  it('tints a failure, and mutes the same event as a duplicate', () => {
    const row = (duplicateEventIds: Set<string>) =>
      buildEventRow(
        stepFailed,
        buildEventLookups([stepFailed], null, duplicateEventIds)
      );

    expect(row(new Set())).toMatchObject({
      level: 'error',
      message: 'failed',
      notice: undefined,
    });
    expect(row(new Set([stepFailed.eventId]))).toMatchObject({
      level: 'muted',
      message: 'duplicate, ignored on replay',
      notice: DUPLICATE_EVENT_MESSAGE,
    });
  });

  it('maps rate limit events to the rate resource, key name, duration, and error level', () => {
    const rateCreated = {
      eventId: 'evnt_rate_1',
      eventType: 'rate_created',
      correlationId: 'rate_1',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      eventData: {
        key: 'openai',
        limit: 60,
        periodMs: 60_000,
        acquireAt: new Date('2026-01-01T00:00:02.000Z'),
        expiresAt: new Date('2026-01-01T00:01:00.000Z'),
      },
    } as unknown as Event;
    const rateAcquired = {
      eventId: 'evnt_rate_2',
      eventType: 'rate_acquired',
      correlationId: 'rate_1',
      createdAt: new Date('2026-01-01T00:00:02.000Z'),
      eventData: {
        key: 'openai',
        limit: 60,
        periodMs: 60_000,
        acquireAt: new Date('2026-01-01T00:00:02.000Z'),
      },
    } as unknown as Event;
    const rateFailed = {
      eventId: 'evnt_rate_3',
      eventType: 'rate_failed',
      correlationId: 'rate_2',
      createdAt: new Date('2026-01-01T00:00:03.000Z'),
      eventData: {
        key: 'stripe',
        limit: 10,
        periodMs: 1_000,
        expiresAt: new Date('2026-01-01T00:00:03.000Z'),
        reason: 'max_wait',
      },
    } as unknown as Event;

    const lookups = buildEventLookups(
      [rateCreated, rateAcquired, rateFailed],
      null,
      new Set()
    );

    expect(buildEventRow(rateCreated, lookups)).toMatchObject({
      resource: 'rate',
      name: 'openai',
      level: 'default',
    });
    expect(buildEventRow(rateAcquired, lookups)).toMatchObject({
      resource: 'rate',
      name: 'openai',
      level: 'default',
      durationMs: 2000,
    });
    expect(buildEventRow(rateFailed, lookups)).toMatchObject({
      resource: 'rate',
      name: 'stripe',
      level: 'error',
      message: 'max wait exceeded',
    });
  });
});
