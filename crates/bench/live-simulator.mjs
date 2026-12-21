// Standalone test process only. Replace selected imports of the built Node
// orchestrator. No changes to the shipping package or generated handlers.
import assert from 'node:assert/strict';
import { loadBindings } from './bridge.mjs';
import { liveStats, simulatorHandler } from './live-host.mjs';

const { withScenarios } = await import('./scenario-book.mjs');
const { prepareHistory } = await import('./production.mjs');
const { runScenario } = await import('../../packages/world-sim/dist/index.js');
const { verifyReplay } = await import(
  '../../packages/world-sim/dist/replay.js'
);
const { DEFAULT_LIMITS } = await import(
  '../../packages/world-sim/dist/drive.js'
);
const { getWorld, setWorld } = await import(
  '../../packages/core/dist/runtime.js'
);
const { WorkflowWorldError } = await import(
  '../../packages/errors/dist/index.js'
);
const guest = process.env.WORKFLOW_SIM_GUEST ?? 'node';
assert.ok(guest === 'node' || guest === 'quickjs', 'invalid simulator guest');
const bindings = loadBindings(undefined, { simulator: true });

async function interruptWrite(fault, commit) {
  if (fault.when === 'after') await commit();
  throw new WorkflowWorldError('simulated lost write response', {
    status: 503,
    code: 'in-band-outcome-unknown',
    // Beyond the retry window the SDK must redeliver instead.
    ...(fault.resend ? {} : { retryAfter: 61 }),
  });
}

function observeDelivery(queue, sample) {
  const acquire = queue.acquireLease.bind(queue);
  const requeue = queue.requeue.bind(queue);
  // Installed on the first orchestrator invocation, before any of the
  // workflow's step or timer messages can be delivered.
  queue.acquireLease = (message, ...args) => {
    const { messageId, readyAtMs, deliveries, payload } = message;
    sample.received.push({
      messageId,
      readyAtMs,
      deliveries,
      stepId: payload.stepId,
      waitContinuation: payload.waitContinuation,
    });
    return acquire(message, ...args);
  };
  queue.requeue = (message, readyAtMs) => {
    sample.requeued.push({
      messageId: message.messageId,
      readyAtMs,
      deliveries: message.deliveries,
    });
    return requeue(message, readyAtMs);
  };
}

// Observe the actual body entry and the write arguments, including rejected
// calls. A committed step_started alone doesn't prove that a body ran.
function observe(handler, spec = {}) {
  const worlds = new Map();
  return {
    worlds,
    async handler(request) {
      const world = await getWorld();
      if (!worlds.has(world)) {
        const sample = {
          bodies: [],
          writes: [],
          queue: [],
          received: [],
          requeued: [],
        };
        const fault = worlds.size === 0 && spec.interrupt;
        const drop = worlds.size === 0 && spec.publishFailure;
        let publishes = 0;
        worlds.set(world, sample);
        assert.ok(
          world.simQueue && !world.telemetry && !world.events.createBatch
        );
        observeDelivery(world.simQueue, sample);
        const publish = world.queue;
        world.queue = (name, message, options) => {
          const {
            runId,
            stepId,
            stepName,
            stepCreatedEventId,
            stepCreatedAt,
            stepAttempt,
            stepResent,
            stepInput,
            waitContinuation,
          } = message;
          const { idempotencyKey, delaySeconds, retentionSeconds } =
            options ?? {};
          sample.queue.push({
            name,
            runId,
            stepId,
            stepName,
            stepCreatedEventId,
            stepCreatedAt,
            stepAttempt,
            stepResent,
            stepInput,
            waitContinuation,
            idempotencyKey,
            delaySeconds,
            retentionSeconds,
            // The queue's order relative to the log matters. A step follows
            // creation, but a chain's successor must precede completion.
            atSlot: world.snapshot.events().length,
          });
          if (
            drop &&
            (drop.step ? stepId : waitContinuation) &&
            ++publishes === drop.nth
          ) {
            sample.lost = sample.queue.at(-1);
            return losePublish(drop.when, () =>
              publish(name, message, options)
            );
          }
          return publish(name, message, options);
        };
        world.telemetry = {
          recordStepExecution(id) {
            sample.bodies.push(id);
            if (fault) {
              // The workflow is sequential. A later body cannot observe
              // an uncommitted predecessor even when run-ahead is enabled.
              const events = world.snapshot.events();
              const started = events.some(
                (e) => e.eventType === 'step_started' && e.correlationId === id
              );
              const earlier = events.filter(
                (e) => e.eventType === 'step_started' && e.correlationId !== id
              );
              if (
                !started ||
                earlier.some(
                  (step) =>
                    !events.some(
                      (e) =>
                        e.eventType === 'step_completed' &&
                        e.correlationId === step.correlationId
                    )
                )
              )
                sample.earlyBody = id;
            }
          },
        };
        const create = world.events.create;
        world.events.create = (runId, event, params) => {
          const { eventType, correlationId } = event;
          const { inBand, expectedSeqInBand, eventCount, consumedThrough } =
            params ?? {};
          sample.writes.push({
            eventType,
            correlationId,
            inBand,
            expectedSeqInBand,
            eventCount,
            consumedThrough,
          });
          if (
            fault &&
            !sample.interrupted &&
            inBand &&
            eventType === fault.eventType
          ) {
            sample.interrupted = correlationId;
            return interruptWrite(fault, () => create(runId, event, params));
          }
          return create(runId, event, params);
        };
      }
      return handler(request);
    },
  };
}

