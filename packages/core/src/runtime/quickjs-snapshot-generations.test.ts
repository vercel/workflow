/**
 * Drives the real QuickJS engine entrypoint through many snapshot
 * save/restore generations against an in-memory World with slot-numbered
 * events, cursored listings and inline deltas on writes (so some events
 * reach the VM from write responses rather than listings), then checks the
 * run against the event log it wrote:
 *
 * - `MaxEventsExceededError` fires exactly when the log reaches the limit,
 *   not earlier. A persisted cursor that lags the persisted event count
 *   makes every restore count the lagging span twice, which compounds with
 *   each generation.
 * - Snapshots are actually restored, and each saved cursor covers exactly
 *   the event count saved with it.
 * - Runs at different thresholds (including with an older snapshot landing
 *   after a newer one) write the same log and result as a run without
 *   snapshots, and leave no snapshot behind once they finish.
 */

import '../../test-utils/vercel-request-context.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serialize as writeFixture } from 'node:v8';
import { waitUntil } from '@vercel/functions';
import { MaxEventsExceededError } from '@workflow/errors';
import {
  type CreateEventParams,
  type CreateEventRequest,
  type Event,
  eventIdToSlot,
  type SnapshotMetadata,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_RATE_LIMITS,
  slotToEventId,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decrypt, deriveRunPayloadKeys } from '../serialization/encryption.js';
import { deserialize, serialize } from '../serialization/workflow-vm.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
vi.mock('./get-port-lazy.js', () => ({
  getPortLazy: vi.fn().mockResolvedValue(3000),
}));

const runId = 'wrun_01JXT21Q00SNAPSHOTGENERATE';
const workflowName = 'workflow//test//workflow';
const rawKey = new Uint8Array(32).fill(5);

// One hook per iteration: each invocation creates a hook (its
// `hook_created` comes back as an inline delta on the write) and suspends
// until the test delivers that hook's payload.
const hookWorkflow = (hooks: number, auditStacks = false) => `
  async function workflow() {
    var createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
    var total = 0;
    ${auditStacks ? 'var traces = [];' : ''}
    for (var i = 0; i < ${hooks}; i++) {
      var hook = createHook({ token: "tok-" + i });
      ${auditStacks ? 'const before = new Error("before");' : ''}
      var payload = await hook;
      ${auditStacks ? 'traces.push({ before: before.stack, after: new Error("after").stack });' : ''}
      total += payload.n;
    }
    return ${auditStacks ? '{ total, traces }' : 'total'};
  }
  workflow.workflowId = "${workflowName}";
  globalThis.__private_workflows.set("${workflowName}", workflow);
`;

function makeWorld(
  snapshotThreshold = 1,
  encrypted = true,
  options: { withhold?: string; deferredRate?: boolean } = {}
) {
  let withheld = true;
  const specVersion = options.deferredRate
    ? SPEC_VERSION_RATE_LIMITS
    : SPEC_VERSION_CURRENT;
  const startedAt = new Date('2025-01-01T00:00:00Z');
  const run: WorkflowRun = {
    runId,
    workflowName,
    status: 'running',
    input: [],
    deploymentId: 'dpl_generations',
    specVersion,
    executionContext: { workflowVm: 'quickjs', snapshotThreshold },
    startedAt,
    createdAt: startedAt,
    updatedAt: startedAt,
  } as WorkflowRun;
  const log: Event[] = [];
  let clock = +startedAt;
  const append = (data: Record<string, unknown>): Event => {
    clock += 1000;
    const event = {
      specVersion,
      ...data,
      runId,
      eventId: slotToEventId(log.length + 1),
      createdAt: new Date(clock),
    } as Event;
    log.push(event);
    return event;
  };
  const after = (cursor: string | null | undefined) => {
    const hidden =
      withheld && options.withhold
        ? log.findIndex((event) => event.eventType === options.withhold)
        : -1;
    const end = hidden < 0 ? log.length : hidden;
    return log.slice(cursor ? (eventIdToSlot(cursor) ?? 0) : 0, end);
  };

  append({
    eventType: 'run_created',
    eventData: {
      deploymentId: run.deploymentId,
      workflowName,
      input: serialize([]),
    },
  });
  append({ eventType: 'run_started' });

  const snapshots = new Map<
    string,
    { data: Uint8Array; metadata: SnapshotMetadata }
  >();
  const saves: SnapshotMetadata[] = [];
  const storedBytes: number[] = [];
  const pageRows: number[] = [];
  const loads: (SnapshotMetadata | null)[] = [];
  // `holdNext`: the next save to start waits for `release()` before
  // landing; `held` resolves once it has started waiting.
  const control: {
    holdNext?: boolean;
    held?: Promise<void>;
    release?: () => void;
  } = {};
  const holdNextSave = () => {
    let started!: () => void;
    control.held = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      control.release = resolve;
    });
    control.holdNext = true;
    return { started, gate };
  };
  let pendingHold: ReturnType<typeof holdNextSave> | undefined;

  const world = {
    specVersion,
    capabilities: {},
    events: {
      list: vi.fn(
        async (params: { pagination?: { cursor?: string | null } }) => {
          const data = after(params.pagination?.cursor);
          pageRows.push(data.length);
          return {
            data,
            cursor: data.length > 0 ? data[data.length - 1].eventId : null,
            hasMore: false,
          };
        }
      ),
      create: vi.fn(
        async (
          _runId: string,
          request: CreateEventRequest,
          params?: CreateEventParams
        ) => {
          const data = request as unknown as Record<string, unknown>;
          const event =
            options.deferredRate && request.eventType === 'rate_created'
              ? append({
                  ...data,
                  eventData: {
                    ...(data.eventData as object),
                    acquireAt: new Date('2099-01-01T00:00:00Z'),
                  },
                })
              : append(data);
          if (withheld && event.eventType === options.withhold) return {};
          if (typeof params?.sinceCursor === 'string') {
            const delta = after(params.sinceCursor);
            return {
              event,
              events: delta,
              cursor: delta[delta.length - 1].eventId,
              hasMore: false,
            };
          }
          return { event };
        }
      ),
    },
    runs: { get: vi.fn(async () => run) },
    queue: vi.fn().mockResolvedValue({ messageId: 'msg' }),
    getEncryptionKeyForRun: vi
      .fn()
      .mockResolvedValue(encrypted ? rawKey : undefined),
    experimental_snapshots: {
      save: vi.fn(
        async (id: string, data: Uint8Array, metadata: SnapshotMetadata) => {
          if (control.holdNext && pendingHold) {
            control.holdNext = false;
            const { started, gate } = pendingHold;
            pendingHold = undefined;
            started();
            await gate;
          }
          snapshots.set(id, { data, metadata });
          saves.push(metadata);
          storedBytes.push(data.byteLength);
        }
      ),
      load: vi.fn(async (id: string) => {
        const stored = snapshots.get(id) ?? null;
        loads.push(stored?.metadata ?? null);
        return stored;
      }),
      delete: vi.fn(async (id: string) => {
        snapshots.delete(id);
      }),
    },
  } as unknown as World;
  return {
    world,
    run,
    log,
    append,
    reveal: () => {
      withheld = false;
    },
    saves,
    loads,
    storedBytes,
    pageRows,
    snapshots,
    control,
    holdNextSave: () => {
      pendingHold = holdNextSave();
    },
  };
}

