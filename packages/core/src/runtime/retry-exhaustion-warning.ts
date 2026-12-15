import { globalSingleton, stepDisplayName } from '@workflow/utils';
import { type Event, eventIdToSlot } from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { getStepFunction } from '../private.js';
import { DEFAULT_STEP_MAX_RETRIES } from './constants.js';

/**
 * Default number of retry exhaustions of one step name in one run at which
 * the run logs a warning. Overridden by
 * `WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD`; `0` turns the warning off.
 */
export const DEFAULT_RETRY_EXHAUSTION_WARNING_THRESHOLD = 10;

/**
 * Cap on remembered (run, step name) keys so a long-lived process doesn't
 * grow without bound. Losing old entries only risks a repeated warning.
 */
const MAX_WARNED_KEYS = 10_000;

const state = globalSingleton(
  '@workflow/core//retryExhaustionWarnings',
  1,
  () => ({
    warnedKeys: new Set<string>(),
    invalidEnvValues: new Set<string>(),
  })
);

/**
 * The effective warning threshold, read lazily from
 * `WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD`. `0` disables the warning.
 * An invalid value falls back to the default and logs once.
 */
export function getRetryExhaustionWarningThreshold(): number {
  const raw = process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD;
  if (!raw) return DEFAULT_RETRY_EXHAUSTION_WARNING_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    if (!state.invalidEnvValues.has(raw)) {
      state.invalidEnvValues.add(raw);
      runtimeLogger.warn(
        'Ignoring WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD: not a nonnegative integer; using default',
        { raw, defaultValue: DEFAULT_RETRY_EXHAUSTION_WARNING_THRESHOLD }
      );
    }
    return DEFAULT_RETRY_EXHAUSTION_WARNING_THRESHOLD;
  }
  return parsed;
}

/**
 * Counts, per step name, the steps in `events` that ran out of retries.
 *
 * `step_failed` carries no flag saying why a step failed: the runtime writes
 * it for a user `FatalError`, for retry exhaustion (wrapped in a
 * `FatalError`), and for a step message that hit the delivery cap. A
 * `step_failed` counts here when, for the same `correlationId`:
 *
 * - at least one `step_retrying` came before it, so an attempt failed with a
 *   retryable error, and
 * - the step's last lifecycle event before it is `step_started`, so an attempt
 *   ran after the last retry was scheduled.
 *
 * - when this process has the step registered, its attempts reached
 *   `maxRetries + 1`, the attempt on which the runtime gives up.
 *
 * The first rule leaves out a `FatalError` thrown on the first attempt and
 * steps with `maxRetries: 0`. The second leaves out a delivery-cap failure,
 * which is written when no delivery got the step started. The third leaves
 * out a step that retried and then threw `FatalError` on a later attempt,
 * and a delivery-cap failure before the last attempt. Both spec 8 and spec 9
 * write these events, so both are counted.
 *
 * `maxRetries` isn't in the log, so it comes from the step registry, as the
 * spec 8 delivery reads it. A process without the step registered falls
 * back to the first two rules. The attempt is the `attempt` on
 * `step_failed` (spec 9), else the step's `step_started` count, counted as
 * `countStepStartedEvents` counts total attempts so duplicate starts of one
 * attempt don't add up.
 *
 * The step name comes from the step's failure, retry or start events,
 * falling back to its `step_created`. Each step counts at most once, so an
 * inert duplicate `step_failed` is not counted again.
 */
export function countRetryExhaustionsByStep(
  events: readonly Event[],
  maxRetriesOf: (stepName: string) => number | undefined = registeredMaxRetries
): Map<string, number> {
  return new Map(scanRetryExhaustions(events, undefined, maxRetriesOf).counts);
}

/**
 * Where a scan of a run's log for retry exhaustions stopped, so a later scan
 * of the events after it continues it instead of starting over: the counts
 * so far, and what it knows of the steps that have not finished. A QuickJS
 * heap kept in process carries it (`ParkedQuickJSSnapshot`), because a
 * restore from that heap reads only the log after it.
 */
export interface RetryExhaustionScan {
  counts: ReadonlyMap<string, number>;
  retried: ReadonlyMap<string, string | undefined>;
  lastStepEvent: ReadonlyMap<string, string>;
  starts: ReadonlyMap<string, Readonly<StartCounts>>;
  /**
   * The highest log position scanned. A continuing scan skips events at or
   * below it, so a tail that starts below it counts nothing twice.
   */
  throughSlot: number | undefined;
}

/**
 * Scan `events` for retry exhaustions (see
 * {@link countRetryExhaustionsByStep}), continuing from `from` when given.
 * Never changes `from`: concurrent deliveries can continue the same scan.
 *
 * A continued scan counts as a scan of the whole log would, with one
 * exception: a failure whose step name no event after `from` carries is
 * named from `step_created` or `step_started` in `events` only, so a step
 * created before `from` that never carried its name is not counted.
 */
