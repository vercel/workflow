import { context, trace as otelTrace, propagation } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  DeliveryStalledError,
  ThrottleError,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const { mockGetDeadline } = vi.hoisted(() => ({
  mockGetDeadline: vi.fn<() => Promise<Date | undefined>>(),
}));
vi.mock('./get-deadline.js', () => ({ getDeadline: mockGetDeadline }));

const {
  mockSend,
  mockSendBatch,
  MockConcurrencyCoalescedPendingError,
  MockConsumerDiscoveryError,
  MockQueueClient,
  mockHandleCallback,
} = vi.hoisted(() => {
  class MockConcurrencyCoalescedPendingError extends Error {
    constructor(readonly coalescedCount: number) {
      super('coalesced');
      this.name = 'ConcurrencyCoalescedPendingError';
    }
  }
  class MockConsumerDiscoveryError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ConsumerDiscoveryError';
    }
  }

  const mockSend = vi.fn();
  const mockSendBatch = vi.fn();
  const mockHandleCallback = vi.fn();
  // Must be a `function` (not an arrow): queue.ts calls `new QueueClient(...)`,
  // and an arrow function cannot be used as a constructor.
  // biome-ignore lint/complexity/useArrowFunction: needs to be newable
  const MockQueueClient = vi.fn().mockImplementation(function () {
    return {
      send: mockSend,
      sendBatch: mockSendBatch,
      handleCallback: mockHandleCallback,
    };
  });

  return {
    mockSend,
    mockSendBatch,
    MockConcurrencyCoalescedPendingError,
    MockConsumerDiscoveryError,
    MockQueueClient,
    mockHandleCallback,
  };
});

vi.mock('@vercel/queue', () => ({
  ConcurrencyCoalescedPendingError: MockConcurrencyCoalescedPendingError,
  QueueClient: MockQueueClient,
  ConsumerDiscoveryError: MockConsumerDiscoveryError,
}));

vi.mock('./utils.js', () => ({
  getHttpUrl: vi
    .fn()
    .mockReturnValue({ baseUrl: 'http://localhost:3000', usingProxy: false }),
  getHeaders: vi.fn().mockReturnValue(new Map()),
}));

import {
  DEFAULT_DELIVERY_WATCHDOG_MS,
  DeliveryWatch,
  enclosingDeliveryGuard,
  MAX_DELIVERY_WATCH_TIMER_MS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
} from '@workflow/world';
import { missingDeploymentIdMessage } from './deployment-id.js';
import {
  createQueue,
  DEFAULT_MESSAGE_RETENTION_SECONDS,
  isLastCoalescedRerun,
  LAST_GASP_AFTER_DEADLINE_SECONDS,
  LAST_GASP_BEFORE_DEADLINE_MS,
  logHandoffOutcome,
  MAX_COALESCED_RERUNS,
  MAX_REDELIVERY_DELAY_SECONDS,
  ORCHESTRATOR_ROTATION_DELAY_SECONDS,
  ORCHESTRATOR_ROTATION_EXPIRY_MARGIN_SECONDS,
  ORCHESTRATOR_ROTATION_HANDOFF_MARGIN,
  orchestratorMessageRotation,
  QUEUE_MAX_HANDOFFS_PER_MESSAGE,
  recordStepExecution,
  resolveMessageLifetime,
  SETTLEMENT_GUARD_MARGIN_MS,
  STALLED_DELIVERY_REDELIVERY_SECONDS,
} from './queue.js';
import { getHttpUrl } from './utils.js';

