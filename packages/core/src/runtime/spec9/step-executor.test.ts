import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EntityConflictError,
  FatalError,
  RetryableError,
  StreamError,
} from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import type {
  CreateEventParams,
  CreateEventRequest,
  Event,
  World,
} from '@workflow/world';
import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { createWorld } from '@workflow/world-local';
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCK_POLL_INTERVAL_MS } from '../../flushable-stream.js';
import { runtimeLogger, stepLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import {
  dehydrateStepArguments,
  hydrateStepError,
} from '../../serialization.js';
import { setAttributes } from '../../set-attributes.js';
import { contextStorage } from '../../step/context-storage.js';
import {
  getStepMetadata,
  type StepMetadata,
} from '../../step/get-step-metadata.js';
import { getWritable } from '../../step/writable-stream.js';
import {
  STREAM_NAME_SYMBOL,
  STREAM_SERVER_RUN_ID_SYMBOL,
} from '../../symbols.js';
import { THENABLE_MAX_DEPTH } from '../../types.js';
import { getComputeInstanceId } from '../compute-instance.js';
import {
  UNSERIALIZABLE_STEP_INPUT_MARKER,
  unserializableStepInputPlaceholder,
} from '../unserializable-step.js';
import { setWorld } from '../world.js';
import {
  BatchStartReports,
  exceededMaxRetriesMessage,
  executeStep,
  failStepForExhaustedDeliveries,
  failStepForExhaustedRetries,
  START_REFUSED_WARNING,
  START_UNANSWERED_WARNING,
  type StepEventWriter,
} from './step-executor.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const RUN = 'wrun_executor';

registerStepFunction('exec_ok', async (n: number) => n * 2);
registerStepFunction('exec_retry', async () => {
  throw new RetryableError('later', {
    retryAfter: new Date(Date.now() + 60_000),
  });
});

function recordingWriter(failOn?: string) {
  const written: CreateEventRequest[] = [];
  const createEvent: StepEventWriter = async (data) => {
    if (data.eventType === failOn) {
      throw new EntityConflictError('refused');
    }
    written.push(data);
    return {
      event: {
        ...data,
        runId: RUN,
        eventId: `evnt_${written.length}`,
        createdAt: new Date(),
      } as Event,
    };
  };
  return { written, createEvent };
}

const world = {
  getEncryptionKeyForRun: async () => undefined,
} as unknown as World;

async function input(args: unknown[]) {
  return (await dehydrateStepArguments({ args }, RUN, undefined)) as Uint8Array;
}

const base = {
  world,
  workflowRunId: RUN,
  workflowName: 'workflow',
  workflowStartedAt: Date.now(),
  stepId: 'step_a',
};

describe('executeStep', () => {
  it('writes stepName and attempt on step_started and the outcome', async () => {
    const { written, createEvent } = recordingWriter();
    const result = await executeStep({
      ...base,
      createEvent,
      stepName: 'exec_ok',
      attempt: 2,
      input: await input([21]),
    });
    expect(result.type).toBe('completed');
    expect(written.map((e) => e.eventType)).toEqual([
      'step_started',
      'step_completed',
    ]);
    expect(written[0]).toMatchObject({
      eventData: { stepName: 'exec_ok', attempt: 2 },
    });
    expect(written[1]).toMatchObject({ eventData: { stepName: 'exec_ok' } });
  });

  it('writes no start of its own when the caller already started the attempt', async () => {
    const { written, createEvent } = recordingWriter();
    await executeStep({
      ...base,
      createEvent,
      stepName: 'exec_ok',
      attempt: 1,
      input: await input([1]),
      started: { startedAt: new Date() },
    });
    expect(written.map((e) => e.eventType)).toEqual(['step_completed']);
  });

  it('writes step_retrying with the attempt and retryAfter, and asks for the delay', async () => {
    const { written, createEvent } = recordingWriter();
    const result = await executeStep({
      ...base,
      createEvent,
      stepName: 'exec_retry',
      attempt: 1,
      input: await input([]),
    });
    expect(result.type).toBe('retry');
    expect(written[1]).toMatchObject({
      eventType: 'step_retrying',
      eventData: {
        stepName: 'exec_retry',
        attempt: 1,
        retryAfter: expect.any(Date),
      },
    });
    if (result.type === 'retry') {
      expect(result.timeoutSeconds).toBeGreaterThan(50);
    }
  });

  it('fails the step instead of retrying past its message retention', async () => {
    const { written, createEvent } = recordingWriter();
    const result = await executeStep({
      ...base,
      createEvent,
      stepName: 'exec_retry',
      attempt: 1,
      input: await input([]),
      retryOutlivesMessage: () => true,
    });
    expect(result.type).toBe('failed');
    expect(written.map((e) => e.eventType)).toEqual([
      'step_started',
      'step_failed',
    ]);
    expect(written[1]).toMatchObject({ eventData: { attempt: 1 } });
  });

  it('never reads a refusal as "someone else ran it"', async () => {
    const { createEvent } = recordingWriter('step_started');
    await expect(
      executeStep({
        ...base,
        createEvent,
        stepName: 'exec_ok',
        attempt: 1,
        input: await input([1]),
      })
    ).rejects.toThrow(EntityConflictError);
  });

  it('does not run the body when beforeBody throws', async () => {
    const { written, createEvent } = recordingWriter();
    const body = vi.fn();
    registerStepFunction('exec_guarded', body);
    await expect(
      executeStep({
        ...base,
        createEvent,
        stepName: 'exec_guarded',
        attempt: 1,
        input: await input([]),
        beforeBody: () => {
          throw new Error('superseded');
        },
      })
    ).rejects.toThrow('superseded');
    expect(body).not.toHaveBeenCalled();
    expect(written.map((e) => e.eventType)).toEqual(['step_started']);
  });

  it.each([
    [undefined, 4],
    [2, 3],
    [0, 1],
  ])('exposes maxAttempts for maxRetries %s as %s', async (maxRetries, maxAttempts) => {
    const { createEvent } = recordingWriter();
    const stepName = `exec_meta_${maxRetries}`;
    let metadata: StepMetadata | undefined;
    registerStepFunction(
      stepName,
      Object.assign(
        async () => {
          metadata = getStepMetadata();
        },
        { maxRetries }
      )
    );
    const result = await executeStep({
      ...base,
      createEvent,
      stepName,
      attempt: 1,
      input: await input([]),
    });
    expect(result.type).toBe('completed');
    expect(metadata).toMatchObject({ attempt: 1, maxAttempts });
  });

  it('fails a step for exhausted retries without running it', async () => {
    const { written, createEvent } = recordingWriter();
    const result = await failStepForExhaustedRetries({
      createEvent,
      workflowRunId: RUN,
      workflowName: base.workflowName,
      stepId: 'step_a',
      stepName: 'exec_ok',
      attempt: 2,
      maxRetries: 0,
      encryptionKey: undefined,
    });
    expect(result.type).toBe('failed');
    expect(written).toEqual([
      expect.objectContaining({
        eventType: 'step_failed',
        eventData: expect.objectContaining({ attempt: 2 }),
      }),
    ]);
  });

  it('names the workflow on every step_failed', async () => {
    // world-vercel stores an outcome's payload under the workflow name. It
    // looks the name up for a write sent alone, but refuses a batch whose
    // payload frames do not carry it, and a run-ahead step_failed is batched
    // with the writes queued next to it.
    const { written, createEvent } = recordingWriter();
    const maxRetries = 0;
    const fatal = uniqueStepName();
    registerStepFunction(fatal, async () => {
      throw new FatalError('no');
    });
    const exhausted = uniqueStepName();
    registerStepFunction(
      exhausted,
      Object.assign(async () => {}, { maxRetries })
    );
    const step = { ...base, createEvent, input: await input([]) };
    const results = [
      // The body throws.
      await executeStep({ ...step, stepName: fatal, attempt: 1 }),
      // A retry the step's message would not live to see.
      await executeStep({
        ...step,
        stepName: 'exec_retry',
        attempt: 1,
        retryOutlivesMessage: () => true,
      }),
      // No such step in this deployment.
      await executeStep({
        ...step,
        stepName: 'step//./step-executor-test//neverRegistered',
        attempt: 1,
      }),
      // An attempt past the retry budget.
      await executeStep({
        ...step,
        stepName: exhausted,
        attempt: maxRetries + 2,
      }),
      // A message delivered past the delivery cap.
      await failStepForExhaustedDeliveries({
        createEvent,
        workflowRunId: RUN,
        workflowName: base.workflowName,
        stepId: base.stepId,
        stepName: 'exec_ok',
        attempt: 1,
        deliveries: 2,
        maxDeliveries: 1,
        encryptionKey: undefined,
      }),
    ];
    expect(results.map((result) => result.type)).toEqual(
      results.map(() => 'failed')
    );
    const failures = written.filter((e) => e.eventType === 'step_failed');
    expect(failures).toHaveLength(results.length);
    for (const failure of failures) {
      expect(failure.eventData).toMatchObject({
        workflowName: base.workflowName,
      });
    }
  });

  it('names the attempt that left no outcome in the exhausted-retries message', () => {
    const startedAt = new Date('2026-01-02T03:04:05.678Z');
    const message = exceededMaxRetriesMessage('exec_ok', 0, {
      attempt: 1,
      startedAt,
    });
    expect(message.startsWith(exceededMaxRetriesMessage('exec_ok', 0))).toBe(
      true
    );
    expect(message).toContain(
      `attempt 1 started at ${startedAt.toISOString()}`
    );
  });
});

// --- Executor behavior against a World with streams (world-local) ---------
//
// The executor's writes go through the caller's writer; here a plain
// out-of-band writer over world-local, as a background step's handler uses.

const MAX_RETRIES = 3; // maxRetries + 1 = 4 attempts allowed

let counter = 0;
function uniqueStepName(): string {
  counter += 1;
  return `step//./step-executor-test//localStep${counter}`;
}

function makeLocalWorld(): World {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-step-executor-'));
  return createWorld({ dataDir, tag: `t${counter}` });
}

/**
 * Writes run_created, run_started and the step's step_created, and returns
 * what `executeStep` needs to run that step.
 */
async function setupStep(
  world: World,
  stepName: string,
  options: { input?: unknown } = {}
) {
  const created = await world.events.create(null, {
    eventType: 'run_created',
    specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'wf',
      input: await dehydrateStepArguments([], 'run', undefined),
    },
  });
  const runId = created.run!.runId;
  await world.events.create(runId, {
    eventType: 'run_started',
    specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    eventData: {},
  } as never);
  const stepId = `step_local_${counter}`;
  const stepInput = (await dehydrateStepArguments(
    options.input ?? { args: [], closureVars: undefined, thisVal: undefined },
    runId,
    undefined
  )) as Uint8Array;
  await world.events.create(runId, {
    eventType: 'step_created',
    specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    correlationId: stepId,
    eventData: { stepName, input: stepInput },
  });
  const createEvent: StepEventWriter = (data, params) =>
    world.events.create(runId, data, params);
  return {
    runId,
    stepId,
    params: {
      world,
      createEvent,
      workflowRunId: runId,
      workflowName: 'wf',
      workflowStartedAt: Date.now(),
      stepId,
      stepName,
      attempt: 1,
      input: stepInput,
    },
  };
}

