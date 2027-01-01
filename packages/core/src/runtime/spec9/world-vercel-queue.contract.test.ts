/**
 * world-vercel's real queue adapter (`createQueue`) driving the real runtime
 * handler, with only the Vercel Queues client replaced by an in-memory queue
 * and storage by {@link AppendOnlyWorld}. The adapter's own tests mock the
 * runtime handler, and the runtime's tests model the adapter inside the fake
 * World, so this is where what one side sends and the other reads meet.
 */
import { InBandSupersededError } from '@workflow/errors';
import {
  type Event,
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowInvokePayload,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateWorkflowArguments } from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';
import { getInlineStepDeadlineMarginMs } from './deadline.js';

interface TransportLike {
  contentType: string;
  serialize(value: unknown): Buffer;
  deserialize(stream: ReadableStream<Uint8Array>): Promise<unknown>;
}

interface QueuedMessage {
  messageId: string;
  topic: string;
  wrapper: { payload: Record<string, unknown>; [key: string]: unknown };
  wire: Buffer;
  contentType: string;
  deploymentId?: string | null;
  opts: Record<string, unknown>;
  createdAt: Date;
  expiresAt?: Date;
  dueAtMs: number;
  deliveryCount: number;
  handoffCount: number;
}

type Callback = (message: unknown, metadata: unknown) => Promise<void>;
type Retry = (
  error: unknown,
  metadata: { messageId: string; deliveryCount: number }
) => { afterSeconds: number; experimental_handoff?: boolean } | undefined;

/** An in-memory Vercel Queues: what `@vercel/queue`'s client sends to. */
const vqs = vi.hoisted(() => {
  class ConcurrencyCoalescedPendingError extends Error {}
  const state = {
    /** `experimental_maxCoalescedReruns` the adapter registered. */
    maxReruns: 0,
    messages: [] as QueuedMessage[],
    sent: [] as QueuedMessage[],
    keys: new Set<string>(),
    callback: undefined as Callback | undefined,
    retry: undefined as Retry | undefined,
    handlerTransport: undefined as TransportLike | undefined,
    nextId: 0,
  };
  const send = (
    topic: string,
    wrapper: QueuedMessage['wrapper'],
    opts: Record<string, unknown>,
    client: {
      transport: TransportLike;
      deploymentId?: string | null;
    }
  ) => {
    const key = opts.idempotencyKey as string | undefined;
    const messageId = `msg_${++state.nextId}`;
    if (key !== undefined && state.keys.has(key)) return { messageId };
    if (key !== undefined) state.keys.add(key);
    const message: QueuedMessage = {
      messageId,
      topic,
      wrapper: structuredClone(wrapper),
      wire: client.transport.serialize(wrapper),
      contentType: client.transport.contentType,
      ...(client.deploymentId !== undefined
        ? { deploymentId: client.deploymentId }
        : {}),
      opts,
      createdAt: new Date(),
      dueAtMs: Date.now() + ((opts.delaySeconds as number) ?? 0) * 1000,
      deliveryCount: 0,
      handoffCount: 0,
    };
    state.messages.push(message);
    state.sent.push(message);
    return { messageId };
  };
  return { state, send, ConcurrencyCoalescedPendingError };
});

vi.mock(
  '../../../../world-vercel/node_modules/@vercel/queue/dist/index.mjs',
  () => {
    class ConsumerDiscoveryError extends Error {}
    // biome-ignore lint/complexity/useArrowFunction: `new QueueClient(...)` / `new Queue(...)`
    const MockClient = vi.fn().mockImplementation(function (clientOpts: {
      transport: TransportLike;
      deploymentId?: string | null;
    }) {
      const { transport, deploymentId } = clientOpts;
      return {
        send: async (
          topic: string,
          wrapper: QueuedMessage['wrapper'],
          opts: Record<string, unknown> = {}
        ) => vqs.send(topic, wrapper, opts, { transport, deploymentId }),
        sendBatch: async (
          topic: string,
          entries: { payload: QueuedMessage['wrapper'] }[]
        ) =>
          entries.map(({ payload, ...opts }) => ({
            status: 'sent',
            ...vqs.send(topic, payload, opts, { transport, deploymentId }),
          })),
        handleCallback: (
          callback: Callback,
          options: { retry: Retry; experimental_maxCoalescedReruns: number }
        ) => {
          vqs.state.callback = callback;
          vqs.state.retry = options.retry;
          vqs.state.maxReruns = options.experimental_maxCoalescedReruns;
          vqs.state.handlerTransport = transport;
          return async () => new Response('ok');
        },
      };
    });
    return {
      ConcurrencyCoalescedPendingError: vqs.ConcurrencyCoalescedPendingError,
      ConsumerDiscoveryError,
      Queue: MockClient,
      QueueClient: MockClient,
    };
  }
);
vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const { createQueue } = await import('@workflow/world-vercel');

