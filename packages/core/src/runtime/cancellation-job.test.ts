import type { CancellationJobSnapshot, World } from '@workflow/world';
import { createWorld } from '@workflow/world-vercel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCancellationJob,
  getCancellationJobInWorld,
  startCancellationJob,
  startCancellationJobInWorld,
} from './cancellation-job.js';
import { setWorld } from './world.js';

const jobId = 'wrun_01K4BZQ5T2J8HXFM6WD3PNAVCE';
const runId = 'wrun_01K4BZQ5T2J8HXFM6WD3PNAVCF';
const pending: CancellationJobSnapshot = {
  jobId,
  status: 'pending',
  sequence: 0,
  total: null,
  processed: 0,
  cancelled: 0,
  alreadyCancelled: 0,
  notCancellable: 0,
  notFound: 0,
  failed: 0,
  truncated: false,
};
const running = {
  ...pending,
  sequence: 1,
  status: 'running',
  total: 50_000,
} as const;
const completed = {
  ...running,
  sequence: 2,
  status: 'completed',
  processed: 50_000,
  cancelled: 50_000,
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
});

it('submits once to the configured World and reattaches by ID without listing runs', async () => {
  const start = vi.fn().mockResolvedValue(pending);
  const get = vi
    .fn()
    .mockResolvedValueOnce(running)
    .mockResolvedValueOnce(completed);
  const list = vi.fn();
  const world = {
    specVersion: 9,
    cancellationJobs: { start, get },
    runs: { list },
  } as unknown as World;
  setWorld(world);
  const random = vi.spyOn(globalThis.crypto, 'randomUUID');
  const request = {
    workflowName: 'workflow//./orders//submit',
    limit: 50_000,
    cancelReason: 'shutdown',
  };
  const job = await startCancellationJob(request);
  expect(random).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith({
    ...request,
    idempotencyKey: random.mock.results[0].value,
  });
  expect(job.jobId).toBe(jobId);
  expect(job.initialStatus).toEqual(pending);
  expect(get).not.toHaveBeenCalled();
  await expect(job.getStatus()).resolves.toEqual(running);
  await expect(getCancellationJob(jobId).getStatus()).resolves.toEqual(
    completed
  );
  expect(get).toHaveBeenCalledWith(jobId);
  expect(start).toHaveBeenCalledTimes(1);
  expect(list).not.toHaveBeenCalled();

  const byId = {
    runIds: [runId],
    idempotencyKey: 'e04a56ef-6bf0-494b-9bb2-5b0ad67e1028',
  };
  await startCancellationJobInWorld(world, byId);
  expect(start).toHaveBeenLastCalledWith(byId);
  expect(random).toHaveBeenCalledTimes(1);
  const wider = { ...request, status: 'running' };
  await expect(startCancellationJobInWorld(world, wider)).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(2);
});

it('never falls back to synchronous cancellation on an unsupported World', async () => {
  const runs = { list: vi.fn(), cancelMany: vi.fn() };
  const world = { runs } as unknown as World;
  await expect(
    startCancellationJobInWorld(world, { runIds: [runId] })
  ).rejects.toThrow('does not support');
  await expect(
    getCancellationJobInWorld(world, jobId).getStatus()
  ).rejects.toThrow('does not support');
  expect(runs.list).not.toHaveBeenCalled();
  expect(runs.cancelMany).not.toHaveBeenCalled();
});

const line = (snapshot: CancellationJobSnapshot) =>
  `${JSON.stringify(snapshot)}\n`;
const live = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, {
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
  });

