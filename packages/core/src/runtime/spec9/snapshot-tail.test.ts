import {
  type Event,
  slotToEventId,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetSnapshotLatchesForTests,
  noteRunAtSnapshotThreshold,
  noteSnapshotThresholdProgress,
  sliceSnapshotDelta,
} from '../quickjs-delivery-shared.js';
import {
  loadSnapshotTail,
  shouldProbeSnapshotBeforeFullLoad,
  validateSnapshotTail,
} from './snapshot-tail.js';

function slotEvent(slot: number, extra: Partial<Event> = {}): Event {
  return {
    eventId: slotToEventId(slot),
    runId: 'wrun_test',
    eventType: 'step_completed',
    createdAt: new Date(),
    ...extra,
  } as Event;
}

function fakeWorld(
  options: { snapshots?: boolean; encryptionKey?: boolean } = {}
): Pick<World, 'experimental_snapshots' | 'getEncryptionKeyForRun'> {
  return {
    ...(options.snapshots !== false
      ? {
          experimental_snapshots: {
            load: vi.fn(),
            save: vi.fn(),
            delete: vi.fn(),
          },
        }
      : {}),
    ...(options.encryptionKey !== false
      ? { getEncryptionKeyForRun: vi.fn() }
      : {}),
  };
}

function fakeRun(executionContext?: Record<string, unknown>): WorkflowRun {
  return {
    runId: 'wrun_test',
    workflowName: 'workflow',
    status: 'running',
    deploymentId: 'dpl_test',
    executionContext,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkflowRun;
}

afterEach(() => {
  __resetSnapshotLatchesForTests();
  vi.unstubAllEnvs();
});

describe('shouldProbeSnapshotBeforeFullLoad', () => {
  const base = () => ({
    world: fakeWorld(),
    runId: 'wrun_test',
    prefetchedRun: undefined as WorkflowRun | undefined,
    hasRunInput: false,
    hasHookInput: false,
    recoveryDelivery: false,
    runAheadRestarts: 0,
  });

  it('returns false when world has no experimental_snapshots', () => {
    noteRunAtSnapshotThreshold('wrun_test');
    expect(
      shouldProbeSnapshotBeforeFullLoad({
        ...base(),
        world: fakeWorld({ snapshots: false }),
      })
    ).toBe(false);
  });

  it('returns false when world has no encryption key and unencrypted snapshots are disallowed', () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    expect(
      shouldProbeSnapshotBeforeFullLoad({
        ...base(),
        world: fakeWorld({ encryptionKey: false }),
      })
    ).toBe(false);

    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    expect(
      shouldProbeSnapshotBeforeFullLoad({
        ...base(),
        world: fakeWorld({ encryptionKey: false }),
      })
    ).toBe(true);
  });

  it('returns false for runs latched below the snapshot threshold', () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    noteSnapshotThresholdProgress('wrun_test', true);
    expect(shouldProbeSnapshotBeforeFullLoad(base())).toBe(false);
  });

  it('returns true for runs latched at/above the snapshot threshold even when WORKFLOW_VM is unset', () => {
    noteRunAtSnapshotThreshold('wrun_test');
    expect(shouldProbeSnapshotBeforeFullLoad(base())).toBe(true);
  });

  it('returns true on cold instances when WORKFLOW_VM=quickjs', () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    expect(shouldProbeSnapshotBeforeFullLoad(base())).toBe(true);
  });

  it('returns false on cold instances when WORKFLOW_VM=quickjs and WORKFLOW_SNAPSHOT_THRESHOLD=0', () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    vi.stubEnv('WORKFLOW_SNAPSHOT_THRESHOLD', '0');
    expect(shouldProbeSnapshotBeforeFullLoad(base())).toBe(false);
  });

  it('returns false on cold node:vm-default instances without a latch or prefetchedRun', () => {
    expect(shouldProbeSnapshotBeforeFullLoad(base())).toBe(false);
  });

  it('uses prefetchedRun when available on cold instances', () => {
    expect(
      shouldProbeSnapshotBeforeFullLoad({
        ...base(),
        prefetchedRun: fakeRun({ workflowVm: 'quickjs' }),
      })
    ).toBe(true);
    expect(
      shouldProbeSnapshotBeforeFullLoad({
        ...base(),
        prefetchedRun: fakeRun({ workflowVm: 'quickjs', snapshotThreshold: 0 }),
      })
    ).toBe(false);
    expect(
      shouldProbeSnapshotBeforeFullLoad({
        ...base(),
        prefetchedRun: fakeRun({ workflowVm: 'node' }),
      })
    ).toBe(false);
  });

  it('returns false for first deliveries (unless latched), recovery, hookInput, and run-ahead restarts', () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    expect(
      shouldProbeSnapshotBeforeFullLoad({ ...base(), hasRunInput: true })
    ).toBe(false);
    expect(
      shouldProbeSnapshotBeforeFullLoad({ ...base(), recoveryDelivery: true })
    ).toBe(false);
    expect(
      shouldProbeSnapshotBeforeFullLoad({ ...base(), hasHookInput: true })
    ).toBe(false);
    expect(
      shouldProbeSnapshotBeforeFullLoad({ ...base(), runAheadRestarts: 1 })
    ).toBe(false);
  });
});

