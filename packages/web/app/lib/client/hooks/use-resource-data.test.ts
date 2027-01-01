import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchSpanDetailResource,
  useWorkflowResourceData,
} from './use-resource-data';

vi.mock('@workflow/web-shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@workflow/web-shared')>()),
  hydrateResourceIOAsync: vi.fn(async <T>(x: T): Promise<T> => x),
  waitEventsToWaitEntity: vi.fn(),
}));

vi.mock('~/lib/rpc-client', () => ({
  fetchRun: vi.fn(),
  fetchStep: vi.fn(),
  fetchHook: vi.fn(),
  fetchEvent: vi.fn(),
  fetchEvents: vi.fn(),
}));

import {
  hydrateResourceIOAsync,
  waitEventsToWaitEntity,
} from '@workflow/web-shared';
import {
  type Event,
  type Step,
  slotToEventId,
  type WorkflowRun,
} from '@workflow/world';
import {
  fetchEvent,
  fetchEvents,
  fetchHook,
  fetchRun,
  fetchStep,
} from '~/lib/rpc-client';

const env = { SOME_VAR: 'test' };

const WORKFLOW_RUN: WorkflowRun = {
  runId: 'run-1',
  deploymentId: 'deployment-1',
  workflowName: 'workflow-1',
  input: {},
  createdAt: new Date(),
  updatedAt: new Date(),
  status: 'running',
  output: undefined,
  error: undefined,
  completedAt: undefined,
  specVersion: 1,
  executionContext: {},
  attributes: {},
  expiredAt: undefined,
  startedAt: undefined,
};

describe('step details from trace events', () => {
  const selection = {
    resource: 'step',
    runId: 'run-1',
    resourceId: 'step-1',
  } as const;
  const stepName = 'step//./workflow//example';
  const createdAt = new Date('2026-01-01T00:00:00Z');
  const input = new Uint8Array([1, 2, 3]);
  const output = new Uint8Array([4, 5, 6]);
  const error = new Uint8Array([7, 8, 9]);

  function event(
    slot: number,
    eventType: Event['eventType'],
    eventData: Record<string, unknown> = {}
  ): Event {
    return {
      runId: selection.runId,
      eventId: slotToEventId(slot),
      correlationId: selection.resourceId,
      eventType,
      createdAt,
      specVersion: 9,
      eventData: { stepName, ...eventData },
    } as Event;
  }

  const creation = event(1000, 'step_created', { input });
  const start = event(1001, 'step_started', { attempt: 1 });
  const completion = event(2000, 'step_completed', { result: output });
  const failure = event(2001, 'step_failed', { error });
  const retry = event(1900, 'step_retrying', { error, attempt: 1 });
  const legacyStep: Step = {
    runId: selection.runId,
    stepId: selection.resourceId,
    stepName,
    status: 'completed',
    attempt: 1,
    createdAt,
    updatedAt: createdAt,
    input,
    output,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchStep).mockResolvedValue({ success: true, data: legacyStep });
  });

  it('fetches only the creation and first terminal event, then uses the run hydrator', async () => {
    vi.mocked(fetchEvent)
      .mockResolvedValueOnce({ success: true, data: creation })
      .mockResolvedValueOnce({ success: true, data: completion });
    const encryptionKey = new Uint8Array([9]);
    const hydrate = vi.fn();

    const result = await fetchSpanDetailResource(env, selection, {
      stepTrace: {
        events: [failure, start, completion, creation],
        expiredAt: new Date('2099-01-01T00:00:00Z'),
      },
      encryptionKey,
      stateHydrator: {
        async hydrate<T>(value: T, key?: Uint8Array): Promise<T> {
          hydrate(value, key);
          return value;
        },
      },
    });

    expect(fetchEvent).toHaveBeenCalledTimes(2);
    expect(fetchEvent).toHaveBeenCalledWith(
      env,
      selection.runId,
      creation.eventId,
      'all'
    );
    expect(fetchEvent).toHaveBeenCalledWith(
      env,
      selection.runId,
      completion.eventId,
      'all'
    );
    expect(fetchStep).not.toHaveBeenCalled();
    expect(result).toMatchObject({ input, output, status: 'completed' });
    expect(hydrate).toHaveBeenCalledExactlyOnceWith(result, encryptionKey);
  });

  it('loads the input and error for a failed inline step', async () => {
    const inline = event(1000, 'step_started', { input, inline: true });
    vi.mocked(fetchEvent)
      .mockResolvedValueOnce({ success: true, data: inline })
      .mockResolvedValueOnce({ success: true, data: failure });

    await expect(
      fetchSpanDetailResource(env, selection, {
        stepTrace: { events: [inline, failure] },
      })
    ).resolves.toMatchObject({ input, error, status: 'failed' });
    expect(fetchStep).not.toHaveBeenCalled();
  });

  it.each([
    ['older specs', [{ ...creation, specVersion: 8 }, completion], undefined],
    ['an in-progress step', [creation, start], undefined],
    ['a partial trace', [start, completion], undefined],
    ['a step waiting to retry', [creation, start, retry], undefined],
    [
      'a step completed after retry',
      [creation, start, retry, completion],
      undefined,
    ],
    ['expired payloads', [creation, completion], new Date('2000-01-01')],
  ] as const)('keeps the step lookup for %s', async (_, events, expiredAt) => {
    await expect(
      fetchSpanDetailResource(env, selection, {
        stepTrace: { events, expiredAt },
      })
    ).resolves.toEqual(legacyStep);
    expect(fetchStep).toHaveBeenCalledExactlyOnceWith(
      env,
      selection.runId,
      selection.resourceId,
      'all'
    );
    expect(fetchEvent).not.toHaveBeenCalled();
  });

  it('falls back when the outcome event belongs to a different step', async () => {
    vi.mocked(fetchEvent)
      .mockResolvedValueOnce({ success: true, data: creation })
      .mockResolvedValueOnce({
        success: true,
        data: { ...completion, correlationId: 'other-step' },
      });

    await expect(
      fetchSpanDetailResource(env, selection, {
        stepTrace: { events: [creation, start, completion] },
      })
    ).resolves.toEqual(legacyStep);
  });

  it('falls back when an event payload cannot be fetched', async () => {
    vi.mocked(fetchEvent)
      .mockResolvedValueOnce({ success: true, data: creation })
      .mockRejectedValueOnce(new Error('event unavailable'));

    await expect(
      fetchSpanDetailResource(env, selection, {
        stepTrace: { events: [creation, start, completion] },
      })
    ).resolves.toEqual(legacyStep);
    expect(fetchStep).toHaveBeenCalledTimes(1);
  });
});

