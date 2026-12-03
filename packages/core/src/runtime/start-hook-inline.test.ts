import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HookConflictError, WorkflowWorldError } from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import type {
  HeldQueueMessage,
  QueueHandler,
  QueueOptions,
  WorkflowInvokePayload,
  World,
} from '@workflow/world';
import { createWorld as createLocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import { workflowEntrypoint } from '../runtime.js';
import * as configuredWorld from './get-world-lazy.js';
import { resetInlineOrchestratorsForTests } from './inline-orchestrator.js';
import { start } from './start.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
const requestGlobals = globalThis as Record<symbol, unknown>;
const workflow = { workflowId: 'inline_atomic_start' };
const token = 'inline:atomic';
const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("inline_atomic_start_step");
async function inline_atomic_start(input) { return await step(input); }
globalThis.__private_workflows = new Map([["inline_atomic_start", inline_atomic_start]]);`;

let directory: string;
let previousRequestProvider: unknown;
let bodies = 0;
let deliveries: Promise<unknown>[];
let local: ReturnType<typeof createLocalWorld> | undefined;

registerStepFunction('inline_atomic_start_step', async (input: unknown) => {
  bodies++;
  if (input instanceof ReadableStream) {
    return await new Response(input).text();
  }
  return input;
});

beforeEach(async () => {
  directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'workflow-inline-atomic-')
  );
  previousRequestProvider = requestGlobals[REQUEST_CONTEXT];
  const requestContext = {};
  requestGlobals[REQUEST_CONTEXT] = { get: () => requestContext };
  vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '1');
  vi.stubEnv('WORKFLOW_TURBO', '1');
  bodies = 0;
  deliveries = [];
});

afterEach(async () => {
  await Promise.allSettled(deliveries);
  resetInlineOrchestratorsForTests();
  setWorld(undefined);
  await local?.close?.();
  local = undefined;
  if (previousRequestProvider === undefined)
    delete requestGlobals[REQUEST_CONTEXT];
  else requestGlobals[REQUEST_CONTEXT] = previousRequestProvider;
  vi.unstubAllEnvs();
  await fs.rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

function setup(
  specVersion: number,
  beforeCreate?: (eventType: string) => Promise<void>
) {
  local = createLocalWorld({ dataDir: directory });
  const storage = local;
  const create = vi.fn((async (
    ...args: Parameters<typeof storage.events.create>
  ) => {
    await beforeCreate?.(args[1].eventType);
    return await storage.events.create(...args);
  }) as typeof storage.events.create);
  const consume = vi.fn();
  const queue = vi.fn(
    async (
      queueName: string,
      message: WorkflowInvokePayload,
      options?: QueueOptions
    ) => {
      if (!options?.experimental_hold) return { messageId: null };
      const held: HeldQueueMessage = {
        status: 'held',
        messageId: 'msg_atomic_start' as HeldQueueMessage['messageId'],
        leaseExpiresAt: new Date(Date.now() + 30_000),
        consume(handler: QueueHandler) {
          consume();
          const delivery = Promise.resolve().then(() =>
            handler(message, {
              queueName,
              messageId: held.messageId,
              requestId: 'req_inline_atomic_start',
              attempt: 1,
              deliveryCount: 1,
              createdAt: new Date(),
            })
          );
          deliveries.push(delivery);
          return delivery.then(() => undefined);
        },
        async release() {},
      };
      return { messageId: held.messageId, experimental_hold: held };
    }
  );
  const world = {
    ...storage,
    specVersion,
    capabilities: { ...storage.capabilities, experimental_queueHold: true },
    events: { ...storage.events, create },
    queue,
  } as unknown as World;
  setWorld(world);
  workflowEntrypoint(source);
  return { world, storage, create, queue, consume };
}

describe.each([8, 9])('held atomic start (spec %i)', (specVersion) => {
  it.each([
    false,
    true,
  ])('queues an explicit World when default initialization fails (atomic: %s)', async (atomic) => {
    const { world, queue } = setup(specVersion);
    const defaultWorld = vi
      .spyOn(configuredWorld, 'getWorldLazy')
      .mockRejectedValue(new Error('default World is not configured'));
    try {
      const run = await start(workflow, ['explicit'], {
        world,
        ...(atomic ? { hook: { token } } : {}),
      });
      expect(run.runId).toMatch(/^wrun_/);
      expect(queue).toHaveBeenCalledTimes(1);
      expect(queue.mock.calls[0][2]?.experimental_hold).toBeUndefined();
      expect(bodies).toBe(0);
    } finally {
      defaultWorld.mockRestore();
    }
  });

  it('admits in the held handler before caller confirmation and waits for gated stream input', async () => {
    const confirm = withResolvers<void>();
    const { queue, consume, storage } = setup(
      specVersion,
      async (eventType) => {
        if (eventType === 'run_created') await confirm.promise;
      }
    );
    let reads = 0;
    const input = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads++;
          controller.enqueue(new TextEncoder().encode('atomic input'));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const starting = start(workflow, [input], {
      hook: { token, minRetention: '1h' },
    });
    try {
      await vi.waitFor(() => expect(bodies).toBe(1), { timeout: 10_000 });
      expect(consume).toHaveBeenCalledTimes(1);
      expect(reads).toBe(0);
      const runs = await storage.runs.list({});
      expect(runs.data).toHaveLength(1);
      expect(runs.data[0].startHook?.token).toBe(token);
    } finally {
      confirm.resolve();
    }
    const run = await starting;
    await Promise.all(deliveries);
    expect(await run.returnValue).toBe('atomic input');
    expect(queue.mock.calls[0][2]).toMatchObject({
      experimental_hold: true,
      idempotencyKey: `wkf-start-${run.runId}`,
    });
    expect(bodies).toBe(1);
  });

  it('acknowledges a refused held candidate without creating a run or running its step', async () => {
    const { consume, storage } = setup(specVersion);
    vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '0');
    const owner = await start(workflow, ['owner'], {
      hook: { token },
    });
    vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '1');
    await expect(
      start(workflow, ['duplicate'], {
        hook: { token },
      })
    ).rejects.toMatchObject({
      name: HookConflictError.name,
      conflictingRunId: owner.runId,
    });
    await Promise.all(deliveries);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(bodies).toBe(0);
    expect((await storage.runs.list({})).data.map((run) => run.runId)).toEqual([
      owner.runId,
    ]);
  });

  it('keeps one send key through a failed hold, failed fallback, and admitted-candidate recovery', async () => {
    const { queue, consume, storage } = setup(specVersion);
    const unavailable = new WorkflowWorldError('queue response lost', {
      status: 503,
    });
    queue.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    const run = await start(workflow, ['queued'], {
      hook: { token },
    });
    expect(queue).toHaveBeenCalledTimes(3);
    expect(
      queue.mock.calls.map(([, , options]) => options?.idempotencyKey)
    ).toEqual([
      `wkf-start-${run.runId}`,
      `wkf-start-${run.runId}`,
      `wkf-start-${run.runId}`,
    ]);
    expect(
      queue.mock.calls.map(([, , options]) => options?.experimental_hold)
    ).toEqual([true, undefined, undefined]);
    expect(consume).not.toHaveBeenCalled();
    expect(
      (await storage.runs.list({})).data.map((candidate) => candidate.runId)
    ).toEqual([run.runId]);
  });
});
