import {
  RUN_ERROR_CODES,
  ThrottleError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  messageRunSpecVersion,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { getMaxQueueDeliveries } from '../constants.js';
import { UNKEYED_WAKE_MISSING_RUN_DELIVERIES } from '../run-spec-routing.js';
import { getWorld, setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

registerStepFunction('ss_add', async (a: number, b: number) => a + b);

const workflowCode = `const add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("ss_add");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    const a = await add(1, 2);
    await sleep("1h");
    const b = await add(a, 3);
    return b;
  }${registerWorkflow()}`;

beforeEach(() => {
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  // Every step runs from its own message, so step invocations wake the run.
  vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  setWorld(undefined);
});

const emptyWorkflow = `async function workflow() { return 'done'; }${registerWorkflow()}`;

it('requeues on the World that owns the run, with its stored version, even after a route was cached', async () => {
  const { world, start, runId } = await setupOrchestratorRun(
    emptyWorkflow,
    [],
    { runSpecVersion: SPEC_VERSION_RATE_LIMITS }
  );
  const cached = await getWorld();
  cached.capabilities = { ...cached.capabilities, maxConcurrency: true };
  const active = world.asWorld();
  active.capabilities = cached.capabilities;
  setWorld(active);
  vi.spyOn(active, 'queue').mockRejectedValueOnce(new Error('queue offline'));
  await expect(world.deliver(start)).rejects.toThrow('queue offline');
  expect(eventsOf(world, 'run_started')).toHaveLength(0);
  await world.runUntilIdle();
  expect(world.queueCalls).toMatchObject([
    {
      queueName: start.queueName,
      message: { runId, runSpecVersion: SPEC_VERSION_RATE_LIMITS },
      opts: { deploymentId: 'dpl_test', specVersion: SPEC_VERSION_RATE_LIMITS },
    },
  ]);
  expect(await runResult(world)).toBe('done');
});

it('never replays an unkeyed wake when the routing read misses the run', async () => {
  const { world, start, runId } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = { ...adapter.capabilities, maxConcurrency: true };
  const missing = new WorkflowRunNotFoundError(runId);
  vi.spyOn(adapter.runs, 'get').mockRejectedValueOnce(missing);
  await expect(world.deliver(start)).rejects.toThrow(WorkflowRunNotFoundError);
  expect(world.creates).toHaveLength(0);
  await world.runUntilIdle();
  expect(world.queueCalls).toHaveLength(1);
  expect(await runResult(world)).toBe('done');
});

it('acknowledges an unkeyed wake for a missing run after a few deliveries, long before the delivery cap', async () => {
  const warnLog = vi.fn();
  const errorLog = vi.fn();
  const origForRun = runtimeLogger.forRun.bind(runtimeLogger);
  const forRunSpy = vi
    .spyOn(runtimeLogger, 'forRun')
    .mockImplementation((...args) => ({
      ...origForRun(...args),
      warn: warnLog,
      error: errorLog,
    }));
  try {
    const { world, start, runId } = await setupOrchestratorRun(
      emptyWorkflow,
      []
    );
    const adapter = await getWorld();
    adapter.capabilities = { ...adapter.capabilities, maxConcurrency: true };
    vi.spyOn(adapter.runs, 'get').mockRejectedValue(
      new WorkflowRunNotFoundError(runId)
    );
    expect(UNKEYED_WAKE_MISSING_RUN_DELIVERIES).toBeLessThan(
      getMaxQueueDeliveries()
    );
    // Every delivery up to the limit stays queued for a later read.
    await expect(world.deliver(start)).rejects.toThrow(
      WorkflowRunNotFoundError
    );
    for (let i = 1; i < UNKEYED_WAKE_MISSING_RUN_DELIVERIES; i++) {
      await expect(world.deliver(world.held[0]!)).rejects.toThrow(
        WorkflowRunNotFoundError
      );
    }
    expect(world.held).toHaveLength(1);
    // The next one acknowledges the wake: a warning, not the operator error.
    await world.deliver(world.held[0]!);
    expect(world.held).toHaveLength(0);
    expect(world.creates).toHaveLength(0);
    expect(world.queueCalls).toHaveLength(0);
    expect(warnLog).toHaveBeenCalledOnce();
    expect(warnLog.mock.calls[0]?.[1]).toEqual({
      attempt: UNKEYED_WAKE_MISSING_RUN_DELIVERIES + 1,
    });
    expect(errorLog).not.toHaveBeenCalled();
  } finally {
    forRunSpy.mockRestore();
  }
});

const namedError = (name: string, extra?: Record<string, unknown>) =>
  Object.assign(new Error(name), { name, ...extra });

const codedTypeError = (code: string) =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error(code), { code }),
  });

