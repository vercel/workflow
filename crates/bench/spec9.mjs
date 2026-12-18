// Benchmark-only translation for workflow(count) in guest.mjs. The real
// orchestrator owns the fence, timer completion, step body, writes and ack.
// Only accept the sequential, successful inline history we know how to map.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { WorkflowSuspension } from '../../packages/core/src/global.ts';
import { replayPayloadEventKey } from '../../packages/core/src/replay-payload-cache.ts';
import { runIdCreatedAt } from '../../packages/core/src/runtime/run-id-time.ts';
import { decodeFormatPrefix } from '../../packages/core/src/serialization/format.ts';
import { SerializationFormat } from '../../packages/core/src/serialization/types.ts';
import {
  dehydrateStepArguments,
  dehydrateWorkflowReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
} from '../../packages/core/src/serialization.ts';
import { deliver } from './bridge.mjs';
import { nodeGuest, quickGuest } from './guest.mjs';

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
const { monotonicFactory } = require('ulid');
const seedrandom = require('seedrandom');
const { parse } = require('devalue');
const decoder = new TextDecoder();

// The guest contract here is one i32 per step. Read ordinary devalue frames
// without creating a step executor's state context, stream handlers or class
// revivers. Wrapped and legacy payloads still go through the SDK.
function plainValue(data) {
  if (!(data instanceof Uint8Array)) return;
  const { format, payload } = decodeFormatPrefix(data);
  if (format === SerializationFormat.DEVALUE_V1) {
    return parse(decoder.decode(payload));
  }
}

function integer(value) {
  assert.equal(value, value | 0, 'expected a signed 32-bit integer');
  return value;
}

async function readResult(
  event,
  { workflowRun, encryptionKey, replayPayloadCache }
) {
  const data = event.eventData.result;
  const prepared = await replayPayloadCache?.prepareEventPayload(
    replayPayloadEventKey(event),
    'result',
    data
  );
  return hydrateStepReturnValue(
    data,
    workflowRun.runId,
    encryptionKey,
    globalThis,
    {},
    prepared
  );
}

async function decodePrefix(options) {
  const {
    events,
    workflowRun: run,
    encryptionKey,
    replayPayloadCache,
  } = options;
  const { runId, workflowName, deploymentId } = run;
  assert.equal(events[0].eventType, 'run_created');
  assert.equal(events[1].eventType, 'run_started');
  const [count] = await hydrateWorkflowArguments(
    events[0].eventData.input,
    runId,
    encryptionKey,
    globalThis,
    {},
    await replayPayloadCache?.prepareWorkflowInput(run)
  );
  assert.ok(Number.isSafeInteger(count) && count >= 0);
  assert.equal(events.length, 2 * count + 4);
  const epoch = runIdCreatedAt(runId) ?? +run.createdAt;
  const ulid = monotonicFactory(
    seedrandom(`${runId}:${workflowName}:${deploymentId}`)
  );
  const history = [];
  let turn = { now_ms: epoch, jobs: [] };
  let pos = 2;
  for (let id = 0; id < count; id++) {
    const start = events[pos++];
    const end = events[pos++];
    assert.equal(start.eventType, 'step_started');
    assert.equal(start.eventData.inline, true);
    assert.equal(start.correlationId, `step_${ulid(epoch)}`);
    assert.equal(end.eventType, 'step_completed');
    assert.equal(end.correlationId, start.correlationId);
    const data = start.eventData.input;
    const { args } =
      plainValue(data) ??
      (await hydrateStepArguments(data, runId, encryptionKey));
    assert.ok(Array.isArray(args) && args.length === 1);
    const name = start.eventData.stepName;
    history.push({
      turn,
      effects: [{ Step: { id, name, input: integer(args[0]) } }],
      result: null,
    });
    const value = integer(
      plainValue(end.eventData.result) ?? (await readResult(end, options))
    );
    turn = { now_ms: +end.createdAt, jobs: [{ Step: { id, value } }] };
  }
  const wait = events[pos++];
  const fired = events[pos++];
  assert.equal(wait.eventType, 'wait_created');
  assert.equal(wait.correlationId, `wait_${ulid(epoch)}`);
  assert.equal(fired.eventType, 'wait_completed');
  assert.equal(fired.correlationId, wait.correlationId);
  const deadline_ms = new Date(wait.eventData.resumeAt).getTime();
  history.push({
    turn,
    effects: [{ Arm: { id: count, deadline_ms } }],
    result: null,
  });
  return {
    count,
    history,
    timer: { now_ms: +fired.createdAt, jobs: [{ Timer: { id: count } }] },
    correlationId: `step_${ulid(epoch)}`,
  };
}

// Node supplies the whole log to resume(); QuickJS supplies just the delta.
// Neither path dispatches a recorded effect. Let the delivery loop drive the
// final step to completion so errors after the timing boundary also fail.
export async function replay(options, vm, createSession, timings) {
  const { workflowRun } = options;
  const { runId } = workflowRun;
  const start = performance.now();
  const { count, history, timer, correlationId } = await decodePrefix(options);
  timings.translateMs = performance.now() - start;
  const session = createSession();
  const guest = await (vm === 'node' ? nodeGuest : quickGuest)(count);
  try {
    const decision = deliver(session, guest, history, timer);
    assert.equal(decision.effects.length, 1);
    const { id, name, input } = decision.effects[0].Step;
    const pending = { type: 'step', correlationId, hasCreatedEvent: false };
    const finish = async (event) => {
      assert.equal(event.correlationId, correlationId);
      const value = integer(await readResult(event, options));
      const done = deliver(session, guest, [], {
        now_ms: +event.createdAt,
        jobs: [{ Step: { id, value } }],
      });
      assert.notEqual(done.result, null);
      return dehydrateWorkflowReturnValue(done.result, runId);
    };
    if (vm === 'node') {
      const item = { ...pending, stepName: name, args: [input] };
      const suspension = new WorkflowSuspension(
        new Map([[correlationId, item]]),
        globalThis
      );
      return {
        type: 'suspended',
        suspension,
        session: {
          workflowRun,
          argumentCount: 1,
          async resume(events) {
            const end = events.at(-1);
            assert.equal(end.eventType, 'step_completed');
            return {
              type: 'completed',
              output: await finish(end),
              resultType: 'number',
            };
          },
        },
      };
    }
    const step = {
      ...pending,
      stepId: name,
      input: await dehydrateStepArguments({ args: [input] }, runId),
    };
    const result = { suspended: { pendingOperations: [step] } };
    return {
      result,
      openHooks: () => [],
      clockReads: () => 0,
      async continueWithEvents(events) {
        const end = events.at(-1);
        if (end.eventType === 'step_started') {
          assert.equal(end.correlationId, correlationId);
          step.hasCreatedEvent = true;
          return result;
        }
        assert.equal(end.eventType, 'step_completed');
        return { completed: { result: await finish(end) } };
      },
      dispose: () => guest.dispose(),
    };
  } catch (error) {
    guest.dispose();
    throw error;
  }
}
