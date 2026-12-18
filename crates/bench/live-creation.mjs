// Rust assigns creation modes and order. Keep serialization and the actual
// World calls here, outside both the guest and the queue planner.
import { getComputeInstanceId } from '../../packages/core/dist/runtime/compute-instance.js';
import {
  finalizeUnserializableStep,
  planStepsAndWaits as reference,
} from '../../packages/core/dist/runtime/spec9/step-wait-creation.js';
import {
  RunExpiredError,
  ThrottleError,
  WorkflowWorldError,
} from '../../packages/errors/dist/index.js';
import { SPEC_VERSION_SINGLE_ORCHESTRATOR as specVersion } from '../../packages/world/dist/index.js';
import { decide } from './live-dispatch.mjs';
import {
  dehydrateStepArguments,
  isUnavailable,
  serializationFailure,
} from './live-serialization.mjs';
import { currentDriver } from './live-workflow.mjs';
import { payloadBytes } from './live-writer.mjs';

export { creationBatchBytes } from '../../packages/core/dist/runtime/spec9/step-wait-creation.js';

const empty = () => ({
  createdSteps: [],
  createdWaits: [],
  failedStepCorrelationIds: new Set(),
  serializationBlockers: [],
  serializationBlockerCount: 0,
});

function startRefused(step, error) {
  return step?.inline && (ThrottleError.is(error) || RunExpiredError.is(error));
}

function record(result, step, event, postSentAtMs) {
  if (!step) {
    result.createdWaits.push(event);
    return;
  }
  const started = step.inline
    ? { event, postSentAtMs, completedAtMs: Date.now() }
    : undefined;
  result.createdSteps.push({ ...step, event, started });
}

function refused(result, step, item) {
  const { status, message } = item;
  if (step?.inline && (status === 429 || status === 410)) {
    result.createdSteps.push({
      ...step,
      startRefusal:
        status === 429
          ? new ThrottleError(message)
          : new RunExpiredError(message),
    });
    return;
  }
  if (status === 429) throw new ThrottleError(message);
  if (status >= 500) throw new WorkflowWorldError(message, { status });
}

async function commitBatches(params, events, steps) {
  const result = empty();
  const postSentAtMs = Date.now();
  let start = 0;
  for (const end of decide({ chunks: events.map(payloadBytes) })) {
    const batch = events
      .slice(start, end)
      .map((event) =>
        event.eventType === 'step_started'
          ? { event, computeInstanceId: getComputeInstanceId() }
          : { event }
      );
    const answer = await params.writer.createBatch(batch, {
      eventCount: params.eventCount(),
      requestId: params.requestId,
    });
    let report = { events: answer.events, hasMore: answer.hasMore };
    // A partial batch can commit items after an independent refusal.
    // Fold them all before propagating any transient refusal.
    for (const item of answer.results) {
      if (item.error !== undefined) continue;
      params.onCommitted?.({ event: item.event, ...report });
      report = undefined;
    }
    for (const [i, item] of answer.results.entries()) {
      const step = steps[start + i];
      if (item.error !== undefined) refused(result, step, item);
      else record(result, step, item.event, postSentAtMs);
    }
    start = end;
  }
  return result;
}

async function commit(params, events, steps) {
  const { writer, requestId, eventCount, onCommitted } = params;
  if (writer.supportsBatch && events.length > 1)
    return commitBatches(params, events, steps);
  const result = empty();
  const postSentAtMs = Date.now();
  for (const [index, request] of events.entries()) {
    const step = steps[index];
    let answer;
    try {
      answer = await writer.create(request, {
        eventCount: eventCount(),
        requestId,
        ...(step?.inline && { computeInstanceId: getComputeInstanceId() }),
      });
    } catch (error) {
      if (!startRefused(step, error)) throw error;
      result.createdSteps.push({ ...step, startRefusal: error });
      continue;
    }
    onCommitted?.(answer);
    const { event } = answer;
    if (!event) continue;
    record(result, step, event, postSentAtMs);
  }
  return result;
}

export async function planStepsAndWaits(params) {
  const driver = currentDriver();
  if (!driver) return reference(params);
  const {
    suspension,
    run,
    inlineSlots,
    creatorMessageId,
    encryptionKey,
    compression,
  } = params;
  const calls = suspension.items.filter(
    (item) => item.type === 'step' || item.type === 'wait'
  );
  const plan = decide({
    create: {
      calls: calls.map((item) => {
        if (item.hasCreatedEvent) return 'recorded';
        return isUnavailable(item.args) ? 'unserializable' : item.type;
      }),
      inlineSlots,
    },
  });
  const split = plan.findIndex(([, kind]) => kind === 'step_failed');
  const order = split < 0 ? plan : plan.slice(0, split);
  const failures = split < 0 ? [] : plan.slice(split);
  const inputs = await Promise.all(
    order.map(([i, kind]) => {
      if (kind === 'wait_created') return undefined;
      const { args, closureVars, thisVal } = calls[i];
      return dehydrateStepArguments(
        { args, closureVars, thisVal },
        run.runId,
        encryptionKey,
        suspension.globalThis,
        false,
        compression
      );
    })
  );
  const steps = [];
  const events = order.map(([i, eventType], index) => {
    const { correlationId, stepName, resumeAt } = calls[i];
    const event = { eventType, specVersion, correlationId };
    if (eventType === 'wait_created')
      return { ...event, eventData: { resumeAt, creatorMessageId } };
    const input = inputs[index];
    const inline = eventType === 'step_started';
    steps.push({ correlationId, stepName, inline, input });
    return {
      ...event,
      eventData: {
        stepName,
        workflowName: run.workflowName,
        input,
        inline,
        ...(inline ? { attempt: 1 } : { creatorMessageId }),
      },
    };
  });
  driver.stats.creations += events.length + failures.length;
  async function commitAll() {
    const result = await commit(params, events, steps);
    for (const [index] of failures) {
      const item = calls[index];
      await finalizeUnserializableStep(
        params,
        item,
        serializationFailure('step arguments')
      );
      result.failedStepCorrelationIds.add(item.correlationId);
    }
    return result;
  }
  return {
    steps,
    events,
    waitCount: events.length - steps.length,
    failedCount: failures.length,
    serializationBlockerCount: 0,
    serializationBlockers: [],
    commit: commitAll,
    // Report all creations together, including when multiple awaited
    // chunks were needed. No speculative batch coalescing in this adapter.
    commitInChunks() {
      const first = commitAll();
      const rest = first.then(empty);
      return {
        first,
        rest,
        queued: first.then(
          () => {},
          () => {}
        ),
      };
    },
  };
}
