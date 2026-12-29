/**
 * Snapshot-assisted tail loading for spec 9/10 QuickJS deliveries.
 *
 * When a QuickJS run has a usable persisted VM snapshot, setup reads only the
 * events recorded after `snapshot.eventsCursor` (with the first page carrying
 * the in-band fence `snapshot: { seq, seqInBand }`) instead of streaming the
 * whole event log. Every check below is one-sided safe: any mismatch, gap,
 * missing fence snapshot, or consumption-order mark crossing the cursor falls
 * back to the full event-log load and replay.
 *
 * Kept out of `quickjs-entrypoint.ts` so `delivery.ts` can consult it before
 * loading the QuickJS WASM binary on `node:vm` runs.
 */

import {
  type Event,
  type EventLogSnapshot,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  isSealedNoopEvent,
  type SnapshotMetadata,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import type { RunPayloadKeys } from '../../serialization/encryption.js';
import {
  assertEventPaginationProgress,
  REPLAY_RESOLVE_DATA,
} from '../helpers.js';
import {
  runsAtSnapshotThreshold,
  runsBelowSnapshotThreshold,
} from '../quickjs-delivery-shared.js';
import type { RetryExhaustionScan } from '../retry-exhaustion-warning.js';
import {
  getSnapshotThresholdForHandler,
  getSnapshotThresholdFromEnv,
  getWorkflowVmFromEnv,
  isUnencryptedSnapshottingAllowed,
  useQuickJSVm,
} from '../vm-mode.js';
import { markReachesBelowFirst } from './consumption-order.js';
import type { ParkedQuickJSSnapshot } from './quickjs-parked-cache.js';

/**
 * A persisted VM snapshot and its validated tail delta, loaded during spec 9
 * setup so `runWorkflowWithQuickJS` can restore directly without re-probing
 * snapshot storage or re-listing the event log.
 */
export interface PreloadedQuickJSSnapshot {
  /** Verified heap bytes, or an in-process VM pending exclusive checkout. */
  data: ParkedQuickJSSnapshot['data'];
  /** World-supplied snapshot metadata matching the sealed metadata frame. */
  metadata: SnapshotMetadata;
  /** Contiguous delta events after `metadata.eventsCursor`. */
  deltaEvents: Event[];
  /** Read cursor positioned after `deltaEvents` (or `metadata.eventsCursor` if empty). */
  deltaCursor: string | null;
  /** Whether every event in `deltaEvents` is covered by `deltaCursor`. */
  deltaCovered: boolean;
  /** Number of `events.list` pages read for the tail load. */
  deltaPages: number;
  /** Total log positions covered through `deltaCursor` (dense slot-numbered log). */
  tailPosition: number;
  /**
   * Pre-delta event count (slots strictly before `deltaEvents[0]`, or
   * `tailPosition` when `deltaEvents` is empty), for `MaxEventsExceededError`
   * and `QuickJSLogView`'s initial slot.
   */
  effectiveRestoredEventCount: number;
  /** Time spent fetching/decoding the snapshot and loading its tail delta (ms). */
  loadMs: number;
  /** Derived run payload keys already resolved during setup. */
  encryptionKey: RunPayloadKeys | undefined;
  /** Where the snapshot bytes came from (`'storage'` or in-process `'parked'` cache). */
  source?: 'storage' | 'parked';
  /**
   * With `source: 'parked'`: events the heap consumed since the last
   * snapshot handed to persistent storage (see `ParkedQuickJSSnapshot`).
   */
  eventsSincePersisted?: number;
  /** With `source: 'parked'`: the retry-exhaustion scan the heap carries. */
  retryExhaustionScan?: RetryExhaustionScan;
}

/**
 * Outcome of a snapshot probe setup already performed before falling back to
 * `fullLoad()`, handed to `runWorkflowWithQuickJS` so it does not probe
 * `experimental_snapshots.load` a second time.
 */
export interface ProbedQuickJSSnapshot {
  /** Whether a snapshot existed in storage (usable or not), for terminal cleanup. */
  stored: boolean;
  /** Why the stored snapshot was not restored, when one was found or load failed. */
  fallbackReason?: string;
}

function safeIsQuickJSWithSnapshots(run: WorkflowRun): boolean {
  try {
    if (!useQuickJSVm(run)) return false;
    return getSnapshotThresholdForHandler(run, () => {}) > 0;
  } catch {
    return false;
  }
}

function safeIsEnvQuickJSWithSnapshots(): boolean {
  try {
    if (getWorkflowVmFromEnv() !== 'quickjs') return false;
    return getSnapshotThresholdFromEnv() !== 0;
  } catch {
    return false;
  }
}

/**
 * Whether spec 9 setup should probe `world.experimental_snapshots.load(runId)`
 * alongside `runs.get` instead of immediately starting `fullLoad()`.
 *
 * Returns `false` for:
 * - Worlds without `experimental_snapshots`, or without run encryption keys
 *   when unencrypted snapshots are not opted in;
 * - runs this process already observed below the snapshot threshold
 *   (`runsBelowSnapshotThreshold`);
 * - first deliveries (`runInput`), recovery deliveries, legacy lazy hook
 *   resumes (`hookInput`), and in-place run-ahead restarts;
 * - cold `node:vm`-default instances where no signal indicates a QuickJS run
 *   (so `node:vm` resumes pay zero extra latency or requests).
 */
export function shouldProbeSnapshotBeforeFullLoad(params: {
  world: Pick<World, 'experimental_snapshots' | 'getEncryptionKeyForRun'>;
  runId: string;
  prefetchedRun: WorkflowRun | undefined;
  hasRunInput: boolean;
  hasHookInput: boolean;
  recoveryDelivery: boolean;
  runAheadRestarts: number;
}): boolean {
  const {
    world,
    runId,
    prefetchedRun,
    hasRunInput,
    hasHookInput,
    recoveryDelivery,
    runAheadRestarts,
  } = params;
  if (!world.experimental_snapshots) return false;
  if (runsBelowSnapshotThreshold.has(runId)) return false;
  if (recoveryDelivery || hasHookInput || runAheadRestarts > 0) return false;
  if (
    typeof world.getEncryptionKeyForRun !== 'function' &&
    !isUnencryptedSnapshottingAllowed()
  ) {
    return false;
  }
  const latchedAtThreshold = runsAtSnapshotThreshold.has(runId);
  if (hasRunInput && !latchedAtThreshold) return false;
  if (latchedAtThreshold) return true;
  if (prefetchedRun !== undefined) {
    return safeIsQuickJSWithSnapshots(prefetchedRun);
  }
  return safeIsEnvQuickJSWithSnapshots();
}

export interface SnapshotTailLoadResult {
  events: Event[];
  cursor: string | null;
  pages: number;
  covered: boolean;
  snapshot: EventLogSnapshot | undefined;
  maxEvents: number | undefined;
  stoppedAtEventLimit: number | undefined;
}

function appendTailPageEvents(
  events: Event[],
  seenIds: Set<string>,
  pageData: readonly Event[],
  countWorkflow: boolean
): number {
  let addedWorkflow = 0;
  for (const event of pageData) {
    if (event.eventId && seenIds.has(event.eventId)) continue;
    if (event.eventId) seenIds.add(event.eventId);
    events.push(event);
    if (countWorkflow && !isSealedNoopEvent(event)) {
      addedWorkflow++;
    }
  }
  return addedWorkflow;
}

/**
 * Read only the tail of a run's event log after `afterCursor`, capturing the
 * in-band fence `snapshot` from the first page.
 *
 * Follows `hasMore === true` pages (empty continuation pages included) with
 * pagination progress checks, and stops on `hasMore === false` without issuing
 * an extra empty tail request. Does NOT silently retry from the top of the log
 * on a rejected cursor: the caller decides when to fall back to `fullLoad()`.
 */
export async function loadSnapshotTail(params: {
  world: Pick<World, 'events'>;
  runId: string;
  afterCursor: string;
  snapshotEventCount: number;
  eventLimit?: (maxEvents: number | undefined) => number | undefined;
}): Promise<SnapshotTailLoadResult> {
  const { world, runId, afterCursor, snapshotEventCount, eventLimit } = params;
  const events: Event[] = [];
  const seenIds = new Set<string>();
  const requestedCursors = new Set<string>();
  let cursor: string | null = afterCursor;
  let pages = 0;
  let covered = true;
  let snapshot: EventLogSnapshot | undefined;
  let maxEvents: number | undefined;
  let deltaWorkflowEvents = 0;
  let stoppedAtEventLimit: number | undefined;
  let hasMore = true;

  while (hasMore) {
    if (cursor !== null) requestedCursors.add(cursor);
    const response = await world.events.list({
      runId,
      pagination: {
        sortOrder: 'asc',
        cursor: cursor ?? undefined,
      },
      resolveData: REPLAY_RESOLVE_DATA,
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    if (pages === 0) snapshot = response.snapshot;
    pages++;
    maxEvents = response.maxEvents ?? maxEvents;
    deltaWorkflowEvents += appendTailPageEvents(
      events,
      seenIds,
      response.data,
      eventLimit !== undefined
    );
    hasMore = response.hasMore;
    assertEventPaginationProgress(
      runId,
      hasMore,
      response.cursor,
      requestedCursors
    );
    if (response.cursor != null) {
      cursor = response.cursor;
    } else if (response.data.length > 0) {
      covered = false;
    }

    const limit = eventLimit?.(maxEvents);
    if (
      hasMore &&
      limit !== undefined &&
      snapshotEventCount + deltaWorkflowEvents >= limit
    ) {
      stoppedAtEventLimit = limit;
      break;
    }
  }

  return {
    events,
    cursor,
    pages,
    covered,
    snapshot,
    maxEvents,
    stoppedAtEventLimit,
  };
}

export type SnapshotTailRejectReason =
  | 'invalid_count'
  | 'snapshot_ahead_of_log'
  | 'non_slot_ids'
  | 'gap'
  | 'short_tail'
  | 'mark_below_cursor';

export type SnapshotTailValidation =
  | {
      ok: true;
      tailPosition: number;
      effectiveRestoredEventCount: number;
    }
  | {
      ok: false;
      reason: SnapshotTailRejectReason;
    };

function hasContiguousSlots(
  events: readonly Event[],
  firstSlot: number
): boolean {
  for (let i = 1; i < events.length; i++) {
    const event = events[i];
    if (!event || eventIdToSlot(event.eventId) !== firstSlot + i) {
      return false;
    }
  }
  return true;
}

/**
 * Verify that the events returned from `snapshot.eventsCursor` line up with
 * `snapshotEventCount`, contain no slot gaps, cover `fenceSnapshot.seq`, and
 * carry no `consumedThrough` mark crossing below the first delta event.
 */
export function validateSnapshotTail(params: {
  snapshotEventCount: number;
  events: readonly Event[];
  fenceSnapshot: EventLogSnapshot;
  stoppedAtEventLimit: boolean;
}): SnapshotTailValidation {
  const { snapshotEventCount, events, fenceSnapshot, stoppedAtEventLimit } =
    params;
  // A snapshot can only exist after `run_created` (slot 1) and `run_started`
  // (slot 2) have committed.
  if (!Number.isSafeInteger(snapshotEventCount) || snapshotEventCount < 2) {
    return { ok: false, reason: 'invalid_count' };
  }
  if (fenceSnapshot.seq < snapshotEventCount) {
    return { ok: false, reason: 'snapshot_ahead_of_log' };
  }
  if (events.length === 0) {
    if (!stoppedAtEventLimit && fenceSnapshot.seq !== snapshotEventCount) {
      return { ok: false, reason: 'gap' };
    }
    return {
      ok: true,
      tailPosition: snapshotEventCount,
      effectiveRestoredEventCount: snapshotEventCount,
    };
  }

  const firstEvent = events[0];
  const firstSlot = firstEvent ? eventIdToSlot(firstEvent.eventId) : null;
  if (firstSlot === null) {
    return { ok: false, reason: 'non_slot_ids' };
  }
  const expectedNextSlot = FIRST_EVENT_SLOT + snapshotEventCount;
  // The first delta event must not skip past `snapshotEventCount + 1`.
  // Starting at or below `expectedNextSlot` (e.g. a cursor that lagged the
  // heap on a non-speculative run) is safe because re-delivering events in
  // slot order is idempotent; slots strictly above it would be a gap.
  if (firstSlot > expectedNextSlot || !hasContiguousSlots(events, firstSlot)) {
    return { ok: false, reason: 'gap' };
  }
  const lastSlot = firstSlot + events.length - 1;
  if (!stoppedAtEventLimit && lastSlot < fenceSnapshot.seq) {
    return { ok: false, reason: 'short_tail' };
  }
  if (markReachesBelowFirst(events)) {
    return { ok: false, reason: 'mark_below_cursor' };
  }
  return {
    ok: true,
    tailPosition: lastSlot - FIRST_EVENT_SLOT + 1,
    effectiveRestoredEventCount: firstSlot - FIRST_EVENT_SLOT,
  };
}