describe('createQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('classifies only consumer discovery failures as unavailable deployments', () => {
    const queue = createQueue();

    expect(
      queue.isDeploymentUnavailableError?.(
        new MockConsumerDiscoveryError('deployment not found')
      )
    ).toBe(true);
    expect(
      queue.isDeploymentUnavailableError?.(new Error('transient send failure'))
    ).toBe(false);
  });

  describe('proxy region header', () => {
    it('sends x-vercel-queue-region when using the api.vercel.com proxy', async () => {
      // `./utils.js` is module-mocked with `usingProxy: false`; flip it to
      // proxy mode for this construction.
      vi.mocked(getHttpUrl).mockReturnValueOnce({
        baseUrl: 'https://api.vercel.com/v1/workflow',
        usingProxy: true,
      });
      mockSend.mockResolvedValue({ messageId: 'msg-123' });
      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';
      try {
        const queue = createQueue({
          token: 'test-token',
          projectConfig: { projectId: 'prj_123', teamId: 'team_456' },
        });
        await queue.queue('__wkf_workflow_test', { runId: 'run-123' });
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const ctorArg = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
        headers?: Record<string, string>;
      };
      expect(ctorArg.headers?.['x-vercel-queue-region']).toBe(ctorArg.region);
      expect(ctorArg.headers?.['x-vercel-queue-region']).toBeDefined();
    });

    it('does not send x-vercel-queue-region on the direct (non-proxy) path', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });
      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';
      try {
        const queue = createQueue();
        await queue.queue('__wkf_workflow_test', { runId: 'run-123' });
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const ctorArg = ctorCalls[ctorCalls.length - 1][0] as {
        headers?: Record<string, string>;
      };
      // Direct sends dial `<region>.vercel-queue.com` via the SDK's own
      // base-URL resolution; the header is proxy-only.
      expect(ctorArg.headers?.['x-vercel-queue-region']).toBeUndefined();
    });
  });

  describe('queue()', () => {
    it('should send message with payload and queueName', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await queue.queue('__wkf_workflow_test', { runId: 'run-123' });

        expect(mockSend).toHaveBeenCalledTimes(1);
        // send(topicName, wrapper, options) — CborTransport encodes
        // inside serialize(), but the mock bypasses the transport.
        const wrapper = mockSend.mock.calls[0][1];

        expect(wrapper.payload).toEqual({ runId: 'run-123' });
        expect(wrapper.queueName).toBe('__wkf_workflow_test');
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('should throw when no deploymentId and VERCEL_DEPLOYMENT_ID is not set', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      delete process.env.VERCEL_DEPLOYMENT_ID;

      try {
        const queue = createQueue();
        await expect(
          queue.queue('__wkf_workflow_test', { runId: 'run-123' })
        ).rejects.toThrow(
          missingDeploymentIdMessage('Enqueuing a workflow message')
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        }
      }
    });

    it('should throw an actionable error from getDeploymentId, which start() calls before writing any state', async () => {
      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      delete process.env.VERCEL_DEPLOYMENT_ID;

      try {
        await expect(createQueue().getDeploymentId()).rejects.toThrow(
          missingDeploymentIdMessage('Starting a workflow run')
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        }
      }
    });

    it('should not throw when deploymentId is provided in options', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      delete process.env.VERCEL_DEPLOYMENT_ID;

      try {
        const queue = createQueue();
        await expect(
          queue.queue(
            '__wkf_workflow_test',
            { runId: 'run-123' },
            { deploymentId: 'dpl_123' }
          )
        ).resolves.toEqual({ messageId: 'msg-123' });

        expect(MockQueueClient).toHaveBeenCalledWith(
          expect.objectContaining({ deploymentId: 'dpl_123' })
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        }
      }
    });

    it('should not throw when VERCEL_DEPLOYMENT_ID is set', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_env_123';

      try {
        const queue = createQueue();
        await expect(
          queue.queue('__wkf_workflow_test', { runId: 'run-123' })
        ).resolves.toEqual({ messageId: 'msg-123' });

        expect(MockQueueClient).toHaveBeenCalledWith(
          expect.objectContaining({ deploymentId: 'dpl_env_123' })
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('returns the message id for a repeated idempotency key', async () => {
      // Repeated keys are accepted and deduplicated after the send, so the
      // caller sees an ordinary message id rather than a conflict.
      mockSend.mockResolvedValue({ messageId: 'msg-456' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        const result = await queue.queue(
          '__wkf_workflow_test',
          { runId: 'run-123' },
          { idempotencyKey: 'my-key' }
        );

        expect(result.messageId).toBe('msg-456');
        expect(mockSend).toHaveBeenCalledWith(
          expect.any(String),
          expect.anything(),
          expect.objectContaining({ idempotencyKey: 'my-key' })
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('should auto-inject x-vercel-workflow-run-id header for workflow payloads', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await queue.queue('__wkf_workflow_test', { runId: 'wrun_abc123' });

        expect(mockSend).toHaveBeenCalledTimes(1);
        // send(topicName, payload, options)
        const sendOpts = mockSend.mock.calls[0][2];
        expect(sendOpts).toEqual(
          expect.objectContaining({
            headers: expect.objectContaining({
              'x-vercel-workflow-run-id': 'wrun_abc123',
            }),
          })
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('should auto-inject run and step headers for inline step payloads', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await queue.queue('__wkf_workflow_test', {
          runId: 'wrun_abc123',
          stepId: 'step_xyz789',
          stepName: 'myStep',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        // send(topicName, payload, options)
        const sendOpts = mockSend.mock.calls[0][2];
        expect(sendOpts).toEqual(
          expect.objectContaining({
            headers: expect.objectContaining({
              'x-vercel-workflow-run-id': 'wrun_abc123',
              'x-vercel-workflow-step-id': 'step_xyz789',
            }),
          })
        );
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('should not inject workflow headers for health check payloads', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await queue.queue('__wkf_workflow_health_check', {
          __healthCheck: true as const,
          correlationId: 'corr_123',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        // send(topicName, payload, options)
        const sendOpts = mockSend.mock.calls[0][2];
        expect(sendOpts.headers).toEqual({});
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('should allow caller headers to override auto-injected headers', async () => {
      mockSend.mockResolvedValue({ messageId: 'msg-123' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await queue.queue(
          '__wkf_workflow_test',
          { runId: 'wrun_abc123' },
          {
            headers: {
              'x-vercel-workflow-run-id': 'wrun_override',
              'x-custom-header': 'custom-value',
            },
          }
        );

        expect(mockSend).toHaveBeenCalledTimes(1);
        // send(topicName, payload, options)
        const sendOpts = mockSend.mock.calls[0][2];
        expect(sendOpts.headers).toEqual({
          'x-vercel-workflow-run-id': 'wrun_override',
          'x-custom-header': 'custom-value',
        });
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('should rethrow non-idempotency errors', async () => {
      mockSend.mockRejectedValue(new Error('Some other error'));

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await expect(
          queue.queue('__wkf_workflow_test', { runId: 'run-123' })
        ).rejects.toThrow('Some other error');
        expect(mockSend).toHaveBeenCalledTimes(1);
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    // A start() send that fails on a closed pooled socket never reaches the
    // queue, while its run_created has committed: without a re-send the run
    // exists and never runs.
    it('re-sends a send that failed on a closed socket', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockSend
        .mockRejectedValueOnce(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('other side closed'), {
              code: 'UND_ERR_SOCKET',
            }),
          })
        )
        .mockResolvedValueOnce({ messageId: 'msg-retried' });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        const result = await queue.queue('__wkf_workflow_test', {
          runId: 'wrun_retried',
        });

        expect(result.messageId).toBe('msg-retried');
        expect(mockSend).toHaveBeenCalledTimes(2);
        // The re-send is the same message.
        expect(mockSend.mock.calls[1]).toEqual(mockSend.mock.calls[0]);
        expect(String(warn.mock.calls[0]?.[0])).toContain('wrun_retried');
      } finally {
        warn.mockRestore();
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it.each([
      [
        'a 429 that asks for a longer wait',
        Object.assign(new Error('Too many requests'), {
          name: 'TooManyRequestsError',
          retryAfter: 30,
        }),
      ],
      [
        'a 503 for a project without a consumer registry',
        Object.assign(new Error('Consumer registry not configured'), {
          name: 'ConsumerRegistryNotConfiguredError',
        }),
      ],
    ])('sends once after %s', async (_, error) => {
      mockSend.mockRejectedValueOnce(error);

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        await expect(
          queue.queue('__wkf_workflow_test', { runId: 'wrun_once' })
        ).rejects.toBe(error);
        expect(mockSend).toHaveBeenCalledTimes(1);
      } finally {
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('re-sends a held send with its hold', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockSend
        .mockRejectedValueOnce(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('other side closed'), {
              code: 'UND_ERR_SOCKET',
            }),
          })
        )
        .mockResolvedValueOnce({
          messageId: 'msg-held',
          experimental_notHeld: { reason: 'no_capacity' },
        });

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        const result = await queue.queue(
          '__wkf_workflow_test',
          { runId: 'wrun_held' },
          { deploymentId: 'dpl_test', experimental_hold: true }
        );

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(mockSend.mock.calls[1]?.[2]).toEqual(
          mockSend.mock.calls[0]?.[2]
        );
        expect(mockSend.mock.calls[1]?.[2]).toHaveProperty('experimental_hold');
        expect(result.experimental_hold).toEqual({
          status: 'not_held',
          reason: 'no_capacity',
        });
      } finally {
        warn.mockRestore();
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });

    it('re-sends a batch whose request failed on a reset connection', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockSendBatch
        .mockRejectedValueOnce(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('read ECONNRESET'), {
              code: 'ECONNRESET',
            }),
          })
        )
        .mockResolvedValueOnce([{ status: 'sent', messageId: 'msg-1' }]);

      const originalEnv = process.env.VERCEL_DEPLOYMENT_ID;
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';

      try {
        const queue = createQueue();
        assert(queue.queueBatch);
        const results = await queue.queueBatch('__wkf_workflow_test', [
          {
            message: { runId: 'wrun_batch', stepId: 'step-0', stepName: 's' },
            opts: { idempotencyKey: 'key-0' },
          },
        ]);

        expect(mockSendBatch).toHaveBeenCalledTimes(2);
        expect(results).toHaveLength(1);
      } finally {
        warn.mockRestore();
        if (originalEnv !== undefined) {
          process.env.VERCEL_DEPLOYMENT_ID = originalEnv;
        } else {
          delete process.env.VERCEL_DEPLOYMENT_ID;
        }
      }
    });
  });

  describe('shared flow topic, spec 9 orchestrator keyed by run', () => {
    beforeEach(() => {
      vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test');
      mockSend.mockResolvedValue({ messageId: 'msg-123' });
      mockSendBatch.mockResolvedValue([]);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const sent = (call: number) => ({
      topic: mockSend.mock.calls[call][0] as string,
      wrapper: mockSend.mock.calls[call][1] as { queueName: string },
      options: mockSend.mock.calls[call][2] as Record<string, unknown>,
    });

    it('keys a spec 9 orchestrator message by run on the shared flow topic', async () => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        runId: 'wrun_abc',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      });

      expect(sent(0).topic).toBe('__wkf_workflow_test');
      expect(sent(0).options.experimental_concurrencyKey).toBe('wrun_abc');
      expect(sent(0).wrapper.queueName).toBe('__wkf_workflow_test');
    });

    it('keys a final wait timer, and sends an intermediate hop of a long wait unkeyed', async () => {
      const queue = createQueue();
      await queue.queue(
        '__wkf_workflow_test',
        {
          runId: 'wrun_abc',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          waitContinuation: { correlationId: 'wait_1', attempt: 0 },
        },
        { delaySeconds: 60 }
      );
      await queue.queue(
        '__wkf_workflow_test',
        {
          runId: 'wrun_abc',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          waitContinuation: {
            correlationId: 'wait_1',
            attempt: 0,
            resumeAtMs: Date.now() + 30 * 3_600_000,
          },
        },
        { delaySeconds: 60 }
      );

      expect(sent(0).options.experimental_concurrencyKey).toBe('wrun_abc');
      // A coalesced hop is never delivered, and the holder's re-run, which
      // finds the wait not yet due, would not send the next one.
      expect(sent(1).topic).toBe('__wkf_workflow_test');
      expect(sent(1).options).not.toHaveProperty('experimental_concurrencyKey');
    });

    it('sends a spec 9 step message unkeyed on the same topic', async () => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        runId: 'wrun_abc',
        stepId: 'step_one',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      });

      expect(sent(0).topic).toBe('__wkf_workflow_test');
      expect(sent(0).options).not.toHaveProperty('experimental_concurrencyKey');
    });

    it.each([
      [
        'runInput',
        {
          runInput: {
            input: [],
            deploymentId: 'dpl_test',
            workflowName: 'test',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          },
        },
      ],
      ['runSpecVersion', { runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR }],
    ])('reads the run spec version from %s', async (_name, extra) => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        runId: 'wrun_abc',
        ...extra,
      } as never);
      expect(sent(0).options.experimental_concurrencyKey).toBe('wrun_abc');
    });

    it('leaves spec 8 and unstamped messages on the shared topic, unkeyed', async () => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        runId: 'wrun_abc',
        runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
      });
      await queue.queue('__wkf_workflow_test', { runId: 'wrun_abc' });
      // A transport option is not a spec stamp: the handler decides from the
      // payload alone, and the send must agree with it.
      await queue.queue(
        '__wkf_workflow_test',
        { runId: 'wrun_abc' },
        { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR }
      );

      for (const call of [0, 1, 2]) {
        expect(sent(call).topic).toBe('__wkf_workflow_test');
        expect(sent(call).options).not.toHaveProperty(
          'experimental_concurrencyKey'
        );
      }
    });

    it('keeps the queue namespace', async () => {
      const queue = createQueue();
      await queue.queue('__eve_wkf_workflow_test', {
        runId: 'wrun_abc',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      });
      expect(sent(0).topic).toBe('__eve_wkf_workflow_test');
      expect(sent(0).options.experimental_concurrencyKey).toBe('wrun_abc');
    });

    it('batches a spec 9 fan-out into one request on the shared topic', async () => {
      mockSendBatch.mockResolvedValue([
        { status: 'sent', messageId: 'msg-1' },
        { status: 'sent', messageId: 'msg-2' },
        { status: 'sent', messageId: 'msg-3' },
      ]);
      const queue = createQueue();
      await queue.queueBatch!('__wkf_workflow_test', [
        {
          message: {
            runId: 'wrun_abc',
            stepId: 'step_one',
            runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          },
        },
        {
          message: {
            runId: 'wrun_abc',
            stepId: 'step_two',
            runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          },
        },
        {
          message: {
            runId: 'wrun_abc',
            runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          },
        },
      ]);

      expect(mockSendBatch).toHaveBeenCalledTimes(1);
      const [topic, messages] = mockSendBatch.mock.calls[0];
      expect(topic).toBe('__wkf_workflow_test');
      expect(
        messages.map(
          (m: { experimental_concurrencyKey?: string }) =>
            m.experimental_concurrencyKey
        )
      ).toEqual([undefined, undefined, 'wrun_abc']);
    });

    it('never keys health checks', async () => {
      const queue = createQueue();
      await queue.queue(
        '__wkf_workflow_health_check',
        {
          __healthCheck: true as const,
          correlationId: 'probe_1',
          runId: 'wrun_abc',
        },
        { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR }
      );
      expect(sent(0).topic).toBe('__wkf_workflow_health_check');
      expect(sent(0).options).not.toHaveProperty('experimental_concurrencyKey');
    });

    // The removed opt-in moved flow messages to per-run topics and sent spec 9
    // messages unkeyed. Setting it changes nothing now.
    it('ignores a leftover WORKFLOW_SEQUENTIAL_REPLAYS=1', async () => {
      vi.stubEnv('WORKFLOW_SEQUENTIAL_REPLAYS', '1');
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        runId: 'wrun_abc',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      });
      await queue.queue('__wkf_workflow_test', {
        runId: 'wrun_abc',
        stepId: 'step_one',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      });
      await queue.queue('__wkf_workflow_test', { runId: 'wrun_spec8' });

      for (const call of [0, 1, 2]) {
        expect(sent(call).topic).toBe('__wkf_workflow_test');
      }
      expect(sent(0).options).toMatchObject({
        experimental_concurrencyKey: 'wrun_abc',
      });
      for (const call of [1, 2]) {
        expect(sent(call).options).not.toHaveProperty(
          'experimental_concurrencyKey'
        );
      }
    });
  });

  describe('message keys and lifetime', () => {
    beforeEach(() => {
      vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test');
      mockSend.mockResolvedValue({ messageId: 'msg-123' });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('sends a wake with no idempotency key and no retention', async () => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId: 'wrun_abc' });
      const sendOpts = mockSend.mock.calls[0][2];
      expect(sendOpts.idempotencyKey).toBeUndefined();
      expect(sendOpts).not.toHaveProperty('retentionSeconds');
      expect(sendOpts).not.toHaveProperty('delaySeconds');
    });

    it('sends a step message with its stable key and retention', async () => {
      const queue = createQueue();
      const retentionSeconds = 3 * 24 * 60 * 60;
      await queue.queue(
        '__wkf_workflow_test',
        { runId: 'wrun_abc', stepId: 'step_1', stepName: 'add' },
        { idempotencyKey: 'step_1', retentionSeconds }
      );
      const [topic, , sendOpts] = mockSend.mock.calls[0];
      expect(topic).toBe('__wkf_workflow_test');
      expect(sendOpts).toMatchObject({
        idempotencyKey: 'step_1',
        retentionSeconds,
      });
    });

    it('sends the same key for every send of one step, so a re-enqueue dedupes', async () => {
      const queue = createQueue();
      const payload = { runId: 'wrun_abc', stepId: 'step_1', stepName: 'add' };
      await queue.queue('__wkf_workflow_test', payload, {
        idempotencyKey: 'step_1',
      });
      await queue.queue('__wkf_workflow_test', payload, {
        idempotencyKey: 'step_1',
      });
      expect(mockSend.mock.calls[0][0]).toBe(mockSend.mock.calls[1][0]);
      expect(mockSend.mock.calls[0][2].idempotencyKey).toBe(
        mockSend.mock.calls[1][2].idempotencyKey
      );
    });
  });

  describe('resolveMessageLifetime', () => {
    const SEVEN_DAYS = 7 * 24 * 60 * 60;
    const DEFAULT_MAX_DELAY = resolveMessageLifetime({
      delaySeconds: Number.MAX_SAFE_INTEGER,
    }).delaySeconds as number;

    it('sends neither field when the caller sets neither', () => {
      expect(resolveMessageLifetime()).toEqual({});
      expect(resolveMessageLifetime({ delaySeconds: 0 })).toEqual({});
    });

    it('keeps a timer inside the default retention when no retention is set', () => {
      expect(DEFAULT_MAX_DELAY).toBeLessThan(24 * 60 * 60);
      expect(resolveMessageLifetime({ delaySeconds: 300 })).toEqual({
        delaySeconds: 300,
      });
      expect(
        resolveMessageLifetime({ delaySeconds: DEFAULT_MAX_DELAY + 1 })
      ).toEqual({ delaySeconds: DEFAULT_MAX_DELAY });
    });

    it('caps retention at the queue maximum and floors it at the minimum', () => {
      expect(
        resolveMessageLifetime({ retentionSeconds: SEVEN_DAYS * 2 })
      ).toEqual({ retentionSeconds: SEVEN_DAYS });
      expect(resolveMessageLifetime({ retentionSeconds: 1 })).toEqual({
        retentionSeconds: 60,
      });
      expect(resolveMessageLifetime({ retentionSeconds: 90.2 })).toEqual({
        retentionSeconds: 91,
      });
    });

    it('lets a delayed message with retention use the retention, keeping the delay below it', () => {
      const lifetime = resolveMessageLifetime({
        retentionSeconds: SEVEN_DAYS,
        delaySeconds: SEVEN_DAYS,
      });
      expect(lifetime.retentionSeconds).toBe(SEVEN_DAYS);
      expect(lifetime.delaySeconds).toBeGreaterThan(DEFAULT_MAX_DELAY);
      expect(lifetime.delaySeconds).toBeLessThan(SEVEN_DAYS);
    });
  });

  describe('createQueueHandler()', () => {
    const setupHandler = ({ timeoutSeconds }: { timeoutSeconds: number }) => {
      let capturedHandler: (
        message: unknown,
        metadata: unknown
      ) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        capturedHandler = handler;
        return async () => new Response('ok');
      });

      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async () => ({
        timeoutSeconds,
      }));

      return capturedHandler!;
    };

    it('should call handleCallback without topic pattern', () => {
      mockHandleCallback.mockReturnValue(async () => new Response('ok'));

      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async () => undefined);

      expect(mockHandleCallback).toHaveBeenCalledTimes(1);
      expect(mockHandleCallback).toHaveBeenCalledWith(expect.any(Function), {
        experimental_maxCoalescedReruns: expect.any(Number),
        retry: expect.any(Function),
      });
    });

    it('should pass handler rejections to QueueClient', async () => {
      let capturedHandler: (
        message: unknown,
        metadata: unknown
      ) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        capturedHandler = handler;
        return async () => new Response('ok');
      });
      const handlerError = new Error('retry delivery');

      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async () => {
        throw handlerError;
      });

      assert(capturedHandler);
      await expect(
        capturedHandler(
          {
            payload: { runId: 'run-123' },
            queueName: '__wkf_workflow_test',
          },
          { messageId: 'msg-123', deliveryCount: 1 }
        )
      ).rejects.toBe(handlerError);
    });

    it('should ask VQS to retry handler errors with bounded backoff', () => {
      mockHandleCallback.mockReturnValue(async () => new Response('ok'));
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      try {
        const queue = createQueue();
        queue.createQueueHandler('__wkf_workflow_', async () => undefined);

        const options = mockHandleCallback.mock.calls[0][1];
        const handlerError = new Error('workflow server unavailable');
        expect(
          options.retry(handlerError, {
            messageId: 'msg-123',
            deliveryCount: 1,
          })
        ).toEqual({ afterSeconds: 1 });
        expect(consoleErrorSpy).toHaveBeenLastCalledWith(
          '[workflow] Queue handler failed for message "msg-123" on delivery attempt 1; retrying in 1s:',
          handlerError
        );
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 2,
          })
        ).toEqual({ afterSeconds: 2 });
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 4,
          })
        ).toEqual({ afterSeconds: 8 });
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 8,
          })
        ).toEqual({ afterSeconds: 128 });
        // Ramps toward the 900s ceiling (VQS clamps each redelivery to its
        // 900s SQS limit) so a sustained outage spans most of the 24h window.
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 11,
          })
        ).toEqual({ afterSeconds: 900 });
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 20,
          })
        ).toEqual({ afterSeconds: 900 });

        randomSpy.mockReturnValue(0.999);
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 4,
          })
        ).toEqual({ afterSeconds: 6 });
        expect(
          options.retry(new Error('workflow server unavailable'), {
            messageId: 'msg-123',
            deliveryCount: 8,
          })
        ).toEqual({ afterSeconds: 96 });

        // A server-directed lower bound wins over both the ordinary 1s first
        // retry and downward jitter. These are the typed errors produced by
        // HTTP and WS response mapping before they reach this final boundary.
        for (const error of [
          new ThrottleError('slow down', { retryAfter: 120 }),
          new TooEarlyError('not yet', { retryAfter: 120 }),
          new WorkflowWorldError('transport busy', {
            code: 'TRANSPORT',
            retryAfter: 120,
          }),
        ]) {
          expect(
            options.retry(error, {
              messageId: 'msg-123',
              deliveryCount: 1,
            })
          ).toEqual({ afterSeconds: 120 });
        }
        // The existing exponential policy still wins when it is longer.
        expect(
          options.retry(new ThrottleError('slow down', { retryAfter: 120 }), {
            messageId: 'msg-123',
            deliveryCount: 9,
          })
        ).toEqual({ afterSeconds: 192 });

        // Constructor identity is not reliable across VM/bundler realms. The
        // final boundary deliberately recognizes a usable numeric field.
        expect(
          options.retry(
            { name: 'ThrottleError', retryAfter: 120.1 },
            { messageId: 'msg-123', deliveryCount: 1 }
          )
        ).toEqual({ afterSeconds: 121 });
        expect(
          options.retry(
            { name: 'ThrottleError', retryAfter: Number.NaN },
            { messageId: 'msg-123', deliveryCount: 1 }
          )
        ).toEqual({ afterSeconds: 1 });
        expect(
          options.retry(
            { name: 'ThrottleError', retryAfter: 1_200 },
            { messageId: 'msg-123', deliveryCount: 1 }
          )
        ).toEqual({ afterSeconds: 900 });
      } finally {
        randomSpy.mockRestore();
        consoleErrorSpy.mockRestore();
      }
    });

    // A single-orchestrator run's message: stamped with its run's spec.
    const spec9 = (payload: Record<string, unknown>) => ({
      ...payload,
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });

    it('redelivers the SAME message of a spec 9 run when the handler returns timeoutSeconds, sending nothing new', async () => {
      const handler = setupHandler({ timeoutSeconds: 300 });
      const thrown = await handler(
        {
          payload: spec9({
            runId: 'run-123',
            stepId: 'step-1',
            stepName: 'myStep',
          }),
          queueName: '__wkf_workflow_test',
          deploymentId: 'dpl_original',
        },
        { messageId: 'msg-123', deliveryCount: 2, createdAt: new Date() }
      ).catch((err: unknown) => err);

      // No replacement message: the current one stays unacknowledged.
      expect(mockSend).not.toHaveBeenCalled();
      // The callback's retry hook turns the signal into a redelivery of the
      // same message after the requested delay, without the failure log.
      const options = mockHandleCallback.mock.calls[0][1];
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      try {
        expect(
          options.retry(thrown, { messageId: 'msg-123', deliveryCount: 2 })
        ).toEqual({ afterSeconds: 300 });
        expect(consoleErrorSpy).not.toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    it.each([
      { timeoutSeconds: 2.2, afterSeconds: 3 },
      { timeoutSeconds: 100000, afterSeconds: 100000 },
    ])('asks for a spec 9 redelivery after $afterSeconds s for timeoutSeconds $timeoutSeconds', async ({
      timeoutSeconds,
      afterSeconds,
    }) => {
      const handler = setupHandler({ timeoutSeconds });
      const thrown = await handler(
        {
          payload: spec9({ runId: 'run-123' }),
          queueName: '__wkf_workflow_test',
        },
        { messageId: 'msg-123', deliveryCount: 1, createdAt: new Date() }
      ).catch((err: unknown) => err);
      const options = mockHandleCallback.mock.calls[0][1];
      expect(
        options.retry(thrown, { messageId: 'msg-123', deliveryCount: 1 })
      ).toEqual({ afterSeconds });
      expect(mockSend).not.toHaveBeenCalled();
    });

    describe('a spec 8 run continues on a new message', () => {
      beforeEach(() => {
        vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test');
        mockSend.mockResolvedValue({ messageId: 'new-msg-123' });
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      const deliver = async (
        timeoutSeconds: number,
        payload: Record<string, unknown> = { runId: 'run-123' }
      ) => {
        const handler = setupHandler({ timeoutSeconds });
        // Resolves: the current message is acknowledged once the new one
        // is out.
        await handler(
          {
            payload,
            queueName: '__wkf_workflow_test',
            deploymentId: 'dpl_original',
          },
          { messageId: 'msg-123', deliveryCount: 1, createdAt: new Date() }
        );
        expect(mockSend).toHaveBeenCalledTimes(1);
        const [topic, wrapper, sendOpts] = mockSend.mock.calls[0];
        return { topic, wrapper, sendOpts };
      };

      it('sends a delayed new message for timeoutSeconds, with the same payload and deployment', async () => {
        const payload = {
          runId: 'run-123',
          runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
        };
        const { topic, wrapper, sendOpts } = await deliver(300, payload);
        expect(sendOpts.delaySeconds).toBe(300);
        expect(sendOpts).not.toHaveProperty('experimental_concurrencyKey');
        expect(topic).toBe('__wkf_workflow_test');
        expect(wrapper).toMatchObject({
          payload,
          queueName: '__wkf_workflow_test',
          deploymentId: 'dpl_original',
        });
      });

      // Sleeps and step retries longer than VQS's redelivery delay cap must
      // not burn deliveries: each hop is a fresh message.
      it('clamps one hop to the default retention, far above a redelivery delay', async () => {
        const longest = resolveMessageLifetime({
          delaySeconds: Number.MAX_SAFE_INTEGER,
        }).delaySeconds as number;
        const { sendOpts } = await deliver(longest * 2);
        expect(sendOpts.delaySeconds).toBe(longest);
      });

      it('sends an immediate new message for timeoutSeconds: 0, not a handoff', async () => {
        const { sendOpts } = await deliver(0);
        expect(sendOpts.delaySeconds).toBeUndefined();
      });

      it('treats a message without a spec stamp as a spec 8 run', async () => {
        await deliver(5, { runId: 'run-123', stepId: 'step-1' });
      });
    });

    const captureHandler = (
      result: unknown,
      seen?: (meta: Record<string, unknown>) => void
    ) => {
      let captured: (message: unknown, metadata: unknown) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        captured = handler;
        return async () => new Response('ok');
      });
      createQueue().createQueueHandler('__wkf_workflow_', async (_m, meta) => {
        seen?.(meta as Record<string, unknown>);
        return result;
      });
      return {
        handler: captured!,
        retry: mockHandleCallback.mock.calls[0][1].retry as (
          error: unknown,
          meta: unknown
        ) => unknown,
      };
    };

    it.each([
      0, -5,
    ])('hands a spec 9 message off for { timeoutSeconds: %s }', async (timeoutSeconds) => {
      const { handler, retry } = captureHandler({ timeoutSeconds });
      const thrown = await handler(
        {
          payload: spec9({ runId: 'run-123' }),
          queueName: '__wkf_workflow_test',
        },
        { messageId: 'msg-123', deliveryCount: 1, createdAt: new Date() }
      ).catch((err: unknown) => err);

      expect(retry(thrown, { messageId: 'msg-123', deliveryCount: 1 })).toEqual(
        { afterSeconds: 0, experimental_handoff: true }
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it.each([
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ])('redelivers a spec 9 message after the longest delay for { timeoutSeconds: %s }, not a handoff', async (timeoutSeconds) => {
      const { handler, retry } = captureHandler({ timeoutSeconds });
      const thrown = await handler(
        {
          payload: spec9({ runId: 'run-123' }),
          queueName: '__wkf_workflow_test',
        },
        { messageId: 'msg-123', deliveryCount: 1, createdAt: new Date() }
      ).catch((err: unknown) => err);

      expect(retry(thrown, { messageId: 'msg-123', deliveryCount: 1 })).toEqual(
        { afterSeconds: MAX_REDELIVERY_DELAY_SECONDS }
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('hands the message off once coalesced re-runs are used up', () => {
      const { retry } = captureHandler(undefined);
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      try {
        expect(
          retry(new MockConcurrencyCoalescedPendingError(3), {
            messageId: 'msg-123',
            deliveryCount: 4,
          })
        ).toEqual({ afterSeconds: 0, experimental_handoff: true });
        expect(consoleErrorSpy).not.toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    describe('a spec 9 message close to its expiry or handoff bound', () => {
      const NOW = Date.UTC(2026, 9, 26, 12);
      /** `createdAt` of a message that expires `seconds` from now. */
      const expiringIn = (seconds: number) =>
        new Date(NOW - (DEFAULT_MESSAGE_RETENTION_SECONDS - seconds) * 1000);
      const margin = ORCHESTRATOR_ROTATION_EXPIRY_MARGIN_SECONDS;
      const handoffLimit =
        QUEUE_MAX_HANDOFFS_PER_MESSAGE - ORCHESTRATOR_ROTATION_HANDOFF_MARGIN;

      beforeEach(() => {
        vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test');
        mockSend.mockResolvedValue({ messageId: 'msg-rotated' });
      });
      afterEach(() => {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      });

      it('rotates by the default retention, the queue-reported expiry, or the handoff count', () => {
        const rotation = (
          meta: Parameters<typeof orchestratorMessageRotation>[0]
        ) => orchestratorMessageRotation(meta, NOW);
        expect(rotation({ createdAt: expiringIn(margin + 1) })).toBeUndefined();
        expect(rotation({ createdAt: expiringIn(margin) })).toBe('expiry');
        expect(
          rotation({
            createdAt: new Date(NOW),
            expiresAt: new Date(NOW + (margin - 1) * 1000),
          })
        ).toBe('expiry');
        expect(
          rotation({
            createdAt: new Date(NOW),
            experimental_handoffCount: handoffLimit - 1,
          })
        ).toBeUndefined();
        expect(
          rotation({
            createdAt: new Date(NOW),
            experimental_handoffCount: handoffLimit,
          })
        ).toBe('handoff-bound');
      });

      it.each([
        { createdAt: () => expiringIn(margin - 60), handoffCount: 3 },
        { createdAt: () => new Date(NOW), handoffCount: handoffLimit },
      ])('continues on a new delayed keyed message instead of handing off (%#)', async ({
        createdAt,
        handoffCount,
      }) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
          const { handler } = captureHandler({ timeoutSeconds: 0 });
          const payload = spec9({
            runId: 'wrun_abc',
            runContext: {
              deploymentId: 'dpl_original',
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            },
          });
          // Resolves: the message is acknowledged once the new one is out.
          await handler(
            {
              payload,
              queueName: '__wkf_workflow_test',
              deploymentId: 'dpl_original',
            },
            {
              messageId: 'msg-123',
              deliveryCount: handoffCount + 1,
              experimental_handoffCount: handoffCount,
              createdAt: createdAt(),
            }
          );
          expect(mockSend).toHaveBeenCalledTimes(1);
          const [, wrapper, sendOpts] = mockSend.mock.calls[0];
          expect(wrapper).toMatchObject({
            payload,
            queueName: '__wkf_workflow_test',
            deploymentId: 'dpl_original',
          });
          expect(sendOpts).toMatchObject({
            delaySeconds: ORCHESTRATOR_ROTATION_DELAY_SECONDS,
            experimental_concurrencyKey: 'wrun_abc',
          });
          expect(sendOpts.idempotencyKey).toBeUndefined();
          expect(infoSpy).toHaveBeenCalledTimes(1);
        } finally {
          infoSpy.mockRestore();
        }
      });

      it("continues the run's start message on a continuation without its runInput", async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
          const { handler } = captureHandler({ timeoutSeconds: 0 });
          const traceCarrier = { traceparent: '00-abc-def-01' };
          // The message `start()` sent: no `runSpecVersion`, the spec stamp
          // rides in `runInput`.
          const payload = {
            runId: 'wrun_abc',
            requestedAt: new Date(NOW - 20 * 60 * 60_000),
            traceCarrier,
            runInput: {
              input: new Uint8Array([1]),
              deploymentId: 'dpl_original',
              workflowName: 'workflow',
              specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            },
          };
          await handler(
            {
              payload,
              queueName: '__wkf_workflow_test',
              deploymentId: 'dpl_original',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 4,
              experimental_handoffCount: 3,
              createdAt: expiringIn(margin - 60),
            }
          );
          expect(mockSend).toHaveBeenCalledTimes(1);
          const [, wrapper, sendOpts] = mockSend.mock.calls[0];
          expect(wrapper.payload).toEqual({
            runId: 'wrun_abc',
            runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            traceCarrier,
          });
          expect(sendOpts).toMatchObject({
            experimental_concurrencyKey: 'wrun_abc',
          });
        } finally {
          infoSpy.mockRestore();
        }
      });

      describe('when its coalesced re-runs run out', () => {
        const lastRerun = {
          rerun: MAX_COALESCED_RERUNS,
          coalescedCount: 3,
        };
        // The run's start message: its spec stamp rides in `runInput`.
        const startPayload = {
          runId: 'wrun_abc',
          traceCarrier: { traceparent: '00-abc-def-01' },
          runInput: {
            input: new Uint8Array([1]),
            deploymentId: 'dpl_original',
            workflowName: 'workflow',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          },
        };
        /** Runs the last re-run of an acknowledging delivery. */
        const lastRerunOf = async (metadata: Record<string, unknown>) => {
          const { handler, retry } = captureHandler(undefined);
          await handler(
            {
              payload: startPayload,
              queueName: '__wkf_workflow_test',
              deploymentId: 'dpl_original',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 4,
              experimental_coalesced: lastRerun,
              ...metadata,
            }
          );
          return retry;
        };
        let infoSpy: ReturnType<typeof vi.spyOn>;
        beforeEach(() => {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(NOW);
          infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        });
        afterEach(() => {
          infoSpy.mockRestore();
        });

        it('knows the last re-run from the re-run cap', () => {
          expect(isLastCoalescedRerun({})).toBe(false);
          expect(
            isLastCoalescedRerun({
              experimental_coalesced: { rerun: MAX_COALESCED_RERUNS - 1 },
            })
          ).toBe(false);
          expect(
            isLastCoalescedRerun({ experimental_coalesced: lastRerun })
          ).toBe(true);
        });

        it.each([
          ['close to its expiry', { createdAt: expiringIn(margin - 60) }],
          [
            'close to its handoff bound',
            {
              createdAt: expiringIn(margin + 60 * 60),
              experimental_handoffCount: handoffLimit,
            },
          ],
        ])('continues a message %s on a new one, without its runInput', async (_, metadata) => {
          await lastRerunOf(metadata);
          expect(mockSend).toHaveBeenCalledTimes(1);
          const [, wrapper, sendOpts] = mockSend.mock.calls[0];
          expect(wrapper.payload).toEqual({
            runId: 'wrun_abc',
            runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            traceCarrier: startPayload.traceCarrier,
          });
          expect(sendOpts).toMatchObject({
            experimental_concurrencyKey: 'wrun_abc',
          });
        });

        it('keeps the same-message handoff far from both limits', async () => {
          const retry = await lastRerunOf({
            createdAt: expiringIn(margin + 60 * 60),
            experimental_handoffCount: handoffLimit - 1,
          });
          expect(mockSend).not.toHaveBeenCalled();
          expect(
            retry(new MockConcurrencyCoalescedPendingError(3), {
              messageId: 'msg-123',
              deliveryCount: 4,
            })
          ).toEqual({ afterSeconds: 0, experimental_handoff: true });
        });

        it('does not continue on an earlier re-run, which the library may still acknowledge', async () => {
          const { handler } = captureHandler(undefined);
          await handler(
            {
              payload: startPayload,
              queueName: '__wkf_workflow_test',
              deploymentId: 'dpl_original',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 4,
              createdAt: expiringIn(margin - 60),
              experimental_coalesced: {
                ...lastRerun,
                rerun: lastRerun.rerun - 1,
              },
            }
          );
          expect(mockSend).not.toHaveBeenCalled();
        });

        it('leaves a step message on its own message', async () => {
          const { handler } = captureHandler(undefined);
          await handler(
            {
              payload: spec9({
                runId: 'wrun_abc',
                stepId: 'step_1',
                stepName: 'step',
              }),
              queueName: '__wkf_workflow_test',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 1,
              createdAt: expiringIn(margin - 60),
              experimental_coalesced: lastRerun,
            }
          );
          expect(mockSend).not.toHaveBeenCalled();
        });
      });

      it('hands a step message off on the same message, never on a new one', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        const { handler, retry } = captureHandler({ timeoutSeconds: 0 });
        const thrown = await handler(
          {
            payload: spec9({
              runId: 'wrun_abc',
              stepId: 'step_1',
              stepName: 'step',
            }),
            queueName: '__wkf_workflow_test',
          },
          { messageId: 'msg-123', deliveryCount: 1, createdAt: expiringIn(60) }
        ).catch((err: unknown) => err);
        expect(
          retry(thrown, { messageId: 'msg-123', deliveryCount: 1 })
        ).toEqual({ afterSeconds: 0, experimental_handoff: true });
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('still redelivers the same message for a delayed redelivery', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        const { handler, retry } = captureHandler({ timeoutSeconds: 30 });
        const thrown = await handler(
          {
            payload: spec9({ runId: 'wrun_abc' }),
            queueName: '__wkf_workflow_test',
          },
          { messageId: 'msg-123', deliveryCount: 1, createdAt: expiringIn(60) }
        ).catch((err: unknown) => err);
        expect(
          retry(thrown, { messageId: 'msg-123', deliveryCount: 1 })
        ).toEqual({
          afterSeconds: 30,
        });
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('hands off on the same message when the new one cannot be sent', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
        mockSend.mockRejectedValueOnce(new Error('send failed'));
        const { handler } = captureHandler({ timeoutSeconds: 0 });
        await expect(
          handler(
            {
              payload: spec9({ runId: 'wrun_abc' }),
              queueName: '__wkf_workflow_test',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 1,
              createdAt: expiringIn(60),
            }
          )
        ).rejects.toThrow('send failed');
      });
    });

    it('logs what the queue did with a handoff', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
      try {
        const changeVisibility = vi.fn(
          async (options: { experimental_handoff?: boolean }) => ({
            success: true,
            ...(options.experimental_handoff && {
              experimental_handoff: 'limit_reached',
            }),
          })
        );
        // biome-ignore lint/complexity/useArrowFunction: needs to be newable
        MockQueueClient.mockImplementationOnce(function () {
          return {
            send: mockSend,
            sendBatch: mockSendBatch,
            handleCallback: mockHandleCallback,
            [Symbol.for('@vercel/queue.apiClient')]: { changeVisibility },
          };
        });
        mockHandleCallback.mockImplementation(() => async () => new Response());
        createQueue().createQueueHandler(
          '__wkf_workflow_',
          async () => undefined
        );
        const api =
          MockQueueClient.mock.results.at(-1)?.value[
            Symbol.for('@vercel/queue.apiClient')
          ];
        await api.changeVisibility({
          messageId: 'msg-1',
          visibilityTimeoutSeconds: 5,
        });
        expect(warn).not.toHaveBeenCalled();
        await api.changeVisibility({
          messageId: 'msg-1',
          visibilityTimeoutSeconds: 0,
          experimental_handoff: true,
        });
        expect(changeVisibility).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('"msg-1": limit_reached')
        );

        logHandoffOutcome('msg-2', 'not_immediate');
        expect(info).toHaveBeenCalledWith(
          expect.stringContaining('"msg-2": not_immediate')
        );
        logHandoffOutcome('msg-3', 'accepted');
        expect(debug).toHaveBeenCalledWith(
          expect.stringContaining('"msg-3": accepted')
        );
      } finally {
        warn.mockRestore();
        info.mockRestore();
        debug.mockRestore();
      }
    });

    it('passes the invocation start to every coalesced re-run', async () => {
      const seen: Record<string, unknown>[] = [];
      let captured!: (message: unknown, metadata: unknown) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        captured = handler;
        // The client re-runs the handler within one request.
        return async () => {
          const message = {
            payload: spec9({ runId: 'run-123' }),
            queueName: '__wkf_workflow_test',
          };
          await captured(message, {
            messageId: 'msg-123',
            deliveryCount: 1,
            createdAt: new Date(),
          });
          await new Promise((resolve) => setTimeout(resolve, 5));
          await captured(message, {
            messageId: 'msg-123',
            deliveryCount: 1,
            createdAt: new Date(),
            experimental_coalesced: { rerun: 1, coalescedCount: 1 },
          });
          return new Response('ok');
        };
      });
      const routeHandler = createQueue().createQueueHandler(
        '__wkf_workflow_',
        async (_m, meta) => {
          seen.push(meta as Record<string, unknown>);
          return undefined;
        }
      );
      const before = Date.now();
      await routeHandler(new Request('https://example.test'));

      expect(seen).toHaveLength(2);
      const startedAt = seen[0]!.invocationStartedAt as number;
      expect(startedAt).toBeGreaterThanOrEqual(before);
      expect(seen[1]!.invocationStartedAt).toBe(startedAt);
    });

    it('leaves handed-off deliveries and coalesced re-runs out of attempt, and counts re-runs as deliveries', async () => {
      const seen: Record<string, unknown>[] = [];
      const { handler } = captureHandler(undefined, (meta) => seen.push(meta));
      const message = {
        payload: spec9({ runId: 'run-123' }),
        queueName: '__wkf_workflow_test',
      };

      await handler(message, {
        messageId: 'msg-123',
        deliveryCount: 5,
        experimental_handoffCount: 3,
        createdAt: new Date(),
      });
      await handler(message, {
        messageId: 'msg-123',
        deliveryCount: 5,
        experimental_handoffCount: 3,
        experimental_coalesced: { rerun: 2, coalescedCount: 4 },
        createdAt: new Date(),
      });
      // A re-run of a first delivery is not a first delivery.
      await handler(message, {
        messageId: 'msg-123',
        deliveryCount: 1,
        experimental_coalesced: { rerun: 1, coalescedCount: 1 },
        createdAt: new Date(),
      });

      expect(seen[0]).toMatchObject({ attempt: 2, deliveryCount: 5 });
      expect(seen[1]).toMatchObject({ attempt: 2, deliveryCount: 7 });
      expect(seen[2]).toMatchObject({ attempt: 1, deliveryCount: 2 });
      for (const meta of seen) {
        expect(meta).not.toHaveProperty('coalescedRerun');
      }
    });

    it('acknowledges an invoke request even when its result carries timeoutSeconds', async () => {
      let capturedHandler: (
        message: unknown,
        metadata: unknown
      ) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        capturedHandler = handler;
        return async () => new Response('ok');
      });
      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async () => ({
        timeoutSeconds: 5,
      }));
      await expect(
        capturedHandler!(
          {
            payload: { runId: 'run-123', invoke: true },
            queueName: '__wkf_workflow_test',
          },
          { messageId: 'msg-123', deliveryCount: 1, createdAt: new Date() }
        )
      ).resolves.toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('passes messageId, deliveryCount and createdAt through to the handler', async () => {
      let capturedMeta: Record<string, unknown> | undefined;
      let capturedHandler: (
        message: unknown,
        metadata: unknown
      ) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        capturedHandler = handler;
        return async () => new Response('ok');
      });
      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async (_message, meta) => {
        capturedMeta = meta as unknown as Record<string, unknown>;
      });
      const createdAt = new Date('2026-10-05T00:00:00.000Z');
      await capturedHandler!(
        { payload: { runId: 'run-123' }, queueName: '__wkf_workflow_test' },
        { messageId: 'msg-123', deliveryCount: 3, createdAt }
      );
      expect(capturedMeta).toMatchObject({
        messageId: 'msg-123',
        deliveryCount: 3,
        attempt: 3,
        createdAt,
      });
    });

    it('should not send new message when handler returns void', async () => {
      let capturedHandler: (
        message: unknown,
        metadata: unknown
      ) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        capturedHandler = handler;
        return async () => new Response('ok');
      });

      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async () => undefined);

      await capturedHandler!(
        {
          payload: { runId: 'run-123' },
          queueName: '__wkf_workflow_test',
        },
        {
          messageId: 'msg-123',
          deliveryCount: 1,
          createdAt: new Date(),
          topicName: '__wkf_workflow_test',
          consumerGroup: 'test',
        }
      );

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should handle null message gracefully', async () => {
      let capturedHandler: (
        message: unknown,
        metadata: unknown
      ) => Promise<void>;
      mockHandleCallback.mockImplementation((handler) => {
        capturedHandler = handler;
        return async () => new Response('ok');
      });

      const queue = createQueue();
      queue.createQueueHandler('__wkf_workflow_', async () => undefined);

      await capturedHandler!(null, null);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should pass x-vercel-id as requestId in handler metadata', async () => {
      let capturedMeta: any;
      mockHandleCallback.mockImplementation((handler) => {
        // Return a function that simulates VQS invoking the handler
        return async (req: Request) => {
          await handler(
            {
              payload: { runId: 'run-123' },
              queueName: '__wkf_workflow_test',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 1,
              createdAt: new Date(),
            }
          );
          return new Response('ok');
        };
      });

      const queue = createQueue();
      const routeHandler = queue.createQueueHandler(
        '__wkf_workflow_',
        async (_msg, meta) => {
          capturedMeta = meta;
        }
      );

      await routeHandler(
        new Request('http://localhost', {
          headers: { 'x-vercel-id': 'iad1::abc123' },
        })
      );

      expect(capturedMeta.requestId).toBe('iad1::abc123');
    });

    it('should pass undefined requestId when x-vercel-id header is absent', async () => {
      let capturedMeta: any;
      mockHandleCallback.mockImplementation((handler) => {
        return async (req: Request) => {
          await handler(
            {
              payload: { runId: 'run-123' },
              queueName: '__wkf_workflow_test',
            },
            {
              messageId: 'msg-123',
              deliveryCount: 1,
              createdAt: new Date(),
            }
          );
          return new Response('ok');
        };
      });

      const queue = createQueue();
      const routeHandler = queue.createQueueHandler(
        '__wkf_workflow_',
        async (_msg, meta) => {
          capturedMeta = meta;
        }
      );

      await routeHandler(new Request('http://localhost'));

      expect(capturedMeta.requestId).toBeUndefined();
    });

    it('reports the step IDs executed by a flow request', async () => {
      mockHandleCallback.mockImplementation((handler) => {
        return async () => {
          await handler(
            {
              payload: { runId: 'run-123' },
              queueName: '__wkf_workflow_test',
            },
            { messageId: 'msg-123', deliveryCount: 1 }
          );
          return new Response('ok');
        };
      });

      const routeHandler = createQueue().createQueueHandler(
        '__wkf_workflow_',
        async () => {
          recordStepExecution('step-a');
          recordStepExecution('step-b');
          recordStepExecution('step-a');
        }
      );

      const response = await routeHandler(new Request('http://localhost'));

      expect(response.headers.get('x-vercel-internal-workflow-step-ids')).toBe(
        JSON.stringify(['step-a', 'step-b'])
      );
    });

    it('reports at most 10 unique step IDs per flow request', async () => {
      mockHandleCallback.mockImplementation((handler) => {
        return async () => {
          await handler(
            {
              payload: { runId: 'run-123' },
              queueName: '__wkf_workflow_test',
            },
            { messageId: 'msg-123', deliveryCount: 1 }
          );
          return new Response('ok');
        };
      });

      const stepIds = Array.from({ length: 12 }, (_, index) => `step-${index}`);
      const routeHandler = createQueue().createQueueHandler(
        '__wkf_workflow_',
        async () => {
          for (const stepId of stepIds) recordStepExecution(stepId);
          recordStepExecution(stepIds[0]);
        }
      );

      const response = await routeHandler(new Request('http://localhost'));

      expect(response.headers.get('x-vercel-internal-workflow-step-ids')).toBe(
        JSON.stringify(stepIds.slice(0, 10))
      );
    });

    it('isolates step IDs between concurrent flow requests', async () => {
      mockHandleCallback.mockImplementation((handler) => {
        return async (request: Request) => {
          const runId = new URL(request.url).pathname.slice(1);
          await handler(
            {
              payload: { runId },
              queueName: '__wkf_workflow_test',
            },
            { messageId: `msg-${runId}`, deliveryCount: 1 }
          );
          return new Response('ok');
        };
      });

      const firstStarted = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const routeHandler = createQueue().createQueueHandler(
        '__wkf_workflow_',
        async (payload) => {
          if ('runId' in payload && payload.runId === 'run-first') {
            recordStepExecution('step-first');
            firstStarted.resolve();
            await releaseFirst.promise;
          } else {
            recordStepExecution('step-second');
          }
        }
      );

      const firstResponse = routeHandler(
        new Request('http://localhost/run-first')
      );
      await firstStarted.promise;
      const secondResponse = routeHandler(
        new Request('http://localhost/run-second')
      );
      releaseFirst.resolve();

      const [first, second] = await Promise.all([
        firstResponse,
        secondResponse,
      ]);
      expect(first.headers.get('x-vercel-internal-workflow-step-ids')).toBe(
        JSON.stringify(['step-first'])
      );
      expect(second.headers.get('x-vercel-internal-workflow-step-ids')).toBe(
        JSON.stringify(['step-second'])
      );
    });

    it('keeps the scalar step delivery path unchanged', async () => {
      mockHandleCallback.mockImplementation((handler) => {
        return async () => {
          await handler(
            {
              payload: { runId: 'run-123', stepId: 'step-a' },
              queueName: '__wkf_workflow_test',
            },
            { messageId: 'msg-123', deliveryCount: 1 }
          );
          return new Response('ok');
        };
      });

      const routeHandler = createQueue().createQueueHandler(
        '__wkf_workflow_',
        async () => {
          recordStepExecution('step-a');
        }
      );

      const response = await routeHandler(new Request('http://localhost'));

      expect(
        response.headers.get('x-vercel-internal-workflow-step-ids')
      ).toBeNull();
    });
  });

  describe('region routing', () => {
    const originalDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
    const originalRegion = process.env.VERCEL_REGION;

    beforeEach(() => {
      process.env.VERCEL_DEPLOYMENT_ID = 'dpl_test';
      delete process.env.VERCEL_REGION;
      mockSend.mockResolvedValue({ messageId: 'msg-123' });
    });

    afterEach(() => {
      if (originalDeploymentId !== undefined) {
        process.env.VERCEL_DEPLOYMENT_ID = originalDeploymentId;
      } else {
        delete process.env.VERCEL_DEPLOYMENT_ID;
      }
      if (originalRegion !== undefined) {
        process.env.VERCEL_REGION = originalRegion;
      } else {
        delete process.env.VERCEL_REGION;
      }
    });

    it('uses an explicit `opts.region` override', async () => {
      const queue = createQueue();
      await queue.queue(
        '__wkf_workflow_test',
        { runId: 'wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV' },
        { region: 'fra1' }
      );

      // `queue()` constructs a fresh QueueClient per send (with region);
      // grab the most recent construction in case other clients (e.g. the
      // handler's, which omits region) were constructed earlier.
      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('fra1');
    });

    it('extracts the region from a tagged workflow run ID payload', async () => {
      // Build a tagged run ID for `sfo1` (regionId=2). We do this by
      // calling encode() via the public sub-export so the test stays
      // resilient to bit-layout changes.
      const { encode } = await import('./run-id/index.js');
      const runId = `wrun_${encode('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'sfo1')}`;

      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('sfo1');
    });

    it('extracts the region from a tagged inline step payload runId', async () => {
      const { encode } = await import('./run-id/index.js');
      const runId = `wrun_${encode('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'pdx1')}`;

      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        runId,
        stepId: 'step-1',
        stepName: 'myStep',
      });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('pdx1');
    });

    it('falls back to VERCEL_REGION for un-tagged run IDs', async () => {
      process.env.VERCEL_REGION = 'cle1';

      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId: 'wrun_untagged' });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('cle1');
    });

    it('falls back to iad1 when neither tagging nor VERCEL_REGION is available', async () => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId: 'wrun_untagged' });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('iad1');
    });

    it('falls back to iad1 for health-check payloads (no runId)', async () => {
      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', {
        __healthCheck: true,
        correlationId: 'health-1',
      });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('iad1');
    });

    it('prefers `opts.region` over a payload-derived region', async () => {
      const { encode } = await import('./run-id/index.js');
      const runId = `wrun_${encode('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'sfo1')}`;

      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId }, { region: 'fra1' });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('fra1');
    });

    it('ignores an unrecognised `opts.region`, falling through to the tagged run ID', async () => {
      const { encode } = await import('./run-id/index.js');
      const runId = `wrun_${encode('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'sfo1')}`;

      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId }, { region: 'xyz9' });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('sfo1');
    });

    it('ignores an unrecognised VERCEL_REGION, falling back to iad1', async () => {
      process.env.VERCEL_REGION = 'nope1';

      const queue = createQueue();
      await queue.queue('__wkf_workflow_test', { runId: 'wrun_untagged' });

      const ctorCalls = (
        MockQueueClient as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const sendTimeCall = ctorCalls[ctorCalls.length - 1][0] as {
        region?: string;
      };
      expect(sendTimeCall.region).toBe('iad1');
    });
  });
});

