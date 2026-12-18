// Opt-in Vitest benchmark. No adapter or switch is shipped in the SDK.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import '../../packages/core/vitest.setup.ts';
import { registerStepFunction } from '../../packages/core/src/private.ts';
import { ReplayPayloadCache } from '../../packages/core/src/replay-payload-cache.ts';
import * as quick from '../../packages/core/src/runtime/quickjs-runtime.ts';
import { setWorld } from '../../packages/core/src/runtime/world.ts';
import { workflowEntrypoint } from '../../packages/core/src/runtime.ts';
import { encodeWithFormatPrefix } from '../../packages/core/src/serialization/format.ts';
import { SerializationFormat } from '../../packages/core/src/serialization/types.ts';
import {
  dehydrateStepArguments,
  dehydrateStepReturnValue,
} from '../../packages/core/src/serialization.ts';
import { AppendOnlyWorld } from '../../packages/core/src/test-support/append-only-world.ts';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../packages/core/src/test-support/orchestrator-harness.ts';
import * as node from '../../packages/core/src/workflow.ts';
import { loadBindings } from './bridge.mjs';
import { workflow } from './guest.mjs';
import { replay } from './spec9.mjs';

const code = `const workflow = ${workflow.toString()};${registerWorkflow()}`;
const samples = [];
let bindings;
let nextCalls = 0;
let saves = [];
let calls;

async function capture(vm, size) {
  vi.setSystemTime(1_800_000_000_000);
  nextCalls = 0;
  const { world, runId, start } = await setupOrchestratorRun(
    code,
    [size],
    {},
    vm
  );
  await world.deliver(start);
  assert.equal(nextCalls, size);
  const wait = eventsOf(world, 'wait_created')[0];
  assert.ok(wait, `Missing timer: ${JSON.stringify(world.events.at(-1))}`);
  const timer = world.held.find((h) => h.message.waitContinuation);
  assert.ok(timer);
  const run = await world.asWorld().runs.get(runId);
  vi.setSystemTime(new Date(wait.eventData.resumeAt));
  return { run, events: world.events, timer };
}

// Record the World work on the path to step entry separately from the writes
// after it. The two list/get requests can race, so compare counts, not order.
function instrument(world) {
  calls = [];
  const view = world.asWorld();
  for (const [target, methods] of [
    [view.runs, ['get']],
    [view.events, ['list', 'create', 'createBatch']],
    [view, ['getEncryptionKeyForRun', 'queue', 'queueBatch']],
  ]) {
    for (const method of methods) {
      const original = target[method];
      if (!original) continue;
      target[method] = function (...args) {
        calls.push(method);
        return original.apply(this, args);
      };
    }
  }
  return view;
}

async function measure(vm, binding, fixture) {
  const world = new AppendOnlyWorld({});
  world.seedLog({ ...fixture.run }, fixture.events);
  setWorld(instrument(world));
  await workflowEntrypoint(code)(new Request('https://example.test'));
  const { queueName, message } = fixture.timer;
  const timer = world.enqueue(queueName, structuredClone(message));
  const [module, entry] =
    vm === 'node' ? [node, 'replayWorkflow'] : [quick, 'startQuickJSWorkflow'];
  const original = module[entry];
  const timings = {};
  const spy = vi.spyOn(module, entry).mockImplementation(async (options) => {
    assert.ok(!options.existingSnapshot);
    const start = performance.now();
    const result =
      binding === 'typescript'
        ? await original(options)
        : await replay(options, vm, bindings[binding], timings);
    timings.replayMs = performance.now() - start;
    return result;
  });
  nextCalls = 0;
  saves = [];
  calls.length = 0;
  try {
    const start = performance.now();
    await world.deliver(timer);
    const deliveryMs = performance.now() - start;
    const suffix = world.events.slice(fixture.events.length);
    assert.equal(spy.mock.calls.length, 1);
    assert.equal(nextCalls, 0);
    assert.equal(
      saves.length,
      1,
      `Expected a single save: ${JSON.stringify(suffix.at(-1))}`
    );
    assert.equal(await runResult(world), saves[0].value);
    assert.deepEqual(
      suffix.map((e) => e.eventType),
      ['wait_completed', 'step_started', 'step_completed', 'run_completed']
    );
    return {
      timerToBodyMs: saves[0].at - start,
      deliveryMs,
      ...timings,
      outcome: {
        value: saves[0].value,
        beforeBody: calls.slice(0, saves[0].callCount).sort(),
        events: suffix.map((e) => [e.eventType, e.correlationId]),
        writes: world.createCalls,
        lists: world.listCalls.length,
        queue: world.queueCalls.length,
      },
    };
  } finally {
    spy.mockRestore();
  }
}