async function eventsFor(
  world: World,
  runId: string,
  stepId: string,
  eventType: Event['eventType']
): Promise<Event[]> {
  const { data } = await world.events.list({ runId });
  return data.filter(
    (e) => e.eventType === eventType && e.correlationId === stepId
  );
}

async function runWritableStep(options: {
  releaseLock: boolean;
  awaitWrite?: boolean;
  delayBeforeWriterMs?: number;
  closeAfterRelease?: boolean;
  writeImpl?: () => Promise<void>;
  session?: ReturnType<NonNullable<World['streams']['createWriteSession']>>;
  throwAfterRelease?: boolean;
}) {
  const world = makeLocalWorld();
  setWorld(world);
  if (options.session)
    world.streams.createWriteSession = () => options.session!;
  if (options.writeImpl) {
    world.streams.write = vi.fn(
      options.writeImpl
    ) as typeof world.streams.write;
  }
  const stepName = uniqueStepName();
  registerStepFunction(stepName, async () => {
    const writable = getWritable<string>();
    if (options.delayBeforeWriterMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, options.delayBeforeWriterMs)
      );
    }
    const writer = writable.getWriter();
    const write = writer.write('snapshot');
    if (options.awaitWrite !== false) await write;
    if (options.releaseLock) writer.releaseLock();
    if (options.closeAfterRelease) await writable.close();
    if (options.throwAfterRelease) throw new Error('step failed after release');
    return 'ok';
  });
  const { runId, stepId, params } = await setupStep(world, stepName);
  return { execution: executeStep(params), world, runId, stepId };
}

describe('executeStep — a stream write the World marks fatal', () => {
  afterEach(() => {
    setWorld(undefined);
    vi.restoreAllMocks();
  });

  it('fails the step without a retry', async () => {
    const world = makeLocalWorld();
    setWorld(world);
    // As world-vercel reports an append to a stream that takes no more
    // chunks (HTTP 409).
    world.streams.write = vi.fn(async () => {
      throw Object.assign(
        new StreamError('Stream write failed: HTTP 409', { status: 409 }),
        { fatal: true }
      );
    }) as typeof world.streams.write;
    world.streams.writeMulti = world.streams.write as never;
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writer = getWritable<string>().getWriter();
      await writer.write('chunk');
      writer.releaseLock();
      return 'done';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);
    vi.spyOn(runtimeLogger, 'error').mockImplementation(() => {});

    await expect(executeStep(params)).resolves.toMatchObject({
      type: 'failed',
    });
    expect(await eventsFor(world, runId, stepId, 'step_failed')).toHaveLength(
      1
    );
    expect(await eventsFor(world, runId, stepId, 'step_retrying')).toHaveLength(
      0
    );
  });
});

