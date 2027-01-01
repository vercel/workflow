/**
 * Bounded in-process LRU cache of suspended QuickJS VM snapshots, keyed per
 * World by `runId`.
 *
 * A QuickJS VM's entire execution state fits in a single `Uint8Array` captured
 * via `session.snapshot()`. Keeping the latest captured heap in process memory
 * gives warm resumes two wins without storage I/O, compression, or encryption:
 *
 * 1. Short runs below `WORKFLOW_SNAPSHOT_THRESHOLD` (1,000 events) get O(delta)
 *    tail-loaded resumes on warm instances instead of full event-log loads and
 *    replays — making warm TTR flat in history for hook/sleep loops.
 * 2. Runs at or above the threshold close the post-response snapshot save
 *    window: a resume arriving before `safeWaitUntil` finishes uploading to
 *    `experimental_snapshots` restores directly from RAM.
 *
 * Correctness is one-sided safe: every hit is still validated against the
 * World's live tail via `loadSnapshotTail` + `validateSnapshotTail` (checking
 * slot contiguity, fence snapshot, and `markReachesBelowFirst`). Any mismatch,
 * rejected cursor, or restore error evicts the entry and falls back to
 * persistent storage / full replay.
 */

import { globalSingleton } from '@workflow/utils';
import type { SnapshotMetadata, World } from '@workflow/world';
import { version } from '../../version.js';
import type { QuickJSInlineState } from '../quickjs-inline-state.js';
import type { QuickJSWorkflowSession } from '../quickjs-runtime.js';
import type { RetryExhaustionScan } from '../retry-exhaustion-warning.js';

export const DEFAULT_PARKED_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_PARKED_CACHE_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PARKED_CACHE_MAX_ENTRIES = 16;
export const DEFAULT_PARKED_CACHE_MIN_EVENTS = 8;

export interface ParkedLiveVM {
  session: QuickJSWorkflowSession;
  byteLength: number;
  workflowCode: string;
  deploymentId: string;
}

export function liveParkingEnabled(): boolean {
  return process.env.WORKFLOW_QUICKJS_LIVE_PARKING === '1';
}

export interface ParkedQuickJSSnapshot {
  /** Fixed at admission; the state may change after exclusive checkout. */
  mirrorBytes?: number;
  /** Process-local mirror, never included in persisted snapshot data. */
  inlineState?: QuickJSInlineState;
  /** Never persisted. Only a successful checkout may touch a live VM. */
  data: Uint8Array | ParkedLiveVM;
  /** Verified log position and deterministic runtime metadata at capture. */
  metadata: SnapshotMetadata;
  /** Wall-clock ms when this entry was parked. */
  cachedAtMs: number;
  /**
   * Events the heap consumed since the last snapshot handed to persistent
   * storage. A restore from this entry adds it to its own count, so runs
   * that keep resuming from RAM still persist a snapshot every
   * `WORKFLOW_SNAPSHOT_THRESHOLD` events.
   */
  eventsSincePersisted: number;
  /**
   * The retry-exhaustion scan of the log the heap consumed, which a restore
   * continues over its tail (`maybeWarnRepeatedRetryExhaustion`).
   * `undefined` when the warning is off.
   */
  retryExhaustionScan?: RetryExhaustionScan;
}

interface WorldParkedCache {
  entries: Map<string, ParkedQuickJSSnapshot>;
  totalBytes: number;
}

// Keyed by release: the World object is shared by every copy of
// `@workflow/core` in the process, and a heap only restores under the guest
// runtime that produced it (`engineVersion` pins the WASM build, not the
// bootstrap code inside the heap).
const parkedCachesByWorld = globalSingleton(
  `@workflow/core//quickjsParkedSnapshotCaches@${version}`,
  2,
  () => new WeakMap<object, WorldParkedCache>()
);

function parseNonNegativeInt(
  raw: string | undefined,
  fallback: number
): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

/** Max total bytes held per World (`0` disables the parked snapshot cache). */
export function getParkedQuickJSCacheMaxBytes(): number {
  return parseNonNegativeInt(
    process.env.WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES,
    DEFAULT_PARKED_CACHE_MAX_BYTES
  );
}

/** Max bytes allowed for any single parked snapshot entry. */
export function getParkedQuickJSCacheMaxEntryBytes(): number {
  return Math.min(
    DEFAULT_PARKED_CACHE_MAX_ENTRY_BYTES,
    getParkedQuickJSCacheMaxBytes()
  );
}

/** Minimum total run events before parking a below-threshold snapshot in RAM. */
export function getParkedQuickJSCacheMinEvents(): number {
  return parseNonNegativeInt(
    process.env.WORKFLOW_QUICKJS_PARKED_CACHE_MIN_EVENTS,
    DEFAULT_PARKED_CACHE_MIN_EVENTS
  );
}

export function isParkedQuickJSCacheEnabled(): boolean {
  return getParkedQuickJSCacheMaxBytes() > 0;
}

