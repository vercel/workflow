import { globalSingleton, stepDisplayName } from '@workflow/utils';
import type { Event } from '@workflow/world';
import { runtimeLogger } from '../logger.js';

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
 * The first rule leaves out a `FatalError` thrown on the first attempt and
 * steps with `maxRetries: 0`. The second leaves out a delivery-cap failure,
 * which is written when no delivery got the step started. Both spec 8 and
 * spec 9 write these events, so both are counted. A step that retried and
 * then threw `FatalError` on a later attempt also counts: telling it apart
 * would mean decoding the stored error.
 *
 * The step name comes from the step's failure, retry or start events,
 * falling back to its `step_created`. Each step counts at most once, so an
 * inert duplicate `step_failed` is not counted again.
 */
export function countRetryExhaustionsByStep(
  events: readonly Event[]
): Map<string, number> {
  const scan: RetryScan = {
    counts: new Map(),
    retried: new Map(),
    lastStepEvent: new Map(),
    unnamed: [],
  };
  for (const event of events) observeStepEvent(scan, event);
  if (scan.unnamed.length > 0) countUnnamed(scan, events);
  return scan.counts;
}

interface RetryScan {
  counts: Map<string, number>;
  /** correlationId -> step name, for steps with a `step_retrying` not yet failed */
  retried: Map<string, string | undefined>;
  /** correlationId -> type of the retried step's last lifecycle event */
  lastStepEvent: Map<string, string>;
  /** Exhausted steps whose name no retry, start or failure event carried */
  unnamed: string[];
}

function addCount(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1);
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
      // Only steps that already retried are tracked.
      if (!scan.retried.has(id)) return;
      scan.lastStepEvent.set(id, 'step_started');
      if (scan.retried.get(id) === undefined) {
        scan.retried.set(id, event.eventData?.stepName);
      }
      return;
    case 'step_failed': {
      if (!scan.retried.has(id)) return;
      if (scan.lastStepEvent.get(id) !== 'step_started') return;
      const name = event.eventData?.stepName ?? scan.retried.get(id);
      // Count a step once: a later duplicate under the same correlation
      // ID is inert in replay and must not count again.
      scan.retried.delete(id);
      scan.lastStepEvent.delete(id);
      if (name === undefined) scan.unnamed.push(id);
      else addCount(scan.counts, name);
      return;
    }
  }
}

/**
 * Rare: no retry, start or failure event carried the step name. A
 * background step's name is on `step_created`; an inline step has none, and
 * its first `step_started` carries the name instead.
 */
function countUnnamed(scan: RetryScan, events: readonly Event[]): void {
  const wanted = new Set(scan.unnamed);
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
  for (const id of scan.unnamed) {
    const name = names.get(id);
    if (name !== undefined) addCount(scan.counts, name);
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
 * processes. With a restored QuickJS snapshot the log holds only the events
 * after the snapshot, so only exhaustions after it are counted. Never
 * throws: a failure here must not fail the delivery.
 */
export function maybeWarnRepeatedRetryExhaustion(args: {
  runId: string;
  workflowName: string;
  events: readonly Event[];
}): void {
  try {
    const threshold = getRetryExhaustionWarningThreshold();
    if (threshold === 0) return;
    const { runId, workflowName, events } = args;
    for (const [stepName, count] of countRetryExhaustionsByStep(events)) {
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
  } catch (err) {
    runtimeLogger.debug('Retry exhaustion warning check failed', {
      workflowRunId: args.runId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** @internal Test-only. */
export function _resetRetryExhaustionWarningsForTests(): void {
  state.warnedKeys.clear();
  state.invalidEnvValues.clear();
}