/** Let the `waitUntil` promises (snapshot saves and deletes) start. */
async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * Wait for the `waitUntil` promises (snapshot saves and deletes) to settle,
 * skipping the first `from` (a held save).
 */
async function flushWaitUntil(from = 0) {
  await settle();
  await Promise.all(
    vi
      .mocked(waitUntil)
      .mock.calls.slice(from)
      .map(([promise]) => promise)
  );
}

/**
 * Run the hook workflow to completion, delivering each hook's payload
 * after the invocation that created it. With `holdSaveAt`, the save of
 * that invocation is held until after the NEXT invocation's save lands, so
 * an older snapshot overwrites a newer one.
 */
async function runToCompletion(options: {
  threshold: number;
  hooks: number;
  holdSaveAt?: number;
  auditStacks?: boolean;
  /** Whether the World provides a run encryption key. Default: true. */
  encrypted?: boolean;
  /** Which runtime's QuickJS entrypoint to drive. Default: spec 9. */
  spec?: 8 | 9;
  preload?: boolean;
}) {
  const encrypted = options.encrypted ?? true;
  const env = makeWorld(options.threshold, encrypted);
  setWorld(env.world);
  const { runWorkflowWithQuickJS } =
    options.spec === 8
      ? await import('./spec8/quickjs-entrypoint.js')
      : await import('../test-support/quickjs-host.js');
  let heldFrom: number | undefined;
  for (let invocation = 0; invocation < options.hooks + 5; invocation++) {
    if (invocation === options.holdSaveAt) env.holdNextSave();
    const through = env.log.length;
    const calls = vi.mocked(env.world.events.list).mock.calls;
    const before = calls.length;
    await runWorkflowWithQuickJS({
      workflowCode: hookWorkflow(options.hooks, options.auditStacks),
      workflowName,
      workflowRun: env.run,
      ...(options.preload && {
        preloadedEvents: env.log.slice(),
        preloadedEventsComplete: true,
        preloadedCursor: env.log.at(-1)?.eventId,
      }),
    });
    if (options.preload) {
      // Post-write reads may follow the setup cursor, but no read should
      // start at the older checkpoint and fetch the hook payload again.
      for (const [params] of calls.slice(before)) {
        expect(
          eventIdToSlot(params.pagination?.cursor ?? '')
        ).toBeGreaterThanOrEqual(through);
      }
    }
    if (invocation === options.holdSaveAt) {
      // This invocation's save is now blocked; later ones go through.
      await env.control.held;
      heldFrom = vi.mocked(waitUntil).mock.calls.length;
    } else if (heldFrom !== undefined) {
      await flushWaitUntil(heldFrom);
      // The held (older) save lands after this newer one.
      env.control.release?.();
      heldFrom = undefined;
      await flushWaitUntil();
    } else {
      await flushWaitUntil();
    }
    if (env.log.some((e) => e.eventType === 'run_completed')) break;
    const hook = env.log.findLast((e) => e.eventType === 'hook_created');
    env.append({
      eventType: 'hook_received',
      correlationId: hook?.correlationId,
      eventData: { payload: { n: 2 } },
    });
  }
  await flushWaitUntil();
  const completed = env.log.find((e) => e.eventType === 'run_completed');
  expect(completed).toBeDefined();
  const output = (completed as { eventData: { output: Uint8Array } }).eventData
    .output;
  const result = deserialize(
    encrypted
      ? ((await decrypt(
          output,
          await deriveRunPayloadKeys(rawKey)
        )) as Uint8Array)
      : output
  );
  return {
    result,
    // The log's shape: event types and correlation ids in order.
    shape: env.log.map((e) => `${e.eventType}:${e.correlationId ?? ''}`),
    saves: env.saves,
    restores: env.loads.filter(Boolean).length,
    snapshotsLeft: env.snapshots.size,
  };
}

