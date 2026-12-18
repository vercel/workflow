// Differential replay of the simulator's actual compiled workflow bundle.
// The reference scheduler, writers, assertions and cold replay all run first.
import assert from 'node:assert/strict';
import { consumptionOrder } from '../../packages/core/dist/runtime/spec9/consumption-order.js';
import { setWorld } from '../../packages/core/dist/runtime.js';
import { hydrateWorkflowReturnValue } from '../../packages/core/dist/serialization.js';
import { createVirtualClock } from '../../packages/world-sim/dist/clock.js';
import {
  DEFAULT_LIMITS,
  driveQueue,
} from '../../packages/world-sim/dist/drive.js';
import { runScenario } from '../../packages/world-sim/dist/index.js';
import {
  createSimWorld,
  WORKFLOW_QUEUE_PREFIX,
} from '../../packages/world-sim/dist/world.js';
import { loadBindings } from './bridge.mjs';
import { audit, prepareHistory } from './production.mjs';
import { withScenarios } from './scenario-book.mjs';

const bindings = loadBindings(undefined, { shadow: true });

async function both(input, program) {
  const report = await audit(input, program, bindings.wasm);
  assert.deepEqual(await audit(input, program, bindings.napi), report);
  return report;
}

function creation({ eventType, eventData: data }) {
  switch (eventType) {
    case 'step_created':
    case 'step_started':
      if (data.input !== undefined)
        return { Step: { name: data.stepName, input: data.input } };
      return;
    case 'hook_created':
      return { Listen: { token: data.token } };
    case 'wait_created':
      return { Arm: { deadline_ms: Number(data.resumeAt) } };
    case 'attr_set':
      if (data.writer.type === 'workflow')
        return {
          SetAttributes: {
            changes: data.changes,
            allow_reserved: data.allowReservedAttributes === true,
          },
        };
  }
}

async function checkDecisions(input, program) {
  let decisions = 0;
  const { history } = input;
  for (const [i, event] of history.events.entries()) {
    const expected = creation(event);
    if (!expected) continue;
    // Only the prefix before this creation is visible. A concurrent batch
    // may propose other calls as well; compare the matching correlation.
    const cut = { ...history, seq: i, events: history.events.slice(0, i) };
    const { proposed } = await both({ ...input, history: cut }, program);
    const op = proposed.find((p) => p.correlationId === event.correlationId);
    assert.ok(op, `No proposal for ${event.correlationId} at slot ${i + 1}`);
    const [kind] = Object.keys(expected);
    assert.ok(
      op.effect[kind],
      `Unexpected operation for ${event.correlationId}`
    );
    const { id, ...fields } = op.effect[kind];
    assert.ok(Number.isSafeInteger(id));
    assert.deepEqual(fields, expected[kind]);
    decisions++;
  }
  return decisions;
}

async function compare(result, program) {
  const { events, run, output } = result;
  // Never send the recorded answer, or anything that happened after it,
  // to either engine. Cancellation is an input, not a derived result.
  const end = events.findIndex(
    (e) => e.eventType === 'run_completed' || e.eventType === 'run_failed'
  );
  const prefix = end < 0 ? events : events.slice(0, end);
  const input = await prepareHistory(run, prefix, prefix.length);
  assert.equal(input.vm, process.env.WORKFLOW_VM);
  const report = await both(input, program);
  assert.deepEqual(
    report.order,
    consumptionOrder(prefix).map((e) => Number(e.eventId.slice(5)))
  );
  assert.deepEqual(report.proposed, []);
  if (run.status === 'cancelled') {
    assert.equal(report.status, 'cancelled');
    assert.equal(report.result, null);
  } else if (result.outcome === 'stalled') {
    assert.equal(report.status, 'running');
    assert.equal(report.result, null);
    assert.ok(report.pending.some((op) => op.effect.Listen));
  } else {
    assert.equal(run.status, 'completed');
    assert.ok(end >= 0);
    assert.deepEqual(
      report.result,
      output === null ? { $workflow: 'null' } : output
    );
  }
  const decisions = await checkDecisions(input, program);
  return {
    status: run.status,
    slots: prefix.length,
    decisions,
    abandoned: report.abandoned,
  };
}

// A timed-out overlap can leave only a durable prefix. Redeliver that
// prefix once in an isolated SDK World without the original script or VM.
// Only this reference World may execute any remaining fixture step bodies.
async function restart({ run, events }, handler) {
  const clock = createVirtualClock(+events.at(-1).createdAt + 1);
  const world = createSimWorld({ clock });
  world.store.seedFromLog(structuredClone(events));
  world.registerHandler(WORKFLOW_QUEUE_PREFIX, handler);
  world.setScenarioApi(() => {
    throw Error('Cold recovery has no writer script');
  });
  const uninstall = clock.install();
  try {
    setWorld(world);
    await world.queue(`${WORKFLOW_QUEUE_PREFIX}${run.workflowName}`, {
      runId: run.runId,
    });
    const drain = await driveQueue({
      world,
      limits: DEFAULT_LIMITS,
      wallStart: performance.now(),
    });
    assert.ok(!drain.exceeded, drain.exceeded);
    const restored = world.store.allRuns().find((r) => r.runId === run.runId);
    assert.equal(restored?.status, 'completed', 'SDK restart did not complete');
    const log = world.store.allEvents(run.runId);
    assert.deepEqual(log.slice(0, events.length), events);
    const output = await hydrateWorkflowReturnValue(
      restored.output,
      run.runId,
      undefined,
      []
    );
    return { run: restored, events: log, outcome: 'completed', output };
  } finally {
    setWorld(undefined);
    uninstall();
  }
}

async function checkScenario(spec, options, program) {
  const result = await runScenario(spec, options);
  const row = { id: spec.id, outcome: result.outcome };
  if (!result.ok)
    row.referenceError = [...result.problems, ...result.violations];
  // A writer script can time out even though a terminal log and hydrated
  // result exist. Keep that failure, and independently check the usable log.
  let reference = result;
  if (
    result.outcome === 'budget-exceeded' &&
    result.run?.status === 'running'
  ) {
    try {
      const resumed = await restart(result, options.handler);
      if (spec.expect && 'output' in spec.expect)
        assert.deepEqual(resumed.output, spec.expect.output);
      reference = resumed;
      row.restartedFrom = result.events.length;
    } catch (error) {
      row.restartError = String(error);
    }
  }
  if (
    !reference.run ||
    !(
      reference.outcome === 'stalled' ||
      ['completed', 'cancelled'].includes(reference.run.status)
    )
  ) {
    row.unavailable = true;
    return row;
  }
  try {
    return { ...row, ...(await compare(reference, program)) };
  } catch (error) {
    return { ...row, shadowError: String(error) };
  }
}

function report(rows) {
  const reference = rows.filter((r) => r.referenceError).length;
  const shadow = rows.filter((r) => r.shadowError).length;
  const unavailable = rows.filter((r) => r.unavailable).length;
  console.error(
    `World simulator (${process.env.WORKFLOW_VM}): ${rows.length - unavailable - shadow}/${rows.length} histories matched in Wasm and native Rust, ${rows.reduce((n, r) => n + (r.decisions ?? 0), 0)} creation cuts, ${reference} reference failures, ${shadow} shadow failures, ${unavailable} unavailable`
  );
  console.log(JSON.stringify(rows, null, 2));
  if (reference || shadow || unavailable) process.exitCode = 1;
}

report(await withScenarios(checkScenario));