async function losePublish(when, publish) {
  if (when === 'after') await publish();
  throw Error('simulator queue publish interrupted');
}

function checkPublish(spec, sample) {
  if (spec.publishFailure) {
    assert.ok(sample.lost, 'missing injected failure');
    assert.ok(sample.lost.idempotencyKey);
    if (spec.publishFailure.when === 'before') {
      const copies = sample.queue.filter((m) =>
        sample.lost.stepId
          ? m.idempotencyKey === sample.lost.idempotencyKey
          : m.waitContinuation?.correlationId ===
            sample.lost.waitContinuation.correlationId
      );
      assert.ok(copies.length > 1, 'lost message was not replaced');
      if (sample.lost.stepId)
        assert.ok(copies[1].stepResent, 'missing resend marker');
    }
  }
}

function checkQueue(spec, sample, events) {
  checkPublish(spec, sample);
  if (spec.workflow === 'waitChain') {
    const completed = events.filter((e) => e.eventType === 'wait_completed');
    assert.equal(completed.length, 3);
    const timers = sample.queue.filter((m) => m.waitContinuation);
    for (const [i, event] of completed.entries()) {
      const first = timers.find(
        (m) => m.waitContinuation.correlationId === event.correlationId
      );
      const barrier =
        i === 0
          ? events.find((e) => e.eventType === 'wait_created')
          : completed[i - 1];
      assert.ok(
        first.atSlot <= events.indexOf(barrier),
        'timer published after dependent write'
      );
    }
    return;
  }
  if (spec.workflow === 'fanOut') {
    assert.equal(sample.bodies.length, 20);
    assert.equal(new Set(sample.bodies).size, 20);
    assert.equal(sample.queue.filter((m) => m.stepId).length, 18);
  }
  if (spec.publishFailure?.step) {
    assert.equal(
      sample.bodies.length,
      spec.workflow === 'retryingWorkflow' ? 3 : 1
    );
  }
}

async function execute(spec, options) {
  // Independent simulator Worlds reuse the exact same run IDs and clock.
  // The SDK's process-wide near-due cache would otherwise suppress a send
  // from a different World. Preserve it across deliveries within the run.
  globalThis[
    Symbol.for('@workflow/core//sentNearDueTimerKeys/v1')
  ].keys.clear();
  const probe = observe(options.handler, spec);
  const result = await runScenario(spec, {
    ...options,
    handler: probe.handler,
  });
  const { run, events, outcome, output, trace } = result;
  const issues = [...result.problems, ...result.violations];
  assert.ok(run && events.length, JSON.stringify(issues));
  const [[world, sample], ...cold] = probe.worlds;
  assert.equal(world.trace, trace);
  checkQueue(spec, sample, events);
  spec.checkLog?.(events);
  if (spec.interrupt) {
    assert.ok(sample.interrupted, 'fault never fired');
    const { eventType, when, resend } = spec.interrupt;
    if (!resend) assert.ok(result.deliveries > 1, 'expected queue redelivery');
    if (resend) {
      const attempts = sample.writes.filter(
        (w) =>
          w.eventType === eventType && w.correlationId === sample.interrupted
      );
      assert.equal(attempts.length, 2);
      assert.deepEqual(
        attempts[0],
        attempts[1],
        'changed the unanswered write on retry'
      );
    }
    assert.equal(
      sample.earlyBody,
      undefined,
      'body ran before its start or dependency committed'
    );
    const repeated =
      !resend && eventType === 'step_completed' && when === 'before';
    assert.equal(
      sample.bodies.filter((id) => id === sample.interrupted).length,
      repeated ? 2 : 1
    );
    assert.equal(
      events.filter(
        (e) =>
          e.eventType === eventType && e.correlationId === sample.interrupted
      ).length,
      1
    );
  }
  for (const [, replay] of cold)
    assert.deepEqual(replay.bodies, [], 'cold replay re-executed steps');
  const rejections = world
    .rejections()
    .map(({ writer, call, eventType, errorName }) => ({
      writer,
      call,
      eventType,
      errorName,
    }));
  const { history } = await prepareHistory(run, events, events.length);
  const observation = {
    outcome,
    output,
    outputBytes: run.output,
    stepBytes: events
      .filter((e) => e.eventType.startsWith('step_'))
      .map((e) => [e.eventData?.input, e.eventData?.result]),
    bodies: sample.bodies,
    writes: sample.writes,
    queue: sample.queue,
    received: sample.received,
    requeued: sample.requeued,
    deliveries: result.deliveries,
    rejections,
    events: history.events,
    writers: trace
      .filter((row) => row.kind === 'event')
      .map((row) => row.writer),
  };
  const planned = Array.from(probe.worlds.values()).reduce(
    (n, s) => n + s.writes.filter((w) => w.inBand).length,
    0
  );
  return { result, observation, issues, planned };
}

