/**
 * End-to-end runtime tests for the in-process parked QuickJS snapshot cache:
 * - Warm resumes below `WORKFLOW_SNAPSHOT_THRESHOLD` (and without
 *   `experimental_snapshots` storage) restore from RAM and read only the tail.
 * - Multi-turn hook loops update the parked snapshot each turn without a full
 *   event-log load.
 * - Closes the post-response save window when `experimental_snapshots.save`
 *   has not landed yet.
 * - Evicts parked entries on terminal completion and falls back cleanly to
 *   full replay on corrupted heap bytes or rejected cursors.
 */

import { trace as otelTrace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { WorkflowWorldError } from '@workflow/errors';
import type {
  ListEventsParams,
  SnapshotMetadata,
  WorkflowRun,
  World,
} from '@workflow/world';
import { QuickJS } from 'quickjs-wasi';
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
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { __resetSnapshotLatchesForTests } from '../quickjs-delivery-shared.js';
import * as background from '../wait-until.js';
import { getWorld, setWorld } from '../world.js';
import * as parking from './quickjs-parked-cache.js';
import {
  __resetParkedQuickJSCacheForTests,
  deleteParkedQuickJSSnapshot,
  getParkedQuickJSCacheMinEvents,
  getParkedQuickJSCacheStats,
  getParkedQuickJSSnapshot,
  setParkedQuickJSSnapshot,
  takeLiveVM,
} from './quickjs-parked-cache.js';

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

registerStepFunction('qjs_parked_step', async (label: string) => label);

const CHAT_HOOK_LOOP_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const step = useStep("qjs_parked_step");
  async function workflow(prefixSteps, turns, token) {
    for (let i = 0; i < prefixSteps; i++) await step("prefix-" + i);
    const hook = createHook({ token });
    const received = [];
    for (let t = 0; t < turns; t++) {
      const msg = await hook;
      const out = await step("turn-" + t + ":" + msg);
      received.push(out);
    }
    return received;
  }${registerWorkflow()}
`;

function executeSpans(): ReadableSpan[] {
  return spanExporter
    .getFinishedSpans()
    .filter((s) => s.name.startsWith('workflow.execute'));
}

async function appendHook(
  world: AppendOnlyWorld,
  runId: string,
  token: string,
  payload: unknown
) {
  const hookCreated = eventsOf(world, 'hook_created')[0];
  if (!hookCreated?.correlationId) {
    throw new Error('Expected hook_created event');
  }
  return world.appendOutOfBand({
    runId,
    eventType: 'hook_received',
    correlationId: hookCreated.correlationId,
    eventData: {
      token,
      payload: await dehydrateStepReturnValue(payload, runId, undefined),
    },
  });
}

beforeEach(() => {
  spanExporter.reset();
  __resetSnapshotLatchesForTests();
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
});

afterEach(() => {
  __resetSnapshotLatchesForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe('spec 9 QuickJS in-process parked snapshot cache', () => {
  it('skips the RAM-only capture when the raw heap exceeds the cache budget', async () => {
    vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '1024');
    vi.stubEnv('WORKFLOW_QUICKJS_BASELINE_SNAPSHOT', '0');
    const capture = vi.spyOn(QuickJS.prototype, 'snapshotBytes');
    const { world, runId, start } = await setupOrchestratorRun(
      CHAT_HOOK_LOOP_WORKFLOW,
      [6, 1, 'budget-token'],
      {},
      'quickjs'
    );
    await world.deliver(start);
    expect(eventsOf(world, 'hook_created')).toHaveLength(1);
    expect(capture).not.toHaveBeenCalled();
    expect(getParkedQuickJSSnapshot(await getWorld(), runId)).toBeUndefined();
    const event = await appendHook(world, runId, 'budget-token', 'ok');
    await world.deliver(
      world.enqueue(ORCHESTRATOR_QUEUE, {
        runId,
        wakeEventId: event.eventId,
        requestedAt: new Date(),
      })
    );
    expect(await runResult(world)).toEqual(['turn-0:ok']);
  });

  it.each([
    '0',
    '1',
  ])('resumes a multi-turn hook loop without cursorless reads and evicts on completion (live=%s)', async (live) => {
    vi.stubEnv('WORKFLOW_QUICKJS_LIVE_PARKING', live);
    const heapWalk = vi.spyOn(QuickJS.prototype, 'getMemoryUsage');
    const { world, runId, start } = await setupOrchestratorRun(
      CHAT_HOOK_LOOP_WORKFLOW,
      [6, 3, 'chat-token'],
      {},
      'quickjs'
    );
    await world.deliver(start);

    const activeWorld = await getWorld();
    const original = getParkedQuickJSSnapshot(activeWorld, runId)!;
    expect('session' in original.data).toBe(live === '1');
    const restore = vi.spyOn(QuickJS, 'restore');
    expect(heapWalk).not.toHaveBeenCalled();

    for (const [idx, msg] of ['one', 'two', 'three'].entries()) {
      const hookEvent = await appendHook(world, runId, 'chat-token', msg);
      const listsBefore = world.listCalls.length;
      spanExporter.reset();

      const wake = world.enqueue(ORCHESTRATOR_QUEUE, {
        runId,
        wakeEventId: hookEvent.eventId,
        requestedAt: new Date(),
      });
      await world.deliver(wake);

      const newLists = world.listCalls.slice(listsBefore);
      // Zero cursorless (full-log) events.list calls on every warm resume!
      expect(
        newLists.filter(
          (call) =>
            (call.pagination as { cursor?: string } | undefined)?.cursor ===
            undefined
        )
      ).toEqual([]);
      expect(newLists.length).toBeGreaterThanOrEqual(1);

      const span = executeSpans().at(-1);
      expect(span?.attributes).toMatchObject({
        ...Attribute.QuickJSSnapshotRestored(true),
        ...Attribute.QuickJSSnapshotTailLoad(true),
        ...Attribute.QuickJSSnapshotParked(true),
      });

      if (idx < 2) {
        // Still suspended after turns 0 and 1: parked snapshot stays updated.
        expect(getParkedQuickJSSnapshot(activeWorld, runId)).toBeDefined();
        if ('session' in original.data) {
          const newer = getParkedQuickJSSnapshot(activeWorld, runId)!;
          expect(
            'session' in newer.data &&
              newer.data.session === original.data.session
          ).toBe(true);
          expect(takeLiveVM(activeWorld, runId, original.data)).toBeUndefined();
          deleteParkedQuickJSSnapshot(activeWorld, runId, original.data);
          expect(getParkedQuickJSSnapshot(activeWorld, runId)).toBe(newer);
        }
      }
    }

    expect(await runResult(world)).toEqual([
      'turn-0:one',
      'turn-1:two',
      'turn-2:three',
    ]);
    // Terminal run immediately evicts its parked snapshot to free RAM.
    expect(getParkedQuickJSSnapshot(activeWorld, runId)).toBeUndefined();
    expect(getParkedQuickJSCacheStats(activeWorld).entries).toBe(0);
    expect(restore).toHaveBeenCalledTimes(live === '1' ? 0 : 3);
    __resetParkedQuickJSCacheForTests(activeWorld);
  });

  it('replays a lost checkout as a cache miss rather than a corrupt snapshot', async () => {
    vi.stubEnv('WORKFLOW_QUICKJS_LIVE_PARKING', '1');
    const { world, runId, start } = await setupOrchestratorRun(
      CHAT_HOOK_LOOP_WORKFLOW,
      [6, 1, 'race'],
      {},
      'quickjs'
    );
    await world.deliver(start);
    const hook = await appendHook(world, runId, 'race', 'ok');
    const checkout = vi
      .spyOn(parking, 'takeLiveVM')
      .mockReturnValueOnce(undefined);
    spanExporter.reset();
    await world.deliver(
      world.enqueue(ORCHESTRATOR_QUEUE, {
        runId,
        wakeEventId: hook.eventId,
        requestedAt: new Date(),
      })
    );
    expect(checkout).toHaveBeenCalledOnce();
    expect(await runResult(world)).toEqual(['turn-0:ok']);
    expect(executeSpans()[0].attributes).toMatchObject(
      Attribute.QuickJSSnapshotFallbackReason('live_checkout_miss')
    );
  });

  it('transfers a session once and disposes an evicted live session', async () => {
    vi.stubEnv('WORKFLOW_QUICKJS_LIVE_PARKING', '1');
    const { world, runId, start } = await setupOrchestratorRun(
      CHAT_HOOK_LOOP_WORKFLOW,
      [6, 1, 'exclusive'],
      {},
      'quickjs'
    );
    await world.deliver(start);
    const active = await getWorld();
    const parked = getParkedQuickJSSnapshot(active, runId)!;
    if (!('session' in parked.data)) throw new Error('missing live session');
    const session = takeLiveVM(active, runId, parked.data)!;
    expect(session).toBe(parked.data.session);
    expect(takeLiveVM(active, runId, parked.data)).toBeUndefined();
    const dispose = vi.spyOn(session, 'dispose');
    expect(setParkedQuickJSSnapshot(active, runId, parked)).toBe(true);
    deleteParkedQuickJSSnapshot(active, runId);
    expect(dispose).toHaveBeenCalledOnce();
    expect(session.linearMemoryBytes).toBe(0);
  });

  it('closes the post-response save window when experimental_snapshots.save has not landed yet', async () => {
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    const backing = new AppendOnlyWorld();
    const runId = `wrun_park_win_${Math.random().toString(36).slice(2)}`;
    const pendingSaves: Promise<unknown>[] = [];
    vi.spyOn(background, 'safeWaitUntil').mockImplementation((promise) => {
      pendingSaves.push(promise);
    });
    let storageLoadCalls = 0;
    const baseWorld = backing.asWorld();
    const world: World = {
      ...baseWorld,
      experimental_snapshots: {
        // Deliberately never resolves a save before the resume arrives (empty storage).
        async save() {},
        async load() {
          storageLoadCalls++;
          return null;
        },
        async delete() {},
      },
    };
    backing.seedRun({
      runId,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: {
        workflowVm: 'quickjs',
        snapshotThreshold: 5,
      },
      input: await dehydrateWorkflowArguments(
        [6, 1, 'window-token'],
        runId,
        undefined,
        []
      ),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as WorkflowRun);
    setWorld(world);
    await workflowEntrypoint(CHAT_HOOK_LOOP_WORKFLOW)(
      new Request('https://example.test')
    );

    const start = backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
    });
    await backing.deliver(start);
    // Do NOT flush `pendingSaves` — simulate a resume landing before
    // persistent storage upload finishes! Reset `storageLoadCalls` so we only
    // count loads made by the resume delivery itself.
    storageLoadCalls = 0;
    expect(getParkedQuickJSSnapshot(world, runId)).toBeDefined();

    const hookEvent = await appendHook(backing, runId, 'window-token', 'fast');
    const listsBefore = backing.listCalls.length;
    spanExporter.reset();

    const wake = backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      wakeEventId: hookEvent.eventId,
      requestedAt: new Date(),
    });
    await backing.deliver(wake);

    expect(await runResult(backing)).toEqual(['turn-0:fast']);
    // Served from RAM: zero storage `snapshots.load` calls and zero full loads!
    expect(storageLoadCalls).toBe(0);
    expect(
      backing.listCalls
        .slice(listsBefore)
        .filter(
          (call) =>
            (call.pagination as { cursor?: string } | undefined)?.cursor ===
            undefined
        )
    ).toEqual([]);
    expect(executeSpans().at(-1)?.attributes).toMatchObject({
      ...Attribute.QuickJSSnapshotParked(true),
      ...Attribute.QuickJSSnapshotTailLoad(true),
    });
    await Promise.allSettled(pendingSaves);
  });

  it('keeps persisting a snapshot every threshold events while resuming from RAM', async () => {
    vi.stubEnv('WORKFLOW_QUICKJS_LIVE_PARKING', '1');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    const threshold = 12;
    const turns = 12;
    const backing = new AppendOnlyWorld();
    const runId = `wrun_park_persist_${Math.random().toString(36).slice(2)}`;
    const pendingSaves: Promise<unknown>[] = [];
    vi.spyOn(background, 'safeWaitUntil').mockImplementation((promise) => {
      pendingSaves.push(Promise.resolve(promise).catch(() => {}));
    });
    const savedCounts: number[] = [];
    let stored: { data: Uint8Array; metadata: SnapshotMetadata } | null = null;
    const baseWorld = backing.asWorld();
    const world: World = {
      ...baseWorld,
      experimental_snapshots: {
        async save(_runId, data, metadata) {
          savedCounts.push(metadata.eventCount ?? 0);
          stored = { data, metadata };
        },
        async load() {
          return stored;
        },
        async delete() {
          stored = null;
        },
      },
    };
    backing.seedRun({
      runId,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: { workflowVm: 'quickjs', snapshotThreshold: threshold },
      input: await dehydrateWorkflowArguments(
        // Enough prefix steps for the first suspension to be parked.
        [getParkedQuickJSCacheMinEvents(), turns, 'persist-token'],
        runId,
        undefined,
        []
      ),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as WorkflowRun);
    setWorld(world);
    await workflowEntrypoint(CHAT_HOOK_LOOP_WORKFLOW)(
      new Request('https://example.test')
    );
    await backing.deliver(
      backing.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() })
    );
    await Promise.allSettled(pendingSaves.splice(0));

    spanExporter.reset();
    for (let t = 0; t < turns - 1; t++) {
      const hookEvent = await appendHook(
        backing,
        runId,
        'persist-token',
        `m${t}`
      );
      await backing.deliver(
        backing.enqueue(ORCHESTRATOR_QUEUE, {
          runId,
          wakeEventId: hookEvent.eventId,
          requestedAt: new Date(),
        })
      );
      await Promise.allSettled(pendingSaves.splice(0));
    }

    // Every warm resume came from RAM...
    const spans = executeSpans();
    expect(spans).toHaveLength(turns - 1);
    for (const span of spans) {
      expect(span.attributes).toMatchObject(
        Attribute.QuickJSSnapshotParked(true)
      );
    }
    // ...and the stored snapshot still kept up with the log, so a resume on
    // another instance reads at most about one threshold of tail.
    expect(savedCounts.length).toBeGreaterThan(0);
    const storedCount = (stored as { metadata: SnapshotMetadata } | null)
      ?.metadata.eventCount;
    expect(backing.events.length - (storedCount ?? 0)).toBeLessThan(
      2 * threshold
    );
  });

  it('parks nothing for a run whose snapshot threshold is 0', async () => {
    const backing = new AppendOnlyWorld();
    const runId = `wrun_park_off_${Math.random().toString(36).slice(2)}`;
    backing.seedRun({
      runId,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: { workflowVm: 'quickjs', snapshotThreshold: 0 },
      input: await dehydrateWorkflowArguments(
        [getParkedQuickJSCacheMinEvents(), 1, 'off-token'],
        runId,
        undefined,
        []
      ),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as WorkflowRun);
    const world = backing.asWorld();
    setWorld(world);
    await workflowEntrypoint(CHAT_HOOK_LOOP_WORKFLOW)(
      new Request('https://example.test')
    );
    await backing.deliver(
      backing.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() })
    );
    expect(eventsOf(backing, 'hook_created')).toHaveLength(1);
    expect(getParkedQuickJSSnapshot(world, runId)).toBeUndefined();
  });

  it('evicts a corrupt parked snapshot or rejected cursor and falls back cleanly to full replay', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      CHAT_HOOK_LOOP_WORKFLOW,
      [6, 1, 'fallback-token'],
      {},
      'quickjs'
    );
    await world.deliver(start);

    const activeWorld = await getWorld();
    const parked = getParkedQuickJSSnapshot(activeWorld, runId);
    expect(parked).toBeDefined();
    if (!parked) throw new Error('Expected parked snapshot');

    // Corrupt the parked bytes so QuickJS.restore throws inside startQuickJSWorkflow.
    setParkedQuickJSSnapshot(activeWorld, runId, {
      ...parked,
      data: new Uint8Array([1, 2, 3, 4]),
    });

    const hookEvent = await appendHook(world, runId, 'fallback-token', 'ok');
    const wake = world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      wakeEventId: hookEvent.eventId,
      requestedAt: new Date(),
    });
    await world.deliver(wake);

    expect(await runResult(world)).toEqual(['turn-0:ok']);
    expect(getParkedQuickJSSnapshot(activeWorld, runId)).toBeUndefined();

    // Also verify rejected cursor (400) evicts parked snapshot and falls back.
    const backing = new AppendOnlyWorld();
    const runId2 = `wrun_park_400_${Math.random().toString(36).slice(2)}`;
    const base = backing.asWorld();
    const baseList = base.events.list.bind(base.events);
    let rejectNextCursor = false;
    let rejectedOnce = false;
    const wrappedWorld: World = {
      ...base,
      events: {
        ...base.events,
        async list(params: ListEventsParams) {
          if (
            rejectNextCursor &&
            !rejectedOnce &&
            params.pagination?.cursor !== undefined
          ) {
            rejectedOnce = true;
            throw new WorkflowWorldError('invalid cursor', { status: 400 });
          }
          return baseList(params);
        },
      },
    };
    backing.seedRun({
      runId: runId2,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: { workflowVm: 'quickjs' },
      input: await dehydrateWorkflowArguments(
        [6, 1, 'cursor-token'],
        runId2,
        undefined,
        []
      ),
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as WorkflowRun);
    setWorld(wrappedWorld);
    await workflowEntrypoint(CHAT_HOOK_LOOP_WORKFLOW)(
      new Request('https://example.test')
    );

    const start2 = backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: runId2,
      requestedAt: new Date(),
    });
    await backing.deliver(start2);
    expect(getParkedQuickJSSnapshot(wrappedWorld, runId2)).toBeDefined();

    rejectNextCursor = true;
    const hook2 = await appendHook(
      backing,
      runId2,
      'cursor-token',
      'recovered'
    );
    const wake2 = backing.enqueue(ORCHESTRATOR_QUEUE, {
      runId: runId2,
      wakeEventId: hook2.eventId,
      requestedAt: new Date(),
    });
    await backing.deliver(wake2);

    expect(rejectedOnce).toBe(true);
    expect(await runResult(backing)).toEqual(['turn-0:recovered']);
    expect(getParkedQuickJSSnapshot(wrappedWorld, runId2)).toBeUndefined();
  });
});