describe('executeStep — stream durability barrier', () => {
  afterEach(() => {
    setWorld(undefined);
    delete process.env.WORKFLOW_STEP_STREAM_DRAIN_TIMEOUT_MS;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    false,
    true,
  ])('releases stateful writers when the step ends (throws: %s)', async (throwAfterRelease) => {
    const session = {
      write: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    };
    const { execution } = await runWritableStep({
      releaseLock: true,
      session,
      throwAfterRelease,
    });
    await execution;
    expect(session.write).toHaveBeenCalledTimes(1);
    expect(session.release).toHaveBeenCalledTimes(1);
    expect(session.close).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it('writes step_completed only after a released writer drains', async () => {
    const writeGate = withResolvers<void>();
    const { execution, world, runId, stepId } = await runWritableStep({
      releaseLock: true,
      writeImpl: () => writeGate.promise,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
    writeGate.resolve();
    await expect(execution).resolves.toMatchObject({
      type: 'completed',
      hasPendingOps: false,
    });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(1);
  });

  it('does not durably block a step that keeps its writer lock', async () => {
    const writeGate = withResolvers<void>();
    const { execution } = await runWritableStep({
      releaseLock: false,
      awaitWrite: false,
      writeImpl: () => writeGate.promise,
    });
    await expect(execution).resolves.toMatchObject({
      type: 'completed',
      hasPendingOps: true,
    });
    writeGate.resolve();
  });

  it('does not settle before the step acquires and releases its writer', async () => {
    const writeGate = withResolvers<void>();
    const { execution, world, runId, stepId } = await runWritableStep({
      releaseLock: true,
      delayBeforeWriterMs: LOCK_POLL_INTERVAL_MS * 3,
      writeImpl: () => writeGate.promise,
    });
    await new Promise((resolve) =>
      setTimeout(resolve, LOCK_POLL_INTERVAL_MS * 5)
    );
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
    writeGate.resolve();
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
  });

  it('orders unsettled writes before the release checkpoint', async () => {
    const writeGate = withResolvers<void>();
    const { execution, world, runId, stepId } = await runWritableStep({
      releaseLock: true,
      awaitWrite: false,
      writeImpl: () => writeGate.promise,
    });
    await new Promise((resolve) => setTimeout(resolve, 520));
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
    writeGate.resolve();
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
  });

  it('drains a revived forwarded writable argument before completion', async () => {
    const writeGate = withResolvers<void>();
    const world = makeLocalWorld();
    setWorld(world);
    world.streams.write = vi.fn(
      () => writeGate.promise
    ) as typeof world.streams.write;
    const forwarded = new WritableStream<string>();
    Object.defineProperty(forwarded, STREAM_NAME_SYMBOL, {
      value: 'strm_forwarded',
    });
    Object.defineProperty(forwarded, STREAM_SERVER_RUN_ID_SYMBOL, {
      value: 'wrun_forwarded_owner',
    });
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async (writable: WritableStream<string>) => {
      const writer = writable.getWriter();
      await writer.write('forwarded snapshot');
      writer.releaseLock();
      return 'ok';
    });
    const { runId, stepId, params } = await setupStep(world, stepName, {
      input: { args: [forwarded], closureVars: undefined, thisVal: undefined },
    });
    const execution = executeStep(params);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
    writeGate.resolve();
    await expect(execution).resolves.toMatchObject({
      type: 'completed',
      hasPendingOps: false,
    });
  });

  it('allows a released writable to close normally before step end', async () => {
    const { execution, world, runId, stepId } = await runWritableStep({
      releaseLock: true,
      closeAfterRelease: true,
    });
    await expect(execution).resolves.toMatchObject({
      type: 'completed',
      hasPendingOps: false,
    });
    expect(await eventsFor(world, runId, stepId, 'step_retrying')).toHaveLength(
      0
    );
    expect(await eventsFor(world, runId, stepId, 'step_failed')).toHaveLength(
      0
    );
  });

  it.each([
    false,
    true,
  ])('reports remaining ops after a slow released writable close drains (background op: %s)', async (hasBackgroundOp) => {
    const world = makeLocalWorld();
    setWorld(world);
    const backgroundOp = withResolvers<void>();
    const closeGate = withResolvers<void>();
    const closeStarted = withResolvers<void>();
    const settlementStarted = withResolvers<void>();
    const close = world.streams.close.bind(world.streams);
    world.streams.close = vi.fn(async (...args: Parameters<typeof close>) => {
      closeStarted.resolve();
      await closeGate.promise;
      return close(...args);
    });
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writable = getWritable<string>();
      const writer = writable.getWriter();
      await writer.write('snapshot');
      writer.releaseLock();
      await writable.close();
      // The public transform is closed, but its downstream pipe can still be
      // waiting for the World close. Observe the executor entering that wait.
      const ctx = contextStorage.getStore()!;
      if (hasBackgroundOp) ctx.ops.push(backgroundOp.promise);
      const state = ctx.streamStates![0];
      const settle = state.settleReleasedWrites!;
      vi.spyOn(state, 'settleReleasedWrites').mockImplementation(() => {
        settlementStarted.resolve();
        return settle();
      });
      return 'ok';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);
    const written: string[] = [];
    const createEvent: StepEventWriter = (data, p) => {
      written.push(data.eventType);
      return params.createEvent(data, p);
    };
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const execution = executeStep({ ...params, createEvent });
    try {
      await Promise.all([closeStarted.promise, settlementStarted.promise]);
      // Expire the 500ms ops heuristic while the durability barrier is held.
      await vi.advanceTimersByTimeAsync(500);
      expect(written).not.toContain('step_completed');
      closeGate.resolve();
      await expect(execution).resolves.toMatchObject({
        type: 'completed',
        hasPendingOps: hasBackgroundOp,
      });
      expect(
        await eventsFor(world, runId, stepId, 'step_completed')
      ).toHaveLength(1);
    } finally {
      closeGate.resolve();
      backgroundOp.resolve();
      await execution;
    }
  });

  it('bounds a throwing step drain and preserves the user error on retry', async () => {
    process.env.WORKFLOW_STEP_STREAM_DRAIN_TIMEOUT_MS = '400';
    const world = makeLocalWorld();
    setWorld(world);
    const writeGate = withResolvers<void>();
    const settlementStarted = withResolvers<void>();
    const released = withResolvers<void>();
    world.streams.createWriteSession = () => ({
      write: () => writeGate.promise,
      close: async () => {},
      release: () => released.resolve(),
    });
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writer = getWritable<string>().getWriter();
      await writer.write('accepted prefix');
      writer.releaseLock();
      const state = contextStorage.getStore()!.streamStates![0];
      const settle = state.settleReleasedWrites!;
      vi.spyOn(state, 'settleReleasedWrites').mockImplementation(() => {
        settlementStarted.resolve();
        return settle();
      });
      throw new Error('original step failure');
    });
    const { runId, stepId, params } = await setupStep(world, stepName);
    const written: string[] = [];
    const createEvent: StepEventWriter = (data, p) => {
      written.push(data.eventType);
      return params.createEvent(data, p);
    };
    const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const execution = executeStep({ ...params, createEvent });
    try {
      await settlementStarted.promise;
      await vi.advanceTimersByTimeAsync(399);
      expect(written).not.toContain('step_retrying');
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(execution).resolves.toMatchObject({ type: 'retry' });
      expect(warn).toHaveBeenCalledWith(
        'Failed to drain released streams after step error',
        {
          workflowRunId: runId,
          stepId,
          error: 'Timed out draining step stream writes after 400ms',
        }
      );
      const retrying = await eventsFor(world, runId, stepId, 'step_retrying');
      expect(retrying).toHaveLength(1);
      const error = (await hydrateStepError(
        (retrying[0].eventData as { error: unknown }).error,
        runId,
        undefined
      )) as Error;
      expect(error.message).toBe('original step failure');
    } finally {
      writeGate.resolve();
      await released.promise;
      await execution;
    }
  });

  it('does not complete successfully when the drain times out', async () => {
    process.env.WORKFLOW_STEP_STREAM_DRAIN_TIMEOUT_MS = '10';
    const { execution, world, runId, stepId } = await runWritableStep({
      releaseLock: true,
      writeImpl: () => new Promise<void>(() => {}),
    });
    await expect(execution).resolves.toMatchObject({ type: 'retry' });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
  });

  it('does not complete successfully when the drain fails', async () => {
    const { execution, world, runId, stepId } = await runWritableStep({
      releaseLock: true,
      writeImpl: async () => {
        throw new Error('stream write failed');
      },
    });
    await expect(execution).resolves.toMatchObject({ type: 'retry' });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
  });

  it('an aborted stream does not bypass another stream drain', async () => {
    const writeGate = withResolvers<void>();
    const world = makeLocalWorld();
    setWorld(world);
    world.streams.write = vi.fn(async (_runId, name) => {
      if (name.endsWith('_aborted')) {
        throw Object.assign(new Error('client disconnected'), {
          name: 'AbortError',
        });
      }
      await writeGate.promise;
    }) as typeof world.streams.write;
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const aborted = getWritable<string>({ namespace: 'aborted' }).getWriter();
      const durable = getWritable<string>({ namespace: 'durable' }).getWriter();
      await aborted.write('a');
      await durable.write('b');
      aborted.releaseLock();
      durable.releaseLock();
      return 'ok';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);
    const execution = executeStep(params);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
    writeGate.resolve();
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
  });

  it.each([
    'AbortError',
    'ResponseAborted',
  ])('tolerates a client disconnect named %s during drain', async (name) => {
    const { execution } = await runWritableStep({
      releaseLock: true,
      writeImpl: async () => {
        throw Object.assign(new Error('client disconnected'), { name });
      },
    });
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
  });
});

