// The scenario World accepts individual events. Exercise the same Rust
// planner against the SDK's batch-capable test World as a separate check.
import assert from 'node:assert/strict';
import { beforeAll, describe, it } from 'vitest';
import '../../packages/core/vitest.setup.ts';
import { isRunAheadLiveOrderDisabledFor } from '../../packages/core/dist/runtime/spec9/run-ahead.js';
import { AppendOnlyWorld } from '../../packages/core/src/test-support/append-only-world.ts';
import { WorkflowWorldError } from '../../packages/errors/dist/index.js';
import { loadBindings } from './bridge.mjs';
import { transfer } from './handles.mjs';
import { planStepsAndWaits } from './live-creation.mjs';
import {
  analyzeLogSteps,
  createWaitTimerSender,
  decide,
  planInline,
  planStart,
} from './live-dispatch.mjs';
import { currentDriver, simulatorHandler } from './live-workflow.mjs';
import { InBandWriter } from './live-writer.mjs';

const run = {
  runId: 'wrun_batch',
  workflowName: 'fanOut',
  status: 'running',
  input: new Uint8Array(),
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deploymentId: 'build',
  specVersion: 9,
};
const wait = (id) => ({
  eventType: 'wait_created',
  correlationId: id,
  specVersion: 9,
  eventData: { resumeAt: new Date(100_000) },
});
let bindings;

function scoped(create, body) {
  const driver = create && {
    create,
    batchCreations: true,
    stats: { writePlans: 0, creations: 0, superseded: 0, timerMessages: 0 },
  };
  return simulatorHandler(body, driver)();
}

function setup(options = {}) {
  const store = new AppendOnlyWorld(options);
  store.seedRun(run);
  const writer = new InBandWriter(store.asWorld(), run.runId);
  writer.adoptSnapshot({ seq: 1, seqInBand: 1 });
  return { writer, store };
}

async function fanout(failure) {
  const { store, writer } = setup({
    refuseBatched(event) {
      if (event.correlationId === 'step_3' && failure)
        return { status: failure, error: 'test-refusal', message: 'injected' };
    },
  });
  const accepted = [];
  const folded = [];
  writer.onAccepted = (event) => accepted.push(event.correlationId);
  const items = Array.from({ length: 65 }, (_, i) => ({
    type: 'step',
    correlationId: `step_${i}`,
    stepName: 'next',
    args: [i],
  }));
  items.splice(1, 0, {
    type: 'wait',
    correlationId: 'wait_0',
    resumeAt: new Date(100_000),
  });
  const plan = await planStepsAndWaits({
    suspension: { items, globalThis },
    writer,
    run,
    inlineSlots: 2,
    creatorMessageId: 'msg_1',
    eventCount: () => 1,
    compression: false,
    onCommitted: ({ event }) => folded.push(event.correlationId),
  });
  if (failure === 503) {
    await assert.rejects(plan.commit(), (error) => error.status === 503);
    assert.deepEqual(
      store.batches.map((b) => b.length),
      [64]
    );
  } else {
    const result = await plan.commit();
    assert.deepEqual(
      store.batches.map((b) => b.length),
      [64, 2]
    );
    assert.equal(result.createdSteps.length, failure ? 64 : 65);
    assert.equal(result.createdWaits.length, 1);
  }
  assert.deepEqual(accepted, folded);
  assert.equal(accepted.includes('step_3'), !failure);
  assert.equal(accepted.includes('step_4'), true);
  assert.equal(writer.expectedSeqInBand, store.seqInBand);
  return {
    accepted,
    batches: store.batches,
    positions: store.reportSpans,
    seq: store.seq,
    expected: writer.expectedSeqInBand,
  };
}

function start(id) {
  return {
    eventType: 'step_started',
    specVersion: 9,
    correlationId: id,
    eventData: {
      inline: true,
      attempt: 1,
      stepName: id,
      workflowName: run.workflowName,
      input: new Uint8Array([1]),
    },
  };
}