describe('QuickJS snapshots across many generations', () => {
  beforeEach(async () => {
    const { __resetSnapshotLatchesForTests } = await import(
      './quickjs-delivery-shared.js'
    );
    __resetSnapshotLatchesForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    setWorld(undefined);
    vi.clearAllMocks();
  });

  // A snapshot holds the VM's copy of `process.env`, so a run without an
  // encryption key would store the handler's environment in plaintext.
  for (const spec of [8, 9] as const) {
    it(`never saves a snapshot for a run without an encryption key unless opted in (spec ${spec})`, async () => {
      const hooks = 4;
      vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '');
      const keyless = await runToCompletion({
        threshold: 1,
        hooks,
        encrypted: false,
        spec,
      });
      expect(keyless.result).toBe(2 * hooks);
      expect(keyless.saves).toHaveLength(0);
      expect(keyless.restores).toBe(0);

      vi.clearAllMocks();
      vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
      const optedIn = await runToCompletion({
        threshold: 1,
        hooks,
        encrypted: false,
        spec,
      });
      expect(optedIn.result).toBe(2 * hooks);
      expect(optedIn.saves.length).toBeGreaterThan(0);
      expect(optedIn.snapshotsLeft).toBe(0);
    });
  }

  it('enforces the event limit exactly and saves cursors that match their event counts', async () => {
    const { world, run, log, append, saves, loads } = makeWorld();
    const workflowCode = hookWorkflow(1000);
    setWorld(world);
    const { runWorkflowWithQuickJS } = await import(
      '../test-support/quickjs-host.js'
    );
    const maxEventsLimit = 40;

    let exceeded: unknown;
    for (let invocation = 0; invocation < 100; invocation++) {
      const logLength = log.length;
      try {
        await runWorkflowWithQuickJS({
          workflowCode,
          workflowName,
          workflowRun: run,
          maxEventsLimit,
        });
      } catch (err) {
        exceeded = err;
      }
      await flushWaitUntil();
      if (exceeded) {
        expect(exceeded).toBeInstanceOf(MaxEventsExceededError);
        // Only once the log really reached the limit.
        expect(logLength).toBeGreaterThanOrEqual(maxEventsLimit);
        break;
      }
      // Deliver the payload for the hook this invocation created.
      const hook = log.findLast((e) => e.eventType === 'hook_created');
      expect(hook).toBeDefined();
      append({
        eventType: 'hook_received',
        correlationId: hook?.correlationId,
        eventData: { payload: { n: 1 } },
      });
    }
    expect(exceeded).toBeDefined();

    // Snapshots were really used, not just written.
    expect(loads.filter(Boolean).length).toBeGreaterThan(5);
    expect(saves.length).toBeGreaterThan(5);
    // Every saved cursor covers exactly the events counted with it.
    for (const saved of saves) {
      expect(eventIdToSlot(saved.eventsCursor as string)).toBe(
        saved.eventCount
      );
    }
  });

  it('resumes spec 8 from the complete setup log without relisting the snapshot tail', async () => {
    const run = await runToCompletion({
      spec: 8,
      hooks: 6,
      threshold: 1,
      preload: true,
    });
    expect(run.result).toBe(12);
    expect(run.restores).toBeGreaterThan(3);
    for (const saved of run.saves) {
      expect(eventIdToSlot(saved.eventsCursor!)).toBe(saved.eventCount);
    }
  });

  it('writes the same log and result at any threshold, and cleans up', async () => {
    const hooks = 12;
    const baseline = await runToCompletion({ threshold: 0, hooks });
    expect(baseline.result).toBe(2 * hooks);
    expect(baseline.saves).toHaveLength(0);

    for (const threshold of [1, 3, 4, 1000]) {
      vi.clearAllMocks();
      const outcome = await runToCompletion({ threshold, hooks });
      expect(outcome.result, `threshold ${threshold}`).toBe(baseline.result);
      expect(outcome.shape, `threshold ${threshold}`).toEqual(baseline.shape);
      expect(outcome.snapshotsLeft, `threshold ${threshold}`).toBe(0);
      if (threshold === 1000) {
        expect(outcome.saves).toHaveLength(0);
      } else {
        expect(outcome.restores).toBeGreaterThan(0);
      }
      for (const saved of outcome.saves) {
        expect(eventIdToSlot(saved.eventsCursor as string)).toBe(
          saved.eventCount
        );
      }
    }
  });

  it('converges when an older snapshot lands after a newer one', async () => {
    const hooks = 10;
    const baseline = await runToCompletion({ threshold: 0, hooks });
    vi.clearAllMocks();
    const outcome = await runToCompletion({
      threshold: 1,
      hooks,
      holdSaveAt: 4,
    });
    // The held save really did land after a newer one.
    const counts = outcome.saves.map((saved) => saved.eventCount as number);
    expect(counts.some((count, i) => i > 0 && count < counts[i - 1])).toBe(
      true
    );
    expect(outcome.result).toBe(baseline.result);
    expect(outcome.shape).toEqual(baseline.shape);
    expect(outcome.snapshotsLeft).toBe(0);
  });
});