it.each([
  [
    'lookup 503',
    'lookup',
    () => new WorkflowWorldError('down', { status: 503 }),
  ],
  [
    'lookup TRANSPORT',
    'lookup',
    () => new WorkflowWorldError('closed', { code: 'TRANSPORT' }),
  ],
  [
    'lookup 429',
    'lookup',
    () => new ThrottleError('rate limited', { retryAfter: 5 }),
  ],
  [
    'send TooManyRequestsError',
    'send',
    () => namedError('TooManyRequestsError'),
  ],
  ['send InternalServerError', 'send', () => namedError('InternalServerError')],
  ['send ECONNRESET', 'send', () => codedTypeError('ECONNRESET')],
  ['send UND_ERR_INFO', 'send', () => codedTypeError('UND_ERR_INFO')],
] as const)('keeps redelivering transient wake %s past a low delivery cap until it recovers', async (_label, target, makeError) => {
  vi.stubEnv('WORKFLOW_MAX_QUEUE_DELIVERIES', '1');
  const { world, start } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = {
    ...adapter.capabilities,
    maxConcurrency: true,
    deploymentAffinity: true,
  };
  const spy =
    target === 'lookup'
      ? vi.spyOn(adapter.runs, 'get')
      : vi.spyOn(adapter, 'queue');
  spy.mockRejectedValueOnce(makeError()).mockRejectedValueOnce(makeError());

  // Attempt 1 (at cap) and attempt 2 (past cap) both stay queued.
  await expect(world.deliver(start)).rejects.toThrow();
  await expect(world.deliver(world.held[0]!)).rejects.toThrow();
  expect(world.held).toHaveLength(1);
  expect(world.creates).toHaveLength(0);

  // Attempt 3 succeeds, forwards the keyed wake, and completes the run.
  await world.runUntilIdle();
  expect(world.held).toHaveLength(0);
  expect(await runResult(world)).toBe('done');
});

it.each([
  [
    'lookup WorkflowRunNotFoundError',
    'lookup',
    (runId: string) => new WorkflowRunNotFoundError(runId),
  ],
  [
    'lookup 400',
    'lookup',
    () => new WorkflowWorldError('bad request', { status: 400 }),
  ],
  ['deployment config', 'deployment', () => new Error('missing deployment')],
  ['send unclassified', 'send', () => new Error('queue offline')],
  [
    'send ConsumerDiscoveryError',
    'send',
    () => namedError('ConsumerDiscoveryError'),
  ],
  [
    'send ConsumerRegistryNotConfiguredError',
    'send',
    () => namedError('ConsumerRegistryNotConfiguredError', { status: 503 }),
  ],
  [
    'send PayloadTooLargeError',
    'send',
    () => namedError('PayloadTooLargeError'),
  ],
  ['send BadRequestError', 'send', () => namedError('BadRequestError')],
  ['send UnauthorizedError', 'send', () => namedError('UnauthorizedError')],
  ['send ForbiddenError', 'send', () => namedError('ForbiddenError')],
  ['send ERR_INVALID_URL', 'send', () => codedTypeError('ERR_INVALID_URL')],
  [
    'send UND_ERR_INVALID_ARG',
    'send',
    () => codedTypeError('UND_ERR_INVALID_ARG'),
  ],
] as const)('bounds permanent wake %s failure without failing the run', async (_label, target, makeError) => {
  vi.stubEnv('WORKFLOW_MAX_QUEUE_DELIVERIES', '1');
  const { world, start, runId } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = {
    ...adapter.capabilities,
    maxConcurrency: true,
    deploymentAffinity: true,
  };
  adapter.isDeploymentUnavailableError = (err) =>
    (err as { name?: unknown } | null)?.name === 'ConsumerDiscoveryError';
  const err = makeError(runId);
  if (target === 'lookup') {
    vi.spyOn(adapter.runs, 'get').mockRejectedValue(err);
  } else if (target === 'deployment') {
    vi.spyOn(adapter, 'getDeploymentId').mockRejectedValue(err);
  } else {
    vi.spyOn(adapter, 'queue').mockRejectedValue(err);
  }

  await expect(world.deliver(start)).rejects.toThrow();
  await world.runUntilIdle(2);
  expect(world.held).toHaveLength(0);
  expect(world.creates).toHaveLength(0);
});