export function scanRetryExhaustions(
  events: readonly Event[],
  from?: RetryExhaustionScan,
  maxRetriesOf: (stepName: string) => number | undefined = registeredMaxRetries
): RetryExhaustionScan {
  const scan: RetryScan = {
    counts: new Map(from?.counts),
    retried: new Map(from?.retried),
    lastStepEvent: new Map(from?.lastStepEvent),
    starts: new Map(
      [...(from?.starts ?? [])].map(([id, counts]) => [
        id,
        { bare: counts.bare, byOwner: new Map(counts.byOwner) },
      ])
    ),
    unnamed: [],
    maxRetriesOf,
  };
  let throughSlot = from?.throughSlot;
  const scanned: Event[] = [];
  for (const event of events) {
    const slot =
      typeof event.eventId === 'string' ? eventIdToSlot(event.eventId) : null;
    if (slot !== null) {
      if (from?.throughSlot !== undefined && slot <= from.throughSlot) {
        continue;
      }
      if (throughSlot === undefined || slot > throughSlot) throughSlot = slot;
    }
    scanned.push(event);
    observeStepEvent(scan, event);
  }
  if (scan.unnamed.length > 0) countUnnamed(scan, scanned);
  return {
    counts: scan.counts,
    retried: scan.retried,
    lastStepEvent: scan.lastStepEvent,
    starts: scan.starts,
    throughSlot,
  };
}

/**
 * `maxRetries` of a step registered in this process, defaulting like the
 * runtime does; `undefined` when the step isn't registered here.
 */
function registeredMaxRetries(stepName: string): number | undefined {
  const fn = getStepFunction(stepName);
  if (!fn) return undefined;
  return fn.maxRetries ?? DEFAULT_STEP_MAX_RETRIES;
}

interface StartCounts {
  bare: number;
  byOwner: Map<string, number>;
}

interface RetryScan {
  counts: Map<string, number>;
  /** Steps that retried, mapped to their name when an event carried it. */
  retried: Map<string, string | undefined>;
  lastStepEvent: Map<string, string>;
  /** `step_started` counts per step, for the attempt number on spec 8. */
  starts: Map<string, StartCounts>;
  /** Failures whose name no retry, start or failure event carried. */
  unnamed: { id: string; attempt: number }[];
  maxRetriesOf: (stepName: string) => number | undefined;
}

function addCount(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
}

function noteStart(scan: RetryScan, id: string, event: Event): void {
  let counts = scan.starts.get(id);
  if (!counts) {
    counts = { bare: 0, byOwner: new Map() };
    scan.starts.set(id, counts);
  }
  const owner = (event.eventData as { ownerMessageId?: unknown } | undefined)
    ?.ownerMessageId;
  if (typeof owner === 'string') {
    counts.byOwner.set(owner, (counts.byOwner.get(owner) ?? 0) + 1);
  } else {
    counts.bare++;
  }
}

/** Total attempts, as `countStepStartedEvents` counts them. */
function attemptsOf(scan: RetryScan, id: string): number {
  const counts = scan.starts.get(id);
  if (!counts) return 0;
  let maxOwner = 0;
  for (const count of counts.byOwner.values()) {
    if (count > maxOwner) maxOwner = count;
  }
  return counts.bare + maxOwner;
}

/** Whether a failure on `attempt` used every attempt `stepName` allows. */
function usedEveryAttempt(
  scan: RetryScan,
  stepName: string,
  attempt: number
): boolean {
  const maxRetries = scan.maxRetriesOf(stepName);
  if (maxRetries === undefined) return true;
  return attempt >= maxRetries + 1;
}

function observeStepEvent(scan: RetryScan, event: Event): void {
  const id = event.correlationId;
  if (id === undefined) return;
  switch (event.eventType) {
    case 'step_retrying':
      scan.retried.set(id, event.eventData?.stepName ?? scan.retried.get(id));
      scan.lastStepEvent.set(id, 'step_retrying');
      return;
    case 'step_started':
      noteStart(scan, id, event);
      // Only steps that already retried are tracked further.
      if (!scan.retried.has(id)) return;
      scan.lastStepEvent.set(id, 'step_started');
      if (scan.retried.get(id) === undefined) {
        scan.retried.set(id, event.eventData?.stepName);
      }
      return;
    case 'step_failed':
      onStepFailed(scan, id, event);
      return;
    case 'step_completed':
      // A completed step can no longer run out of retries; forgetting it
      // keeps a carried scan to the steps still open.
      scan.retried.delete(id);
      scan.lastStepEvent.delete(id);
      scan.starts.delete(id);
      return;
  }
}

