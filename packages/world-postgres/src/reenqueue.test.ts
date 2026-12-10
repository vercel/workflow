import { getWorkflowPort } from '@workflow/utils/get-port';
import {
  IN_PROCESS_QUEUE_HANDLER,
  MessageId,
  QueuePrefix,
} from '@workflow/world';
import { makeWorkerUtils, run, type WorkerUtils } from 'graphile-worker';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveJobPrefix } from './config.js';
import { createWorld } from './index.js';
import { MessageData } from './message.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRecoverableRunsList,
  createRunsStorage,
  createStepsStorage,
} from './storage.js';
import { createStreamer } from './streamer.js';

vi.mock('graphile-worker', () => ({
  Logger: class Logger {
    constructor(_: unknown) {}
  },
  makeWorkerUtils: vi.fn(),
  run: vi.fn(),
}));

vi.mock('pg', () => ({
  Pool: vi.fn(function Pool() {
    return {
      query: vi.fn(async () => ({ rows: [{ exists: false }] })),
      end: vi.fn(),
      on: vi.fn(),
    };
  }),
}));

vi.mock('@workflow/utils/get-port', () => ({
  getWorkflowPort: vi.fn(),
}));

vi.mock('./storage.js', () => ({
  createRunsStorage: vi.fn(),
  createRecoverableRunsList: vi.fn(),
  createEventsStorage: vi.fn(),
  createHooksStorage: vi.fn(),
  createStepsStorage: vi.fn(),
}));

vi.mock('./streamer.js', () => ({
  createStreamer: vi.fn(() => ({
    streams: {
      write: vi.fn(),
      writeMulti: vi.fn(),
      close: vi.fn(),
      get: vi.fn(),
      list: vi.fn(),
      getChunks: vi.fn(),
      getInfo: vi.fn(),
    },
    close: vi.fn(),
  })),
}));

