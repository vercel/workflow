/**
 * Builds a complete trace from a WorkflowRun and its Events.
 *
 * This module groups raw events by correlation ID and entity type,
 * converts each group into an OpenTelemetry-style Span, and returns
 * a fully-formed Trace ready for the trace viewer.
 */

import {
  type Event,
  isHookLifecycleEventType,
  isLockEventType,
  isRateEventType,
  isStepEventType,
  isWaitEventType,
  type WorkflowRun,
} from '@workflow/world';
import {
  type GetStepAttributes,
  getEventTimestamp,
  hookToSpan,
  lockToSpan,
  rateToSpan,
  runToSpan,
  stepToSpan,
  WORKFLOW_LIBRARY,
  waitToSpan,
} from '../components/workflow-traces/trace-span-construction';
import { otelTimeToMs } from '../components/workflow-traces/trace-time-utils';
import { findDuplicateEventIds } from './duplicate-events';
import { isSealedNoopEvent } from './sealed-events';
import { findStartHookCreation, type StartHookCreation } from './start-hook';
import type { Span } from './trace-types';

/**
 * Events that belong to the run root span rather than a child entity span.
 * Mirrors the fallthrough logic in {@link groupEventsByCorrelation}: events
 * without a correlationId (run lifecycle) plus correlated events that aren't
 * step/timer/hook events (e.g. `attr_set`, whose correlationId is a dedup
 * token rather than a child entity ID).
 */
const isRunLevelEvent = (event: Event): boolean =>
  !event.correlationId ||
  (!isWaitEventType(event.eventType) &&
    !isRateEventType(event.eventType) &&
    !isLockEventType(event.eventType) &&
    !isHookLifecycleEventType(event.eventType) &&
    !isStepEventType(event.eventType));

/**
 * Filter the raw event list down to the events for a selected span.
 * For the run root span this returns run-level events (see
 * {@link isRunLevelEvent}); for child spans it returns the events
 * correlated to that span's ID.
 */
export function filterSpanRawEvents(
  events: Event[],
  resource: string | undefined,
  spanId: string | undefined
): Event[] {
  if (resource === 'run') {
    return events.filter(isRunLevelEvent);
  }
  if (!spanId) return [];
  return events.filter((e) => e.correlationId === spanId);
}

export function getEventSpanId(event: Event): string {
  const { correlationId } = event;
  return correlationId && !isRunLevelEvent(event) ? correlationId : event.runId;
}

// ---------------------------------------------------------------------------
// Event grouping
// ---------------------------------------------------------------------------

export type GroupedEvents = {
  eventsByStepId: Map<string, Event[]>;
  runLevelEvents: Event[];
  timerEvents: Map<string, Event[]>;
  hookEvents: Map<string, Event[]>;
  rateEvents: Map<string, Event[]>;
  /** One `experimental_lock()` call per correlation id (`lock_<ulid>`). */
  lockEvents: Map<string, Event[]>;
};

function pushEvent(
  map: Map<string, Event[]>,
  correlationId: string,
  event: Event
) {
  const existing = map.get(correlationId);
  if (existing) {
    existing.push(event);
    return;
  }
  map.set(correlationId, [event]);
}

export function groupEventsByCorrelation(events: Event[]): GroupedEvents {
  const eventsByStepId = new Map<string, Event[]>();
  const runLevelEvents: Event[] = [];
  const timerEvents = new Map<string, Event[]>();
  const hookEvents = new Map<string, Event[]>();
  const rateEvents = new Map<string, Event[]>();
  const lockEvents = new Map<string, Event[]>();

  for (const event of events) {
    const correlationId = event.correlationId;
    if (!correlationId) {
      runLevelEvents.push(event);
      continue;
    }

    if (isWaitEventType(event.eventType)) {
      pushEvent(timerEvents, correlationId, event);
      continue;
    }

    if (isRateEventType(event.eventType)) {
      pushEvent(rateEvents, correlationId, event);
      continue;
    }

    if (isLockEventType(event.eventType)) {
      pushEvent(lockEvents, correlationId, event);
      continue;
    }

    if (isHookLifecycleEventType(event.eventType)) {
      pushEvent(hookEvents, correlationId, event);
      continue;
    }

    if (isStepEventType(event.eventType)) {
      pushEvent(eventsByStepId, correlationId, event);
      continue;
    }

    runLevelEvents.push(event);
  }

  return {
    eventsByStepId,
    runLevelEvents,
    timerEvents,
    hookEvents,
    rateEvents,
    lockEvents,
  };
}

// ---------------------------------------------------------------------------
// Trace construction
// ---------------------------------------------------------------------------

/**
 * Computes the latest known event time from the events list.
 * Active (in-progress) child spans are capped at this time instead of `now`,
 * so they only extend as far as our data goes.
 */
function computeLatestKnownTime(events: Event[], run: WorkflowRun): Date {
  let latest = new Date(run.createdAt).getTime();
  for (const event of events) {
    const t = (getEventTimestamp(event) ?? new Date(event.createdAt)).getTime();
    if (t > latest) latest = t;
  }
  return new Date(latest);
}

