/**
 * Functions for constructing OpenTelemetry spans from workflow entities
 */

import { parseStepName, parseWorkflowName } from '@workflow/utils/parse-name';
import {
  type Event,
  isHookLifecycleEventType,
  isRunCreationEvent,
  isTerminalStepEventType,
  type WorkflowRun,
} from '@workflow/world';
import type { StartHookCreation } from '../../lib/start-hook';
import type { Span, SpanEvent } from '../../lib/trace-types';
import { calculateDuration, dateToOtelTime } from './trace-time-utils';

export const WORKFLOW_LIBRARY = {
  name: 'workflow-development-kit',
  version: '4.0.0',
};

/**
 * Event types that should be displayed as visual markers in the trace viewer
 */
const MARKER_EVENT_TYPES: Set<Event['eventType']> = new Set([
  'hook_created',
  'hook_received',
  'hook_disposed',
  'step_started',
  'step_retrying',
  'step_failed',
  'run_failed',
  'wait_created',
  'wait_completed',
  'rate_created',
  'rate_acquired',
  'rate_failed',
  'lock_created',
  'lock_acquired',
  'lock_released',
  'lock_failed',
  'attr_set',
]);

export const getEventTimestamp = (
  event: Event | undefined
): Date | undefined => {
  const value = event?.occurredAt ?? event?.createdAt;
  if (!value) return undefined;

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

/**
 * Convert workflow events to span events
 * Only includes events that should be displayed as markers
 */
function convertEventsToSpanEvents(
  events: Event[],
  filterTypes = true,
  options: { preferOccurredAt?: boolean } = {}
): SpanEvent[] {
  return events
    .filter((event) =>
      filterTypes ? MARKER_EVENT_TYPES.has(event.eventType) : true
    )
    .map((event) => ({
      name: event.eventType,
      timestamp: dateToOtelTime(
        options.preferOccurredAt
          ? (getEventTimestamp(event) ?? event.createdAt)
          : event.createdAt
      ),
      attributes: {
        eventId: event.eventId,
        correlationId: event.correlationId,
        eventData: 'eventData' in event ? event.eventData : undefined,
      },
      // Control whether to show vertical line in timeline
      showVerticalLine: isHookLifecycleEventType(event.eventType),
    }));
}

export const waitEventsToWaitEntity = (
  events: Event[]
): {
  waitId: string;
  runId: string;
  createdAt: Date;
  resumeAt?: Date;
  completedAt?: Date;
} | null => {
  const startEvent = events.find((event) => event.eventType === 'wait_created');
  if (!startEvent) {
    return null;
  }
  const completedEvent = events.find(
    (event) => event.eventType === 'wait_completed'
  );
  return {
    waitId: startEvent.correlationId,
    runId: startEvent.runId,
    createdAt: getEventTimestamp(startEvent) ?? startEvent.createdAt,
    resumeAt: startEvent.eventData?.resumeAt
      ? new Date(startEvent.eventData.resumeAt)
      : undefined,
    completedAt: getEventTimestamp(completedEvent),
  };
};

/**
 * Converts a workflow Wait to an OpenTelemetry Span
 */
export function waitToSpan(
  events: Event[],
  maxEndTime: Date,
  fallbackEndTime = maxEndTime
): Span | null {
  const wait = waitEventsToWaitEntity(events);
  if (!wait) {
    return null;
  }
  const startTime = wait.createdAt;
  const startMs = startTime.getTime();
  let endTime = wait.completedAt;
  if (!endTime) {
    const fallbackCap =
      wait.resumeAt && wait.resumeAt.getTime() < fallbackEndTime.getTime()
        ? wait.resumeAt
        : fallbackEndTime;
    endTime =
      maxEndTime.getTime() > startMs &&
      maxEndTime.getTime() < fallbackCap.getTime()
        ? maxEndTime
        : fallbackCap;
  }
  const start = dateToOtelTime(startTime);
  const end = dateToOtelTime(endTime);
  const duration = calculateDuration(startTime, endTime);
  const spanEvents = convertEventsToSpanEvents(events, false);
  return {
    spanId: wait.waitId,
    name: 'sleep',
    kind: 1, // INTERNAL span kind
    resource: 'sleep',
    library: WORKFLOW_LIBRARY,
    status: { code: 0 },
    traceFlags: 1,
    attributes: {
      resource: 'sleep' as const,
      data: wait, // wait is a plain object built from events, no non-cloneable types
    },
    links: [],
    events: spanEvents,
    duration,
    startTime: start,
    endTime: end,
  };
}

const parseOptionalDate = (value: unknown): Date | undefined => {
  if (value == null) return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const RATE_LIMIT_MAX_WAIT_DOCS_URL =
  'https://workflow-sdk.dev/docs/errors/rate-limit-max-wait';

function buildRateFailedError(params: {
  key?: string;
  acquireAt?: Date;
  reason?: string;
}): { message: string } {
  const { key, acquireAt, reason } = params;
  const target = key ? `Rate limit "${key}"` : 'Rate limit';
  if (reason === 'max_wait') {
    const slot = acquireAt ? ` (next slot at ${acquireAt.toISOString()})` : '';
    return {
      message: `${target} has no slot within the call's maxWait${slot}\n╰▶ docs: ${RATE_LIMIT_MAX_WAIT_DOCS_URL}`,
    };
  }
  return {
    message: reason ? `${target} failed (${reason})` : `${target} failed`,
  };
}

export const rateEventsToRateEntity = (
  events: Event[]
): {
  rateId: string;
  runId: string;
  key?: string;
  limit?: number;
  periodMs?: number;
  burst?: number;
  status: 'waiting' | 'acquired' | 'failed';
  createdAt: Date;
  acquireAt?: Date;
  expiresAt?: Date;
  completedAt?: Date;
  lateWakes?: number;
  reason?: string;
  error?: { message: string };
  specVersion?: number;
} | null => {
  if (events.length === 0) {
    return null;
  }

  const createdEvents = events.filter(
    (event) => event.eventType === 'rate_created'
  );
  const terminalEvent = events
    .slice()
    .reverse()
    .find(
      (event) =>
        event.eventType === 'rate_acquired' || event.eventType === 'rate_failed'
    );
  const anchorEvent = createdEvents[0] ?? terminalEvent ?? events[0];
  if (!anchorEvent) {
    return null;
  }

  const latestCreated = createdEvents.at(-1);
  const createdData =
    latestCreated && 'eventData' in latestCreated
      ? (latestCreated.eventData as Record<string, unknown> | undefined)
      : undefined;
  const terminalData =
    terminalEvent && 'eventData' in terminalEvent
      ? (terminalEvent.eventData as Record<string, unknown> | undefined)
      : undefined;
  const anchorData =
    'eventData' in anchorEvent
      ? (anchorEvent.eventData as Record<string, unknown> | undefined)
      : undefined;

  const key =
    (typeof createdData?.key === 'string' ? createdData.key : undefined) ??
    (typeof terminalData?.key === 'string' ? terminalData.key : undefined) ??
    (typeof anchorData?.key === 'string' ? anchorData.key : undefined);
  const limit =
    (typeof createdData?.limit === 'number' ? createdData.limit : undefined) ??
    (typeof terminalData?.limit === 'number'
      ? terminalData.limit
      : undefined) ??
    (typeof anchorData?.limit === 'number' ? anchorData.limit : undefined);
  const periodMs =
    (typeof createdData?.periodMs === 'number'
      ? createdData.periodMs
      : undefined) ??
    (typeof terminalData?.periodMs === 'number'
      ? terminalData.periodMs
      : undefined) ??
    (typeof anchorData?.periodMs === 'number'
      ? anchorData.periodMs
      : undefined);
  const burst =
    (typeof createdData?.burst === 'number' ? createdData.burst : undefined) ??
    (typeof terminalData?.burst === 'number'
      ? terminalData.burst
      : undefined) ??
    (typeof anchorData?.burst === 'number' ? anchorData.burst : undefined);
  const acquireAt =
    parseOptionalDate(terminalData?.acquireAt) ??
    parseOptionalDate(createdData?.acquireAt) ??
    parseOptionalDate(anchorData?.acquireAt);
  const expiresAt =
    parseOptionalDate(createdData?.expiresAt) ??
    parseOptionalDate(terminalData?.expiresAt) ??
    parseOptionalDate(anchorData?.expiresAt);
  const rawLateWakes =
    typeof terminalData?.lateWakes === 'number'
      ? terminalData.lateWakes
      : typeof createdData?.lateWakes === 'number'
        ? createdData.lateWakes
        : undefined;
  const lateWakes =
    rawLateWakes !== undefined && rawLateWakes > 0 ? rawLateWakes : undefined;
  const reason =
    terminalEvent?.eventType === 'rate_failed' &&
    typeof terminalData?.reason === 'string'
      ? terminalData.reason
      : undefined;

  const status: 'waiting' | 'acquired' | 'failed' =
    terminalEvent?.eventType === 'rate_failed'
      ? 'failed'
      : terminalEvent?.eventType === 'rate_acquired'
        ? 'acquired'
        : 'waiting';

  const createdAt = getEventTimestamp(anchorEvent) ?? anchorEvent.createdAt;
  const completedAt = terminalEvent
    ? (getEventTimestamp(terminalEvent) ?? terminalEvent.createdAt)
    : undefined;

  const error =
    status === 'failed'
      ? buildRateFailedError({ key, acquireAt, reason })
      : undefined;

  return {
    rateId: anchorEvent.correlationId ?? '',
    runId: anchorEvent.runId,
    ...(key !== undefined ? { key } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(periodMs !== undefined ? { periodMs } : {}),
    ...(burst !== undefined ? { burst } : {}),
    status,
    createdAt,
    ...(acquireAt !== undefined ? { acquireAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(lateWakes !== undefined ? { lateWakes } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(anchorEvent.specVersion !== undefined
      ? { specVersion: anchorEvent.specVersion }
      : {}),
  };
};

/**
 * Converts workflow Rate Limit events to an OpenTelemetry Span
 */
export function rateToSpan(
  events: Event[],
  maxEndTime: Date,
  fallbackEndTime = maxEndTime
): Span | null {
  const rate = rateEventsToRateEntity(events);
  if (!rate) {
    return null;
  }

  const startTime = rate.createdAt;
  const startMs = startTime.getTime();
  let endTime = rate.completedAt;
  if (!endTime) {
    const fallbackCap =
      rate.acquireAt && rate.acquireAt.getTime() < fallbackEndTime.getTime()
        ? rate.acquireAt
        : fallbackEndTime;
    endTime =
      maxEndTime.getTime() > startMs &&
      maxEndTime.getTime() < fallbackCap.getTime()
        ? maxEndTime
        : fallbackCap;
  }
  if (endTime.getTime() < startMs) {
    endTime = startTime;
  }

  const start = dateToOtelTime(startTime);
  const end = dateToOtelTime(endTime);
  const duration = calculateDuration(startTime, endTime);
  const spanEvents = convertEventsToSpanEvents(events, false, {
    preferOccurredAt: true,
  });

  return {
    spanId: rate.rateId,
    name: rate.key ?? (rate.rateId || 'rate limit'),
    kind: 1, // INTERNAL span kind
    resource: 'rate',
    library: WORKFLOW_LIBRARY,
    status: { code: rate.status === 'failed' ? 2 : 0 },
    traceFlags: 1,
    attributes: {
      resource: 'rate' as const,
      data: rate,
    },
    links: [],
    events: spanEvents,
    duration,
    startTime: start,
    endTime: end,
  };
}

// ---------------------------------------------------------------------------
// Concurrency locks (`experimental_lock()`)
// ---------------------------------------------------------------------------

/**
 * The docs slugs of the errors `experimental_lock()` rejects a failed call
 * with. They mirror `ERROR_SLUGS` in `@workflow/errors`, which this package
 * only has as a dev dependency.
 */
const LOCK_ERROR_DOCS_BASE_URL = 'https://workflow-sdk.dev/err';
const LOCK_ERROR_SLUGS = {
  waitlistFull: 'lock-waitlist-full',
  concurrencyTooHigh: 'lock-concurrency-too-high',
  failed: 'lock-failed',
  wait: 'lock-wait',
} as const;

/**
 * The error the SDK rejects a `lock_failed` call with, as its message reads:
 * a full waitlist, too high a concurrency and a `{ wait: false }` call that
 * found the key held (`LockWaitError`) have their own, and every other
 * reason means the call ended before it ever held a slot.
 */
export function buildLockFailedError(params: {
  key?: string;
  concurrency?: number;
  reason?: string;
  maxConcurrency?: number;
}): { message: string } {
  const { key, concurrency, reason, maxConcurrency } = params;
  const target = key !== undefined ? `Lock ${JSON.stringify(key)}` : 'Lock';
  const withDocs = (title: string, slug: string) => ({
    message: `${title}\n╰▶ docs: ${LOCK_ERROR_DOCS_BASE_URL}/${slug}`,
  });
  if (reason === 'waitlist_full') {
    return withDocs(
      `${target} has too many calls waiting for it already`,
      LOCK_ERROR_SLUGS.waitlistFull
    );
  }
  if (reason === 'held') {
    return withDocs(
      `${target} had no free slot, and the call asked not to wait for one ({ wait: false })`,
      LOCK_ERROR_SLUGS.wait
    );
  }
  if (reason === 'concurrency_too_high') {
    const asked =
      concurrency !== undefined
        ? `asked for concurrency ${concurrency}`
        : 'asked for too high a concurrency';
    return withDocs(
      maxConcurrency === undefined
        ? `${target} ${asked}, which is more than this World accepts`
        : `${target} ${asked}, but this World accepts at most ${maxConcurrency}`,
      LOCK_ERROR_SLUGS.concurrencyTooHigh
    );
  }
  return withDocs(
    `${target} failed before it was held (${reason ?? 'unknown'})`,
    LOCK_ERROR_SLUGS.failed
  );
}

/**
 * Where a lock call stands:
 *
 * - `waiting`: queued (`lock_created`), not held yet;
 * - `held`: holds a slot, and the run is still live with the lease unspent;
 * - `released`: gave its slot back (`lock_released`);
 * - `expired`: never released, and its lease ran out first;
 * - `reclaimed`: never released, and the run ended first, so the World freed
 *   the slot;
 * - `skipped`: a `{ wait: false }` call found the key held, so it took no
 *   slot and did not wait (`lock_failed` with reason `held`). Not an error:
 *   the workflow asked for this outcome;
 * - `failed`: the World refused the call or its entry ended before it was
 *   held (`lock_failed`).
 */
export type LockCallStatus =
  | 'waiting'
  | 'held'
  | 'released'
  | 'expired'
  | 'reclaimed'
  | 'skipped'
  | 'failed';

const LOCK_OUTCOME_LABELS: Record<LockCallStatus, string> = {
  waiting: 'Waiting for a slot',
  held: 'Held',
  released: 'Released',
  expired: 'Lease expired before release',
  reclaimed: 'Freed when the run ended',
  skipped: 'Held: skipped, did not wait',
  failed: 'Failed before it was held',
};

export interface LockEntity {
  lockId: string;
  runId: string;
  key?: string;
  concurrency?: number;
  leaseTtlMs?: number;
  status: LockCallStatus;
  /** {@link status} in words, for the detail panel. */
  outcome: string;
  /** When the call was made: its `lock_created`, or an immediate grant. */
  createdAt: Date;
  /** The waiting call's backstop. */
  retryAt?: Date;
  /** When the call got its slot (`lock_acquired`). */
  acquiredAt?: Date;
  fencingToken?: number;
  leaseExpiresAt?: Date;
  /** When the call gave its slot back (`lock_released`). */
  releasedAt?: Date;
  /** From `lock_released`: whether the slot was still held. */
  released?: boolean;
  /** From `lock_released`: the lease ran out before the release. */
  leaseExpired?: boolean;
  /** When a failed call settled (`lock_failed`). */
  completedAt?: Date;
  reason?: string;
  maxConcurrency?: number;
  error?: { message: string };
  specVersion?: number;
}

const eventDataOf = (event: Event | undefined) =>
  event && 'eventData' in event
    ? (event.eventData as Record<string, unknown> | undefined)
    : undefined;

const firstOfType = (events: Event[], type: Event['eventType']) =>
  events.find((event) => event.eventType === type);

/** Where a call stands, from which of its events exist. */
function lockCallStatus(call: {
  failed: boolean;
  /** The failure is a `{ wait: false }` call that found the key held. */
  skipped: boolean;
  acquired: boolean;
  released: boolean;
  leaseExpiresAt?: Date;
  runEndedAt?: Date;
  now?: Date;
}): LockCallStatus {
  if (call.failed && !call.acquired) return call.skipped ? 'skipped' : 'failed';
  if (call.released) return 'released';
  if (!call.acquired) return 'waiting';
  const horizon = call.runEndedAt ?? call.now;
  if (call.leaseExpiresAt && horizon && call.leaseExpiresAt <= horizon) {
    return 'expired';
  }
  return call.runEndedAt ? 'reclaimed' : 'held';
}

/**
 * Folds one `experimental_lock()` call's events (one `lock_<ulid>`
 * correlation id) into the entity the trace viewer and detail panel show.
 *
 * A call the World granted at once has a `lock_acquired` and no
 * `lock_created`. A held call that was never released is `expired` once its
 * lease is behind `now` (or behind the run's end), `reclaimed` when the run
 * ended first, and `held` otherwise. Without `now` or `runEndedAt`, it stays
 * `held`.
 */
export const lockEventsToLockEntity = (
  events: Event[],
  options: { runEndedAt?: Date; now?: Date } = {}
): LockEntity | null => {
  if (events.length === 0) {
    return null;
  }
  const created = firstOfType(events, 'lock_created');
  const acquired = firstOfType(events, 'lock_acquired');
  const releasedEvent = firstOfType(events, 'lock_released');
  const failed = firstOfType(events, 'lock_failed');
  const anchor = created ?? acquired ?? failed ?? events[0];

  const createdData = eventDataOf(created);
  const acquiredData = eventDataOf(acquired);
  const releasedData = eventDataOf(releasedEvent);
  const failedData = eventDataOf(failed);
  const callData = [createdData, acquiredData, failedData];
  const pick = <T>(
    field: string,
    guard: (value: unknown) => value is T
  ): T | undefined => {
    for (const data of callData) {
      const value = data?.[field];
      if (guard(value)) return value;
    }
    return undefined;
  };
  const isString = (value: unknown): value is string =>
    typeof value === 'string';
  const isNumber = (value: unknown): value is number =>
    typeof value === 'number';

  const key = pick('key', isString);
  const concurrency = pick('concurrency', isNumber);
  const leaseTtlMs = pick('leaseTtlMs', isNumber);
  const acquiredAt = acquired
    ? (getEventTimestamp(acquired) ?? acquired.createdAt)
    : undefined;
  const fencingToken = isNumber(acquiredData?.fencingToken)
    ? acquiredData.fencingToken
    : isNumber(releasedData?.fencingToken)
      ? releasedData.fencingToken
      : undefined;
  const leaseExpiresAt = parseOptionalDate(acquiredData?.leaseExpiresAt);
  const releasedAt = releasedEvent
    ? (getEventTimestamp(releasedEvent) ?? releasedEvent.createdAt)
    : undefined;
  const released =
    typeof releasedData?.released === 'boolean'
      ? releasedData.released
      : undefined;
  const leaseExpired =
    typeof releasedData?.leaseExpired === 'boolean'
      ? releasedData.leaseExpired
      : undefined;
  const failedAt = failed
    ? (getEventTimestamp(failed) ?? failed.createdAt)
    : undefined;
  const reason =
    failed && isString(failedData?.reason) ? failedData.reason : undefined;
  const maxConcurrency =
    failed && isNumber(failedData?.maxConcurrency)
      ? failedData.maxConcurrency
      : undefined;

  const status = lockCallStatus({
    failed: failed !== undefined,
    skipped: reason === 'held',
    acquired: acquired !== undefined,
    released: releasedEvent !== undefined,
    leaseExpiresAt,
    ...options,
  });

  const createdAt = getEventTimestamp(anchor) ?? anchor.createdAt;
  const retryAt =
    status === 'waiting' ? parseOptionalDate(createdData?.retryAt) : undefined;
  const settledWithoutSlot = status === 'failed' || status === 'skipped';
  const completedAt = settledWithoutSlot ? failedAt : undefined;
  // A skipped call keeps the message of the `LockWaitError` the workflow
  // caught, with its docs link, though its span is not an error.
  const error = settledWithoutSlot
    ? buildLockFailedError({ key, concurrency, reason, maxConcurrency })
    : undefined;

  return {
    lockId: anchor.correlationId ?? '',
    runId: anchor.runId,
    ...(key !== undefined ? { key } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
    status,
    outcome:
      status === 'released' && leaseExpired
        ? 'Released after lease expired'
        : LOCK_OUTCOME_LABELS[status],
    createdAt,
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(acquiredAt !== undefined ? { acquiredAt } : {}),
    ...(fencingToken !== undefined ? { fencingToken } : {}),
    ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
    ...(releasedAt !== undefined ? { releasedAt } : {}),
    ...(released !== undefined ? { released } : {}),
    ...(leaseExpired !== undefined ? { leaseExpired } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(anchor.specVersion !== undefined
      ? { specVersion: anchor.specVersion }
      : {}),
  };
};

/**
 * Converts one `experimental_lock()` call to a single OpenTelemetry span: the
 * wait for a slot (`lock_created` → `lock_acquired` / `lock_failed`) and the
 * hold (`lock_acquired` → `lock_released`) are two segments of the same bar,
 * so the span id stays the call's correlation id.
 *
 * - A call still waiting runs open to the latest known event.
 * - A slot never released ends at its lease expiry when that came first, at
 *   the run's end when the run ended first, and runs open to the latest known
 *   event while the run is live.
 * - A failed call carries OTel error status and a structured `error`. A
 *   skipped call (`{ wait: false }` on a held key) carries the same `error`
 *   message, but an OK status: the workflow chose not to wait.
 */
export function lockToSpan(
  events: Event[],
  maxEndTime: Date,
  fallbackEndTime = maxEndTime,
  runEndedAt?: Date
): Span | null {
  const lock = lockEventsToLockEntity(events, {
    runEndedAt,
    now: fallbackEndTime,
  });
  if (!lock) {
    return null;
  }

  const startTime = lock.createdAt;
  const startMs = startTime.getTime();
  const openEnd = (cap: Date) =>
    maxEndTime.getTime() > startMs && maxEndTime.getTime() < cap.getTime()
      ? maxEndTime
      : cap;

  let endTime: Date;
  switch (lock.status) {
    case 'failed':
    case 'skipped':
      endTime = lock.completedAt ?? startTime;
      break;
    case 'released':
      endTime = lock.releasedAt ?? startTime;
      break;
    case 'expired':
      endTime = lock.leaseExpiresAt ?? fallbackEndTime;
      break;
    case 'reclaimed':
      endTime = runEndedAt ?? fallbackEndTime;
      break;
    case 'held':
      endTime = openEnd(fallbackEndTime);
      break;
    default:
      endTime = openEnd(fallbackEndTime);
  }
  if (endTime.getTime() < startMs) {
    endTime = startTime;
  }

  const start = dateToOtelTime(startTime);
  const end = dateToOtelTime(endTime);
  const duration = calculateDuration(startTime, endTime);
  const spanEvents = convertEventsToSpanEvents(events, false, {
    preferOccurredAt: true,
  });

  return {
    spanId: lock.lockId,
    name: lock.key ?? (lock.lockId || 'lock'),
    kind: 1, // INTERNAL span kind
    resource: 'lock',
    library: WORKFLOW_LIBRARY,
    status: { code: lock.status === 'failed' ? 2 : 0 },
    traceFlags: 1,
    attributes: {
      resource: 'lock' as const,
      data: lock,
    },
    links: [],
    events: spanEvents,
    duration,
    startTime: start,
    endTime: end,
  };
}

export type GetStepAttributes = (
  events: Event[]
) => Record<string, unknown> | undefined;

export const stepEventsToStepEntity = (
  events: Event[]
): {
  stepId: string;
  runId: string;
  stepName: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  attempt: number;
  createdAt: Date;
  updatedAt: Date;
  startedAt?: Date;
  completedAt?: Date;
  specVersion?: number;
} | null => {
  const createdEvent = events.find(
    (event) => event.eventType === 'step_created'
  );

  // V1 runs don't emit step_created events, and a World may record an inline
  // step's creation on its `step_started` alone. Fall back to the earliest
  // event in the group so we can still build a step span.
  const anchorEvent = createdEvent ?? events[0];
  const firstStartedEvent = events.find(
    (event) => event.eventType === 'step_started'
  );
  if (!anchorEvent) {
    return null;
  }

  // Walk events to derive status, attempt count, and timestamps.
  // Handles both step_retrying and consecutive step_started as retry signals.
  let status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' =
    'pending';
  let attempt = 0;
  let startedAt: Date | undefined;
  let completedAt: Date | undefined;

  for (const e of events) {
    switch (e.eventType) {
      case 'step_started':
        status = 'running';
        attempt += 1;
        if (!startedAt) startedAt = getEventTimestamp(e) ?? e.createdAt;
        completedAt = undefined;
        break;
      case 'step_completed':
        status = 'completed';
        completedAt = getEventTimestamp(e) ?? e.createdAt;
        break;
      case 'step_failed':
        status = 'failed';
        completedAt = getEventTimestamp(e) ?? e.createdAt;
        break;
      case 'step_retrying':
        status = 'pending';
        completedAt = undefined;
        break;
    }
  }

  // Ensure at least attempt 1 if we never saw step_started
  if (attempt === 0) attempt = 1;

  const lastEvent = events[events.length - 1];

  return {
    stepId: anchorEvent.correlationId ?? '',
    runId: anchorEvent.runId,
    stepName:
      createdEvent?.eventData?.stepName ??
      firstStartedEvent?.eventData?.stepName ??
      '',
    status,
    attempt,
    createdAt: getEventTimestamp(anchorEvent) ?? anchorEvent.createdAt,
    updatedAt:
      getEventTimestamp(lastEvent) ??
      lastEvent?.createdAt ??
      anchorEvent.createdAt,
    startedAt,
    completedAt,
    specVersion: anchorEvent.specVersion,
  };
};

/**
 * Converts step events to an OpenTelemetry Span
 */
export function stepToSpan(
  stepEvents: Event[],
  maxEndTime: Date,
  getStepAttributes?: GetStepAttributes
): Span | null {
  const step = stepEventsToStepEntity(stepEvents);
  if (!step) {
    return null;
  }
  const parsedName =
    parseStepName(String(step.stepName)) ??
    parseWorkflowName(String(step.stepName));

  const attributes = {
    resource: 'step' as const,
    data: {
      ...getStepAttributes?.(stepEvents),
      // Canonical event-derived fields cannot be overridden by extensions.
      ...step,
    },
  };

  const resource = 'step';

  // Include ALL correlated events on the span so the sidebar detail view
  // can display them. The timeline uses the `showVerticalLine` flag to
  // determine which events appear as markers.
  const events = convertEventsToSpanEvents(stepEvents, false, {
    preferOccurredAt: true,
  });

  // Use the event occurrence timestamp for step spans when it is available,
  // falling back to the ingest timestamp used by older event streams.
  const spanStartEvent =
    stepEvents.find((event) => event.eventType === 'step_created') ??
    stepEvents[0];
  const spanStartTime =
    getEventTimestamp(spanStartEvent) ?? new Date(step.createdAt);
  let activeStartTime = step.startedAt ? new Date(step.startedAt) : undefined;
  const firstStartEvent = stepEvents.find(
    (event) => event.eventType === 'step_started'
  );
  if (firstStartEvent) {
    activeStartTime =
      getEventTimestamp(firstStartEvent) ?? new Date(firstStartEvent.createdAt);
  }

  let endTime = new Date(maxEndTime);
  if (step.completedAt) {
    const completedEvent = stepEvents
      .slice()
      .reverse()
      .find((event) => isTerminalStepEventType(event.eventType));
    endTime = getEventTimestamp(completedEvent) ?? new Date(step.completedAt);
  }

  return {
    spanId: String(step.stepId),
    name: parsedName?.shortName ?? String(step.stepName),
    kind: 1, // INTERNAL span kind
    resource,
    library: WORKFLOW_LIBRARY,
    status: { code: 0 },
    traceFlags: 1,
    attributes,
    links: [],
    events,
    startTime: dateToOtelTime(spanStartTime),
    endTime: dateToOtelTime(endTime),
    duration: calculateDuration(spanStartTime, endTime),
    // Only set activeStartTime if it differs from startTime (i.e., there was a queued period)
    activeStartTime:
      activeStartTime && activeStartTime.getTime() > spanStartTime.getTime()
        ? dateToOtelTime(activeStartTime)
        : undefined,
  };
}

/**
 * Builds a Hook from its events. A run's start Hook has no `hook_created`
 * (the run's creation stands for it), so pass its `startHook` creation from
 * `findStartHookCreation` to build it from deliveries alone.
 */
const hookEventsToHookEntity = (
  events: Event[],
  startHook?: StartHookCreation
): {
  hookId: string;
  runId: string;
  token?: string;
  createdAt: Date;
  receivedCount: number;
  lastReceivedAt?: Date;
  disposedAt?: Date;
} | null => {
  const createdEvent = events.find(
    (event) => event.eventType === 'hook_created'
  );
  const creation = createdEvent
    ? {
        hookId: createdEvent.correlationId,
        runId: createdEvent.runId,
        token: createdEvent.eventData?.token,
        createdAt: getEventTimestamp(createdEvent) ?? createdEvent.createdAt,
      }
    : startHook &&
        events.every((event) => event.correlationId === startHook.hookId)
      ? startHook
      : undefined;
  if (!creation) {
    return null;
  }
  const receivedEvents = events.filter(
    (event) => event.eventType === 'hook_received'
  );
  const disposedEvents = events.filter(
    (event) => event.eventType === 'hook_disposed'
  );
  const lastReceivedEvent = receivedEvents.at(-1);
  return {
    hookId: creation.hookId,
    runId: creation.runId,
    token: creation.token,
    createdAt: creation.createdAt,
    receivedCount: receivedEvents.length,
    lastReceivedAt: getEventTimestamp(lastReceivedEvent),
    disposedAt: getEventTimestamp(disposedEvents.at(-1)),
  };
};

/**
 * Converts a workflow Hook to an OpenTelemetry Span
 */
export function hookToSpan(
  hookEvents: Event[],
  maxEndTime: Date,
  startHook?: StartHookCreation
): Span | null {
  const hook = hookEventsToHookEntity(hookEvents, startHook);
  if (!hook) {
    return null;
  }

  // Convert hook-related events to span events
  const events = convertEventsToSpanEvents(hookEvents, false);

  const endTime = hook.disposedAt || maxEndTime;

  return {
    spanId: String(hook.hookId),
    name: hook.token ?? String(hook.hookId),
    kind: 1, // INTERNAL span kind
    resource: 'hook',
    library: WORKFLOW_LIBRARY,
    status: { code: 1 },
    traceFlags: 1,
    attributes: {
      resource: 'hook' as const,
      data: hook,
    },
    links: [],
    events,
    startTime: dateToOtelTime(hook.createdAt),
    endTime: dateToOtelTime(endTime),
    duration: calculateDuration(hook.createdAt, endTime),
  };
}

/**
 * Creates a root span for the workflow run
 */
export function runToSpan(
  run: WorkflowRun,
  runEvents: Event[],
  nowTime?: Date
): Span {
  const now = nowTime ?? new Date();

  // Prefer the event occurrence timestamp when available so the root span
  // lines up with child spans that already use event occurrence time.
  // The run's creation: its `run_created`, or on spec >= 9 the `run_started`
  // that created the run at the first slot (no `run_created` in the log).
  const runCreatedEvent = runEvents.find(isRunCreationEvent);
  const runStartedEvent = runEvents.find(
    (event) => event.eventType === 'run_started'
  );
  const terminalEvent = runEvents
    .slice()
    .reverse()
    .find(
      (event) =>
        event.eventType === 'run_completed' ||
        event.eventType === 'run_failed' ||
        event.eventType === 'run_cancelled'
    );
  const spanStartTime =
    getEventTimestamp(runCreatedEvent) ?? new Date(run.createdAt);
  const activeStartTime =
    getEventTimestamp(runStartedEvent) ??
    (run.startedAt ? new Date(run.startedAt) : undefined);
  const completedAt =
    getEventTimestamp(terminalEvent) ?? run.completedAt ?? undefined;
  const endTime = completedAt ?? now;
  const wasCancelled =
    run.status === 'cancelled' || terminalEvent?.eventType === 'run_cancelled';
  const cancelReason =
    terminalEvent?.eventType === 'run_cancelled' &&
    typeof terminalEvent.eventData?.cancelReason === 'string'
      ? terminalEvent.eventData.cancelReason
      : null;

  // Only embed identification fields, not the full object with
  // input/output/error which may contain non-cloneable types. Lifecycle
  // timestamps are event-derived so detail rows align with the span timeline.
  const { input: _i, output: _o, error: _e, ...runIdentity } = run;
  const attributes = {
    resource: 'run' as const,
    data: {
      ...runIdentity,
      createdAt: spanStartTime,
      startedAt: activeStartTime,
      completedAt,
      ...(wasCancelled ? { cancelReason } : {}),
    },
  };

  // Convert run-level events to span events
  const events = convertEventsToSpanEvents(runEvents, false, {
    preferOccurredAt: true,
  });

  return {
    spanId: String(run.runId),
    name: String(parseWorkflowName(run.workflowName)?.shortName ?? '?'),
    kind: 1, // INTERNAL span kind
    resource: 'run',
    library: WORKFLOW_LIBRARY,
    status: { code: 0 },
    traceFlags: 1,
    attributes,
    links: [],
    events,
    startTime: dateToOtelTime(spanStartTime),
    endTime: dateToOtelTime(endTime),
    duration: calculateDuration(spanStartTime, endTime),
    // Only set activeStartTime if it differs from startTime (i.e., there was a queued period)
    activeStartTime:
      activeStartTime && activeStartTime.getTime() > spanStartTime.getTime()
        ? dateToOtelTime(activeStartTime)
        : undefined,
  };
}