it.each([
  [
    'routing',
    () => new WorkflowWorldError('secret=tok_bad', { status: 400 }),
    {
      attempt: 2,
      phase: 'routing',
      errorName: 'WorkflowWorldError',
      status: 400,
    },
  ],
  [
    'forward',
    () =>
      Object.assign(new Error('secret=tok_reg'), {
        name: 'ConsumerRegistryNotConfiguredError',
        status: 503,
      }),
    {
      attempt: 2,
      phase: 'forward',
      errorName: 'ConsumerRegistryNotConfiguredError',
      status: 503,
    },
  ],
] as const)('logs safe structured diagnostics when %s exhausts the delivery cap', async (phase, makeError, expectedMeta) => {
  vi.stubEnv('WORKFLOW_MAX_QUEUE_DELIVERIES', '1');
  const errorLog = vi.fn();
  const origForRun = runtimeLogger.forRun.bind(runtimeLogger);
  const forRunSpy = vi
    .spyOn(runtimeLogger, 'forRun')
    .mockImplementation((...args) => ({
      ...origForRun(...args),
      error: errorLog,
    }));
  try {
    const { world, start } = await setupOrchestratorRun(emptyWorkflow, []);
    const adapter = await getWorld();
    adapter.capabilities = {
      ...adapter.capabilities,
      maxConcurrency: true,
      deploymentAffinity: true,
    };
    const spy =
      phase === 'routing'
        ? vi.spyOn(adapter.runs, 'get')
        : vi.spyOn(adapter, 'queue');
    spy.mockRejectedValue(makeError());

    await expect(world.deliver(start)).rejects.toThrow();
    await world.deliver(world.held[0]!);
    expect(errorLog).toHaveBeenCalledOnce();
    const meta = errorLog.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(meta).toEqual(expectedMeta);
    expect(JSON.stringify(errorLog.mock.calls[0])).not.toContain('secret=');
  } finally {
    forRunSpy.mockRestore();
  }
});

it('preserves spec 8 transient lookup retries and max-deliveries semantics under a low cap', async () => {
  vi.stubEnv('WORKFLOW_MAX_QUEUE_DELIVERIES', '1');
  const { world, start } = await setupOrchestratorRun(emptyWorkflow, [], {
    runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  });
  const adapter = await getWorld();
  adapter.capabilities = { ...adapter.capabilities, maxConcurrency: true };
  vi.spyOn(adapter.runs, 'get')
    .mockRejectedValueOnce(new WorkflowWorldError('down', { status: 503 }))
    .mockRejectedValueOnce(new WorkflowWorldError('down', { status: 503 }));

  // Attempts 1 and 2 retry the transient lookup failure instead of dropping it.
  await expect(world.deliver(start)).rejects.toThrow('down');
  await expect(world.deliver(world.held[0]!)).rejects.toThrow('down');
  expect(world.creates).toHaveLength(0);

  // Attempt 3 resolves the spec 8 run and falls through to spec 8's cap failure.
  await world.deliver(world.held[0]!);
  expect(world.held).toHaveLength(0);
  expect(eventsOf(world, 'run_failed')).toMatchObject([
    { eventData: { errorCode: RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED } },
  ]);
});