it.each([
  8, 9,
] as const)('saves and cold-restores authenticated compact checkpoints on spec %i', async (spec) => {
  const { loadCompactTestEngine } = await import(
    './quickjs-compact-test-engine.js'
  );
  const { setCompactQuickJSEngine } = await import('./quickjs-precompiled.js');
  const { runtimeLogger } = await import('../logger.js');
  const warn = vi.spyOn(runtimeLogger, 'warn');
  const engine = await loadCompactTestEngine();
  setCompactQuickJSEngine(engine);
  try {
    const run = await runToCompletion({
      threshold: 1,
      hooks: 4,
      auditStacks: true,
      spec,
    });
    const replay = await runToCompletion({
      threshold: 0,
      hooks: 4,
      auditStacks: true,
      spec,
    });
    expect(run.result).toEqual(replay.result);
    expect(run.shape).toEqual(replay.shape);
    expect(run.result).toMatchObject({
      total: 8,
      traces: expect.arrayContaining([
        {
          before: expect.stringContaining('workflow'),
          after: expect.stringContaining('workflow'),
        },
      ]),
    });
    expect(run.saves.length).toBeGreaterThan(0);
    expect(run.restores).toBeGreaterThan(0);
    expect(run.snapshotsLeft).toBe(0);
    expect(
      run.saves.every((saved) => saved.engineVersion === engine?.version)
    ).toBe(true);
    expect(
      warn.mock.calls.filter(
        ([message]) =>
          typeof message === 'string' &&
          /snapshot.*falling back|snapshot.*failed/i.test(message)
      )
    ).toEqual([]);
  } finally {
    setCompactQuickJSEngine(undefined);
    warn.mockRestore();
    setWorld(undefined);
  }
});

const compactPauseCases = [
  {
    kind: 'step',
    expression:
      'await globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//compact//probe")()',
    creation: 'step_created',
    wake: 'step_completed',
    wakeData: { result: serialize('step result') },
  },
  {
    kind: 'sleep',
    expression: 'await globalThis[Symbol.for("WORKFLOW_SLEEP")]("2000d")',
    creation: 'wait_created',
    wake: 'wait_completed',
  },
  {
    kind: 'queued rate limit',
    expression:
      'await globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")]({ key: "probe", limit: 1, period: "1s" })',
    creation: 'rate_created',
    wake: 'rate_acquired',
    wakeData: { key: 'probe', acquireAt: new Date('2099-01-01T00:00:00Z') },
  },
  {
    kind: 'attribute acknowledgement',
    expression:
      'await globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")]([{ key: "probe", value: "ok" }])',
    creation: 'attr_set',
    withhold: 'attr_set',
  },
] as const;

it.each(
  compactPauseCases
)('uses a persisted compact checkpoint across a $kind delivery', async (pause) => {
  const { loadCompactTestEngine } = await import(
    './quickjs-compact-test-engine.js'
  );
  const { setCompactQuickJSEngine } = await import('./quickjs-precompiled.js');
  const { runWorkflowWithQuickJS } = await import(
    '../test-support/quickjs-host.js'
  );
  const { __resetSnapshotLatchesForTests } = await import(
    './quickjs-delivery-shared.js'
  );
  const { runtimeLogger } = await import('../logger.js');
  const warn = vi.spyOn(runtimeLogger, 'warn');
  const engine = await loadCompactTestEngine();
  setCompactQuickJSEngine(engine);
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', '0');
  const workflowCode = `
      async function workflow() {
        const before = new Error("before");
        ${pause.expression};
        return { before: before.stack, after: new Error("after").stack };
      }
      globalThis.__private_workflows.set(${JSON.stringify(workflowName)}, workflow);
    `;

  async function run(threshold: number) {
    __resetSnapshotLatchesForTests();
    const env = makeWorld(threshold, true, {
      withhold: 'withhold' in pause ? pause.withhold : undefined,
      deferredRate: pause.creation === 'rate_created',
    });
    setWorld(env.world);
    const invoke = () =>
      runWorkflowWithQuickJS({
        workflowCode,
        workflowName,
        workflowRun: env.run,
        continueInNextDelivery: async () => {},
      });
    await invoke();
    await flushWaitUntil();
    const created = env.log.find((event) => event.eventType === pause.creation);
    expect(created).toBeDefined();
    expect(env.log.some((event) => event.eventType === 'run_completed')).toBe(
      false
    );
    if (threshold > 0) {
      expect(env.saves.at(-1)?.engineVersion).toBe(engine?.version);
      expect(env.snapshots.size).toBe(1);
    }
    env.reveal();
    if ('wake' in pause) {
      env.append({
        eventType: pause.wake,
        correlationId: created?.correlationId,
        ...('wakeData' in pause ? { eventData: pause.wakeData } : {}),
      });
    }
    await invoke();
    await flushWaitUntil();
    if (threshold > 0)
      expect(
        env.loads.some(
          (metadata) => metadata?.engineVersion === engine?.version
        )
      ).toBe(true);
    const completed = env.log.find(
      (event) => event.eventType === 'run_completed'
    );
    expect(completed).toBeDefined();
    const output = (completed as { eventData: { output: Uint8Array } })
      .eventData.output;
    const plain = await decrypt(output, await deriveRunPayloadKeys(rawKey));
    return {
      result: deserialize(plain as Uint8Array),
      log: env.log.map((event) => event.eventType),
    };
  }

  try {
    const restored = await run(1);
    const replay = await run(0);
    expect(restored).toEqual(replay);
    expect(restored.result).toMatchObject({
      before: expect.stringContaining('workflow'),
      after: expect.stringContaining('workflow'),
    });
    expect(
      warn.mock.calls.filter(
        ([message]) =>
          typeof message === 'string' &&
          /snapshot.*falling back|snapshot.*failed/i.test(message)
      )
    ).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    setCompactQuickJSEngine(undefined);
    warn.mockRestore();
    setWorld(undefined);
  }
});