function cacheFor(world: object): WorldParkedCache {
  let cache = parkedCachesByWorld.get(world);
  if (!cache) {
    cache = { entries: new Map(), totalBytes: 0 };
    parkedCachesByWorld.set(world, cache);
  }
  return cache;
}

/** Multiple deliveries can restore the bytes, but only one can extend the
 * mutable host mirror. A racing restore rebuilds on its first dependency. */
export function takeParkedInlineState(
  world: World,
  runId: string,
  data: Uint8Array
) {
  const cache = parkedCachesByWorld.get(world);
  const entry = cache?.entries.get(runId);
  if (!cache || !entry || entry.data !== data) return;
  const state = entry.inlineState;
  cache.totalBytes -= entry.mirrorBytes ?? 0;
  entry.mirrorBytes = 0;
  entry.inlineState = undefined;
  return state;
}

export function setParkedQuickJSSnapshot(
  world: World,
  runId: string,
  entry: ParkedQuickJSSnapshot
): boolean {
  const maxBytes = getParkedQuickJSCacheMaxBytes();
  const maxEntryBytes = Math.min(
    DEFAULT_PARKED_CACHE_MAX_ENTRY_BYTES,
    maxBytes
  );
  const mirror =
    'session' in entry.data
      ? entry.data.session.inlineState
      : entry.inlineState;
  const mirrorBytes = mirror?.estimatedBytes ?? 0;
  const size = entry.data.byteLength + mirrorBytes;
  const cache = cacheFor(world);
  const existing = cache.entries.get(runId);
  // The log only grows, so a heap at a lower count is an older one: a park
  // that finished after a later delivery parked its own heap (the async
  // `positionCoveringHeap` path) must not replace the newer entry.
  if (
    existing &&
    (existing.metadata.eventCount ?? 0) > (entry.metadata.eventCount ?? 0)
  ) {
    return false;
  }
  if (maxBytes <= 0 || entry.data.byteLength <= 0 || size > maxEntryBytes) {
    deleteParkedQuickJSSnapshot(world, runId);
    return false;
  }
  if (existing) {
    if (existing.data === entry.data) return true;
    deleteParkedQuickJSSnapshot(world, runId);
  }
  while (
    cache.entries.size > 0 &&
    (cache.totalBytes + size > maxBytes ||
      cache.entries.size >= DEFAULT_PARKED_CACHE_MAX_ENTRIES)
  ) {
    const oldest = cache.entries.entries().next().value;
    if (!oldest) break;
    deleteParkedQuickJSSnapshot(world, oldest[0]);
  }
  entry.mirrorBytes = mirrorBytes;
  cache.entries.set(runId, entry);
  cache.totalBytes += size;
  return true;
}

export function getParkedQuickJSSnapshot(
  world: World,
  runId: string
): ParkedQuickJSSnapshot | undefined {
  if (!isParkedQuickJSCacheEnabled()) return undefined;
  const cache = parkedCachesByWorld.get(world);
  if (!cache) return undefined;
  const entry = cache.entries.get(runId);
  if (!entry) return undefined;
  // Promote to MRU.
  cache.entries.delete(runId);
  cache.entries.set(runId, entry);
  return entry;
}

/**
 * Evict `runId`'s parked snapshot. With `onlyData`, evict it only while it is
 * still the entry holding those heap bytes, so a delivery that rejects the
 * entry it read leaves a newer one parked by a concurrent delivery in place.
 */
export function deleteParkedQuickJSSnapshot(
  world: World,
  runId: string,
  onlyData?: ParkedQuickJSSnapshot['data']
): void {
  const cache = parkedCachesByWorld.get(world);
  if (!cache) return;
  const existing = cache.entries.get(runId);
  if (!existing) return;
  if (onlyData !== undefined && existing.data !== onlyData) return;
  cache.entries.delete(runId);
  cache.totalBytes -= existing.data.byteLength + (existing.mirrorBytes ?? 0);
  if ('session' in existing.data) existing.data.session.dispose();
}

/** Validate the cache identity after the asynchronous tail read. No await
 * between comparing and taking: racing deliveries cannot share a VM. */
export function takeLiveVM(
  world: World,
  runId: string,
  candidate: ParkedLiveVM
): QuickJSWorkflowSession | undefined {
  const cache = parkedCachesByWorld.get(world);
  const entry = cache?.entries.get(runId);
  if (!cache || !entry || entry.data !== candidate) return;
  cache.entries.delete(runId);
  cache.totalBytes -= candidate.byteLength + (entry.mirrorBytes ?? 0);
  return candidate.session;
}

export function getParkedQuickJSCacheStats(world: World): {
  entries: number;
  totalBytes: number;
} {
  const cache = parkedCachesByWorld.get(world);
  return cache
    ? { entries: cache.entries.size, totalBytes: cache.totalBytes }
    : { entries: 0, totalBytes: 0 };
}

/** Test hook. */
export function __resetParkedQuickJSCacheForTests(world: World): void {
  const cache = parkedCachesByWorld.get(world);
  if (!cache) return;
  for (const key of cache.entries.keys())
    deleteParkedQuickJSSnapshot(world, key);
}
