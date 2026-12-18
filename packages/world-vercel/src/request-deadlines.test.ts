/**
 * Every World request ends by its deadline even when aborting it does
 * nothing. Each case holds a request the way production did (a `fetch` that
 * never settles and ignores its signal, or a response body that never yields
 * and ignores `cancel`) and proves the caller's wait still ends on time, with
 * the error its retry path recognizes.
 */
import { StreamError, WorkflowWorldError } from '@workflow/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { undiciRequest } = vi.hoisted(() => ({ undiciRequest: vi.fn() }));

// Snapshot saves use `undici.request()` rather than `fetch` (see snapshots.ts).
vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  request: undiciRequest,
}));

import { fetchRunKey } from './encryption.js';
import { getEventV4 } from './events-v4.js';
import { V4_FRAME_CONTENT_TYPE } from './frames.js';
import { NODE_HTTP_ENV_VAR } from './http-client.js';
import { instrumentedFetch } from './http-core.js';
import { createResolveLatestDeploymentId } from './resolve-latest-deployment.js';
import { RESPONSE_DEADLINE_CODE } from './response-deadline.js';
import {
  createSnapshotsStorage,
  getSnapshotTransferTimeoutMs,
} from './snapshots.js';
import {
  closeStreamSessionOverHttp,
  createStreamer,
  writeStreamSessionOverHttp,
} from './streamer.js';
import { makeRequest } from './utils.js';

const REQUEST_TIMEOUT_MS = 10_000;
// `dispatcher` keeps every request on `fetch`, which the tests replace.
const CONFIG = { token: 'test-token', dispatcher: {} };
const METADATA = { eventsCursor: 'c', createdAt: new Date(0) };

const never = <T>() => new Promise<T>(() => {});

/** A `fetch` that never settles and ignores its abort signal. */
function holdFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(() => never());
}

/** A response whose body never yields a chunk and ignores `cancel`. */
function stalledBodyResponse(status = 200): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      pull: () => never(),
      cancel: () => never(),
    }),
    { status }
  );
}

/** A `fetch` that answers at once with a body that then stalls. */
function stallBody(status = 200) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => stalledBodyResponse(status));
}

const realTick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Runs `start`, waits until the transport has been called, and checks that
 * the wait is still pending just before `deadlineMs` and has rejected at it.
 */
async function rejectionAt(
  deadlineMs: number,
  transport: { mock: { calls: unknown[] } },
  start: () => Promise<unknown>
): Promise<unknown> {
  const PENDING = Symbol('pending');
  let outcome: unknown = PENDING;
  start().then(
    () => {
      outcome = 'resolved';
    },
    (error: unknown) => {
      outcome = error;
    }
  );
  // Let the request reach its transport before the clock moves.
  for (let i = 0; transport.mock.calls.length === 0; i++) {
    if (i > 200) throw new Error('the request never reached its transport');
    await realTick();
  }
  for (let i = 0; i < 5; i++) await realTick();
  await vi.advanceTimersByTimeAsync(deadlineMs - 1);
  for (let i = 0; i < 5; i++) await realTick();
  expect(outcome).toBe(PENDING);
  await vi.advanceTimersByTimeAsync(1);
  for (let i = 0; i < 5; i++) await realTick();
  expect(outcome).not.toBe(PENDING);
  return outcome;
}

const expectWorldTimeout = (error: unknown, label: string) => {
  expect(error).toBeInstanceOf(WorkflowWorldError);
  expect(error).toMatchObject({ code: 'TIMEOUT' });
  expect((error as Error).message).toContain(label);
};

const expectStreamTimeout = (error: unknown) => {
  expect(StreamError.is(error)).toBe(true);
  expect((error as Error).cause).toMatchObject({
    name: 'TimeoutError',
    code: RESPONSE_DEADLINE_CODE,
  });
};

beforeEach(() => {
  vi.stubEnv(NODE_HTTP_ENV_VAR, '0');
  vi.stubEnv('WORKFLOW_REQUEST_TIMEOUT_MS', String(REQUEST_TIMEOUT_MS));
  vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_current');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  undiciRequest.mockReset();
});