// A delivery that stalls keeps its message leased until the invocation dies
// unless something gives the lease up: `@vercel/queue` renews it for as long
// as the handler's promise is pending. These drive the route the way the
// library does (renewals, then the `retry` hook and its directive) against a
// fake API client, on a faked clock.
describe('createQueueHandler() settlement guard', () => {
  const LEASE = {
    messageId: 'msg-1',
    queueName: 'topic',
    consumerGroup: 'cg',
    receiptHandle: 'rh-1',
  };
  const VISIBILITY_SECONDS = 300;
  const stalled = () =>
    new DeliveryStalledError({
      runId: 'run-1',
      deliveryKind: 'workflow',
      elapsedMs: DEFAULT_DELIVERY_WATCHDOG_MS,
      limitMs: DEFAULT_DELIVERY_WATCHDOG_MS,
      pendingOperation: 'world.events.list',
    });

  let changeVisibility: ReturnType<
    typeof vi.fn<(options: Record<string, unknown>) => Promise<unknown>>
  >;
  let consoleError: ReturnType<typeof vi.spyOn>;
  let consoleWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockGetDeadline.mockResolvedValue(undefined);
    changeVisibility = vi.fn(async () => ({ success: true }));
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    consoleError.mockRestore();
    consoleWarn.mockRestore();
  });

  /**
   * A route over `handler` whose `@vercel/queue` side is played here: the
   * returned `renew` is the library's lease renewal, and a rejected callback
   * gets the `retry` hook and the directive it returns, as `processMessage`
   * does. `beforeRetry` runs where the library has stopped its renewals but
   * not yet asked for the directive.
   */
  function route(
    handler: (renew: () => Promise<unknown>) => Promise<unknown>,
    beforeRetry?: (renew: () => Promise<unknown>) => Promise<void>
  ) {
    const api = {
      changeVisibility,
      // A callback that names a region gets a derived client.
      withRegion: () => ({ changeVisibility }),
    } as {
      changeVisibility: (options: Record<string, unknown>) => Promise<unknown>;
      withRegion: (region: string) => {
        changeVisibility: (
          options: Record<string, unknown>
        ) => Promise<unknown>;
      };
    };
    // biome-ignore lint/complexity/useArrowFunction: needs to be newable
    MockQueueClient.mockImplementationOnce(function () {
      return {
        send: mockSend,
        sendBatch: mockSendBatch,
        handleCallback: mockHandleCallback,
        [Symbol.for('@vercel/queue.apiClient')]: api,
      };
    });
    const outcome: { failure?: unknown; directive?: unknown } = {};
    mockHandleCallback.mockImplementation((callback, options) => async () => {
      const regional = api.withRegion('iad1');
      const renew = () =>
        regional.changeVisibility({
          ...LEASE,
          visibilityTimeoutSeconds: VISIBILITY_SECONDS,
        });
      outcome.renew = renew;
      const metadata = { messageId: LEASE.messageId, deliveryCount: 3 };
      try {
        await callback(
          { payload: { runId: 'run-1' }, queueName: '__wkf_workflow_test' },
          metadata
        );
      } catch (error) {
        outcome.failure = error;
        await beforeRetry?.(renew);
        const directive = options.retry(error, metadata);
        outcome.directive = directive;
        await regional.changeVisibility({
          ...LEASE,
          visibilityTimeoutSeconds: directive.afterSeconds,
        });
      }
      return new Response('ok');
    });
    const handle = createQueue().createQueueHandler(
      '__wkf_workflow_',
      async () => {
        await handler(() =>
          (outcome as { renew: () => Promise<unknown> }).renew()
        );
        return undefined;
      }
    );
    const response = handle(new Request('https://example.test'));
    response.catch(() => {});
    return {
      response,
      outcome: outcome as typeof outcome & { renew?: unknown },
    };
  }

  /** The runtime's delivery watch, started under the guard, that never rejects. */
  const startRuntimeWatch = (limitMs = DEFAULT_DELIVERY_WATCHDOG_MS) =>
    new DeliveryWatch({
      limitMs,
      parent: enclosingDeliveryGuard(),
      onExpire: () => {},
    });

  it('asks for a short redelivery of a stalled delivery, whatever its attempt', () => {
    mockHandleCallback.mockReturnValue(async () => new Response('ok'));
    createQueue().createQueueHandler('__wkf_workflow_', async () => undefined);
    const options = mockHandleCallback.mock.calls[0][1];

    for (const deliveryCount of [1, 4, 30]) {
      expect(
        options.retry(stalled(), { messageId: 'msg-1', deliveryCount })
      ).toEqual({ afterSeconds: STALLED_DELIVERY_REDELIVERY_SECONDS });
    }
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('"msg-1" stalled on delivery attempt 30'),
      expect.objectContaining({ pendingOperation: 'world.events.list' })
    );
  });

  it("releases the message when the runtime's watchdog rejects the delivery", async () => {
    const { response, outcome } = route(async (renew) => {
      await renew();
      throw stalled();
    });
    await vi.advanceTimersByTimeAsync(0);
    await response;

    expect(DeliveryStalledError.is(outcome.failure)).toBe(true);
    expect(outcome.directive).toEqual({
      afterSeconds: STALLED_DELIVERY_REDELIVERY_SECONDS,
    });
    // The renewal, then the release: a short visibility, not the lease's.
    expect(changeVisibility.mock.calls.map(([options]) => options)).toEqual([
      { ...LEASE, visibilityTimeoutSeconds: VISIBILITY_SECONDS },
      {
        ...LEASE,
        visibilityTimeoutSeconds: STALLED_DELIVERY_REDELIVERY_SECONDS,
      },
    ]);
  });

  it('rejects a handler that never settles once the guard outlasts the runtime watchdog, refuses its renewals and releases the message', async () => {
    const guardMs = DEFAULT_DELIVERY_WATCHDOG_MS + SETTLEMENT_GUARD_MARGIN_MS;
    let renewedAfterAbandon: unknown = 'not called';
    let runtimeWatch: DeliveryWatch | undefined;
    const { response, outcome } = route(
      async (renew) => {
        // The runtime's watchdog expires but its rejection never arrives.
        runtimeWatch = startRuntimeWatch();
        await renew();
        await new Promise(() => {});
      },
      async (renew) => {
        // A renewal that fires after the delivery was given up on.
        renewedAfterAbandon = await renew();
      }
    );

    await vi.advanceTimersByTimeAsync(guardMs - 1);
    expect(outcome.failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await response;

    expect(outcome.failure).toMatchObject({
      name: 'DeliveryStalledError',
      runId: 'run-1',
      deliveryKind: 'settlement-guard',
      limitMs: guardMs,
    });
    // The runtime's delivery is abandoned with it: its writes are refused.
    expect(runtimeWatch?.signal.aborted).toBe(true);
    expect(runtimeWatch?.signal.reason).toBe(outcome.failure);
    // The late renewal never reached the queue.
    expect(renewedAfterAbandon).toBeUndefined();
    expect(changeVisibility.mock.calls.map(([options]) => options)).toEqual([
      { ...LEASE, visibilityTimeoutSeconds: VISIBILITY_SECONDS },
      {
        ...LEASE,
        visibilityTimeoutSeconds: STALLED_DELIVERY_REDELIVERY_SECONDS,
      },
    ]);
  });

  it('does not count the time the runtime paused its watch (a step body)', async () => {
    const guardMs = DEFAULT_DELIVERY_WATCHDOG_MS + SETTLEMENT_GUARD_MARGIN_MS;
    const { response, outcome } = route(async () => {
      const watch = startRuntimeWatch();
      const resume = watch.pause('step-body');
      await new Promise((resolve) => setTimeout(resolve, 700_000));
      resume();
      await new Promise(() => {});
    });

    await vi.advanceTimersByTimeAsync(700_000 + guardMs - 1);
    expect(outcome.failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await response;
    expect(DeliveryStalledError.is(outcome.failure)).toBe(true);
  });

  it('outlasts a runtime watchdog with a longer budget', async () => {
    const runtimeMs = 780_000 + 30_000;
    const { response, outcome } = route(async () => {
      startRuntimeWatch(runtimeMs);
      await new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(
      runtimeMs + SETTLEMENT_GUARD_MARGIN_MS - 1
    );
    expect(outcome.failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await response;
    expect(outcome.failure).toMatchObject({
      limitMs: runtimeMs + SETTLEMENT_GUARD_MARGIN_MS,
    });
  });

  it('never fires over a runtime that starts no watch, or when the watchdog is disabled', async () => {
    // No watch means no pauses are reported: the guard cannot tell a step
    // body from a stall, so it stays out of it.
    const unwatched = route(async () => {
      await new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(unwatched.outcome.failure).toBeUndefined();

    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '0');
    const disabled = route(async () => {
      startRuntimeWatch();
      await new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(disabled.outcome.failure).toBeUndefined();
    expect(changeVisibility).not.toHaveBeenCalled();
  });

  it('does not reject a delivery that keeps making progress, however long it runs', async () => {
    const { outcome } = route(async () => {
      const runtimeWatch = startRuntimeWatch();
      // An inline run of many steps: an hour of writes, none of them slow.
      for (let elapsed = 0; elapsed < 3_600_000; elapsed += 200_000) {
        const settle = runtimeWatch.track('world.events.create');
        await new Promise((resolve) => setTimeout(resolve, 200_000));
        settle();
      }
      runtimeWatch.stop();
    });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(outcome.failure).toBeUndefined();
    expect(outcome.directive).toBeUndefined();
  });

  it('never arms a timer longer than a timer can wait, whatever the configured limit', async () => {
    vi.stubEnv('WORKFLOW_DELIVERY_WATCHDOG_MS', '9999999999');
    const armed = vi.spyOn(globalThis, 'setTimeout');
    const { outcome } = route(async () => {
      startRuntimeWatch(9_999_999_999);
      await new Promise(() => {});
    });
    await vi.advanceTimersByTimeAsync(60_000);
    // `setTimeout` runs a delay past its maximum after 1ms: a guard armed
    // with one re-arms in a tight loop for as long as the delivery runs.
    expect(armed.mock.calls.length).toBeGreaterThan(0);
    expect(armed.mock.calls.length).toBeLessThan(10);
    for (const [, delay] of armed.mock.calls) {
      expect(delay).toBeLessThanOrEqual(MAX_DELIVERY_WATCH_TIMER_MS);
    }
    expect(outcome.failure).toBeUndefined();
    armed.mockRestore();
  });

  describe('last-gasp release', () => {
    const MAX_DURATION_MS = 800_000;

    it('releases the lease shortly before the function deadline, whatever the delivery is doing, and refuses renewals from then on', async () => {
      mockGetDeadline.mockResolvedValue(new Date(Date.now() + MAX_DURATION_MS));
      const renewals: unknown[] = [];
      const { response, outcome } = route(async (renew) => {
        // A step body that legitimately runs to the limit: the runtime's
        // watch is paused, and the library renews the lease every minute.
        const resume = startRuntimeWatch().pause('step-body');
        for (
          let elapsed = 0;
          elapsed < MAX_DURATION_MS - 5_000;
          elapsed += 60_000
        ) {
          renewals.push(await renew());
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              Math.min(60_000, MAX_DURATION_MS - 5_000 - elapsed)
            )
          );
        }
        resume();
      });

      await vi.advanceTimersByTimeAsync(
        MAX_DURATION_MS - LAST_GASP_BEFORE_DEADLINE_MS - 1
      );
      expect(changeVisibility).toHaveBeenCalledTimes(13);
      expect(
        changeVisibility.mock.calls.every(
          ([options]) => options.visibilityTimeoutSeconds === VISIBILITY_SECONDS
        )
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      // Invisible until just past the deadline: the redelivery starts once
      // the platform has ended this invocation, ~805s in, not ~1,080s.
      expect(changeVisibility).toHaveBeenCalledTimes(14);
      expect(changeVisibility).toHaveBeenLastCalledWith({
        ...LEASE,
        visibilityTimeoutSeconds:
          LAST_GASP_BEFORE_DEADLINE_MS / 1000 +
          LAST_GASP_AFTER_DEADLINE_SECONDS,
      });
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('releasing its lease')
      );

      // The step finishes inside its last seconds: the delivery still
      // settles normally, and nothing renewed the lease again.
      await vi.advanceTimersByTimeAsync(LAST_GASP_BEFORE_DEADLINE_MS - 5_000);
      await response;
      expect(outcome.failure).toBeUndefined();
      expect(changeVisibility).toHaveBeenCalledTimes(14);
    });

    it('refuses a renewal after the release, and still applies a retry directive', async () => {
      mockGetDeadline.mockResolvedValue(new Date(Date.now() + MAX_DURATION_MS));
      let renewedAfterRelease: unknown = 'not called';
      const failure = new Error('step failed at the limit');
      const { response, outcome } = route(async (renew) => {
        await renew();
        await new Promise((resolve) =>
          setTimeout(resolve, MAX_DURATION_MS - 10_000)
        );
        renewedAfterRelease = await renew();
        throw failure;
      });
      await vi.advanceTimersByTimeAsync(MAX_DURATION_MS - 10_000);
      await response;

      expect(renewedAfterRelease).toBeUndefined();
      expect(outcome.failure).toBe(failure);
      expect(
        changeVisibility.mock.calls.map(([o]) => o.visibilityTimeoutSeconds)
      ).toEqual([
        VISIBILITY_SECONDS,
        LAST_GASP_BEFORE_DEADLINE_MS / 1000 + LAST_GASP_AFTER_DEADLINE_SECONDS,
        (outcome.directive as { afterSeconds: number }).afterSeconds,
      ]);
    });

    it('does nothing when the delivery settled first, or when no deadline is known', async () => {
      mockGetDeadline.mockResolvedValue(new Date(Date.now() + MAX_DURATION_MS));
      const settled = route(async (renew) => {
        await renew();
      });
      await vi.advanceTimersByTimeAsync(0);
      await settled.response;
      await vi.advanceTimersByTimeAsync(MAX_DURATION_MS);
      expect(changeVisibility).toHaveBeenCalledTimes(1);

      mockGetDeadline.mockRejectedValue(new Error('no request context'));
      const unknown = route(async (renew) => {
        await renew();
        await new Promise((resolve) => setTimeout(resolve, MAX_DURATION_MS));
      });
      await vi.advanceTimersByTimeAsync(MAX_DURATION_MS);
      await unknown.response;
      expect(changeVisibility).toHaveBeenCalledTimes(2);
    });
  });
});

describe('queueBatch', () => {
  const RUN = 'wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const sent = (id: string) => ({ status: 'sent' as const, messageId: id });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VERCEL_DEPLOYMENT_ID = 'dpl_batch';
  });
  afterEach(() => {
    delete process.env.VERCEL_DEPLOYMENT_ID;
  });

  const entries = (n: number, runId = RUN) =>
    Array.from({ length: n }, (_, i) => ({
      message: { runId, stepId: `step-${i}`, stepName: 'myStep' },
      opts: { idempotencyKey: `key-${i}` },
    }));

  it('publishes a whole fan-out in one request and preserves input order', async () => {
    mockSendBatch.mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, i) => sent(`m${i}`))
    );
    const queue = createQueue();
    assert(queue.queueBatch);

    const results = await queue.queueBatch('__wkf_workflow_test', entries(5));

    expect(mockSendBatch).toHaveBeenCalledTimes(1);
    expect(mockSend).not.toHaveBeenCalled();
    const [topic, messages] = mockSendBatch.mock.calls[0];
    expect(topic).toBe('__wkf_workflow_test');
    expect(messages).toHaveLength(5);
    // Each message keeps its own idempotency key: the recovery for a failed
    // batch is to republish it, which must not redeliver what already landed.
    expect(
      messages.map((m: { idempotencyKey?: string }) => m.idempotencyKey)
    ).toEqual(['key-0', 'key-1', 'key-2', 'key-3', 'key-4']);
    expect(results.map((r) => r.messageId)).toEqual([
      'm0',
      'm1',
      'm2',
      'm3',
      'm4',
    ]);
  });

  it('splits at the 100-message VQS cap', async () => {
    mockSendBatch
      .mockResolvedValueOnce(
        Array.from({ length: 100 }, (_, i) => sent(`a${i}`))
      )
      .mockResolvedValueOnce(
        Array.from({ length: 40 }, (_, i) => sent(`b${i}`))
      );
    const queue = createQueue();
    assert(queue.queueBatch);

    const results = await queue.queueBatch('__wkf_workflow_test', entries(140));

    expect(mockSendBatch).toHaveBeenCalledTimes(2);
    expect(mockSendBatch.mock.calls[0][1]).toHaveLength(100);
    expect(mockSendBatch.mock.calls[1][1]).toHaveLength(40);
    // The split must not be observable in the returned order.
    expect(results).toHaveLength(140);
    expect(results[0].messageId).toBe('a0');
    expect(results[99].messageId).toBe('a99');
    expect(results[100].messageId).toBe('b0');
    expect(results[139].messageId).toBe('b39');
  });

  it('reports per-entry failures without rejecting', async () => {
    mockSendBatch.mockResolvedValueOnce([
      sent('m0'),
      {
        status: 'failed',
        statusCode: 429,
        error: 'rate limited',
        retryable: true,
      },
      { status: 'deferred', messageId: null },
    ]);
    const queue = createQueue();
    assert(queue.queueBatch);

    const results = await queue.queueBatch('__wkf_workflow_test', entries(3));

    expect(results[0]).toEqual({ messageId: 'm0' });
    expect(results[1]).toEqual({
      messageId: null,
      error: 'rate limited',
      retryable: true,
    });
    // Deferred is an acceptance, not a failure: no `error`, so callers that
    // test `error === undefined` treat it as sent.
    expect(results[2]).toEqual({ messageId: null });
  });

  it('flags a short result array as a retryable per-entry failure', async () => {
    mockSendBatch.mockResolvedValueOnce([sent('m0')]);
    const queue = createQueue();
    assert(queue.queueBatch);

    const results = await queue.queueBatch('__wkf_workflow_test', entries(2));

    expect(results[0]).toEqual({ messageId: 'm0' });
    expect(results[1]?.error).toMatch(/no result/i);
    assert(results[1]?.error !== undefined);
    expect(results[1].retryable).toBe(true);
  });

  it('routes messages for different regions through separate requests', async () => {
    const { encode } = await import('./run-id/index.js');
    const sfo = `wrun_${encode('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'sfo1')}`;
    const fra = `wrun_${encode('01ARZ3NDEKTSV4RRFFQ69G5FAV', 'fra1')}`;
    mockSendBatch.mockResolvedValue([sent('x'), sent('y')]);
    const queue = createQueue();
    assert(queue.queueBatch);

    const results = await queue.queueBatch('__wkf_workflow_test', [
      ...entries(2, sfo),
      ...entries(2, fra),
    ]);

    expect(mockSendBatch).toHaveBeenCalledTimes(2);
    const regions = (
      MockQueueClient as unknown as { mock: { calls: [{ region?: string }][] } }
    ).mock.calls.map((call) => call[0].region);
    expect(new Set(regions)).toEqual(new Set(['sfo1', 'fra1']));
    expect(results).toHaveLength(4);
    expect(results.every((r) => r.error === undefined)).toBe(true);
  });

  it('returns an empty result set without touching the transport', async () => {
    const queue = createQueue();
    assert(queue.queueBatch);
    await expect(queue.queueBatch('__wkf_workflow_test', [])).resolves.toEqual(
      []
    );
    expect(mockSendBatch).not.toHaveBeenCalled();
  });
});

