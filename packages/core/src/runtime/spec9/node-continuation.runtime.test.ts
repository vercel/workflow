import { readFile } from 'node:fs/promises';
import { runInContext } from 'node:vm';
import {
  type SnapshotMetadata,
  SPEC_VERSION_RATE_LIMITS,
  type World,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { afterEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { ReplayPayloadCache } from '../../replay-payload-cache.js';
import * as compression from '../../serialization/compression.js';
import { deriveRunPayloadKeys } from '../../serialization/encryption.js';
import {
  dehydrateStepReturnValue,
  hydrateWorkflowReturnValue,
} from '../../serialization.js';
import {
  creationsOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { createContext } from '../../vm/index.js';
import * as workflowRuntime from '../../workflow.js';
import * as continuationRuntime from '../node-continuation.js';
import {
  decodeContinuationFrame,
  dispatchPlannedEffects,
  encodeContinuationFrame,
  nodeContinuationStore,
} from '../node-continuation.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const stepName = 'continuation_probe';
const step = `globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(stepName)})`;
let calls = 0;
registerStepFunction(stepName, async (value: number) => {
  calls++;
  return value + 1;
});

// The companion follows the contract emitted by the source transform. The
// stock function remains in the bundle for the ordinary Node replay path.
const code = `
  const step = ${step};
  async function workflow(count) {
    let index = 0;
    let total = 0;
    while (index < count) {
      console.debug('continuation.probe.work');
      total += await step(index++);
    }
    return total;
  }
  workflow[Symbol.for('workflow.experimental.nodeContinuation')] = {
    start: count => ({count}),
    stepIds: {probe: ${JSON.stringify(stepName)}},
    states: [
      {run: ({count}) => ({kind:'continue',pc:1,locals:{count,index:0,total:0}})},
      {run: locals => {
        const {count,index,total} = locals;
        if (index === count) return {kind:'completed',value:total};
        console.debug('continuation.probe.work');
        return {kind:'suspended',pc:2,step:'probe',args:[index],locals};
      }},
      {run: ({count,index,total}, result) => {
        if (!result.ok) throw result.error;
        return {kind:'continue',pc:1,locals:{count,index:index+1,total:total+result.value}};
      }},
    ],
  };
  ${registerWorkflow()}
`;

function storage() {
  let saved: { data: Uint8Array; metadata: SnapshotMetadata } | null = null;
  const sizes: number[] = [];
  const snapshots: NonNullable<World['experimental_snapshots']> = {
    async load() {
      return saved;
    },
    async save(_runId, data, metadata) {
      sizes.push(data.byteLength);
      saved = { data, metadata };
    },
    async delete() {
      saved = null;
    },
  };
  return {
    snapshots,
    sizes,
    corrupt: () => {
      if (saved) saved.data = Uint8Array.of(0);
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('round-trips checkpoint graphs into the Vercel VM realm', () => {
  const { context, globalThis: realm } = createContext({
    seed: 'checkpoint-test',
    fixedTimestamp: 0,
  });
  const original = runInContext(
    `(() => {
    const record = { missing: undefined, amount: 10n };
    record.self = record;
    const date = new Date('2026-01-01T00:00:00Z');
    const map = new Map([[record, date]]);
    record.collections = new Set([date, map]);
    map.set(map, record);
    const regex = /abc/g;
    regex.lastIndex = 2;
    record.metadata = Object.freeze(Object.defineProperty(Object.create(null), 'value', {
      value: regex, enumerable: false,
    }));
    return {pc: 1, step: 'work', locals: {record}, args: [record, , undefined]};
  })()`,
    context
  );
  const hostValue = { same: original.locals.record };
  original.locals.hostValue = hostValue;
  const encoded = encodeContinuationFrame(original, realm);
  expect(encoded).toBeDefined();
  if (!encoded) throw new Error('Missing saved frame');
  const restored = decodeContinuationFrame(encoded, realm);
  const record = restored.locals.record as {
    self: unknown;
    missing: undefined;
    amount: bigint;
    collections: Set<Date | Map<unknown, unknown>>;
    metadata: { value: RegExp };
  };
  expect(record.self).toBe(record);
  expect(restored.args[0]).toBe(record);
  expect(1 in restored.args).toBe(false);
  expect(2 in restored.args).toBe(true);
  expect(record.amount).toBe(10n);
  expect(Object.getPrototypeOf(record)).toBe(realm.Object.prototype);
  expect(Object.getPrototypeOf(restored.args)).toBe(realm.Array.prototype);
  const [date, map] = record.collections;
  expect(record.collections).toBeInstanceOf(realm.Set);
  expect(date).toBeInstanceOf(realm.Date);
  expect((date as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z');
  expect(map).toBeInstanceOf(realm.Map);
  expect((map as Map<unknown, unknown>).get(record)).toBe(date);
  expect((map as Map<unknown, unknown>).get(map)).toBe(record);
  expect(Object.getPrototypeOf(restored.locals.hostValue)).toBe(
    Object.prototype
  );
  expect(restored.locals.hostValue).toEqual({ same: record });
  expect(Object.getPrototypeOf(record.metadata)).toBeNull();
  expect(Object.isFrozen(record.metadata)).toBe(true);
  expect(Object.keys(record.metadata)).toEqual([]);
  expect(record.metadata.value).toBeInstanceOf(realm.RegExp);
  expect(record.metadata.value.lastIndex).toBe(2);
});

it('rejects accessors and proxies without executing guest code', () => {
  const { context, globalThis: realm } = createContext({
    seed: 'checkpoint-validation',
    fixedTimestamp: 0,
  });
  const frames = runInContext(
    `(() => {
    const execute = () => { throw new Error('unexpected guest execution'); };
    const makeFrame = data => ({ pc: 1, step: 'work', locals: { data }, args: [] });
    return [
      makeFrame({ get value() { return execute(); } }),
      makeFrame(new Map([[new Proxy({}, { getPrototypeOf: execute }), 1]])),
    ];
  })()`,
    context
  );
  for (const frame of frames) {
    expect(encodeContinuationFrame(frame, realm)).toBeUndefined();
  }
});

it('dispatches mapped effects in source order and snapshots arguments at each call', async () => {
  const { context, globalThis: realm } = createContext({
    seed: 'plan-test',
    fixedTimestamp: 0,
  });
  const plan = runInContext(
    `({
    kind: 'parallel-plan', pc: 1, locals: {}, step: 'Promise.all', parallel: 'all',
    plan(dispatch) {
      const record = { count: 0 };
      return [1, 2].map(count => {
        record.count = count;
        return dispatch('work', [record]);
      });
    }
  })`,
    context
  );
  const fired: unknown[] = [];
  const program = {
    start: () => ({}),
    states: [],
    stepIds: { work: stepName },
  };
  const invoke = (name: string, args: unknown[]) => {
    expect(name).toBe(stepName);
    const value = (args[0] as { count: number }).count;
    fired.push(value);
    return Promise.resolve(value);
  };
  const result = dispatchPlannedEffects(program, plan, invoke, realm);
  expect(await result.wait).toEqual([1, 2]);
  expect(fired).toEqual([1, 2]);
  expect(result.frame?.args).toEqual([
    { step: 'work', args: [{ count: 1 }] },
    { step: 'work', args: [{ count: 2 }] },
  ]);

  const failure = new Error('mapper failed');
  const throws = {
    ...plan,
    plan(dispatch: (step: string, args: unknown[]) => Promise<unknown>) {
      dispatch('work', runInContext('[{count: 3}]', context));
      throw failure;
    },
  };
  expect(() => dispatchPlannedEffects(program, throws, invoke, realm)).toThrow(
    failure
  );
  expect(fired).toEqual([1, 2, 3]);
});

it.each([
  false,
  true,
])('uses the real step dispatcher and event log with continuations=%s', async (enabled) => {
  calls = 0;
  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  const { world, runId } = await setupOrchestratorRun(code, [5]);
  const { snapshots, sizes } = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
  await world.runUntilIdle(200);
  expect(await runResult(world)).toEqual(15);
  expect(calls).toEqual(5);
  expect(creationsOf(world)).toHaveLength(5);
  expect(eventsOf(world, 'step_completed')).toHaveLength(5);
  expect(eventsOf(world, 'run_completed')).toHaveLength(1);
  expect(await snapshots.load(runId)).toBeNull();
  const segments = debug.mock.calls.filter(
    ([message]) => message === 'continuation.probe.work'
  ).length;
  if (enabled) {
    expect(sizes.length).toBeGreaterThan(0);
    expect(segments).toEqual(5);
  } else {
    expect(sizes).toHaveLength(0);
    expect(segments).toBeGreaterThan(5);
  }
});

it('falls back to the event log when persisted continuation bytes are corrupt', async () => {
  calls = 0;
  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  const { world, start } = await setupOrchestratorRun(code, [5]);
  const { snapshots, sizes, corrupt } = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
  await world.deliver(start);
  expect(sizes).toHaveLength(1);
  corrupt();
  await world.runUntilIdle(200);
  expect(await runResult(world)).toEqual(15);
  expect(calls).toEqual(5);
  expect(eventsOf(world, 'step_completed')).toHaveLength(5);
  expect(sizes).toHaveLength(5);
});

it('restores a parallel step group through the stock queue', async () => {
  calls = 0;
  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  const source = `
    const step = ${step};
    async function workflow() {
      return await Promise.all([step(3), step(7)]);
    }
    workflow[Symbol.for('workflow.experimental.nodeContinuation')] = {
      start: () => ({}),
      stepIds: {probe: ${JSON.stringify(stepName)}},
      states: [
        {run: () => ({kind:'suspended',pc:1,step:'Promise.all',parallel:'all',args:[
          {step:'probe',args:[3]}, {step:'probe',args:[7]}
        ],locals:{}})},
        {run: (_, reply) => { if (!reply.ok) throw reply.error; return {kind:'completed',value:reply.value}; }},
      ]
    };
    ${registerWorkflow()}
  `;
  const { world, start } = await setupOrchestratorRun(source, []);
  const { snapshots, sizes } = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
  await world.deliver(start);
  expect(sizes).toHaveLength(1);
  await world.runUntilIdle(200);
  expect(await runResult(world)).toEqual([4, 8]);
  expect(calls).toBe(2);
  expect(eventsOf(world, 'step_completed')).toHaveLength(2);
});

it('restores a durable sleep and a one-shot hook through ordinary Vercel delivery', async () => {
  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
  const now = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
  const token = 'continuation-runtime-test-hook';
  const source = `
    const sleep = globalThis[Symbol.for('WORKFLOW_SLEEP')];
    const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')];
    async function workflow(token) {
      await sleep(1000);
      return (await hook({token})).value;
    }
    workflow[Symbol.for('workflow.experimental.nodeContinuation')] = {
      start: token => ({token}), stepIds: {},
      states: [
        {run: locals => ({kind:'suspended',pc:1,step:'@workflow/sleep',args:[1000],locals})},
        {run: ({token}, reply) => {
          if (!reply.ok) throw reply.error;
          return {kind:'suspended',pc:2,step:'@workflow/hook',args:[{token}],locals:{}};
        }},
        {run: (_, reply) => { if (!reply.ok) throw reply.error; return {kind:'completed',value:reply.value.value}; }},
      ]
    };
    ${registerWorkflow()}
  `;
  const { world, start, runId } = await setupOrchestratorRun(source, [token]);
  const { snapshots, sizes } = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
  await world.deliver(start);
  expect(sizes).toHaveLength(1);
  expect(eventsOf(world, 'wait_created')).toHaveLength(1);
  offset = 2_000;
  await world.runUntilIdle(200);
  expect(sizes).toHaveLength(2);
  expect(eventsOf(world, 'wait_completed')).toHaveLength(1);
  expect(eventsOf(world, 'hook_created')).toHaveLength(1);
  const hookId = eventsOf(world, 'hook_created')[0].correlationId;
  world.appendOutOfBand({
    eventType: 'hook_received',
    correlationId: hookId,
    eventData: {
      payload: await dehydrateStepReturnValue(
        { value: 'approved' },
        runId,
        undefined
      ),
    },
  });
  world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
  await world.runUntilIdle(200);
  expect(await runResult(world)).toBe('approved');
  expect(eventsOf(world, 'hook_received')).toHaveLength(1);
});

it('restores the shared deterministic random stream and operation IDs', async () => {
  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  const randomCode = code
    .replace('const step =', 'const moduleDraw = Math.random(); const step =')
    .replaceAll(
      "console.debug('continuation.probe.work');",
      "console.debug('continuation.probe.work', moduleDraw, Math.random());"
    );
  const { world, runId } = await setupOrchestratorRun(randomCode, [4]);
  const { snapshots, sizes } = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
  await world.runUntilIdle(200);
  expect(await runResult(world)).toBe(10);
  expect(sizes).toHaveLength(4);

  const seed = `${runId}:workflow:dpl_test`;
  const startedAt = eventsOf(world, 'run_started')[0].createdAt;
  const { globalThis: guest } = createContext({
    seed,
    fixedTimestamp: +startedAt,
  });
  const random = guest.Math.random;
  const ulid = monotonicFactory(random);
  const moduleDraw = random();
  const expected = Array.from({ length: 4 }, () => {
    const value = random();
    ulid(+startedAt);
    return [moduleDraw, value];
  });
  expect(
    debug.mock.calls
      .filter(([message]) => message === 'continuation.probe.work')
      .map(([, ...draws]) => draws)
  ).toEqual(expected);
});

const benchmark = process.env.WORKFLOW_CONTINUATION_BENCHMARK_BUNDLE;
it.skipIf(!benchmark)(
  'compares the actual Node runtime with a Vercel-compiled companion',
  async () => {
    if (!benchmark) throw new Error('Missing benchmark bundle');
    const { workflow, steps } = JSON.parse(await readFile(benchmark, 'utf8'));
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

    for (const [count, work] of [
      [30, 0],
      [100, 0],
      [100, 2_000],
    ]) {
      const runs = [];
      const elapsed = new Map<boolean, number[]>();
      for (const enabled of [false, true, true, false]) {
        vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
        const { world } = await setupOrchestratorRun(workflow, [count, work]);
        const { snapshots, sizes } = storage();
        setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
        const start = performance.now();
        await world.runUntilIdle(6 * count + 50);
        const times = elapsed.get(enabled) ?? [];
        times.push(performance.now() - start);
        elapsed.set(enabled, times);
        if (enabled) expect(sizes.length).toBeGreaterThan(0);
        expect(eventsOf(world, 'step_completed')).toHaveLength(count);
        runs.push({
          result: await runResult(world),
          eventTypes: world.events.map((event) => event.eventType),
          sizes,
        });
      }
      for (const run of runs) {
        expect(run.result).toEqual(runs[0].result);
        expect(run.eventTypes).toEqual(runs[0].eventTypes);
      }
      console.log(
        JSON.stringify({
          count,
          work,
          replayMs: elapsed.get(false),
          continuationMs: elapsed.get(true),
          eventCount: runs[0].eventTypes.length,
          checkpointWrites: runs[1].sizes.length,
          maxStoredBytes: Math.max(...runs[1].sizes),
        })
      );
    }
  },
  120_000
);

const effectsBundle = process.env.WORKFLOW_CONTINUATION_EFFECTS_BUNDLE;
it.skipIf(!effectsBundle)(
  'runs the Oxc TypeScript fixture through the ordinary Vercel queue',
  async () => {
    if (!effectsBundle) throw new Error('Missing effects bundle');
    const { workflow, steps } = JSON.parse(
      await readFile(effectsBundle, 'utf8')
    );
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    const clock = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock() + offset);

    let eventTypes: string[] | undefined;
    for (const enabled of [false, true]) {
      vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
      const token = `oxc-continuation-effects-${enabled}`;
      const { world, runId } = await setupOrchestratorRun(workflow, [3, token]);
      const { snapshots, sizes } = storage();
      setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
      for (let i = 0; !eventsOf(world, 'wait_created').length && i < 30; i++) {
        const next = world.held[0];
        if (!next) throw new Error('Workflow failed to create its wait');
        await world.deliver(next);
      }
      expect(eventsOf(world, 'wait_created')).toHaveLength(1);
      offset += 2_000;
      await world.runUntilIdle(200);
      const hook = eventsOf(world, 'hook_created')[0];
      expect(hook?.correlationId).toBeDefined();
      world.appendOutOfBand({
        eventType: 'hook_received',
        correlationId: hook.correlationId,
        eventData: {
          payload: await dehydrateStepReturnValue(
            { bump: 7 },
            runId,
            undefined
          ),
        },
      });
      world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
      await world.runUntilIdle(200);

      expect(await runResult(world)).toBe(22);
      expect(eventsOf(world, 'step_completed')).toHaveLength(3);
      if (enabled) expect(sizes.length).toBeGreaterThanOrEqual(3);
      else expect(sizes).toHaveLength(0);
      const current = world.events.map((event) => event.eventType);
      if (eventTypes) expect(current).toEqual(eventTypes);
      eventTypes = current;
    }
  },
  20_000
);

const iteratorBundle = process.env.WORKFLOW_CONTINUATION_ITERATOR_BUNDLE;
it.skipIf(!iteratorBundle).each([false, true])(
  'reattaches an iterator hook and keeps its event history (batched: %s)',
  async (batched) => {
    if (!iteratorBundle) throw new Error('Missing iterator bundle');
    const { workflow, steps } = JSON.parse(
      await readFile(iteratorBundle, 'utf8')
    );
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    let expectedEvents: string[] | undefined;
    for (const enabled of [false, true]) {
      vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
      const { world, runId } = await setupOrchestratorRun(workflow, [
        batched ? undefined : `iterator-test-${enabled}`,
        true,
      ]);
      const { snapshots, sizes } = storage();
      const runtimeWorld = {
        ...world.asWorld(),
        experimental_snapshots: snapshots,
      };
      setWorld(runtimeWorld);
      debug.mockClear();
      await world.runUntilIdle(200);
      const hookId = eventsOf(world, 'hook_created')[0]?.correlationId;
      if (!hookId) throw new Error('Hook was not created');
      const first = { values: [1, 2, 3] };
      const second = { values: [4] };
      const appendPayload = async (resumeId: string, payload: unknown) => {
        world.appendOutOfBand({
          eventType: 'hook_received',
          correlationId: hookId,
          resumeId,
          eventData: {
            payload: await dehydrateStepReturnValue(payload, runId, undefined),
          },
        });
      };
      for (const [resumeId, payload] of [
        ['iterator-first', first],
        ['iterator-first', first],
        ['iterator-second', second],
        ...(!batched ? [['iterator-done', { done: true }] as const] : []),
      ] as const) {
        await appendPayload(resumeId, payload);
        if (!batched) {
          world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
          await world.runUntilIdle(200);
        }
      }
      if (batched) {
        await world.deliver(
          world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() })
        );
        if (enabled) {
          const checkpoint = await nodeContinuationStore(
            runtimeWorld,
            runId,
            undefined
          )?.load();
          if (!checkpoint) throw new Error('Missing buffered-hook checkpoint');
          const included = world.events.slice(0, checkpoint.prefixLength);
          expect(
            included.filter((event) => event.eventType === 'hook_received')
          ).toHaveLength(3);
          expect(checkpoint.liveHooks?.[0]?.deliveries).toBe(1);
        }
        // An ID carried by an unread prefix payload must also suppress a
        // duplicate in the suffix, before the terminal payload is claimed.
        await appendPayload('iterator-second', second);
        await appendPayload('iterator-done', { done: true });
        await world.runUntilIdle(200);
      }
      expect(await runResult(world)).toBe(40);
      expect(eventsOf(world, 'hook_created')).toHaveLength(1);
      expect(eventsOf(world, 'hook_received')).toHaveLength(batched ? 5 : 4);
      expect(eventsOf(world, 'step_completed')).toHaveLength(4);
      const current = world.events.map((event) => event.eventType);
      if (expectedEvents) expect(current).toEqual(expectedEvents);
      expectedEvents = current;
      const executions = debug.mock.calls.filter(
        ([message]) => message === 'iterator-test-batch'
      ).length;
      if (enabled) {
        expect(sizes.length).toBeGreaterThanOrEqual(batched ? 2 : 3);
        expect(executions).toBe(2);
      } else {
        expect(sizes).toHaveLength(0);
        expect(executions).toBeGreaterThan(2);
      }
    }
  },
  20_000
);

const reconciliationBundle =
  process.env.WORKFLOW_CONTINUATION_RECONCILIATION_BUNDLE;
it.skipIf(!reconciliationBundle || !iteratorBundle)(
  'benchmarks invoice reconciliation and approval batches through cold deliveries',
  async () => {
    if (!reconciliationBundle || !iteratorBundle)
      throw new Error('Missing benchmark bundles');
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    vi.spyOn(console, 'debug').mockImplementation(() => {});

    const newProfile = () => ({
      executionMs: 0,
      encodeMs: 0,
      validationMs: 0,
      serializationMs: 0,
      compressionMs: 0,
      decodeMs: 0,
      loadMs: 0,
      saveMs: 0,
      restores: 0,
    });
    let profile = newProfile();
    const { replayWorkflow } = workflowRuntime;
    const {
      encodeContinuationFrame,
      decodeContinuationFrame,
      nodeContinuationStore,
    } = continuationRuntime;
    vi.spyOn(workflowRuntime, 'replayWorkflow').mockImplementation(
      async (...args) => {
        const start = performance.now();
        try {
          return await replayWorkflow(...args);
        } finally {
          profile.executionMs += performance.now() - start;
        }
      }
    );
    vi.spyOn(continuationRuntime, 'encodeContinuationFrame').mockImplementation(
      (frame, realm) => {
        const start = performance.now();
        try {
          return encodeContinuationFrame(frame, realm, profile);
        } finally {
          profile.encodeMs += performance.now() - start;
        }
      }
    );
    vi.spyOn(continuationRuntime, 'decodeContinuationFrame').mockImplementation(
      (...args) => {
        const start = performance.now();
        try {
          const result = decodeContinuationFrame(...args);
          profile.restores++;
          return result;
        } finally {
          profile.decodeMs += performance.now() - start;
        }
      }
    );
    vi.spyOn(continuationRuntime, 'nodeContinuationStore').mockImplementation(
      (...args) => {
        const store = nodeContinuationStore(...args);
        if (!store) return;
        return {
          ...store,
          async load() {
            const start = performance.now();
            try {
              return await store.load();
            } finally {
              profile.loadMs += performance.now() - start;
            }
          },
          async save(checkpoint) {
            const start = performance.now();
            try {
              return await store.save(checkpoint);
            } finally {
              profile.saveMs += performance.now() - start;
            }
          },
        };
      }
    );

    const { compress } = compression;
    vi.spyOn(compression, 'compress').mockImplementation(async (...args) => {
      if (args[3]?.zstdLevel !== 1) return compress(...args);
      const start = performance.now();
      try {
        return await compress(...args);
      } finally {
        profile.compressionMs += performance.now() - start;
      }
    });

    async function loadBundle(path: string) {
      const { workflow, steps } = JSON.parse(await readFile(path, 'utf8'));
      await import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
      );
      return workflow as string;
    }
    const reconciliation = await loadBundle(reconciliationBundle);
    const approvals = await loadBundle(iteratorBundle);
    const scenarios = [
      {
        name: 'reconcile-1000-invoices',
        workflow: reconciliation,
        args: [{ batchId: 'benchmark', count: 1000 }],
        batches: 0,
      },
      {
        name: 'reconcile-5000-invoices',
        workflow: reconciliation,
        args: [{ batchId: 'benchmark', count: 5000 }],
        batches: 0,
      },
      {
        name: 'approval-inbox-12x8',
        workflow: approvals,
        args: [undefined, true],
        batches: 12,
      },
    ];
    if (benchmark) {
      const polling = await loadBundle(benchmark);
      for (const work of [0, 5_000]) {
        scenarios.push({
          name: `polling-100-wakes-work-${work}`,
          workflow: polling,
          args: [100, work],
          batches: 0,
        });
      }
    }
    for (const scenario of scenarios) {
      const samples = [];
      let expected: unknown;
      for (const [index, enabled] of [
        false,
        true,
        true,
        false,
        false,
        true,
        true,
        false,
        false,
        true,
        true,
        false,
      ].entries()) {
        vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
        const { world, runId } = await setupOrchestratorRun(
          scenario.workflow,
          scenario.args
        );
        const { snapshots, sizes } = storage();
        setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
        profile = newProfile();
        const start = performance.now();
        await world.runUntilIdle(600);
        if (scenario.batches) {
          const correlationId = eventsOf(world, 'hook_created')[0]
            ?.correlationId;
          if (!correlationId)
            throw new Error('Missing benchmark approval hook');
          for (let batch = 0; batch <= scenario.batches; batch++) {
            const payload =
              batch === scenario.batches
                ? { done: true }
                : {
                    values: Array.from(
                      { length: 8 },
                      (_, item) => batch * 8 + item
                    ),
                  };
            world.appendOutOfBand({
              eventType: 'hook_received',
              correlationId,
              resumeId: `batch-${batch}`,
              eventData: {
                payload: await dehydrateStepReturnValue(
                  payload,
                  runId,
                  undefined
                ),
              },
            });
            world.enqueue(ORCHESTRATOR_QUEUE, {
              runId,
              requestedAt: new Date(),
            });
            await world.runUntilIdle(600);
          }
        }
        const ms = performance.now() - start;
        const outcome = {
          result: await runResult(world),
          events: world.events.map((event) => event.eventType),
        };
        expect(eventsOf(world, 'run_completed')).toHaveLength(1);
        if (index === 0) expected = outcome;
        else expect(outcome).toEqual(expected);
        if (enabled) {
          expect(sizes.length).toBeGreaterThan(0);
          expect(profile.restores).toBeGreaterThan(0);
        }
        if (index < 2) continue;
        samples.push({
          enabled,
          ms,
          ...profile,
          events: outcome.events.length,
          writes: sizes.length,
          peakBytes: Math.max(0, ...sizes),
          writtenBytes: sizes.reduce((sum, bytes) => sum + bytes, 0),
        });
      }
      console.log(JSON.stringify({ scenario: scenario.name, samples }));
    }
  },
  120_000
);

const rateAttributesBundle =
  process.env.WORKFLOW_CONTINUATION_RATE_ATTRIBUTES_BUNDLE;
it.skipIf(!rateAttributesBundle)(
  'cold-restores a rate reservation after workflow attribute acknowledgements',
  async () => {
    if (!rateAttributesBundle)
      throw new Error('Missing rate and attribute bundle');
    const { workflow, steps } = JSON.parse(
      await readFile(rateAttributesBundle, 'utf8')
    );
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '0');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    vi.useFakeTimers({ toFake: ['Date'] });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
    let expected: string[] | undefined;
    try {
      for (const enabled of [false, true]) {
        vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
        debug.mockClear();
        decode.mockClear();
        const { world } = await setupOrchestratorRun(
          workflow,
          ['rate-attributes'],
          {
            runSpecVersion: SPEC_VERSION_RATE_LIMITS,
          }
        );
        const { snapshots, sizes } = storage();
        setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
        await world.runOnClock();
        expect(await runResult(world)).toBe(42);
        expect(eventsOf(world, 'attr_set')).toHaveLength(3);
        expect(eventsOf(world, 'rate_created')).toHaveLength(1);
        expect(eventsOf(world, 'rate_acquired')).toHaveLength(2);
        expect(eventsOf(world, 'rate_failed')).toHaveLength(1);
        const events = world.events.map((event) => event.eventType);
        if (expected) expect(events).toEqual(expected);
        expected = events;
        const starts = debug.mock.calls.filter(
          ([message]) => message === 'rate-attributes-start'
        ).length;
        if (enabled) {
          expect(starts).toBe(1);
          expect(sizes.length).toBeGreaterThanOrEqual(2);
          expect(
            decode.mock.results.some(
              (result) =>
                result.type === 'return' &&
                result.value.step === continuationRuntime.RATE_LIMIT_EFFECT
            )
          ).toBe(true);
          const firstWrite = world.events.findIndex(
            (event) => event.eventType === 'attr_set'
          );
          expect(firstWrite).toBeGreaterThan(0);
          const runId = world.events[firstWrite].runId;
          const workflowRun = await world.asWorld().runs.get(runId);
          const options = {
            workflowCode: workflow,
            workflowRun,
            encryptionKey: undefined,
          };
          const atWrite = await workflowRuntime.replayWorkflow({
            ...options,
            events: world.events.slice(0, firstWrite),
            replayPayloadCache: new ReplayPayloadCache(undefined),
            nodeContinuations: {},
          });
          expect(atWrite.type).toBe('suspended');
          if (atWrite.type !== 'suspended' || !atWrite.nodeContinuation) {
            throw new Error('Missing attribute acknowledgement checkpoint');
          }
          const afterAck = await workflowRuntime.replayWorkflow({
            ...options,
            events: world.events.slice(0, firstWrite + 1),
            replayPayloadCache: new ReplayPayloadCache(undefined),
            nodeContinuations: { restore: atWrite.nodeContinuation },
          });
          expect(afterAck.type).toBe('suspended');
          expect(
            decode.mock.results.some(
              (result) =>
                result.type === 'return' &&
                result.value.step === continuationRuntime.SET_ATTRIBUTES_EFFECT
            )
          ).toBe(true);
        } else {
          expect(starts).toBeGreaterThan(1);
          expect(sizes).toHaveLength(0);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  },
  20_000
);

const webhookBundle = process.env.WORKFLOW_CONTINUATION_WEBHOOK_BUNDLE;
it.skipIf(!webhookBundle)(
  'cold-restores webhook, registered hook, and imported helper waits',
  async () => {
    if (!webhookBundle) throw new Error('Missing webhook bundle');
    const { workflow, steps } = JSON.parse(
      await readFile(webhookBundle, 'utf8')
    );
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
    const { world, runId } = await setupOrchestratorRun(workflow, [
      'thread-hook',
    ]);
    const { snapshots } = storage();
    setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
    for (const [index, payload] of [
      new Request('https://example.test', { method: 'POST' }),
      { message: 'ready' },
      { id: 'receipt-1' },
    ].entries()) {
      await world.runUntilIdle(100);
      const hook = eventsOf(world, 'hook_created')[index];
      if (!hook?.correlationId) throw new Error('Missing pending hook');
      world.appendOutOfBand({
        eventType: 'hook_received',
        correlationId: hook.correlationId,
        resumeId: 'resume-hook-' + index,
        eventData: {
          payload: await dehydrateStepReturnValue(payload, runId, undefined),
        },
      });
      world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    }
    await world.runUntilIdle(100);
    expect(await runResult(world)).toBe('POST:ready:receipt-1');
    expect(eventsOf(world, 'hook_created')).toHaveLength(3);
    expect(
      debug.mock.calls.filter(
        ([message]) => message === 'webhook-workflow-start'
      )
    ).toHaveLength(1);
    const restored = decode.mock.results.flatMap((result) =>
      result.type === 'return' ? [result.value.step] : []
    );
    expect(restored).toContain(continuationRuntime.WEBHOOK_EFFECT);
    expect(restored).toContain(continuationRuntime.HOOK_NEXT_EFFECT);
    expect(restored).toContain(continuationRuntime.NATIVE_REGION);
    const registration = world.events.findIndex(
      (event) =>
        event.eventType === 'hook_created' &&
        event.eventData.token === 'thread-hook'
    );
    expect(registration).toBeGreaterThan(0);
    const workflowRun = await world.asWorld().runs.get(runId);
    const options = {
      workflowCode: workflow,
      workflowRun,
      encryptionKey: undefined,
    };
    const atRegistration = await workflowRuntime.replayWorkflow({
      ...options,
      events: world.events.slice(0, registration),
      replayPayloadCache: new ReplayPayloadCache(undefined),
      nodeContinuations: {},
    });
    expect(atRegistration.type).toBe('suspended');
    if (
      atRegistration.type !== 'suspended' ||
      !atRegistration.nodeContinuation
    ) {
      throw new Error('Missing pending hook registration checkpoint');
    }
    const registered = await workflowRuntime.replayWorkflow({
      ...options,
      events: world.events.slice(0, registration + 1),
      replayPayloadCache: new ReplayPayloadCache(undefined),
      nodeContinuations: { restore: atRegistration.nodeContinuation },
    });
    expect(registered.type).toBe('suspended');
    expect(
      decode.mock.results.some(
        (result) =>
          result.type === 'return' &&
          result.value.step === continuationRuntime.HOOK_OPEN_EFFECT
      )
    ).toBe(true);
  }
);

const usingWebhookBundle =
  process.env.WORKFLOW_CONTINUATION_USING_WEBHOOK_BUNDLE;
it.skipIf(!usingWebhookBundle)(
  'cold-restores a using webhook scope and preserves disposal and finally',
  async () => {
    if (!usingWebhookBundle) throw new Error('Missing using webhook bundle');
    const { workflow, steps } = JSON.parse(
      await readFile(usingWebhookBundle, 'utf8')
    );
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
    const { world, runId } = await setupOrchestratorRun(workflow, []);
    const { snapshots } = storage();
    setWorld({ ...world.asWorld(), experimental_snapshots: snapshots });
    await world.runUntilIdle(100);
    const hook = eventsOf(world, 'hook_created')[0];
    if (!hook?.correlationId) throw new Error('Missing pending webhook');
    const beforeCallback = decode.mock.results.length;
    world.appendOutOfBand({
      eventType: 'hook_received',
      correlationId: hook.correlationId,
      resumeId: 'using-webhook-callback',
      eventData: {
        payload: await dehydrateStepReturnValue(
          new Request('https://example.test', { method: 'POST' }),
          runId,
          undefined
        ),
      },
    });
    world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
    await world.runUntilIdle(100);
    expect(await runResult(world)).toBe('prepared:POST');
    expect(eventsOf(world, 'hook_disposed')).toHaveLength(1);
    expect(eventsOf(world, 'step_completed')).toHaveLength(2);
    expect(
      debug.mock.calls.filter(([message]) => message === 'using-webhook-start')
    ).toHaveLength(1);
    expect(
      decode.mock.results
        .slice(beforeCallback)
        .some(
          (result) =>
            result.type === 'return' &&
            result.value.step === continuationRuntime.NATIVE_REGION
        )
    ).toBe(true);
  }
);

const storytimeBundle = process.env.WORKFLOW_CONTINUATION_STORYTIME_BUNDLE;
it.skipIf(!storytimeBundle)(
  'runs the upstream Storytime image and video workflows with fixture services',
  async () => {
    if (!storytimeBundle) throw new Error('Missing Storytime bundle');
    const { dependencies, workflow, stockWorkflow, ids, providerSteps } =
      JSON.parse(await readFile(storytimeBundle, 'utf8'));
    const calls: [string, unknown[]][] = [];
    let replyCount = 3;
    const modules: Record<string, Record<string, string>> = {};
    for (const [binding, id] of Object.entries(ids)) {
      const [module, name] = binding.split('#');
      if (!modules[module]) modules[module] = {};
      modules[module][name] = id as string;
      registerStepFunction(id as string, async (...args: unknown[]) => {
        calls.push([name, args]);
        if (name === 'postSlackMessage')
          return { ts: '100.01', message: { user: 'BOT' } };
        if (name === 'generateStoryPiece') {
          const messages = args[0] as { role: string; content: string }[];
          const turn = messages.filter(
            (message) => message.role === 'user'
          ).length;
          return {
            story: 'Story part ' + turn,
            encouragement: 'Continue the story',
            done: turn === replyCount + 1,
          };
        }
        if (name === 'generateVideoScript') return 'Storyboard script';
        if (name === 'generateStoryboardImage' || name === 'uploadStoryVideo')
          return 'F_STORYBOARD';
      });
    }
    registerStepFunction(
      providerSteps.startVideoStep,
      async (options: Record<string, unknown>) => {
        calls.push(['startVideoStep', [options.model]]);
        expect(options.webhookUrl).toMatch(/^https:\/\/example\.test\//);
        return { operation: { id: String(options.model) }, warnings: [] };
      }
    );
    registerStepFunction(
      providerSteps.getVideoStatusStep,
      async (model: string, options: { operation: { id: string } }) => {
        calls.push(['getVideoStatusStep', [model]]);
        expect(options.operation.id).toBe(model);
        return model === 'fixture'
          ? { status: 'error', error: 'Fixture render failed' }
          : {
              status: 'completed',
              warnings: [],
              videos: [{ url: 'https://example.test/story.mp4' }],
            };
      }
    );
    const bundleCode = (body: string) => `
    globalThis.__private_workflows = new Map();
    const deps = {
      ${Object.entries(dependencies)
        .map(
          ([
            id,
            source,
          ]) => `${JSON.stringify(id)}: function (exports, require) {
${source}
}`
        )
        .join(',\n')}
    };
    const require = name => {
      if (Object.hasOwn(deps, name)) {
        const exports = {};
        deps[name](exports, require);
        if (${!quickjs} && name === '../lib/prompt') return {
          ...exports,
          SYSTEM_PROMPT(...args) {
            console.debug('storytime-workflow-entry');
            return exports.SYSTEM_PROMPT(...args);
          },
        };
        return exports;
      }
      const steps = ${JSON.stringify(modules)}[name];
      if (steps) return Object.fromEntries(Object.entries(steps).map(([key, id]) =>
        [key, globalThis[Symbol.for('WORKFLOW_USE_STEP')](id)]));
      if (name === 'workflow') return {
        defineHook: () => ({create: globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]}), FatalError: Error,
        createWebhook() {
          const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]({ isWebhook: true });
          hook.url = 'https://example.test/.well-known/workflow/v1/webhook/' + hook.token;
          return hook;
        },
      };
      if (name === 'zod') return { z: { object: () => ({}), string: () => ({}) } };
      throw new Error('Unexpected import ' + name);
    };
    ${body}
    globalThis.__private_workflows.set('workflow', exports.storytime);
  `;
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
    let replayBranches = 0;
    const { runContinuationProgram, NodeContinuationNeedsReplay } =
      continuationRuntime;
    vi.spyOn(continuationRuntime, 'runContinuationProgram').mockImplementation(
      async (...args) => {
        try {
          return await runContinuationProgram(...args);
        } catch (error) {
          if (error instanceof NodeContinuationNeedsReplay) replayBranches++;
          throw error;
        }
      }
    );
    const benchmark =
      process.env.WORKFLOW_CONTINUATION_STORYTIME_BENCHMARK === '1';
    const quickjs = process.env.WORKFLOW_QUICKJS_STORYTIME_BENCHMARK === '1';
    const { loadCompactTestEngine } = await import(
      '../quickjs-compact-test-engine.js'
    );
    const { setCompactQuickJSEngine } = await import(
      '../quickjs-precompiled.js'
    );
    const { runtimeLogger } = await import('../../logger.js');
    const { waitUntil } = await import('@vercel/functions');
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const compactEngine = quickjs ? await loadCompactTestEngine() : undefined;
    const keyBytes = new Uint8Array(32).fill(7);
    const payloadKey = quickjs
      ? await deriveRunPayloadKeys(keyBytes)
      : undefined;
    if (quickjs) {
      expect(compactEngine).toBeDefined();
      await import('../../../test-utils/vercel-request-context.js');
      vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', '0');
    }
    const scenarios = benchmark
      ? [
          { video: false, replies: 3 },
          { video: false, replies: 20 },
          { video: true, replies: 3 },
        ]
      : [
          { video: false, replies: 3 },
          { video: true, replies: 3 },
        ];
    for (const { video, replies } of scenarios) {
      replyCount = replies;
      let previous: unknown;
      const runs = quickjs
        ? ([
            'replay',
            'heap',
            'compact',
            'heap',
            'compact',
            'replay',
            'compact',
            'replay',
            'heap',
          ] as const)
        : benchmark
          ? [
              false,
              true,
              true,
              false,
              false,
              true,
              true,
              false,
              false,
              true,
              true,
              false,
            ]
          : [false, true];
      for (const [index, mode] of runs.entries()) {
        const enabled = mode === true;
        const snapshotsEnabled = mode === 'heap' || mode === 'compact';
        setCompactQuickJSEngine(mode === 'compact' ? compactEngine : undefined);
        vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', enabled ? '1' : '0');
        calls.length = 0;
        decode.mockClear();
        debug.mockClear();
        replayBranches = 0;
        const { world, runId } = await setupOrchestratorRun(
          bundleCode(enabled ? workflow : stockWorkflow),
          [
            'C_STORY',
            {
              themes: ['Pirates', 'Space'],
              model: 'fixture',
              imageModel: 'fixture',
              style: 'watercolor',
              thinkingEmoji: 'thinking_face',
              panels: 4,
              video,
              videoModel: 'fixture',
              videoDuration: 5,
            },
          ],
          {},
          quickjs ? 'quickjs' : 'node'
        );
        const { snapshots, sizes } = storage();
        const backend = world.asWorld();
        const run = await backend.runs.get(runId);
        let loaded = 0;
        const samples: number[] = [];
        const warnings = warn.mock.calls.length;
        if (quickjs) {
          run.executionContext = {
            ...run.executionContext,
            snapshotThreshold: snapshotsEnabled ? 1 : 0,
          };
          const load = snapshots.load;
          snapshots.load = async (id) => {
            const value = await load(id);
            if (value) loaded++;
            return value;
          };
          const deliver = world.deliver.bind(world);
          world.deliver = async (held) => {
            const pending = vi.mocked(waitUntil).mock.calls.length;
            const at = performance.now();
            const outcome = await deliver(held);
            if (held.queueName === ORCHESTRATOR_QUEUE)
              samples.push(performance.now() - at);
            await new Promise((resolve) => setImmediate(resolve));
            await Promise.all(
              vi
                .mocked(waitUntil)
                .mock.calls.slice(pending)
                .map(([task]) => task)
            );
            return outcome;
          };
        }
        setWorld({
          ...backend,
          experimental_snapshots: snapshots,
          ...(quickjs
            ? {
                getEncryptionKeyForRun: async () => keyBytes,
              }
            : {}),
        });
        const start = performance.now();
        await world.runUntilIdle(200);
        const hookId = eventsOf(world, 'hook_created')[0]?.correlationId;
        if (!hookId) throw new Error('Storytime did not subscribe to replies');
        for (let i = 0; i < replies; i++) {
          const line = `Chapter ${i + 1}: The pirates carried the map across the island and looked for the hidden harbor.`;
          world.appendOutOfBand({
            eventType: 'hook_received',
            correlationId: hookId,
            resumeId: 'storytime-' + i,
            eventData: {
              payload: await dehydrateStepReturnValue(
                { text: line, ts: '200.0' + i },
                runId,
                undefined
              ),
            },
          });
          world.enqueue(ORCHESTRATOR_QUEUE, { runId, requestedAt: new Date() });
          await world.runUntilIdle(200);
        }
        if (video) {
          for (let attempt = 0; attempt < 2; attempt++) {
            expect(eventsOf(world, 'run_completed')).toHaveLength(0);
            const callback = eventsOf(world, 'hook_created').filter(
              (event) =>
                event.eventType === 'hook_created' && event.eventData.isWebhook
            )[attempt];
            if (!callback?.correlationId)
              throw new Error(
                'Video provider did not suspend for its callback'
              );
            const decodeBeforeCallback = decode.mock.results.length;
            world.appendOutOfBand({
              eventType: 'hook_received',
              correlationId: callback.correlationId,
              resumeId: 'storytime-video-rendered-' + attempt,
              eventData: {
                payload: await dehydrateStepReturnValue(
                  new Request('https://example.test/render-complete', {
                    method: 'POST',
                  }),
                  runId,
                  undefined
                ),
              },
            });
            world.enqueue(ORCHESTRATOR_QUEUE, {
              runId,
              requestedAt: new Date(),
            });
            await world.runUntilIdle(200);
            if (enabled) {
              expect(
                decode.mock.results
                  .slice(decodeBeforeCallback)
                  .some(
                    (result) =>
                      result.type === 'return' &&
                      result.value.step === continuationRuntime.NATIVE_REGION
                  )
              ).toBe(true);
            }
          }
          expect(
            calls.filter(([name]) => name === 'startVideoStep')
          ).toHaveLength(2);
          expect(
            calls.filter(([name]) => name === 'getVideoStatusStep')
          ).toHaveLength(2);
          expect(
            calls.filter(([name]) => name === 'postFallbackNotice')
          ).toHaveLength(1);
          expect(
            eventsOf(world, 'hook_disposed').length
          ).toBeGreaterThanOrEqual(2);
        }
        const ms = performance.now() - start;
        const completed = eventsOf(world, 'run_completed');
        expect(completed).toHaveLength(1);
        const data = (completed[0] as { eventData: { output: Uint8Array } })
          .eventData.output;
        expect(
          await hydrateWorkflowReturnValue(data, runId, payloadKey)
        ).toBeUndefined();
        expect(
          calls.filter(([name]) => name === 'generateStoryPiece')
        ).toHaveLength(replies + 1);
        expect(
          calls.filter(([name]) => name === 'broadcastStoryboardImage')
        ).toHaveLength(1);
        expect(
          calls.filter(
            ([name]) =>
              name === (video ? 'uploadStoryVideo' : 'generateStoryboardImage')
          )
        ).toHaveLength(1);
        if (enabled) {
          expect(sizes.length).toBeGreaterThan(0);
          expect(decode.mock.calls.length).toBeGreaterThan(0);
        } else if (!snapshotsEnabled) {
          expect(sizes).toHaveLength(0);
        }
        const starts = debug.mock.calls.filter(
          ([message]) => message === 'storytime-workflow-entry'
        ).length;
        if (!quickjs) {
          if (enabled) expect(starts).toBe(1);
          else expect(starts).toBeGreaterThan(1);
        }
        expect(replayBranches).toBe(0);
        const nativeRegionRestores = decode.mock.results.filter(
          (result) =>
            result.type === 'return' &&
            result.value.step === continuationRuntime.NATIVE_REGION
        ).length;
        if (enabled && video) expect(nativeRegionRestores).toBeGreaterThan(0);
        else expect(nativeRegionRestores).toBe(0);
        const outcome = {
          eventTypes: world.events.map((event) => event.eventType),
          steps: calls.map(([name]) => name).sort(),
          stepInputs: Object.fromEntries(
            [...new Set(calls.map(([name]) => name))].map((name) => [
              name,
              calls
                .filter(([called]) => called === name)
                .map(([, args]) => args),
            ])
          ),
        };
        if (previous) expect(outcome).toEqual(previous);
        previous = outcome;
        if (quickjs) {
          const fallbacks = warn.mock.calls
            .slice(warnings)
            .filter(
              ([message]) =>
                typeof message === 'string' &&
                /snapshot.*falling back|snapshot.*failed/i.test(message)
            ).length;
          if (snapshotsEnabled) expect(loaded).toBeGreaterThan(0);
          console.log(
            'QUICKJS_REALISTIC ' +
              JSON.stringify({
                workload: 'storytime',
                video,
                replies,
                mode,
                repetition: index,
                runMs: ms,
                samples,
                sizes,
                loaded,
                fallbacks,
              })
          );
          continue;
        }
        if (benchmark && index < 2) continue;
        console.log(
          JSON.stringify({
            video,
            replies,
            ms,
            enabled,
            events: outcome.eventTypes.length,
            steps: outcome.steps.length,
            checkpoints: sizes.length,
            restores: decode.mock.calls.length,
            replayBranches,
            nativeRegionRestores,
            starts,
            peakBytes: Math.max(0, ...sizes),
          })
        );
      }
    }
    setCompactQuickJSEngine(undefined);
    warn.mockRestore();
  },
  210_000
);

const quickjsReconciliation =
  process.env.WORKFLOW_QUICKJS_RECONCILIATION_BUNDLE;
it.skipIf(!quickjsReconciliation)(
  'benchmarks QuickJS reconciliation through the production queue handler',
  async () => {
    const { waitUntil } = await import('@vercel/functions');
    const { loadCompactTestEngine } = await import(
      '../quickjs-compact-test-engine.js'
    );
    const { setCompactQuickJSEngine } = await import(
      '../quickjs-precompiled.js'
    );
    const { runtimeLogger } = await import('../../logger.js');
    await import('../../../test-utils/vercel-request-context.js');
    const { stockWorkflow, steps } = JSON.parse(
      await readFile(quickjsReconciliation!, 'utf8')
    );
    await import(
      /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(steps).toString('base64')}`
    );
    const engine = await loadCompactTestEngine();
    expect(engine).toBeDefined();
    const rawKey = new Uint8Array(32).fill(3);
    const key = await deriveRunPayloadKeys(rawKey);
    const warn = vi.spyOn(runtimeLogger, 'warn');
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', '0');
    const modes = ['replay', 'heap', 'compact'] as const;
    try {
      for (const count of [1000, 5000]) {
        let control: unknown;
        for (let repetition = 0; repetition < 3; repetition++) {
          for (const mode of modes
            .slice(repetition)
            .concat(modes.slice(0, repetition))) {
            setCompactQuickJSEngine(mode === 'compact' ? engine : undefined);
            const { world, runId } = await setupOrchestratorRun(
              stockWorkflow,
              [{ batchId: 'benchmark', count }],
              {},
              'quickjs'
            );
            const backend = world.asWorld();
            const run = await backend.runs.get(runId);
            run.executionContext = {
              ...run.executionContext,
              snapshotThreshold: mode === 'replay' ? 0 : 1,
            };
            const { snapshots, sizes } = storage();
            let loaded = 0;
            const load = snapshots.load;
            snapshots.load = async (id) => {
              const value = await load(id);
              if (value) loaded++;
              return value;
            };
            setWorld({
              ...backend,
              experimental_snapshots: snapshots,
              getEncryptionKeyForRun: async () => rawKey,
            });
            const samples: number[] = [];
            const deliver = world.deliver.bind(world);
            world.deliver = async (held) => {
              const prior = vi.mocked(waitUntil).mock.calls.length;
              const start = performance.now();
              const outcome = await deliver(held);
              if (held.queueName === ORCHESTRATOR_QUEUE)
                samples.push(performance.now() - start);
              // Drain off-response checkpoint writes before the next delivery.
              await new Promise((resolve) => setImmediate(resolve));
              await Promise.all(
                vi
                  .mocked(waitUntil)
                  .mock.calls.slice(prior)
                  .map(([task]) => task)
              );
              return outcome;
            };
            const priorWarnings = warn.mock.calls.length;
            const start = performance.now();
            await world.runUntilIdle(90);
            const runMs = performance.now() - start;
            const completed = eventsOf(world, 'run_completed')[0];
            expect(completed).toBeDefined();
            expect(eventsOf(world, 'step_completed')).toHaveLength(5);
            const data = (completed as { eventData: { output: Uint8Array } })
              .eventData.output;
            const result = await hydrateWorkflowReturnValue(
              data,
              runId,
              key,
              []
            );
            const outcome = {
              result,
              events: world.events.map((event) => event.eventType),
            };
            if (!control) control = outcome;
            else expect(outcome).toEqual(control);
            const fallbacks = warn.mock.calls
              .slice(priorWarnings)
              .filter(
                ([message]) =>
                  typeof message === 'string' &&
                  /snapshot.*falling back|snapshot.*failed/i.test(message)
              ).length;
            if (mode !== 'replay') {
              expect(loaded).toBeGreaterThan(0);
              expect(fallbacks).toBe(0);
            }
            console.log(
              'QUICKJS_REALISTIC ' +
                JSON.stringify({
                  workload: 'reconciliation',
                  count,
                  mode,
                  repetition,
                  runMs,
                  samples,
                  sizes,
                  loaded,
                  fallbacks,
                })
            );
          }
        }
      }
    } finally {
      setCompactQuickJSEngine(undefined);
      warn.mockRestore();
    }
  },
  180_000
);

it('round-trips rich workflow types, symbols, classes, and closures into the VM realm', () => {
  const { context, globalThis: realm } = createContext({
    seed: 'rich-checkpoint-test',
    fixedTimestamp: 0,
  });
  const setup = runInContext(
    `(() => {
    const SER = Symbol.for('workflow-serialize');
    const DESER = Symbol.for('workflow-deserialize');
    const REG = Symbol.for('workflow-class-registry');
    const CLOSURE = Symbol.for('workflow.experimental.nodeContinuationClosure');
    class Point {
      constructor(x, y) { this.x = x; this.y = y; }
      sum() { return this.x + this.y; }
      static [SER](inst) { return { x: inst.x, y: inst.y }; }
      static [DESER](data) { return new Point(data.x, data.y); }
    }
    Object.defineProperty(Point, 'classId', { value: 'class//test//Point' });
    const reg = new Map();
    reg.set('class//test//Point', Point);
    globalThis[REG] = reg;

    class LocalBox {
      constructor(label, value) { this.label = label; this.value = value; }
      describe() { return this.label + ':' + this.value; }
    }

    const closures = {
      inc: (env) => {
        const fn = (n) => { env[0].v += n; return env[0].v; };
        Object.defineProperty(fn, CLOSURE, { value: { id: 'inc', env }, enumerable: false });
        return fn;
      },
      get: (env) => {
        const fn = () => env[0].v;
        Object.defineProperty(fn, CLOSURE, { value: { id: 'get', env }, enumerable: false });
        return fn;
      },
      selfRef: (env) => {
        const fn = () => env[0];
        Object.defineProperty(fn, CLOSURE, { value: { id: 'selfRef', env }, enumerable: false });
        return fn;
      },
    };

    const program = {
      start: () => ({}),
      states: [],
      stepIds: {},
      closures,
      classes: { LocalBox },
    };

    const buf = new ArrayBuffer(16);
    const u8 = new Uint8Array(buf);
    u8[0] = 9;
    const f64 = new Float64Array(buf, 8);
    f64[0] = 3.5;
    const dv = new DataView(buf, 0, 8);
    const localSym = Symbol('secret');
    const globalSym = Symbol.for('node.cont.global');
    const tagged = { [localSym]: 'hidden', [globalSym]: 'shared', [Symbol.iterator]: 'iter' };
    const cause = new RangeError('boom-inner');
    const err = new TypeError('boom-outer', { cause });
    const agg = new AggregateError([err, cause], 'all-bad');
    const url = new URL('https://example.com/path?a=1&a=2');
    const params = new URLSearchParams('k=one&k=two');
    const headers = new Headers([['x-a', '1'], ['x-a', '2']]);
    const point = new Point(3, 4);
    const box = new LocalBox('answer', 42);
    const cell = { v: 10 };
    const inc = closures.inc([cell]);
    const get = closures.get([cell]);
    const cyclicEnv = [null];
    const selfRef = closures.selfRef(cyclicEnv);
    cyclicEnv[0] = selfRef;

    const frame = {
      pc: 1,
      step: 'work',
      args: [],
      locals: {
        buf, u8, f64, dv, localSym, globalSym, tagged,
        err, agg, url, params, headers, point, box,
        cell, inc, get, selfRef,
      },
    };
    return { program, frame, Point, LocalBox };
  })()`,
    context
  );

  const encoded = encodeContinuationFrame(
    setup.frame,
    realm,
    undefined,
    setup.program
  );
  expect(encoded).toBeDefined();
  if (!encoded) throw new Error('Expected rich frame to encode');
  const restored = decodeContinuationFrame(encoded, realm, setup.program);
  const locals = restored.locals as Record<string, any>;

  expect(locals.u8).toBeInstanceOf(realm.Uint8Array);
  expect(locals.f64).toBeInstanceOf(realm.Float64Array);
  expect(locals.dv).toBeInstanceOf(realm.DataView);
  expect(locals.u8.buffer).toBe(locals.buf);
  expect(locals.f64.buffer).toBe(locals.buf);
  expect(locals.u8[0]).toBe(9);
  expect(locals.f64[0]).toBe(3.5);
  expect(locals.dv.getUint8(0)).toBe(9);

  expect(typeof locals.localSym).toBe('symbol');
  expect(locals.localSym.description).toBe('secret');
  expect(locals.tagged[locals.localSym]).toBe('hidden');
  expect(locals.globalSym).toBe(Symbol.for('node.cont.global'));
  expect(locals.tagged[Symbol.for('node.cont.global')]).toBe('shared');
  expect(locals.tagged[Symbol.iterator]).toBe('iter');

  expect(locals.err).toBeInstanceOf(realm.TypeError);
  expect(locals.err.message).toBe('boom-outer');
  expect(locals.err.cause).toBeInstanceOf(realm.RangeError);
  expect(locals.agg).toBeInstanceOf(realm.AggregateError);
  expect(locals.agg.errors[0]).toBe(locals.err);
  expect(locals.agg.errors[1]).toBe(locals.err.cause);

  expect(locals.url.hostname).toBe('example.com');
  expect(locals.params.getAll('k')).toEqual(['one', 'two']);
  expect(locals.headers.get('x-a')).toBe('1, 2');

  expect(locals.point).toBeInstanceOf(setup.Point);
  expect(locals.point.sum()).toBe(7);
  expect(locals.box).toBeInstanceOf(setup.LocalBox);
  expect(locals.box.describe()).toBe('answer:42');

  // Shared mutable closure cell preserves aliasing across restore
  expect(locals.get()).toBe(10);
  expect(locals.inc(5)).toBe(15);
  expect(locals.get()).toBe(15);
  expect(locals.cell.v).toBe(15);
  // Cyclic closure reference preserves identity
  expect(locals.selfRef()).toBe(locals.selfRef);

  // Subsequent checkpoint re-encodes cleanly with updated closure state
  const encoded2 = encodeContinuationFrame(
    restored,
    realm,
    undefined,
    setup.program
  );
  expect(encoded2).toBeDefined();
  const restored2 = decodeContinuationFrame(encoded2!, realm, setup.program);
  expect((restored2.locals as Record<string, any>).get()).toBe(15);
});

it('round-trips VM Request, Response, ReadableStream, WritableStream, WorkflowFunction, and aborted AbortSignal', async () => {
  const { WorkflowAbortSignal } = await import(
    '../../workflow/abort-controller.js'
  );
  const { context, globalThis: realm } = createContext({
    seed: 'web-objects-checkpoint',
    fixedTimestamp: 0,
  });
  const setup = runInContext(
    `(() => {
    class Request {
      constructor(url, init) {
        this.url = url;
        this.method = init.method;
        this.headers = new Headers(init.headers);
        this.body = init.body ?? null;
      }
    }
    class Response {
      constructor(body, init) {
        this.body = body;
        this.status = init.status;
        this.headers = new Headers(init.headers);
      }
    }
    class ReadableStream {}
    class WritableStream {}
    globalThis.Request = Request;
    globalThis.Response = Response;
    globalThis.ReadableStream = ReadableStream;
    globalThis.WritableStream = WritableStream;

    const readable = Object.create(ReadableStream.prototype, {
      [Symbol.for('WORKFLOW_STREAM_NAME')]: { value: 'strm_r1', writable: false },
      [Symbol.for('WORKFLOW_STREAM_TYPE')]: { value: 'bytes', writable: false },
    });
    const writable = Object.create(WritableStream.prototype, {
      [Symbol.for('WORKFLOW_STREAM_NAME')]: { value: 'strm_w1', writable: false },
    });
    const req = new Request('https://example.test/hook', {
      method: 'POST',
      headers: [['x-hook', 'yes']],
      body: readable,
    });
    req[Symbol.for('WEBHOOK_RESPONSE_WRITABLE')] = writable;
    req.respondWith = () => {};
    const res = new Response(readable, { status: 402, headers: [['x-pay', '1']] });
    const wfRef = () => {};
    wfRef.workflowId = 'workflow//./child//childWorkflow';
    return { req, res, readable, writable, wfRef };
  })()`,
    context
  );
  const abortedSignal = new WorkflowAbortSignal('strm_abrt_1', 'abrt_1');
  abortedSignal._setAborted('cancelled-by-user');

  const frame = {
    pc: 1,
    step: 'work',
    args: [],
    locals: {
      req: setup.req,
      res: setup.res,
      readable: setup.readable,
      writable: setup.writable,
      wfRef: setup.wfRef,
      abortedSignal,
    },
  };
  const encoded = encodeContinuationFrame(frame, realm);
  expect(encoded).toBeDefined();
  const restored = decodeContinuationFrame(encoded!, realm);
  const locals = restored.locals as Record<string, any>;

  expect(locals.req).toBeInstanceOf(realm.Request);
  expect(locals.req.url).toBe('https://example.test/hook');
  expect(locals.req.method).toBe('POST');
  expect(locals.req.headers.get('x-hook')).toBe('yes');
  expect(locals.req.body).toBe(locals.readable);
  expect(locals.req[Symbol.for('WEBHOOK_RESPONSE_WRITABLE')]).toBe(
    locals.writable
  );
  expect(() => locals.req.respondWith()).toThrow(/respondWith/);

  expect(locals.res).toBeInstanceOf(realm.Response);
  expect(locals.res.status).toBe(402);
  expect(locals.res.headers.get('x-pay')).toBe('1');
  expect(locals.res.body).toBe(locals.readable);

  expect(locals.readable).toBeInstanceOf(realm.ReadableStream);
  expect(locals.readable[Symbol.for('WORKFLOW_STREAM_NAME')]).toBe('strm_r1');
  expect(locals.writable).toBeInstanceOf(realm.WritableStream);
  expect(locals.writable[Symbol.for('WORKFLOW_STREAM_NAME')]).toBe('strm_w1');

  expect(typeof locals.wfRef).toBe('function');
  expect(locals.wfRef.workflowId).toBe('workflow//./child//childWorkflow');

  expect(locals.abortedSignal).toBeInstanceOf(WorkflowAbortSignal);
  expect(locals.abortedSignal.aborted).toBe(true);
  expect(locals.abortedSignal.reason).toBe('cancelled-by-user');
});

it('checkpoints and restores live AbortController with compiled listener across cold wakes', async () => {
  const { compileNodeContinuation, loadModule } = await import(
    '../../../../builders/src/node-continuation-compiler.js'
  );
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const stepId = 'step//abort-live//work';
  registerStepFunction(stepId, async (n: number) => n * 2);

  const source = `
    async function work(n) { "use step"; return n * 2; }
    export async function abortWorkflow() {
      "use workflow";
      const ac = new AbortController();
      let heard = "none";
      ac.signal.addEventListener("abort", () => { heard = "aborted:" + ac.signal.reason; });
      const first = await work(10);
      const second = await work(first);
      ac.abort("done-now");
      return { first, second, aborted: ac.signal.aborted, heard };
    }
  `;

  const compiled = await compileNodeContinuation(
    {
      source,
      filename: 'abort-live.js',
      workflow: 'abortWorkflow',
      stepIds: { work: stepId },
    },
    compilerMod
  );
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;

  const bundle =
    compiled.code
      .replace(/^\s*export /gm, '')
      .replace(
        /async function work\([^)]*\)\s*\{[^}]*\}/,
        `const work = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(stepId)});`
      ) + `\nconst workflow = abortWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const { world, start } = await setupOrchestratorRun(bundle, []);
  const store = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: store.snapshots });
  await world.deliver(start);
  await world.runUntilIdle(200);
  expect(await runResult(world)).toEqual({
    first: 20,
    second: 40,
    aborted: true,
    heard: 'aborted:done-now',
  });
  expect(store.sizes.length).toBeGreaterThan(0);
  expect(decode).toHaveBeenCalled();
});

it('checkpoints and restores live pending Promises in a Map across dynamic Promise.race', async () => {
  const { compileNodeContinuation, loadModule } = await import(
    '../../../../builders/src/node-continuation-compiler.js'
  );
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const stepId = 'step//race-live//delayed';
  registerStepFunction(stepId, async (id: number) => {
    await new Promise((r) => setTimeout(r, id * 15));
    return id;
  });

  const source = `
    async function delayed(id) { "use step"; return id; }
    export async function raceWorkflow() {
      "use workflow";
      const pending = new Map();
      pending.set(1, delayed(1));
      pending.set(2, delayed(2));
      const order = [];
      while (pending.size > 0) {
        const winner = await Promise.race(pending.values());
        order.push(winner);
        pending.delete(winner);
      }
      return order;
    }
  `;

  const compiled = await compileNodeContinuation(
    {
      source,
      filename: 'race-live.js',
      workflow: 'raceWorkflow',
      stepIds: { delayed: stepId },
    },
    compilerMod
  );
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;

  const bundle =
    compiled.code
      .replace(/^\s*export /gm, '')
      .replace(
        /async function delayed\([^)]*\)\s*\{[^}]*\}/,
        `const delayed = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(stepId)});`
      ) + `\nconst workflow = raceWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const { world, start } = await setupOrchestratorRun(bundle, []);
  const store = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: store.snapshots });
  await world.deliver(start);
  // Two step messages are now queued in parallel; finish step 1 and wake the
  // workflow BEFORE step 2 runs so the workflow suspends mid-loop with step 2's
  // live pending Promise still held inside the `pending` Map.
  const [stepMsg1, stepMsg2] = [...world.held];
  expect(stepMsg1).toBeDefined();
  expect(stepMsg2).toBeDefined();
  await world.deliver(stepMsg1);
  const wake1 = world.held.find(
    (m) => (m.message as { stepId?: string }).stepId === undefined
  );
  expect(wake1).toBeDefined();
  await world.deliver(wake1!);
  // Checkpoint must be saved while step 2 is still in-flight!
  expect(store.sizes.length).toBeGreaterThan(0);
  // Now finish step 2 and wake the workflow: it must cold-restore from the
  // checkpoint and reattach the pending Promise in the Map.
  await world.deliver(stepMsg2);
  await world.runUntilIdle(100);
  const out = (await runResult(world)) as number[];
  expect(out).toEqual([1, 2]);
  expect(decode).toHaveBeenCalled();
});

it('checkpoints and restores mid-loop inside an external library async class method and async generator', async () => {
  const { compileNodeContinuation, compileNodeContinuationModule, loadModule } =
    await import('../../../../builders/src/node-continuation-compiler.js');
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const modelStepId = 'step//ext-agent//doModelStep';
  let turnsCalled = 0;
  registerStepFunction(modelStepId, async (prompt: string, turn: number) => {
    turnsCalled++;
    return { text: `${prompt}#${turn}`, done: turn >= 2 };
  });

  const libSource = `
    async function doModelStep(prompt, turn) { "use step"; return prompt; }
    export async function* modelLoop({ prompt, maxTurns = 4 }) {
      let turn = 0;
      while (turn < maxTurns) {
        const res = await doModelStep(prompt, turn);
        const signal = yield res;
        if (res.done || signal === 'stop') return turn + 1;
        turn++;
      }
      return turn;
    }
    export class ExternalAgent {
      constructor(name) { this.name = name; }
      async stream(prompt) {
        const iter = modelLoop({ prompt });
        let r = await iter.next();
        const texts = [];
        while (!r.done) {
          texts.push(r.value.text);
          r = await iter.next('continue');
        }
        return { agent: this.name, texts, totalTurns: r.value };
      }
    }
  `;
  const appSource = `
    export async function agentWorkflow(prompt) {
      "use workflow";
      const agent = new ExternalAgent('mini');
      return await agent.stream(prompt);
    }
  `;

  const compiledLib = await compileNodeContinuationModule(
    {
      source: libSource,
      filename: 'node_modules/@ai-sdk/workflow/mini-agent.js',
      stepIds: { doModelStep: modelStepId },
    },
    compilerMod
  );
  expect(compiledLib.ok).toBe(true);
  if (!compiledLib.ok) return;

  const compiledApp = await compileNodeContinuation(
    {
      source: appSource,
      filename: 'workflows/agent.js',
      workflow: 'agentWorkflow',
      stepIds: {},
    },
    compilerMod
  );
  expect(compiledApp.ok).toBe(true);
  if (!compiledApp.ok) return;

  const bundle =
    compiledLib.code
      .replace(/^\s*export /gm, '')
      .replace(
        /async function doModelStep\([^)]*\)\s*\{[^}]*\}/,
        `const doModelStep = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(modelStepId)});`
      ) +
    '\n' +
    compiledApp.code.replace(/^\s*export /gm, '') +
    `\nconst workflow = agentWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const { world, start } = await setupOrchestratorRun(bundle, ['hello']);
  const store = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: store.snapshots });
  await world.deliver(start);
  await world.runUntilIdle(300);
  expect(await runResult(world)).toEqual({
    agent: 'mini',
    texts: ['hello#0', 'hello#1', 'hello#2'],
    totalTurns: 3,
  });
  expect(turnsCalled).toBe(3);
  // Restored mid-loop across all 3 turns inside the external async generator!
  expect(decode.mock.calls.length).toBeGreaterThanOrEqual(3);
});

it('checkpoints and restores derived .then() Promises in a Map across dynamic Promise.race', async () => {
  const { compileNodeContinuation, loadModule } = await import(
    '../../../../builders/src/node-continuation-compiler.js'
  );
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const stepId = 'step//derived-race//fetchVal';
  registerStepFunction(stepId, async (id: number) => id * 10);

  const source = `
    async function fetchVal(id) { "use step"; return id; }
    export async function derivedRaceWorkflow() {
      "use workflow";
      const pending = new Map();
      const tag = "item";
      pending.set(1, fetchVal(1).then((v) => ({ id: 1, label: tag + ":" + v })));
      pending.set(2, fetchVal(2).then((v) => ({ id: 2, label: tag + ":" + v })));
      const labels = [];
      while (pending.size > 0) {
        const winner = await Promise.race(pending.values());
        labels.push(winner.label);
        pending.delete(winner.id);
      }
      return labels;
    }
  `;

  const compiled = await compileNodeContinuation(
    {
      source,
      filename: 'derived-race.js',
      workflow: 'derivedRaceWorkflow',
      stepIds: { fetchVal: stepId },
    },
    compilerMod
  );
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;

  const bundle =
    compiled.code
      .replace(/^\s*export /gm, '')
      .replace(
        /async function fetchVal\([^)]*\)\s*\{[^}]*\}/,
        `const fetchVal = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(stepId)});`
      ) + `\nconst workflow = derivedRaceWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const { world, start } = await setupOrchestratorRun(bundle, []);
  const store = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: store.snapshots });
  await world.deliver(start);
  const [stepMsg1, stepMsg2] = [...world.held];
  await world.deliver(stepMsg1);
  const wake1 = world.held.find(
    (m) => (m.message as { stepId?: string }).stepId === undefined
  );
  await world.deliver(wake1!);
  // Checkpoint saved while step 2's derived `.then()` Promise is still live!
  expect(store.sizes.length).toBeGreaterThan(0);
  await world.deliver(stepMsg2);
  await world.runUntilIdle(100);
  expect(await runResult(world)).toEqual(['item:10', 'item:20']);
  expect(decode).toHaveBeenCalled();
});