async function stockReplay(result, handler) {
  if (result.outcome !== 'completed') return;
  try {
    // Outside the Rust handler's async scope, ask the unmodified SDK to
    // regenerate the terminal event from the log Rust drove.
    const probe = observe(simulatorHandler(handler));
    const check = await verifyReplay({
      run: result.run,
      events: result.events,
      handler: probe.handler,
      limits: DEFAULT_LIMITS,
    });
    assert.deepEqual(check.violations, []);
    assert.equal(check.regenerated.length, 1);
    assert.equal(probe.worlds.size, 1);
    for (const replay of probe.worlds.values())
      assert.deepEqual(replay.bodies, []);
  } finally {
    setWorld(undefined);
  }
}

async function compare(spec, options, program, code) {
  const row = { id: spec.id };
  let expected;
  try {
    const reference = await execute(spec, {
      ...options,
      handler: simulatorHandler(options.handler),
    });
    if (!reference.result.ok) row.referenceError = reference.issues;
    expected = reference.observation;
  } catch (error) {
    return { ...row, referenceError: String(error) };
  }
  row.outcome = expected.outcome;
  row.slots = expected.events.length;
  row.bodies = expected.bodies.length;
  row.fencedWrites = expected.writes.filter((w) => w.inBand).length;
  row.steps = expected.queue.filter((m) => m.stepId).length;
  row.timers = expected.queue.filter((m) => m.waitContinuation).length;
  row.stepDeliveries = expected.received.filter((m) => m.stepId).length;
  row.superseded = expected.rejections.filter(
    (r) => r.errorName === 'InBandSupersededError'
  ).length;
  for (const [name, create] of Object.entries(bindings)) {
    const stats = liveStats();
    row[name] = stats;
    const handler = simulatorHandler(options.handler, {
      create,
      program,
      code,
      stats,
      guest,
    });
    try {
      const { result, observation, issues, planned } = await execute(spec, {
        ...options,
        handler,
      });
      if (!result.ok) stats.issues = issues;
      assert.equal(stats.writerError, undefined);
      assert.equal(stats.dispatchError, undefined);
      assert.ok(stats.startPlan, 'delivery startup bypassed Rust');
      if (stats.creations > 0) {
        assert.ok(stats.inlinePlans > 0, 'inline start policy bypassed Rust');
      }
      assert.equal(stats.stepMessages, row.steps, 'step send bypassed Rust');
      assert.equal(
        stats.stepDecisions,
        row.stepDeliveries,
        'step delivery bypassed Rust'
      );
      assert.equal(stats.timerMessages, row.timers, 'timer send bypassed Rust');
      assert.equal(stats.writePlans, planned, 'in-band write bypassed Rust');
      assert.equal(stats.superseded, row.superseded);
      spec.checkDriver?.(stats);
      if (spec.interrupt) {
        assert.equal(stats.redeliveries, Number(!spec.interrupt.resend));
        assert.equal(stats.resends, Number(spec.interrupt.resend));
        assert.equal(
          stats.superseded,
          Number(spec.interrupt.resend && spec.interrupt.when === 'after')
        );
      }
      assert.ok(
        stats.starts > 0 &&
          stats.starts + stats.resumes ===
            stats.suspensions + stats.completions,
        'missing Rust boundary'
      );
      assert.deepEqual(observation, expected);
      await stockReplay(result, options.handler);
    } catch (error) {
      stats.failure = String(error);
    }
  }
  return row;
}

const rows = await withScenarios(compare, { hostCodec: true });
const failures = rows.filter(
  (r) =>
    r.referenceError ||
    r.wasm.failure ||
    r.napi.failure ||
    r.wasm.issues ||
    r.napi.issues
);
console.error(
  `Rust-driven simulator (${guest} guest): ${rows.length - failures.length}/${rows.length} passed in Wasm and native Rust`
);
console.log(JSON.stringify(rows, null, 2));
if (failures.length) process.exitCode = 1;