describe('executeStep — a stream failure the step body handled', () => {
  afterEach(() => {
    setWorld(undefined);
    vi.restoreAllMocks();
  });

  function failingStreamWorld(): World {
    const world = makeLocalWorld();
    setWorld(world);
    world.streams.write = vi.fn(async () => {
      throw new StreamError('Stream write failed: HTTP 503', { status: 503 });
    }) as typeof world.streams.write;
    world.streams.writeMulti = world.streams.write as never;
    return world;
  }

  /** Write until the stream's failure reaches the writer, then catch it. */
  async function writeUntilRejected(
    writer: WritableStreamDefaultWriter<string>
  ): Promise<unknown> {
    for (let i = 0; i < 50; i++) {
      try {
        await writer.write(`chunk ${i}`);
      } catch (error) {
        return error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the stream failure never reached the writer');
  }

  it('completes the step when the body caught the rejected write and returned', async () => {
    const world = failingStreamWorld();
    let caught: unknown;
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writer = getWritable<string>().getWriter();
      caught = await writeUntilRejected(writer);
      writer.releaseLock();
      return 'done';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});

    await expect(executeStep(params)).resolves.toMatchObject({
      type: 'completed',
    });
    expect(StreamError.is(caught)).toBe(true);
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(1);
  });

  it('fails the step when the body re-throws the rejected write', async () => {
    const world = failingStreamWorld();
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writer = getWritable<string>().getWriter();
      throw await writeUntilRejected(writer);
    });
    const { runId, stepId, params } = await setupStep(world, stepName);

    await expect(executeStep(params)).resolves.toMatchObject({
      type: 'retry',
    });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
  });

  it('fails the step when the failure never reached the body', async () => {
    const world = failingStreamWorld();
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writer = getWritable<string>().getWriter();
      // Accepted into the buffer; the server write fails after this resolves.
      await writer.write('chunk');
      writer.releaseLock();
      return 'done';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);

    await expect(executeStep(params)).resolves.toMatchObject({
      type: 'retry',
    });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
  });

  it('fails the step when the body caught an unrelated writer rejection', async () => {
    const world = failingStreamWorld();
    let caught: unknown;
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const writer = getWritable<string>().getWriter();
      await writer.write('chunk');
      writer.releaseLock();
      // A released writer rejects with its own TypeError, not the stream's
      // server failure, so the body has not seen that failure.
      caught = await writer.write('late').catch((error: unknown) => error);
      return 'done';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);

    await expect(executeStep(params)).resolves.toMatchObject({
      type: 'retry',
    });
    expect(caught).toBeInstanceOf(TypeError);
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
  });

  it('still fails the step for another stream whose failure the body never saw', async () => {
    const world = failingStreamWorld();
    const stepName = uniqueStepName();
    registerStepFunction(stepName, async () => {
      const seen = getWritable<string>({ namespace: 'seen' }).getWriter();
      const unseen = getWritable<string>({ namespace: 'unseen' }).getWriter();
      await unseen.write('chunk');
      unseen.releaseLock();
      await writeUntilRejected(seen);
      seen.releaseLock();
      return 'done';
    });
    const { runId, stepId, params } = await setupStep(world, stepName);
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});

    await expect(executeStep(params)).resolves.toMatchObject({
      type: 'retry',
    });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(0);
  });
});

