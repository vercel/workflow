// Read-only compatibility probe. The host uses the SDK's own hydration,
// seeded first ULID and clock mode. Rust receives the complete physical log,
// not preordered turns. This adapter has no World or dispatch interface.
import assert from 'node:assert/strict';
import { getPortLazy } from '../../packages/core/dist/runtime/get-port-lazy.js';
import { runIdCreatedAt } from '../../packages/core/dist/runtime/run-id-time.js';
import { resolveRunStartHook } from '../../packages/core/dist/runtime/start-hook-binding.js';
import { isUnserializableStepInputPlaceholder } from '../../packages/core/dist/runtime/unserializable-step.js';
import { createSeededNanoid } from '../../packages/core/dist/seeded-nanoid.js';
import { StateContext } from '../../packages/core/dist/serialization/state-refs.js';
import {
  hydrateStepArguments,
  hydrateStepError,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../packages/core/dist/serialization.js';
import { getWorkflowRunStreamId } from '../../packages/core/dist/util.js';
import { resolveLockCall } from '../../packages/core/dist/workflow/lock-call.js';
import { resolveRateLimitCall } from '../../packages/core/dist/workflow/rate-limit-call.js';
import { createWorkflowBaseUrl } from '../../packages/utils/dist/index.js';
import { compileGuest, nodeGuest, quickGuest } from './guest.mjs';
import {
  createAbortSignalConstructor,
  createAbortSignalStatics,
  createWorkflowAbortSignalClass,
  getStepFunctionReducer,
  getStepFunctionReviver,
  monotonicFactory,
  seedrandom,
  statePatchHelpers,
} from './guest-sources.mjs';
import { portableValue, transfer } from './handles.mjs';
import { replayInput, stateGuest } from './live-state.mjs';
import { operationId } from './production-event.mjs';
import { sdkValues } from './sdk-values.mjs';
import { installWeb } from './web-values.mjs';

const values = sdkValues({
  stepReducer: getStepFunctionReducer().StepFunction,
});
// Shadow replay needs the serialized identity, not the step implementation.
// In particular, a hydrated function wrapper would lose its captures and
// the host may not even have the workflow's classes in its registry.
const descriptors = Object.fromEntries(
  [
    'Class',
    'Instance',
    'StepFunction',
    'WorkflowFunction',
    'AbortController',
    'AbortSignal',
    'ReadableStream',
    'WritableStream',
    'Request',
    'Response',
    'Headers',
    'StateRefV1',
    'StateSrcV1',
  ].map((name) => [
    name,
    (data) => ({
      $workflow: 'extension',
      type: `js.${name}`,
      version: 1,
      data,
    }),
  ])
);
const milliseconds = (date) => BigInt(new Date(date).getTime());
const optionalDate = (date) => (date == null ? undefined : milliseconds(date));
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
      'WorkflowRuntimeError',
      'HookNotFoundError',
      'HookConflictError',
      'DynamicWorkflowsNotEnabledError',
      'SerializationError',
      'LockLostError',
      'DOMException',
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
      ...(name === 'HookConflictError' && {
        conflict: {
          token: value.token,
          ...(value.conflictingRunId !== undefined && {
            conflictingRunId: value.conflictingRunId,
          }),
          ...(value.kind !== undefined && { kind: value.kind }),
        },
      }),
      ...(name === 'LockLostError' && {
        lease: {
          key: value.key,
          fencingToken: value.fencingToken,
          expires: +value.leaseExpiresAt,
        },
      }),
      ...(value.fatal !== undefined && { fatal: value.fatal }),
    },
  };
}

