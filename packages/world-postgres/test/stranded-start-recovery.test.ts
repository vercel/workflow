import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { start } from '@workflow/core/runtime';
import { WorkflowStartError } from '@workflow/errors';
import { SPEC_VERSION_CURRENT } from '@workflow/world';
import {
  createFetcher,
  startServer,
} from '@workflow/world-testing/dist/src/util.mjs';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Pool } from 'pg';
import { ulid } from 'ulid';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { createWorld } from '../src/index.js';
import { MessageData } from '../src/message.js';
import { createQueue, type PostgresQueue } from '../src/queue.js';
import { TestPool } from './pool.js';

/**
 * `start()` creates the run and queues its first message in separate writes.
 * A run whose queue write failed is `pending` with no job, and a worker of
 * any deployment of the app has to queue it, without a restart
 * (https://github.com/vercel/workflow/issues/6247).
 */
describe('recovery of stranded starts', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  const ADDITION = 'workflow//./workflows/addition//addition';
  const HOOK_WORKFLOW = 'workflow//./workflows/hooks//registerUntilTerminal';

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let idle: Server;
  let idleDeliveries = 0;
  let idleAnswer = '{}';
  let idleStatus = 200;
  const open: Array<{ close(): Promise<void> }> = [];

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    const dbUrl = container.getConnectionUri();
    vi.stubEnv('WORKFLOW_POSTGRES_URL', dbUrl);

    pool = new TestPool({ connectionString: dbUrl });
    await migrate(drizzle(pool), {
      migrationsFolder: fileURLToPath(
        new URL('../src/drizzle/migrations', import.meta.url)
      ),
      migrationsTable: 'workflow_migrations',
      migrationsSchema: 'workflow_drizzle',
    });

    // A runner starts, and with it the recovery pass, only once its target
    // accepts connections. No worker here has jobs of its own to deliver.
    idle = createServer((_request, response) => {
      idleDeliveries++;
      response.statusCode = idleStatus;
      response.end(idleAnswer);
    });
    idle.listen(0, '127.0.0.1');
    await once(idle, 'listening');
    const address = idle.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    vi.stubEnv('WORKFLOW_LOCAL_BASE_URL', `http://127.0.0.1:${address.port}`);
  }, 120_000);

  afterEach(async () => {
    await Promise.all(open.splice(0).map((opened) => opened.close()));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    idle?.close();
    await pool?.end();
    await container?.stop();
  });

  /** A process that starts runs but has no workers. */
  function createSender(jobPrefix?: string, deploymentId?: string) {
    const world = createWorld({
      pool,
      jobPrefix,
      deploymentId,
      skipWorkers: true,
    });
    open.push(world);
    return world;
  }

  /** A worker process of one deployment, whose recovery pass runs often. */
  async function startWorker(
    deploymentId: string,
    jobPrefix?: string,
    { enableInvoke = false, orphanedLeaseIntervalMs = 200 } = {}
  ) {
    const queue: PostgresQueue = createQueue(
      { pool, jobPrefix, deploymentId, queueConcurrency: 1, enableInvoke },
      pool,
      { orphanedLeaseIntervalMs }
    );
    open.push(queue);
    await queue.start();
    return queue;
  }

  /** A live worker process that runs the world-testing workflows. */
  async function startWorkflowServer(env: Record<string, string> = {}) {
    const control = await startServer({
      world: './dist/index.js',
      // It delivers to itself, not to the idle target.
      env: { WORKFLOW_LOCAL_BASE_URL: undefined, ...env },
    });
    return createFetcher(control);
  }

  /** Make a run old enough to be stranded. */
  const age = (runId: string, seconds = 61) =>
    pool.query(
      `UPDATE workflow.workflow_runs
         SET created_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [runId, seconds]
    );

  /** The run a `start()` leaves when its queue write fails. */
  async function strand(
    world: ReturnType<typeof createWorld>,
    deploymentId: string
  ) {
    const runId = `wrun_${ulid()}`;
    await world.events.create(runId, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: {
        deploymentId,
        workflowName: 'stranded',
        input: new Uint8Array([1]),
      },
    });
    await age(runId);
    return runId;
  }

  /** The first message of a run, as `start()` queues it. */
  const startMessage = (runId: string) => ({
    runId,
    runInput: {
      input: new Uint8Array([1]),
      deploymentId: 'A',
      workflowName: 'stranded',
      specVersion: SPEC_VERSION_CURRENT,
    },
  });

  /** The jobs of a run, on any task. */
  async function jobsOf(runId: string) {
    const { rows } = await pool.query(
      `SELECT jobs.id, tasks.identifier AS task, jobs.key, jobs.attempts,
              jobs.run_at > now() AS later, jobs.payload
         FROM graphile_worker._private_jobs AS jobs
         JOIN graphile_worker._private_tasks AS tasks ON tasks.id = jobs.task_id
         ORDER BY jobs.id`
    );
    return rows
      .filter(
        ({ payload }) =>
          JSON.parse(MessageData.parse(payload).data.toString()).runId === runId
      )
      .map(({ payload: _, ...job }) => job);
  }

  /** Wait until the recovery job is the only job of a run. */
  const waitForRecoveryJob = (runId: string, task: string) =>
    vi.waitFor(
      async () =>
        expect(await jobsOf(runId)).toMatchObject([
          { task, key: `startup-recovery:${runId}` },
        ]),
      { interval: 100, timeout: 10_000 }
    );

  /** Wait until the server ran the run, and check that it did so once. */
  async function expectCompletedOnce(
    server: ReturnType<typeof createFetcher>,
    runId: string
  ) {
    await vi.waitFor(
      async () => {
        expect((await server.getRun(runId)).status).toBe('completed');
        expect(await jobsOf(runId)).toEqual([]);
      },
      { interval: 100, timeout: 15_000 }
    );
    const types = (await server.getEvents(runId)).map((e) => e.eventType);
    for (const type of ['run_created', 'run_started', 'run_completed']) {
      expect(types.filter((t) => t === type)).toEqual([type]);
    }
  }

  test.each([
    { name: 'start()', workflowId: ADDITION, args: [1, 2] },
    {
      name: 'start({ hook })',
      workflowId: HOOK_WORKFLOW,
      args: ['stranded-token', false],
      hook: { token: 'stranded-token' },
    },
  ])('a live worker runs a $name whose queue writes all failed', async ({
    workflowId,
    args,
    hook,
  }) => {
    const server = await startWorkflowServer();
    const outage = new Error('queue write failed');
    let runId = '';
    const error = await start({ workflowId }, args, {
      world: {
        ...createSender(),
        queue: async (_queue, message) => {
          if ('runId' in message) runId = message.runId;
          throw outage;
        },
      },
      hook,
    }).catch((e: unknown) => e);
    if (hook) {
      expect(WorkflowStartError.is(error)).toBe(true);
      expect(error).toMatchObject({ runId, stage: 'queue', cause: outage });
    } else {
      expect(error).toBe(outage);
    }
    expect((await server.getRun(runId)).status).toBe('pending');
    expect(await jobsOf(runId)).toEqual([]);

    await age(runId);
    // Another deployment's worker, so that only the server can run the job.
    await startWorker('other');
    await expectCompletedOnce(server, runId);
  });

  test("a worker of one deployment queues another one's stranded runs on their task", async () => {
    const pinned = await strand(createSender('dep_', 'A'), 'A');
    // As `start({ deploymentId })` from an unpinned process, such as the web
    // UI: the run is A's, but carries the job prefix of its creator.
    const fromUnpinned = await strand(createSender('dep_'), 'A');

    await startWorker('B', 'dep_');
    await waitForRecoveryJob(pinned, 'dep_A_flows');
    await waitForRecoveryJob(fromUnpinned, 'dep_A_flows');
  });

  test('adds no job for a run that is not stranded or cannot be queued', async () => {
    const world = createSender('app_', 'A');
    const queueName = '__wkf_workflow_stranded' as const;
    // Stranded runs on both sides of the others, which are read in id order.
    const before = await strand(world, 'A');

    const young = await strand(world, 'A');
    await age(young, 30);
    const delayed = await strand(world, 'A');
    await world.queue(queueName, startMessage(delayed), { delaySeconds: 3600 });
    const outOfAttempts = await strand(world, 'A');
    await world.queue(queueName, startMessage(outOfAttempts));
    await pool.query(
      `UPDATE graphile_worker._private_jobs SET attempts = max_attempts
         WHERE key LIKE $1`,
      [`start:${outOfAttempts}:%`]
    );
    // More than one page of runs that no pass can queue.
    const invalidRow = await strand(world, 'A');
    await pool.query(
      'UPDATE workflow.workflow_runs SET completed_at = now() WHERE id = $1',
      [invalidRow]
    );
    await pool.query(
      `INSERT INTO workflow.workflow_runs
           (id, deployment_id, status, name, app_prefix, created_at, completed_at)
         SELECT id || '-' || n, deployment_id, status, name, app_prefix,
                created_at, completed_at
           FROM workflow.workflow_runs, generate_series(1, 100) AS n
          WHERE id = $1`,
      [invalidRow]
    );
    await expect(world.runs.get(invalidRow)).rejects.toThrow('completedAt');
    const guarded = {
      young,
      delayed,
      outOfAttempts,
      invalidRow,
      // `app_admin_` is an app of its own, not a deployment of `app_`.
      otherApp: await strand(createSender('app_admin_'), 'postgres'),
      namesNoTask: await strand(createSender('app_'), 'no/task'),
    };
    const guardedJobs = () =>
      Promise.all(
        Object.entries(guarded).map(async ([name, runId]) => ({
          name,
          jobs: await jobsOf(runId),
        }))
      );
    const queued = await guardedJobs();
    expect(
      queued.filter(({ jobs }) => jobs.length > 0).map(({ name }) => name)
    ).toEqual(['delayed', 'outOfAttempts']);
    const after = await strand(world, 'A');

    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    for (const log of logs) log.mockImplementation(() => {});
    try {
      await startWorker('B', 'app_');
      await waitForRecoveryJob(before, 'app_A_flows');
      await waitForRecoveryJob(after, 'app_A_flows');
      // A later pass met the same runs again.
      await waitForRecoveryJob(await strand(world, 'A'), 'app_A_flows');
      expect(await guardedJobs()).toEqual(queued);
      // Nor did the worker get a job for one of them on its own task.
      expect(idleDeliveries).toBe(0);
      // The invalid row is there on every pass, so none of them logs it.
      const logged = logs.flatMap((log) => log.mock.calls.flat()).join('\n');
      expect(logged).toContain('left pending for over a minute');
      expect(logged).not.toContain(invalidRow);
      expect(logged).not.toContain('Failed to queue');
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  test('a start whose delivery is rescheduled keeps the key it is found by', async () => {
    const world = createSender('later_', 'A');
    const runId = await strand(world, 'A');
    // Too young for the pass, which would otherwise queue it first.
    await age(runId, 0);
    idleAnswer = JSON.stringify({ timeoutSeconds: 3600 });
    try {
      await startWorker('A', 'later_');
      const { messageId } = await world.queue(
        '__wkf_workflow_stranded',
        startMessage(runId)
      );
      await vi.waitFor(async () =>
        expect(await jobsOf(runId)).toMatchObject([
          { key: `start:${runId}:${messageId}`, later: true },
        ])
      );
    } finally {
      idleAnswer = '{}';
      idleDeliveries = 0;
    }
  });

  test('a start that invoke mode moved to the executor task still counts', async () => {
    const world = createSender('invoke_', 'A');
    const runId = await strand(world, 'A');
    await age(runId, 0);
    idleStatus = 500;
    try {
      await startWorker('A', 'invoke_', {
        enableInvoke: true,
        orphanedLeaseIntervalMs: 0,
      });
      await world.queue('__wkf_workflow_stranded', startMessage(runId));
      // Moved, delivered and refused: it is in retry backoff.
      const task = 'invoke_A_flows_executor';
      await vi.waitFor(async () =>
        expect(await jobsOf(runId)).toMatchObject([{ task, later: true }])
      );
      await age(runId);
      await startWorker('B', 'invoke_');
      // Two passes that met the run.
      for (let pass = 0; pass < 2; pass++) {
        const other = await strand(createSender('invoke_', 'C'), 'C');
        await waitForRecoveryJob(other, 'invoke_C_flows');
      }
      expect(await jobsOf(runId)).toMatchObject([{ task }]);
    } finally {
      idleStatus = 200;
      idleDeliveries = 0;
    }
  });

  test.each([
    { state: 'waiting', set: "run_at = now() + interval '1 hour'" },
    {
      state: 'running',
      set: "attempts = 1, locked_at = now(), locked_by = 'w'",
    },
    {
      state: 'in retry backoff',
      set: "attempts = 3, last_error = 'e', run_at = now() + interval '1 hour'",
    },
    {
      state: 'out of attempts',
      set: "attempts = max_attempts, last_error = 'e'",
    },
  ])('a start sent again leaves its first job alone while that is $state', async ({
    set,
  }) => {
    const world = createSender('again_', 'A');
    const runId = await strand(world, 'A');
    const send = async () => {
      const { messageId } = await world.queue(
        '__wkf_workflow_stranded',
        startMessage(runId)
      );
      return `start:${runId}:${messageId}`;
    };
    const rowOf = async (key: string) => {
      const { rows } = await pool.query(
        'SELECT * FROM graphile_worker._private_jobs WHERE key = $1',
        [key]
      );
      return rows;
    };
    const first = await send();
    await pool.query(
      `UPDATE graphile_worker._private_jobs SET ${set} WHERE key = $1`,
      [first]
    );
    const before = await rowOf(first);
    expect(before).toHaveLength(1);
    const second = await send();
    expect(await rowOf(first)).toEqual(before);
    expect(await rowOf(second)).toMatchObject([
      { attempts: 0, locked_at: null },
    ]);
  });

  test('two workers that find a stranded run at once leave one job', async () => {
    const workers = [
      await startWorker('B', 'race_'),
      await startWorker('C', 'race_'),
    ];
    // Hold every new job until both workers are adding theirs.
    await pool.query(`
      CREATE FUNCTION hold_job() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock_shared(6247);
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER hold_job BEFORE INSERT ON graphile_worker._private_jobs
        FOR EACH ROW EXECUTE FUNCTION hold_job();
    `);
    const holder = await pool.connect();
    let runId: string;
    try {
      await holder.query('SELECT pg_advisory_lock(6247)');
      runId = await strand(createSender('race_', 'A'), 'A');
      await vi.waitFor(
        async () => {
          const { rowCount } = await holder.query(
            `SELECT FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE '%add_job%'`
          );
          expect(rowCount).toBe(workers.length);
        },
        { interval: 100, timeout: 10_000 }
      );
    } finally {
      await holder.query('SELECT pg_advisory_unlock_all()');
      holder.release();
      await pool.query('DROP FUNCTION hold_job() CASCADE');
    }
    // `close()` waits for the pass, so both have added their job.
    await Promise.all(workers.map((worker) => worker.close()));
    await waitForRecoveryJob(runId, 'race_A_flows');
  });

  test('a run starts once when its first message was only slow', async () => {
    const world = createSender('slow_');
    const queueing = Promise.withResolvers<string>();
    const recovered = Promise.withResolvers<void>();
    const starting = start({ workflowId: ADDITION }, [1, 2], {
      world: {
        ...world,
        queue: async (queue, message, opts) => {
          if ('runId' in message) queueing.resolve(message.runId);
          await recovered.promise;
          return world.queue(queue, message, opts);
        },
      },
    });
    const runId = await queueing.promise;
    // `start()` creates the run at the same time.
    await vi.waitFor(() => world.runs.get(runId));
    await age(runId);
    try {
      await startWorker('other', 'slow_');
      await waitForRecoveryJob(runId, 'slow_flows');
    } finally {
      recovered.resolve();
      await starting;
    }
    expect(await jobsOf(runId)).toHaveLength(2);

    const server = await startWorkflowServer({
      WORKFLOW_POSTGRES_JOB_PREFIX: 'slow_',
    });
    await expectCompletedOnce(server, runId);
  });
});
