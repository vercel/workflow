import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withResolvers } from '@workflow/utils';
import type { Event, QueueHandler } from '@workflow/world';
import { createWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction, type StepFunction } from '../private.js';
import { workflowEntrypoint } from '../runtime.js';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../serialization.js';
import type { AppendOnlyWorld } from '../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../test-support/orchestrator-harness.js';
import {
  currentInlineDelivery,
  runAsInlineDeliveryForTests,
} from './inline-orchestrator.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const CALLBACK = 'inline_missing_serialized_callback';
const CONSUMER = 'inline_missing_callback_consumer';
const SIDE_EFFECT = 'inline_missing_completed_side_effect';
const TOKEN = 'inline-missing-steps-hook';
let callbackCalls = 0;
let consumerCalls = 0;
let sideEffectCalls = 0;
const cleanups: (() => Promise<void>)[] = [];

const callback = Object.assign(
  async (value: number) => {
    callbackCalls++;
    return value + 1;
  },
  { maxRetries: 0 }
);

registerStepFunction(CALLBACK, callback);
registerStepFunction(SIDE_EFFECT, async () => {
  sideEffectCalls++;
  return 41;
});
registerStepFunction(
  CONSUMER,
  Object.assign(
    async (
      input: { nested: { callback: (value: number) => Promise<number> } },
      value: number
    ) => {
      consumerCalls++;
      return input.nested.callback(value);
    },
    { maxRetries: 0 }
  )
);

/** A route can have the workflow and its static consumer, but not this argument's step. */
function removeCallbackRegistration(): () => void {
  const registry = (
    globalThis as typeof globalThis & {
      [key: symbol]: Map<string, StepFunction>;
    }
  )[Symbol.for('@workflow/core//registeredSteps')];
  expect(registry.delete(CALLBACK)).toBe(true);
  return () => registerStepFunction(CALLBACK, callback);
}

const workflow = (call: string) => `
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const consume = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(CONSUMER)});
  async function workflow(input) {
    await createHook({ token: ${JSON.stringify(TOKEN)} });
    return await ${call};
  }${registerWorkflow()}`;

async function resume(world: AppendOnlyWorld, runId: string) {
  const hook = eventsOf(world, 'hook_created')[0];
  if (!hook?.correlationId) throw new Error('workflow did not create its hook');
  world.appendOutOfBand({
    eventType: 'hook_received',
    correlationId: hook.correlationId,
    eventData: {
      token: dataOf(hook)?.token,
      payload: await dehydrateStepReturnValue({ ok: true }, runId, undefined),
    },
  } as Partial<Event>);
  return world.enqueue(ORCHESTRATOR_QUEUE, { runId });
}