describe('executeStep — the last allowed attempt', () => {
  let bodyRuns = 0;
  function registerFailing(): string {
    const stepName = uniqueStepName();
    registerStepFunction(
      stepName,
      Object.assign(
        async () => {
          bodyRuns++;
          throw new Error('still broken');
        },
        { maxRetries: MAX_RETRIES }
      )
    );
    return stepName;
  }

  beforeEach(() => {
    bodyRuns = 0;
  });

  it('runs attempt maxRetries + 1 and fails the step when it throws', async () => {
    const world = makeLocalWorld();
    const stepName = registerFailing();
    const { runId, stepId, params } = await setupStep(world, stepName);
    const result = await executeStep({
      ...params,
      attempt: MAX_RETRIES + 1,
    });
    expect(result.type).toBe('failed');
    expect(bodyRuns).toBe(1);
    expect(await eventsFor(world, runId, stepId, 'step_started')).toHaveLength(
      1
    );
    expect(await eventsFor(world, runId, stepId, 'step_retrying')).toHaveLength(
      0
    );
    const [failed] = await eventsFor(world, runId, stepId, 'step_failed');
    const error = (await hydrateStepError(
      (failed.eventData as { error: unknown }).error,
      runId,
      undefined
    )) as Error;
    expect(error.message).toContain(`failed after ${MAX_RETRIES} retries`);
    expect(error.message).toContain('still broken');
  });

  it('retries attempt maxRetries when it throws', async () => {
    const world = makeLocalWorld();
    const stepName = registerFailing();
    const { runId, stepId, params } = await setupStep(world, stepName);
    const result = await executeStep({
      ...params,
      attempt: MAX_RETRIES,
    });
    expect(result.type).toBe('retry');
    expect(bodyRuns).toBe(1);
    expect(await eventsFor(world, runId, stepId, 'step_failed')).toHaveLength(
      0
    );
  });
});

describe('executeStep — request and compute provenance', () => {
  function capture() {
    const calls: Array<{
      data: CreateEventRequest;
      params?: CreateEventParams;
    }> = [];
    const createEvent: StepEventWriter = async (data, params) => {
      calls.push({ data, params });
      return {
        event: {
          ...data,
          runId: RUN,
          eventId: `evnt_${calls.length}`,
          createdAt: new Date(),
        } as Event,
      };
    };
    return { calls, createEvent };
  }

  it('stamps request and compute provenance on step_started', async () => {
    const { calls, createEvent } = capture();
    await executeStep({
      ...base,
      createEvent,
      requestId: 'req_step_executor',
      stepName: 'exec_ok',
      attempt: 1,
      input: await input([1]),
    });
    const started = calls.find((c) => c.data.eventType === 'step_started');
    expect(started?.params).toMatchObject({
      requestId: 'req_step_executor',
      computeInstanceId: getComputeInstanceId(),
    });
  });

  it.each([
    ['empty', ''],
    ['unavailable', undefined],
  ])('omits a requestId that is %s', async (_label, requestId) => {
    const { calls, createEvent } = capture();
    await executeStep({
      ...base,
      createEvent,
      requestId,
      stepName: 'exec_ok',
      attempt: 1,
      input: await input([1]),
    });
    const started = calls.find((c) => c.data.eventType === 'step_started');
    expect(started?.params).toMatchObject({
      computeInstanceId: getComputeInstanceId(),
    });
    expect(started?.params).not.toHaveProperty('requestId');
  });

  it('names no log position on any of its own writes', async () => {
    // A position (`eventCount`) asks the World for a skipped-slot report. The
    // executor has no loaded log to merge one into; only the orchestrator's
    // in-band writer names positions, through the params it passes in.
    const { calls, createEvent } = capture();
    await executeStep({
      ...base,
      createEvent,
      stepName: 'exec_ok',
      attempt: 1,
      input: await input([1]),
    });
    expect(calls.length).toBe(2);
    expect(calls.every((c) => c.params?.eventCount === undefined)).toBe(true);
  });

  it('fails an unregistered step with only a step_failed, never running a start', async () => {
    const { calls, createEvent } = capture();
    const result = await executeStep({
      ...base,
      createEvent,
      stepName: 'step//./step-executor-test//neverRegistered',
      attempt: 2,
      input: await input([]),
    });
    expect(result.type).toBe('failed');
    expect(calls.map((c) => c.data.eventType)).toEqual(['step_failed']);
    expect(calls[0]?.data).toMatchObject({ eventData: { attempt: 2 } });
  });
});

describe('executeStep — unserializable-argument placeholder guard', () => {
  it('fails the step without running the body when the stored input is the finalization placeholder', async () => {
    // A crash between the placeholder step_created and its step_failed leaves
    // the placeholder as the step's input. The executor completes the
    // intended failure instead of running user code with it.
    const world = makeLocalWorld();
    const stepName = uniqueStepName();
    let bodyRuns = 0;
    registerStepFunction(stepName, async () => {
      bodyRuns++;
      return 'ok';
    });
    const { runId, stepId, params } = await setupStep(world, stepName, {
      input: unserializableStepInputPlaceholder(),
    });
    const result = await executeStep(params);
    expect(result.type).toBe('failed');
    expect(bodyRuns).toBe(0);
    expect(await eventsFor(world, runId, stepId, 'step_retrying')).toHaveLength(
      0
    );
    const failures = await eventsFor(world, runId, stepId, 'step_failed');
    expect(failures).toHaveLength(1);
    const hydrated = (await hydrateStepError(
      (failures[0].eventData as { error: unknown }).error,
      runId,
      undefined
    )) as Error;
    expect(hydrated.name).toBe('SerializationError');
    expect(hydrated.message).toContain('Failed to serialize step arguments');
  });

  it.each([
    { input: 'the placeholder', entersBody: false },
    { input: 'arguments', entersBody: true },
  ] as const)('reports a refused optimistic start as a body that ran ahead only once user code was entered ($input)', async ({
    entersBody,
  }) => {
    const world = makeLocalWorld();
    const stepName = uniqueStepName();
    let bodyRuns = 0;
    registerStepFunction(stepName, async () => {
      bodyRuns++;
      return 'ok';
    });
    const { stepId, params } = await setupStep(
      world,
      stepName,
      entersBody ? {} : { input: unserializableStepInputPlaceholder() }
    );
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const beforeBody = vi.fn();
    const onBodyEntered = vi.fn();
    await executeStep({
      ...params,
      forceOptimisticStart: true,
      startAfter: Promise.reject(
        new EntityConflictError('step is not startable')
      ),
      beforeBody,
      onBodyEntered,
    }).catch(() => {});
    const expected = entersBody ? 1 : 0;
    expect(bodyRuns).toBe(expected);
    // The fence check comes before the input is read either way.
    expect(beforeBody).toHaveBeenCalledTimes(1);
    expect(onBodyEntered).toHaveBeenCalledTimes(expected);
    expect(
      warn.mock.calls
        .filter(
          ([message]) =>
            message === START_REFUSED_WARNING ||
            message === START_UNANSWERED_WARNING
        )
        .map(([message, fields]) => [
          message,
          (fields as { stepId: string }).stepId,
        ])
    ).toEqual(entersBody ? [[START_REFUSED_WARNING, stepId]] : []);
  });

  it('does not trip on a genuine input that merely contains the marker string', async () => {
    const world = makeLocalWorld();
    const stepName = uniqueStepName();
    let bodyRuns = 0;
    registerStepFunction(stepName, async () => {
      bodyRuns++;
      return 'ok';
    });
    const { params } = await setupStep(world, stepName, {
      input: {
        args: [UNSERIALIZABLE_STEP_INPUT_MARKER],
        closureVars: [],
        thisVal: undefined,
      },
    });
    const result = await executeStep(params);
    expect(result.type).toBe('completed');
    expect(bodyRuns).toBe(1);
  });
});

