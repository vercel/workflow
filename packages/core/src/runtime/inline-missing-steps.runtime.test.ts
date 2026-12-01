import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { runAsInlineDeliveryForTests } from './inline-orchestrator.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const CALLBACK = 'inline_missing_serialized_callback';
const CONSUMER = 'inline_missing_callback_consumer';
const TOKEN = 'inline-missing-steps-hook';
let callbackCalls = 0;
let consumerCalls = 0;
const cleanups: (() => Promise<void>)[] = [];

const callback = Object.assign(
  async (value: number) => {
    callbackCalls++;
    return value + 1;
  },
  { maxRetries: 0 }
);

registerStepFunction(CALLBACK, callback);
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
  inputCallback = true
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
    };
  }

  // AppendOnlyWorld models spec 9's stateless steps. Spec 8 requires real
  // step entities and claims, supplied here by world-local; only the queue
  // transport is held under the test's control.
  const dataDir = await mkdtemp(join(tmpdir(), 'wf-inline-missing-step-'));
  const world = createWorld({ dataDir });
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
  await workflowEntrypoint(workflow(call))(new Request('https://example.test'));
  const created = await world.events.create(null, {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'workflow',
      input: await dehydrateWorkflowArguments(args, 'run', undefined, []),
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
  const start = enqueue(ORCHESTRATOR_QUEUE, { runId });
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
  vi.stubEnv('WORKFLOW_RUN_AHEAD_DEPTH', '0');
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