it('checkpoints and restores live raw Hook objects (hook.token, hook.dispose) and post-dispose steps across cold wakes', async () => {
  const { compileNodeContinuation, loadModule } = await import(
    '../../../../builders/src/node-continuation-compiler.js'
  );
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const stepId = 'step//raw-hook//echoStep';
  registerStepFunction(stepId, async (msg: string) => `echo:${msg}`);

  const source = `
    import { createHook } from "workflow";
    async function echoStep(msg) { "use step"; return msg; }
    export async function rawHookWorkflow() {
      "use workflow";
      const hook = createHook({ token: "raw-tok" });
      const first = await echoStep(hook.token);
      const second = await echoStep(first);
      hook.dispose();
      const afterDispose = await echoStep(second);
      const finalVal = await echoStep(afterDispose);
      return { token: hook.token, finalVal };
    }
  `;

  const compiled = await compileNodeContinuation(
    {
      source,
      filename: 'raw-hook.js',
      workflow: 'rawHookWorkflow',
      stepIds: { echoStep: stepId },
    },
    compilerMod
  );
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;

  const bundle =
    compiled.code
      .replace(/^\s*import\s+\{[^}]*\}\s+from\s+["']workflow["'];?\s*/gm, '')
      .replace(/^\s*export /gm, '')
      .replace(
        /async function echoStep\([^)]*\)\s*\{[^}]*\}/,
        `const createHook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')];\nconst echoStep = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(stepId)});`
      ) + `\nconst workflow = rawHookWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const { world, start } = await setupOrchestratorRun(bundle, []);
  const store = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: store.snapshots });
  await world.deliver(start);
  await world.runUntilIdle(200);
  expect(await runResult(world)).toEqual({
    token: 'raw-tok',
    finalVal: 'echo:echo:echo:echo:raw-tok',
  });
  // Restored both while raw Hook was live AND after hook_disposed!
  expect(decode.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it('checkpoints and restores general for-await loops over resumable async generators', async () => {
  const { compileNodeContinuation, compileNodeContinuationModule, loadModule } =
    await import('../../../../builders/src/node-continuation-compiler.js');
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const stepId = 'step//for-await-gen//produce';
  let stepCalls = 0;
  registerStepFunction(stepId, async (n: number) => {
    stepCalls++;
    return `chunk-${n}`;
  });

  const libSource = `
    async function produce(n) { "use step"; return n; }
    export async function* streamChunks(count) {
      for (let i = 0; i < count; i++) {
        yield await produce(i);
      }
    }
  `;
  const appSource = `
    export async function forAwaitGenWorkflow(count) {
      "use workflow";
      const out = [];
      for await (const chunk of streamChunks(count)) {
        out.push(chunk);
      }
      return out;
    }
  `;

  const compiledLib = await compileNodeContinuationModule(
    {
      source: libSource,
      filename: 'lib/stream-chunks.js',
      stepIds: { produce: stepId },
    },
    compilerMod
  );
  expect(compiledLib.ok).toBe(true);
  if (!compiledLib.ok) return;
  expect(compiledLib.compiled).toContain('streamChunks');
  expect(compiledLib.skipped).toEqual([]);

  const compiledApp = await compileNodeContinuation(
    {
      source: appSource,
      filename: 'workflows/for-await-gen.js',
      workflow: 'forAwaitGenWorkflow',
      stepIds: {},
    },
    compilerMod
  );
  expect(compiledApp.ok).toBe(true);
  if (!compiledApp.ok) return;

  const bundle =
    compiledLib.code
      .replace(/^\s*export /gm, '')
      .replace(
        /async function produce\([^)]*\)\s*\{[^}]*\}/,
        `const produce = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(stepId)});`
      ) +
    '\n' +
    compiledApp.code.replace(/^\s*export /gm, '') +
    `\nconst workflow = forAwaitGenWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  const decode = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const { world, start } = await setupOrchestratorRun(bundle, [3]);
  const store = storage();
  setWorld({ ...world.asWorld(), experimental_snapshots: store.snapshots });
  await world.deliver(start);
  await world.runUntilIdle(300);
  expect(await runResult(world)).toEqual(['chunk-0', 'chunk-1', 'chunk-2']);
  expect(stepCalls).toBe(3);
  expect(decode.mock.calls.length).toBeGreaterThanOrEqual(3);
});