describe('useWorkflowResourceData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows run data after loading', async () => {
    vi.mocked(fetchRun).mockResolvedValue({
      success: true,
      data: WORKFLOW_RUN,
    });

    const { result } = renderHook(() =>
      useWorkflowResourceData(env, 'run', 'run-1')
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.data).toEqual(WORKFLOW_RUN);
    expect(result.current.error).toBeNull();
  });

  it('shows error when run fetch fails', async () => {
    vi.mocked(fetchRun).mockResolvedValue({
      success: false,
      error: {
        message: 'not found',
        layer: 'API' as const,
        cause: 'missing',
        request: { operation: 'fetchRun', params: {} },
      },
    });

    const { result } = renderHook(() =>
      useWorkflowResourceData(env, 'run', 'run-1')
    );

    await waitFor(() => {
      expect(result.current.error).not.toBeNull();
    });

    expect(result.current.error?.message).toBe('not found');
  });

  it('shows hook data after loading', async () => {
    const hook = {
      hookId: 'hook-1',
      runId: 'run-1',
      type: 'wait',
      status: 'pending',
      createdAt: new Date(),
      updatedAt: new Date(),
      url: 'https://example.com',
      token: 'tok-1',
    };
    vi.mocked(fetchHook).mockResolvedValue({
      success: true,
      data: hook as any,
    });

    const { result } = renderHook(() =>
      useWorkflowResourceData(env, 'hook', 'hook-1')
    );

    await waitFor(() => {
      expect(result.current.data).not.toBeNull();
    });

    expect(result.current.data).toEqual(hook);
    expect(result.current.error).toBeNull();
  });

  it('hydrates step data through the async path without an encryption key', async () => {
    const rawStep = {
      runId: 'run-1',
      stepId: 'step-1',
      stepName: 'step-1',
      status: 'failed',
      input: new Uint8Array([1, 2, 3]),
      error: new Uint8Array([122, 115, 116, 100]),
      attempt: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      specVersion: 5,
    } as Step;
    const hydratedStep = {
      ...rawStep,
      error: new Error('Fatal step error'),
    } as Step;

    vi.mocked(fetchStep).mockResolvedValue({
      success: true,
      data: rawStep,
    });
    vi.mocked(hydrateResourceIOAsync).mockResolvedValueOnce(hydratedStep);

    await expect(
      fetchSpanDetailResource(env, {
        resource: 'step',
        resourceId: 'step-1',
        runId: 'run-1',
      })
    ).resolves.toBe(hydratedStep);

    expect(hydrateResourceIOAsync).toHaveBeenCalledWith(rawStep, undefined);
  });

  it('shows sleep entity constructed from events', async () => {
    const events = [
      {
        eventId: 'e1',
        type: 'sleep_scheduled',
        correlationId: 'sleep-corr-1',
        data: {},
      },
      {
        eventId: 'e2',
        type: 'other_event',
        correlationId: 'other-id',
        data: {},
      },
    ];
    vi.mocked(fetchEvents).mockResolvedValue({
      success: true,
      data: { data: events, cursor: undefined, hasMore: false } as any,
    });
    vi.mocked(waitEventsToWaitEntity).mockReturnValue({ id: 'sleep-1' } as any);

    const { result } = renderHook(() =>
      useWorkflowResourceData(env, 'sleep', 'sleep-corr-1', { runId: 'run-1' })
    );

    await waitFor(() => {
      expect(result.current.data).not.toBeNull();
    });

    expect(result.current.data).toEqual({ id: 'sleep-1' });
    expect(result.current.error).toBeNull();
  });

  it('shows error when sleep event data is missing', async () => {
    vi.mocked(fetchEvents).mockResolvedValue({
      success: true,
      data: { data: [], cursor: undefined, hasMore: false } as any,
    });
    vi.mocked(waitEventsToWaitEntity).mockReturnValue(null);

    const { result } = renderHook(() =>
      useWorkflowResourceData(env, 'sleep', 'sleep-corr-1', { runId: 'run-1' })
    );

    await waitFor(() => {
      expect(result.current.error).not.toBeNull();
    });

    expect(result.current.error?.message).toContain(
      'missing required event data'
    );
  });

  it('returns null data and stays idle when disabled', async () => {
    const { result } = renderHook(() =>
      useWorkflowResourceData(env, 'run', 'run-1', { enabled: false })
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.data).toBeNull();
    expect(result.current.error).toBeNull();
  });
});
