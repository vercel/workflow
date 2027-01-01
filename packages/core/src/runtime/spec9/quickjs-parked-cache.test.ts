import type { SnapshotMetadata, World } from '@workflow/world';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serialize } from '../../serialization/workflow.js';
import { QuickJSInlineState } from '../quickjs-inline-state.js';
import {
  __resetParkedQuickJSCacheForTests,
  DEFAULT_PARKED_CACHE_MAX_ENTRIES,
  deleteParkedQuickJSSnapshot,
  getParkedQuickJSCacheStats,
  getParkedQuickJSSnapshot,
  isParkedQuickJSCacheEnabled,
  setParkedQuickJSSnapshot,
  takeParkedInlineState,
} from './quickjs-parked-cache.js';

function fakeWorld(): World {
  return {} as World;
}

function makeEntry(bytes: number, cursor = 'evnt_000010', eventCount = 10) {
  return {
    data: new Uint8Array(bytes),
    metadata: {
      eventsCursor: cursor,
      createdAt: new Date(),
      eventCount,
      rngDraws: 0,
      serdeRootPtr: 1,
      clockMs: 1000,
      engineVersion: '3.7.0',
      formatVersion: 1,
    } as SnapshotMetadata,
    cachedAtMs: Date.now(),
    eventsSincePersisted: 0,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('quickjs-parked-cache', () => {
  it('charges the host copy until it is taken, including for admission and eviction', () => {
    const world = fakeWorld();
    const mirror = new QuickJSInlineState(false);
    const source = serialize(['a'.repeat(512)]);
    mirror.ingest(source, 'run');
    const entry = { ...makeEntry(1024), inlineState: mirror };
    const size = 1024 + source.byteLength;
    vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', String(size - 1));
    expect(setParkedQuickJSSnapshot(world, 'run', entry)).toBe(false);
    vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', String(size));
    setParkedQuickJSSnapshot(world, 'older', makeEntry(1));
    expect(setParkedQuickJSSnapshot(world, 'run', entry)).toBe(true);
    expect(getParkedQuickJSCacheStats(world)).toEqual({
      entries: 1,
      totalBytes: size,
    });
    expect(takeParkedInlineState(world, 'run', entry.data)).toBe(mirror);
    expect(takeParkedInlineState(world, 'run', entry.data)).toBeUndefined();
    expect(getParkedQuickJSCacheStats(world).totalBytes).toBe(1024);
    deleteParkedQuickJSSnapshot(world, 'run');
    expect(getParkedQuickJSCacheStats(world).totalBytes).toBe(0);
  });
  it('stores, retrieves, promotes MRU, and deletes entries per World', () => {
    const worldA = fakeWorld();
    const worldB = fakeWorld();
    const e1 = makeEntry(1024, 'c1');
    const e2 = makeEntry(2048, 'c2');

    expect(setParkedQuickJSSnapshot(worldA, 'run_1', e1)).toBe(true);
    expect(setParkedQuickJSSnapshot(worldA, 'run_2', e2)).toBe(true);
    expect(getParkedQuickJSSnapshot(worldA, 'run_1')).toBe(e1);
    expect(getParkedQuickJSSnapshot(worldB, 'run_1')).toBeUndefined();
    expect(getParkedQuickJSCacheStats(worldA)).toEqual({
      entries: 2,
      totalBytes: 3072,
    });

    deleteParkedQuickJSSnapshot(worldA, 'run_1');
    expect(getParkedQuickJSSnapshot(worldA, 'run_1')).toBeUndefined();
    expect(getParkedQuickJSCacheStats(worldA)).toEqual({
      entries: 1,
      totalBytes: 2048,
    });
    __resetParkedQuickJSCacheForTests(worldA);
  });

  it('evicts least-recently-used entries when total byte budget is exceeded', () => {
    vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '4096');
    const world = fakeWorld();

    expect(setParkedQuickJSSnapshot(world, 'run_a', makeEntry(2048))).toBe(
      true
    );
    expect(setParkedQuickJSSnapshot(world, 'run_b', makeEntry(2048))).toBe(
      true
    );
    // Access run_a so run_b becomes the LRU entry.
    expect(getParkedQuickJSSnapshot(world, 'run_a')).toBeDefined();

    // Adding run_c (2048 bytes) must evict run_b, keeping run_a + run_c.
    expect(setParkedQuickJSSnapshot(world, 'run_c', makeEntry(2048))).toBe(
      true
    );
    expect(getParkedQuickJSSnapshot(world, 'run_b')).toBeUndefined();
    expect(getParkedQuickJSSnapshot(world, 'run_a')).toBeDefined();
    expect(getParkedQuickJSSnapshot(world, 'run_c')).toBeDefined();
    expect(getParkedQuickJSCacheStats(world)).toEqual({
      entries: 2,
      totalBytes: 4096,
    });
  });

  it('caps entry count at DEFAULT_PARKED_CACHE_MAX_ENTRIES', () => {
    const world = fakeWorld();
    for (let i = 0; i < DEFAULT_PARKED_CACHE_MAX_ENTRIES + 4; i++) {
      setParkedQuickJSSnapshot(world, `run_${i}`, makeEntry(128));
    }
    expect(getParkedQuickJSCacheStats(world).entries).toBe(
      DEFAULT_PARKED_CACHE_MAX_ENTRIES
    );
    expect(getParkedQuickJSSnapshot(world, 'run_0')).toBeUndefined();
    expect(
      getParkedQuickJSSnapshot(
        world,
        `run_${DEFAULT_PARKED_CACHE_MAX_ENTRIES + 3}`
      )
    ).toBeDefined();
  });

  it('disables caching when WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES=0', () => {
    vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '0');
    const world = fakeWorld();
    expect(isParkedQuickJSCacheEnabled()).toBe(false);
    expect(setParkedQuickJSSnapshot(world, 'run_1', makeEntry(1024))).toBe(
      false
    );
    expect(getParkedQuickJSSnapshot(world, 'run_1')).toBeUndefined();
  });

  it('rejects entries larger than the max byte budget without evicting others', () => {
    vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '4096');
    const world = fakeWorld();
    expect(setParkedQuickJSSnapshot(world, 'run_ok', makeEntry(1024))).toBe(
      true
    );
    expect(setParkedQuickJSSnapshot(world, 'run_big', makeEntry(8192))).toBe(
      false
    );
    expect(getParkedQuickJSSnapshot(world, 'run_ok')).toBeDefined();
  });

  it('keeps a newer parked heap when an older one is parked after it', () => {
    const world = fakeWorld();
    const newer = makeEntry(1024, 'evnt_000020', 20);
    const older = makeEntry(1024, 'evnt_000010', 10);
    expect(setParkedQuickJSSnapshot(world, 'run_1', newer)).toBe(true);
    expect(setParkedQuickJSSnapshot(world, 'run_1', older)).toBe(false);
    expect(getParkedQuickJSSnapshot(world, 'run_1')).toBe(newer);
    expect(getParkedQuickJSCacheStats(world).totalBytes).toBe(1024);
  });

  it('evicts by heap identity only while that heap is still parked', () => {
    const world = fakeWorld();
    const first = makeEntry(1024, 'evnt_000010', 10);
    const second = makeEntry(1024, 'evnt_000020', 20);
    setParkedQuickJSSnapshot(world, 'run_1', first);
    setParkedQuickJSSnapshot(world, 'run_1', second);
    deleteParkedQuickJSSnapshot(world, 'run_1', first.data);
    expect(getParkedQuickJSSnapshot(world, 'run_1')).toBe(second);
    deleteParkedQuickJSSnapshot(world, 'run_1', second.data);
    expect(getParkedQuickJSSnapshot(world, 'run_1')).toBeUndefined();
    expect(getParkedQuickJSCacheStats(world)).toEqual({
      entries: 0,
      totalBytes: 0,
    });
  });
});