function buildSpans(
  run: WorkflowRun,
  groupedEvents: GroupedEvents,
  now: Date,
  latestKnownTime: Date,
  startHook: StartHookCreation | undefined,
  isCompleteHistory: boolean,
  getStepAttributes?: GetStepAttributes
) {
  // Active child spans cap at latestKnownTime so they don't extend into
  // unknown territory. Even when the run is completed, we may not have loaded
  // all events yet, so always use the latest event we've actually seen.
  const childMaxEnd = latestKnownTime;
  const runMaxEnd = run.completedAt ?? now;

  const stepSpans = Array.from(groupedEvents.eventsByStepId.values())
    .map((events) => stepToSpan(events, childMaxEnd, getStepAttributes))
    .filter((span): span is Span => span !== null);

  // A start Hook exists from the run's creation, before (and whether or not)
  // anything is delivered to it, and has no `hook_created` of its own.
  const hookEventGroups = new Map(groupedEvents.hookEvents);
  if (startHook && !hookEventGroups.has(startHook.hookId)) {
    hookEventGroups.set(startHook.hookId, []);
  }
  const hookSpans = Array.from(hookEventGroups)
    .map(([hookId, events]) =>
      hookToSpan(
        events,
        childMaxEnd,
        hookId === startHook?.hookId ? startHook : undefined
      )
    )
    .filter((span): span is Span => span !== null);

  const waitSpans = Array.from(groupedEvents.timerEvents.values())
    .map((events) => waitToSpan(events, childMaxEnd, runMaxEnd))
    .filter((span): span is Span => span !== null);

  const rateSpans = Array.from(groupedEvents.rateEvents.values())
    .map((events) => rateToSpan(events, childMaxEnd, runMaxEnd))
    .filter((span): span is Span => span !== null);

  const completedAt = run.completedAt ? new Date(run.completedAt) : undefined;
  const hasReachedRunEnd =
    completedAt !== undefined &&
    (isCompleteHistory || childMaxEnd.getTime() >= completedAt.getTime());
  const runEndedAt = hasReachedRunEnd ? completedAt : undefined;
  // On a completed run whose log is still paging in, a held lock's release
  // event may live on an unloaded page; cap at childMaxEnd instead of
  // prematurely inferring expiry or reclamation against run.completedAt.
  const lockFallbackEnd =
    completedAt !== undefined && !hasReachedRunEnd ? childMaxEnd : runMaxEnd;
  const lockSpans = Array.from(groupedEvents.lockEvents.values())
    .map((events) =>
      lockToSpan(events, childMaxEnd, lockFallbackEnd, runEndedAt)
    )
    .filter((span): span is Span => span !== null);

  return {
    runSpan: runToSpan(run, groupedEvents.runLevelEvents, now),
    spans: [
      ...stepSpans,
      ...hookSpans,
      ...waitSpans,
      ...rateSpans,
      ...lockSpans,
    ],
  };
}

function cascadeSpans(runSpan: Span, spans: Span[]) {
  const sortedSpans = [
    runSpan,
    ...spans.slice().sort((a, b) => {
      const aStart = otelTimeToMs(a.startTime);
      const bStart = otelTimeToMs(b.startTime);
      return aStart - bStart;
    }),
  ];

  return sortedSpans.map((span, index) => {
    const parentSpanId =
      index === 0 ? undefined : String(sortedSpans[index - 1].spanId);
    return {
      ...span,
      parentSpanId,
    };
  });
}

export interface TraceWithMeta {
  traceId: string;
  rootSpanId: string;
  spans: Span[];
  resources: { name: string; attributes: Record<string, string> }[];
  /** Duration in ms from trace start to the latest known event. */
  knownDurationMs: number;
  /**
   * The events left out of the span geometry as repeats. Empty unless the
   * caller vouched for the log being complete. See
   * {@link findDuplicateEventIds}.
   */
  duplicateEventIds: ReadonlySet<string>;
}

export function buildTrace(
  run: WorkflowRun,
  events: Event[],
  now: Date,
  /**
   * Whether `events` is the run's whole log. Defaults to false, which builds
   * the trace from every event: on a subset there is no way to tell a repeat
   * from the only copy the caller was given, and dropping the wrong one moves
   * a span. See {@link findDuplicateEventIds}.
   */
  {
    isCompleteHistory = false,
    getStepAttributes,
  }: {
    isCompleteHistory?: boolean;
    getStepAttributes?: GetStepAttributes;
  } = {}
): TraceWithMeta {
  // Span geometry comes from what the run acted on. A repeat of a class the
  // log already records is read past by every replay, and letting one through
  // here would stretch a span to whenever a concurrent replay committed it.
  // Sealed-position noops are excluded for the same reason with a different
  // clock: a noop's createdAt is the sealer's wall time, which can postdate
  // every real event around it, so feeding it into span grouping or the
  // latest-known-time bound would chart the sealer's schedule instead of the
  // run's. The event lists still show both, marked with the reason.
  const duplicateEventIds = findDuplicateEventIds(events, {
    isCompleteHistory,
  });
  const actedOnEvents = events.filter(
    (event) =>
      !duplicateEventIds.has(event.eventId) && !isSealedNoopEvent(event)
  );

  const groupedEvents = groupEventsByCorrelation(actedOnEvents);
  const latestKnownTime = computeLatestKnownTime(actedOnEvents, run);
  const { runSpan, spans } = buildSpans(
    run,
    groupedEvents,
    now,
    latestKnownTime,
    findStartHookCreation(actedOnEvents, run),
    isCompleteHistory,
    getStepAttributes
  );
  const sortedCascadingSpans = cascadeSpans(runSpan, spans);

  // Compute known duration relative to trace start
  const traceStartMs = otelTimeToMs(runSpan.startTime);
  const knownDurationMs = latestKnownTime.getTime() - traceStartMs;

  return {
    traceId: run.runId,
    rootSpanId: run.runId,
    spans: sortedCascadingSpans,
    resources: [
      {
        name: 'workflow',
        attributes: {
          'service.name': WORKFLOW_LIBRARY.name,
        },
      },
    ],
    knownDurationMs: Math.max(0, knownDurationMs),
    duplicateEventIds,
  };
}