async function dependentWrites(barrier, refuse, resume = false) {
  const { store, writer } = setup({
    batchOutcomeBarrier: barrier,
    beforeCreate(data, _params, info) {
      if (!info?.batch && refuse && data.eventType === 'step_completed')
        throw new WorkflowWorldError('refused', { status: 409 });
    },
    refuseBatched(data) {
      if (refuse && data.eventType === 'step_completed')
        return { status: 409, error: 'refused', message: 'refused outcome' };
    },
  });
  await writer.create(start('step_a'));
  const accepted = [];
  writer.onAccepted = (event) => accepted.push(event.eventType);
  const verified = [];
  const mark = { occurredAt: new Date(10_000), consumedThrough: 2 };
  const first = writer.createAhead(
    {
      eventType: 'step_completed',
      correlationId: 'step_a',
      specVersion: 9,
      eventData: { stepName: 'step_a', result: new Uint8Array([2]) },
    },
    { eventCount: 2, ...mark },
    (result) => verified.push(result.event.eventType)
  );
  // The next decision is made by a resumed workflow, not by the
  // synchronous continuation of the caller that queued the outcome.
  if (resume) await Promise.resolve();
  const dependent = writer.createBatchAhead(
    [{ event: start('step_b'), ...mark }],
    { eventCount: 2 },
    (answer) => {
      assert.equal(answer.results.length, 1);
      verified.push(answer.results[0].event.eventType);
    }
  );
  const results = await Promise.allSettled([first, dependent]);
  await writer.idle();
  assert.deepEqual(
    results.map((r) => r.status),
    Array(2).fill(refuse ? 'rejected' : 'fulfilled')
  );
  assert.equal(writer.isStopped, refuse);
  assert.deepEqual(accepted, refuse ? [] : ['step_completed', 'step_started']);
  assert.deepEqual(verified, accepted);
  assert.equal(store.batches.length, Number(barrier));
  assert.equal(
    store.events.some((e) => e.correlationId === 'step_b'),
    !refuse
  );
  return {
    accepted,
    verified,
    batches: store.batches,
    expected: writer.expectedSeqInBand,
    log: store.events
      .slice(2)
      .map((e) => [
        e.eventId,
        e.eventType,
        e.consumedThrough,
        e.eventType === 'noop' ? null : +e.createdAt,
      ]),
  };
}