describe('snapshot request deadlines', () => {
  it('ends a save whose upload gets no response', async () => {
    undiciRequest.mockImplementation(() => never());
    const error = await rejectionAt(
      getSnapshotTransferTimeoutMs(),
      undiciRequest,
      () =>
        createSnapshotsStorage(CONFIG).save(
          'wrun_1',
          new Uint8Array([1]),
          METADATA
        )
    );
    expectWorldTimeout(error, 'PUT /v2/runs/wrun_1/snapshot');
    expect(getSnapshotTransferTimeoutMs()).toBe(2 * REQUEST_TIMEOUT_MS);
  });

  it('ends a save whose response body stalls', async () => {
    undiciRequest.mockImplementation(async () => ({
      statusCode: 200,
      body: { text: () => never(), destroy() {} },
    }));
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, undiciRequest, () =>
      createSnapshotsStorage(CONFIG).save(
        'wrun_1',
        new Uint8Array([1]),
        METADATA
      )
    );
    expectWorldTimeout(error, 'PUT /v2/runs/wrun_1/snapshot');
  });

  it('ends a load that gets no response', async () => {
    const error = await rejectionAt(
      getSnapshotTransferTimeoutMs(),
      holdFetch(),
      () => createSnapshotsStorage(CONFIG).load('wrun_1')
    );
    expectWorldTimeout(error, 'GET /v2/runs/wrun_1/snapshot');
  });

  it('ends a load whose envelope stops arriving', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, stallBody(), () =>
      createSnapshotsStorage(CONFIG).load('wrun_1')
    );
    expectWorldTimeout(error, 'GET /v2/runs/wrun_1/snapshot');
  });

  it('ends a delete that gets no response', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), () =>
      createSnapshotsStorage(CONFIG).delete('wrun_1')
    );
    expectWorldTimeout(error, 'DELETE /v2/runs/wrun_1/snapshot');
  });
});

describe('run key request deadlines', () => {
  const fetchKey = () =>
    fetchRunKey('dpl_other', 'prj_1', 'wrun_1', CONFIG).then(() => undefined);

  it('ends a run-key fetch that gets no response', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), fetchKey);
    expectWorldTimeout(error, 'GET');
    expect((error as Error).message).toContain('/v1/workflow/run-key/');
  });

  it('ends a run-key fetch whose body stalls', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, stallBody(), fetchKey);
    expectWorldTimeout(error, 'response body stalled');
  });
});

describe('deployment lookup deadlines', () => {
  it('ends a latest-deployment lookup that gets no response', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), () =>
      createResolveLatestDeploymentId(CONFIG)()
    );
    expectWorldTimeout(error, '/v1/workflow/resolve-latest-deployment/');
  });

  it('ends a latest-deployment lookup whose body stalls', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, stallBody(), () =>
      createResolveLatestDeploymentId(CONFIG)()
    );
    expectWorldTimeout(error, 'response body stalled');
  });

  it('ends a source-deployment lookup that gets no response', async () => {
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', '');
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), () =>
      createResolveLatestDeploymentId({
        ...CONFIG,
        projectConfig: { projectId: 'prj_1', environment: 'production' },
      })()
    );
    expectWorldTimeout(error, '/v6/deployments');
  });
});