async function setupRun(
  call: string,
  specVersion: 8 | 9,
  engine: 'node' | 'quickjs',
  inputCallback = true,
  options?: { workflowCode: string; turbo: boolean; startGate?: Promise<void> }
) {
  const args = inputCallback ? [{ callback }] : [];
  if (specVersion === 9) {
    const { world, runId, start } = await setupOrchestratorRun(
      workflow(call),
      args,
      {},
      engine
    );
    return {
      start: () => world.deliver(start),
      resume: async () => {
        const wake = await resume(world, runId);
        return () => world.deliver(wake);
      },
      events: async () => world.events,
      drain: () => world.runUntilIdle(),
      result: () => runResult(world),
      pending: () => [],
    };
  }

  // AppendOnlyWorld models spec 9's stateless steps. Spec 8 requires real
  // step entities and claims, supplied here by world-local; only the queue
  // transport is held under the test's control.
  const dataDir = await mkdtemp(join(tmpdir(), 'wf-inline-missing-step-'));
  const world = createWorld({ dataDir });
  const originalCreate = world.events.create.bind(world.events);
  world.events.create = async (runId, data, params) => {
    if (data.eventType === 'run_started') await options?.startGate;
    return originalCreate(runId, data, params);
  };
  cleanups.push(async () => {
    await world.close?.();
    await rm(dataDir, { recursive: true, force: true });
  });
  type Delivery = { message: unknown; meta: Parameters<QueueHandler>[1] };
  const held: Delivery[] = [];
  let handler: QueueHandler | undefined;
  let nextMessageId = 0;
  function enqueue(
    queueName: Parameters<QueueHandler>[1]['queueName'],
    message: unknown
  ) {
    const delivery: Delivery = {
      message,
      meta: {
        queueName,
        messageId: `msg_inline_missing_${++nextMessageId}`,
        createdAt: new Date(),
        attempt: 1,
        deliveryCount: 1,
      },
    };
    held.push(delivery);
    return delivery;
  }
  async function deliver(delivery: Delivery) {
    const index = held.indexOf(delivery);
    if (index !== -1) held.splice(index, 1);
    if (!handler) throw new Error('queue handler was not registered');
    const result = await handler(delivery.message, delivery.meta);
    if (result && typeof result === 'object' && 'timeoutSeconds' in result) {
      held.push({
        ...delivery,
        meta: {
          ...delivery.meta,
          deliveryCount: (delivery.meta.deliveryCount ?? 1) + 1,
          attempt:
            delivery.meta.attempt + (result.timeoutSeconds === 0 ? 0 : 1),
        },
      });
    }
    return result;
  }
  world.queue = async (queueName, message) => ({
    messageId: enqueue(queueName, message).meta.messageId,
  });
  world.createQueueHandler = (_prefix, callback) => {
    handler = callback;
    return async () => new Response(null, { status: 204 });
  };
  world.getDeploymentId = async () => 'dpl_test';
  setWorld(world);
  await workflowEntrypoint(options?.workflowCode ?? workflow(call))(
    new Request('https://example.test')
  );
  const input = await dehydrateWorkflowArguments(args, 'run', undefined, []);
  const created = await world.events.create(null, {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'workflow',
      input,
      executionContext: { workflowVm: engine },
    },
  });
  if (!created.run) throw new Error('world did not create the run');
  const runId = created.run.runId;
  const events = async () =>
    (
      await world.events.list({
        runId,
        pagination: { sortOrder: 'asc', limit: 1000 },
      })
    ).data;
  const start = enqueue(ORCHESTRATOR_QUEUE, {
    runId,
    ...(options?.turbo
      ? {
          runInput: {
            deploymentId: 'dpl_test',
            workflowName: 'workflow',
            specVersion,
            executionContext: { workflowVm: engine },
            input,
          },
        }
      : {}),
  });
  return {
    start: () => deliver(start),
    resume: async () => {
      const hook = (await events()).find(
        (event) => event.eventType === 'hook_created'
      );
      if (!hook?.correlationId)
        throw new Error('workflow did not create its hook');
      await world.events.create(runId, {
        eventType: 'hook_received',
        specVersion,
        correlationId: hook.correlationId,
        eventData: {
          token: TOKEN,
          payload: await dehydrateStepReturnValue(
            { ok: true },
            runId,
            undefined
          ),
        },
      });
      const wake = enqueue(ORCHESTRATOR_QUEUE, { runId });
      return () => deliver(wake);
    },
    events,
    pending: () => held,
    drain: async () => {
      for (let count = 0; held.length > 0; count++) {
        if (count === 50)
          throw new Error('run did not drain its held messages');
        await deliver(held[0]);
      }
    },
    result: async () => {
      const completed = (await events()).find(
        (event) => event.eventType === 'run_completed'
      );
      const output = dataOf(completed)?.output;
      if (!(output instanceof Uint8Array))
        throw new Error('run did not complete with an output');
      return hydrateWorkflowReturnValue(output, runId, undefined, []);
    },
  };
}

const typesOf = (events: Event[], type: string) =>
  events.filter((event) => event.eventType === type);

beforeEach(() => {
  callbackCalls = 0;
  consumerCalls = 0;
  sideEffectCalls = 0;
  vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '0');
});

describe.each([
  'node',
  'quickjs',
] as const)('spec 8 turbo inline handoff (%s)', (engine) => {
  it('continues from durable progress without repeating a completed side effect', async () => {
    vi.stubEnv('WORKFLOW_TURBO', '1');
    const source = `
        const first = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(SIDE_EFFECT)});
        async function workflow() {
          const value = await first();
          return await globalThis[Symbol.for("WORKFLOW_USE_STEP")]("inline_missing_" + "serialized_callback")(value);
        }${registerWorkflow()}`;
    const run = await setupRun('', 8, engine, false, {
      workflowCode: source,
      turbo: true,
    });
    const restore = removeCallbackRegistration();
    try {
      await runAsInlineDeliveryForTests(run.start);
    } finally {
      restore();
    }
    expect(sideEffectCalls).toBe(1);
    expect(callbackCalls).toBe(0);
    expect(typesOf(await run.events(), 'step_completed')).toHaveLength(1);
    const continuations = run.pending().slice();
    expect(continuations).toHaveLength(1);
    expect(continuations[0].meta.attempt).toBe(1);

    await run.drain();
    expect(await run.result()).toBe(42);
    expect(sideEffectCalls).toBe(1);
    expect(callbackCalls).toBe(1);
    expect(continuations[0].message).not.toHaveProperty('runInput');
    expect(typesOf(await run.events(), 'step_failed')).toHaveLength(0);
    expect(typesOf(await run.events(), 'run_failed')).toHaveLength(0);
  });
});