describe('executeStep — thrown errors with a read-only stack', () => {
  // postgres.js decorates query errors this way: `Object.defineProperties`
  // with only `value` turns `stack` into a non-writable data property, so
  // assigning to it throws in strict mode.
  function readOnlyStackError<T extends Error>(error: T): T {
    Object.defineProperties(error, {
      stack: { value: `${error.stack}\n    at query (db.js:1:1)` },
    });
    return error;
  }

  async function runThrowingStep(
    makeError: () => unknown,
    maxRetries = MAX_RETRIES,
    prepareWorld: (world: World) => void = () => {}
  ) {
    const world = makeLocalWorld();
    prepareWorld(world);
    const stepName = uniqueStepName();
    registerStepFunction(
      stepName,
      Object.assign(
        async () => {
          throw makeError();
        },
        { maxRetries }
      )
    );
    const { runId, stepId, params } = await setupStep(world, stepName);
    const result = await executeStep(params);
    return { world, runId, stepId, result };
  }

  async function hydratedErrorOf(
    world: World,
    runId: string,
    stepId: string,
    eventType: 'step_retrying' | 'step_failed'
  ): Promise<Error> {
    const events = await eventsFor(world, runId, stepId, eventType);
    expect(events).toHaveLength(1);
    return (await hydrateStepError(
      (events[0].eventData as { error: unknown }).error,
      runId,
      undefined
    )) as Error;
  }

  it('records a retry with the original error', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() =>
      readOnlyStackError(new Error('relation "embeddings" does not exist'))
    );
    expect(result.type).toBe('retry');
    const hydrated = await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    );
    expect(hydrated.message).toBe('relation "embeddings" does not exist');
  });

  it('records a fatal failure with the original error', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() =>
      readOnlyStackError(new FatalError('constraint violated'))
    );
    expect(result.type).toBe('failed');
    expect(await eventsFor(world, runId, stepId, 'step_retrying')).toHaveLength(
      0
    );
    const hydrated = await hydratedErrorOf(world, runId, stepId, 'step_failed');
    expect(hydrated.message).toBe('constraint violated');
  });

  it('records a retry when the step throws a thenable that never settles', async () => {
    vi.stubEnv('WORKFLOW_THROWN_THENABLE_TIMEOUT_MS', '50');
    try {
      const { world, runId, stepId, result } = await runThrowingStep(() => ({
        // biome-ignore lint/suspicious/noThenProperty: Intentionally thenable
        then() {},
      }));

      expect(result.type).toBe('retry');
      const hydrated = await hydratedErrorOf(
        world,
        runId,
        stepId,
        'step_retrying'
      );
      expect(hydrated.message).toMatch(/did not settle within 50ms/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('records a retry when the step throws a thenable that resolves to itself', async () => {
    const chain = {
      // biome-ignore lint/suspicious/noThenProperty: Intentionally thenable
      then(resolve: (value: unknown) => void) {
        resolve(chain);
      },
    };
    const { world, runId, stepId, result } = await runThrowingStep(() => chain);

    expect(result.type).toBe('retry');
    const hydrated = await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    );
    expect(hydrated.message).toBe(
      `Promise rejection: thrown thenable kept resolving to another thenable after ${THENABLE_MAX_DEPTH} steps`
    );
  });

  it('records the reason and its cause when the step throws a rejected promise', async () => {
    const warn = vi.spyOn(stepLogger, 'warn');
    try {
      const { world, runId, stepId, result } = await runThrowingStep(() => {
        const thrown = Promise.reject(
          new Error('outer', { cause: new Error('inner') })
        );
        thrown.catch(() => {});
        return thrown;
      });

      expect(result.type).toBe('retry');
      const hydrated = await hydratedErrorOf(
        world,
        runId,
        stepId,
        'step_retrying'
      );
      expect(hydrated.message).toBe('outer');
      expect((hydrated.cause as Error).message).toBe('inner');
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringMatching(/could not be serialized/),
        expect.anything()
      );
    } finally {
      warn.mockRestore();
    }
  });

  class ApiResponse {
    status = 503;
  }

  it('records a retry with the original message when the cause cannot be serialized', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(
      () => new Error('upstream returned 503', { cause: new ApiResponse() })
    );

    expect(result.type).toBe('retry');
    const hydrated = await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    );
    expect(hydrated.message).toBe('upstream returned 503');
    expect((hydrated.cause as Error).message).toBe(
      'ApiResponse { status: 503 }'
    );
  });

  it('records the reason of a rejected promise when its cause cannot be serialized', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() => {
      const thrown = Promise.reject(
        new Error('upstream returned 503', { cause: new ApiResponse() })
      );
      thrown.catch(() => {});
      return thrown;
    });

    expect(result.type).toBe('retry');
    const hydrated = await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    );
    expect(hydrated.message).toBe('upstream returned 503');
    expect((hydrated.cause as Error).message).toBe(
      'ApiResponse { status: 503 }'
    );
  });

  it('records a fatal failure when the cause cannot be serialized', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() =>
      Object.assign(new FatalError('rejected by upstream'), {
        cause: new ApiResponse(),
      })
    );

    expect(result.type).toBe('failed');
    const hydrated = await hydratedErrorOf(world, runId, stepId, 'step_failed');
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('rejected by upstream');
  });

  it('records a retry with the members of an aggregate whose member cannot be serialized', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(
      () =>
        new AggregateError(
          [new ApiResponse(), new Error('timeout')],
          'all upstreams failed',
          { cause: new ApiResponse() }
        )
    );

    expect(result.type).toBe('retry');
    const hydrated = (await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    )) as AggregateError;
    expect(hydrated).toBeInstanceOf(AggregateError);
    expect(hydrated.message).toBe('all upstreams failed');
    expect(hydrated.errors).toHaveLength(2);
    expect(hydrated.errors[0].message).toBe('ApiResponse { status: 503 }');
    expect(hydrated.errors[1].message).toBe('timeout');
    expect((hydrated.cause as Error).message).toBe(
      'ApiResponse { status: 503 }'
    );
  });

  it('records a retry with the cause chain of an aggregate member', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(
      () =>
        new AggregateError(
          [
            new Error('timeout', {
              cause: new Error('socket hang up', { cause: new ApiResponse() }),
            }),
          ],
          'all upstreams failed'
        )
    );

    expect(result.type).toBe('retry');
    const hydrated = (await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    )) as AggregateError;
    const member = hydrated.errors[0] as Error;
    expect(member.message).toBe('timeout');
    expect((member.cause as Error).message).toBe('socket hang up');
    expect(((member.cause as Error).cause as Error).message).toBe(
      'ApiResponse { status: 503 }'
    );
  });

  const rejected = (reason: unknown) => {
    const thrown = Promise.reject(reason);
    thrown.catch(() => {});
    return thrown;
  };

  it('fails without retrying when the step throws a promise rejected with a FatalError', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() =>
      rejected(new FatalError('card declined'))
    );

    expect(result.type).toBe('failed');
    expect(await eventsFor(world, runId, stepId, 'step_retrying')).toHaveLength(
      0
    );
    const hydrated = await hydratedErrorOf(world, runId, stepId, 'step_failed');
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toBe('card declined');
  });

  it('waits for retryAfter when the step throws a promise rejected with a RetryableError', async () => {
    const { result } = await runThrowingStep(() =>
      rejected(new RetryableError('rate limited', { retryAfter: 60_000 }))
    );

    expect(result).toMatchObject({ type: 'retry' });
    expect(
      (result as { timeoutSeconds: number }).timeoutSeconds
    ).toBeGreaterThanOrEqual(59);
  });

  it('records a retry when an unserializable cause sits under a very deep chain', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() => {
      let error: Error = Object.assign(new Error('leaf'), {
        cause: new ApiResponse(),
      });
      for (let link = 0; link < 50_000; link++) {
        error = new Error(`link ${link}`, { cause: error });
      }
      return error;
    });

    expect(result.type).toBe('retry');
    const hydrated = await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    );
    expect(hydrated.message).toBe('link 49999');
  });

  it('records a retry when the error has a stack that is not a string', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(() =>
      Object.assign(new Error('upstream returned 503'), {
        stack: new ApiResponse(),
        cause: new ApiResponse(),
      })
    );

    expect(result.type).toBe('retry');
    const hydrated = await hydratedErrorOf(
      world,
      runId,
      stepId,
      'step_retrying'
    );
    expect(hydrated.message).toBe('upstream returned 503');
  });

  it('rethrows an encryption failure without treating it as unserializable', async () => {
    const warn = vi.spyOn(stepLogger, 'warn');
    const encrypt = vi.spyOn(globalThis.crypto.subtle, 'encrypt');
    try {
      await expect(
        runThrowingStep(
          () => {
            encrypt.mockRejectedValue(new Error('key service down'));
            return new Error('upstream returned 503');
          },
          MAX_RETRIES,
          (world) => {
            world.getEncryptionKeyForRun = async () => new Uint8Array(32);
          }
        )
      ).rejects.toThrow();
      expect(encrypt).toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringMatching(/could not be serialized/),
        expect.anything()
      );
    } finally {
      encrypt.mockRestore();
      warn.mockRestore();
    }
  });

  it('records the final failure when the last attempt throws an unserializable cause', async () => {
    const { world, runId, stepId, result } = await runThrowingStep(
      () => new Error('upstream returned 503', { cause: new ApiResponse() }),
      0
    );

    expect(result.type).toBe('failed');
    const hydrated = await hydratedErrorOf(world, runId, stepId, 'step_failed');
    expect(FatalError.is(hydrated)).toBe(true);
    expect(hydrated.message).toMatch(/upstream returned 503$/);
  });
});