describe('stream request deadlines', () => {
  const { streams } = createStreamer(CONFIG);

  it.each([
    ['write', () => streams.write('wrun_1', 'out', 'chunk')],
    ['writeMulti', () => streams.writeMulti?.('wrun_1', 'out', ['a', 'b'])],
    ['close', () => streams.close('wrun_1', 'out')],
    ['list', () => streams.list('wrun_1')],
    [
      'get (the wait for the live read to open)',
      () => streams.get('wrun_1', 'out'),
    ],
  ])('ends a %s that gets no response', async (_name, call) => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), () =>
      Promise.resolve(call())
    );
    expectStreamTimeout(error);
  });

  it.each([
    ['write', () => streams.write('wrun_1', 'out', 'chunk')],
    ['close', () => streams.close('wrun_1', 'out')],
  ])('ends a %s whose response body stalls', async (_name, call) => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, stallBody(), call);
    expectStreamTimeout(error);
  });

  // The default stream dispatcher re-sends an append itself (429s and
  // pre-connect failures); each attempt runs under its own deadline.
  it('ends a write on the default dispatcher, which retries appends', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), () =>
      createStreamer({ token: 'test-token' }).streams.write(
        'wrun_1',
        'out',
        'chunk'
      )
    );
    expectStreamTimeout(error);
  });

  it.each([
    ['write', () => writeStreamSessionOverHttp('wrun_1', 'out', ['a'], CONFIG)],
    ['close', () => closeStreamSessionOverHttp('wrun_1', 'out', CONFIG)],
  ])('ends a write-session HTTP %s that gets no response', async (_name, call) => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, holdFetch(), call);
    expectWorldTimeout(error, 'PUT');
  });

  // The live read is the one body that must outlast every deadline: it stays
  // open, and may sit idle, for as long as the stream does.
  it('leaves an open live read alone, however long it sits idle', async () => {
    stallBody();
    const body = await streams.get('wrun_1', 'out');
    const read = body.getReader().read();
    let settled = false;
    read.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await vi.advanceTimersByTimeAsync(10 * REQUEST_TIMEOUT_MS);
    for (let i = 0; i < 5; i++) await realTick();
    expect(settled).toBe(false);
  });
});

describe('response body deadlines', () => {
  it('ends a makeRequest whose response body stalls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: () => never(),
            cancel: () => never(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    const { z } = await import('zod');
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, fetchSpy, () =>
      makeRequest({
        endpoint: '/v2/runs/wrun_1',
        config: CONFIG,
        schema: z.unknown(),
      })
    );
    expectWorldTimeout(error, 'GET /v2/runs/wrun_1');
    // Not re-sent: one attempt already used the whole deadline.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('ends a makeRequest whose error response body stalls', async () => {
    const { z } = await import('zod');
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, stallBody(500), () =>
      makeRequest({
        endpoint: '/v2/runs/wrun_1',
        method: 'POST',
        config: CONFIG,
        schema: z.unknown(),
      })
    );
    // The status is known, so it is what surfaces, without the body.
    expect(error).toBeInstanceOf(WorkflowWorldError);
    expect(error).toMatchObject({ status: 500 });
  });

  it('ends an instrumentedFetch error-body read that stalls', async () => {
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, stallBody(503), () =>
      instrumentedFetch({
        method: 'GET',
        url: 'https://workflow.example/v4/events',
        headers: new Headers(),
        peerService: 'workflow-server',
        dispatcher: {},
        timeoutMs: null,
        buildError: async (response) => new Error(await response.text()),
      })
    );
    expectWorldTimeout(error, 'response body timed out');
  });

  it('ends an events read whose response body stalls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: () => never(),
            cancel: () => never(),
          }),
          { status: 200, headers: { 'Content-Type': V4_FRAME_CONTENT_TYPE } }
        )
    );
    const error = await rejectionAt(REQUEST_TIMEOUT_MS, fetchSpy, () =>
      getEventV4('wrun_1', 'evnt_1', 'resolve', CONFIG)
    );
    expectStreamTimeout(error);
  });

  it('bounds silence, not the whole body, on an idle-bounded read', async () => {
    let push: ((chunk: Uint8Array | null) => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) =>
              new Promise<void>((resolve) => {
                push = (chunk) => {
                  if (chunk) controller.enqueue(chunk);
                  else controller.close();
                  resolve();
                };
              }),
          })
        )
    );
    const response = await instrumentedFetch({
      method: 'GET',
      url: 'https://workflow.example/v2/thing',
      headers: new Headers(),
      peerService: 'workflow-server',
      dispatcher: {},
      timeoutMs: null,
      bodyIdleTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    const text = response.text();
    // Three chunks, each just inside the deadline: 3x the deadline in all.
    for (const part of ['a', 'b', 'c']) {
      for (let i = 0; i < 5; i++) await realTick();
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
      push?.(new TextEncoder().encode(part));
    }
    for (let i = 0; i < 5; i++) await realTick();
    push?.(null);
    await expect(text).resolves.toBe('abc');
  });
});