/**
 * Delivers `message` as Vercel Queues does: deserializes its wire bytes through
 * the adapter's real `DualTransport`, invokes the callback with the message's
 * metadata, then applies its `retry` directive on a throw. A handoff redelivers
 * it without counting an attempt; any other outcome but a throw acknowledges it.
 */
async function deliver(message: QueuedMessage): Promise<void> {
  const { state } = vqs;
  message.deliveryCount++;
  const metadata = {
    messageId: message.messageId,
    deliveryCount: message.deliveryCount,
    createdAt: message.createdAt,
    ...(message.expiresAt ? { expiresAt: message.expiresAt } : {}),
    experimental_handoffCount: message.handoffCount,
  };
  const decoded = await state.handlerTransport!.deserialize(
    new Response(new Uint8Array(message.wire)).body!
  );
  try {
    await state.callback!(decoded, metadata);
    state.messages.splice(state.messages.indexOf(message), 1);
  } catch (error) {
    const directive = state.retry!(error, metadata);
    if (!directive) throw error;
    if (directive.experimental_handoff) message.handoffCount++;
    message.dueAtMs = Date.now() + directive.afterSeconds * 1000;
  }
}

/** Delivers due-ordered messages until none is left. */
async function runUntilIdle(limit = 50): Promise<void> {
  for (let i = 0; i < limit && vqs.state.messages.length > 0; i++) {
    const next = [...vqs.state.messages].sort(
      (a, b) => a.dueAtMs - b.dueAtMs
    )[0]!;
    await deliver(next);
  }
  expect(vqs.state.messages).toEqual([]);
}

const calls = { contract_slow: 0, contract_add: 0 };
/**
 * The invocation's inline deadline (`WORKFLOW_V2_TIMEOUT_MS`), with room for
 * an inline step, and how far `contract_slow` moves the clock: past it.
 */
const DEADLINE_MS = getInlineStepDeadlineMarginMs() + 60_000;
/** How far `contract_slow` moves the clock; by default past the deadline. */
let slowAdvanceMs = DEADLINE_MS;
registerStepFunction('contract_slow', async (a: number, b: number) => {
  calls.contract_slow++;
  vi.setSystemTime(Date.now() + slowAdvanceMs);
  return a + b;
});
registerStepFunction('contract_add', async (a: number, b: number) => {
  calls.contract_add++;
  return a + b;
});

const code = `const slow = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("contract_slow");
  const add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("contract_add");
  async function workflow(a, b) {
    const first = await slow(a, b);
    return await add(first, 10);
  }${registerWorkflow()}`;