describe('loadSnapshotTail', () => {
  it('reads only one page when hasMore is false and captures snapshot and maxEvents from page 1', async () => {
    const list = vi.fn(async () => ({
      data: [slotEvent(11), slotEvent(12)],
      cursor: slotToEventId(12),
      hasMore: false,
      snapshot: { seq: 12, seqInBand: 7 },
      maxEvents: 5000,
    }));
    const read = await loadSnapshotTail({
      world: { events: { list } } as unknown as Pick<World, 'events'>,
      runId: 'wrun_test',
      afterCursor: slotToEventId(10),
      snapshotEventCount: 10,
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(read.events.map((e) => e.eventId)).toEqual([
      slotToEventId(11),
      slotToEventId(12),
    ]);
    expect(read.cursor).toBe(slotToEventId(12));
    expect(read.pages).toBe(1);
    expect(read.covered).toBe(true);
    expect(read.snapshot).toEqual({ seq: 12, seqInBand: 7 });
    expect(read.maxEvents).toBe(5000);
    expect(read.stoppedAtEventLimit).toBeUndefined();
  });

  it('follows empty continuation pages with hasMore: true and keeps first page snapshot', async () => {
    const pages = [
      {
        data: [slotEvent(11)],
        cursor: 'c1',
        hasMore: true,
        snapshot: { seq: 12, seqInBand: 7 },
      },
      {
        data: [],
        cursor: 'c2',
        hasMore: true,
      },
      {
        data: [slotEvent(12)],
        cursor: 'c3',
        hasMore: false,
        snapshot: { seq: 15, seqInBand: 8 },
      },
    ];
    let i = 0;
    const list = vi.fn(async () => {
      const page = pages[i++];
      if (!page) throw new Error('unexpected extra page');
      return page;
    });
    const read = await loadSnapshotTail({
      world: { events: { list } } as unknown as Pick<World, 'events'>,
      runId: 'wrun_test',
      afterCursor: 'c0',
      snapshotEventCount: 10,
    });
    expect(list).toHaveBeenCalledTimes(3);
    expect(read.events.map((e) => e.eventId)).toEqual([
      slotToEventId(11),
      slotToEventId(12),
    ]);
    expect(read.cursor).toBe('c3');
    expect(read.snapshot).toEqual({ seq: 12, seqInBand: 7 });
    expect(read.covered).toBe(true);
  });

  it('marks covered false when a page returns events without a cursor', async () => {
    const list = vi.fn(async () => ({
      data: [slotEvent(11)],
      cursor: null,
      hasMore: false,
      snapshot: { seq: 11, seqInBand: 7 },
    }));
    const read = await loadSnapshotTail({
      world: { events: { list } } as unknown as Pick<World, 'events'>,
      runId: 'wrun_test',
      afterCursor: 'c0',
      snapshotEventCount: 10,
    });
    expect(read.covered).toBe(false);
    expect(read.cursor).toBe('c0');
  });

  it('stops early when eventLimit is reached with hasMore: true', async () => {
    const list = vi.fn(async () => ({
      data: [slotEvent(11), slotEvent(12)],
      cursor: 'c1',
      hasMore: true,
      snapshot: { seq: 20, seqInBand: 10 },
      maxEvents: 12,
    }));
    const read = await loadSnapshotTail({
      world: { events: { list } } as unknown as Pick<World, 'events'>,
      runId: 'wrun_test',
      afterCursor: 'c0',
      snapshotEventCount: 10,
      eventLimit: (m) => m,
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(read.stoppedAtEventLimit).toBe(12);
  });
});

describe('validateSnapshotTail', () => {
  it('accepts a contiguous delta starting at snapshotEventCount + 1', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [slotEvent(11), slotEvent(12)],
        fenceSnapshot: { seq: 12, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({
      ok: true,
      tailPosition: 12,
      effectiveRestoredEventCount: 10,
    });
  });

  it('accepts an empty delta when fenceSnapshot.seq matches snapshotEventCount', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [],
        fenceSnapshot: { seq: 10, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({
      ok: true,
      tailPosition: 10,
      effectiveRestoredEventCount: 10,
    });
  });

  it('accepts a lagging cursor whose delta starts below snapshotEventCount + 1', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [
          slotEvent(5),
          slotEvent(6),
          slotEvent(7),
          slotEvent(8),
          slotEvent(9),
          slotEvent(10),
          slotEvent(11),
        ],
        fenceSnapshot: { seq: 11, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({
      ok: true,
      tailPosition: 11,
      effectiveRestoredEventCount: 4,
    });
  });

  it('rejects snapshotEventCount < 2', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 1,
        events: [slotEvent(2)],
        fenceSnapshot: { seq: 2, seqInBand: 2 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'invalid_count' });
  });

  it('rejects when snapshotEventCount is ahead of fenceSnapshot.seq', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 12,
        events: [],
        fenceSnapshot: { seq: 10, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'snapshot_ahead_of_log' });
  });

  it('rejects an empty delta when fenceSnapshot.seq is above snapshotEventCount', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [],
        fenceSnapshot: { seq: 11, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'gap' });
  });

  it('rejects a gap before the first delta event or inside the delta', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [slotEvent(12)],
        fenceSnapshot: { seq: 12, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'gap' });

    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [slotEvent(11), slotEvent(13)],
        fenceSnapshot: { seq: 13, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'gap' });
  });

  it('rejects a delta that ends below fenceSnapshot.seq unless stoppedAtEventLimit', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [slotEvent(11)],
        fenceSnapshot: { seq: 12, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'short_tail' });

    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [slotEvent(11)],
        fenceSnapshot: { seq: 12, seqInBand: 7 },
        stoppedAtEventLimit: true,
      })
    ).toEqual({
      ok: true,
      tailPosition: 11,
      effectiveRestoredEventCount: 10,
    });
  });

  it('rejects non-slot event ids', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [{ ...slotEvent(11), eventId: 'evnt_legacy_ulid' }],
        fenceSnapshot: { seq: 11, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'non_slot_ids' });
  });

  it('rejects when a consumedThrough mark crosses below the first delta event', () => {
    expect(
      validateSnapshotTail({
        snapshotEventCount: 10,
        events: [slotEvent(11), slotEvent(12, { consumedThrough: 9 })],
        fenceSnapshot: { seq: 12, seqInBand: 7 },
        stoppedAtEventLimit: false,
      })
    ).toEqual({ ok: false, reason: 'mark_below_cursor' });
  });
});

describe('sliceSnapshotDelta', () => {
  it('slices contiguous slot-numbered events from eventCount', () => {
    const log = [slotEvent(1), slotEvent(2), slotEvent(3), slotEvent(4)];
    const delta = sliceSnapshotDelta(log, 3);
    expect(delta?.map((e) => e.eventId)).toEqual([slotToEventId(4)]);
  });

  it('returns undefined when preload is shorter, has a gap, or has non-slot ids', () => {
    const log = [slotEvent(1), slotEvent(2), slotEvent(3)];
    expect(sliceSnapshotDelta(log, 4)).toBeUndefined();
    expect(
      sliceSnapshotDelta([slotEvent(1), slotEvent(3), slotEvent(4)], 2)
    ).toBeUndefined();
    expect(
      sliceSnapshotDelta(
        [{ ...slotEvent(1), eventId: 'evnt_opaque' }, slotEvent(2)],
        1
      )
    ).toBeUndefined();
  });
});