describe('spec 8 inline continuation run-start ordering', () => {
  it.each([
    'commit',
    'reject',
  ] as const)('waits for the run-start barrier to %s before ending the held delivery', async (outcome) => {
    vi.stubEnv('WORKFLOW_TURBO', '1');
    const barrier = withResolvers<void>();
    const source = `
        const consume = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(CONSUMER)});
        async function workflow() {
          const callback = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("inline_missing_" + "serialized_callback");
          return await consume({ nested: { callback } }, 41);
        }${registerWorkflow()}`;
    const run = await setupRun('', 8, 'node', false, {
      workflowCode: source,
      turbo: true,
      startGate: barrier.promise,
    });
    const restore = removeCallbackRegistration();
    let context: ReturnType<typeof currentInlineDelivery>;
    let finished = false;
    const delivery = runAsInlineDeliveryForTests(() => {
      context = currentInlineDelivery();
      return run.start();
    }).then(
      (value) => {
        finished = true;
        return { value, error: undefined };
      },
      (error: unknown) => {
        finished = true;
        return { value: undefined, error };
      }
    );
    const startError = new Error('run start did not commit');
    try {
      await vi.waitFor(() => expect(context?.missingStep).toBe(CALLBACK));
      expect(finished).toBe(false);
      expect(run.pending()).toHaveLength(0);
    } finally {
      if (outcome === 'commit') barrier.resolve();
      else barrier.reject(startError);
      restore();
    }
    const result = await delivery;
    if (outcome === 'reject') {
      expect(result.error).toBe(startError);
      expect(run.pending()).toHaveLength(0);
    } else {
      expect(result.error).toBeUndefined();
      expect(run.pending()).toHaveLength(1);
      expect(run.pending()[0].message).not.toHaveProperty('runInput');
      await run.drain();
      expect(await run.result()).toBe(42);
    }
    expect(typesOf(await run.events(), 'step_failed')).toHaveLength(0);
    expect(typesOf(await run.events(), 'run_failed')).toHaveLength(0);
  });
});

afterEach(async () => {
  registerStepFunction(CALLBACK, callback);
  setWorld(undefined);
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe.each([
  8, 9,
] as const)('missing inline step registrations (spec %s)', (specVersion) => {
  describe.each(['node', 'quickjs'] as const)('%s engine', (engine) => {
    it.each([
      ['a callback invoked by the workflow', 'input.callback(41)', 0, true],
      [
        'a callback nested in a registered step argument',
        'consume({ nested: { callback: input.callback } }, 41)',
        1,
        true,
      ],
      [
        'a callback proxy constructed after the hook',
        'globalThis[Symbol.for("WORKFLOW_USE_STEP")]("inline_missing_" + "serialized_callback")(41)',
        0,
        false,
      ],
      [
        'a callback proxy serialized in a registered step argument',
        'consume({ nested: { callback: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("inline_missing_" + "serialized_callback") } }, 41)',
        1,
        false,
      ],
    ] as const)('hands off %s and completes once in the full flow route', async (_label, call, expectedConsumerCalls, inputCallback) => {
      const run = await setupRun(call, specVersion, engine, inputCallback);
      await run.start();
      const wake = await run.resume();
      const restore = removeCallbackRegistration();
      let result: unknown;
      try {
        result = await runAsInlineDeliveryForTests(wake);
      } finally {
        restore();
      }

      expect(result).toEqual({ timeoutSeconds: 0 });
      expect(callbackCalls).toBe(0);
      expect(consumerCalls).toBe(0);
      expect(typesOf(await run.events(), 'step_failed')).toHaveLength(0);
      expect(typesOf(await run.events(), 'run_failed')).toHaveLength(0);
      expect(typesOf(await run.events(), 'run_completed')).toHaveLength(0);

      await run.drain();
      expect(await run.result()).toBe(42);
      expect(callbackCalls).toBe(1);
      expect(consumerCalls).toBe(expectedConsumerCalls);
      expect(typesOf(await run.events(), 'run_completed')).toHaveLength(1);
      expect(typesOf(await run.events(), 'step_failed')).toHaveLength(0);
      expect(typesOf(await run.events(), 'run_failed')).toHaveLength(0);
    });

    it('still fails a missing callback in the full flow route', async () => {
      const run = await setupRun('input.callback(41)', specVersion, engine);
      await run.start();
      const wake = await run.resume();
      const restore = removeCallbackRegistration();
      try {
        await wake();
        await run.drain();
      } finally {
        restore();
      }

      expect(callbackCalls).toBe(0);
      expect(consumerCalls).toBe(0);
      expect(typesOf(await run.events(), 'run_failed')).toHaveLength(1);
      expect(typesOf(await run.events(), 'run_completed')).toHaveLength(0);
    });
  });
});
