// Exercise the real SDK orchestrators and replay their unannotated, committed
// logs in a fresh Rust session. Shadow execution has no World access.
import assert from 'node:assert/strict';
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest';
import '../../packages/core/vitest.setup.ts';
import { registerStepFunction } from '../../packages/core/src/private.ts';
import { consumptionOrder } from '../../packages/core/src/runtime/spec9/consumption-order.ts';
import { setWorld } from '../../packages/core/src/runtime/world.ts';
import { dehydrateStepReturnValue } from '../../packages/core/src/serialization.ts';
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../packages/core/src/test-support/orchestrator-harness.ts';
import { loadBindings } from './bridge.mjs';
import { nodeGuest, QuickJS, quickGuest } from './guest.mjs';
import { transfer } from './handles.mjs';
import {
  audit,
  compileBundle,
  prepareEvents,
  prepareHistory,
  tokenGenerator,
} from './production.mjs';

let bindings;
let bodies = 0;
let attempts = 0;
const code = (fn) => `const workflow = ${fn.toString()};${registerWorkflow()}`;

async function parallel(n) {
  const start = Date.now();
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  const next = step('audit_next');
  const [a, b] = await Promise.all([next(n), next(n + 1)]);
  await globalThis[Symbol.for('WORKFLOW_SLEEP')](1000);
  return step('audit_save')(Date.now() - start >= 1000 ? a * 100 + b : -1);
}

async function readBody() {
  const response = new Response('streamed résumé', {
    status: 201,
    headers: { 'x-sample': 'body' },
  });
  // Invoke the durable method with an explicit receiver so the same log
  // can be produced by SDK versions with shadowing instance fields.
  return {
    status: response.status,
    text: await Response.prototype.text.call(response),
  };
}

async function frozenChanges(text) {
  const append = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('audit_frozen');
  const first = await append(null, 'first');
  const second = await append(first, text);
  const unchanged = await append(second, null);
  return [
    Object.isFrozen(first.items[0]),
    first.items[0] === second.items[0],
    unchanged === second,
    first.items.length,
    second.items[1].text,
  ];
}

async function boundCapture(offset) {
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  const add = step('audit_add', () => ({ offset })).bind({ base: 10 }, 3);
  return step('audit_invoke')(add, 5);
}

async function recoverFailure(n) {
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  try {
    await step('audit_reject')(n);
    return -1;
  } catch (error) {
    return step('audit_save')(error.cause.amount + 1);
  }
}

async function approval(n) {
  const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]({
    token: 'audit-approval',
  });
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  return step('audit_flaky')(n + (await hook));
}

async function repeatHook() {
  const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]({
    token: 'audit-approval',
  });
  const [a, b] = await Promise.all([hook, hook]);
  const last = await hook;
  return [a, b, last];
}

async function sequentialHook() {
  const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]({
    token: 'audit-approval',
  });
  return [await hook, await hook];
}

async function repeatedConflict() {
  const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]({
    token: 'audit-taken',
  });
  const pending = hook.then(null, (error) => error);
  const other = hook.then(null, (error) => error);
  const first = await pending;
  await globalThis[Symbol.for('WORKFLOW_USE_STEP')]('audit_save')(1);
  const later = await hook.then(null, (error) => error);
  return [first.name, first === (await other), first === later];
}

async function abortThenStep() {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal]);
  const save = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('audit_save');
  const before = await save(signal.aborted);
  controller.abort('stop');
  const after = await save(signal.reason);
  return [before, after];
}

async function reserveAndRelease() {
  const lock = globalThis[Symbol.for('WORKFLOW_LOCK')];
  const rate = globalThis[Symbol.for('WORKFLOW_RATE_LIMIT')];
  const slot = await lock('audit-lock');
  await rate({ key: 'audit-rate', limit: 1, period: 1000 });
  const release = await slot.release();
  const repeated = await slot.release();
  const controller = new AbortController();
  controller.abort('released');
  const saved = await globalThis[Symbol.for('WORKFLOW_USE_STEP')]('audit_save')(
    slot.fencingToken
  );
  return [saved, release.released, repeated.released];
}

