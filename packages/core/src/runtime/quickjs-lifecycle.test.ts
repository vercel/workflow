import { EntityConflictError, RunExpiredError } from '@workflow/errors';
import {
  type CreateEventRequest,
  SPEC_VERSION_CURRENT,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import {
  dehydrateRunError,
  dehydrateStepArguments,
  encodeWithFormatPrefix,
  hydrateRunError,
  maybeDecrypt,
  SerializationFormat,
} from '../serialization.js';
import {
  dispatchRunCompletedHooks,
  dispatchRunFailedHooks,
} from './lifecycle-hooks.js';
import { startQuickJSWorkflow } from './quickjs-runtime.js';
import { runWorkflowWithQuickJS } from './spec9/quickjs-entrypoint.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
vi.mock('./get-port-lazy.js', () => ({ getPortLazy: async () => 3000 }));
vi.mock('./quickjs-runtime.js', () => ({ startQuickJSWorkflow: vi.fn() }));
vi.mock('./lifecycle-hooks.js', () => ({
  dispatchRunFailedHooks: vi.fn(),
  dispatchRunCompletedHooks: vi.fn(),
}));
vi.mock('../serialization.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../serialization.js')>();
  return { ...actual, dehydrateRunError: vi.fn(actual.dehydrateRunError) };
});

const runId = 'wrun_quickjs_lifecycle';
const workflowName = 'workflow';
const now = new Date('2026-05-19T12:00:00.000Z');
const workflowRun: WorkflowRun = {
  runId,
  workflowName,
  status: 'running',
  input: [],
  deploymentId: 'dpl_quickjs_lifecycle',
  specVersion: SPEC_VERSION_CURRENT,
  startedAt: now,
  createdAt: now,
  updatedAt: now,
};
const createEvent = vi.fn(
  async (_runId: string, request: CreateEventRequest) => ({
    event: { ...request, runId, eventId: 'evnt_failed' },
  })
);
const failed: { name: string; message: string; valueBytes?: Uint8Array } = {
  name: 'Error',
  message: 'VM failure',
};
const run = () =>
  runWorkflowWithQuickJS({ workflowCode: '', workflowName, workflowRun });

beforeEach(() => {
  vi.clearAllMocks();
  delete failed.valueBytes;
  vi.mocked(startQuickJSWorkflow).mockResolvedValue({
    result: { failed },
    continueWithEvents: vi.fn(),
    dispose: vi.fn(),
  });
  setWorld({
    specVersion: SPEC_VERSION_CURRENT,
    capabilities: {},
    events: {
      list: async () => ({ data: [], cursor: null, hasMore: false }),
      create: createEvent,
    },
    getEncryptionKeyForRun: async () => new Uint8Array(32).fill(7),
  } as unknown as World);
});

afterEach(() => {
  setWorld(undefined);
  vi.restoreAllMocks();
});

async function complete() {
  vi.mocked(startQuickJSWorkflow).mockResolvedValueOnce({
    result: {
      completed: { result: await dehydrateRunError('done', runId, undefined) },
    },
    continueWithEvents: vi.fn(),
    dispose: vi.fn(),
  });
  return run();
}

it('dispatches completion only after the terminal write lands', async () => {
  let finishWrite!: () => void;
  const pendingWrite = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  createEvent.mockImplementationOnce(async (_id, request) => {
    await pendingWrite;
    return { event: { ...request, runId, eventId: 'evnt_completed' } };
  });
  const execution = complete();
  await vi.waitFor(() => expect(createEvent).toHaveBeenCalledOnce());
  expect(createEvent.mock.calls[0][1].eventType).toBe('run_completed');
  expect(dispatchRunCompletedHooks).not.toHaveBeenCalled();
  finishWrite();
  await execution;
  expect(dispatchRunCompletedHooks).toHaveBeenCalledExactlyOnceWith(
    runId,
    workflowName
  );
});

it('still dispatches completion when its diagnostic log sink throws', async () => {
  const debug = vi
    .spyOn(runtimeLogger, 'debug')
    .mockImplementation((_message, fields) => {
      if (fields?.checkpoint === 'exit_completed')
        throw new Error('log sink failed');
    });
  await expect(complete()).resolves.toBeUndefined();
  expect(debug).toHaveBeenCalledWith(
    'QUICKJS_VM_DIAG',
    expect.objectContaining({ checkpoint: 'exit_completed' })
  );
  expect(dispatchRunCompletedHooks).toHaveBeenCalledExactlyOnceWith(
    runId,
    workflowName
  );
});

it.each([
  new EntityConflictError('already finished'),
  new RunExpiredError('expired'),
  new Error('write failed'),
])('does not dispatch when run_completed is rejected: %s', async (error) => {
  createEvent.mockRejectedValueOnce(error);
  if (EntityConflictError.is(error) || RunExpiredError.is(error)) {
    await expect(complete()).resolves.toBeUndefined();
  } else {
    await expect(complete()).rejects.toBe(error);
  }
  expect(dispatchRunCompletedHooks).not.toHaveBeenCalled();
});