async function eventData(event, run, key, codec) {
  const { runId, workflowName, deploymentId } = run;
  const data = event.eventData ?? {};
  const { stepName, attempt, inline, token } = data;
  const read = (bytes, mode) => {
    const hydrate = () =>
      hydrateStepReturnValue(bytes, runId, key, globalThis, descriptors);
    return codec ? codec.read(bytes, false, key, hydrate, mode) : hydrate();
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
          values.project(
            await hydrateWorkflowReturnValue(
              data.output,
              runId,
              key,
              [],
              globalThis,
              descriptors
            )
          )
        ),
      };
    case 'step_created':
    case 'step_started': {
      if (data.input === undefined) return { stepName, attempt, inline };
      const fallback = async () => {
        const input = await hydrateStepArguments(
          data.input,
          runId,
          key,
          [],
          globalThis,
          descriptors,
          undefined,
          undefined,
          undefined,
          new StateContext()
        );
        if (isUnserializableStepInputPlaceholder(input))
          return values.unavailable();
        const { args, closureVars, thisVal } = input;
        assert.ok(Array.isArray(args), 'expected a step argument list');
        return values.invocation(args, thisVal, closureVars);
      };
      const args = await (codec
        ? codec.read(data.input, true, key, fallback, 'replay')
        : fallback());
      return {
        stepName,
        attempt,
        inline,
        input: codec?.payloads?.owns(args) ? args : portableValue(args),
        ...(values.isUnavailable(args) && { inputUnavailable: true }),
      };
    }
    case 'step_completed': {
      const result = await read(data.result, 'replay');
      return {
        stepName,
        result: codec?.payloads?.owns(result)
          ? result
          : portable(values.project(result)),
      };
    }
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
      return {
        token,
        isWebhook: data.isWebhook === true,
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
        payload: portable(values.project(await read(data.payload))),
      };
    case 'hook_disposed':
      return { forceClaimedBy: data.forceClaimedBy };
    case 'wait_created':
    case 'wait_completed':
      return { resumeAt: data.resumeAt && milliseconds(data.resumeAt) };
    case 'rate_created':
    case 'rate_acquired':
    case 'rate_failed':
      return {
        key: data.key,
        acquireAt: optionalDate(data.acquireAt),
      };
    case 'lock_created':
      return {
        key: data.key,
        retryAt: optionalDate(data.retryAt),
      };
    case 'lock_acquired':
      return {
        key: data.key,
        fencingToken: BigInt(data.fencingToken),
        leaseExpiresAt: milliseconds(data.leaseExpiresAt),
      };
    case 'lock_failed':
      return {
        key: data.key,
        reason: data.reason,
        maxConcurrency: data.maxConcurrency,
      };
    case 'lock_released':
      return {
        fencingToken: BigInt(data.fencingToken),
        released: data.released,
        leaseExpired: data.leaseExpired,
      };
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
  const hydrate = () =>
    hydrateWorkflowArguments(input, runId, key, globalThis, descriptors);
  const args = await (codec
    ? codec.read(input, false, key, hydrate, 'initial')
    : hydrate());
  assert.ok(Array.isArray(args), 'expected workflow argument list');
  const rows = await prepareEvents(run, events, key, codec, { argument: args });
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
  const metadata = {
    workflowStartedAt: +(run.startedAt ?? epoch),
    url: createWorkflowBaseUrl(
      process.env.VERCEL_URL
        ? `https://${process.env.VERCEL_URL}`
        : `http://localhost:${(await getPortLazy()) ?? 3000}`
    ),
    features: { encryption: !!key },
  };
  return {
    history,
    vm,
    metadata,
    argument: portableValue(values.project(args)),
  };
}

// Snapshots can be cloned and audited many times. Give each guest its own
// lazy generator, immediately after the draw for the first correlation.
export function tokenGenerator({ runId, workflowName, deploymentId, epoch }) {
  let generate;
  let random;
  let ulid;
  let draws = 0;
  function prepare() {
    if (!generate) {
      random = seedrandom(`${runId}:${workflowName}:${deploymentId}`);
      ulid = monotonicFactory(random);
      generate = createSeededNanoid(random);
    }
  }
  function token(ordinal) {
    prepare();
    // Only the synchronous controller constructor needs the token before
    // a drain. Rust checks the draw and mints the hook's own correlation.
    if (ordinal !== undefined) {
      assert.ok(Number.isSafeInteger(ordinal) && ordinal >= draws);
      while (draws++ < ordinal) ulid(Number(epoch));
      return ulid(Number(epoch));
    }
    if (!draws) {
      ulid(Number(epoch));
      draws++;
    }
    return generate();
  }
  token.random = (issued) => {
    prepare();
    if (issued && !draws) token(0);
    return random();
  };
  return token;
}

export function bundleInput(history, argument, metadata) {
  return [
    {
      workflowName: history.workflowName,
      workflowRunId: history.runId,
      ...metadata,
      ...(history.startHook && { startToken: history.startHook.token }),
    },
    ...argument,
  ];
}