it('never swallows routing errors for a non-plain unstamped message past the cap', async () => {
  vi.stubEnv('WORKFLOW_MAX_QUEUE_DELIVERIES', '1');
  const { world, start, runId } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = { ...adapter.capabilities, maxConcurrency: true };
  start.message = { runId, completeWaits: ['wait_1'] };
  vi.spyOn(adapter.runs, 'get').mockRejectedValue(new Error('lookup failed'));

  await expect(world.deliver(start)).rejects.toThrow('lookup failed');
  await expect(world.deliver(world.held[0]!)).rejects.toThrow('lookup failed');
  expect(world.held).toHaveLength(1);
});

it('keys a wake rerouted by an older deployment and preserves resume timing', async () => {
  const { world, start, runId } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = {
    ...adapter.capabilities,
    maxConcurrency: true,
    deploymentAffinity: true,
  };
  const hookResumeTiming = {
    resumeRequestedAtMs: 100,
    queuePublishRequestedAtMs: 125,
  };
  start.message = {
    runId,
    deploymentMismatchRetryCount: 1,
    hookResumeTiming,
    hookInput: undefined,
  };
  await world.deliver(start);
  expect(world.creates).toHaveLength(0);
  expect(world.queueCalls).toMatchObject([
    {
      message: { runId, runSpecVersion: adapter.specVersion, hookResumeTiming },
    },
  ]);
  await world.runUntilIdle();
  expect(await runResult(world)).toBe('done');
});

it.each([
  0, 1,
])('leaves an unstamped wake to the deployment guard with %i reroutes allowed', async (limit) => {
  vi.stubEnv('WORKFLOW_DEPLOYMENT_MISMATCH_MAX_RETRIES', String(limit));
  const { world, start } = await setupOrchestratorRun(emptyWorkflow, []);
  const adapter = await getWorld();
  adapter.capabilities = {
    ...adapter.capabilities,
    maxConcurrency: true,
    deploymentAffinity: true,
  };
  adapter.getDeploymentId = async () => 'dpl_elsewhere';
  await world.deliver(start);
  if (limit > 0) {
    expect(world.queueCalls).toMatchObject([
      {
        message: {
          deploymentMismatchRetryCount: 1,
          runSpecVersion: adapter.specVersion,
        },
        opts: { deploymentId: 'dpl_test', delaySeconds: 1 },
      },
    ]);
    expect(world.creates).toHaveLength(0);
    return;
  }
  expect(world.queueCalls).toHaveLength(0);
  expect(eventsOf(world, 'run_failed')).toMatchObject([
    { eventData: { errorCode: RUN_ERROR_CODES.DEPLOYMENT_MISMATCH } },
  ]);
});

describe.each([
  'node',
  'quickjs',
] as const)('spec stamps on a spec 9 run (%s engine)', (engine) => {
  it('stamps every message it sends with the run spec version', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Every message the run's deliveries send names its spec version, so
    // the World can key and serialize it without reading the run.
    const { world } = await setupOrchestratorRun(workflowCode, [], {}, engine);
    const before = world.queueCalls.length;
    for (let i = 0; i < 20 && world.held.length > 0; i++) {
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      await world.deliver(world.held[0]!);
    }
    expect(await runResult(world)).toBe(6);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);

    const sent = world.queueCalls.slice(before);
    // Step outcomes woke the run, and on the node engine the sleep armed a
    // timer. (The QuickJS replay clock trails the faked Date here, so its
    // sleep's resumeAt is already past when it is created, and the delivery
    // completes it without a timer.)
    expect(
      sent.some((call) => (call.message as { stepId?: string }).stepId)
    ).toBe(true);
    expect(
      sent.some(
        (call) =>
          (call.message as { waitContinuation?: unknown }).waitContinuation
      )
    ).toBe(engine === 'node');
    expect(
      sent.some(
        (call) =>
          !(call.message as { stepId?: string }).stepId &&
          !(call.message as { waitContinuation?: unknown }).waitContinuation
      )
    ).toBe(true);
    for (const call of sent) {
      expect(messageRunSpecVersion(call.message)).toBe(
        SPEC_VERSION_SINGLE_ORCHESTRATOR
      );
    }
  });
});