it('reports compiled and skipped functions from compileNodeContinuationModule', async () => {
  const { compileNodeContinuationModule, loadModule } = await import(
    '../../../../builders/src/node-continuation-compiler.js'
  );
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const source = `
    export async function goodFn(x) {
      return await Promise.resolve(x + 1);
    }
    export async function badFn(...rest) {
      return await Promise.resolve(rest.length);
    }
  `;
  const result = await compileNodeContinuationModule(
    { source, filename: 'lib/diag.js', stepIds: {} },
    compilerMod
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.compiled).toEqual(['goodFn']);
  expect(result.skipped.length).toBe(1);
  expect(result.skipped[0].name).toBe('badFn');
  expect(result.skipped[0].reason.length).toBeGreaterThan(0);
});

it('restores compiled Saga closures, local classes, and async map across cold wakes', async () => {
  const { compileNodeContinuation, loadModule } = await import(
    '../../../../builders/src/node-continuation-compiler.js'
  );
  const wasmUrl = new URL(
    '../../../../builders/continuation-compiler/workflow_continuation_compiler.wasm',
    import.meta.url
  );
  const compilerMod = await loadModule(wasmUrl);

  const reserveId = 'step//saga//reserveSeats';
  const releaseId = 'step//saga//releaseSeats';
  const chargeId = 'step//saga//chargeCard';
  const fetchId = 'step//orders//fetchOrder';
  const sagaLog: string[] = [];

  registerStepFunction(reserveId, async (accountId: string, seats: number) => {
    sagaLog.push(`reserve:${accountId}:${seats}`);
    return `res_${accountId}_${seats}`;
  });
  registerStepFunction(
    releaseId,
    async (accountId: string, reservationId: string) => {
      sagaLog.push(`release:${accountId}:${reservationId}`);
      return `released:${reservationId}`;
    }
  );
  registerStepFunction(chargeId, async (shouldFail: boolean) => {
    sagaLog.push(`charge:${shouldFail}`);
    if (shouldFail) {
      const err = new Error('card declined');
      err.name = 'FatalError';
      (err as Error & { fatal: boolean }).fatal = true;
      throw err;
    }
    return 'charged';
  });
  registerStepFunction(fetchId, async (id: string) => ({
    id,
    status: id.startsWith('ok') ? 'completed' : 'pending',
  }));

  const sagaSource = `
    class AuditBox {
      constructor(tag) { this.tag = tag; this.entries = []; }
      add(item) { this.entries.push(item); }
      summary() { return this.tag + ':' + this.entries.join(','); }
    }
    async function reserveSeats(accountId, seats) { "use step"; return accountId; }
    async function releaseSeats(accountId, reservationId) { "use step"; return reservationId; }
    async function chargeCard(shouldFail) { "use step"; return shouldFail; }
    async function fetchOrder(id) { "use step"; return id; }
    export async function sagaWorkflow(accountId, seats, shouldFail) {
      "use workflow";
      let count = 0;
      const inc = (n) => { count += n; return count; };
      const get = () => count;
      const makeLabel = (prefix) => (msg) => prefix + ':' + msg;
      const label = makeLabel('saga');
      const box = new AuditBox(accountId);
      const compensations = [];
      try {
        const reservationId = await reserveSeats(accountId, seats);
        inc(1);
        box.add(reservationId);
        compensations.push(() => releaseSeats(accountId, reservationId));
        await chargeCard(shouldFail);
        let completed = 0;
        await Promise.all(['ok1', 'skip', 'ok2'].map(async (id) => {
          const order = await fetchOrder(id);
          if (order.status === 'completed') completed++;
        }));
        return {
          status: label('ok'),
          count: get(),
          audit: box.summary(),
          completed,
        };
      } catch (err) {
        for (const compensate of compensations.reverse()) {
          await compensate();
        }
        return {
          status: label('rolled_back'),
          count: get(),
          audit: box.summary(),
        };
      }
    }
  `;

  const compiled = await compileNodeContinuation(
    {
      source: sagaSource,
      filename: 'saga.js',
      workflow: 'sagaWorkflow',
      stepIds: {
        reserveSeats: reserveId,
        releaseSeats: releaseId,
        chargeCard: chargeId,
        fetchOrder: fetchId,
      },
    },
    compilerMod
  );
  expect(compiled.ok).toBe(true);
  if (!compiled.ok) return;

  // Replace step declarations with workflow-mode USE_STEP proxies and strip export
  const bundle =
    compiled.code
      .replace(/^\s*export /gm, '')
      .replace(
        /async function reserveSeats\([^)]*\)\s*\{[^}]*\}/,
        `const reserveSeats = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(reserveId)});`
      )
      .replace(
        /async function releaseSeats\([^)]*\)\s*\{[^}]*\}/,
        `const releaseSeats = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(releaseId)});`
      )
      .replace(
        /async function chargeCard\([^)]*\)\s*\{[^}]*\}/,
        `const chargeCard = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(chargeId)});`
      )
      .replace(
        /async function fetchOrder\([^)]*\)\s*\{[^}]*\}/,
        `const fetchOrder = globalThis[Symbol.for('WORKFLOW_USE_STEP')](${JSON.stringify(fetchId)});`
      ) + `\nconst workflow = sagaWorkflow;\n${registerWorkflow()}`;

  vi.stubEnv('WORKFLOW_NODE_CONTINUATIONS', '1');
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');

  // Case 1: Rollback path — checkpoints closures across reserveSeats -> chargeCard(true) -> catch rollback
  const decode1 = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const run1 = await setupOrchestratorRun(bundle, ['acct_1', 4, true]);
  const store1 = storage();
  setWorld({
    ...run1.world.asWorld(),
    experimental_snapshots: store1.snapshots,
  });
  await run1.world.deliver(run1.start);
  await run1.world.runUntilIdle(200);
  expect(await runResult(run1.world)).toEqual({
    status: 'saga:rolled_back',
    count: 1,
    audit: 'acct_1:res_acct_1_4',
  });
  expect(sagaLog).toEqual([
    'reserve:acct_1:4',
    'charge:true',
    'release:acct_1:res_acct_1_4',
  ]);
  expect(store1.sizes.length).toBeGreaterThan(0);
  expect(decode1).toHaveBeenCalled();

  // Case 2: Happy path — includes Promise.all(items.map(async ...)) with closed-over counter
  sagaLog.length = 0;
  const decode2 = vi.spyOn(continuationRuntime, 'decodeContinuationFrame');
  const run2 = await setupOrchestratorRun(bundle, ['acct_2', 2, false]);
  const store2 = storage();
  setWorld({
    ...run2.world.asWorld(),
    experimental_snapshots: store2.snapshots,
  });
  await run2.world.deliver(run2.start);
  await run2.world.runUntilIdle(200);
  expect(await runResult(run2.world)).toEqual({
    status: 'saga:ok',
    count: 1,
    audit: 'acct_2:res_acct_2_2',
    completed: 2,
  });
  expect(store2.sizes.length).toBeGreaterThan(0);
  expect(decode2).toHaveBeenCalled();
});

