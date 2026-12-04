import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HookConflictError, WorkflowWorldError } from '@workflow/errors';
import { withResolvers } from '@workflow/utils';
import type {
  HeldQueueMessage,
  QueueHandler,
  QueueOptions,
  QueueResult,
  WorkflowInvokePayload,
  World,
} from '@workflow/world';
import { createWorld as createLocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import { ReplayPayloadCache } from '../replay-payload-cache.js';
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
    ): Promise<QueueResult> => {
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

it('prewarms the input while held spec 9 admission is pending', async () => {
  const finishAdmission = withResolvers<void>();
  const { create, queue } = setup(9, async (eventType) => {
    if (eventType === 'run_started') await finishAdmission.promise;
  });
  const prepare = vi.spyOn(
    ReplayPayloadCache.prototype,
    'prewarmCandidateInput'
  );
  try {
    const starting = start(workflow, ['held'], {
      hook: { token },
      runtime: 'node',
    });
    try {
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
      expect(queue.mock.invocationCallOrder[0]).toBeLessThan(
        create.mock.invocationCallOrder[0]
      );
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(
        prepare.mock.invocationCallOrder[0]
      );
      expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
        'run_started',
      ]);
      expect(bodies).toBe(0);
    } finally {
      finishAdmission.resolve();
    }
    const run = await starting;
    await Promise.all(deliveries);
    expect(await run.returnValue).toBe('held');
    expect(bodies).toBe(1);
    expect(create.mock.calls.map(([, event]) => event.eventType)).not.toContain(
      'run_created'
    );
  } finally {
    prepare.mockRestore();
  }
});

it('reports a held spec 9 Hook conflict when local preparation throws', async () => {
  const { create } = setup(9);
  vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '0');
  const owner = await start(workflow, ['owner'], { hook: { token } });
  create.mockClear();
  vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '1');
  const prepare = vi
    .spyOn(ReplayPayloadCache.prototype, 'prewarmCandidateInput')
    .mockImplementationOnce(() => {
      throw new Error('preparing candidate input failed');
    });
  try {
    await expect(
      start(workflow, ['duplicate'], { hook: { token }, runtime: 'node' })
    ).rejects.toMatchObject({
      name: HookConflictError.name,
      conflictingRunId: owner.runId,
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
      'run_started',
    ]);
    expect(bodies).toBe(0);
  } finally {
    prepare.mockRestore();
  }
});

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

  it('returns from held admission while the delivery is still running and gates stream input until admission', async () => {
    const admitting = withResolvers<void>();
    const finishAdmission = withResolvers<void>();
    const finishInput = withResolvers<void>();
    const { queue, consume, create, storage } = setup(
      specVersion,
      async (eventType) => {
        if (eventType === 'run_started') {
          admitting.resolve();
          await finishAdmission.promise;
        }
      }
    );
    let reads = 0;
    const input = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          reads++;
          await finishInput.promise;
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
      await vi.waitFor(() => Promise.race([admitting.promise, starting]), {
        timeout: 10_000,
      });
      expect(consume).toHaveBeenCalledTimes(1);
      expect(bodies).toBe(0);
      expect(reads).toBe(0);
      expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
        'run_started',
      ]);
      expect(queue.mock.invocationCallOrder[0]).toBeLessThan(
        create.mock.invocationCallOrder[0]
      );
      finishAdmission.resolve();
      const run = await vi.waitFor(() => starting, { timeout: 10_000 });
      expect((await storage.runs.get(run.runId)).startHook?.token).toBe(token);
      expect(queue).toHaveBeenCalledTimes(1);
      expect(queue.mock.calls[0][2]).toMatchObject({
        experimental_hold: true,
        idempotencyKey: `wkf-start-${run.runId}`,
      });
      finishInput.resolve();
      await Promise.all(deliveries);
      expect(await run.returnValue).toBe('atomic input');
      expect(bodies).toBe(1);
      expect(
        create.mock.calls.map(([, event]) => event.eventType)
      ).not.toContain('run_created');
    } finally {
      finishAdmission.resolve();
      finishInput.resolve();
    }
  });

  it('acknowledges a refused held candidate without creating a run or running its step', async () => {
    const { consume, create, queue, storage } = setup(specVersion);
    vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '0');
    const owner = await start(workflow, ['owner'], {
      hook: { token },
    });
    create.mockClear();
    queue.mockClear();
    vi.stubEnv('WORKFLOW_INLINE_DELIVERY', '1');
    const pull = vi.fn(
      (controller: ReadableStreamDefaultController<Uint8Array>) =>
        controller.close()
    );
    const input = new ReadableStream({ pull }, { highWaterMark: 0 });
    await expect(
      start(workflow, [input], {
        hook: { token },
      })
    ).rejects.toMatchObject({
      name: HookConflictError.name,
      conflictingRunId: owner.runId,
    });
    await Promise.all(deliveries);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
      'run_started',
    ]);
    expect(pull).not.toHaveBeenCalled();
    expect(bodies).toBe(0);
    expect((await storage.runs.list({})).data.map((run) => run.runId)).toEqual([
      owner.runId,
    ]);
  });

  it('confirms through run_created when the queue does not grant a hold', async () => {
    const { consume, create, queue, storage } = setup(specVersion);
    queue.mockResolvedValueOnce({
      messageId: null,
      experimental_hold: { status: 'not_held', reason: 'lost' },
    });
    const run = await start(workflow, ['queued'], { hook: { token } });
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0][2]?.experimental_hold).toBe(true);
    expect(consume).not.toHaveBeenCalled();
    expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
      'run_created',
    ]);
    expect((await storage.runs.get(run.runId)).startHook?.token).toBe(token);
  });

  it('confirms through run_created when the held admission response is lost', async () => {
    const { consume, create, queue, storage } = setup(specVersion);
    create.mockImplementationOnce(async (...args) => {
      expect(args[1].eventType).toBe('run_started');
      await storage.events.create(...args);
      throw new WorkflowWorldError('admission response lost', {
        status: 503,
        // Keep the next in-band write beyond its retry window.
        retryAfter: 120,
      });
    });
    const run = await start(workflow, ['held'], { hook: { token } });
    expect(queue).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
      'run_started',
      'run_created',
    ]);
    expect((await storage.runs.get(run.runId)).startHook?.token).toBe(token);
    expect(bodies).toBe(0);
  });

  it('confirms through run_created when held admission is still waiting', async () => {
    const finishAdmission = withResolvers<void>();
    const { consume, create, queue, storage } = setup(
      specVersion,
      async (eventType) => {
        if (eventType === 'run_started') await finishAdmission.promise;
      }
    );
    const starting = start(workflow, ['held'], { hook: { token } });
    try {
      const run = await vi.waitFor(() => starting, { timeout: 10_000 });
      expect(queue).toHaveBeenCalledTimes(1);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(create.mock.calls.map(([, event]) => event.eventType)).toEqual([
        'run_started',
        'run_created',
      ]);
      expect(await storage.runs.get(run.runId)).toMatchObject({
        status: 'pending',
        startHook: { token },
      });
      expect(bodies).toBe(0);

      finishAdmission.resolve();
      await Promise.all(deliveries);
      expect(await run.returnValue).toBe('held');
      expect(bodies).toBe(1);
    } finally {
      finishAdmission.resolve();
    }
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