async function structured(input) {
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  const saved = await step('audit_save')(input);
  return { code: saved.code, items: saved.items, active: false };
}

async function changeBytes(input) {
  const local = (value) =>
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.getPrototypeOf(value.items) === Array.prototype &&
    value.items[0] instanceof Uint8Array;
  const save = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('audit_save');
  const original = input.items[0][0];
  input.items[0][0]++;
  const received = await save(input);
  received.items[0][0]++;
  return { local: local(input) && local(received), original, input, received };
}

async function race(n) {
  const hook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')]({
    token: 'audit-race',
  });
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
  const received = hook.then((v) => v);
  const prepared = step('audit_next')(n);
  const winner = await Promise.race([received, prepared]);
  await Promise.all([received, prepared]);
  return step('audit_save')(winner);
}

async function receive(world, runId, value) {
  const [hook] = eventsOf(world, 'hook_created');
  assert.ok(hook);
  world.appendOutOfBand({
    eventType: 'hook_received',
    runId,
    correlationId: hook.correlationId,
    eventData: {
      token: hook.eventData.token,
      payload: await dehydrateStepReturnValue(value, runId, undefined),
    },
  });
}

async function compare(fn, world, runId, end = world.seq) {
  const run = await world.asWorld().runs.get(runId);
  const events = world.events.slice(0, end);
  const snapshot = await prepareHistory(run, events, end);
  const before = bodies;
  const wasm = await audit(snapshot, fn, bindings.wasm);
  const native = await audit(snapshot, fn, bindings.napi);
  assert.deepEqual(wasm, native);
  // Replay the same cuts through the live guest transport too, including
  // receipts, rejected jobs and resource decisions that need full frames.
  const program = compileBundle(code(fn), snapshot.vm, { hostCodec: true });
  assert.deepEqual(await audit(snapshot, program, bindings.wasm), wasm);
  assert.deepEqual(
    wasm.order,
    consumptionOrder(events).map((e) => Number(e.eventId.slice(5)))
  );
  assert.equal(bodies, before);
  if (end === world.seq && run.status === 'completed') {
    assert.equal(wasm.status, 'completed');
    assert.deepEqual(wasm.result, await runResult(world));
    assert.deepEqual(wasm.proposed, []);
    assert.deepEqual(wasm.pending, []);
  }
  return { report: wasm, snapshot };
}

async function reverseJoin(vm) {
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  const { world, runId, start } = await setupOrchestratorRun(
    code(parallel),
    [10],
    {},
    vm
  );
  await world.deliver(start);
  const steps = world.held.filter((h) => h.message.stepId);
  assert.equal(steps.length, 2);
  await world.deliver(steps[1]);
  await world.deliver(steps[0]);
  await world.runOnClock();
  assert.equal(await runResult(world), 1112);
  return { world, runId };
}