function onStepFailed(scan: RetryScan, id: string, event: Event): void {
  const wasRetried = scan.retried.has(id);
  const lastEvent = scan.lastStepEvent.get(id);
  const retriedName = scan.retried.get(id);
  const recordedAttempts =
    wasRetried && lastEvent === 'step_started' ? attemptsOf(scan, id) : 0;
  // A failed step is terminal regardless of whether it exhausted retries
  // (e.g. a caught first-attempt FatalError or delivery-cap failure): always
  // clear its tracking so carried scans stay bounded to open steps and a
  // later duplicate under the same correlation ID cannot count again.
  scan.retried.delete(id);
  scan.lastStepEvent.delete(id);
  scan.starts.delete(id);
  if (!wasRetried || lastEvent !== 'step_started') return;
  const data = event.eventData as
    | { stepName?: string; attempt?: number }
    | undefined;
  const name = data?.stepName ?? retriedName;
  const attempt = data?.attempt ?? recordedAttempts;
  if (name === undefined) scan.unnamed.push({ id, attempt });
  else if (usedEveryAttempt(scan, name, attempt)) addCount(scan.counts, name);
}

/**
 * Rare: no retry, start or failure event carried the step name. A
 * background step's name is on `step_created`; an inline step has none, and
 * its first `step_started` carries the name instead.
 */
function countUnnamed(scan: RetryScan, events: readonly Event[]): void {
  const wanted = new Set(scan.unnamed.map((entry) => entry.id));
  const names = new Map<string, string>();
  for (const event of events) {
    if (
      event.eventType !== 'step_created' &&
      event.eventType !== 'step_started'
    ) {
      continue;
    }
    const id = event.correlationId;
    const name = event.eventData?.stepName;
    if (
      id !== undefined &&
      wanted.has(id) &&
      !names.has(id) &&
      name !== undefined
    ) {
      names.set(id, name);
    }
  }
  for (const { id, attempt } of scan.unnamed) {
    const name = names.get(id);
    if (name !== undefined && usedEveryAttempt(scan, name, attempt)) {
      addCount(scan.counts, name);
    }
  }
}

/**
 * Log a warning when one step name in a run has run out of retries at least
 * the threshold number of times (see
 * {@link getRetryExhaustionWarningThreshold}). Logged once per (run, step
 * name) per process: every invocation replays the log, so without dedupe a
 * run past the threshold would warn on every invocation.
 *
 * Counts from the event log the invocation already holds, not from
 * step-executor memory, because a step's attempts can run in different
 * processes. A QuickJS heap restored from the in-process parked cache
 * carries the scan of the log before it (`from`), so its exhaustions still
 * count (see {@link scanRetryExhaustions} for the one case it misses). With a
 * QuickJS snapshot restored from storage the log holds only the events after
 * the snapshot, and nothing carries the scan before it, so only exhaustions
 * after it are counted.
 *
 * Returns the scan, for the caller to continue or carry, or `undefined` when
 * the warning is off or the scan failed. Never throws: a failure here must
 * not fail the delivery.
 */
export function maybeWarnRepeatedRetryExhaustion(args: {
  runId: string;
  workflowName: string;
  events: readonly Event[];
  from?: RetryExhaustionScan;
}): RetryExhaustionScan | undefined {
  try {
    const threshold = getRetryExhaustionWarningThreshold();
    if (threshold === 0) return undefined;
    const { runId, workflowName, events } = args;
    const scan = scanRetryExhaustions(events, args.from);
    for (const [stepName, count] of scan.counts) {
      if (count < threshold) continue;
      const key = `${runId}:${stepName}`;
      if (state.warnedKeys.has(key)) continue;
      if (state.warnedKeys.size >= MAX_WARNED_KEYS) state.warnedKeys.clear();
      state.warnedKeys.add(key);
      runtimeLogger
        .forRun(runId, workflowName)
        .warn(
          `Step "${stepDisplayName(stepName)}" has run out of retries ${count} times in this workflow run. ` +
            'If it fails with an error that retrying will not fix (bad input, a missing permission, a 4xx response), ' +
            'throw FatalError from the step so it fails on the first attempt instead of using every retry. ' +
            'Also check that the step is idempotent: every retry runs its body again.',
          {
            stepName,
            retryExhaustions: count,
            threshold,
            docs: 'https://workflow-sdk.dev/docs/foundations/errors-and-retries#intentional-errors',
          }
        );
    }
    return scan;
  } catch (err) {
    runtimeLogger.debug('Retry exhaustion warning check failed', {
      workflowRunId: args.runId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** @internal Test-only. */
export function _resetRetryExhaustionWarningsForTests(): void {
  state.warnedKeys.clear();
  state.invalidEnvValues.clear();
}
