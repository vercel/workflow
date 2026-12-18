import { channel } from 'node:diagnostics_channel';
import { type ClientRequest, createServer, type Server } from 'node:http';
import { JsonTransport } from '@vercel/queue';
import { setWorkflowBasePath } from '@workflow/utils';
import { getWorkflowPort } from '@workflow/utils/get-port';
import {
  MessageId,
  parseQueueName,
  type Queue,
  type QueuePayload,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  ValidQueueName,
} from '@workflow/world';
import * as nodeHttp from '@workflow/world/node-http';
import { createWorld } from '@workflow/world-local';
import {
  makeWorkerUtils,
  type Runner,
  run,
  type WorkerUtils,
} from 'graphile-worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageData } from './message.js';
import {
  createQueue,
  DEFAULT_DELIVERY_BODY_TIMEOUT_MS,
  DEFAULT_DELIVERY_HEADERS_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  getDeliveryTimeouts,
  MAX_SHUTDOWN_GRACE_MS,
} from './queue.js';

const transport = new JsonTransport();
const createdQueues: Array<ReturnType<typeof createQueue>> = [];
const createdServers: Server[] = [];
const invocationTransport = vi.hoisted(() => ({
  pending: vi.fn(),
  feed: vi.fn(),
  close: vi.fn(),
  invoke: vi.fn(),
  respondOutcome: vi.fn(),
}));
vi.mock('./invocations.js', () => ({
  createInvocations: () => invocationTransport,
}));

vi.mock('graphile-worker', () => ({
  Logger: class Logger {
    constructor(_: unknown) {}
  },
  makeWorkerUtils: vi.fn(),
  run: vi.fn(),
}));

vi.mock('@workflow/utils/get-port', () => ({
  getWorkflowPort: vi.fn(),
}));

vi.mock('@workflow/world-local', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@workflow/world-local')>();

  return {
    ...actual,
    createWorld: vi.fn(actual.createWorld),
  };
});