describe.runIf(process.env.WORKFLOW_CORE_REPLAY_CHECK === '1')(
  'spec 9 creation batches',
  () => {
    beforeAll(() => {
      bindings = loadBindings(undefined, { simulator: true });
    }, 180_000);
    it('uses the same startup decisions in native Core, WASM and the TypeScript reference', async () => {
      const first = {
        canProject: true,
        hasInput: true,
        startHook: false,
        prefetched: false,
        attempt: 1,
        deliveryCount: 1,
        ageMs: 0,
        recovering: false,
        step: false,
        hook: false,
        timer: false,
        optimisticDisabled: false,
      };
      const step = {
        optimistic: true,
        optimisticDisabled: false,
        exposed: false,
        mayInline: true,
        steps: 1,
        inline: 1,
        inlineReplaySafe: true,
        failures: 0,
        waits: 0,
        batchAvailable: false,
      };
      for (const create of Object.values(bindings)) {
        await scoped(create, async () => {
          const dispatches = [];
          currentDriver().observeDispatch = (input) =>
            dispatches.push(Object.keys(input)[0]);
          for (const [changes, expected] of [
            [{}, 'overlap'],
            [{ ageMs: 15_000 }, 'overlap'],
            [{ ageMs: undefined, deliveryCount: undefined }, 'overlap'],
            [{ prefetched: true }, 'overlap'],
            [{ optimisticDisabled: true }, 'overlap'],
            [{ startHook: true }, 'admitHook'],
            [{ startHook: true, prefetched: true }, 'load'],
            [{ ageMs: 15_001 }, 'load'],
            [{ ageMs: 2 ** 33 }, 'load'],
            [{ canProject: false }, 'load'],
            [{ turbo: false }, 'load'],
            [{ hasInput: false }, 'load'],
            [{ deliveryCount: 2 }, 'load'],
            [{ attempt: 2 }, 'load'],
            [{ recovering: true }, 'load'],
            [{ step: true }, 'load'],
            [{ hook: true }, 'load'],
            [{ timer: true }, 'load'],
          ]) {
            const facts = { ...first, ...changes };
            const plan = planStart(facts);
            assert.equal(plan.start, expected);
            assert.equal(
              plan.projectedStartSlot,
              expected === 'overlap' ? 2 : null
            );
            assert.deepEqual(
              plan,
              await scoped(undefined, () => planStart(facts))
            );
            assert.equal(dispatches.pop(), 'startup');
          }
          for (const [changes, expected] of [
            [{}, 'optimistic'],
            [{ steps: 2 }, 'fanOut'],
            [{ batchAvailable: true }, 'batch'],
            [{ optimistic: false, batchAvailable: true }, 'batch'],
            [{ optimisticDisabled: true, batchAvailable: true }, 'await'],
            [{ inlineReplaySafe: false, batchAvailable: true }, 'await'],
            [{ failures: 1 }, 'await'],
            [{ waits: 1 }, 'await'],
            [{ inline: 0 }, 'await'],
            [{ mayInline: false }, 'await'],
            [{ exposed: true }, 'await'],
          ]) {
            const facts = { ...step, ...changes };
            const plan = planInline(facts);
            assert.equal(plan.creation, expected);
            assert.deepEqual(
              plan,
              await scoped(undefined, () => planInline(facts))
            );
            assert.equal(dispatches.pop(), 'inline');
          }
          // A hook/wait permanently ends optimistic starts for this delivery.
          const blocked = planInline({ ...step, exposed: true });
          assert.equal(
            planInline({ ...step, optimistic: blocked.optimistic }).creation,
            'await'
          );
        });
      }
    });
    it('accepts implicit hosted lifecycle correlations without relaxing operation identities', async () => {
      for (const create of Object.values(bindings)) {
        await scoped(create, async () => {
          const { writer } = setup();
          let slot = 1;
          writer.world.events.create = async (runId, request) => ({
            event: {
              ...request,
              runId,
              eventId: `evnt_${String(++slot).padStart(26, '0')}`,
              correlationId: runId,
              createdAt: new Date(),
            },
          });
          await writer.create({ eventType: 'run_started', specVersion: 11 });
          await writer.create({ eventType: 'run_completed', specVersion: 9 });
          assert.equal(writer.expectedSeqInBand, 3);
          await assert.rejects(
            writer.create(wait('wait_1')),
            /invalid write receipt/
          );
        });
      }
    });
    it('rearms a moved rate reservation without resending its sibling', async () => {
      for (const create of Object.values(bindings)) {
        await scoped(create, async () => {
          const sent = [];
          const sender = createWaitTimerSender({
            mayHoldCoalescedTimer: false,
            queue: async ({ correlationId }, _, key) =>
              sent.push([correlationId, key]),
          });
          const resumeAtMs = Date.now() + 60000;
          const first = { kind: 'rate', correlationId: 'rate_a', resumeAtMs };
          const other = { ...first, correlationId: 'rate_b' };
          await sender.sendAll([first, other]);
          sender.release(first.correlationId);
          assert.equal(sender.claimed(first.correlationId), false);
          assert.equal(sender.claimed(other.correlationId), true);
          await sender.sendAll([
            { ...first, resumeAtMs: resumeAtMs + 60000 },
            other,
          ]);
          assert.deepEqual(
            sent.map(([id]) => id),
            ['rate_a', 'rate_b', 'rate_a']
          );
          assert.notEqual(sent[0][1], sent[2][1]);
        });
      }
    });
    it('isolates overlapping deliveries and retires failed sessions before reuse', async () => {
      for (const create of Object.values(bindings)) {
        const claim = () => decide({ reserve: ['wait_a'] });
        await scoped(create, async () => {
          assert.deepEqual(claim(), [0]);
          let abandoned, lateOpen;
          await assert.rejects(
            scoped(create, () => {
              assert.deepEqual(claim(), [0]);
              lateOpen = currentDriver().create;
              abandoned = setup().writer;
              abandoned.observeSlot(7);
              throw Error('abandon delivery');
            }),
            /abandon delivery/
          );
          await scoped(create, () => {
            assert.deepEqual(claim(), [0]);
            if (create === bindings.wasm)
              assert.equal(currentDriver().dispatch.reused, true);
            const { writer } = setup();
            assert.throws(lateOpen, /closed simulator delivery/);
            assert.throws(
              () => abandoned.observeSlot(8),
              /closed simulator session/
            );
            assert.equal(writer.predictNextSlot(), 2);
            assert.deepEqual(claim(), []);
          });
          assert.deepEqual(claim(), []);
        });
      }
    });
    it('requires exactly one CBOR command per frame on both transports', () => {
      for (const create of Object.values(bindings)) {
        const session = create();
        try {
          const command = Buffer.concat([
            Buffer.from('LQ'),
            transfer.encode([1, { retention: 2 }]),
          ]);
          const extra = session.advance(
            Buffer.concat([command, Buffer.from([0])])
          );
          assert.match(extra.toString(), /^E.*trailing CBOR/);
          assert.equal(session.advance(command.subarray(0, -1))[0], 69);
          assert.equal(session.advance(command)[0], 81);
        } finally {
          session.close();
        }
      }
    });
    it('bounds idle Wasm memory and detaches returned frames from reused instances', () => {
      const create = bindings.wasm;
      const leases = Array.from({ length: 6 }, create);
      for (const lease of leases) lease.close();
      assert.equal(create.snapshot().idle, 4);
      const small = Buffer.from([76, 67, 0, 0, 0, 32]);
      const first = create();
      const saved = first.advance(small);
      first.close();
      first.close();
      const next = create();
      assert.equal(next.reused, true);
      assert.throws(() => first.advance(small), /closed simulator session/);
      const large = Buffer.from(small);
      large.writeUInt32BE(2 * 1024 * 1024, 2);
      assert.equal(next.advance(large).length, 2 * 1024 * 1024);
      assert.deepEqual(saved, Buffer.alloc(32));
      next.close();
      assert.equal(create.snapshot().idle, 3);
    });
    it('rebuilds the step index when repair replaces an event at the same slot', async () => {
      for (const create of Object.values(bindings))
        await scoped(create, async () => {
          const log = [
            { ...start('step_a'), createdAt: new Date(1), eventId: 'slot1' },
          ];
          assert.equal(analyzeLogSteps(log)[0].runnableInline, true);
          log.push({
            eventType: 'step_completed',
            correlationId: 'step_a',
            eventId: 'slot2',
            createdAt: new Date(2),
          });
          assert.deepEqual(analyzeLogSteps(log), []);
          log[1] = {
            eventType: 'noop',
            eventId: 'slot2',
            createdAt: new Date(2),
          };
          assert.equal(analyzeLogSteps(log)[0].runnableInline, true);
          log.push({
            eventType: 'step_retrying',
            correlationId: 'step_a',
            eventId: 'slot3',
            createdAt: new Date(3),
            eventData: { creatorMessageId: 'owner' },
          });
          assert.equal(analyzeLogSteps(log)[0].runnableInline, false);
        });
    });
    for (const barrier of [true, false]) {
      it(`can join a resumed decision only with an outcome barrier (${barrier})`, async () => {
        for (const create of Object.values(bindings)) {
          for (const refuse of [false, true]) {
            const expected = await scoped(undefined, () =>
              dependentWrites(barrier, refuse)
            );
            const actual = await scoped(create, () =>
              dependentWrites(barrier, refuse, true)
            );
            assert.deepEqual(actual, expected);
          }
        }
      });
      it.each([
        false,
        true,
      ])(`protects a dependent start with barrier=${barrier}, refuse=%s`, async (refuse) => {
        const sample = () => dependentWrites(barrier, refuse);
        const reference = await scoped(undefined, sample);
        for (const create of Object.values(bindings)) {
          assert.deepEqual(await scoped(create, sample), reference);
        }
      });
    }
    it('keeps intervening payloads and restores submitted bytes only from a fresh batch', async () => {
      for (const create of Object.values(bindings)) {
        for (const supported of [false, true]) {
          await scoped(create, async () => {
            const store = new AppendOnlyWorld({ batchOutcomeBarrier: true });
            store.seedRun(run);
            const world = store.asWorld();
            world.capabilities.resolvedBatchReports = supported;
            const createBatch = world.events.createBatch.bind(world.events);
            const intervening = {
              eventType: 'hook_received',
              eventData: { payload: new Uint8Array([89]) },
            };
            world.events.createBatch = async (id, items, params) => {
              assert.equal(params.resolveData, supported ? 'none' : 'all');
              const answer = await createBatch(id, items, params);
              if (supported)
                for (const item of answer.results) {
                  item.event = { ...item.event, eventData: {} };
                }
              return { ...answer, events: [intervening] };
            };
            const writer = new InBandWriter(world, run.runId);
            writer.adoptSnapshot({ seq: 1, seqInBand: 1 });
            const stamp = { occurredAt: new Date(700) };
            const claim = writer.createBatchAhead(
              [{ event: start('step_a'), ...stamp }],
              {},
              () => {}
            );
            const outcome = writer.createAhead(
              {
                eventType: 'step_completed',
                correlationId: 'step_a',
                specVersion: 9,
                eventData: { stepName: 'step_a', result: new Uint8Array([99]) },
              },
              { ...stamp, resolveData: 'all' },
              () => {}
            );
            const [a, b] = await Promise.all([claim, outcome]);
            assert.deepEqual(a.events, [intervening]);
            assert.deepEqual(
              a.results[0].event.eventData.input,
              new Uint8Array([1])
            );
            assert.deepEqual(b.event.eventData.result, new Uint8Array([99]));
          });
        }
      }
    });
    it('collects across async turns only after run_started and seals the group on drain', async () => {
      for (const create of Object.values(bindings)) {
        await scoped(create, async () => {
          const { writer, store } = setup({ batchOutcomeBarrier: true });
          await writer.createRequired({
            eventType: 'run_started',
            specVersion: 9,
          });
          writer.previousMs = 120;
          const stamp = { occurredAt: new Date(700) };
          const claim = writer.createBatchAhead(
            [{ event: start('step_a'), ...stamp }],
            {},
            () => {}
          );
          const pending = writer.createAhead(
            {
              eventType: 'step_completed',
              correlationId: 'step_a',
              specVersion: 9,
              eventData: { stepName: 'step_a', result: new Uint8Array() },
            },
            stamp,
            () => {}
          );
          await Promise.resolve();
          assert.ok(writer.openGroup.idle);
          const group = writer.openGroup;
          const next = writer.createBatchAhead(
            [{ event: start('step_b'), ...stamp }],
            {},
            () => {}
          );
          await Promise.all([claim, pending, next, writer.idle()]);
          assert.equal(group.idle, undefined);
          assert.equal(store.batches.length, 1);
          assert.equal(writer.expectedSeqInBand, 5);
          writer.previousMs = 120;
          const later = writer.createAhead(
            {
              eventType: 'step_completed',
              correlationId: 'step_b',
              specVersion: 9,
              eventData: { stepName: 'step_b', result: new Uint8Array() },
            },
            stamp,
            () => {}
          );
          await Promise.resolve();
          assert.equal(writer.openGroup?.idle, undefined);
          await later;
        });
      }
    });
    it('a hazard drops dependent creations but preserves committed-start outcomes', async () => {
      for (const create of [undefined, ...Object.values(bindings)])
        await scoped(create, async () => {
          const { writer, store } = setup();
          await writer.create(start('step_a'));
          const stamp = { occurredAt: new Date(700) };
          const first = writer.createAhead(
            {
              eventType: 'step_completed',
              correlationId: 'step_a',
              specVersion: 9,
              eventData: { stepName: 'step_a', result: new Uint8Array() },
            },
            stamp,
            () => {}
          );
          const second = writer.createBatchAhead(
            [{ event: start('step_b'), ...stamp }],
            {},
            () => assert.fail('start released')
          );
          const stop = new Error('hazard');
          writer.stopDecisions(stop, (events) =>
            events.every((e) => e.correlationId === 'step_a')
          );
          const [sent, refused] = await Promise.allSettled([first, second]);
          assert.equal(sent.status, 'fulfilled');
          assert.equal(refused.reason, stop);
          assert.deepEqual(
            store.events.map((e) => e.eventType),
            ['run_created', 'step_started', 'step_completed']
          );
          assert.equal(writer.expectedSeqInBand, 3);
        });
    });
    it('stops on a missing consumption mark before any subsequent write', async () => {
      for (const create of Object.values(bindings))
        await scoped(create, async () => {
          const { writer, store } = setup({ consumedThrough: 'declared-only' });
          await writer.create(start('step_a'));
          let verified = false;
          const outcome = writer.createAhead(
            {
              eventType: 'step_completed',
              correlationId: 'step_a',
              specVersion: 9,
              eventData: { stepName: 'step_a', result: new Uint8Array([1]) },
            },
            { occurredAt: new Date(100), consumedThrough: 2 },
            () => {
              verified = true;
            }
          );
          const later = writer.create(wait('never'));
          const results = await Promise.allSettled([outcome, later]);
          assert.ok(
            results.every(
              (r) =>
                r.status === 'rejected' && r.reason.name === 'RunAheadStopError'
            )
          );
          assert.equal(verified, false);
          assert.equal(isRunAheadLiveOrderDisabledFor(writer.world), true);
          assert.equal(store.seq, 3);
          assert.equal(writer.expectedSeqInBand, 3);
        });
    });
    it.each([
      0, 409, 503,
    ])('matches the SDK across a 64-item boundary, refusal %i', async (status) => {
      const reference = await scoped(undefined, () => fanout(status));
      for (const create of Object.values(bindings)) {
        assert.deepEqual(await scoped(create, () => fanout(status)), reference);
      }
    });
    it('a stale batch releases no work and stops the queued successor', async () => {
      for (const create of Object.values(bindings))
        await scoped(create, async () => {
          const { store, writer } = setup();
          const accepted = [];
          writer.onAccepted = (e) => accepted.push(e);
          await store.asWorld().events.create(run.runId, wait('winner'), {
            inBand: true,
            expectedSeqInBand: 1,
          });
          const failed = await Promise.allSettled([
            writer.createBatch([{ event: wait('a') }, { event: wait('b') }]),
            writer.create(wait('c')),
          ]);
          assert.ok(
            failed.every(
              (r) =>
                r.status === 'rejected' &&
                r.reason.name === 'OrchestratorSupersededError'
            )
          );
          assert.deepEqual(accepted, []);
          assert.equal(store.seq, 2);
          assert.equal(store.createCalls, 2);
        });
    });
  }
);