describe.runIf(process.env.WORKFLOW_CORE_REPLAY_CHECK === '1')(
  'production history shadow replay',
  () => {
    beforeAll(() => {
      bindings = loadBindings(undefined, { shadow: true });
      registerStepFunction('audit_next', async (n) => {
        bodies++;
        return n + 1;
      });
      registerStepFunction('audit_frozen', async (input, text) => {
        bodies++;
        if (text === null) return input;
        const items = [...(input?.items ?? []), Object.freeze({ text })];
        return Object.freeze({ items: Object.freeze(items) });
      });
      registerStepFunction('audit_save', async (value) => {
        bodies++;
        return value;
      });
      registerStepFunction(
        '__builtin_response_text',
        async function readText() {
          bodies++;
          return this.text();
        }
      );
      registerStepFunction('audit_add', async function add(a, b) {
        bodies++;
        const { closureVars } =
          globalThis[Symbol.for('WORKFLOW_STEP_CONTEXT_STORAGE')].getStore();
        return this.base + a + b + closureVars.offset;
      });
      registerStepFunction('audit_invoke', async (fn, value) => {
        bodies++;
        return fn(value);
      });
      registerStepFunction('audit_flaky', async (value) => {
        bodies++;
        if (++attempts === 1) throw Error('transient');
        return value;
      });
      registerStepFunction(
        'audit_reject',
        Object.assign(
          async (amount) => {
            bodies++;
            throw { amount };
          },
          { maxRetries: 1 }
        )
      );
    }, 180_000);
    beforeEach(() => {
      bodies = 0;
      attempts = 0;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_800_000_000_000);
      for (const key of [
        'ORCHESTRATOR_POLL_INTERVAL_MS',
        'ORCHESTRATOR_LINGER_MS',
        'ORCHESTRATOR_HOOK_LINGER_MS',
        'ORCHESTRATOR_WAIT_LINGER_MS',
        'OPTIMISTIC_INLINE_START',
        'QUICKJS_PARKED_CACHE_MAX_BYTES',
        'ALLOW_SPECULATIVE_DECISIONS',
      ])
        vi.stubEnv(`WORKFLOW_${key}`, '0');
    });
    afterEach(() => {
      setWorld(undefined);
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    it('only removes the implicit run correlation on step attribute events', async () => {
      const runId = 'wrun_1';
      const event = (correlationId, writer) => ({
        runId,
        correlationId,
        eventType: 'attr_set',
        createdAt: new Date(),
        eventData: { changes: [{ key: 'phase', value: 'active' }], writer },
      });
      const step = { type: 'step', stepId: 'step_1', attempt: 1 };
      const rows = await prepareEvents({ runId }, [
        event(runId, step),
        event('unrelated', step),
        event('attr_1', { type: 'workflow' }),
      ]);
      assert.deepEqual(
        rows.map((row) => row.correlationId),
        [undefined, 'unrelated', 'attr_1']
      );
    });

    it('forks the QuickJS bootstrap before module evaluation and binds each run separately', async () => {
      const program = (label, quickBootstrap = true) =>
        compileBundle(
          `
        const draw = Math.random();
        globalThis.count = (globalThis.count ?? 0) + 1;
        globalThis.__private_workflows = new Map([['workflow', async (input) => {
          const context = globalThis[Symbol.for('WORKFLOW_CONTEXT')];
          const header = new Headers([['x-run', context.workflowRunId]]);
          if (input === 'fail') throw Error('expected failure');
          if (input === 'owner') {
            const err = new Error('conflict', {cause: {request: 7}});
            err.name = 'HookConflictError';
            err.conflictingRunId = 'wrun_owner';
            throw err;
          }
          if (input === 'object') throw { kind: 'declined', detail: { amount: 42 } };
          return [${JSON.stringify(label)}, count, header.get('x-run'), input, draw, Math.random()];
        }]]);
      `,
          'quickjs',
          { hostCodec: true, quickBootstrap }
        );
      let failures = 0;
      const open = (bundle, runId, input, onError) =>
        quickGuest(
          [{ workflowName: 'workflow', workflowRunId: runId }, input],
          bundle,
          onError,
          tokenGenerator({
            runId,
            workflowName: 'workflow',
            deploymentId: 'app',
            epoch: 0,
          })
        );
      const run = (guest) => {
        try {
          return guest.runValue({
            Activate: { first_id: 0, turn: { now_ms: 1, jobs: [] } },
          })[1].Reply.result;
        } finally {
          guest.dispose();
        }
      };
      const a = program('A');
      const b = program('B');
      const first = await open(a, 'one', 'value');
      const [second, repeat, failed] = await Promise.all([
        open(b, 'two', 'next'),
        open(a, 'one', 'value'),
        open(b, 'three', 'fail', () => failures++),
      ]);
      assert.equal(second.boot, 'restored');
      assert.equal(repeat.boot, 'restored');
      assert.throws(() => run(failed), /expected failure/);
      assert.equal(failures, 1);
      const owner = await open(a, 'four', 'owner', () => failures++);
      assert.throws(() => run(owner), {
        name: 'HookConflictError',
        conflictingRunId: 'wrun_owner',
        cause: { request: 7 },
      });
      const object = await open(a, 'five', 'object', () => failures++);
      assert.throws(
        () => run(object),
        (error) => {
          assert.deepEqual(error, { kind: 'declined', detail: { amount: 42 } });
          return true;
        }
      );
      assert.equal(failures, 3);
      const next = run(second);
      assert.deepEqual(next.slice(0, 4), ['B', 1, 'two', 'next']);
      const original = run(first);
      assert.deepEqual(original.slice(0, 4), ['A', 1, 'one', 'value']);
      assert.notEqual(next[4], original[4]);
      assert.deepEqual(run(repeat), original);
      assert.deepEqual(
        run(await open(program('A', false), 'one', 'value')),
        original
      );
      const restore = vi
        .spyOn(QuickJS, 'restore')
        .mockRejectedValueOnce(Error('restore failed'));
      try {
        const cold = await open(a, 'one', 'value');
        assert.equal(cold.boot, 'fresh');
        assert.deepEqual(run(cold), original);
      } finally {
        restore.mockRestore();
      }
    });
    for (const vm of ['node', 'quickjs']) {
      it(`${vm}: matches guest CBOR bytes without sharing mutable arguments or activations`, async () => {
        const bytes = new Uint8Array([7]);
        const argument = { items: [bytes] };
        const run = async (hostCodec) => {
          const program = compileBundle(code(changeBytes), vm, { hostCodec });
          const guest = await (vm === 'node' ? nodeGuest : quickGuest)(
            [{ workflowName: 'workflow' }, argument],
            program
          );
          const activate = (jobs) => {
            const frame = {
              Activate: { first_id: 1, turn: { now_ms: 0, jobs } },
            };
            return Buffer.from(
              hostCodec
                ? transfer.encode(guest.runValue(frame))
                : guest.runBinary(transfer.encode(frame))
            );
          };
          try {
            const start = activate([]);
            const end = activate([{ id: 1, value: argument }]);
            assert.equal(bytes[0], 7);
            const [, { Reply }] = transfer.decode(end);
            assert.equal(Reply.result.local, true);
            assert.equal(Reply.result.original, 7);
            assert.equal(Reply.result.input.items[0][0], 8);
            assert.equal(Reply.result.received.items[0][0], 8);
            return [start, end];
          } finally {
            guest.dispose();
          }
        };
        assert.deepEqual(await run(true), await run(false));
      });
      it(`${vm}: applies committed patches without losing identity or mutating the base`, async () => {
        const text = 'shared run input '.repeat(24);
        const { world, runId, start } = await setupOrchestratorRun(
          code(frozenChanges),
          [text],
          {},
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.deepEqual(await runResult(world), [true, true, true, 1, text]);
        const { snapshot } = await compare(frozenChanges, world, runId);
        const outputs = snapshot.history.events
          .filter((e) => e.eventType === 'step_completed')
          .map((e) => e.eventData.result.data);
        assert.deepEqual(
          outputs.map((record) => record.kind),
          ['full', 'patch', 'ref']
        );
        assert.equal(outputs[1].base, outputs[0].version);
        assert.equal(outputs[2].version, outputs[1].version);
        outputs[1].base = 'missing';
        await assert.rejects(
          audit(snapshot, frozenChanges, bindings.wasm),
          /Missing workflow state base/
        );
        assert.equal(bodies, 3);
      });
      it(`${vm}: replays a durable body read without opening another reader`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(readBody),
          [],
          {},
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.deepEqual(await runResult(world), {
          status: 201,
          text: 'streamed résumé',
        });
        const { snapshot } = await compare(readBody, world, runId);
        const recorded = snapshot.history.events.find(
          (e) =>
            e.eventData?.stepName === '__builtin_response_text' &&
            e.eventData.input
        );
        const receiver = recorded.eventData.input.data.thisVal;
        assert.equal(receiver.type, 'js.Response');
        receiver.data.body.data.bodyInit = 'different';
        await assert.rejects(
          audit(snapshot, readBody, bindings.napi),
          /creation diverged/
        );
        assert.equal(bodies, 1);
      });
      it(`${vm}: shadow checks bound receivers, partial arguments and captures without executing the step`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(boundCapture),
          [7],
          {},
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.equal(await runResult(world), 25);
        const { snapshot } = await compare(boundCapture, world, runId);
        for (const change of [
          (d) => {
            d.closureVars.offset++;
          },
          (d) => {
            d.boundThis.base++;
          },
          (d) => {
            d.boundArgs[0]++;
          },
        ]) {
          const altered = structuredClone(snapshot);
          const step = altered.history.events.find(
            (e) => e.eventData?.stepName === 'audit_invoke' && e.eventData.input
          );
          change(step.eventData.input[0].data);
          await assert.rejects(
            audit(altered, boundCapture, bindings.wasm),
            /creation diverged/
          );
        }
        assert.equal(bodies, 2);
      });
      it(`${vm}: replays a controller's two draws and synchronous composite signal`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(abortThenStep),
          [],
          {},
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.equal(eventsOf(world, 'hook_received').length, 1);
        assert.deepEqual(await runResult(world), [false, 'stop']);
        await compare(abortThenStep, world, runId);
      });
      it(`${vm}: a lock release shares its acquisition ID and consumes no draw`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(reserveAndRelease),
          [],
          { runSpecVersion: 11 },
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.equal(eventsOf(world, 'lock_released').length, 1);
        assert.equal(eventsOf(world, 'rate_acquired').length, 1);
        assert.deepEqual(await runResult(world), [1, true, true]);
        await compare(reserveAndRelease, world, runId);
      });
      it(`${vm}: a conflict rejects pending and later payload awaits with the same error`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(repeatedConflict),
          [],
          { takenHookTokens: ['audit-taken'] },
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.deepEqual(await runResult(world), [
          'HookConflictError',
          true,
          true,
        ]);
        await compare(repeatedConflict, world, runId);
      });
      it.each([
        false,
        true,
      ])(`${vm}: reusable hook delivers null then another receipt (concurrent=%s)`, async (concurrent) => {
        const read = concurrent ? repeatHook : sequentialHook;
        const { world, runId, start } = await setupOrchestratorRun(
          code(read),
          [],
          {},
          vm
        );
        await world.deliver(start);
        await receive(world, runId, null);
        await receive(world, runId, 42);
        world.enqueue(ORCHESTRATOR_QUEUE, { runId });
        await world.runOnClock();
        assert.deepEqual(
          await runResult(world),
          concurrent ? [null, null, 42] : [null, 42]
        );
        const { report } = await compare(read, world, runId);
        assert.equal(report.activations.length, 3);
      });
      it.each([
        10, 11,
      ])(`${vm}: common event subset on spec %i with structured values`, async (runSpecVersion) => {
        const input = { code: 'α', items: [1, null, { cost: 4.5 }] };
        const { world, runId, start } = await setupOrchestratorRun(
          code(structured),
          [input],
          { runSpecVersion },
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        const { report, snapshot } = await compare(structured, world, runId);
        assert.equal(snapshot.history.specVersion, runSpecVersion);
        assert.deepEqual(report.result, { ...input, active: false });
        assert.equal(bodies, 1);
      });
      it(`${vm}: retry exhaustion rejects the guest promise and permits recovery`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(recoverFailure),
          [41],
          {},
          vm
        );
        await world.deliver(start);
        await world.runOnClock();
        assert.equal(await runResult(world), 42);
        assert.equal(eventsOf(world, 'step_failed')[0].eventData.attempt, 2);
        const { report } = await compare(recoverFailure, world, runId);
        assert.equal(report.retries, 1);
        assert.equal(report.activations.length, 3);
        assert.equal(bodies, 3);
      });
      it(`${vm}: background fan-out, reverse completion, timer and next decision`, async () => {
        const { world, runId } = await reverseJoin(vm);
        const completions = eventsOf(world, 'step_completed');
        assert.equal(
          completions[0].correlationId,
          eventsOf(world, 'step_created')[1].correlationId
        );
        const save = eventsOf(world, 'step_created')[2];
        const { report } = await compare(
          parallel,
          world,
          runId,
          world.events.indexOf(save)
        );
        assert.equal(report.proposed.length, 1);
        assert.equal(report.proposed[0].correlationId, save.correlationId);
        assert.deepEqual(report.proposed[0].effect.Step, {
          id: 3,
          name: 'audit_save',
          input: [1112],
        });
        assert.equal((await compare(parallel, world, runId)).report.starts, 3);
        assert.equal(bodies, 3);
      });
      it(`${vm}: hook receipt, inline retry handed to background and completion`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(approval),
          [37],
          {},
          vm
        );
        await world.deliver(start);
        await receive(world, runId, 5);
        world.enqueue(ORCHESTRATOR_QUEUE, { runId });
        await world.runOnClock();
        assert.equal(await runResult(world), 42);
        assert.equal(attempts, 2);
        const failed = eventsOf(world, 'step_retrying')[0];
        const { report } = await compare(
          approval,
          world,
          runId,
          world.events.indexOf(failed) + 1
        );
        assert.equal(
          report.pending.find((op) => op.effect.Step).retryAfter,
          +failed.eventData.retryAfter
        );
        assert.deepEqual(report.proposed, []);
        const complete = await compare(approval, world, runId);
        assert.equal(complete.report.starts, 2);
        assert.equal(complete.report.retries, 1);
        assert.equal(complete.report.activations.length, 3);
      });
      it(`${vm}: cancellation closes a blocked run`, async () => {
        const { world, runId, start } = await setupOrchestratorRun(
          code(approval),
          [37],
          {},
          vm
        );
        await world.deliver(start);
        world.appendOutOfBand({ eventType: 'run_cancelled', runId });
        const { report } = await compare(approval, world, runId);
        assert.equal(report.status, 'cancelled');
        assert.deepEqual(report.pending, []);
        assert.equal(bodies, 0);
      });
    }
    it.each([
      false,
      true,
    ])('a receipt lands below an inline outcome, speculative=%s', async (allow) => {
      vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', allow ? '1' : '0');
      let raced = false;
      const { world, runId, start } = await setupOrchestratorRun(
        code(race),
        [40],
        {
          async beforeCreate(event) {
            if (raced || event.eventType !== 'step_completed') return;
            raced = true;
            await receive(world, runId, 17);
          },
        }
      );
      await world.deliver(start);
      await world.runOnClock();
      assert.equal(raced, true);
      assert.equal(await runResult(world), allow ? 41 : 17);
      const { report } = await compare(race, world, runId);
      assert.equal(
        report.order.some((slot, i) => slot !== i + 1),
        allow
      );
      assert.equal(bodies, 2);
    });
    it('rejects mismatched calls, changed arguments, holes, and changed outcomes', async () => {
      const { world, runId } = await reverseJoin('node');
      const { snapshot } = await compare(parallel, world, runId);
      for (const mutate of [
        (events) => {
          events[2].correlationId = events[3].correlationId;
        },
        (events) => {
          events[2].eventData.input = -10;
        },
        (events) => {
          events[3].eventId = events[2].eventId;
        },
        (events) => {
          events[2].runId = 'other';
        },
        (events) => {
          events.find(
            (event) => event.eventType === 'wait_created'
          ).eventData.resumeAt += 1n;
        },
        (events) => {
          events.at(-1).eventData.output = 7;
        },
      ]) {
        const changed = structuredClone(snapshot);
        mutate(changed.history.events);
        await assert.rejects(
          audit(changed, parallel, bindings.wasm),
          /slot \d+:/
        );
      }
    });
  }
);