describe('re-enqueue active runs on start', () => {
  const workerUtilsMock = {
    addJob: vi.fn(),
    migrate: vi.fn(),
    release: vi.fn(),
  } as unknown as WorkerUtils;
  const runnerMock = {
    stop: vi.fn(),
    promise: Promise.resolve(),
  };
  const pool = {
    query: vi.fn(async () => ({ rows: [{ exists: false }] })),
    end: vi.fn(),
  } as any;

  type RunsByStatus = Partial<
    Record<
      'pending' | 'running',
      Array<{ runId: string; workflowName: string; executionContext?: unknown }>
    >
  >;

  function listOf(runsByStatus: RunsByStatus) {
    return vi.fn(async (params: any) => {
      const statuses = Array.isArray(params?.status)
        ? (params.status as Array<'pending' | 'running'>)
        : params?.status
          ? [params.status as 'pending' | 'running']
          : (['pending', 'running'] as const);
      const data = statuses.flatMap((status) =>
        (runsByStatus[status] ?? []).map((r) => ({ ...r, status }))
      );
      return { data, hasMore: false, cursor: null };
    });
  }

  /**
   * `recoverable` is what the jobPrefix-scoped recovery listing returns.
   * `unscoped` is what the public `runs.list` returns on top of it: runs
   * another app created under its own prefix, which recovery must not see.
   */
  function mockRunsList(
    recoverable: RunsByStatus,
    unscoped: RunsByStatus = recoverable
  ) {
    vi.mocked(createRecoverableRunsList).mockReturnValue(
      listOf(recoverable) as any
    );
    vi.mocked(createRunsStorage).mockReturnValue({
      list: listOf(unscoped),
      get: vi.fn(),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    pool.query.mockImplementation(async () => ({ rows: [{ exists: false }] }));
    runnerMock.promise = Promise.resolve();
    vi.mocked(makeWorkerUtils).mockResolvedValue(workerUtilsMock);
    vi.mocked(getWorkflowPort).mockResolvedValue(undefined);
    vi.mocked(run).mockResolvedValue(runnerMock as any);
    vi.mocked(createEventsStorage).mockReturnValue({} as any);
    vi.mocked(createHooksStorage).mockReturnValue({} as any);
    vi.mocked(createStepsStorage).mockReturnValue({} as any);

    // Default: no active runs
    mockRunsList({});
  });

  afterEach(async () => {
    delete process.env.WORKFLOW_LOCAL_BASE_URL;
    delete process.env.WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN;
    delete process.env.WORKFLOW_POSTGRES_URL;
    delete process.env.DATABASE_URL;
    delete process.env.PORT;
    delete process.env.WORKFLOW_POSTGRES_JOB_PREFIX;
    delete process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID;
    delete process.env.WORKFLOW_POSTGRES_SKIP_WORKERS;
  });

  it('falls back to DATABASE_URL when WORKFLOW_POSTGRES_URL is unset', async () => {
    process.env.DATABASE_URL = 'postgres://database-url';

    const world = createWorld();

    expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: 'postgres://database-url',
      })
    );

    await world.close();
  });

  it('prefers WORKFLOW_POSTGRES_URL over DATABASE_URL', async () => {
    process.env.WORKFLOW_POSTGRES_URL = 'postgres://workflow-postgres-url';
    process.env.DATABASE_URL = 'postgres://database-url';

    const world = createWorld();

    expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: 'postgres://workflow-postgres-url',
      })
    );

    await world.close();
  });

  /** The app's flow route, registered as the framework integrations do. */
  function asWorker<T extends { registerHandler: Function }>(world: T): T {
    world.registerHandler(
      '__wkf_workflow_',
      Object.assign(async () => Response.json({ ok: true }), {
        [IN_PROCESS_QUEUE_HANDLER]: async () => undefined,
      })
    );
    return world;
  }

  it('keeps automatic shutdown in createWorld() by default', async () => {
    const world = asWorker(createWorld());
    await world.start();

    expect(run).toHaveBeenCalledWith(
      expect.not.objectContaining({ noHandleSignals: true })
    );

    await world.close();
  });

  it('lets createWorld() environment configuration use application-managed shutdown', async () => {
    process.env.WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN = '1';

    const world = asWorker(createWorld());
    await world.start();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ noHandleSignals: true })
    );

    await world.close();
  });

  it('re-enqueues active runs via graphile-worker on start', async () => {
    mockRunsList({
      pending: [{ runId: 'wrun_AAA', workflowName: 'wfA' }],
      running: [{ runId: 'wrun_BBB', workflowName: 'wfB' }],
    });

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    expect(workerUtilsMock.addJob).toHaveBeenCalledTimes(2);
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({ id: 'wfA' }),
      expect.anything()
    );
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({ id: 'wfB' }),
      expect.anything()
    );

    await world.close();
  });

  it('keys each recovery job by run, outside the message idempotency key', async () => {
    mockRunsList({
      running: [{ runId: 'wrun_AAA', workflowName: 'wfA' }],
    });

    for (let boot = 0; boot < 2; boot++) {
      const world = createWorld({ connectionString: 'postgres://test', pool });
      await world.start();
      await world.close();
    }

    const calls = vi.mocked(workerUtilsMock.addJob).mock.calls as unknown as [
      string,
      MessageData,
      { jobKey?: string; jobKeyMode?: string },
    ][];
    expect(calls).toHaveLength(2);
    for (const [, data, options] of calls) {
      expect(data.idempotencyKey).toBeUndefined();
      expect(options.jobKey).toBe('startup-recovery:wrun_AAA');
      expect(options.jobKeyMode).toBe('preserve_run_at');
    }
  });

  describe('the prefix of a run that recorded no queue namespace', () => {
    const runs = {
      running: [
        { runId: 'wrun_UNRECORDED', workflowName: 'wfA' },
        {
          runId: 'wrun_RECORDED',
          workflowName: 'wfA',
          executionContext: { queueNamespace: 'other' },
        },
      ],
    };
    const flowRoute = () =>
      Object.assign(async () => Response.json({ ok: true }), {
        [IN_PROCESS_QUEUE_HANDLER]: async () => undefined,
      });
    const recoveredPrefixes = () =>
      Object.fromEntries(
        (
          vi.mocked(workerUtilsMock.addJob).mock.calls as unknown as [
            string,
            MessageData,
          ][]
        ).map(([, data]) => [
          JSON.parse(MessageData.parse(data).data.toString()).runId,
          MessageData.parse(data).prefix,
        ])
      );

    it("is the registered flow handler's when it differs from the World's own", async () => {
      mockRunsList(runs);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const world = createWorld({
        connectionString: 'postgres://test',
        pool,
        namespace: 'app',
      });
      try {
        // The route was built without WORKFLOW_QUEUE_NAMESPACE.
        world.registerHandler('__wkf_workflow_', flowRoute());
        await world.start();

        expect(recoveredPrefixes()).toEqual({
          wrun_UNRECORDED: '__wkf_workflow_',
          wrun_RECORDED: '__other_wkf_workflow_',
        });
      } finally {
        warn.mockRestore();
        await world.close();
      }
    });

    it("is the World's own without a registered flow handler", async () => {
      mockRunsList(runs);
      const world = createWorld({
        connectionString: 'postgres://test',
        pool,
        namespace: 'app',
      });
      await world.start();

      expect(recoveredPrefixes()).toEqual({
        wrun_UNRECORDED: '__app_wkf_workflow_',
        wrun_RECORDED: '__other_wkf_workflow_',
      });
      await world.close();
    });
  });

  it('passes the runs with a locked orchestrator job to the recovery listing', async () => {
    const job = (prefix: string, body: Record<string, unknown>) => ({
      payload: MessageData.encode({
        id: 'wfA',
        prefix: QueuePrefix.parse(prefix),
        data: Buffer.from(JSON.stringify(body)),
        attempt: 1,
        messageId: MessageId.parse('msg_01ABC'),
      }),
    });
    pool.query.mockImplementation(async (sql: string) =>
      sql.includes('locked_at IS NOT NULL')
        ? {
            rows: [
              job('__wkf_workflow_', { runId: 'wrun_LOCKED' }),
              // A step delivery is not an orchestrator delivery.
              job('__wkf_workflow_', { runId: 'wrun_STEP', stepId: 'step_1' }),
              // Nor is another queue consumer's job.
              job('__agent_wkf_workflow_', { runId: 'wrun_OTHER' }),
            ],
          }
        : { rows: [{ exists: false }] }
    );

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    expect(createRecoverableRunsList).toHaveBeenCalledWith(
      expect.anything(),
      'workflow_',
      ['wrun_LOCKED']
    );
    await world.close();
  });

  it('skips no parked run when the locked jobs cannot be read', async () => {
    pool.query.mockImplementation(async (sql: string) => {
      if (sql.includes('locked_at IS NOT NULL')) {
        throw new Error('connection reset');
      }
      return { rows: [{ exists: false }] };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    expect(createRecoverableRunsList).toHaveBeenCalledWith(
      expect.anything(),
      'workflow_',
      undefined
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not read locked jobs')
    );
    warn.mockRestore();
    await world.close();
  });

  it('recovers through the jobPrefix-scoped listing, not the public runs.list', async () => {
    mockRunsList(
      { pending: [{ runId: 'wrun_OURS', workflowName: 'wfOurs' }] },
      {
        pending: [
          { runId: 'wrun_OURS', workflowName: 'wfOurs' },
          { runId: 'wrun_THEIRS', workflowName: 'wfTheirs' },
        ],
      }
    );

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    expect(createRecoverableRunsList).toHaveBeenCalledWith(
      expect.anything(),
      'workflow_',
      []
    );
    // The public listing, as storage created it (the World wraps it).
    const publicList = vi.mocked(createRunsStorage).mock.results[0]?.value.list;
    expect(publicList).not.toHaveBeenCalled();
    expect(workerUtilsMock.addJob).toHaveBeenCalledTimes(1);
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({ id: 'wfOurs' }),
      expect.anything()
    );

    await world.close();
  });

  it('scopes recovery and run stamping to a configured jobPrefix', async () => {
    mockRunsList({ running: [{ runId: 'wrun_AAA', workflowName: 'wfA' }] });

    const world = createWorld({
      connectionString: 'postgres://test',
      pool,
      jobPrefix: 'myapp_',
    });
    await world.start();

    expect(createEventsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ jobPrefix: 'myapp_' })
    );
    expect(createRecoverableRunsList).toHaveBeenCalledWith(
      expect.anything(),
      'myapp_',
      []
    );
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'myapp_flows',
      expect.objectContaining({ id: 'wfA' }),
      expect.anything()
    );

    await world.close();
  });

  it('takes the jobPrefix scope from WORKFLOW_POSTGRES_JOB_PREFIX in the default config', async () => {
    process.env.WORKFLOW_POSTGRES_JOB_PREFIX = 'envapp_';

    const world = createWorld();
    await world.start();

    expect(createEventsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ jobPrefix: 'envapp_' })
    );
    expect(createRecoverableRunsList).toHaveBeenCalledWith(
      expect.anything(),
      'envapp_',
      []
    );

    await world.close();
  });

  it('keeps the WORKFLOW_POSTGRES_* settings a passed config leaves out', async () => {
    process.env.WORKFLOW_POSTGRES_JOB_PREFIX = 'envapp_';
    process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID = 'v1';
    process.env.WORKFLOW_POSTGRES_SKIP_WORKERS = '1';
    process.env.WORKFLOW_POSTGRES_URL = 'postgres://env-url';

    // Only an option of its own, the way an encryption callback is passed
    const world = createWorld({
      getEncryptionKeyForRun: async () => undefined,
    });
    await world.start();

    expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: 'postgres://env-url',
      })
    );
    expect(createEventsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        jobPrefix: resolveJobPrefix({
          jobPrefix: 'envapp_',
          deploymentId: 'v1',
        }),
      })
    );
    expect(await world.getDeploymentId()).toBe('v1');
    expect(run).not.toHaveBeenCalled();

    await world.close();
  });

  it('lets a passed option win over its environment variable', async () => {
    process.env.WORKFLOW_POSTGRES_JOB_PREFIX = 'envapp_';
    process.env.WORKFLOW_POSTGRES_SKIP_WORKERS = '1';

    const world = asWorker(
      createWorld({
        connectionString: 'postgres://test',
        pool,
        jobPrefix: 'passed_',
        skipWorkers: false,
      })
    );
    await world.start();

    expect(createEventsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ jobPrefix: 'passed_' })
    );
    expect(run).toHaveBeenCalled();

    await world.close();
  });

  it('stamps runs with the default jobPrefix when none is configured', async () => {
    const world = createWorld({ connectionString: 'postgres://test', pool });

    expect(createEventsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ jobPrefix: 'workflow_' })
    );

    await world.close();
  });

  it('does not enqueue anything when there are no active runs', async () => {
    mockRunsList({});

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    // addJob should only have been called for pgboss migration check, not for
    // any workflow runs. The migration check uses pool.query, not addJob.
    expect(workerUtilsMock.addJob).not.toHaveBeenCalled();

    await world.close();
  });

  it('pages through all active runs', async () => {
    let callCount = 0;
    vi.mocked(createRecoverableRunsList).mockReturnValue(
      vi.fn(async (params: any) => {
        callCount++;
        // First call returns two runs (one per status) with hasMore=true,
        // second call returns empty. Assumes the caller asked for both
        // statuses in one array — see recovery.ts's `status: ['pending', 'running']`.
        if (!params?.pagination?.cursor) {
          return {
            data: [
              {
                runId: 'wrun_page1_pending',
                workflowName: 'paginatedWf',
                status: 'pending',
              },
              {
                runId: 'wrun_page1_running',
                workflowName: 'paginatedWf',
                status: 'running',
              },
            ],
            hasMore: true,
            cursor: 'next',
          };
        }
        return { data: [], hasMore: false, cursor: null };
      }) as any
    );

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    // Should have 2 list calls: single non-terminal filter × 2 pages.
    // (Prior: 4 calls, once per status × 2 pages.)
    expect(callCount).toBe(2);

    // Should have enqueued 2 runs (both statuses from first page).
    expect(workerUtilsMock.addJob).toHaveBeenCalledTimes(2);

    await world.close();
  });

  it('closes owned resources in dependency order', async () => {
    runnerMock.stop.mockResolvedValueOnce(undefined);
    let resolveRunnerFinished!: () => void;
    runnerMock.promise = new Promise<void>((resolve) => {
      resolveRunnerFinished = resolve;
    });
    const world = asWorker(
      createWorld({ connectionString: 'postgres://test' })
    );
    await world.start();
    const streamer = vi.mocked(createStreamer).mock.results.at(-1)?.value;
    const internalPool = vi.mocked(Pool).mock.results.at(-1)?.value;
    let resolveStreamerClose!: () => void;
    streamer?.close.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveStreamerClose = resolve;
      })
    );

    const closePromise = world.close();
    await vi.waitFor(() => {
      expect(runnerMock.stop).toHaveBeenCalledOnce();
    });
    expect(streamer?.close).not.toHaveBeenCalled();

    resolveRunnerFinished();
    await vi.waitFor(() => {
      expect(streamer?.close).toHaveBeenCalledOnce();
    });
    expect(internalPool?.end).not.toHaveBeenCalled();

    resolveStreamerClose();
    await closePromise;

    expect(internalPool?.end).toHaveBeenCalledOnce();
  });

  it('waits for Graphile-owned shutdown when the runner is already stopped', async () => {
    runnerMock.stop.mockRejectedValueOnce(
      new Error('Runner is already stopped')
    );
    let resolveRunnerFinished!: () => void;
    runnerMock.promise = new Promise<void>((resolve) => {
      resolveRunnerFinished = resolve;
    });
    const world = asWorker(
      createWorld({ connectionString: 'postgres://test' })
    );
    await world.start();

    const closePromise = world.close();
    await vi.waitFor(() => {
      expect(runnerMock.stop).toHaveBeenCalledOnce();
    });
    expect(workerUtilsMock.release).not.toHaveBeenCalled();

    resolveRunnerFinished();

    await expect(closePromise).resolves.toBeUndefined();
    expect(workerUtilsMock.release).toHaveBeenCalledOnce();
  });

  it('continues cleanup when the Graphile runner finishes with an error', async () => {
    runnerMock.stop.mockResolvedValueOnce(undefined);
    let rejectRunnerFinished!: (error: Error) => void;
    runnerMock.promise = new Promise<void>((_resolve, reject) => {
      rejectRunnerFinished = reject;
    });
    const world = asWorker(
      createWorld({ connectionString: 'postgres://test' })
    );
    await world.start();
    const streamer = vi.mocked(createStreamer).mock.results.at(-1)?.value;
    const internalPool = vi.mocked(Pool).mock.results.at(-1)?.value;

    const closePromise = world.close();
    await vi.waitFor(() => {
      expect(runnerMock.stop).toHaveBeenCalledOnce();
    });
    rejectRunnerFinished(new Error('worker failed'));

    await expect(closePromise).resolves.toBeUndefined();
    expect(workerUtilsMock.release).toHaveBeenCalledOnce();
    expect(streamer?.close).toHaveBeenCalledOnce();
    expect(internalPool?.end).toHaveBeenCalledOnce();
  });

  it('allows close to be retried after queue cleanup fails', async () => {
    vi.mocked(workerUtilsMock.release)
      .mockRejectedValueOnce(new Error('transient local shutdown error'))
      .mockResolvedValueOnce(undefined);
    const world = asWorker(
      createWorld({ connectionString: 'postgres://test' })
    );
    await world.start();
    const streamer = vi.mocked(createStreamer).mock.results.at(-1)?.value;
    const internalPool = vi.mocked(Pool).mock.results.at(-1)?.value;

    await expect(world.close()).rejects.toThrow(
      'transient local shutdown error'
    );
    expect(streamer?.close).not.toHaveBeenCalled();
    expect(internalPool?.end).not.toHaveBeenCalled();

    await expect(world.close()).resolves.toBeUndefined();
    expect(runnerMock.stop).toHaveBeenCalledOnce();
    expect(workerUtilsMock.release).toHaveBeenCalledTimes(2);
    expect(streamer?.close).toHaveBeenCalledOnce();
    expect(internalPool?.end).toHaveBeenCalledOnce();
  });

  it('listens for connection errors on a pool it creates, not on a caller-owned one', () => {
    createWorld({ connectionString: 'postgres://test' });
    const internalPool = vi.mocked(Pool).mock.results.at(-1)?.value;
    expect(internalPool?.on).toHaveBeenCalledWith(
      'connect',
      expect.any(Function)
    );
    expect(internalPool?.on).toHaveBeenCalledWith(
      'error',
      expect.any(Function)
    );

    const callerPool = { ...pool, on: vi.fn() };
    createWorld({ pool: callerPool });
    expect(callerPool.on).not.toHaveBeenCalled();
  });

  it('does not close a caller-owned pool', async () => {
    const world = createWorld({ pool });
    await world.start();

    await world.close();

    expect(pool.end).not.toHaveBeenCalled();
  });
});