describe('deferred cancellation over the Vercel World', () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const base = 'https://jobs.test/v1/workflow/v4/runs/cancel/jobs';
  const streamUrl = `${base}/${jobId}/stream`;
  beforeEach(() => {
    vi.stubGlobal('fetch', fetch.mockReset());
    vi.stubEnv('WORKFLOW_VERCEL_BACKEND_URL', undefined);
    setWorld(
      createWorld({
        // Explicit dispatcher keeps all requests on the mocked fetch path.
        dispatcher: {},
        vercelApiUrl: 'https://jobs.test',
        projectConfig: {
          projectId: 'prj_test',
          teamId: 'team_test',
          environment: 'preview',
        },
      })
    );
  });

  it('replays complete lines, resumes a cut frame from the last sequence and suppresses duplicates', async () => {
    const failed = {
      ...running,
      status: 'failed',
      sequence: 2,
      error: 'échec',
    } as const;
    const data = new TextEncoder().encode(
      `\r\n${line(running)}${line(failed)}`
    );
    const split = data.indexOf(0xc3) + 1;
    fetch
      .mockResolvedValueOnce(live(`${line(pending)}${line(running)}{"seq`))
      .mockResolvedValueOnce(
        live(
          new ReadableStream({
            start(controller) {
              controller.enqueue(data.slice(0, split));
              controller.enqueue(data.slice(split));
              // No EOF: seeing the failed snapshot must stop the reader.
            },
          })
        )
      );
    const stream = getCancellationJob(jobId).getReadable();
    expect(fetch).not.toHaveBeenCalled();
    const snapshots = [];
    for await (const snapshot of stream) snapshots.push(snapshot);
    expect(snapshots).toEqual([pending, running, failed]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      streamUrl,
      `${streamUrl}?after=1`,
    ]);
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('accept')).toBe('application/x-ndjson');
      expect(headers.get('x-vercel-environment')).toBe('preview');
      expect(headers.get('x-vercel-project-id')).toBe('prj_test');
    }
  });

  it('resumes a clean nonterminal EOF and accepts a final record without a newline', async () => {
    fetch
      .mockResolvedValueOnce(live(line(pending)))
      .mockResolvedValueOnce(live(JSON.stringify(completed)));
    const snapshots = [];
    for await (const row of getCancellationJob(jobId).getReadable())
      snapshots.push(row);
    expect(snapshots).toEqual([pending, completed]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      streamUrl,
      `${streamUrl}?after=0`,
    ]);
  });

  it('reconnects on a broken response body without losing a zero cursor', async () => {
    fetch
      .mockResolvedValueOnce(
        live(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('lost connection'));
            },
          })
        )
      )
      .mockResolvedValueOnce(live(line(completed)));
    const reader = getCancellationJob(jobId)
      .getReadable({ after: 0 })
      .getReader();
    await expect(reader.read()).resolves.toEqual({
      value: completed,
      done: false,
    });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${streamUrl}?after=0`,
      `${streamUrl}?after=0`,
    ]);
  });

  it('closes without replay when the supplied cursor already covers the terminal update', async () => {
    fetch
      .mockResolvedValueOnce(live(''))
      .mockResolvedValueOnce(Response.json(completed));
    const reader = getCancellationJob(jobId)
      .getReadable({ after: 2 })
      .getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect((fetch.mock.calls[1][0] as Request).url).toBe(`${base}/${jobId}`);
  });

  it.each([
    'reader',
    'signal',
  ])('aborts an active read via %s without restarting or stopping the job', async (how) => {
    const cancel = vi.fn();
    fetch.mockResolvedValueOnce(
      live(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(line(pending)));
          },
          cancel,
        })
      )
    );
    const controller = new AbortController();
    const reader = getCancellationJob(jobId)
      .getReadable({ signal: controller.signal })
      .getReader();
    await reader.read();
    const next = reader.read();
    if (how === 'reader') {
      await reader.cancel();
      await expect(next).resolves.toMatchObject({ done: true });
    } else {
      controller.abort();
      await expect(next).rejects.toMatchObject({ name: 'AbortError' });
    }
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid IDs and cursors, and makes no request when already aborted', async () => {
    expect(() => getCancellationJob('not-a-run-id')).toThrow();
    const job = getCancellationJob(jobId);
    for (const after of [-2, 0.5, Number.NaN])
      expect(() => job.getReadable({ after })).toThrow(/after/);
    await expect(
      job.getReadable({ signal: AbortSignal.abort() }).getReader().read()
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    'not json\n',
    line({ ...pending, jobId: runId }),
    line({ ...pending, sequence: -1 }),
  ])('rejects malformed or mismatched complete records without retrying (#%#)', async (body) => {
    fetch.mockResolvedValueOnce(live(body));
    await expect(
      getCancellationJob(jobId).getReadable().getReader().read()
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry permanent HTTP errors', async () => {
    fetch.mockResolvedValueOnce(new Response('forbidden', { status: 403 }));
    await expect(
      getCancellationJob(jobId).getReadable().getReader().read()
    ).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
