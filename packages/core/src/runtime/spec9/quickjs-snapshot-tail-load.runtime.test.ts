import { trace as otelTrace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { InBandSupersededError, WorkflowWorldError } from '@workflow/errors';
import type {
  EventListResponse,
  ListEventsParams,
  SnapshotMetadata,
  WorkflowRun,
  World,
} from '@workflow/world';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
} from '../../serialization.js';
import * as Attribute from '../../telemetry/semantic-conventions.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
} from '../../test-support/orchestrator-harness.js';
import { __resetSnapshotLatchesForTests } from '../quickjs-delivery-shared.js';
import * as background from '../wait-until.js';
import { setWorld } from '../world.js';
import { __resetConsumedPositionsForTests } from './consumed-position.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const spanExporter = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider();

beforeAll(() => {
  tracerProvider.addSpanProcessor(new SimpleSpanProcessor(spanExporter));
  otelTrace.setGlobalTracerProvider(tracerProvider);
});

afterAll(async () => {
  await tracerProvider.shutdown();
  otelTrace.disable();
});

const stepBodiesRun: string[] = [];
registerStepFunction('qjs_tail_step', async (label: string) => {
  stepBodiesRun.push(label);
  return label;
});

const HOOK_AFTER_PREFIX = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const step = useStep("qjs_tail_step");
  async function workflow(prefixSteps, token) {
    for (let i = 0; i < prefixSteps; i++) await step("prefix-" + i);
    const hook = createHook({ token });
    const payload = await hook;
    const after = await step("after-hook");
    return { payload, after, prefixSteps };
  }${registerWorkflow()}`;

const SLEEP_AFTER_PREFIX = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const step = useStep("qjs_tail_step");
  async function workflow(prefixSteps) {
    for (let i = 0; i < prefixSteps; i++) await step("prefix-" + i);
    await sleep("120ms");
    const after = await step("after-sleep");
    return { after, prefixSteps };
  }${registerWorkflow()}`;

/** The earlier of {@link CONCURRENT_SLEEPS_AFTER_PREFIX}'s two sleeps. */
const SHORT_SLEEP_MS = 150;
/** The later one, still open when the earlier one's timer is delivered. */
const LONG_SLEEP_MS = 600;
const CONCURRENT_SLEEPS_AFTER_PREFIX = `const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const step = useStep("qjs_tail_step");
  async function workflow(prefixSteps) {
    for (let i = 0; i < prefixSteps; i++) await step("prefix-" + i);
    await Promise.all([sleep("${SHORT_SLEEP_MS}ms"), sleep("${LONG_SLEEP_MS}ms")]);
    const after = await step("after-sleeps");
    return { after, prefixSteps };
  }${registerWorkflow()}`;

type StoredSnapshot = { data: Uint8Array; metadata: SnapshotMetadata };

interface HarnessOptions {
  code?: string;
  args?: unknown[];
  engine?: 'node' | 'quickjs' | null;
  snapshotThreshold?: number;
  maxEvents?: number;
  wrapEventsList?: (orig: World['events']['list']) => World['events']['list'];
  beforeCreate?: ConstructorParameters<
    typeof AppendOnlyWorld
  >[0]['beforeCreate'];
}