export async function prepareEvents(run, events, key, codec, state) {
  const rows = [];
  for (const event of events) {
    const { eventId, eventType, runId, specVersion, consumedThrough } = event;
    const data = await eventData(event, run, key, codec);
    if (data?.input !== undefined)
      data.input = replayInput(
        data.input,
        rows,
        state?.argument,
        state?.replay
      );
    rows.push({
      eventId,
      eventType,
      runId,
      correlationId: operationId(event),
      specVersion,
      consumedThrough,
      createdAt: milliseconds(event.createdAt),
      ...(data && { eventData: data }),
    });
  }
  return rows;
}

// Compile the SDK's listener and composite-signal semantics in the receiving
// realm. Only the controller-to-engine binding is specific to the experiment.
const guestBindings = `(() => {
  ${Object.values(statePatchHelpers).join('\n')}
  // Same inert console as the SDK's QuickJS bootstrap. A cold replay
  // must not repeat the workflow's console side effects.
  globalThis.console ??= { log() {}, error() {}, warn() {}, info() {} };
  const ABORT_STREAM_NAME = Symbol.for('WORKFLOW_ABORT_STREAM_NAME');
  const ABORT_HOOK_TOKEN = Symbol.for('WORKFLOW_ABORT_HOOK_TOKEN');
  ${createWorkflowAbortSignalClass}
  ${createAbortSignalStatics}
  ${createAbortSignalConstructor}
  const Signal = createWorkflowAbortSignalClass();
  globalThis.AbortSignal = createAbortSignalConstructor(TypeError, Signal);
  return {
    applyStateOps,
    Signal,
    web: (${installWeb})(globalThis.streamId),
    stepReducer: (${getStepFunctionReducer})().StepFunction,
    stepReviver: value => (${getStepFunctionReviver})().StepFunction(value),
  };
})()`;

// Use the SDK's synchronous option checks in both guests. The only clock
// input is the timestamp of the Rust activation, never host wall time.
function resolveResource(raw) {
  const [kind, input, now] = JSON.parse(raw);
  try {
    const call =
      kind === 'lock'
        ? resolveLockCall(input.key, input.options)
        : resolveRateLimitCall(input, now);
    return JSON.stringify({
      ...call,
      allowReservedKey: !!call.allowReservedKey,
      ...(kind === 'rate' && { expiresAt: +call.expiresAt }),
    });
  } catch (error) {
    return JSON.stringify({ error: error.message, name: error.name });
  }
}

export function compileBundle(
  bundle,
  vm,
  { hostCodec = false, quickBootstrap = true } = {}
) {
  function invoke(context, ...args) {
    context.workflowStartedAt = new Date(context.workflowStartedAt);
    globalThis[Symbol.for('WORKFLOW_CONTEXT')] = context;
    const workflow = globalThis.__private_workflows?.get(context.workflowName);
    if (typeof workflow !== 'function') {
      const error = new Error(
        `Workflow "${context.workflowName}" is not registered in the current deployment.`
      );
      error.name = 'WorkflowNotRegisteredError';
      return Promise.reject(error);
    }
    return workflow(...args);
  }
  return {
    ...compileGuest(invoke, undefined, {
      shadow: vm,
      bundle,
      hostCodec,
      guestBindings,
    }),
    resolveResource,
    streamId: getWorkflowRunStreamId,
    quickBootstrap: hostCodec && quickBootstrap,
    vm,
  };
}

export async function audit(
  { history, argument, vm, metadata },
  workflow,
  create
) {
  const session = create();
  const bundled = typeof workflow !== 'function';
  if (bundled) assert.equal(workflow.vm, vm, 'wrong bundle engine');
  const guest = stateGuest(
    await (vm === 'node' ? nodeGuest : quickGuest)(
      bundled ? bundleInput(history, argument, metadata) : argument,
      bundled
        ? workflow
        : {
            ...compileGuest(workflow, undefined, { shadow: vm, guestBindings }),
            resolveResource,
            streamId: getWorkflowRunStreamId,
          },
      undefined,
      tokenGenerator(history)
    ),
    argument
  );
  try {
    guest.observe(history.events);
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
