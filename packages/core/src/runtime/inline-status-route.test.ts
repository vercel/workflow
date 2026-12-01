import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRun: vi.fn(),
  getWorld: vi.fn(),
  readReturnValue: vi.fn(),
  getEntity: vi.fn(),
  listEvents: vi.fn(),
}));

// The workbench resolves its own workspace dependency. Core has no `workflow`
// dependency, so mock the export targets instead of a bare name from core.
vi.mock('../../../workflow/dist/api.js', () => ({ getRun: mocks.getRun }));
vi.mock('../../../workflow/dist/runtime.js', () => ({
  getWorld: mocks.getWorld,
}));

import { GET } from '../../../../workbench/nextjs-turbopack/app/api/inline-start/run/[runId]/route.js';

const runId = 'wrun_inline_status_test';
const pending = { status: 'running', completedAt: undefined };

function request(waitMs: number, signal?: AbortSignal) {
  return GET(
    new Request(
      `https://example.test/api/inline-start/run/${runId}?waitMs=${waitMs}`,
      {
        signal,
      }
    ),
    { params: Promise.resolve({ runId }) }
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.readReturnValue.mockReturnValue(new Promise(() => {}));
  mocks.getRun.mockImplementation(() => ({
    get returnValue() {
      return mocks.readReturnValue();
    },
  }));
  mocks.getEntity.mockResolvedValue(pending);
  mocks.listEvents.mockResolvedValue({ data: [] });
  mocks.getWorld.mockResolvedValue({
    runs: { get: mocks.getEntity },
    events: { list: mocks.listEvents },
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('inline status route bounded polling', () => {
  it('reads a pending run with waitMs=0 without starting return-value polling', async () => {
    const responsePromise = request(0);
    await vi.runAllTimersAsync();
    const response = await responsePromise;
    expect(await response.json()).toMatchObject({
      status: 'running',
      returnValue: null,
    });
    expect(mocks.readReturnValue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops pending-run polling at the deadline and leaves no background timer', async () => {
    const responsePromise = request(250);
    await vi.advanceTimersByTimeAsync(250);
    const response = await responsePromise;
    expect(await response.json()).toMatchObject({
      status: 'running',
      returnValue: null,
    });
    expect(mocks.readReturnValue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const readsAtReturn = mocks.getEntity.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.getEntity).toHaveBeenCalledTimes(readsAtReturn);
  });

  it('caps a caller-controlled wait at 60 seconds', async () => {
    const responsePromise = request(1_000_000_000);
    await vi.advanceTimersByTimeAsync(60_000);
    const response = await responsePromise;
    expect(await response.json()).toMatchObject({
      status: 'running',
      returnValue: null,
    });
    expect(mocks.readReturnValue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const readsAtReturn = mocks.getEntity.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.getEntity).toHaveBeenCalledTimes(readsAtReturn);
  }, 2000);

  it('reads the return value only after observing a terminal run', async () => {
    mocks.getEntity.mockResolvedValueOnce(pending).mockResolvedValue({
      status: 'completed',
      completedAt: new Date(1234),
    });
    mocks.readReturnValue.mockImplementation(() => {
      expect(mocks.getEntity).toHaveBeenCalledTimes(2);
      return Promise.resolve(42);
    });
    const responsePromise = request(1000);
    await vi.advanceTimersByTimeAsync(100);
    const response = await responsePromise;
    expect(await response.json()).toMatchObject({
      status: 'completed',
      returnValue: 42,
    });
    expect(mocks.readReturnValue).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops polling and clears its timer when the request aborts', async () => {
    const controller = new AbortController();
    const responsePromise = request(60_000, controller.signal);
    const settled = responsePromise.then(
      () => undefined,
      () => undefined
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await settled;
    expect(mocks.readReturnValue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const readsAtAbort = mocks.getEntity.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.getEntity).toHaveBeenCalledTimes(readsAtAbort);
  }, 2000);
});
