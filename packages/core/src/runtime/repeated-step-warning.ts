import { globalSingleton } from '@workflow/utils';
import type { Event } from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { stepCreationOf } from './spec9/log-state.js';

/**
 * Default number of sequential creations of one step name in one run at
 * which a run logs its first repeated-step warning. It warns again at
 * {@link REPEATED_STEP_WARNING_MULTIPLIERS} times this value.
 */
export const DEFAULT_REPEATED_STEP_WARNING_THRESHOLD = 100;

/** Multiples of the threshold that each log a warning. Ascending. */
export const REPEATED_STEP_WARNING_MULTIPLIERS = [1, 5, 10] as const;

/**
 * Cap on remembered (run, step name, milestone) keys so a long-lived process
 * doesn't grow without bound. Losing old entries only risks a repeated
 * warning.
 */
const MAX_WARNED_KEYS = 10_000;

/**
 * Cap on runs whose step counts a process keeps between invocations. At the
 * cap the least recently used run is dropped. For a run that gets its full
 * log, that costs one full pass on its next invocation in this process; a
 * QuickJS snapshot run only gets partial slices, so it loses its counts.
 */
const MAX_TRACKED_RUNS = 1_000;

/**
 * Recently closed steps a run remembers, so a QuickJS snapshot slice that
 * overlaps the events already counted doesn't count a step twice.
 */
const MAX_RECENTLY_CLOSED = 256;

const DOCS_URL = 'https://workflow-sdk.dev/err/timeout-in-workflow';

/** Per step name: how many times it was created sequentially, and which
 *  of its steps are open (created, not yet completed or failed). */
interface StepNameState {
  count: number;
  open: Set<string>;
}

/** What a process knows about one run's log, so the next invocation only
 *  reads the events added since. */
interface RunTracker {
  processed: number;
  lastEventId: string | undefined;
  byName: Map<string, StepNameState>;
  /** Step name of each open step, for terminal events that omit it. */
  openNames: Map<string, string>;
  /** The last {@link MAX_RECENTLY_CLOSED} closed steps, oldest first. */
  recentlyClosed: Set<string>;
}

const state = globalSingleton(
  '@workflow/core//repeatedStepWarnings',
  1,
  () => ({
    warnedKeys: new Set<string>(),
    trackers: new Map<string, RunTracker>(),
    invalidEnvValues: new Set<string>(),
  })
);

/**
 * The run's first repeated-step milestone, read from
 * `WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD` on every call. `0` turns the
 * warning off. Invalid values fall back to the default with a one-time
 * warning (no throw: a diagnostic must not fail a run).
 */
export function getRepeatedStepWarningThreshold(): number {
  const raw = process.env.WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD;
  if (!raw) return DEFAULT_REPEATED_STEP_WARNING_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    if (!state.invalidEnvValues.has(raw)) {
      state.invalidEnvValues.add(raw);
      runtimeLogger.warn(
        'Ignoring WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD: not a nonnegative integer; using default',
        { raw, defaultValue: DEFAULT_REPEATED_STEP_WARNING_THRESHOLD }
      );
    }
    return DEFAULT_REPEATED_STEP_WARNING_THRESHOLD;
  }
  return parsed;
}

/**
 * The highest milestone `count` has reached for `threshold`, or `undefined`
 * below the first one (or when the warning is off).
 */
export function getRepeatedStepMilestone(
  count: number,
  threshold: number
): number | undefined {
  if (threshold <= 0) return undefined;
  let reached: number | undefined;
  for (const multiplier of REPEATED_STEP_WARNING_MULTIPLIERS) {
    if (count >= threshold * multiplier) reached = threshold * multiplier;
  }
  return reached;
}

function newTracker(): RunTracker {
  return {
    processed: 0,
    lastEventId: undefined,
    byName: new Map(),
    openNames: new Map(),
    recentlyClosed: new Set(),
  };
}