it('keeps an actual webhook Request through a later persisted sleep', async () => {
  const { loadCompactTestEngine } = await import(
    './quickjs-compact-test-engine.js'
  );
  const { setCompactQuickJSEngine } = await import('./quickjs-precompiled.js');
  const { runWorkflowWithQuickJS } = await import(
    '../test-support/quickjs-host.js'
  );
  const { __resetSnapshotLatchesForTests } = await import(
    './quickjs-delivery-shared.js'
  );
  const { dehydrateStepReturnValue } = await import('../serialization.js');
  const { runtimeLogger } = await import('../logger.js');
  const warn = vi.spyOn(runtimeLogger, 'warn');
  const engine = await loadCompactTestEngine();
  const key = await deriveRunPayloadKeys(rawKey);
  const request = new Request('https://example.test/events?source=webhook', {
    method: 'POST',
    headers: [['x-request-id', 'network-delivery']],
  });
  // Use the same wire serialization as the production webhook receiver.
  const payload = await dehydrateStepReturnValue(request, runId, key, []);
  const workflowCode = `
      async function workflow() {
        const open = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
        const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
        const beforeHook = new Error("before webhook");
        const origin = performance.timeOrigin;
        const request = await open({ isWebhook: true, token: "compact-webhook" });
        request.headers.owner = request;
        const beforeSleep = new Error("before sleep");
        const startOfSleep = performance.now();
        await sleep("2000d");
        let cryptoError;
        try { await crypto.subtle.importKey("raw", new Uint8Array(16), "AES-GCM", false, ["encrypt"]); }
        catch (error) { cryptoError = { name: error.name, stack: error.stack }; }
        return {
          beforeHook: beforeHook.stack, beforeSleep: beforeSleep.stack,
          afterSleep: new Error("after sleep").stack,
          url: request.url, method: request.method, id: request.headers.get("x-request-id"),
          alias: request.headers.owner === request, requestJson: typeof request.json,
          cryptoError, origin, sameOrigin: origin === performance.timeOrigin,
          sleepElapsed: performance.now() - startOfSleep,
        };
      }
      globalThis.__private_workflows.set(${JSON.stringify(workflowName)}, workflow);
    `;

  async function run(threshold: number) {
    __resetSnapshotLatchesForTests();
    const env = makeWorld(threshold, true);
    setWorld(env.world);
    const invoke = async () => {
      await runWorkflowWithQuickJS({
        workflowCode,
        workflowName,
        workflowRun: env.run,
      });
      await flushWaitUntil();
    };
    await invoke();
    const hook = env.log.find((event) => event.eventType === 'hook_created');
    expect(hook).toBeDefined();
    if (threshold) expect(env.saves).toHaveLength(1);
    env.append({
      eventType: 'hook_received',
      correlationId: hook?.correlationId,
      eventData: { payload },
    });
    await invoke();
    const wait = env.log.find((event) => event.eventType === 'wait_created');
    expect(wait).toBeDefined();
    if (threshold) {
      expect(env.saves).toHaveLength(2);
      expect(
        env.saves.every((saved) => saved.engineVersion === engine?.version)
      ).toBe(true);
    }
    env.append({
      eventType: 'wait_completed',
      correlationId: wait?.correlationId,
    });
    await invoke();
    if (threshold) {
      expect(env.loads.filter(Boolean)).toHaveLength(2);
      expect(env.snapshots.size).toBe(0);
    }
    const completed = env.log.find(
      (event) => event.eventType === 'run_completed'
    );
    expect(completed).toBeDefined();
    const output = (completed as { eventData: { output: Uint8Array } })
      .eventData.output;
    const plaintext = await decrypt(output, key);
    return {
      result: deserialize(plaintext as Uint8Array),
      events: env.log.map((event) => event.eventType),
    };
  }

  setCompactQuickJSEngine(engine);
  try {
    const restored = await run(1);
    expect(restored).toEqual(await run(0));
    expect(restored.result).toMatchObject({
      beforeHook: expect.stringContaining('workflow'),
      beforeSleep: expect.stringContaining('workflow'),
      afterSleep: expect.stringContaining('workflow'),
      url: request.url,
      method: 'POST',
      id: 'network-delivery',
      alias: true,
      requestJson: 'function',
      sameOrigin: true,
      cryptoError: {
        name: 'WorkflowRuntimeError',
        stack: expect.stringContaining('workflow'),
      },
    });
    expect(
      warn.mock.calls.filter(
        ([message]) =>
          typeof message === 'string' &&
          /snapshot.*falling back|snapshot.*failed/i.test(message)
      )
    ).toEqual([]);
  } finally {
    setCompactQuickJSEngine(undefined);
    warn.mockRestore();
    setWorld(undefined);
  }
});