it.each([
  'unknown class',
  'secondary dehydration',
])('dispatches the exact persisted bytes and key after the %s fallback write succeeds', async (fallback) => {
  if (fallback === 'unknown class') {
    // A valid VM Instance descriptor whose class is not registered on the host.
    failed.valueBytes = encodeWithFormatPrefix(
      SerializationFormat.DEVALUE_V1,
      new TextEncoder().encode(
        '[["Instance",1],{"classId":2,"data":3},"quickjs-only-error",{}]'
      )
    ) as Uint8Array;
    await expect(
      hydrateRunError(failed.valueBytes, runId, undefined)
    ).rejects.toThrow('Class "quickjs-only-error" not found');
  } else {
    vi.mocked(dehydrateRunError).mockRejectedValueOnce(
      new Error('first dehydration failed')
    );
  }
  let finishWrite!: () => void;
  const pendingWrite = new Promise<void>((resolve) => {
    finishWrite = resolve;
  });
  createEvent.mockImplementationOnce(async (_id, request) => {
    await pendingWrite;
    return { event: { ...request, runId, eventId: 'evnt_failed' } };
  });
  const execution = run();
  await vi.waitFor(() => expect(createEvent).toHaveBeenCalledTimes(1));
  expect(dispatchRunFailedHooks).not.toHaveBeenCalled();
  finishWrite();
  await execution;

  const [, request] = createEvent.mock.calls[0];
  expect(request.eventType).toBe('run_failed');
  if (request.eventType !== 'run_failed') throw new Error('Expected failure');
  const key = vi.mocked(startQuickJSWorkflow).mock.calls[0][0].encryptionKey;
  expect(key).toBeDefined();
  expect(dispatchRunFailedHooks).toHaveBeenCalledExactlyOnceWith(
    runId,
    workflowName,
    request.eventData.error,
    key,
    'USER_ERROR'
  );
  expect(vi.mocked(dispatchRunFailedHooks).mock.calls[0][2]).toBe(
    request.eventData.error
  );
  expect(vi.mocked(dispatchRunFailedHooks).mock.calls[0][3]).toBe(key);
  if (fallback === 'unknown class') {
    expect(await maybeDecrypt(request.eventData.error, key)).toEqual(
      failed.valueBytes
    );
    expect(dehydrateRunError).not.toHaveBeenCalled();
  } else {
    expect(dehydrateRunError).toHaveBeenCalledTimes(2);
    expect(request.eventData.error).toBe(
      await vi.mocked(dehydrateRunError).mock.results[1].value
    );
    expect(
      await hydrateRunError(request.eventData.error, runId, key)
    ).toMatchObject({
      name: 'Error',
      message: 'VM failure',
    });
  }
});

it.each([
  new EntityConflictError('already finished'),
  new RunExpiredError('expired'),
  new Error('write failed'),
])('does not dispatch when run_failed is rejected: %s', async (error) => {
  createEvent.mockRejectedValueOnce(error);
  if (EntityConflictError.is(error) || RunExpiredError.is(error)) {
    await expect(run()).resolves.toBeUndefined();
  } else {
    await expect(run()).rejects.toBe(error);
  }
  expect(createEvent).toHaveBeenCalledTimes(1);
  expect(dispatchRunFailedHooks).not.toHaveBeenCalled();
});

it('frames QuickJS abort streams while keeping the encrypted hook event unchanged', async () => {
  const write = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockResolvedValue(undefined);
  setWorld({
    specVersion: SPEC_VERSION_CURRENT,
    capabilities: {},
    events: {
      list: async () => ({ data: [], cursor: null, hasMore: false }),
      create: createEvent,
      listByCorrelationId: async () => ({
        data: [{ eventType: 'hook_received', eventId: 'evnt_failed' }],
        cursor: null,
        hasMore: false,
      }),
    },
    streams: {
      write,
      close,
      getChunks: async () => ({
        data: [],
        cursor: null,
        hasMore: false,
        done: false,
      }),
      getInfo: async () => ({ tailIndex: -1, done: false }),
    },
    getEncryptionKeyForRun: async () => new Uint8Array(32).fill(7),
  } as unknown as World);
  vi.mocked(startQuickJSWorkflow).mockResolvedValueOnce({
    result: {
      suspended: {
        pendingOperations: [
          {
            type: 'hook',
            correlationId: 'hook_abort',
            token: 'abrt_test',
            hasCreatedEvent: true,
            abortRequested: true,
            abortPayload: (await dehydrateStepArguments(
              { aborted: true, reason: 'stop' },
              runId,
              undefined
            )) as Uint8Array,
            isSystem: true,
          },
        ],
      },
    },
    continueWithEvents: vi.fn(),
    dispose: vi.fn(),
  });
  await run();
  expect(write).toHaveBeenCalledOnce();
  const [id, name, wire] = write.mock.calls[0];
  expect(id).toBe(runId);
  expect(name).toBe('strm_test_system_abort');
  expect(new DataView(wire.buffer, wire.byteOffset).getUint32(0, false)).toBe(
    wire.length - 4
  );
  const abortEvent = createEvent.mock.calls.find(
    ([, e]) => e.eventType === 'hook_received'
  )?.[1];
  expect(wire.slice(4)).toEqual(abortEvent?.eventData?.payload);
  expect(new TextDecoder().decode(wire.slice(4, 8))).toBe('encr');
  expect(close).toHaveBeenCalledWith(runId, name);
});