/**
 * Where `events` continues `tracker`: the index after the last event the
 * tracker read, or `undefined` when `events` doesn't continue it.
 *
 * A full log continues the tracker only when it is a pure append: the last
 * event read sits at the same index. The spec 9 log index inserts a late
 * event with a lower ID in sorted position and run-ahead repair removes
 * speculative events, both before the tail; resuming after the last event
 * read would skip an inserted `step_completed` and leave its step open, so
 * the name would stop counting. Such a log gets a fresh count instead.
 * A partial slice (QuickJS feed or snapshot delta) may overlap the events
 * read, so it resumes after the last one it contains.
 */
function resumeIndex(
  tracker: RunTracker,
  events: readonly Event[],
  partial: boolean
): number | undefined {
  if (tracker.lastEventId === undefined) return 0;
  const i = tracker.processed - 1;
  if (i < events.length && events[i]?.eventId === tracker.lastEventId) {
    return tracker.processed;
  }
  if (!partial) return undefined;
  for (let j = events.length - 1; j >= 0; j--) {
    if (events[j]?.eventId === tracker.lastEventId) return j + 1;
  }
  return undefined;
}

/**
 * Count one event. A step's creation counts only when no other step of the
 * same name is open, so a `Promise.all` fan-out over one step counts once,
 * while a loop that awaits each step before creating the next counts every
 * iteration.
 */
function observe(tracker: RunTracker, event: Event): void {
  const cid = event.correlationId;
  if (!cid) return;
  if (
    event.eventType === 'step_completed' ||
    event.eventType === 'step_failed'
  ) {
    const name = tracker.openNames.get(cid);
    if (name === undefined) return;
    tracker.openNames.delete(cid);
    tracker.byName.get(name)?.open.delete(cid);
    tracker.recentlyClosed.add(cid);
    if (tracker.recentlyClosed.size > MAX_RECENTLY_CLOSED) {
      const oldest = tracker.recentlyClosed.values().next().value;
      if (oldest !== undefined) tracker.recentlyClosed.delete(oldest);
    }
    return;
  }
  if (tracker.openNames.has(cid) || tracker.recentlyClosed.has(cid)) return;
  const creation = stepCreationOf(event);
  if (!creation) return;
  let entry = tracker.byName.get(creation.stepName);
  if (!entry) {
    entry = { count: 0, open: new Set() };
    tracker.byName.set(creation.stepName, entry);
  }
  if (entry.open.size === 0) entry.count++;
  entry.open.add(cid);
  tracker.openNames.set(cid, creation.stepName);
}

/**
 * The run's kept counts and the index in `events` to read from: after the
 * last event already counted, or 0 with fresh counts when a full log doesn't
 * continue them. A `partial` slice that doesn't continue them adds to them.
 */
function trackerFor(
  runId: string,
  events: readonly Event[],
  partial: boolean
): { tracker: RunTracker; from: number } {
  const kept = state.trackers.get(runId);
  if (kept) {
    // Map order is insertion order: re-insert to mark it most recent.
    state.trackers.delete(runId);
    state.trackers.set(runId, kept);
    const from = resumeIndex(kept, events, partial);
    if (from !== undefined) return { tracker: kept, from };
    if (partial) return { tracker: kept, from: 0 };
  } else if (state.trackers.size >= MAX_TRACKED_RUNS) {
    const oldest = state.trackers.keys().next().value;
    if (oldest !== undefined) state.trackers.delete(oldest);
  }
  const tracker = newTracker();
  state.trackers.set(runId, tracker);
  return { tracker, from: 0 };
}

/**
 * Count `events[from..]`, returning the step names created among them.
 *
 * `processed` stays the length of the full log counted so far. A partial
 * slice (events QuickJS fed to its VM) adds what it counted, so the next
 * invocation's full log still continues the tracker as a pure append.
 */
