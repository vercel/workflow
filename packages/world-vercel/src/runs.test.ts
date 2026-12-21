import { ThrottleError, WorkflowWorldError } from '@workflow/errors';
import { decode, encode } from 'cbor-x';
import { MockAgent } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import {
  cancelWorkflowRuns,
  deleteWorkflowRunsData,
  getWorkflowRun,
  getWorkflowRuns,
  listWorkflowRuns,
} from './runs.js';
import {
  markRunsListDeprecationWarned,
  RUNS_LIST_DEPRECATION_MESSAGE,
  RUNS_LIST_DEPRECATION_WARNING_CODE,
  resetRunsListDeprecationWarningForTest,
} from './runs-list-deprecation.js';
import { WORKFLOW_SERVER_URL_OVERRIDE } from './utils.js';

const ORIGIN = WORKFLOW_SERVER_URL_OVERRIDE || 'https://vercel-workflow.com';

describe('listWorkflowRuns', () => {
  it('rejects an array of statuses client-side without issuing a request', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    await expect(
      listWorkflowRuns(
        { status: ['pending', 'running'] },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(/does not support an array of statuses/);

    // No interceptors registered — a network attempt would throw a distinct
    // "not mocked" error, so reaching here means no request was made.
    agent.assertNoPendingInterceptors();
  });

  it('stays silent once a caller marks the warning as emitted', async () => {
    resetRunsListDeprecationWarningForTest();
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    try {
      markRunsListDeprecationWarned();
      // The array-status rejection runs after the warning, without a request.
      await expect(
        listWorkflowRuns(
          { status: ['pending', 'running'] },
          { token: 'test-token', dispatcher: new MockAgent() }
        )
      ).rejects.toThrow(/does not support an array of statuses/);

      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
      resetRunsListDeprecationWarningForTest();
    }
  });

  it('emits one DeprecationWarning per process across calls', async () => {
    resetRunsListDeprecationWarningForTest();
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    try {
      const agent = new MockAgent();
      agent.disableNetConnect();
      agent
        .get(ORIGIN)
        .intercept({
          path: '/api/v2/runs?remoteRefBehavior=lazy',
          method: 'GET',
        })
        .reply(200, () => encode({ data: [], cursor: null, hasMore: false }), {
          headers: { 'content-type': 'application/cbor' },
        })
        .times(2);
      const config = { token: 'test-token', dispatcher: agent };

      await listWorkflowRuns({ resolveData: 'none' }, config);
      await listWorkflowRuns({ resolveData: 'none' }, config);

      expect(emitWarning).toHaveBeenCalledTimes(1);
      expect(emitWarning).toHaveBeenCalledWith(RUNS_LIST_DEPRECATION_MESSAGE, {
        type: 'DeprecationWarning',
        code: RUNS_LIST_DEPRECATION_WARNING_CODE,
      });
      expect(RUNS_LIST_DEPRECATION_MESSAGE).toContain(
        'world.analytics.runs.list()'
      );
      expect(RUNS_LIST_DEPRECATION_MESSAGE).toContain(
        'https://workflow-sdk.dev/docs/api-reference/workflow-runtime/world/storage#runslist'
      );
      agent.assertNoPendingInterceptors();
    } finally {
      emitWarning.mockRestore();
      resetRunsListDeprecationWarningForTest();
    }
  });
});

describe('getWorkflowRuns', () => {
  it('delegates to getWorkflowRun for unique IDs, preserves input order, and returns null for missing runs', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get(ORIGIN)
      .intercept({
        path: '/api/v2/runs/wrun_first?remoteRefBehavior=lazy',
        method: 'GET',
      })
      .reply(200, {
        runId: 'wrun_first',
        status: 'running',
        deploymentId: 'dpl_1',
        workflowName: 'test-workflow',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

    agent
      .get(ORIGIN)
      .intercept({
        path: '/api/v2/runs/wrun_missing?remoteRefBehavior=lazy',
        method: 'GET',
      })
      .reply(404);

    const runs = await getWorkflowRuns(
      ['wrun_first', 'wrun_missing', 'wrun_first'],
      { resolveData: 'none' },
      { token: 'test-token', dispatcher: agent }
    );

    expect(runs.map((run) => run?.runId ?? null)).toEqual([
      'wrun_first',
      null,
      'wrun_first',
    ]);
    expect(runs[0]?.input).toBeUndefined();
    agent.assertNoPendingInterceptors();
  });
});

describe('run reads of dynamic workflow code', () => {
  const code = new Uint8Array([10, 10, 10]);
  /** A gzip-prefixed payload that throws if anything tries to decompress it. */
  const corruptCompressedCode = new Uint8Array([
    ...new TextEncoder().encode('gzip'),
    1,
    2,
    3,
  ]);

  function dynamicRun(dynamicWorkflowCode: Uint8Array) {
    return {
      runId: 'wrun_dynamic',
      status: 'running',
      deploymentId: 'dpl_1',
      workflowName:
        'workflow//dynamic/0123456789abcdef0123456789abcdef//workflow',
      dynamicWorkflowCode,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
  }

  function agentReturningRun(
    remoteRefBehavior: 'lazy' | 'resolve',
    dynamicWorkflowCode = code
  ) {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get(ORIGIN)
      .intercept({
        path: `/api/v2/runs/wrun_dynamic?remoteRefBehavior=${remoteRefBehavior}`,
        method: 'GET',
      })
      .reply(200, () => encode(dynamicRun(dynamicWorkflowCode)), {
        headers: { 'content-type': 'application/cbor' },
      });
    return agent;
  }

  it("omits the code with resolveData: 'none' without decompressing it", async () => {
    const agent = agentReturningRun('lazy', corruptCompressedCode);

    const run = await getWorkflowRun(
      'wrun_dynamic',
      { resolveData: 'none' },
      { token: 'test-token', dispatcher: agent }
    );

    expect(run).not.toHaveProperty('dynamicWorkflowCode');
    agent.assertNoPendingInterceptors();
  });

  it("omits the code from a resolveData: 'none' list without decompressing it", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get(ORIGIN)
      .intercept({
        path: '/api/v2/runs?remoteRefBehavior=lazy',
        method: 'GET',
      })
      .reply(
        200,
        () =>
          encode({
            data: [dynamicRun(corruptCompressedCode)],
            cursor: null,
            hasMore: false,
          }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    const runs = await listWorkflowRuns(
      { resolveData: 'none' },
      { token: 'test-token', dispatcher: agent }
    );

    expect(runs.data).toHaveLength(1);
    expect(runs.data[0]).not.toHaveProperty('dynamicWorkflowCode');
    agent.assertNoPendingInterceptors();
  });

  it("classifies corrupt code on resolveData: 'all' as a contract error", async () => {
    const agent = agentReturningRun('resolve', corruptCompressedCode);

    await expect(
      getWorkflowRun(
        'wrun_dynamic',
        { resolveData: 'all' },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toMatchObject({ code: 'WORLD_CONTRACT_ERROR' });
    agent.assertNoPendingInterceptors();
  });

  it("returns the code with resolveData: 'all'", async () => {
    const agent = agentReturningRun('resolve');

    const run = await getWorkflowRun(
      'wrun_dynamic',
      { resolveData: 'all' },
      { token: 'test-token', dispatcher: agent }
    );

    expect(run.dynamicWorkflowCode).toEqual(code);
    agent.assertNoPendingInterceptors();
  });
});

describe('cancelWorkflowRuns', () => {
  it('issues a single POST /v4/runs/cancel with the run IDs and cancelReason', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    let requestCount = 0;
    let capturedBody: unknown;

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/cancel', method: 'POST' })
      .reply(
        200,
        (opts: { body?: unknown }) => {
          requestCount++;
          capturedBody = decode(new Uint8Array(opts.body as ArrayBufferLike));
          return encode({
            summary: {
              requested: 2,
              cancelled: 1,
              alreadyCancelled: 0,
              notCancellable: 0,
              notFound: 1,
              failed: 0,
            },
            results: [
              { runId: 'wrun_a', outcome: 'cancelled' },
              { runId: 'wrun_b', outcome: 'not_found' },
            ],
          });
        },
        { headers: { 'content-type': 'application/cbor' } }
      );

    const result = await cancelWorkflowRuns(
      { runIds: ['wrun_a', 'wrun_b'], cancelReason: 'cleanup' },
      { token: 'test-token', dispatcher: agent }
    );

    expect(requestCount).toBe(1);
    expect(capturedBody).toEqual({
      runIds: ['wrun_a', 'wrun_b'],
      cancelReason: 'cleanup',
    });
    expect(result.summary.cancelled).toBe(1);
    expect(result.results.map((r) => r.runId)).toEqual(['wrun_a', 'wrun_b']);
    agent.assertNoPendingInterceptors();
  });

  it('reorders backend results to match the requested runId order', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/cancel', method: 'POST' })
      .reply(
        200,
        () =>
          encode({
            summary: {
              requested: 2,
              cancelled: 2,
              alreadyCancelled: 0,
              notCancellable: 0,
              notFound: 0,
              failed: 0,
            },
            // Intentionally reversed relative to the request.
            results: [
              { runId: 'wrun_b', outcome: 'cancelled' },
              { runId: 'wrun_a', outcome: 'cancelled' },
            ],
          }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    const result = await cancelWorkflowRuns(
      { runIds: ['wrun_a', 'wrun_b'] },
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.results.map((r) => r.runId)).toEqual(['wrun_a', 'wrun_b']);
    agent.assertNoPendingInterceptors();
  });

  it('rejects a malformed response that omits a requested runId instead of synthesizing not_found', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/cancel', method: 'POST' })
      .reply(
        200,
        () =>
          encode({
            summary: {
              requested: 2,
              cancelled: 1,
              alreadyCancelled: 0,
              notCancellable: 0,
              notFound: 0,
              failed: 0,
            },
            // Only one result for two requested IDs — a protocol violation.
            results: [{ runId: 'wrun_a', outcome: 'cancelled' }],
          }),
        { headers: { 'content-type': 'application/cbor' } }
      );

    await expect(
      cancelWorkflowRuns(
        { runIds: ['wrun_a', 'wrun_b'] },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(/exactly one result per requested run ID/);
    agent.assertNoPendingInterceptors();
  });

  it('rejects invalid requests client-side without issuing a request', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    await expect(
      cancelWorkflowRuns(
        { runIds: [] },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow();

    await expect(
      cancelWorkflowRuns(
        { runIds: ['dup', 'dup'] },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow();

    // No interceptors registered — a network attempt would throw a distinct
    // "not mocked" error, so reaching here means no request was made.
    agent.assertNoPendingInterceptors();
  });
});

describe('deleteWorkflowRunsData', () => {
  // world-vercel's wire format has its own names for the `deleted` and
  // `already_deleted` outcomes; the client translates them.
  const emptyWireSummary = {
    requested: 0,
    purged: 0,
    alreadyPurged: 0,
    skipped: 0,
    notCreated: 0,
    notFound: 0,
    failed: 0,
  };

  const cbor = { headers: { 'content-type': 'application/cbor' } };

  it('issues a single POST with the run IDs and translates the outcomes', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    let requestCount = 0;
    let capturedBody: unknown;

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/purge', method: 'POST' })
      .reply(
        200,
        (opts: { body?: unknown }) => {
          requestCount++;
          capturedBody = decode(new Uint8Array(opts.body as ArrayBufferLike));
          return encode({
            summary: {
              ...emptyWireSummary,
              requested: 3,
              purged: 1,
              alreadyPurged: 1,
              skipped: 1,
            },
            results: [
              { runId: 'wrun_a', outcome: 'purged' },
              { runId: 'wrun_b', outcome: 'already_purged' },
              {
                runId: 'wrun_c',
                outcome: 'skipped',
                reason: 'run_not_terminal',
                status: 'running',
              },
            ],
          });
        },
        cbor
      );

    const result = await deleteWorkflowRunsData(
      { runIds: ['wrun_a', 'wrun_b', 'wrun_c'] },
      { token: 'test-token', dispatcher: agent }
    );

    expect(requestCount).toBe(1);
    expect(capturedBody).toEqual({ runIds: ['wrun_a', 'wrun_b', 'wrun_c'] });
    expect(result).toEqual({
      summary: {
        requested: 3,
        deleted: 1,
        alreadyDeleted: 1,
        skipped: 1,
        notCreated: 0,
        notFound: 0,
        failed: 0,
      },
      results: [
        { runId: 'wrun_a', outcome: 'deleted' },
        { runId: 'wrun_b', outcome: 'already_deleted' },
        {
          runId: 'wrun_c',
          outcome: 'skipped',
          reason: 'run_not_terminal',
          status: 'running',
        },
      ],
    });
    agent.assertNoPendingInterceptors();
  });

  it('reorders backend results to match the requested runId order', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/purge', method: 'POST' })
      .reply(
        200,
        () =>
          encode({
            summary: {
              ...emptyWireSummary,
              requested: 2,
              purged: 1,
              notFound: 1,
            },
            // Intentionally reversed relative to the request.
            results: [
              { runId: 'wrun_b', outcome: 'not_found' },
              { runId: 'wrun_a', outcome: 'purged' },
            ],
          }),
        cbor
      );

    const result = await deleteWorkflowRunsData(
      { runIds: ['wrun_a', 'wrun_b'] },
      { token: 'test-token', dispatcher: agent }
    );

    expect(result.results.map((r) => r.runId)).toEqual(['wrun_a', 'wrun_b']);
    agent.assertNoPendingInterceptors();
  });

  it('rejects a response without exactly one result per requested runId', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/purge', method: 'POST' })
      .reply(
        200,
        () =>
          encode({
            summary: { ...emptyWireSummary, requested: 2, purged: 1 },
            results: [{ runId: 'wrun_a', outcome: 'purged' }],
          }),
        cbor
      );

    await expect(
      deleteWorkflowRunsData(
        { runIds: ['wrun_a', 'wrun_b'] },
        { token: 'test-token', dispatcher: agent }
      )
    ).rejects.toThrow(/exactly one result per requested run ID/);
    agent.assertNoPendingInterceptors();
  });

  it('rejects invalid requests client-side without issuing a request', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    for (const runIds of [
      [],
      ['dup', 'dup'],
      Array.from({ length: 101 }, (_, index) => `wrun_${index}`),
    ]) {
      await expect(
        deleteWorkflowRunsData(
          { runIds },
          { token: 'test-token', dispatcher: agent }
        )
      ).rejects.toThrow();
    }

    // No interceptors registered — a network attempt would throw a distinct
    // "not mocked" error, so reaching here means no request was made.
    agent.assertNoPendingInterceptors();
  });

  it('surfaces a 400 from world-vercel as a clear error with its status and message', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    // world-vercel enforces the batch limit itself, whatever the client sends.
    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/purge', method: 'POST' })
      .reply(
        400,
        { message: 'runIds must contain between 1 and 100 unique run IDs.' },
        { headers: { 'content-type': 'application/json' } }
      );

    const error = await deleteWorkflowRunsData(
      { runIds: ['wrun_a'] },
      { token: 'test-token', dispatcher: agent }
    ).catch((err: unknown) => err);

    expect(WorkflowWorldError.is(error)).toBe(true);
    expect((error as WorkflowWorldError).status).toBe(400);
    expect((error as Error).message).toContain(
      'runIds must contain between 1 and 100 unique run IDs.'
    );
    agent.assertNoPendingInterceptors();
  });

  it('surfaces a 429 as a ThrottleError carrying retryAfter', async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();

    agent
      .get(ORIGIN)
      .intercept({ path: '/api/v4/runs/purge', method: 'POST' })
      .reply(
        429,
        { message: 'Too many requests' },
        {
          headers: {
            'content-type': 'application/json',
            'Retry-After': '7',
          },
        }
      );

    const error = await deleteWorkflowRunsData(
      { runIds: ['wrun_a'] },
      { token: 'test-token', dispatcher: agent }
    ).catch((err: unknown) => err);

    expect(ThrottleError.is(error)).toBe(true);
    expect((error as ThrottleError).retryAfter).toBe(7);
    agent.assertNoPendingInterceptors();
  });
});