describe.each([
  'node',
  'quickjs',
] as const)('world-vercel queue adapter with the runtime (%s engine)', (engine) => {
  let store: AppendOnlyWorld;
  let world: World;
  let runId: string;
  let beforeCreate:
    | NonNullable<
        ConstructorParameters<typeof AppendOnlyWorld>[0]
      >['beforeCreate']
    | undefined;

  beforeEach(async () => {
    vqs.state.messages.length = 0;
    vqs.state.sent.length = 0;
    vqs.state.keys.clear();
    calls.contract_slow = 0;
    calls.contract_add = 0;
    slowAdvanceMs = DEADLINE_MS;
    beforeCreate = undefined;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test');
    // The adapter's events socket is storage, which the fake World serves.
    vi.stubEnv('WORKFLOW_EVENTS_TRANSPORT', 'http');
    vi.stubEnv('WORKFLOW_V2_TIMEOUT_MS', String(DEADLINE_MS));
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');

    runId = `wrun_contract_${Math.random().toString(36).slice(2)}`;
    store = new AppendOnlyWorld({
      beforeCreate: (data, params) => beforeCreate?.(data, params),
    });
    const input = await dehydrateWorkflowArguments(
      [1, 2],
      runId,
      undefined,
      []
    );
    store.seedRun({
      runId,
      workflowName: 'workflow',
      deploymentId: 'dpl_test',
      status: 'pending',
      executionContext: { workflowVm: engine },
      input,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as WorkflowRun);
    world = store.asWorld() as World;
    const vercelQueue = createQueue();
    world.queue = vercelQueue.queue;
    world.queueBatch = vercelQueue.queueBatch;
    world.createQueueHandler = vercelQueue.createQueueHandler;
    world.getDeploymentId = vercelQueue.getDeploymentId;
    world.isDeploymentUnavailableError =
      vercelQueue.isDeploymentUnavailableError;
    setWorld(world);
    await workflowEntrypoint(code)(new Request('https://example.test'));
    // The run's start message, as `start()` sends it: the spec stamp rides
    // in `runInput`.
    await world.queue(
      ORCHESTRATOR_QUEUE,
      {
        runId,
        traceCarrier: {},
        runInput: {
          input,
          deploymentId: 'dpl_test',
          workflowName: 'workflow',
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          executionContext: { workflowVm: engine },
        },
      } as never,
      {
        deploymentId: 'dpl_test',
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      }
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    setWorld(undefined);
  });

  it("runs background steps from their messages, keyed and outside the run's concurrency key", async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    await runUntilIdle();
    expect(await runResult(store)).toBe(13);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 1 });
    const stepMessages = vqs.state.sent.filter(
      (message) => message.wrapper.payload.stepId !== undefined
    );
    expect(stepMessages).toHaveLength(2);
    for (const message of stepMessages) {
      expect(message.opts.idempotencyKey).toEqual(expect.any(String));
      expect(message.opts.experimental_concurrencyKey).toBeUndefined();
    }
  });
  it('continues a start message close to its expiry on a new message when its coalesced re-runs run out, and the run completes', async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    const [start] = vqs.state.messages;
    await deliver(start!);
    // The first step's message is out; its completion's wake is coalesced
    // into a delivery of the start message that has used its re-runs, so the
    // queue refuses that re-run's acknowledgment and hands the message off.
    const step = vqs.state.messages.find(
      (message) => message.wrapper.payload.stepId !== undefined
    )!;
    await deliver(step);
    const wake = vqs.state.messages.find(
      (message) => message.wrapper.payload.stepId === undefined
    )!;
    vqs.state.messages.splice(vqs.state.messages.indexOf(wake), 1);
    vqs.state.messages.push(start!);
    const metadata = {
      messageId: start!.messageId,
      deliveryCount: start!.deliveryCount,
      createdAt: start!.createdAt,
      expiresAt: new Date(Date.now()),
      experimental_coalesced: { rerun: vqs.state.maxReruns, coalescedCount: 1 },
    };
    const sentBefore = vqs.state.sent.length;
    await vqs.state.callback!(structuredClone(start!.wrapper), metadata);
    expect(
      vqs.state.retry!(
        new vqs.ConcurrencyCoalescedPendingError('coalesced'),
        metadata
      )
    ).toEqual({ afterSeconds: 0, experimental_handoff: true });

    const [continuation] = vqs.state.sent
      .slice(sentBefore)
      .filter((message) => message.wrapper.payload.stepId === undefined);
    expect(continuation).toBeDefined();
    expect(continuation!.messageId).not.toBe(start!.messageId);
    expect('runInput' in continuation!.wrapper.payload).toBe(false);
    expect(continuation!.opts.experimental_concurrencyKey).toBe(
      start!.opts.experimental_concurrencyKey
    );

    start!.handoffCount++;
    await runUntilIdle();
    expect(await runResult(store)).toBe(13);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 1 });
    expect(eventsOf(store, 'run_started')).toHaveLength(1);
  });

  // Both engines hand a delivery off at its inline deadline.
  it('hands a delivery past its deadline off on the same message, as a delivery that is not an attempt', async () => {
    const [start] = vqs.state.messages;
    await deliver(start!);
    // The first step ran and moved past the deadline: the message is kept,
    // handed off.
    expect(calls.contract_slow).toBe(1);
    expect(vqs.state.messages).toContain(start);
    expect(start!.handoffCount).toBe(1);

    await runUntilIdle();
    expect(await runResult(store)).toBe(13);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 1 });
    expect(eventsOf(store, 'run_started')).toHaveLength(1);
    // The handoff is not an attempt: nothing after it was a retry.
    expect(eventsOf(store, 'step_retrying')).toHaveLength(0);
  });

  // Inside the inline-start margin, before the deadline: the next step is
  // created as a background step on its own message, not run inline.
  it('runs a step created inside the inline-start margin from its own message', async () => {
    slowAdvanceMs = DEADLINE_MS - getInlineStepDeadlineMarginMs() / 2;
    const [start] = vqs.state.messages;
    await deliver(start!);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 0 });
    expect(start!.handoffCount).toBe(0);
    const stepMessages = vqs.state.sent.filter(
      (message) => message.wrapper.payload.stepId !== undefined
    );
    expect(stepMessages).toHaveLength(1);
    expect(stepMessages[0]!.wrapper.payload.stepName).toBe('contract_add');

    await runUntilIdle();
    expect(await runResult(store)).toBe(13);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 1 });
  });

  it("continues a start message close to its expiry on a new message that drops the run's input, and the run completes from its log", async () => {
    const [start] = vqs.state.messages;
    start!.expiresAt = new Date(Date.now());
    await deliver(start!);
    expect(calls.contract_slow).toBe(1);
    // Acknowledged: the run continues on a new message.
    expect(vqs.state.messages).not.toContain(start);
    expect(vqs.state.messages).toHaveLength(1);
    const [continuation] = vqs.state.messages;
    expect(continuation!.messageId).not.toBe(start!.messageId);
    expect(continuation!.wrapper.payload).toMatchObject({
      runId,
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    expect('runInput' in continuation!.wrapper.payload).toBe(false);
    expect(continuation!.opts.experimental_concurrencyKey).toBe(
      start!.opts.experimental_concurrencyKey
    );

    await runUntilIdle();
    expect(await runResult(store)).toBe(13);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 1 });
    expect(eventsOf(store, 'run_started')).toHaveLength(1);
  });

  async function enqueueLegacyJson(
    payload: WorkflowInvokePayload
  ): Promise<QueuedMessage> {
    world.capabilities = {
      ...world.capabilities,
      maxConcurrency: true,
      deploymentAffinity: true,
    };
    slowAdvanceMs = 0;
    vqs.state.messages.length = 0;
    vqs.state.sent.length = 0;
    await world.queue(ORCHESTRATOR_QUEUE, payload, {
      specVersion: SPEC_VERSION_LEGACY,
      deploymentId: 'dpl_test',
    });
    const [legacy] = vqs.state.messages;
    expect(legacy!.contentType).toBe('application/json');
    expect(legacy!.opts.experimental_concurrencyKey).toBeUndefined();
    return legacy!;
  }

  it('forwards an unstamped legacy JSON wake to the keyed CBOR queue and completes the run', async () => {
    const hookResumeTiming = {
      resumeRequestedAtMs: 100,
      queuePublishRequestedAtMs: 125,
      strategy: 'sequential',
    };
    const legacyWake = await enqueueLegacyJson({
      runId,
      requestedAt: new Date(),
      hookResumeTiming,
    });

    await deliver(legacyWake);
    expect(vqs.state.messages).not.toContain(legacyWake);
    expect(eventsOf(store, 'run_started')).toHaveLength(0);
    expect(vqs.state.sent).toHaveLength(2);
    const forwarded = vqs.state.sent[1]!;
    expect(forwarded.contentType).toBe('application/cbor');
    expect(forwarded.deploymentId).toBe('dpl_test');
    expect(forwarded.opts.experimental_concurrencyKey).toBe(runId);
    expect(forwarded.opts.idempotencyKey).toBeUndefined();
    expect(forwarded.wrapper.payload).toMatchObject({
      runId,
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      hookResumeTiming,
    });

    await runUntilIdle();
    expect(await runResult(store)).toBe(13);
    expect(calls).toEqual({ contract_slow: 1, contract_add: 1 });
  });

  it('retries a fenced unstamped work-carrying delivery in place with its attempt count intact', async () => {
    let refused = 0;
    beforeCreate = (data) => {
      if (data.eventType !== 'step_completed' || refused >= 1) return;
      refused++;
      store.seqInBand++;
      store.appendOutOfBand({ eventType: 'noop' } as Partial<Event>);
      throw new InBandSupersededError('in-band-superseded', {
        seq: store.seq,
        seqInBand: store.seqInBand,
      });
    };

    const unstampedWork = await enqueueLegacyJson({
      runId,
      completeWaits: ['wait_1'],
    });
    const sentBefore = vqs.state.sent.length;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await deliver(unstampedWork);
      // Rejected through world-vercel's retry hook rather than republished as
      // a fresh unkeyed copy at attempt 1.
      expect(
        vqs.state.sent
          .slice(sentBefore)
          .filter((m) => m.wrapper.payload.stepId === undefined)
      ).toEqual([]);
      expect(vqs.state.messages).toHaveLength(1);
      expect(vqs.state.messages[0]).toMatchObject({
        messageId: unstampedWork.messageId,
        deliveryCount: 1,
        handoffCount: 0,
        wrapper: { payload: { runId, completeWaits: ['wait_1'] } },
      });
      expect(vqs.state.messages[0]!.dueAtMs).toBeGreaterThan(Date.now());

      await runUntilIdle();
      expect(unstampedWork.deliveryCount).toBe(2);
      expect(await runResult(store)).toBe(13);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
