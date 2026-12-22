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

  it('times lock waits and holds, and tints failures and late releases', () => {
    const lockEvent = (
      eventId: string,
      eventType: string,
      correlationId: string,
      seconds: number,
      eventData: Record<string, unknown>
    ) =>
      ({
        eventId,
        eventType,
        correlationId,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)),
        eventData,
      }) as unknown as Event;
    const call = { key: 'db-migrations', concurrency: 2, leaseTtlMs: 60_000 };
    const created = lockEvent('e1', 'lock_created', 'lock_a', 0, call);
    const acquired = lockEvent('e2', 'lock_acquired', 'lock_a', 2, {
      ...call,
      fencingToken: 7,
      createdSlot: 3,
    });
    const released = lockEvent('e3', 'lock_released', 'lock_a', 7, {
      fencingToken: 7,
      released: true,
      leaseExpired: false,
    });
    const immediate = lockEvent('e4', 'lock_acquired', 'lock_b', 1, {
      ...call,
      key: 'billing',
      fencingToken: 1,
    });
    const lateRelease = lockEvent('e5', 'lock_released', 'lock_b', 9, {
      fencingToken: 1,
      released: false,
      leaseExpired: true,
    });
    const full = lockEvent('e6', 'lock_failed', 'lock_c', 3, {
      ...call,
      reason: 'waitlist_full',
    });
    const tooHigh = lockEvent('e7', 'lock_failed', 'lock_d', 3, {
      ...call,
      reason: 'concurrency_too_high',
      maxConcurrency: 1,
    });
    const skipped = lockEvent('e8', 'lock_failed', 'lock_e', 4, {
      ...call,
      reason: 'held',
    });
    const events = [
      created,
      acquired,
      released,
      immediate,
      lateRelease,
      full,
      tooHigh,
      skipped,
    ];
    const lookups = buildEventLookups(events, null, new Set());
    const row = (event: Event) => buildEventRow(event, lookups);

    expect(row(created)).toMatchObject({
      resource: 'lock',
      name: 'db-migrations',
      level: 'default',
      message: 'concurrency 2 · queued',
    });
    // The wait, then the hold.
    expect(row(acquired)).toMatchObject({
      durationMs: 2000,
      message: 'token 7',
    });
    expect(row(released)).toMatchObject({
      name: 'db-migrations',
      level: 'default',
      durationMs: 5000,
    });
    // An immediate grant has no wait to time.
    expect(row(immediate).durationMs).toBeUndefined();
    expect(row(immediate).message).toBe('held at once · token 1');
    expect(row(lateRelease)).toMatchObject({
      name: 'billing',
      level: 'warning',
      message: 'lease expired before release',
      durationMs: 8000,
    });
    expect(row(full)).toMatchObject({
      level: 'error',
      message: 'waitlist full',
    });
    expect(row(tooHigh)).toMatchObject({
      level: 'error',
      message: 'concurrency too high (max 1)',
    });
    // A { wait: false } call on a held key skipped by choice: not an error.
    expect(row(skipped)).toMatchObject({
      resource: 'lock',
      name: 'db-migrations',
      level: 'muted',
      message: 'held: skipped, did not wait',
    });
  });
});
