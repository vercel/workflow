import { SPEC_VERSION_MAX_SUPPORTED, type World } from '@workflow/world';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import { workflowEntrypoint } from '../runtime.js';
import { setWorld } from './world.js';

const runId = 'wrun_spec_above_max';
const unsupported = SPEC_VERSION_MAX_SUPPORTED + 1;
const create = vi.fn().mockResolvedValue({});
const get = vi.fn();

function installWorld(message: Record<string, unknown>) {
  setWorld({
    capabilities: { inBandFence: true },
    specVersion: SPEC_VERSION_MAX_SUPPORTED,
    runs: { get },
    events: {
      create,
      list: async () => ({ data: [], hasMore: false, cursor: null }),
    },
    createQueueHandler: (_prefix, handler) => async () => {
      await handler(
        { runId, requestedAt: new Date(), ...message },
        {
          requestId: 'req_test',
          attempt: 1,
          queueName: '__wkf_workflow_workflow',
          messageId: 'msg_test',
        }
      );
      return new Response(null, { status: 204 });
    },
  } as unknown as World);
}

const errorLog = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  const runLogger = runtimeLogger.forRun(runId);
  vi.spyOn(runtimeLogger, 'forRun').mockReturnValue({
    ...runLogger,
    error: errorLog,
  });
});

afterEach(() => {
  setWorld(undefined);
  vi.restoreAllMocks();
});

const run = () => workflowEntrypoint('')(new Request('http://localhost/'));

function expectRefused() {
  expect(create).not.toHaveBeenCalled();
  expect(errorLog).toHaveBeenCalledOnce();
  expect(errorLog.mock.calls[0][0]).toContain(
    `spec version ${unsupported}, above the highest this runtime supports`
  );
  expect(errorLog.mock.calls[0][1]).toMatchObject({
    specVersion: unsupported,
    maxSupportedSpecVersion: SPEC_VERSION_MAX_SUPPORTED,
  });
}

it('acknowledges a first delivery stamped above the supported spec version without writing to the run', async () => {
  installWorld({
    runInput: {
      specVersion: unsupported,
      input: [],
      deploymentId: 'dpl_1',
      workflowName: 'workflow',
    },
  });
  expect((await run()).status).toBe(204);
  expectRefused();
});

it('acknowledges a delivery hinted above the supported spec version without writing to the run', async () => {
  installWorld({ runSpecVersion: unsupported });
  expect((await run()).status).toBe(204);
  expectRefused();
});

it('acknowledges a delivery whose run row is above the supported spec version without writing to the run', async () => {
  get.mockResolvedValue({
    runId,
    specVersion: unsupported,
    status: 'pending',
    deploymentId: 'dpl_1',
  });
  installWorld({});
  expect((await run()).status).toBe(204);
  expect(get).toHaveBeenCalledOnce();
  expectRefused();
});
