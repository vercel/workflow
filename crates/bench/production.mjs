// Read-only compatibility probe. The host uses the SDK's own hydration,
// seeded first ULID and clock mode. Rust receives the complete physical log,
// not preordered turns. This adapter has no World or dispatch interface.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runIdCreatedAt } from '../../packages/core/dist/runtime/run-id-time.js';
import { resolveRunStartHook } from '../../packages/core/dist/runtime/start-hook-binding.js';
import { createSeededNanoid } from '../../packages/core/dist/seeded-nanoid.js';
import {
  hydrateStepArguments,
  hydrateStepError,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../packages/core/dist/serialization.js';
import { compileGuest, nodeGuest, quickGuest } from './guest.mjs';
import { portableValue, transfer } from './handles.mjs';
import { sdkValues } from './sdk-values.mjs';

const values = sdkValues();

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
const { monotonicFactory } = require('ulid');
const seedrandom = require('seedrandom');
const milliseconds = (date) => BigInt(new Date(date).getTime());
const portable = (v) => (v === null ? { $workflow: 'null' } : portableValue(v));

// A production step can reject with any value. Keep the JS exception
// projection outside Rust, separate from a successful object of this shape.
function rejection(value, depth = 0) {
  if (!(value instanceof Error)) return { thrown: portableValue(value) };
  assert.ok(depth < 16, 'step error cause chain too deep');
  const { name, message, stack, cause } = value;
  assert.ok(
    [
      'Error',
      'FatalError',
      'WorkflowRunFailedError',
      'TypeError',
      'RangeError',
      'SyntaxError',
      'ReferenceError',
      'EvalError',
      'URIError',
    ].includes(name),
    'unsupported error class'
  );
  return {
    exception: {
      name,
      message,
      ...(stack !== undefined && { stack }),
      ...(cause !== undefined && { cause: rejection(cause, depth + 1) }),
      ...(value.fatal !== undefined && { fatal: value.fatal }),
    },
  };
}

async function eventData(event, run, key, codec) {
  const { runId, workflowName, deploymentId } = run;
  const data = event.eventData ?? {};
  const { stepName, attempt, inline, token } = data;
  const read = (bytes) => {
    const hydrate = () => hydrateStepReturnValue(bytes, runId, key);
    return codec ? codec.read(bytes, false, key, hydrate) : hydrate();
  };
  if (data.workflowName !== undefined)
    assert.equal(data.workflowName, workflowName);
  switch (event.eventType) {
    case 'run_created':
      return {
        workflowName: data.workflowName,
        deploymentId: data.deploymentId,
      };
    case 'run_started':
      if (data.deploymentId !== undefined)
        assert.equal(data.deploymentId, deploymentId);
      return;
    case 'run_cancelled':
    case 'noop':
      return;
    case 'run_completed':
      return {
        output: portable(
          await hydrateWorkflowReturnValue(data.output, runId, key, [])
        ),
      };
    case 'step_created':
    case 'step_started': {
      if (data.input === undefined) return { stepName, attempt, inline };
      const fallback = async () => {
        const { args, closureVars, thisVal } = await hydrateStepArguments(
          data.input,
          runId,
          key
        );
        assert.ok(
          closureVars === undefined && Array.isArray(args),
          'expected a portable step argument list'
        );
        return values.invocation(args, thisVal);
      };
      const args = await (codec
        ? codec.read(data.input, true, key, fallback)
        : fallback());
      return { stepName, attempt, inline, input: portableValue(args) };
    }
    case 'step_completed':
      return {
        stepName,
        result: portable(values.reduce(await read(data.result))),
      };
    case 'step_retrying':
      return {
        stepName,
        attempt,
        retryAfter: data.retryAfter && milliseconds(data.retryAfter),
      };
    case 'step_failed':
      return {
        stepName,
        attempt,
        error: rejection(await hydrateStepError(data.error, runId, key)),
      };
    case 'hook_created':
      assert.ok(!data.isWebhook, 'unsupported webhook');
      return {
        token,
        tokenRetentionUntil:
          data.tokenRetentionUntil && milliseconds(data.tokenRetentionUntil),
      };
    case 'hook_conflict':
      return {
        token,
        conflictingRunId: data.conflictingRunId,
        forceRefusedReason: data.forceRefusedReason,
      };
    case 'hook_received':
      return {
        token,
        payload: portable(await read(data.payload)),
      };
    case 'hook_disposed':
      return { forceClaimedBy: data.forceClaimedBy };
    case 'wait_created':
    case 'wait_completed':
      return { resumeAt: data.resumeAt && milliseconds(data.resumeAt) };
    case 'attr_set':
      return {
        changes: portableValue(data.changes),
        writer: data.writer,
        allowReservedAttributes: data.allowReservedAttributes,
      };
    default:
      throw Error(`Unsupported production event: ${event.eventType}`);
  }
}

export async function prepareHistory(
  run,
  events,
  seq,
  key,
  codec,
  startHook = resolveRunStartHook({ events, workflowRun: run })
) {
  const { runId, workflowName, deploymentId, specVersion, executionContext } =
    run;
  const vm = executionContext.workflowVm;
  assert.ok(vm === 'node' || vm === 'quickjs', 'expected a stamped engine');
  const epoch = runIdCreatedAt(runId) ?? +run.createdAt;
  const firstUlid = monotonicFactory(
    seedrandom(`${runId}:${workflowName}:${deploymentId}`)
  )(epoch);
  const input = events[0].eventData?.input ?? run.input;
  const hydrate = () => hydrateWorkflowArguments(input, runId, key);
  const args = await (codec
    ? codec.read(input, false, key, hydrate, true)
    : hydrate());
  assert.ok(Array.isArray(args), 'expected workflow argument list');
  const rows = await prepareEvents(run, events, key, codec);
  const clock =
    vm === 'quickjs' && executionContext.quickjsClock !== 'delivery'
      ? 'read'
      : 'delivery';
  const history = {
    runId,
    ...(startHook && {
      startHook: {
        ...startHook,
        tokenRetentionUntil:
          startHook.tokenRetentionUntil &&
          milliseconds(startHook.tokenRetentionUntil),
      },
    }),
    workflowName,
    deploymentId,
    specVersion,
    firstUlid,
    clock,
    epoch: BigInt(epoch),
    seq,
    events: rows,
  };
  return { history, vm, argument: portableValue(args) };
}

// Snapshots can be cloned and audited many times. Give each guest its own
// lazy generator, immediately after the draw for the first correlation.
export function tokenGenerator({ runId, workflowName, deploymentId, epoch }) {
  let generate;
  return () => {
    if (!generate) {
      const random = seedrandom(`${runId}:${workflowName}:${deploymentId}`);
      monotonicFactory(random)(Number(epoch));
      generate = createSeededNanoid(random);
    }
    return generate();
  };
}

export function bundleInput(history, argument) {
  return [
    {
      workflowName: history.workflowName,
      workflowRunId: history.runId,
      ...(history.startHook && { startToken: history.startHook.token }),
    },
    ...argument,
  ];
}

export async function prepareEvents(run, events, key, codec) {
  const rows = [];
  for (const event of events) {
    const {
      eventId,
      eventType,
      runId,
      correlationId,
      specVersion,
      consumedThrough,
    } = event;
    const data = await eventData(event, run, key, codec);
    rows.push({
      eventId,
      eventType,
      runId,
      correlationId,
      specVersion,
      consumedThrough,
      createdAt: milliseconds(event.createdAt),
      ...(data && { eventData: data }),
    });
  }
  return rows;
}

export function compileBundle(bundle, vm, { hostCodec = false } = {}) {
  function invoke(context, ...args) {
    globalThis[Symbol.for('WORKFLOW_CONTEXT')] = context;
    return globalThis.__private_workflows.get(context.workflowName)(...args);
  }
  return {
    ...compileGuest(invoke, undefined, { shadow: vm, bundle, hostCodec }),
    vm,
  };
}

export async function audit({ history, argument, vm }, workflow, create) {
  const session = create();
  const bundled = typeof workflow !== 'function';
  if (bundled) assert.equal(workflow.vm, vm, 'wrong bundle engine');
  const guest = await (vm === 'node' ? nodeGuest : quickGuest)(
    bundled ? bundleInput(history, argument) : argument,
    bundled ? workflow : compileGuest(workflow, undefined, { shadow: vm }),
    undefined,
    tokenGenerator(history)
  );
  try {
    let input = transfer.encode([1, history]);
    while (true) {
      const frame = session.advance(Buffer.concat([Buffer.from('S'), input]));
      const body = frame.subarray(1);
      if (frame[0] === 69) throw Error(body.toString());
      if (frame[0] === 86) return transfer.decode(body);
      assert.equal(frame[0], 71, 'shadow replay may only activate or verify');
      input = guest.runBinary(body);
    }
  } finally {
    guest.dispose();
  }
}
