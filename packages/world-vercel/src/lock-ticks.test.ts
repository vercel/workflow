import { WorkflowWorldError } from '@workflow/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockSend,
  mockHandleCallback,
  MockQueueClient,
  MockConcurrencyCoalescedPendingError,
  mockMakeRequest,
} = vi.hoisted(() => {
  class MockConcurrencyCoalescedPendingError extends Error {
    constructor(readonly coalescedCount: number) {
      super('coalesced');
      this.name = 'ConcurrencyCoalescedPendingError';
    }
  }
  const mockSend = vi.fn();
  const mockHandleCallback = vi.fn();
  // biome-ignore lint/complexity/useArrowFunction: needs to be newable
  const MockQueueClient = vi.fn().mockImplementation(function () {
    return { send: mockSend, handleCallback: mockHandleCallback };
  });
  return {
    mockSend,
    mockHandleCallback,
    MockQueueClient,
    MockConcurrencyCoalescedPendingError,
    mockMakeRequest: vi.fn(),
  };
});

vi.mock('@vercel/queue', () => ({
  ConcurrencyCoalescedPendingError: MockConcurrencyCoalescedPendingError,
  Queue: MockQueueClient,
  QueueClient: MockQueueClient,
  ConsumerDiscoveryError: class extends Error {},
}));

vi.mock('./utils.js', () => ({
  getHttpUrl: vi
    .fn()
    .mockReturnValue({ baseUrl: 'http://localhost:3000', usingProxy: false }),
  getHeaders: vi.fn().mockReturnValue(new Map()),
  makeRequest: mockMakeRequest,
}));

import { getLockTickQueueName } from '@workflow/world';
import { createLockTick } from './lock-ticks.js';
import { createQueue } from './queue.js';

const T = 1_900_000_000_000; // on the 5 s grid

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_current');
  vi.stubEnv('VERCEL_REGION', 'sfo1');
  vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
  mockSend.mockResolvedValue({ messageId: 'msg_1' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('lock tick messages on the workflow queue', () => {
  const tickPayload = {
    __lockTick: true as const,
    id: 'lt:p1:07',
    deploymentId: 'dpl_current',
  };

  it('keys a tick by its id, not by a run, on the reserved flow topic', async () => {
    await createQueue().queue(getLockTickQueueName(), tickPayload, {
      deploymentId: 'dpl_current',
      idempotencyKey: `lock-tick:lt:p1:07:${T + 15_000}`,
      delaySeconds: 15,
    });
    expect(MockQueueClient).toHaveBeenCalledWith(
      expect.objectContaining({ deploymentId: 'dpl_current', region: 'sfo1' })
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
    const [topic, wrapper, options] = mockSend.mock.calls[0]!;
    // `$` becomes `-` in the physical topic, which the flow trigger's
    // `__wkf_workflow_*` covers; the wrapper keeps the logical name.
    expect(topic).toBe('__wkf_workflow_-lock-ticks');
    expect(wrapper).toEqual({
      payload: tickPayload,
      queueName: '__wkf_workflow_$lock-ticks',
      deploymentId: 'dpl_current',
    });
    expect(options).toMatchObject({
      idempotencyKey: `lock-tick:lt:p1:07:${T + 15_000}`,
      experimental_concurrencyKey: 'lock-tick:lt:p1:07',
      delaySeconds: 15,
    });
  });

  it('uses the queue namespace', async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'custom');
    await createQueue().queue(getLockTickQueueName(), tickPayload, {
      deploymentId: 'dpl_current',
    });
    expect(mockSend.mock.calls[0]![0]).toBe(
      '__custom_wkf_workflow_-lock-ticks'
    );
  });

  it('delivers a tick to the flow handler with its queue name', async () => {
    let callback:
      | ((message: unknown, metadata: unknown) => Promise<void>)
      | undefined;
    mockHandleCallback.mockImplementation((cb) => {
      callback = cb;
      return async () => new Response('ok');
    });
    const handler = vi.fn(async () => undefined);
    createQueue().createQueueHandler('__wkf_workflow_', handler);
    await callback?.(
      {
        payload: tickPayload,
        queueName: '__wkf_workflow_$lock-ticks',
        deploymentId: 'dpl_current',
      },
      { messageId: 'm1', deliveryCount: 1 }
    );
    expect(handler).toHaveBeenCalledWith(
      tickPayload,
      expect.objectContaining({
        queueName: '__wkf_workflow_$lock-ticks',
        messageId: 'm1',
        attempt: 1,
      })
    );
  });
});

describe('tick', () => {
  it('posts the tick to /v5/lock-ticks and reads the answer leniently', async () => {
    const handoff = {
      runId: 'wrun_a',
      correlationId: 'lock_a',
      fencingToken: 3,
      deploymentId: 'dpl_old',
      workflowName: 'wf',
    };
    mockMakeRequest.mockImplementation(async ({ schema }) =>
      schema.parse({
        lockHandoffs: [handoff, { runId: 'wrun_bad' }],
        next: { at: T + 5_000 },
      })
    );
    const tick = createLockTick({ token: 't' });
    expect(await tick({ id: 'lt:1', deploymentId: 'dpl_current' })).toEqual({
      lockHandoffs: [handoff],
      next: { at: T + 5_000 },
    });
    expect(mockMakeRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: '/v5/lock-ticks',
        options: { method: 'POST' },
        data: { id: 'lt:1', deploymentId: 'dpl_current' },
        config: { token: 't' },
      })
    );

    mockMakeRequest.mockImplementation(async ({ schema }) =>
      schema.parse({ next: { at: 'later' } })
    );
    expect(await tick({ id: 'lt:1', deploymentId: 'dpl_current' })).toEqual({
      lockHandoffs: [],
    });
  });

  it('surfaces a refusal as the World error', async () => {
    mockMakeRequest.mockRejectedValue(
      new WorkflowWorldError('bad id', { status: 400 })
    );
    await expect(
      createLockTick()({ id: 'lt:1', deploymentId: 'dpl_current' })
    ).rejects.toMatchObject({ status: 400 });
  });
});
