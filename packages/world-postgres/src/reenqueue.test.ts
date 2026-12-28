import { getWorkflowPort } from '@workflow/utils/get-port';
import { MessageId, QueuePrefix } from '@workflow/world';
import { createWorld as createLocalTestWorld } from '@workflow/world-local';
import { makeWorkerUtils, run, type WorkerUtils } from 'graphile-worker';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveJobPrefix } from './config.js';
import { createWorld } from './index.js';
import { createSharedListener } from './listen.js';
import { MessageData } from './message.js';
import { DEFAULT_SHUTDOWN_GRACE_MS, MAX_SHUTDOWN_GRACE_MS } from './queue.js';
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

vi.mock('@workflow/world-local', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@workflow/world-local')>();
  return {
    ...actual,
    createWorld: vi.fn(actual.createWorld),
  };
});

vi.mock('./storage.js', () => ({
  createRunsStorage: vi.fn(),
  createRecoverableRunsList: vi.fn(),
  createEventsStorage: vi.fn(),
  createHooksStorage: vi.fn(),
  createStepsStorage: vi.fn(),
}));

vi.mock('./listen.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./listen.js')>();
  return {
    ...actual,
    createSharedListener: vi.fn(actual.createSharedListener),
  };
});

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
  const localWorldClose = vi.fn();
  const wrappedHandler = vi.fn(async () => Response.json({ ok: true }));
  const createQueueHandler = vi.fn(() => wrappedHandler);
  const pool = {
    query: vi.fn(async () => ({ rows: [{ exists: false }] })),
    end: vi.fn(),
  } as any;

  type RunsByStatus = Partial<
    Record<
      'pending' | 'running',
      Array<{
        runId: string;
        workflowName: string;
        executionContext?: Record<string, unknown>;
      }>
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
    vi.mocked(createLocalTestWorld).mockReturnValue({
      createQueueHandler,
      close: localWorldClose,
    } as any);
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
    delete process.env.WORKFLOW_POSTGRES_DIRECT_URL;
    delete process.env.WORKFLOW_POSTGRES_PREPARED_STATEMENTS;
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_URL_UNPOOLED;
    delete process.env.POSTGRES_URL;
    delete process.env.POSTGRES_URL_NON_POOLING;
    delete process.env.PORT;
    delete process.env.WORKFLOW_POSTGRES_JOB_PREFIX;
    delete process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID;
    delete process.env.WORKFLOW_POSTGRES_SKIP_WORKERS;
    delete process.env.WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS;
  });

  it('falls back to POSTGRES_URL when WORKFLOW_POSTGRES_URL and DATABASE_URL are unset', async () => {
    process.env.POSTGRES_URL = 'postgres://supabase-pooler:6543/postgres';

    const world = createWorld();

    expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: 'postgres://supabase-pooler:6543/postgres',
      })
    );

    await world.close();
  });

  it('forwards preparedStatements: false from WORKFLOW_POSTGRES_PREPARED_STATEMENTS=0 to storage and Graphile Worker', async () => {
    process.env.WORKFLOW_POSTGRES_PREPARED_STATEMENTS = '0';

    const world = createWorld();
    await world.start();

    expect(makeWorkerUtils).toHaveBeenCalledWith(
      expect.objectContaining({ noPreparedStatements: true })
    );
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ noPreparedStatements: true })
    );
    expect(createRunsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { preparedStatements: false }
    );
    expect(createEventsStorage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ preparedStatements: false })
    );
    expect(createHooksStorage).toHaveBeenCalledWith(expect.anything(), {
      preparedStatements: false,
    });

    await world.close();
  });

  it('lets explicit preparedStatements: true override WORKFLOW_POSTGRES_PREPARED_STATEMENTS=0', async () => {
    process.env.WORKFLOW_POSTGRES_PREPARED_STATEMENTS = '0';

    const world = createWorld({ preparedStatements: true });
    await world.start();

    expect(makeWorkerUtils).toHaveBeenCalledWith(
      expect.not.objectContaining({ noPreparedStatements: true })
    );
    expect(run).toHaveBeenCalledWith(
      expect.not.objectContaining({ noPreparedStatements: true })
    );

    await world.close();
  });

  it('wires directConnectionString into createSharedListener and passes the shared listener to createStreamer', async () => {
    process.env.DATABASE_URL = 'postgres://ep-foo-pooler.neon.tech/neondb';
    process.env.DATABASE_URL_UNPOOLED = 'postgres://ep-foo.neon.tech/neondb';

    const worldWithDirect = createWorld();
    expect(createSharedListener).toHaveBeenCalledWith({
      connectionString: 'postgres://ep-foo.neon.tech/neondb',
    });
    const sharedWithDirect =
      vi.mocked(createSharedListener).mock.results[0]?.value;
    expect(createStreamer).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      sharedWithDirect
    );
    await worldWithDirect.close();

    vi.mocked(createSharedListener).mockClear();
    vi.mocked(createStreamer).mockClear();
    delete process.env.DATABASE_URL_UNPOOLED;

    const worldWithoutDirect = createWorld({ pool });
    expect(createSharedListener).toHaveBeenCalledWith({ pool });
    const sharedWithPool =
      vi.mocked(createSharedListener).mock.results[0]?.value;
    expect(createStreamer).toHaveBeenCalledWith(
      pool,
      expect.anything(),
      sharedWithPool
    );
    await worldWithoutDirect.close();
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

  it('keeps automatic shutdown in createWorld() by default', async () => {
    const world = createWorld();
    await world.start();

    expect(run).toHaveBeenCalledWith(
      expect.not.objectContaining({ noHandleSignals: true })
    );

    await world.close();
  });

  it('lets createWorld() environment configuration use application-managed shutdown', async () => {
    process.env.WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN = '1';

    const world = createWorld();
    await world.start();

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ noHandleSignals: true })
    );

    await world.close();
  });

  it('takes the shutdown grace from WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS, and an option over it', async () => {
    process.env.WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS = '90000';

    const fromEnv = createWorld();
    await fromEnv.start();
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ gracefulShutdownAbortTimeout: 90_000 })
    );
    await fromEnv.close();

    const fromOption = createWorld({ shutdownGraceMs: 0 });
    await fromOption.start();
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ gracefulShutdownAbortTimeout: 0 })
    );
    await fromOption.close();
  });

  it.each([
    String(MAX_SHUTDOWN_GRACE_MS + 1),
    '99999999999999999999',
    '-1',
    '1.5',
    'soon',
  ])('ignores WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS=%s and keeps the default grace', async (value) => {
    process.env.WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS = value;

    const world = createWorld();
    await world.start();
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gracefulShutdownAbortTimeout: DEFAULT_SHUTDOWN_GRACE_MS,
      })
    );
    await world.close();
  });

  it('accepts WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS at the longest grace', async () => {
    process.env.WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS = String(
      MAX_SHUTDOWN_GRACE_MS
    );

    const world = createWorld();
    await world.start();
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        gracefulShutdownAbortTimeout: MAX_SHUTDOWN_GRACE_MS,
      })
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

  it('skips runs whose executionContext.skipStartupRecovery is true on start', async () => {
    mockRunsList({
      pending: [
        {
          runId: 'wrun_SKIP_PENDING',
          workflowName: 'actor/session',
          executionContext: { skipStartupRecovery: true },
        },
        {
          runId: 'wrun_KEEP_PENDING',
          workflowName: 'wfKeepPending',
          executionContext: { skipStartupRecovery: false },
        },
      ],
      running: [
        {
          runId: 'wrun_SKIP_RUNNING',
          workflowName: 'actor/session',
          executionContext: {
            skipStartupRecovery: true,
            queueNamespace: 'agent',
          },
        },
        {
          runId: 'wrun_KEEP_RUNNING',
          workflowName: 'wfKeepRunning',
        },
      ],
    });

    const world = createWorld({ connectionString: 'postgres://test', pool });
    await world.start();

    expect(workerUtilsMock.addJob).toHaveBeenCalledTimes(2);
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({ id: 'wfKeepPending' }),
      expect.objectContaining({ jobKey: 'startup-recovery:wrun_KEEP_PENDING' })
    );
    expect(workerUtilsMock.addJob).toHaveBeenCalledWith(
      'workflow_flows',
      expect.objectContaining({ id: 'wfKeepRunning' }),
      expect.objectContaining({ jobKey: 'startup-recovery:wrun_KEEP_RUNNING' })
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

    const world = createWorld({
      connectionString: 'postgres://test',
      pool,
      jobPrefix: 'passed_',
      skipWorkers: false,
    });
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
    const world = createWorld({ connectionString: 'postgres://test' });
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
    const world = createWorld({ connectionString: 'postgres://test' });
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
    const world = createWorld({ connectionString: 'postgres://test' });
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
    expect(localWorldClose).toHaveBeenCalledOnce();
    expect(streamer?.close).toHaveBeenCalledOnce();
    expect(internalPool?.end).toHaveBeenCalledOnce();
  });

  it('allows close to be retried after queue cleanup fails', async () => {
    localWorldClose
      .mockRejectedValueOnce(new Error('transient local shutdown error'))
      .mockResolvedValueOnce(undefined);
    const world = createWorld({ connectionString: 'postgres://test' });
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
    expect(workerUtilsMock.release).toHaveBeenCalledOnce();
    expect(localWorldClose).toHaveBeenCalledTimes(2);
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