it('publishes the same terminal error and cause stacks after a cold compact restore', async () => {
  const { loadCompactTestEngine } = await import(
    './quickjs-compact-test-engine.js'
  );
  const { setCompactQuickJSEngine } = await import('./quickjs-precompiled.js');
  const { runWorkflowWithQuickJS } = await import(
    '../test-support/quickjs-host.js'
  );
  const { __resetSnapshotLatchesForTests } = await import(
    './quickjs-delivery-shared.js'
  );
  const { hydrateRunError } = await import('../serialization.js');
  const { runtimeLogger } = await import('../logger.js');
  const warn = vi.spyOn(runtimeLogger, 'warn');
  const engine = await loadCompactTestEngine();
  const key = await deriveRunPayloadKeys(rawKey);
  const workflowCode = `
      async function workflow() {
        const cause = new TypeError("before the pause");
        await globalThis[Symbol.for("WORKFLOW_SLEEP")]("2000d");
        throw new Error("after the pause", { cause });
      }
      globalThis.__private_workflows.set(${JSON.stringify(workflowName)}, workflow);
    `;

  async function run(threshold: number) {
    __resetSnapshotLatchesForTests();
    const env = makeWorld(threshold, true);
    setWorld(env.world);
    const deliver = async () => {
      await runWorkflowWithQuickJS({
        workflowCode,
        workflowName,
        workflowRun: env.run,
      });
      await flushWaitUntil();
    };
    await deliver();
    const wait = env.log.find((event) => event.eventType === 'wait_created');
    expect(wait).toBeDefined();
    if (threshold)
      expect(env.saves.at(-1)?.engineVersion).toBe(engine?.version);
    env.append({
      eventType: 'wait_completed',
      correlationId: wait?.correlationId,
    });
    await deliver();
    if (threshold) {
      expect(env.loads.filter(Boolean)).toHaveLength(1);
      expect(env.snapshots.size).toBe(0);
    }
    const failed = env.log.find((event) => event.eventType === 'run_failed');
    expect(failed).toBeDefined();
    const data = (
      failed as { eventData: { error: Uint8Array; errorCode: string } }
    ).eventData;
    const error = (await hydrateRunError(data.error, runId, key)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.cause).toBeInstanceOf(TypeError);
    const cause = error.cause as TypeError;
    return {
      errorCode: data.errorCode,
      name: error.name,
      message: error.message,
      stack: error.stack,
      cause: { name: cause.name, message: cause.message, stack: cause.stack },
    };
  }

  setCompactQuickJSEngine(engine);
  try {
    const restored = await run(1);
    expect(restored).toEqual(await run(0));
    expect(restored).toMatchObject({
      name: 'Error',
      message: 'after the pause',
      stack: expect.stringContaining('workflow'),
      cause: {
        name: 'TypeError',
        message: 'before the pause',
        stack: expect.stringContaining('workflow'),
      },
    });
    expect(
      warn.mock.calls.filter(
        ([message]) =>
          typeof message === 'string' &&
          /snapshot.*falling back|snapshot.*failed/i.test(message)
      )
    ).toEqual([]);
  } finally {
    setCompactQuickJSEngine(undefined);
    warn.mockRestore();
    setWorld(undefined);
  }
});