describe('executeStep — turbo run-ready barrier', () => {
  afterEach(() => {
    counter += 1;
    setWorld(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /**
   * A run as turbo's first delivery sees it: `run_created` written,
   * `run_started` held until `release`, and the step's `step_created`
   * queued behind it (`startAfter`), as the delivery's in-band writer orders
   * them.
   */
  async function turboStep(world: World, stepName: string) {
    const created = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      eventData: {
        deploymentId: 'dpl_test',
        workflowName: 'wf',
        input: await dehydrateStepArguments([], 'run', undefined),
      },
    });
    const runId = created.run!.runId;
    const stepId = `step_${ulid()}`;
    const input = (await dehydrateStepArguments(
      { args: [], closureVars: undefined, thisVal: undefined },
      runId,
      undefined
    )) as Uint8Array;
    const startGate = withResolvers<void>();
    const runReadyBarrier = startGate.promise.then(async () => {
      await world.events.create(runId, {
        eventType: 'run_started',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        eventData: {},
      } as never);
    });
    const startAfter = runReadyBarrier.then(async () => {
      await world.events.create(runId, {
        eventType: 'step_created',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        correlationId: stepId,
        eventData: { stepName, input, inline: true },
      });
      return undefined;
    });
    // The run's status at the moment each step_started is sent.
    const runStatusAtStart: string[] = [];
    const create = world.events.create.bind(world.events);
    vi.spyOn(world.events, 'create').mockImplementation(async (...args) => {
      const [targetRunId, event] = args;
      if (targetRunId && event.eventType === 'step_started') {
        runStatusAtStart.push((await world.runs.get(targetRunId)).status);
      }
      return create(...args);
    });
    const createEvent: StepEventWriter = (data, params) =>
      world.events.create(runId, data, params);
    return {
      runId,
      stepId,
      release: () => startGate.resolve(),
      runStatusAtStart,
      params: {
        world,
        createEvent,
        workflowRunId: runId,
        workflowName: 'wf',
        workflowStartedAt: Date.now(),
        stepId,
        stepName,
        attempt: 1,
        input,
        runReadyBarrier,
        startAfter,
      },
    };
  }

  // An explicit opt-out sends step_started on the awaited branch. It must
  // still wait for the run to be started, or a World that requires a
  // running run refuses the step's first start (#4685).
  it.each([
    { name: 'explicit opt-out under turbo', env: '0', force: true },
    { name: 'optimistic start not forced', env: undefined, force: false },
  ])('holds the awaited step_started until run_started lands ($name)', async ({
    env,
    force,
  }) => {
    const world = makeLocalWorld();
    if (env !== undefined) vi.stubEnv('WORKFLOW_OPTIMISTIC_INLINE_START', env);
    const stepName = uniqueStepName();
    let bodyRuns = 0;
    registerStepFunction(stepName, async () => {
      bodyRuns += 1;
      return 'ok';
    });
    const step = await turboStep(world, stepName);

    const execution = executeStep({
      ...step.params,
      forceOptimisticStart: force,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(step.runStatusAtStart).toEqual([]);
    expect(bodyRuns).toBe(0);

    step.release();
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
    expect(step.runStatusAtStart).toEqual(['running']);
    expect(bodyRuns).toBe(1);
    expect(
      await eventsFor(world, step.runId, step.stepId, 'step_completed')
    ).toHaveLength(1);
  });

  // The creation batch can pre-claim a step's start while turbo's
  // `run_started` is still in flight. The body then runs on the awaited
  // branch, and its direct World writes still need the run started: the
  // World refuses them until it is, which drops the step as gone.
  it("holds a pre-claimed body's setAttributes until run_started lands", async () => {
    const world = makeLocalWorld();
    setWorld(world);
    const stepName = uniqueStepName();
    const bodyEntered = withResolvers<void>();
    registerStepFunction(stepName, async () => {
      bodyEntered.resolve();
      await setAttributes({ phase: 'in-step' });
      return 'ok';
    });
    const step = await turboStep(world, stepName);
    const runStatusAtAttribute: string[] = [];
    const create = world.events.create;
    world.events.create = (async (...args: Parameters<typeof create>) => {
      const [targetRunId, event] = args;
      if (targetRunId && event.eventType === 'attr_set') {
        runStatusAtAttribute.push((await world.runs.get(targetRunId)).status);
      }
      return create(...args);
    }) as typeof create;

    const execution = executeStep({
      ...step.params,
      started: { startedAt: new Date() },
    });
    await bodyEntered.promise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runStatusAtAttribute).toEqual([]);

    step.release();
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
    expect(runStatusAtAttribute).toEqual(['running']);
  });

  it('runs a forced optimistic body before run_started, and writes the start and outcome after it', async () => {
    const world = makeLocalWorld();
    const stepName = uniqueStepName();
    const bodyEntered = withResolvers<void>();
    registerStepFunction(stepName, async () => {
      bodyEntered.resolve();
      return 'ok';
    });
    const step = await turboStep(world, stepName);

    const execution = executeStep({
      ...step.params,
      forceOptimisticStart: true,
    });
    await bodyEntered.promise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(step.runStatusAtStart).toEqual([]);
    expect(
      await eventsFor(world, step.runId, step.stepId, 'step_completed')
    ).toHaveLength(0);

    step.release();
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
    expect(step.runStatusAtStart).toEqual(['running']);
    const { data } = await world.events.list({ runId: step.runId });
    expect(data.map((e) => e.eventType)).toEqual([
      'run_created',
      'run_started',
      'step_created',
      'step_started',
      'step_completed',
    ]);
  });

  it('writes no outcome for an optimistic body whose start was refused', async () => {
    const world = makeLocalWorld();
    const stepName = uniqueStepName();
    let bodyRuns = 0;
    registerStepFunction(stepName, async () => {
      bodyRuns += 1;
      return 'ok';
    });
    const step = await turboStep(world, stepName);
    const refusal = new Error('in-band-superseded');

    const execution = executeStep({
      ...step.params,
      forceOptimisticStart: true,
      startAfter: Promise.reject(refusal),
    });
    step.release();
    await expect(execution).rejects.toBe(refusal);
    expect(bodyRuns).toBe(1);
    expect(step.runStatusAtStart).toEqual([]);
    expect(
      await eventsFor(world, step.runId, step.stepId, 'step_completed')
    ).toHaveLength(0);
  });

  // A writable argument passed into an optimistic body can flush before the
  // run exists (#4667): its chunks and close wait for the barrier.
  it.each([
    'chunk',
    'empty close',
  ] as const)('orders a writable argument %s after run creation', async (operation) => {
    const world = makeLocalWorld();
    setWorld(world);
    const runId = `wrun_${ulid()}`;
    const stepId = `step_${ulid()}`;
    const stepName = uniqueStepName();
    const streamId = `strm_${runId.slice(5)}_user`;
    const argument = new WritableStream<string>();
    Object.defineProperty(argument, STREAM_NAME_SYMBOL, { value: streamId });
    const input = (await dehydrateStepArguments(
      { args: [argument] },
      runId,
      undefined
    )) as Uint8Array;
    const runInput = await dehydrateStepArguments([], runId, undefined);
    const createGate = withResolvers<void>();
    const bodyEntered = withResolvers<void>();
    // world-local's stream store accepts orphan writes; add the run-existence
    // precondition a World with a run table enforces.
    const write = world.streams.write.bind(world.streams);
    const close = world.streams.close.bind(world.streams);
    const writeSpy = vi
      .spyOn(world.streams, 'write')
      .mockImplementation(async (...args) => {
        await world.runs.get(args[0]);
        return write(...args);
      });
    const closeSpy = vi
      .spyOn(world.streams, 'close')
      .mockImplementation(async (...args) => {
        await world.runs.get(args[0]);
        return close(...args);
      });
    // Resilient start: run_started creates the run.
    const runReadyBarrier = createGate.promise.then(async () => {
      await world.events.create(runId, {
        eventType: 'run_started',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        eventData: {
          deploymentId: 'dpl_test',
          workflowName: 'wf',
          input: runInput,
        },
      });
    });
    const startAfter = runReadyBarrier.then(async () => {
      await world.events.create(runId, {
        eventType: 'step_created',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        correlationId: stepId,
        eventData: { stepName, input, inline: true },
      });
      return undefined;
    });
    registerStepFunction(stepName, async (writable: WritableStream<string>) => {
      bodyEntered.resolve();
      const writer = writable.getWriter();
      if (operation === 'chunk') await writer.write('first chunk');
      await writer.close();
      return 'ok';
    });
    const execution = executeStep({
      world,
      createEvent: (data, params) => world.events.create(runId, data, params),
      workflowRunId: runId,
      workflowName: 'wf',
      workflowStartedAt: Date.now(),
      stepId,
      stepName,
      attempt: 1,
      input,
      forceOptimisticStart: true,
      runReadyBarrier,
      startAfter,
    });
    try {
      await bodyEntered.promise;
      await new Promise((resolve) => setTimeout(resolve, 30));
      await expect(world.runs.get(runId)).rejects.toThrow();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      createGate.resolve();
      await execution.catch(() => {});
    }
    await expect(execution).resolves.toMatchObject({ type: 'completed' });
    expect(
      await eventsFor(world, runId, stepId, 'step_completed')
    ).toHaveLength(1);
    const reader = (await world.streams.get(runId, streamId)).getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(chunks).toHaveLength(operation === 'chunk' ? 1 : 0);
  });
});

describe('BatchStartReports', () => {
  const stepId = 'step_reported';
  const refusal = new EntityConflictError('step is not startable');
  const fields = { stepId, stepName: 'reported', attempt: 1 };
  /** The start warnings logged, by message and step. */
  function logged(warn: { mock: { calls: unknown[][] } }) {
    return warn.mock.calls
      .filter(
        ([message]) =>
          message === START_REFUSED_WARNING ||
          message === START_UNANSWERED_WARNING
      )
      .map(([message, logFields]) => [
        message,
        (logFields as { stepId: string }).stepId,
      ]);
  }

  it('reports a failed start once the body enters user code, when the batch failed first', () => {
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const reports = new BatchStartReports('wrun_test');
    reports.batchFailed({
      starts: [fields],
      answered: undefined,
      error: refusal,
    });
    expect(logged(warn)).toEqual([]);
    reports.bodyEntered(stepId);
    reports.bodyEntered(stepId);
    expect(logged(warn)).toEqual([[START_REFUSED_WARNING, stepId]]);
  });

  it('reports a failed start at once for a body that already entered user code', () => {
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const reports = new BatchStartReports('wrun_test');
    reports.bodyEntered(stepId);
    reports.batchFailed({
      starts: [fields],
      answered: undefined,
      error: new Error('connection reset'),
    });
    expect(logged(warn)).toEqual([[START_UNANSWERED_WARNING, stepId]]);
  });

  it('reports nothing for a start the answer holds, or for a body that never enters user code', () => {
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const reports = new BatchStartReports('wrun_test');
    const other = 'step_never_entered';
    reports.batchFailed({
      starts: [fields, { ...fields, stepId: other }],
      answered: new Set([stepId]),
      error: refusal,
    });
    reports.bodyEntered(stepId);
    expect(logged(warn)).toEqual([]);
  });
});