/**
 * A batched message carries its producer context on its OWN headers. The SDK
 * injects into the multipart request's headers, which VQS does not store per
 * message, so world-vercel injects per entry; without it a consumer's
 * `vqs.process` span has no link back to the producer (vqs-server re-emits a
 * stored `traceparent` as `x-vercel-queue-traceparent` at delivery).
 */
describe('queueBatch trace propagation', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const contextManager = new AsyncLocalStorageContextManager();

  beforeAll(() => {
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    otelTrace.setGlobalTracerProvider(provider);
  });

  afterAll(async () => {
    await provider.shutdown();
    context.disable();
    propagation.disable();
    otelTrace.disable();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.VERCEL_DEPLOYMENT_ID = 'dpl_trace';
  });

  afterEach(() => {
    delete process.env.VERCEL_DEPLOYMENT_ID;
    delete process.env.VERCEL_QUEUE_TRACE_PROPAGATION;
  });

  const entries = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      message: { runId: 'wrun_trace', stepId: `step-${i}` },
      opts: { idempotencyKey: `key-${i}` },
    }));

  /** Publishes inside an active span and returns the sent message headers. */
  async function publishInSpan(
    count: number
  ): Promise<
    { headers: Record<string, string> | undefined; spanId: string }[]
  > {
    // Answer each batch request with one result per message.
    mockSendBatch.mockImplementation(
      async (_topic: string, messages: unknown[]) =>
        messages.map((_, i) => ({
          status: 'sent' as const,
          messageId: `m${i}`,
        }))
    );
    const queue = createQueue();
    assert(queue.queueBatch);
    const span = provider.getTracer('test').startSpan('publish');
    const spanId = span.spanContext().spanId;
    await context.with(otelTrace.setSpan(context.active(), span), async () => {
      await queue.queueBatch?.('__wkf_workflow_test', entries(count));
    });
    span.end();
    const sent = mockSendBatch.mock.calls.flatMap(
      (call) => call[1] as { headers?: Record<string, string> }[]
    );
    return sent.map((m) => ({ headers: m.headers, spanId }));
  }

  it('puts the producer traceparent on EVERY message in the batch', async () => {
    const sent = await publishInSpan(64);

    expect(sent).toHaveLength(64);
    for (const { headers, spanId } of sent) {
      // Same span on every entry: one publish, one producer context.
      expect(headers?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-/);
      expect(headers?.traceparent).toContain(spanId);
    }
    // The payload-derived headers the single send also carries survive it.
    expect(sent[0].headers?.['x-vercel-workflow-run-id']).toBe('wrun_trace');
    expect(sent[0].headers?.['x-vercel-workflow-step-id']).toBe('step-0');
  });

  it('honors VERCEL_QUEUE_TRACE_PROPAGATION=off, like the SDK does', async () => {
    process.env.VERCEL_QUEUE_TRACE_PROPAGATION = 'off';
    const sent = await publishInSpan(2);

    expect(sent).toHaveLength(2);
    for (const { headers } of sent) {
      expect(headers?.traceparent).toBeUndefined();
      // The kill switch is trace-only; message routing headers stay.
      expect(headers?.['x-vercel-workflow-run-id']).toBe('wrun_trace');
    }
  });
});