describe('postgres queue http execution', () => {
  const workerUtilsMock = {
    addJob: vi.fn(),
    migrate: vi.fn(),
    release: vi.fn(),
  } as unknown as WorkerUtils;
  const runnerMock = {
    stop: vi.fn(),
    promise: Promise.resolve(),
  };
  const wrappedHandler = vi.fn(async () => Response.json({ ok: true }));
  const localWorldClose = vi.fn();
  const createQueueHandler = vi.fn<Queue['createQueueHandler']>(
    () => wrappedHandler
  );
  const pool = {
    query: vi.fn(async () => ({ rows: [{ exists: false }] })),
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    invocationTransport.pending.mockResolvedValue([]);
    invocationTransport.close.mockResolvedValue(undefined);
    invocationTransport.respondOutcome.mockResolvedValue(undefined);
    createQueueHandler.mockImplementation(() => wrappedHandler);
    pool.query.mockResolvedValue({ rows: [{ exists: false }] });

    vi.mocked(makeWorkerUtils).mockResolvedValue(workerUtilsMock);
    vi.mocked(getWorkflowPort).mockResolvedValue(undefined);
    vi.mocked(run).mockResolvedValue(runnerMock as unknown as Runner);
    vi.mocked(createWorld).mockReturnValue({
      createQueueHandler,
      close: localWorldClose,
    } as any);
  });

  afterEach(async () => {
    await Promise.all(createdQueues.splice(0).map((queue) => queue.close()));
    await Promise.all(
      createdServers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
            server.closeAllConnections();
          })
      )
    );
    vi.useRealTimers();
    delete process.env.WORKFLOW_LOCAL_BASE_URL;
    delete process.env.PORT;
    delete process.env.WORKFLOW_POSTGRES_HEADERS_TIMEOUT_MS;
    delete process.env.WORKFLOW_POSTGRES_BODY_TIMEOUT_MS;
    delete process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS;
    delete process.env.GRAPHILE_WORKER_SCHEMA;
    setWorkflowBasePath(undefined);
  });

  it('places no deadline on a delivery unless the operator sets one', () => {
    expect(getDeliveryTimeouts()).toEqual({
      headersTimeoutMs: DEFAULT_DELIVERY_HEADERS_TIMEOUT_MS,
      bodyTimeoutMs: DEFAULT_DELIVERY_BODY_TIMEOUT_MS,
    });
    expect(DEFAULT_DELIVERY_HEADERS_TIMEOUT_MS).toBe(0);
    expect(DEFAULT_DELIVERY_BODY_TIMEOUT_MS).toBe(0);

    process.env.WORKFLOW_POSTGRES_HEADERS_TIMEOUT_MS = '1500';
    process.env.WORKFLOW_POSTGRES_BODY_TIMEOUT_MS = 'not-a-number';
    expect(getDeliveryTimeouts()).toEqual({
      headersTimeoutMs: 1500,
      bodyTimeoutMs: DEFAULT_DELIVERY_BODY_TIMEOUT_MS,
    });
  });

  it('fails a delivery whose handler exceeds an operator-set headers deadline', async () => {
    const server = await startHangingWorkflowHttpServer('headers');
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    process.env.WORKFLOW_POSTGRES_HEADERS_TIMEOUT_MS = '50';

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);

    const execution = getTaskHandler('workflow_flows')(
      buildMessageData('__wkf_workflow_test-step', {
        runId: 'run_01ABC',
        stepId: 'step_01ABC',
        stepName: 'test-step',
      }),
      { abortSignal: new AbortController().signal, job: { attempts: 1 } }
    );

    // Rejecting hands the job back to Graphile for redelivery; the queue
    // must not schedule a replacement of its own.
    await expect(execution).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(workerUtilsMock.addJob).not.toHaveBeenCalled();
  });

  it('uses a late-detected local port when the queue starts before PORT is available', async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const port = await getUnusedLoopbackPort();
    vi.mocked(getWorkflowPort).mockResolvedValue(port);

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();

    expect(run).not.toHaveBeenCalled();

    await startWorkflowHttpServer(requests, port);
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalledTimes(1);
    });

    const task = getTaskHandler('workflow_flows');
    const message = {
      runId: 'run_01ABC',
      stepId: 'step_01ABC',
      stepName: 'test-step',
    } satisfies QueuePayload;
    const payload = buildMessageData('__wkf_workflow_test-step', message, {
      headers: { traceparent: 'trace-parent' },
      idempotencyKey: 'step_01ABC',
    });

    await expect(task(payload, {} as any)).resolves.toBeUndefined();

    expect(getWorkflowPort).toHaveBeenCalled();
    expect(requests).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: '/.well-known/workflow/v1/flow',
      }),
    ]);
  });

  it('keeps the base-url error when env vars and local port detection cannot resolve a target', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);

    const task = getTaskHandler('workflow_flows');
    const message = {
      runId: 'run_01ABC',
      stepId: 'step_01ABC',
      stepName: 'test-step',
    } satisfies QueuePayload;
    const payload = buildMessageData('__wkf_workflow_test-step', message, {
      idempotencyKey: 'step_01ABC',
    });

    await expect(task(payload, {} as any)).rejects.toThrow(
      'Unable to resolve base URL for workflow queue.'
    );

    expect(getWorkflowPort).toHaveBeenCalled();
  });

  it('keeps Graphile Worker automatic shutdown by default', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);

    await queue.start();

    expect(run).toHaveBeenCalledWith(
      expect.not.objectContaining({ noHandleSignals: true })
    );
  });

  it('allows the application to manage shutdown', async () => {
    const queue = buildQueue(
      {
        connectionString: 'postgres://test',
        applicationManagedShutdown: true,
      },
      pool
    );

    await queue.start();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ noHandleSignals: true })
    );
  });

  it('defaults the Graphile schema to GRAPHILE_WORKER_SCHEMA, then graphile_worker', async () => {
    await buildQueue({ connectionString: 'postgres://test' }, pool).start();
    expect(makeWorkerUtils).toHaveBeenLastCalledWith(
      expect.objectContaining({ schema: 'graphile_worker' })
    );
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ schema: 'graphile_worker' })
    );

    process.env.GRAPHILE_WORKER_SCHEMA = 'from_env';
    await buildQueue({ connectionString: 'postgres://test' }, pool).start();
    expect(makeWorkerUtils).toHaveBeenLastCalledWith(
      expect.objectContaining({ schema: 'from_env' })
    );
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ schema: 'from_env' })
    );
  });

  it('passes the graphileSchema option to Graphile Worker and uses it in its own queries', async () => {
    process.env.GRAPHILE_WORKER_SCHEMA = 'from_env';
    const queue = buildQueue(
      {
        connectionString: 'postgres://test',
        graphileSchema: 'app_jobs',
        jobLockStaleSeconds: 1,
      },
      pool
    );
    await queue.start();

    expect(makeWorkerUtils).toHaveBeenCalledWith(
      expect.objectContaining({ schema: 'app_jobs' })
    );
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ schema: 'app_jobs' })
    );
    await queue.lockedOrchestratorRunIds();
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM "app_jobs"._private_jobs')
    );
    // The stale lock sweep (see job-lease.ts).
    await vi.waitFor(
      () => {
        expect(pool.query).toHaveBeenCalledWith(
          expect.stringContaining('"app_jobs"._private_tasks'),
          [1, ['workflow_flows', 'workflow_flows_executor']]
        );
      },
      { timeout: 2_000 }
    );
    for (const [sql] of pool.query.mock.calls) {
      expect(sql).not.toContain('graphile_worker');
      expect(sql).not.toContain('from_env');
    }
  });

  it("gives running jobs Graphile Worker's 5s before a stop aborts them by default", async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);

    await queue.start();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        gracefulShutdownAbortTimeout: DEFAULT_SHUTDOWN_GRACE_MS,
      })
    );
  });

  it('gives running jobs the configured shutdown grace before a stop aborts them', async () => {
    const shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS * 12;
    const queue = buildQueue(
      { connectionString: 'postgres://test', shutdownGraceMs },
      pool
    );

    await queue.start();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ gracefulShutdownAbortTimeout: shutdownGraceMs })
    );
  });

  it.each([
    -1,
    1.5,
    Number.NaN,
    MAX_SHUTDOWN_GRACE_MS + 1,
  ])('rejects shutdownGraceMs %s when the queue is created', (shutdownGraceMs) => {
    expect(() =>
      buildQueue({ connectionString: 'postgres://test', shutdownGraceMs }, pool)
    ).toThrow(RangeError);
  });

  it('aborts while waiting for an HTTP response without scheduling a replacement', async () => {
    const server = await startHangingWorkflowHttpServer('headers');
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);

    const controller = new AbortController();
    const execution = getTaskHandler('workflow_flows')(
      buildMessageData('__wkf_workflow_test-step', {
        runId: 'run_01ABC',
        stepId: 'step_01ABC',
        stepName: 'test-step',
      }),
      {
        abortSignal: controller.signal,
        job: { attempts: 1 },
      }
    );
    const outcome = execution.then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error })
    );

    await server.requestReceived;
    controller.abort();

    await expect(settleWithin(outcome)).resolves.toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ name: 'AbortError' }),
    });
    expect(workerUtilsMock.addJob).not.toHaveBeenCalled();
  });

  it('aborts while reading an HTTP response body without scheduling a replacement', async () => {
    const server = await startHangingWorkflowHttpServer('body');
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const target = new URL(server.baseUrl);
    let resolveResponseReceived!: () => void;
    const responseReceived = new Promise<void>((resolve) => {
      resolveResponseReceived = resolve;
    });
    const responseChannel = channel('http.client.response.finish');
    const onResponse = (message: unknown) => {
      const { request } = message as { request: ClientRequest };
      if (
        request.getHeader('host') === target.host &&
        request.path === '/.well-known/workflow/v1/flow'
      ) {
        resolveResponseReceived();
      }
    };
    responseChannel.subscribe(onResponse);

    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);

      const controller = new AbortController();
      const execution = getTaskHandler('workflow_flows')(
        buildMessageData('__wkf_workflow_test-step', {
          runId: 'run_01ABC',
          stepId: 'step_01ABC',
          stepName: 'test-step',
        }),
        {
          abortSignal: controller.signal,
          job: { attempts: 1 },
        }
      );
      const outcome = execution.then(
        () => ({ status: 'fulfilled' as const }),
        (error: unknown) => ({ status: 'rejected' as const, error })
      );

      await responseReceived;
      // The diagnostic fires before the response event; let its promise
      // continuation enter response.text() before aborting the body read.
      await Promise.resolve();
      controller.abort();

      await expect(settleWithin(outcome)).resolves.toMatchObject({
        status: 'rejected',
        error: expect.objectContaining({ name: 'AbortError' }),
      });
      expect(workerUtilsMock.addJob).not.toHaveBeenCalled();
    } finally {
      responseChannel.unsubscribe(onResponse);
    }
  });

  it.each([
    undefined,
    'custom',
  ])('delivers a spec 8 wake while the same run is awaiting an inline step (namespace: %s)', async (namespace) => {
    const firstRequestStarted = Promise.withResolvers<void>();
    const releaseFirstRequest = Promise.withResolvers<void>();
    let requestCount = 0;
    const server = await startWorkflowHttpServer([], 0, undefined, async () => {
      requestCount += 1;
      if (requestCount === 1) {
        firstRequestStarted.resolve();
        await releaseFirstRequest.promise;
      }
    });
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue(
      { connectionString: 'postgres://test', namespace },
      pool
    );
    await startQueue(queue);
    const task = getTaskHandler('workflow_flows');
    const queueName = namespace
      ? `__${namespace}_wkf_workflow_test-workflow`
      : '__wkf_workflow_test-workflow';
    const payload = { runId: 'wrun_01ABC' };
    const firstExecution = task(
      buildMessageData(queueName, payload, {
        messageId: MessageId.parse('msg_01ABC'),
      }),
      {}
    );
    let wakeExecution: Promise<void> | undefined;
    try {
      await firstRequestStarted.promise;
      // A wake must reach the runtime before the inline step completes:
      // it may be the hook resumption that aborts that very step.
      wakeExecution = task(
        buildMessageData(queueName, payload, {
          messageId: MessageId.parse('msg_01ABD'),
        }),
        {}
      );
      await expect.poll(() => requestCount, { timeout: 1_000 }).toBe(2);
      await wakeExecution;
    } finally {
      releaseFirstRequest.resolve();
      await Promise.all([firstExecution, wakeExecution]);
    }
  });

  it('with skipWorkers, enqueues jobs but never runs a worker', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', skipWorkers: true },
      pool
    );
    await queue.start();
    // Started twice, as an application restarting the World would.
    await queue.start();

    // No executor port is detected, so without the option the worker would
    // already have started (see startQueue).
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(run).not.toHaveBeenCalled();
    expect(workerUtilsMock.migrate).toHaveBeenCalled();

    await queue.queue('__wkf_workflow_test-workflow' as ValidQueueName, {
      runId: 'run_a',
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    expect(
      vi.mocked(workerUtilsMock.addJob).mock.calls.map((call) => call[0])
    ).toEqual(['workflow_flows']);
  });

  it.each([
    undefined,
    'custom',
  ])('adds a run’s orchestrator deliveries as plain jobs, without a per-run named queue (namespace: %s)', async (namespace) => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', namespace },
      pool
    );
    await startQueue(queue);
    const queueName = (
      namespace
        ? `__${namespace}_wkf_workflow_test-workflow`
        : '__wkf_workflow_test-workflow'
    ) as ValidQueueName;
    const spec9 = { runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR };
    await queue.queue(queueName, { runId: 'run_a', ...spec9 });
    await queue.queue(
      queueName,
      { runId: 'run_a', ...spec9 },
      { delaySeconds: 60 }
    );
    await queue.queue(queueName, { runId: 'run_b', ...spec9 });
    await queue.queue(queueName, {
      runId: 'run_a',
      stepId: 'step_a',
      stepName: 'step',
      ...spec9,
    });
    await queue.queue(queueName, {
      __healthCheck: true,
      correlationId: 'hc_a',
      runId: 'run_a',
    });
    // A spec 8 (or unstamped) run's orchestrator deliveries are not
    // serialized: one can hold an inline step until another wake aborts it.
    await queue.queue(queueName, { runId: 'run_c' });
    const options = vi
      .mocked(workerUtilsMock.addJob)
      .mock.calls.map((call) => call[2]);
    // Without invoke, orchestrator deliveries stay on the ordinary task. The
    // run's delivery lease, taken when a job runs, is what serializes them
    // (`run-lease.ts`); no job is put in a Graphile named queue, whose rows
    // are never deleted and are all locked on every poll.
    expect(
      vi.mocked(workerUtilsMock.addJob).mock.calls.map((call) => call[0])
    ).toEqual(Array(6).fill('workflow_flows'));
    for (const option of options) {
      expect(option).not.toHaveProperty('queueName');
    }
  });

  it('reschedules an orchestrator delivery as a plain job', async () => {
    const server = await startWorkflowHttpServer([], 0, undefined, undefined, {
      timeoutSeconds: 5,
    });
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);
    await getTaskHandler('workflow_flows')(
      buildMessageData('__wkf_workflow_test-workflow', {
        runId: 'run_a',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      }),
      {}
    );
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({ attempt: 2 }),
      expect.not.objectContaining({ queueName: expect.anything() })
    );
  });

  it('does not require a runId for workflow health-check payloads', async () => {
    const requests: Parameters<typeof startWorkflowHttpServer>[0] = [];
    const server = await startWorkflowHttpServer(requests);
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    try {
      await startQueue(queue);

      const task = getTaskHandler('workflow_flows');
      const payload = buildMessageData('__wkf_workflow_health_check', {
        __healthCheck: true,
        correlationId: 'hc_01ABC',
      });

      await expect(task(payload, {} as any)).resolves.toBeUndefined();

      expect(requests).toEqual([
        expect.objectContaining({
          url: '/.well-known/workflow/v1/flow',
          method: 'POST',
          headers: expect.objectContaining({
            'x-vqs-queue-name': '__wkf_workflow_health_check',
          }),
        }),
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses basePath for local postgres queue HTTP delivery', async () => {
    const requests: Parameters<typeof startWorkflowHttpServer>[0] = [];
    const port = await getUnusedLoopbackPort();
    await startWorkflowHttpServer(
      requests,
      port,
      '/v2/.well-known/workflow/v1/flow'
    );
    process.env.PORT = String(port);
    setWorkflowBasePath('/v2');

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    try {
      await startQueue(queue);

      const task = getTaskHandler('workflow_flows');
      const payload = buildMessageData('__wkf_workflow_test-step', {
        runId: 'run_01ABC',
        stepId: 'step_01ABC',
        stepName: 'test-step',
      });

      await expect(task(payload, {} as any)).resolves.toBeUndefined();

      expect(requests).toEqual([
        expect.objectContaining({
          url: '/v2/.well-known/workflow/v1/flow',
          method: 'POST',
        }),
      ]);
      expect(getWorkflowPort).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('queues producer delays and headers in graphile job metadata', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));

    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await queue.start();

      await queue.queue(
        '__wkf_workflow_test-step',
        {
          runId: 'run_01ABC',
          stepId: 'step_01ABC',
          stepName: 'test-step',
        },
        {
          delaySeconds: 5,
          headers: { traceparent: 'trace-parent' },
          idempotencyKey: 'step_01ABC',
        }
      );

      expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
        'workflow_flows',
        expect.objectContaining({
          attempt: 1,
          headers: { traceparent: 'trace-parent' },
          id: 'test-step',
          idempotencyKey: 'step_01ABC',
        }),
        expect.objectContaining({
          jobKey: 'step_01ABC',
          maxAttempts: 73,
          runAt: new Date('2024-01-01T00:00:05.000Z'),
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates an earlier run's step message against any job holding its key", async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    // A spec 8 step message, as its runtime sends it (and sends again after
    // a failed send).
    const message = {
      runId: 'run_01ABC',
      stepId: 'step_01ABC',
      stepName: 'retrying-step',
      runSpecVersion: 8,
    } as const;

    await queue.queue('__wkf_workflow_test-step', message, {
      delaySeconds: 5,
      idempotencyKey: 'step_01ABC',
    });
    await queue.queue('__wkf_workflow_test-step', message, {
      idempotencyKey: 'step_01ABC',
    });

    expect(workerUtilsMock.addJob).toHaveBeenCalledTimes(2);
    expect(workerUtilsMock.addJob).toHaveBeenNthCalledWith(
      2,
      'workflow_flows',
      expect.anything(),
      expect.objectContaining({
        jobKey: 'step_01ABC',
        jobKeyMode: 'unsafe_dedupe',
      })
    );
  });

  it("preserves the first schedule when an earlier run's other keyed message is published again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));

    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await queue.start();
      // A spec 8 timer: no step, keyed by its wait.
      const message = {
        runId: 'run_01ABC',
        waitContinuation: { correlationId: 'wait_01ABC', attempt: 0 },
        runSpecVersion: 8,
      } as const;

      await queue.queue('__wkf_workflow_test', message, {
        delaySeconds: 5,
        idempotencyKey: 'wait_01ABC:1704067205',
      });
      await queue.queue('__wkf_workflow_test', message, {
        idempotencyKey: 'wait_01ABC:1704067205',
      });

      expect(workerUtilsMock.addJob).toHaveBeenCalledTimes(2);
      expect(workerUtilsMock.addJob).toHaveBeenNthCalledWith(
        2,
        'workflow_flows',
        expect.anything(),
        expect.objectContaining({
          jobKey: 'wait_01ABC:1704067205',
          jobKeyMode: 'preserve_run_at',
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates a spec 9 run's keyed message against any job holding its key", async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    const spec9 = { runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR };
    // A step's execution message, a wait's last timer, and an intermediate
    // hop of a long wait's timer, each keyed by the runtime.
    await queue.queue(
      '__wkf_workflow_test-step',
      { runId: 'run_01ABC', stepId: 'step_01ABC', stepName: 'step', ...spec9 },
      { idempotencyKey: 'step_01ABC' }
    );
    await queue.queue(
      '__wkf_workflow_test',
      {
        runId: 'run_01ABC',
        waitContinuation: { correlationId: 'wait_01ABC', attempt: 0 },
        ...spec9,
      },
      { idempotencyKey: 'wait:wait_01ABC:2000:2000', delaySeconds: 3 }
    );
    await queue.queue(
      '__wkf_workflow_test',
      {
        runId: 'run_01ABC',
        waitContinuation: {
          correlationId: 'wait_01ABC',
          attempt: 0,
          resumeAtMs: 2000,
          hopAtMs: 1000,
        },
        ...spec9,
      },
      { idempotencyKey: 'wait:wait_01ABC:2000:1000', delaySeconds: 1 }
    );
    // A wake carries no key: its job key is its message id, whatever mode.
    await queue.queue('__wkf_workflow_test', { runId: 'run_01ABC', ...spec9 });
    const modes = vi
      .mocked(workerUtilsMock.addJob)
      .mock.calls.map(
        (call) => (call[2] as { jobKeyMode?: string } | undefined)?.jobKeyMode
      );
    expect(modes).toEqual([
      'unsafe_dedupe',
      'unsafe_dedupe',
      'unsafe_dedupe',
      'preserve_run_at',
    ]);
  });

  it('keeps replace semantics for a rescheduled spec 9 delivery, which is sent while its job is locked', async () => {
    const server = await startWorkflowHttpServer([], 0, undefined, undefined, {
      timeoutSeconds: 7,
    });
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);
    await getTaskHandler('workflow_flows')(
      buildMessageData(
        '__wkf_workflow_test-step',
        {
          runId: 'run_01ABC',
          stepId: 'step_01ABC',
          stepName: 'test-step',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        },
        { idempotencyKey: 'step_01ABC' }
      ),
      { job: { attempts: 1 } }
    );
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.anything(),
      expect.objectContaining({
        jobKey: 'step_01ABC',
        jobKeyMode: 'preserve_run_at',
      })
    );
  });

  it('clears wake_pending when an orchestrator delivery completes', async () => {
    const server = await startWorkflowHttpServer([]);
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    await getTaskHandler('workflow_flows')(
      buildMessageData('__wkf_workflow_test', { runId: 'run_01ABC' }),
      { job: { attempts: 1 } }
    );
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('wake_pending = false'),
      ['run_01ABC']
    );
  });

  it('completes the delivery when wake_pending cannot be cleared', async () => {
    const server = await startWorkflowHttpServer([]);
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    pool.query.mockImplementation(async (sql: string) => {
      if (sql.includes('wake_pending')) {
        throw Object.assign(new Error('no such table'), { code: '42P01' });
      }
      return { rows: [{ exists: false }] };
    });
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    await expect(
      getTaskHandler('workflow_flows')(
        buildMessageData('__wkf_workflow_test', { runId: 'run_01ABC' }),
        { job: { attempts: 1 } }
      )
    ).resolves.toBeUndefined();
  });

  it('does not clear wake_pending for a step delivery', async () => {
    const server = await startWorkflowHttpServer([]);
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    await getTaskHandler('workflow_flows')(
      buildMessageData('__wkf_workflow_test-step', {
        runId: 'run_01ABC',
        stepId: 'step_01ABC',
        stepName: 'test-step',
      }),
      { job: { attempts: 1 } }
    );
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining('wake_pending = false'),
      expect.anything()
    );
  });

  it('does not clear wake_pending for a delivery on another queue prefix', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    queue.registerHandler('__agent_wkf_workflow_', async () =>
      Response.json({})
    );
    await queue.start();
    await getTaskHandler('workflow_flows')(
      buildMessageData('__agent_wkf_workflow_session', { runId: 'run_01ABC' }),
      { job: { attempts: 1 } }
    );
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining('wake_pending = false'),
      expect.anything()
    );
  });

  it('uses an explicit jobKey as the graphile key without making it an idempotency key', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    await queue.queue(
      '__wkf_workflow_test',
      { runId: 'run_01ABC' },
      { jobKey: 'startup-recovery:run_01ABC' }
    );
    const [, data, options] = vi.mocked(workerUtilsMock.addJob).mock
      .calls[0] as [
      string,
      MessageData,
      { jobKey?: string; jobKeyMode?: string },
    ];
    expect(data.idempotencyKey).toBeUndefined();
    expect(data.jobKey).toBe('startup-recovery:run_01ABC');
    expect(options.jobKey).toBe('startup-recovery:run_01ABC');
    expect(options.jobKeyMode).toBe('preserve_run_at');
  });

  it("keeps a startup-recovery job's key on its reschedule", async () => {
    const server = await startWorkflowHttpServer([], 0, undefined, undefined, {
      timeoutSeconds: 7,
    });
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    await getTaskHandler('workflow_flows')(
      buildMessageData(
        '__wkf_workflow_test',
        { runId: 'run_01ABC' },
        { jobKey: 'startup-recovery:run_01ABC' }
      ),
      { job: { attempts: 1 } }
    );
    const [, data, options] = vi.mocked(workerUtilsMock.addJob).mock
      .calls[0] as [string, MessageData, { jobKey?: string }];
    // A later boot's recovery job for the run replaces this one rather than
    // adding a second, and so does this job's own next reschedule.
    expect(options.jobKey).toBe('startup-recovery:run_01ABC');
    expect(data.jobKey).toBe('startup-recovery:run_01ABC');
    expect(data.idempotencyKey).toBeUndefined();
  });

  it('stamps createdAt on a new message and keeps an idempotency key off a wake', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();
    await queue.queue('__wkf_workflow_test', { runId: 'run_01ABC' });
    const [, data, options] = vi.mocked(workerUtilsMock.addJob).mock
      .calls[0] as [string, MessageData, { jobKey?: string }];
    expect(new Date(data.createdAt ?? '').getTime()).not.toBeNaN();
    expect(data.idempotencyKey).toBeUndefined();
    // A wake's job key is its own message id, so two wakes never collapse.
    expect(options.jobKey).toBe(data.messageId);
  });

  it('redelivers the same message on timeoutSeconds: same id and createdAt, next attempt', async () => {
    const requests: Parameters<typeof startWorkflowHttpServer>[0] = [];
    const server = await startWorkflowHttpServer(
      requests,
      0,
      undefined,
      undefined,
      { timeoutSeconds: 7 }
    );
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);

    const createdAt = '2026-10-05T00:00:00.000Z';
    const messageId = MessageId.parse('msg_01STEP');
    await getTaskHandler('workflow_flows')(
      buildMessageData(
        '__wkf_workflow_test-step',
        { runId: 'run_01ABC', stepId: 'step_01ABC', stepName: 'test-step' },
        { messageId, createdAt, idempotencyKey: 'step_01ABC', attempt: 2 }
      ),
      { job: { attempts: 2 } }
    );

    expect(requests[0]?.headers).toMatchObject({
      'x-vqs-message-id': messageId,
      'x-vqs-message-attempt': '2',
      'x-vqs-message-created-at': createdAt,
    });
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({
        messageId,
        createdAt,
        attempt: 3,
        idempotencyKey: 'step_01ABC',
      }),
      expect.objectContaining({ jobKey: 'step_01ABC' })
    );
  });

  it('defaults pollInterval to 500ms and honors an override from config', async () => {
    const defaultQueue = buildQueue(
      { connectionString: 'postgres://test' },
      pool
    );
    await defaultQueue.start();
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ pollInterval: 500 })
    );

    const overriddenQueue = buildQueue(
      { connectionString: 'postgres://test', pollInterval: 2000 },
      pool
    );
    await overriddenQueue.start();
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ pollInterval: 2000 })
    );
  });

  it('adds orchestration to the executor task and step jobs to the ordinary one when invoke is enabled', async () => {
    const queue = buildQueue(
      {
        connectionString: 'postgres://test',
        enableInvoke: true,
        queueConcurrency: 7,
      },
      pool
    );
    await queue.start();
    expect(queue.invoke).toBeTypeOf('function');
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        concurrency: 7,
        taskList: {
          workflow_flows: expect.any(Function),
          workflow_flows_executor: expect.any(Function),
          // The zero-retention purge backstop (see retention.ts).
          workflow_purge: expect.any(Function),
        },
      })
    );
    await queue.queue('__wkf_workflow_example', { runId: 'run_a' });
    await queue.queue('__wkf_workflow_example', { runId: 'run_b' });
    await queue.queue('__wkf_workflow_example', {
      runId: 'run_a',
      stepId: 'step_a',
      stepName: 'step',
    });
    const calls = vi.mocked(workerUtilsMock.addJob).mock.calls;
    expect(calls.map((call) => call[0])).toEqual([
      'workflow_flows_executor',
      'workflow_flows_executor',
      'workflow_flows',
    ]);
    for (const call of calls) expect(call[2]).not.toHaveProperty('queueName');
  });

  it('transfers legacy orchestration before HTTP execution and preserves its retry budget', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', enableInvoke: true },
      pool
    );
    await startQueue(queue);
    const fetchMock = vi
      .spyOn(nodeHttp, 'nodeHttpFetch')
      .mockResolvedValue(Response.json({ ok: true }));
    try {
      const payload = buildMessageData(
        '__wkf_workflow_example',
        {
          runId: 'run_a',
          runInput: {
            input: new Uint8Array([1]),
            deploymentId: 'postgres',
            workflowName: 'example',
            specVersion: 7,
          },
        },
        { idempotencyKey: 'legacy-key' }
      );
      await getTaskHandler('workflow_flows')(payload, {
        job: { attempts: 4, max_attempts: 9 },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
        'workflow_flows_executor',
        expect.objectContaining({ ...payload, attempt: 4, attemptOffset: 3 }),
        expect.objectContaining({
          jobKey: `workflow_flows_executor:transfer:${payload.messageId}`,
          maxAttempts: 6,
        })
      );
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('keeps post-ceiling headroom when transferring a job on the default cap', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', enableInvoke: true },
      pool
    );
    await startQueue(queue);
    const fetchMock = vi
      .spyOn(nodeHttp, 'nodeHttpFetch')
      .mockResolvedValue(Response.json({ ok: true }));
    try {
      const payload = buildMessageData('__wkf_workflow_example', {
        runId: 'run_a',
      });
      // Delivery 49 is where core records MAX_DELIVERIES_EXCEEDED. A job with
      // no stored cap takes the default, so the transferred job must still
      // have attempts left for core's post-ceiling redeliveries (73 - 49 + 1).
      await getTaskHandler('workflow_flows')(payload, {
        job: { attempts: 49 },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
        'workflow_flows_executor',
        expect.objectContaining({ attempt: 49, attemptOffset: 48 }),
        expect.objectContaining({ maxAttempts: 25 })
      );
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('does not acknowledge a legacy transfer when enqueue fails', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', enableInvoke: true },
      pool
    );
    await startQueue(queue);
    vi.mocked(workerUtilsMock.addJob).mockRejectedValueOnce(
      new Error('transfer failed')
    );
    await expect(
      getTaskHandler('workflow_flows')(
        buildMessageData('__wkf_workflow_example', { runId: 'run_a' }),
        { job: { attempts: 1 } }
      )
    ).rejects.toThrow('transfer failed');
  });

  it('forwards executor provenance only for a job on the executor task that owns the run lease', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', enableInvoke: true },
      pool
    );
    await startQueue(queue);
    process.env.WORKFLOW_LOCAL_BASE_URL = 'http://executor.test';
    const fetchMock = vi
      .spyOn(nodeHttp, 'nodeHttpFetch')
      .mockResolvedValue(Response.json({ ok: true }));
    // Every lease statement finds its row: the claim takes the lease, and
    // the release finds nothing left on it.
    pool.query.mockResolvedValue({ rows: [{}], rowCount: 1 });
    const payload = buildMessageData(
      '__wkf_workflow_example',
      { runId: 'run_a' },
      {
        headers: {
          'X-Workflow-Postgres-Executor-Job': 'forged',
          'X-Workflow-Postgres-Executor-Worker': 'forged',
          'X-Workflow-Postgres-Executor-Attempt': '99',
        },
      }
    );
    const helpers = {
      job: {
        id: '42',
        attempts: 2,
        max_attempts: 49,
        locked_by: 'worker-real',
        task_identifier: 'workflow_flows_executor',
      },
    };
    try {
      // A job on the ordinary task is transferred, never delivered there.
      await getTaskHandler('workflow_flows')(payload, {
        job: { ...helpers.job, task_identifier: 'workflow_flows' },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
        'workflow_flows_executor',
        expect.anything(),
        expect.anything()
      );
      await getTaskHandler('workflow_flows_executor')(payload, helpers);
      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining(
          'INSERT INTO "workflow"."workflow_run_delivery_leases"'
        ),
        ['run_a', '42']
      );
      const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
      expect(headers.get('x-workflow-postgres-executor-job')).toBe('42');
      expect(headers.get('x-workflow-postgres-executor-worker')).toBe(
        'worker-real'
      );
      expect(headers.get('x-workflow-postgres-executor-attempt')).toBe('2');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('strips executor provenance from step deliveries', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', enableInvoke: true },
      pool
    );
    await startQueue(queue);
    process.env.WORKFLOW_LOCAL_BASE_URL = 'http://executor.test';
    const fetchMock = vi
      .spyOn(nodeHttp, 'nodeHttpFetch')
      .mockResolvedValue(Response.json({ ok: true }));
    try {
      await getTaskHandler('workflow_flows')(
        buildMessageData(
          '__wkf_workflow_example',
          { runId: 'run_a', stepId: 'step_a', stepName: 'step' },
          {
            headers: {
              'X-Workflow-Postgres-Executor-Job': '42',
              'x-workflow-postgres-executor-worker': 'forged',
              'X-Workflow-Postgres-Executor-Attempt': '2',
            },
          }
        ),
        { job: { attempts: 1 } }
      );
      const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
      expect(headers.has('x-workflow-postgres-executor-job')).toBe(false);
      expect(headers.has('x-workflow-postgres-executor-worker')).toBe(false);
      expect(headers.has('x-workflow-postgres-executor-attempt')).toBe(false);
    } finally {
      fetchMock.mockRestore();
    }
  });

  function receiver() {
    // Exercise the Postgres wrapper with a minimal local HTTP adapter. The
    // real database suite uses the actual world-local HTTP handler as well.
    createQueueHandler.mockImplementation(
      (_prefix, callback) => async (req) => {
        await callback(await req.json(), {
          attempt: Number(req.headers.get('x-vqs-message-attempt')),
          messageId: MessageId.parse(req.headers.get('x-vqs-message-id')),
          queueName: ValidQueueName.parse(req.headers.get('x-vqs-queue-name')),
        });
        return Response.json({ ok: true });
      }
    );
    const queue = buildQueue(
      { connectionString: 'postgres://test', enableInvoke: true },
      pool
    );
    const handler = vi.fn().mockResolvedValue(undefined);
    return {
      handler,
      receive: queue.createQueueHandler('__wkf_workflow_', handler),
    };
  }

  function request(
    headers: Record<string, string> = {},
    body: unknown = { runId: 'run_a' }
  ) {
    return new Request('http://executor.test/flow', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'x-vqs-message-id': 'msg_receiver',
        'x-vqs-message-attempt': '3',
        'x-vqs-queue-name': '__wkf_workflow_example',
        ...headers,
      },
    });
  }

  const proof = {
    'x-workflow-postgres-executor-job': '42',
    'x-workflow-postgres-executor-worker': 'worker-real',
    'x-workflow-postgres-executor-attempt': '3',
  };

  it('reroutes unmarked HTTP orchestration without reading the mailbox or running core', async () => {
    const { handler, receive } = receiver();
    await receive(request());
    // An invalid health-check marker must not bypass executor routing.
    await receive(request({}, { runId: 'run_a', __healthCheck: false }));
    expect(handler).not.toHaveBeenCalled();
    expect(invocationTransport.pending).not.toHaveBeenCalled();
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows_executor',
      expect.objectContaining({
        messageId: 'msg_receiver',
        attempt: 3,
        attemptOffset: 2,
      }),
      expect.not.objectContaining({ queueName: expect.anything() })
    );
  });

  it('refuses executor evidence of a job that is inactive or does not own the run lease, before supplying a feed', async () => {
    const { handler, receive } = receiver();
    pool.query.mockResolvedValue({ rows: [] });
    await expect(receive(request(proof))).rejects.toThrow(
      'does not hold the run lease'
    );
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('workflow.workflow_run_delivery_leases'),
      ['42', 'workflow_flows_executor', 'run_a', 'worker-real', 3]
    );
    expect(handler).not.toHaveBeenCalled();
    expect(invocationTransport.pending).not.toHaveBeenCalled();
  });

  it('delivers invocation-mode handler calls and stores their return values without exposing a feed', async () => {
    const { handler, receive } = receiver();
    pool.query.mockResolvedValue({ rows: [{ id: '42' }] });
    const pending = [{ id: 'request', payload: { value: 'input' } }];
    const feed = {
      return: vi.fn().mockResolvedValue({ done: true }),
      async next() {
        const value = pending.shift();
        return value ? { done: false, value } : { done: true };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    invocationTransport.feed.mockReturnValue(feed);
    handler.mockImplementation(async (message) =>
      message.invoke ? { timeoutSeconds: 123, value: 'data' } : undefined
    );
    await receive(request(proof));
    expect(invocationTransport.pending).toHaveBeenCalledWith('run_a');
    expect(handler).toHaveBeenCalledWith(
      {
        runId: 'run_a',
        invoke: true,
        requestId: 'request',
        input: { value: 'input' },
      },
      expect.not.objectContaining({ invocations: expect.anything() })
    );
    expect(invocationTransport.respondOutcome).toHaveBeenCalledExactlyOnceWith(
      'run_a',
      'request',
      { ok: true, value: { timeoutSeconds: 123, value: 'data' } }
    );
    expect(feed.return).toHaveBeenCalledOnce();
    handler.mockClear();
    await receive(
      request(proof, { runId: 'run_a', stepId: 'step_a', stepName: 'step' })
    );
    expect(handler.mock.calls[0][1]).not.toHaveProperty('invocations');
    handler.mockClear();
    await receive(
      request(proof, {
        runId: 'run_a',
        __healthCheck: true,
        correlationId: 'probe',
      })
    );
    expect(handler.mock.calls[0][1]).not.toHaveProperty('invocations');
  });

  it('queues namespaced producer messages in graphile job metadata', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', namespace: 'custom' },
      pool
    );
    await queue.start();

    await queue.queue(
      '__custom_wkf_workflow_test-step',
      {
        runId: 'run_01ABC',
        stepId: 'step_01ABC',
        stepName: 'test-step',
      },
      {
        idempotencyKey: 'step_01ABC',
      }
    );

    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({
        attempt: 1,
        id: 'test-step',
        idempotencyKey: 'step_01ABC',
      }),
      expect.objectContaining({
        jobKey: 'step_01ABC',
        maxAttempts: 73,
      })
    );
  });

  it("renews a running delivery's job lock and releases stale locks while the runner runs", async () => {
    const server = await startHangingWorkflowHttpServer('headers');
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;
    // Answer the renewal (job ids and their holders); the holders'
    // registration also unnests, but only its worker ids.
    pool.query.mockImplementation(async (sql: string, params?: unknown[]) =>
      sql.includes('unnest(') && Array.isArray(params?.[1])
        ? {
            rows: (params?.[1] as string[]).map((worker, i) => ({
              id: (params?.[0] as string[])[i],
              worker,
            })),
          }
        : { rows: [{ exists: false }] }
    );
    const queue = createQueue(
      { connectionString: 'postgres://test', jobLockStaleSeconds: 1 },
      pool
    );
    try {
      await startQueue(queue);
      const controller = new AbortController();
      const execution = getTaskHandler('workflow_flows')(
        buildMessageData('__wkf_workflow_test', { runId: 'run_01ABC' }),
        {
          abortSignal: controller.signal,
          job: {
            attempts: 1,
            id: '7',
            locked_by: 'worker-a',
            task_identifier: 'workflow_flows',
          },
        }
      );
      await server.requestReceived;
      await vi.waitFor(
        () => {
          expect(pool.query).toHaveBeenCalledWith(
            expect.stringContaining('unnest('),
            [['7'], ['worker-a']]
          );
          expect(pool.query).toHaveBeenCalledWith(
            expect.stringContaining('"graphile_worker"._private_tasks'),
            [1, ['workflow_flows', 'workflow_flows_executor']]
          );
        },
        { timeout: 2_000 }
      );
      controller.abort();
      await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await queue.close();
    }
    const queriesAtClose = pool.query.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(pool.query).toHaveBeenCalledTimes(queriesAtClose);
  });

  it('reads the stale window from WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS', async () => {
    process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS = '1';
    const queue = buildQueue(
      { connectionString: 'postgres://test', jobPrefix: 'myapp_' },
      pool
    );
    await queue.start();
    await vi.waitFor(
      () => {
        expect(pool.query).toHaveBeenCalledWith(
          expect.stringContaining('"graphile_worker"._private_tasks'),
          [1, ['myapp_flows', 'myapp_flows_executor']]
        );
      },
      { timeout: 2_000 }
    );
  });

  it('by default releases only stale run-lease jobs of renewing holders', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', jobPrefix: 'myapp_' },
      pool,
      { defaultJobLockStaleSeconds: 1 }
    );
    await queue.start();
    await vi.waitFor(
      () => {
        expect(pool.query).toHaveBeenCalledWith(
          expect.stringContaining('"workflow"."workflow_run_delivery_leases"'),
          [1, ['myapp_flows', 'myapp_flows_executor']]
        );
      },
      { timeout: 2_000 }
    );
  });

  it('turns renewal and the release of stale locks off with jobLockStaleSeconds: 0', async () => {
    const queue = buildQueue(
      { connectionString: 'postgres://test', jobLockStaleSeconds: 0 },
      pool,
      { defaultJobLockStaleSeconds: 1 }
    );
    await queue.start();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining('_private_tasks'),
      expect.anything()
    );
  });

  it('keeps the queue prefix, and the route registered for it, on the job', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    queue.registerRoute('__agent_wkf_workflow_', '/api/agent/queue');
    await queue.start();

    await queue.queue('__agent_wkf_workflow_session', {
      runId: 'run_01ABC',
    } as QueuePayload);
    await queue.queue('__wkf_workflow_myWorkflow', { runId: 'run_01DEF' });

    const jobs = vi
      .mocked(workerUtilsMock.addJob)
      .mock.calls.map(([, payload]) => MessageData.parse(payload));
    expect(jobs).toEqual([
      expect.objectContaining({
        id: 'session',
        prefix: '__agent_wkf_workflow_',
        route: '/api/agent/queue',
      }),
      expect.objectContaining({ id: 'myWorkflow', prefix: '__wkf_workflow_' }),
    ]);
    expect(jobs[1]).not.toHaveProperty('route');
  });

  it("delivers a job under its own prefix to that prefix's route", async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const server = await startWorkflowHttpServer(
      requests,
      0,
      '/api/agent/queue'
    );
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    // A worker whose own prefix is the Workflow SDK's default.
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    queue.registerRoute('__agent_wkf_workflow_', '/api/agent/queue');
    await startQueue(queue);

    await getTaskHandler('workflow_flows')(
      buildMessageData('__agent_wkf_workflow_session', { runId: 'run_01ABC' }),
      { job: { attempts: 1 } }
    );

    expect(requests).toEqual([
      expect.objectContaining({ method: 'POST', url: '/api/agent/queue' }),
    ]);
    expect(requests[0]?.headers['x-vqs-queue-name']).toBe(
      '__agent_wkf_workflow_session'
    );
  });

  it('delivers to the route the producer recorded when this worker has none', async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const server = await startWorkflowHttpServer(
      requests,
      0,
      '/api/agent/queue'
    );
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);

    await getTaskHandler('workflow_flows')(
      buildMessageData(
        '__agent_wkf_workflow_session',
        { runId: 'run_01ABC' },
        { route: '/api/agent/queue' }
      ),
      { job: { attempts: 1 } }
    );

    expect(requests.map((r) => r.url)).toEqual(['/api/agent/queue']);
  });

  it("sends a prefix with no route to the Workflow SDK's flow route", async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const server = await startWorkflowHttpServer(requests);
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);

    await getTaskHandler('workflow_flows')(
      buildMessageData('__agent_wkf_workflow_session', { runId: 'run_01ABC' }),
      { job: { attempts: 1 } }
    );

    expect(requests.map((r) => r.url)).toEqual([
      '/.well-known/workflow/v1/flow',
    ]);
    // The queue name it was sent to, not rebuilt with the worker's prefix.
    expect(requests[0]?.headers['x-vqs-queue-name']).toBe(
      '__agent_wkf_workflow_session'
    );
  });

  it("rebuilds a job without a stored prefix with the worker's own, as before", async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const server = await startWorkflowHttpServer(requests);
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue(
      { connectionString: 'postgres://test', namespace: 'custom' },
      pool
    );
    await startQueue(queue);

    await getTaskHandler('workflow_flows')(
      buildMessageData(
        '__wkf_workflow_myWorkflow',
        { runId: 'run_01ABC' },
        { legacy: true }
      ),
      { job: { attempts: 1 } }
    );

    expect(requests[0]?.headers['x-vqs-queue-name']).toBe(
      '__custom_wkf_workflow_myWorkflow'
    );
  });

  it('delivers to an in-process handler for the prefix without HTTP', async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const server = await startWorkflowHttpServer(requests, 0, '/any');
    process.env.WORKFLOW_LOCAL_BASE_URL = server.baseUrl;

    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    const seen: { url: string; queueName: string | null; body: unknown }[] = [];
    queue.registerRoute('__agent_wkf_workflow_', '/api/agent/queue');
    queue.registerHandler('__agent_wkf_workflow_', async (req) => {
      seen.push({
        url: new URL(req.url).pathname,
        queueName: req.headers.get('x-vqs-queue-name'),
        body: await req.json(),
      });
      return Response.json({ timeoutSeconds: 30 });
    });
    await startQueue(queue);

    await getTaskHandler('workflow_flows')(
      buildMessageData('__agent_wkf_workflow_session', { runId: 'run_01ABC' }),
      { job: { attempts: 1 } }
    );

    expect(requests).toHaveLength(0);
    expect(seen).toEqual([
      {
        url: '/api/agent/queue',
        queueName: '__agent_wkf_workflow_session',
        body: { runId: 'run_01ABC' },
      },
    ]);
    // `{ timeoutSeconds }` reschedules the same message under its prefix.
    const [, rescheduled, options] =
      vi.mocked(workerUtilsMock.addJob).mock.calls[0] ?? [];
    expect(MessageData.parse(rescheduled)).toMatchObject({
      id: 'session',
      prefix: '__agent_wkf_workflow_',
    });
    expect(options?.runAt).toBeInstanceOf(Date);
  });

  it('rejects an invalid prefix or route', () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    expect(() =>
      queue.registerRoute('__agent_wkf_workflow_', 'api/agent/queue')
    ).toThrow(TypeError);
    expect(() =>
      queue.registerRoute('agent' as never, '/api/agent/queue')
    ).toThrow();
    expect(() =>
      queue.registerHandler('agent' as never, async () => Response.json({}))
    ).toThrow();
  });

  it('leaves job attempts for redeliveries past core max deliveries', async () => {
    // Core records MAX_DELIVERIES_EXCEEDED on delivery 49 and throws when that
    // terminal write fails transiently. The job must still have attempts left
    // for the redelivery, or the run is stranded `running`.
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await queue.start();

    await queue.queue('__wkf_workflow_example', { runId: 'run_01ABC' });

    const [, , options] = vi.mocked(workerUtilsMock.addJob).mock.calls[0];
    expect(options?.maxAttempts).toBeGreaterThan(49);
  });

  it('unlocks a lost worker on transient worker:fatalError and retries through connection loss', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);
      const events = vi.mocked(run).mock.calls[0]?.[0]?.events;
      expect(events).toBeDefined();

      let unlockCalls = 0;
      pool.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('force_unlock_workers')) {
          unlockCalls++;
          if (unlockCalls <= 2) {
            throw Object.assign(new Error('connect ECONNREFUSED'), {
              code: 'ECONNREFUSED',
            });
          }
          return { rows: [] };
        }
        return { rows: [{ exists: false }] };
      });

      events?.emit('worker:fatalError', {
        worker: {
          workerId: 'worker-lost-1',
          getActiveJob: () => ({ id: '42' }),
        } as any,
        error: Object.assign(new Error('terminating connection'), {
          code: '57P01',
        }),
        jobError: null,
      });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(unlockCalls).toBe(3);
      const unlockCall = pool.query.mock.calls.find(
        ([sql]: [unknown]) =>
          typeof sql === 'string' && sql.includes('force_unlock_workers')
      );
      expect(unlockCall?.[1]).toEqual([['worker-lost-1']]);
    } finally {
      warn.mockRestore();
    }
  });

  it('unlocks the jobs of lost workers and failed claims in the graphileSchema option', async () => {
    process.env.GRAPHILE_WORKER_SCHEMA = 'from_env';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue(
        { connectionString: 'postgres://test', graphileSchema: 'app_jobs' },
        pool
      );
      await startQueue(queue);
      const events = vi.mocked(run).mock.calls[0]?.[0]?.events;
      const error = Object.assign(new Error('terminating connection'), {
        code: '57P01',
      });

      events?.emit('worker:fatalError', {
        worker: {
          workerId: 'worker-lost',
          getActiveJob: () => ({ id: '42' }),
        } as any,
        error,
        jobError: null,
      });
      events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim' } as any,
        error,
      });

      const unlock = 'SELECT "app_jobs".force_unlock_workers($1::text[])';
      await vi.waitFor(() => {
        expect(
          pool.query.mock.calls.filter(
            ([sql]: [unknown]) =>
              typeof sql === 'string' && sql.includes('force_unlock_workers')
          )
        ).toEqual([
          [unlock, [['worker-lost']]],
          [unlock, [['worker-claim']]],
        ]);
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('recovers orphaned leases and legacy job queues in the graphileSchema option', async () => {
    process.env.GRAPHILE_WORKER_SCHEMA = 'from_env';
    const queue = buildQueue(
      { connectionString: 'postgres://test', graphileSchema: 'app_jobs' },
      pool,
      { orphanedLeaseIntervalMs: 1 }
    );
    await startQueue(queue);

    await vi.waitFor(() => {
      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM "app_jobs"._private_job_queues'),
        expect.anything()
      );
      expect(pool.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE "app_jobs"._private_jobs'),
        expect.anything()
      );
    });
    for (const [sql] of pool.query.mock.calls) {
      expect(sql).not.toContain('graphile_worker');
      expect(sql).not.toContain('from_env');
    }
  });

  it('aborts an in-flight lost-worker unlock on close() without launching another query', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);
      const events = vi.mocked(run).mock.calls[0]?.[0]?.events;

      let unlockCalls = 0;
      pool.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('force_unlock_workers')) {
          unlockCalls++;
          throw Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          });
        }
        return { rows: [{ exists: false }] };
      });

      events?.emit('worker:fatalError', {
        worker: {
          workerId: 'worker-lost-2',
          getActiveJob: () => ({ id: '43' }),
        } as any,
        error: Object.assign(new Error('terminating connection'), {
          code: '57P01',
        }),
        jobError: new Error('task failed'),
      });

      await vi.advanceTimersByTimeAsync(20);
      expect(unlockCalls).toBe(1);

      await queue.close();
      expect(unlockCalls).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('unlocks the jobs of claims that lost their connection, holding the next claim until the unlock lands', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);
      const options = vi.mocked(run).mock.calls[0]?.[0];
      const events = options?.events;
      const claimGate = options?.forbiddenFlags;
      if (typeof claimGate !== 'function') {
        throw new Error('Expected a forbiddenFlags function');
      }
      expect(claimGate()).toBeNull();

      let unlockCalls = 0;
      pool.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('force_unlock_workers')) {
          unlockCalls++;
          if (unlockCalls <= 2) {
            throw Object.assign(new Error('connect ECONNREFUSED'), {
              code: 'ECONNREFUSED',
            });
          }
          return { rows: [] };
        }
        return { rows: [{ exists: false }] };
      });

      const lostClaim = Object.assign(
        new Error('Connection terminated unexpectedly'),
        { code: '57P01' }
      );
      events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim-a' } as any,
        error: lostClaim,
      });
      events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim-b' } as any,
        error: lostClaim,
      });

      let released = false;
      const gate = claimGate();
      expect(gate).toBeInstanceOf(Promise);
      void Promise.resolve(gate).then((flags) => {
        released = true;
        expect(flags).toBeNull();
      });

      await vi.advanceTimersByTimeAsync(20);
      expect(unlockCalls).toBe(1);
      expect(released).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(unlockCalls).toBe(3);
      expect(released).toBe(true);
      const unlockCall = pool.query.mock.calls.find(
        ([sql]: [unknown]) =>
          typeof sql === 'string' && sql.includes('force_unlock_workers')
      );
      // One unlock for both workers.
      expect(unlockCall?.[1]).toEqual([['worker-claim-a', 'worker-claim-b']]);
      expect(claimGate()).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not unlock after a claim error that rolled the claim back', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);
    const options = vi.mocked(run).mock.calls[0]?.[0];
    const claimGate = options?.forbiddenFlags;
    if (typeof claimGate !== 'function') {
      throw new Error('Expected a forbiddenFlags function');
    }

    options?.events?.emit('worker:getJob:error', {
      worker: { workerId: 'worker-claim-c' } as any,
      error: Object.assign(new Error('relation does not exist'), {
        code: '42P01',
      }),
    });

    expect(claimGate()).toBeNull();
    const unlockCalls = pool.query.mock.calls.filter(
      ([sql]: [unknown]) =>
        typeof sql === 'string' && sql.includes('force_unlock_workers')
    );
    expect(unlockCalls).toHaveLength(0);
  });

  it('releases claims held for a failed-claim unlock on close()', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);
      const options = vi.mocked(run).mock.calls[0]?.[0];
      const claimGate = options?.forbiddenFlags;
      if (typeof claimGate !== 'function') {
        throw new Error('Expected a forbiddenFlags function');
      }

      let unlockCalls = 0;
      pool.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('force_unlock_workers')) {
          unlockCalls++;
          throw Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          });
        }
        return { rows: [{ exists: false }] };
      });

      options?.events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim-d' } as any,
        error: new Error('Connection terminated unexpectedly'),
      });
      let released = false;
      void Promise.resolve(claimGate()).then(() => {
        released = true;
      });

      await vi.advanceTimersByTimeAsync(20);
      expect(unlockCalls).toBe(1);
      expect(released).toBe(false);

      await queue.close();
      expect(released).toBe(true);
      expect(unlockCalls).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not unlock or hold claims after a claim that never reached the database', async () => {
    const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
    await startQueue(queue);
    const options = vi.mocked(run).mock.calls[0]?.[0];
    const claimGate = options?.forbiddenFlags;
    if (typeof claimGate !== 'function') {
      throw new Error('Expected a forbiddenFlags function');
    }

    for (const error of [
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
      }),
      Object.assign(new Error('the database system is starting up'), {
        code: '57P03',
      }),
      new Error('timeout exceeded when trying to connect'),
    ]) {
      options?.events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim-unsent' } as any,
        error,
      });
      expect(claimGate()).toBeNull();
    }
    const unlockCalls = pool.query.mock.calls.filter(
      ([sql]: [unknown]) =>
        typeof sql === 'string' && sql.includes('force_unlock_workers')
    );
    expect(unlockCalls).toHaveLength(0);
  });

  it('releases claims held for a failed-claim unlock when Graphile Worker shuts the pool down', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);
      const options = vi.mocked(run).mock.calls[0]?.[0];
      const events = options?.events;
      const claimGate = options?.forbiddenFlags;
      if (typeof claimGate !== 'function') {
        throw new Error('Expected a forbiddenFlags function');
      }

      let unlockCalls = 0;
      pool.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('force_unlock_workers')) {
          unlockCalls++;
          throw Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          });
        }
        return { rows: [{ exists: false }] };
      });

      events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim-e' } as any,
        error: new Error('Connection terminated unexpectedly'),
      });
      let released = false;
      void Promise.resolve(claimGate()).then(() => {
        released = true;
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(unlockCalls).toBe(1);
      expect(released).toBe(false);

      // What Graphile Worker emits when its SIGTERM handler shuts the pool
      // down, without `close()`.
      events?.emit('pool:gracefulShutdown', {
        pool: {} as any,
        workerPool: {} as any,
        message: 'Graceful worker shutdown due to SIGTERM',
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(released).toBe(true);
      expect(unlockCalls).toBe(1);

      // The pool is shutting down: later failed claims hold nothing.
      events?.emit('worker:getJob:error', {
        worker: { workerId: 'worker-claim-f' } as any,
        error: new Error('Connection terminated unexpectedly'),
      });
      expect(claimGate()).toBeNull();
      await queue.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not immediately unlock a lost worker after a permanent statement error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const queue = buildQueue({ connectionString: 'postgres://test' }, pool);
      await startQueue(queue);
      const events = vi.mocked(run).mock.calls[0]?.[0]?.events;

      events?.emit('worker:fatalError', {
        worker: {
          workerId: 'worker-poison',
          getActiveJob: () => ({ id: '44' }),
        } as any,
        error: Object.assign(
          new Error('invalid byte sequence for encoding "UTF8": 0x00'),
          { code: '22021' }
        ),
        jobError: new Error('bad\0msg'),
      });

      const unlockCalls = pool.query.mock.calls.filter(
        ([sql]: [unknown]) =>
          typeof sql === 'string' && sql.includes('force_unlock_workers')
      );
      expect(unlockCalls).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('retries takeWake only on pre-send connection loss, and always retries lease release fenced on workerId', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // takeWake checks a client out first: a failure there sent nothing.
    let connectCalls = 0;
    let failConnectTimes = 0;
    const unreachable = () =>
      Object.assign(new Error('connect EHOSTUNREACH'), {
        code: 'EHOSTUNREACH',
      });
    pool.connect = vi.fn(async () => {
      connectCalls++;
      if (connectCalls <= failConnectTimes) throw unreachable();
      return { query: pool.query, release: () => {} };
    });
    try {
      const queue = buildQueue(
        { connectionString: 'postgres://test', jobLockStaleSeconds: 0 },
        pool
      );
      queue.registerHandler('__wkf_workflow_', async () =>
        Response.json({ ok: true })
      );
      await startQueue(queue);

      let takeWakeCalls = 0;
      let releaseCalls = 0;
      let releaseParams: unknown[] | undefined;
      let takeWakeError: Error = unreachable();
      let failTakeWakeTimes = 0;
      failConnectTimes = 2;
      let failReleaseTimes = 1;

      const handleLeaseQuery = async (sql: string, params?: unknown[]) => {
        if (
          sql.includes('INSERT INTO "workflow"."workflow_run_delivery_leases"')
        ) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        if (sql.includes('SET wake = NULL')) {
          takeWakeCalls++;
          if (takeWakeCalls <= failTakeWakeTimes) throw takeWakeError;
          return { rows: [], rowCount: 0 };
        }
        if (
          sql.includes('DELETE FROM "workflow"."workflow_run_delivery_leases"')
        ) {
          releaseCalls++;
          releaseParams = params;
          if (releaseCalls <= failReleaseTimes) {
            throw Object.assign(new Error('terminating connection'), {
              code: '57P01',
            });
          }
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        return { rows: [{ exists: false }], rowCount: 0 };
      };
      pool.query.mockImplementation(async (sql: string, params?: unknown[]) =>
        typeof sql === 'string'
          ? handleLeaseQuery(sql, params)
          : { rows: [], rowCount: 0 }
      );

      // EHOSTUNREACH while connecting for takeWake sent nothing: retried, and
      // the delivery completes cleanly.
      const run1 = getTaskHandler('workflow_flows')(
        buildMessageData('__wkf_workflow_test', {
          runId: 'wrun_retry_wake',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        }),
        {
          abortSignal: new AbortController().signal,
          job: {
            id: '101',
            attempts: 1,
            locked_by: 'worker-fence-1',
            task_identifier: 'workflow_flows',
          },
        }
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(run1).resolves.toBeUndefined();
      expect(connectCalls).toBe(3);
      expect(takeWakeCalls).toBe(1);
      expect(releaseCalls).toBe(2);
      expect(releaseParams).toEqual([
        'wrun_retry_wake',
        '101',
        'worker-fence-1',
      ]);

      // The same error on an open connection may follow a commit that cleared
      // the wake: takeWake is not retried, but the release still is before
      // the delivery fails.
      takeWakeCalls = 0;
      releaseCalls = 0;
      connectCalls = 0;
      failConnectTimes = 0;
      takeWakeError = Object.assign(new Error('read EHOSTUNREACH'), {
        code: 'EHOSTUNREACH',
      });
      failTakeWakeTimes = 1;
      failReleaseTimes = 1;

      const run2 = getTaskHandler('workflow_flows')(
        buildMessageData('__wkf_workflow_test', {
          runId: 'wrun_ambiguous_wake',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        }),
        {
          abortSignal: new AbortController().signal,
          job: {
            id: '102',
            attempts: 1,
            locked_by: 'worker-fence-2',
            task_identifier: 'workflow_flows',
          },
        }
      );
      const settled = expect(run2).rejects.toThrow('read EHOSTUNREACH');
      await vi.advanceTimersByTimeAsync(1_000);
      await settled;
      expect(takeWakeCalls).toBe(1);
      expect(releaseCalls).toBe(2);
      expect(releaseParams).toEqual([
        'wrun_ambiguous_wake',
        '102',
        'worker-fence-2',
      ]);
    } finally {
      delete pool.connect;
      warn.mockRestore();
    }
  });
});

function buildQueue(
  config: Parameters<typeof createQueue>[0],
  pgPool: Parameters<typeof createQueue>[1],
  internal?: Parameters<typeof createQueue>[2]
) {
  const queue = createQueue(config, pgPool, internal);
  createdQueues.push(queue);
  return queue;
}

function buildMessageData(
  queueName: string,
  payload: QueuePayload,
  opts?: {
    attempt?: number;
    headers?: Record<string, string>;
    idempotencyKey?: string;
    jobKey?: string;
    messageId?: MessageId;
    createdAt?: string;
    route?: string;
    /** A job enqueued before the prefix was stored. */
    legacy?: boolean;
  }
) {
  const { id, prefix } = parseQueueName(queueName as ValidQueueName);

  return MessageData.encode({
    id,
    ...(opts?.legacy ? {} : { prefix }),
    ...(opts?.route ? { route: opts.route } : {}),
    data: transport.serialize(payload),
    attempt: opts?.attempt ?? 1,
    headers: opts?.headers,
    idempotencyKey: opts?.idempotencyKey,
    ...(opts?.jobKey ? { jobKey: opts.jobKey } : {}),
    messageId: opts?.messageId ?? MessageId.parse('msg_01ABC'),
    ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
  });
}

/**
 * Start the queue and wait for its Graphile runner. `start()` can resolve
 * before the runner starts: when its probe of a loopback executor times out
 * (an event loop stalled past the probe's timeout on a loaded machine), it
 * defers the runner's start until the executor answers.
 */
async function startQueue(queue: ReturnType<typeof createQueue>) {
  await queue.start();
  // The deferred start re-probes every 50ms with a 200ms socket timeout, on
  // the same loaded machine that made `start()` return early: give it far
  // more than `vi.waitFor`'s 1s default.
  await vi.waitFor(() => expect(run).toHaveBeenCalled(), { timeout: 10_000 });
}

function getTaskHandler(name: 'workflow_flows') {
  const taskList = vi.mocked(run).mock.calls[0]?.[0]?.taskList;
  const task = taskList?.[name];
  expect(task).toBeTypeOf('function');
  return task as (payload: unknown, helpers: unknown) => Promise<void>;
}

async function startWorkflowHttpServer(
  requests: Array<{
    method: string | undefined;
    url: string | undefined;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }>,
  port = 0,
  path = '/.well-known/workflow/v1/flow',
  beforeResponse?: () => Promise<void>,
  responseBody: unknown = { ok: true }
) {
  const server = createServer(async (req, res) => {
    const body = await new Promise<string>((resolve, reject) => {
      let chunks = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        chunks += chunk;
      });
      req.on('end', () => resolve(chunks));
      req.on('error', reject);
    });

    const request = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    };
    requests.push(request);

    if (req.method === 'POST' && req.url === path) {
      if (beforeResponse) await beforeResponse();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(responseBody));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });

  createdServers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine test server address');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function startHangingWorkflowHttpServer(stage: 'headers' | 'body') {
  let resolveRequestReceived!: () => void;
  const requestReceived = new Promise<void>((resolve) => {
    resolveRequestReceived = resolve;
  });
  const server = createServer((req, res) => {
    req.resume();
    resolveRequestReceived();

    if (stage === 'body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"ok":');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });

  createdServers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to determine test server address');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requestReceived,
  };
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs = 250
): Promise<T | { status: 'pending' }> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<{ status: 'pending' }>((resolve) => {
        timeout = setTimeout(() => resolve({ status: 'pending' }), timeoutMs);
        timeout.unref();
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function getUnusedLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });

  if (!address || typeof address === 'string') {
    throw new Error('Failed to reserve a loopback port');
  }

  return address.port;
}

// Known gap, see `createTaskHandler`: a reschedule starts `attempt` over.
it.todo(
  'keeps attempt across a { timeoutSeconds: 0 } handoff of a spec 9 orchestrator message'
);