function countSlice(
  tracker: RunTracker,
  events: readonly Event[],
  from: number,
  partial: boolean
): Set<string> {
  const created = new Set<string>();
  for (let i = from; i < events.length; i++) {
    const event = events[i] as Event;
    observe(tracker, event);
    const name = tracker.openNames.get(event.correlationId ?? '');
    if (name !== undefined) created.add(name);
  }
  tracker.processed = partial
    ? tracker.processed + (events.length - from)
    : events.length;
  tracker.lastEventId = events[events.length - 1]?.eventId;
  return created;
}

/** Whether this process has yet to warn for (run, step, milestone); marks it. */
function claimWarning(runId: string, stepName: string, milestone: number) {
  const key = `${runId}:${stepName}:${milestone}`;
  if (state.warnedKeys.has(key)) return false;
  if (state.warnedKeys.size >= MAX_WARNED_KEYS) state.warnedKeys.clear();
  state.warnedKeys.add(key);
  return true;
}

function logWarning(
  runId: string,
  workflowName: string,
  stepName: string,
  count: number,
  milestone: number,
  eventCount: number
): void {
  runtimeLogger
    .forRun(runId, workflowName)
    .warn(
      `Step "${stepName}" has run ${count} times one after another in this workflow run, which has ${eventCount} events so far. ` +
        'If the workflow keeps repeating this step, check its loop for a missing stop condition or deadline: ' +
        'every step and sleep adds events to the run. ' +
        `See ${DOCS_URL} for a bounded polling loop. ` +
        'Set WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD to change when this warning is logged, or to 0 to turn it off.',
      { stepName, stepCount: count, eventCount, milestone, docs: DOCS_URL }
    );
}

/**
 * Log a warning when one step name has been created many times, one after
 * another, in a single run: the usual sign of a polling loop with no stop
 * condition or deadline. Logged once per (run, step name, milestone) per
 * process, like the event-limit warning.
 *
 * `events` is the log slice the caller replays. The process keeps each run's
 * counts and reads only the events added since its last call. A full log
 * that doesn't continue the kept counts is counted again from its start.
 * `partial` marks a slice that is only part of the log: a QuickJS snapshot
 * delta, or the events QuickJS fed its VM since the last call. It adds to
 * the kept counts, skipping steps already counted. A process that has not
 * seen the run before counts only the steps in such a slice, so on QuickJS
 * snapshot runs the warning can come late or not at all.
 *
 * `eventCount` is called only when a warning is logged, so callers can pass
 * a count that costs a pass over the log.
 *
 * Never throws: a failure here must not fail the run.
 */
export function maybeWarnRepeatedSteps(args: {
  runId: string;
  workflowName: string;
  events: readonly Event[];
  eventCount: () => number;
  partial?: boolean;
}): void {
  try {
    const threshold = getRepeatedStepWarningThreshold();
    if (threshold === 0) return;
    const { runId, workflowName, events } = args;
    const { tracker, from } = trackerFor(runId, events, args.partial === true);
    if (from >= events.length) return;

    let eventCount: number | undefined;
    for (const stepName of countSlice(
      tracker,
      events,
      from,
      args.partial === true
    )) {
      const count = tracker.byName.get(stepName)?.count ?? 0;
      const milestone = getRepeatedStepMilestone(count, threshold);
      if (milestone === undefined) continue;
      if (!claimWarning(runId, stepName, milestone)) continue;
      eventCount ??= args.eventCount();
      logWarning(runId, workflowName, stepName, count, milestone, eventCount);
    }
  } catch (error) {
    runtimeLogger.debug('Repeated-step warning check failed', {
      workflowRunId: args.runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** @internal Test-only. */
export function _resetRepeatedStepWarningsForTests(): void {
  state.warnedKeys.clear();
  state.trackers.clear();
  state.invalidEnvValues.clear();
}

/** @internal Test-only. */
export function _repeatedStepWarnedKeyCountForTests(): number {
  return state.warnedKeys.size;
}

/** @internal Test-only. */
export function _repeatedStepTrackerForTests(runId: string): unknown {
  return state.trackers.get(runId);
}

/** @internal Test-only. */
export function _repeatedStepTrackedRunCountForTests(): number {
  return state.trackers.size;
}