async function setupSnapshottingRun(options: HarnessOptions = {}) {
  const {
    code = HOOK_AFTER_PREFIX,
    args = [6, 'tail-hook-token'],
    engine = 'quickjs',
    snapshotThreshold = 5,
    maxEvents,
    wrapEventsList,
    beforeCreate,
  } = options;

  const runId = `wrun_tail_${Math.random().toString(36).slice(2)}`;
  const backing = new AppendOnlyWorld({
    fence: true,
    ...(maxEvents !== undefined ? { maxEvents } : {}),
    ...(beforeCreate ? { beforeCreate } : {}),
  });
  backing.seedRun({
    runId,
    workflowName: 'workflow',
    deploymentId: 'dpl_test',
    status: 'pending',
    executionContext: {
      ...(engine ? { workflowVm: engine } : {}),
      snapshotThreshold,
    },
    input: await dehydrateWorkflowArguments(args, runId, undefined, []),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as WorkflowRun);

  let stored: StoredSnapshot | null = null;
  let loadCalls = 0;
  let saveCalls = 0;
  let deleteCalls = 0;
  let loadError: Error | null = null;
  const listCalls: ListEventsParams[] = [];

  const snapshots: NonNullable<World['experimental_snapshots']> = {
    async save(_id, data, metadata) {
      saveCalls++;
      stored = { data: new Uint8Array(data), metadata: { ...metadata } };
    },
    async load() {
      loadCalls++;
      if (loadError) throw loadError;
      return stored
        ? {
            data: new Uint8Array(stored.data),
            metadata: { ...stored.metadata },
          }
        : null;
    },
    async delete() {
      deleteCalls++;
      stored = null;
    },
  };

  const baseWorld = backing.asWorld();
  const baseList: World['events']['list'] = async (params) => {
    listCalls.push({
      ...params,
      pagination: params.pagination ? { ...params.pagination } : undefined,
    });
    return baseWorld.events.list(params);
  };
  const world: World = {
    ...baseWorld,
    events: {
      ...baseWorld.events,
      list: wrapEventsList ? wrapEventsList(baseList) : baseList,
    },
    experimental_snapshots: snapshots,
  };

  setWorld(world);
  await workflowEntrypoint(code)(new Request('https://example.test'));
  const start = backing.enqueue(ORCHESTRATOR_QUEUE, {
    runId,
    requestedAt: new Date(),
  });

  const pendingSaves: Promise<unknown>[] = [];
  const waitUntilSpy = vi
    .spyOn(background, 'safeWaitUntil')
    .mockImplementation((promise) => {
      pendingSaves.push(promise.catch(() => {}));
    });

  const flushWaitUntil = async () => {
    while (pendingSaves.length > 0) {
      const batch = pendingSaves.splice(0);
      await Promise.all(batch);
    }
  };

  return {
    runId,
    backing,
    world,
    start,
    listCalls,
    waitUntilSpy,
    flushWaitUntil,
    getStored: () => stored,
    setStored: (next: StoredSnapshot | null) => {
      stored = next;
    },
    setLoadError: (err: Error | null) => {
      loadError = err;
    },
    stats: () => ({ loadCalls, saveCalls, deleteCalls }),
    resetCounters: () => {
      listCalls.length = 0;
      loadCalls = 0;
      saveCalls = 0;
      deleteCalls = 0;
    },
  };
}

async function appendHookPayload(
  backing: AppendOnlyWorld,
  runId: string,
  token: string,
  payload: unknown
) {
  const hookCreated = eventsOf(backing, 'hook_created')[0];
  expect(hookCreated?.correlationId).toBeDefined();
  if (!hookCreated?.correlationId) {
    throw new Error('Expected hook_created event');
  }
  return backing.appendOutOfBand({
    runId,
    eventType: 'hook_received',
    correlationId: hookCreated.correlationId,
    eventData: {
      token,
      payload: await dehydrateStepReturnValue(payload, runId, undefined),
    },
  });
}

function executeSpans(): ReadableSpan[] {
  return spanExporter
    .getFinishedSpans()
    .filter((s) => s.name.startsWith('workflow.execute'));
}

beforeEach(() => {
  stepBodiesRun.length = 0;
  spanExporter.reset();
  __resetSnapshotLatchesForTests();
  // These tests exercise the persistent `experimental_snapshots` storage
  // tail-load and fallback paths; disable the in-process parked snapshot
  // cache so hits/misses go through `experimental_snapshots.load`.
  vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
});

afterEach(() => {
  __resetSnapshotLatchesForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe('spec 9 QuickJS snapshot tail load', () => {
  it('hook resume reads only the tail after snapshot.eventsCursor with no cursorless events.list', async () => {
    const h = await setupSnapshottingRun();
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();

    const snap = h.getStored();
    expect(snap).not.toBeNull();
    expect(snap?.metadata.eventsCursor).toBeTruthy();

    const hookEvent = await appendHookPayload(
      h.backing,
      h.runId,
      'tail-hook-token',
      'hello'
    );

    // Record World calls during the hook-resume delivery.
    h.resetCounters();
    spanExporter.reset();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      wakeEventId: hookEvent.eventId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'hello',
      after: 'after-hook',
      prefixSteps: 6,
    });
    // Zero cursorless (top-of-log) events.list calls!
    const cursorlessLists = h.listCalls.filter(
      (call) => call.pagination?.cursor === undefined
    );
    expect(cursorlessLists).toEqual([]);
    // Exactly one tail list starting at the snapshot's cursor.
    expect(h.listCalls).toHaveLength(1);
    expect(h.listCalls[0]?.pagination?.cursor).toBe(
      snap?.metadata.eventsCursor
    );
    expect(h.stats().loadCalls).toBe(1);

    // Telemetry confirms tail load + restore_ms covers load + restore + delta replay.
    const span = executeSpans().at(-1);
    expect(span?.attributes).toMatchObject({
      ...Attribute.QuickJSSnapshotRestored(true),
      ...Attribute.QuickJSSnapshotTailLoad(true),
      ...Attribute.QuickJSSnapshotDeltaEvents(1),
    });
    const loadMs = span?.attributes['workflow.quickjs.snapshot.load_ms'];
    const restoreMs = span?.attributes['workflow.quickjs.snapshot.restore_ms'];
    expect(typeof loadMs).toBe('number');
    expect(typeof restoreMs).toBe('number');
    expect(restoreMs as number).toBeGreaterThanOrEqual(loadMs as number);
  });

  it('cold instance with WORKFLOW_VM=quickjs also skips full load on hook resume', async () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    const h = await setupSnapshottingRun({ engine: null });
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();

    const snap = h.getStored();
    expect(snap).not.toBeNull();

    // Simulate a cold process: clear all in-process latches and consumed positions.
    __resetSnapshotLatchesForTests();
    __resetConsumedPositionsForTests(h.world);
    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'cold');
    h.resetCounters();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'cold',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(
      h.listCalls.filter((call) => call.pagination?.cursor === undefined)
    ).toEqual([]);
    expect(h.listCalls).toHaveLength(1);
    expect(h.listCalls[0]?.pagination?.cursor).toBe(
      snap?.metadata.eventsCursor
    );
  });

  it('sleep resume with 0 delta events after snapshot makes no cursorless list and no extra list after wait_completed', async () => {
    // Only `Date` is faked, so the sleep comes due when the test moves the
    // clock to its resumeAt instead of after a real-time wait.
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await setupSnapshottingRun({
      code: SLEEP_AFTER_PREFIX,
      args: [6],
    });
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    expect(h.getStored()).not.toBeNull();

    const waitCreated = eventsOf(h.backing, 'wait_created');
    expect(waitCreated).toHaveLength(1);
    const resumeAtMs = new Date(
      (waitCreated[0].eventData as { resumeAt: Date | string }).resumeAt
    ).getTime();
    expect(resumeAtMs).toBeGreaterThan(Date.now());
    vi.setSystemTime(resumeAtMs);
    h.resetCounters();

    const timerWake = h.backing.held.find(
      (m) => (m.message as { waitContinuation?: unknown }).waitContinuation
    );
    expect(timerWake).toBeDefined();
    if (!timerWake) throw new Error('Expected timer wake');
    await h.backing.deliver(timerWake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      after: 'after-sleep',
      prefixSteps: 6,
    });
    expect(
      h.listCalls.filter((call) => call.pagination?.cursor === undefined)
    ).toEqual([]);
    // Only the single tail list from the snapshot cursor (0 delta events);
    // wait_completed is absorbed contiguously into QuickJSLogView without an
    // extra events.list.
    expect(h.listCalls).toHaveLength(1);
  });

  it('arms the next wait timer in a pre-snapshot chain before committing wait_completed', async () => {
    // Only `Date` is faked, so the sleeps come due when the test moves the
    // clock. On real time, a slow first delivery or snapshot save lets the
    // long sleep come due too before the short sleep's timer is delivered:
    // that delivery then completes both waits and has no next timer to arm.
    vi.useFakeTimers({ toFake: ['Date'] });
    const startedAt = Date.now();
    let timersHeldAtFirstWaitComplete: number | undefined;
    let backingRef: AppendOnlyWorld | undefined;
    const h = await setupSnapshottingRun({
      code: CONCURRENT_SLEEPS_AFTER_PREFIX,
      args: [6],
      beforeCreate(data) {
        if (
          data.eventType === 'wait_completed' &&
          timersHeldAtFirstWaitComplete === undefined &&
          backingRef
        ) {
          timersHeldAtFirstWaitComplete = backingRef.held.filter(
            (m) =>
              (m.message as { waitContinuation?: unknown }).waitContinuation !==
              undefined
          ).length;
        }
      },
    });
    backingRef = h.backing;
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    expect(h.getStored()).not.toBeNull();

    // The short sleep is due; the long one is still open.
    vi.setSystemTime(startedAt + (SHORT_SLEEP_MS + LONG_SLEEP_MS) / 2);
    h.resetCounters();

    const firstTimer = h.backing.held.find(
      (m) => (m.message as { waitContinuation?: unknown }).waitContinuation
    );
    expect(firstTimer).toBeDefined();
    if (!firstTimer) throw new Error('Expected first timer wake');
    await h.backing.deliver(firstTimer);
    await h.flushWaitUntil();

    // The second sleep's timer must already have been enqueued BEFORE the
    // first sleep's `wait_completed` committed (preserving the crash window
    // `chainTimersBeforeCompletion` closes).
    expect(timersHeldAtFirstWaitComplete).toBe(1);
    expect(
      h.listCalls.filter((call) => call.pagination?.cursor === undefined)
    ).toEqual([]);

    // Deliver the second timer once the long sleep is due to finish the run.
    vi.setSystemTime(startedAt + 2 * LONG_SLEEP_MS);
    const secondTimer = h.backing.held.find(
      (m) => (m.message as { waitContinuation?: unknown }).waitContinuation
    );
    expect(secondTimer).toBeDefined();
    if (!secondTimer) throw new Error('Expected second timer wake');
    await h.backing.deliver(secondTimer);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      after: 'after-sleeps',
      prefixSteps: 6,
    });
  });

  it('falls back to full load when snapshot is missing (save has not landed yet)', async () => {
    const h = await setupSnapshottingRun();
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    h.setStored(null);

    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'no-snap');
    h.resetCounters();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'no-snap',
      after: 'after-hook',
      prefixSteps: 6,
    });
    // Probed snapshot once (did not re-probe inside quickjs-entrypoint).
    expect(h.stats().loadCalls).toBe(1);
    expect(
      h.listCalls.some((call) => call.pagination?.cursor === undefined)
    ).toBe(true);
  });

  it('falls back to full load when snapshots.load rejects', async () => {
    const h = await setupSnapshottingRun();
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    h.setLoadError(new Error('storage timeout'));

    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'err');
    h.resetCounters();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'err',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(h.stats().loadCalls).toBe(1);
    expect(
      h.listCalls.some((call) => call.pagination?.cursor === undefined)
    ).toBe(true);
  });

  it('falls back to full load on format/engine mismatch and deletes unusable snapshot at completion', async () => {
    const h = await setupSnapshottingRun();
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    const snap = h.getStored();
    if (!snap) throw new Error('Expected stored snapshot');
    h.setStored({
      data: snap.data,
      metadata: { ...snap.metadata, engineVersion: '0.0.0-old' },
    });

    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'mismatch');
    h.resetCounters();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'mismatch',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(h.stats().loadCalls).toBe(1);
    expect(h.stats().deleteCalls).toBe(1);
  });

  it('falls back to full load on corrupt snapshot bytes', async () => {
    const h = await setupSnapshottingRun();
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    const snap = h.getStored();
    if (!snap) throw new Error('Expected stored snapshot');
    const corrupted = new Uint8Array(snap.data);
    corrupted[0] ^= 0xff;
    corrupted[corrupted.length - 1] ^= 0xff;
    h.setStored({ data: corrupted, metadata: snap.metadata });

    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'corrupt');
    h.resetCounters();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'corrupt',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(h.stats().loadCalls).toBe(1);
  });

  it('falls back to full load when the tail cursor is rejected with 400', async () => {
    let rejectCursorOnce = false;
    const h = await setupSnapshottingRun({
      wrapEventsList: (orig) => async (params) => {
        if (rejectCursorOnce && params.pagination?.cursor !== undefined) {
          rejectCursorOnce = false;
          throw new WorkflowWorldError('Invalid cursor', { status: 400 });
        }
        return orig(params);
      },
    });
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();

    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'bad-cur');
    h.resetCounters();
    rejectCursorOnce = true;

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'bad-cur',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(h.stats().loadCalls).toBe(1);
    expect(
      h.listCalls.some((call) => call.pagination?.cursor === undefined)
    ).toBe(true);
  });

  it('falls back to full load when a cursor-based list returns no fence snapshot', async () => {
    let stripFenceOnce = false;
    const h = await setupSnapshottingRun({
      wrapEventsList: (orig) => async (params) => {
        const res = await orig(params);
        if (stripFenceOnce && params.pagination?.cursor !== undefined) {
          stripFenceOnce = false;
          const { snapshot: _omitted, ...rest } = res;
          return rest as EventListResponse;
        }
        return res;
      },
    });
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();

    await appendHookPayload(h.backing, h.runId, 'tail-hook-token', 'no-fence');
    h.resetCounters();
    stripFenceOnce = true;

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'no-fence',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(
      h.listCalls.some((call) => call.pagination?.cursor === undefined)
    ).toBe(true);
  });

  it('handles a fence refusal during a tail-loaded delivery and recovers on redelivery', async () => {
    let refuseFirstStepAfterHook = false;
    const h = await setupSnapshottingRun({
      beforeCreate(data) {
        if (refuseFirstStepAfterHook && data.eventType === 'step_started') {
          refuseFirstStepAfterHook = false;
          throw new InBandSupersededError('superseded', {
            seq: 99,
            seqInBand: 99,
          });
        }
      },
    });
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();

    const hookEvent = await appendHookPayload(
      h.backing,
      h.runId,
      'tail-hook-token',
      'fence'
    );
    h.resetCounters();
    refuseFirstStepAfterHook = true;

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      wakeEventId: hookEvent.eventId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    // First delivery was superseded and scheduled a redelivery.
    await h.backing.runUntilIdle();
    await h.flushWaitUntil();

    expect(await runResult(h.backing)).toEqual({
      payload: 'fence',
      after: 'after-hook',
      prefixSteps: 6,
    });
    expect(
      h.listCalls.filter((call) => call.pagination?.cursor === undefined)
    ).toEqual([]);
  });

  it('enforces WORKFLOW_MAX_EVENTS_OVERRIDE on a tail-loaded snapshot with the total event count', async () => {
    const h = await setupSnapshottingRun();
    await h.backing.deliver(h.start);
    await h.flushWaitUntil();
    expect(h.getStored()).not.toBeNull();

    // Override the ceiling below the run's existing event count (~15 events).
    vi.stubEnv('WORKFLOW_MAX_EVENTS_OVERRIDE', '10');
    const hookEvent = await appendHookPayload(
      h.backing,
      h.runId,
      'tail-hook-token',
      'over'
    );
    h.resetCounters();

    const wake = h.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: h.runId,
      wakeEventId: hookEvent.eventId,
      requestedAt: new Date(),
    });
    await h.backing.deliver(wake);
    await h.flushWaitUntil();

    const failed = eventsOf(h.backing, 'run_failed');
    expect(failed).toHaveLength(1);
    expect((failed[0]?.eventData as { errorCode?: string })?.errorCode).toBe(
      'MAX_EVENTS_EXCEEDED'
    );
    // Still did not perform a full load.
    expect(
      h.listCalls.filter((call) => call.pagination?.cursor === undefined)
    ).toEqual([]);
  });

  it('does not probe snapshots on runs below the threshold or on node:vm runs', async () => {
    // 1. Short QuickJS run below threshold.
    const shortQjs = await setupSnapshottingRun({
      args: [1, 'short-token'],
      snapshotThreshold: 1000,
    });
    await shortQjs.backing.deliver(shortQjs.start);
    await shortQjs.flushWaitUntil();
    await appendHookPayload(
      shortQjs.backing,
      shortQjs.runId,
      'short-token',
      'ok'
    );
    shortQjs.resetCounters();

    const wake1 = shortQjs.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: shortQjs.runId,
      requestedAt: new Date(),
    });
    await shortQjs.backing.deliver(wake1);
    expect(shortQjs.stats().loadCalls).toBe(0);
    expect(await runResult(shortQjs.backing)).toEqual({
      payload: 'ok',
      after: 'after-hook',
      prefixSteps: 1,
    });

    // 2. node:vm run never probes snapshots.
    const nodeRun = await setupSnapshottingRun({
      args: [6, 'node-token'],
      engine: 'node',
      snapshotThreshold: 5,
    });
    await nodeRun.backing.deliver(nodeRun.start);
    await appendHookPayload(
      nodeRun.backing,
      nodeRun.runId,
      'node-token',
      'node-ok'
    );
    nodeRun.resetCounters();

    const wake2 = nodeRun.backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: nodeRun.runId,
      requestedAt: new Date(),
    });
    await nodeRun.backing.deliver(wake2);
    expect(nodeRun.stats().loadCalls).toBe(0);
    expect(await runResult(nodeRun.backing)).toEqual({
      payload: 'node-ok',
      after: 'after-hook',
      prefixSteps: 6,
    });
  });
});