it('preserves TypedArray backing-buffer identity, overlap, and byte offsets across checkpoint restore', () => {
  const { context, globalThis: realm } = createContext({
    seed: 'typed-view-overlap',
    fixedTimestamp: 1_700_000_000_000,
  });
  const locals = runInContext(
    `(() => {
      const buf = new ArrayBuffer(12);
      const full = new Uint8Array(buf);
      for (let i = 0; i < 12; i++) full[i] = i + 1;
      const head = new Uint8Array(buf, 2, 4);
      const overlap = new Uint8Array(buf, 4, 4);
      const dv = new DataView(buf, 4, 4);
      return { buf, head, overlap, dv };
    })()`,
    context
  ) as {
    buf: ArrayBuffer;
    head: Uint8Array;
    overlap: Uint8Array;
    dv: DataView;
  };

  const encoded = encodeContinuationFrame(
    { pc: 1, locals: { ...locals } },
    realm
  );
  expect(encoded).toBeDefined();

  const fresh = createContext({
    seed: 'typed-view-overlap-restore',
    fixedTimestamp: 1_700_000_000_000,
  });
  const decoded = decodeContinuationFrame(encoded!, fresh.globalThis)
    .locals as {
    buf: ArrayBuffer;
    head: Uint8Array;
    overlap: Uint8Array;
    dv: DataView;
  };

  expect(decoded.head.buffer).toBe(decoded.buf);
  expect(decoded.overlap.buffer).toBe(decoded.buf);
  expect(decoded.dv.buffer).toBe(decoded.buf);
  expect(decoded.head.byteOffset).toBe(2);
  expect(decoded.overlap.byteOffset).toBe(4);
  expect(decoded.dv.byteOffset).toBe(4);
  expect([...decoded.head]).toEqual([3, 4, 5, 6]);
  expect([...decoded.overlap]).toEqual([5, 6, 7, 8]);
  // Writing through head mutates the shared backing buffer observed by overlap & dv
  decoded.head[2] = 99;
  expect(decoded.overlap[0]).toBe(99);
  expect(decoded.dv.getUint8(0)).toBe(99);
});

it('does not re-run an already-completed .finally() callback when restoring a checkpoint', async () => {
  const { decorateTrackedPromise } = await import('../../step.js');
  const { globalThis: realm } = createContext({
    seed: 'finally-settled',
    fixedTimestamp: 1_700_000_000_000,
  });

  let finallyRuns = 0;
  const onFinally = () => {
    finallyRuns += 1;
  };
  const base = decorateTrackedPromise(Promise.resolve('ok'), {
    kind: 'step',
    correlationId: 'step_finally_done',
    stepName: 'probe',
    settled: true,
    ok: true,
    value: 'ok',
  });
  const derived = base.finally(onFinally);
  expect(await derived).toBe('ok');
  expect(finallyRuns).toBe(1);

  const encoded = encodeContinuationFrame(
    { pc: 1, locals: { derived } },
    realm
  );
  expect(encoded).toBeDefined();

  const fresh = createContext({
    seed: 'finally-settled-restore',
    fixedTimestamp: 1_700_000_000_000,
  });
  const restored = decodeContinuationFrame(encoded!, fresh.globalThis)
    .locals as { derived: Promise<unknown> };
  expect(await restored.derived).toBe('ok');
  expect(finallyRuns).toBe(1);
});