const deliveryBenchmark = process.env.WORKFLOW_QUICKJS_DELIVERY_BENCHMARK;
it.skipIf(!deliveryBenchmark)(
  'measures QuickJS delivery tradeoffs',
  async () => {
    const { loadCompactTestEngine } = await import(
      './quickjs-compact-test-engine.js'
    );
    const { setCompactQuickJSEngine } = await import(
      './quickjs-precompiled.js'
    );
    const { runWorkflowWithQuickJS } = await import(
      '../test-support/quickjs-host.js'
    );
    const { __resetSnapshotLatchesForTests } = await import(
      './quickjs-delivery-shared.js'
    );
    const codec = await import('./quickjs-snapshot-codec.js');
    const vmRuntime = await import('./quickjs-runtime.js');
    const compactCodec = await import('./quickjs-compact-checkpoint.js');
    const { openSnapshot, sealSnapshot } = codec;
    const { startQuickJSWorkflow } = vmRuntime;
    const { prepareCompactCheckpoint } = compactCodec;
    let phase: Record<string, number> | undefined;
    function add(name: string, start: number) {
      if (phase) phase[name] = (phase[name] ?? 0) + performance.now() - start;
    }
    const openSpy = vi
      .spyOn(codec, 'openSnapshot')
      .mockImplementation(async (...args) => {
        const start = performance.now();
        try {
          return await openSnapshot(...args);
        } finally {
          add('openMs', start);
        }
      });
    const sealSpy = vi
      .spyOn(codec, 'sealSnapshot')
      .mockImplementation(async (...args) => {
        const start = performance.now();
        try {
          return await sealSnapshot(...args);
        } finally {
          add('sealMs', start);
        }
      });
    const runtimeSpy = vi
      .spyOn(vmRuntime, 'startQuickJSWorkflow')
      .mockImplementation(async (...args) => {
        const start = performance.now();
        const session = await startQuickJSWorkflow(...args);
        add('vmAndEventsMs', start);
        const snapshot = session.snapshot;
        session.snapshot = () => {
          const at = performance.now();
          try {
            return snapshot.call(session);
          } finally {
            add('captureMs', at);
          }
        };
        return session;
      });
    const compactSpy = vi
      .spyOn(compactCodec, 'prepareCompactCheckpoint')
      .mockImplementation((...args) => {
        const start = performance.now();
        const codec = prepareCompactCheckpoint(...args);
        add('prepareCompactMs', start);
        return {
          ...codec,
          seal() {
            const at = performance.now();
            try {
              codec.seal();
            } finally {
              add('sealRealmMs', at);
            }
          },
          restore(...args) {
            const at = performance.now();
            try {
              codec.restore(...args);
            } finally {
              add('restoreGraphMs', at);
            }
          },
        };
      });
    const { runtimeLogger } = await import('../logger.js');
    const engine = await loadCompactTestEngine();
    expect(engine).toBeDefined();
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const key = await deriveRunPayloadKeys(rawKey);
    const modes = ['replay', 'heap', 'compact'] as const;
    type Mode = (typeof modes)[number];
    const scenarios = [
      { name: 'short', hooks: 6, work: 0, bytes: 0 },
      { name: 'long-idle', hooks: 48, work: 0, bytes: 0 },
      { name: 'compute', hooks: 48, work: 20_000, bytes: 0 },
      { name: 'retained', hooks: 24, work: 0, bytes: 128 * 1024 },
      { name: 'corrupt', hooks: 12, work: 0, bytes: 0 },
    ];
    const rows = [];
    const coldWorker = process.env.WORKFLOW_QUICKJS_COLD_BENCHMARK
      ? fileURLToPath(
          new URL(
            '../../../../../scripts/quickjs-cold-wake.mjs',
            import.meta.url
          )
        )
      : undefined;
    const scratch = coldWorker
      ? await mkdtemp(join(tmpdir(), 'workflow-cold-wake-'))
      : undefined;
    const exec = promisify(execFile);
    try {
      for (const scenario of scenarios) {
        let control: unknown;
        for (let repetition = 0; repetition < 3; repetition++) {
          for (const mode of modes
            .slice(repetition)
            .concat(modes.slice(0, repetition))) {
            const compact = mode === 'compact';
            setCompactQuickJSEngine(compact ? engine : undefined);
            __resetSnapshotLatchesForTests();
            const env = makeWorld(mode === 'replay' ? 0 : 1, true);
            setWorld(env.world);
            const workflowCode = `
              async function workflow() {
                const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
                const payload = new Uint8Array(${scenario.bytes});
                let state = 1;
                for (let i = 0; i < payload.length; i++) {
                  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                  payload[i] = state >>> 24;
                }
                let checksum = 0;
                for (let i = 0; i < ${scenario.hooks}; i++) {
                  const reply = await createHook({ token: "bench-" + i });
                  for (let j = 0; j < ${scenario.work}; j++)
                    checksum = (Math.imul(checksum ^ j, 31) + reply.n) >>> 0;
                  checksum += reply.n + (payload[i] || 0);
                }
                return { checksum, length: payload.length };
              }
              globalThis.__private_workflows.set(${JSON.stringify(workflowName)}, workflow);
            `;
            const samples = [];
            let coldFixture: Uint8Array | undefined;
            for (let wake = 0; wake <= scenario.hooks; wake++) {
              const waits = vi.mocked(waitUntil).mock.calls.length;
              const priorWarnings = warn.mock.calls.length;
              const priorSaves = env.saves.length;
              const priorLoads = env.loads.length;
              const priorRows = env.pageRows.length;
              const previous = env.snapshots.get(runId);
              if (coldWorker && wake === scenario.hooks)
                coldFixture = writeFixture({
                  mode,
                  log: env.log,
                  run: env.run,
                  workflowCode,
                  rawKey,
                  snapshot: previous,
                });
              if (scenario.name === 'corrupt' && wake === 4 && previous) {
                const damaged = previous.data.slice();
                damaged[damaged.length - 1] ^= 1;
                env.snapshots.set(runId, { ...previous, data: damaged });
              }

              phase = {};
              const start = performance.now();
              await runWorkflowWithQuickJS({
                workflowCode,
                workflowName,
                workflowRun: env.run,
              });
              const handlerMs = performance.now() - start;
              // The runtime registers waitUntil via a dynamic import.
              await flushWaitUntil(waits);
              const settledMs = performance.now() - start;
              const phases = phase;
              phase = undefined;
              const fallback = warn.mock.calls
                .slice(priorWarnings)
                .some(
                  ([message]) =>
                    typeof message === 'string' &&
                    /snapshot.*falling back|snapshot.*failed/i.test(message)
                );
              const loaded = env.loads.slice(priorLoads).some(Boolean);
              const saved = env.snapshots.get(runId);
              const rawBytes =
                env.saves.length > priorSaves && saved
                  ? (
                      await openSnapshot({
                        runId,
                        stored: saved.data,
                        metadata: saved.metadata,
                        encryptionKey: key,
                      })
                    ).byteLength
                  : 0;
              samples.push({
                wake,
                handlerMs,
                settledMs,
                phases,
                loaded,
                fallback,
                rawBytes,
                rowsRead: env.pageRows
                  .slice(priorRows)
                  .reduce((sum, value) => sum + value, 0),
                storedBytes: env.storedBytes
                  .slice(priorSaves)
                  .reduce((sum, value) => sum + value, 0),
              });
              if (wake < scenario.hooks) {
                const hook = env.log.findLast(
                  (event) => event.eventType === 'hook_created'
                );
                expect(hook).toBeDefined();
                env.append({
                  eventType: 'hook_received',
                  correlationId: hook?.correlationId,
                  eventData: { payload: { n: wake + 1 } },
                });
              }
            }
            const completed = env.log.find(
              (event) => event.eventType === 'run_completed'
            );
            expect(completed).toBeDefined();
            const output = (completed as { eventData: { output: Uint8Array } })
              .eventData.output;
            const result = deserialize(
              (await decrypt(output, key)) as Uint8Array
            );
            const shape = env.log.map((event) => [
              event.eventType,
              event.correlationId,
            ]);
            const comparison = { result, shape };
            if (!control) control = comparison;
            else expect(comparison).toEqual(control);
            expect(env.snapshots.size).toBe(0);
            if (mode !== 'replay') {
              expect(
                samples.filter((sample) => sample.loaded && !sample.fallback)
                  .length
              ).toBeGreaterThan(0);
              expect(samples.filter((sample) => sample.fallback)).toHaveLength(
                scenario.name === 'corrupt' ? 1 : 0
              );
            }
            let cold: Record<string, unknown> | undefined;
            if (coldWorker && coldFixture && scratch) {
              const path = join(scratch, 'delivery.v8');
              await writeFile(path, coldFixture);
              const start = performance.now();
              const child = await exec(process.execPath, [coldWorker, path]);
              const parentMs = performance.now() - start;
              const row = child.stdout
                .split('\n')
                .find((line) => line.startsWith('COLD_WAKE '));
              if (!row) throw new Error('Cold worker emitted no measurement');
              cold = {
                ...JSON.parse(row.slice('COLD_WAKE '.length)),
                parentMs,
              };
              expect(cold.result).toEqual(result);
              if (mode !== 'replay')
                expect(cold.loadedBytes).toBeGreaterThan(0);
            }
            rows.push({
              scenario,
              repetition,
              mode: mode as Mode,
              samples,
              cold,
            });
            await writeFile(deliveryBenchmark!, JSON.stringify(rows, null, 2));
          }
        }
      }
    } finally {
      setCompactQuickJSEngine(undefined);
      warn.mockRestore();
      setWorld(undefined);
      openSpy.mockRestore();
      sealSpy.mockRestore();
      runtimeSpy.mockRestore();
      compactSpy.mockRestore();
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  },
  240_000
);

it
  .skipIf(process.env.WORKFLOW_QUICKJS_RECOVERY_BENCHMARK !== '1')
  .each(['heap', 'compact'] as const)(
  'measures QuickJS delivery tradeoffs after a duplicate wake and failed snapshot write (%s)',
  async (mode) => {
    const { loadCompactTestEngine } = await import(
      './quickjs-compact-test-engine.js'
    );
    const { setCompactQuickJSEngine } = await import(
      './quickjs-precompiled.js'
    );
    const { runWorkflowWithQuickJS } = await import(
      '../test-support/quickjs-host.js'
    );
    const { __resetSnapshotLatchesForTests } = await import(
      './quickjs-delivery-shared.js'
    );
    const { runtimeLogger } = await import('../logger.js');
    const engine = await loadCompactTestEngine();
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const key = await deriveRunPayloadKeys(rawKey);
    __resetSnapshotLatchesForTests();
    const env = makeWorld(1, true);
    const workflowCode = hookWorkflow(3);
    const snapshots = env.world.experimental_snapshots!;
    const save = snapshots.save;
    let failNext = false;
    let failed = 0;
    snapshots.save = async (...args) => {
      if (failNext) {
        failNext = false;
        failed++;
        throw new Error('fixture snapshot store unavailable');
      }
      return save(...args);
    };
    setCompactQuickJSEngine(mode === 'compact' ? engine : undefined);
    setWorld(env.world);
    const samples = [];
    async function deliver(kind: string) {
      const waits = vi.mocked(waitUntil).mock.calls.length;
      const at = performance.now();
      await runWorkflowWithQuickJS({
        workflowCode,
        workflowName,
        workflowRun: env.run,
      });
      const handlerMs = performance.now() - at;
      await flushWaitUntil(waits);
      samples.push({ kind, handlerMs });
    }
    function receive(value: number) {
      const hook = env.log.findLast(
        (event) => event.eventType === 'hook_created'
      );
      expect(hook).toBeDefined();
      env.append({
        eventType: 'hook_received',
        correlationId: hook?.correlationId,
        eventData: { payload: { n: value } },
      });
    }
    try {
      await deliver('initial');
      expect(env.snapshots.size).toBe(1);
      const beforeDuplicate = env.log.map((event) => event.eventId);
      await deliver('duplicate');
      expect(env.log.map((event) => event.eventId)).toEqual(beforeDuplicate);
      receive(1);
      failNext = true;
      await deliver('write-failed');
      expect(failed).toBe(1);
      receive(2);
      await deliver('recover-older');
      receive(3);
      await deliver('finish');
      expect(
        env.log.filter((event) => event.eventType === 'hook_created')
      ).toHaveLength(3);
      const completed = env.log.find(
        (event) => event.eventType === 'run_completed'
      );
      expect(completed).toBeDefined();
      const output = (completed as { eventData: { output: Uint8Array } })
        .eventData.output;
      expect(deserialize((await decrypt(output, key)) as Uint8Array)).toBe(6);
      expect(env.snapshots.size).toBe(0);
      console.log(
        'QUICKJS_RECOVERY ' + JSON.stringify({ mode, failed, samples })
      );
    } finally {
      setCompactQuickJSEngine(undefined);
      warn.mockRestore();
      setWorld(undefined);
    }
  },
  40_000
);