function report(vm, size, binding) {
  const rows = samples.filter(
    (r) => r.vm === vm && r.size === size && r.binding === binding
  );
  const median = (field) => {
    const values = rows.map((r) => r[field]).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return ((values[mid] + values[values.length - 1 - mid]) / 2).toFixed(3);
  };
  const translation =
    binding === 'typescript' ? '' : ` translation=${median('translateMs')}`;
  console.error(
    `${vm} n=${size} ${binding} (ms): timer-to-body=${median('timerToBodyMs')} replay=${median('replayMs')}${translation} delivery=${median('deliveryMs')}`
  );
}

describe.runIf(process.env.WORKFLOW_CORE_DELIVERY_BENCH === '1')(
  'matched delivery',
  () => {
    beforeAll(() => {
      assert(Number.isSafeInteger(rounds) && rounds > 0);
      assert(sizes.every((size) => Number.isSafeInteger(size) && size >= 0));
      // A cold Cargo build of both bindings can exceed Vitest's hook default.
      bindings = loadBindings();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', '0');
      vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '0');
      vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', '0');
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS', '0');
      vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
      registerStepFunction('next', async (value) => {
        nextCalls++;
        return value + 1;
      });
      registerStepFunction('save', async (value) => {
        saves.push({ at: performance.now(), value, callCount: calls.length });
        return value;
      });
    }, 180_000);

    afterAll(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      setWorld(undefined);
      if (process.env.BENCH_OUT && samples.length === 6 * sizes.length * rounds)
        writeFileSync(process.env.BENCH_OUT, JSON.stringify(samples));
    });

    const sizes = (process.env.BENCH_LOG_SIZES ?? '0,100,1000')
      .split(',')
      .map(Number);
    const rounds = Number(process.env.BENCH_ITERATIONS ?? 6);
    for (const vm of ['node', 'quickjs']) {
      it.each(sizes)(`${vm} timer after %i steps`, async (size) => {
        const fixture = await capture(vm, size);
        const cases = ['typescript', 'wasm', 'napi'];
        let reference;
        for (let round = 0; round <= rounds; round++) {
          for (const binding of cases) {
            const row = await measure(vm, binding, fixture);
            assert.equal(row.outcome.value, size);
            reference ??= row.outcome;
            assert.deepEqual(row.outcome, reference);
            if (round) samples.push({ vm, binding, size, round, ...row });
          }
          cases.push(cases.shift());
        }
        for (const binding of cases) report(vm, size, binding);
      }, 300_000);
    }

    // Outside the timed rounds: a decoder that infers arguments from the
    // incrementing fixture instead of reading history would pass every race.
    it('checks recorded inputs and uses actual results on plain and wrapped replays', async () => {
      const { run, events } = await capture('node', 1);
      const wait = events.at(-1);
      events.push({
        eventType: 'wait_completed',
        correlationId: wait.correlationId,
        createdAt: new Date(),
      });
      const start = events.find((e) => e.eventType === 'step_started');
      const end = events.find((e) => e.eventType === 'step_completed');
      const input = start.eventData.input;
      const changed = await dehydrateStepArguments({ args: [99] }, run.runId);
      const result = await dehydrateStepReturnValue(-17, run.runId);
      const gzip = (bytes) =>
        encodeWithFormatPrefix(SerializationFormat.GZIP, gzipSync(bytes));
      for (const encode of [(bytes) => bytes, gzip]) {
        start.eventData.input = encode(input);
        end.eventData.result = encode(result);
        const cache = new ReplayPayloadCache();
        await cache.prewarm(run, events);
        const options = { workflowRun: run, events, replayPayloadCache: cache };
        const suspended = await replay(options, 'node', bindings.wasm, {});
        assert.deepEqual(suspended.suspension.items[0].args, [-17]);
        start.eventData.input = encode(changed);
        await assert.rejects(
          replay(options, 'node', bindings.wasm, {}),
          /turn 0: replay diverged/
        );
      }
    });
  }
);
