import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { SPEC_VERSION_CURRENT } from '@workflow/world';
import type { Pool } from 'pg';
import { monotonicFactory, ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createWorld } from '../src/index.js';
import { MessageData } from '../src/message.js';
import { createEventsStorage } from '../src/storage.js';
import { TestPool } from './pool.js';

/**
 * Apps that share one database keep their jobs apart with `jobPrefix`: each
 * World's runner claims only its own `${jobPrefix}flows` task. Startup
 * recovery has to respect the same boundary. A World that re-enqueued every
 * active run in the database into its own task would have its runner drive
 * another app's runs, on every boot.
 */
describe('startup recovery scope', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  const originalBaseUrl = process.env.WORKFLOW_LOCAL_BASE_URL;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    const dbUrl = container.getConnectionUri();
    process.env.DATABASE_URL = dbUrl;
    process.env.WORKFLOW_POSTGRES_URL = dbUrl;

    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });

    pool = new TestPool({ connectionString: dbUrl });

    // Point the runner at a loopback port nothing listens on, so it defers
    // its start and every recovered job stays queued where the test can
    // read it.
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        server.close(() => {
          if (address && typeof address === 'object') resolve(address.port);
          else reject(new Error('no port'));
        });
      });
    });
    process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${port}`;
  }, 120_000);

  afterAll(async () => {
    if (originalBaseUrl === undefined) {
      delete process.env.WORKFLOW_LOCAL_BASE_URL;
    } else {
      process.env.WORKFLOW_LOCAL_BASE_URL = originalBaseUrl;
    }
    await pool?.end();
    await container?.stop();
  });

  const runEvent = (eventType: 'run_created' | 'run_started') => ({
    eventType,
    specVersion: SPEC_VERSION_CURRENT,
    eventData: {
      deploymentId: 'postgres',
      workflowName: 'recovery-scope-test',
      input: new Uint8Array([1]),
    },
  });

  /** The run ids queued on a Graphile task, decoded from the job payloads. */
  async function queuedRunIds(task: string): Promise<string[]> {
    const { rows } = await pool.query<{ payload: unknown }>(
      `SELECT jobs.payload FROM graphile_worker._private_jobs AS jobs
         JOIN graphile_worker._private_tasks AS tasks ON tasks.id = jobs.task_id
         WHERE tasks.identifier = $1`,
      [task]
    );
    return rows.map(
      ({ payload }) =>
        JSON.parse(MessageData.parse(payload).data.toString()).runId as string
    );
  }

  test('a World recovers its own and legacy runs, not runs of another prefix', async () => {
    const worldA = createWorld({ pool, jobPrefix: 'app_a_' });
    const worldB = createWorld({ pool, jobPrefix: 'app_b_' });
    // A run written by storage constructed without a World, the same as a
    // run created before `workflow_runs.job_prefix` existed.
    const legacyEvents = createEventsStorage(createClient(pool));

    const runA = `wrun_${ulid()}`;
    const runB = `wrun_${ulid()}`;
    const runLegacy = `wrun_${ulid()}`;
    await worldA.events.create(runA, runEvent('run_created'));
    await worldB.events.create(runB, runEvent('run_created'));
    await legacyEvents.create(runLegacy, runEvent('run_created'));
    const ours = new Set([runA, runB, runLegacy]);

    try {
      await worldA.start();
      const recoveredByA = (await queuedRunIds('app_a_flows')).filter((id) =>
        ours.has(id)
      );
      expect(recoveredByA.sort()).toEqual([runA, runLegacy].sort());

      await worldB.start();
      const recoveredByB = (await queuedRunIds('app_b_flows')).filter((id) =>
        ours.has(id)
      );
      expect(recoveredByB.sort()).toEqual([runB, runLegacy].sort());

      // The public listing stays unscoped: the CLI and the dashboard still
      // see every run in the database.
      const listed = await worldA.runs.list({
        status: ['pending', 'running'],
        resolveData: 'none',
        pagination: { limit: 100 },
      });
      expect(listed.data.map((run) => run.runId)).toEqual(
        expect.arrayContaining([runA, runB, runLegacy])
      );
    } finally {
      await worldA.close();
      await worldB.close();
    }
  });

  test('a World with skipWorkers enqueues but leaves recovery to worker processes', async () => {
    const sender = createWorld({
      pool,
      jobPrefix: 'app_d_',
      skipWorkers: true,
    });
    const worker = createWorld({ pool, jobPrefix: 'app_d_' });

    const interrupted = `wrun_${ulid()}`;
    const sent = `wrun_${ulid()}`;
    await sender.events.create(interrupted, runEvent('run_created'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await sender.start();
      expect(await queuedRunIds('app_d_flows')).not.toContain(interrupted);
      // Says what its runs need, since they stay pending without such workers.
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining(
          'jobPrefix "app_d_" and deploymentId "postgres"'
        )
      );

      // Starting a run or resuming a hook sends a message like this one.
      await sender.queue(
        '__wkf_workflow_recovery-scope-test' as never,
        {
          runId: sent,
        } as never
      );
      expect(await queuedRunIds('app_d_flows')).toContain(sent);

      await worker.start();
      expect(await queuedRunIds('app_d_flows')).toContain(interrupted);
    } finally {
      info.mockRestore();
      await sender.close();
      await worker.close();
    }
  });

  test('a pinned World with skipWorkers logs the configured prefix, not the effective one', async () => {
    const sender = createWorld({
      pool,
      jobPrefix: 'app_e_',
      deploymentId: 'v1',
      skipWorkers: true,
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await sender.start();
      // Its jobs go to `app_e_v1_flows`, but the workers set `app_e_`.
      expect(info).toHaveBeenCalledWith(
        expect.stringContaining('jobPrefix "app_e_" and deploymentId "v1"')
      );
    } finally {
      info.mockRestore();
      await sender.close();
    }
  });

  test('both run creation paths stamp the effective jobPrefix of the World', async () => {
    const custom = createWorld({ pool, jobPrefix: 'app_c_' });
    const defaults = createWorld({ pool });

    const created = `wrun_${ulid()}`;
    const resilient = `wrun_${ulid()}`;
    const defaulted = `wrun_${ulid()}`;
    try {
      const result = await custom.events.create(
        created,
        runEvent('run_created')
      );
      // run_started on a run that does not exist yet recreates it from the
      // queued message, the second place a run row is inserted.
      await custom.events.create(resilient, runEvent('run_started'));
      await defaults.events.create(defaulted, runEvent('run_created'));

      // The prefix is routing metadata, not part of the run's public shape.
      expect(result.run).toBeDefined();
      expect(result.run).not.toHaveProperty('jobPrefix');
    } finally {
      await custom.close();
      await defaults.close();
    }

    const { rows } = await pool.query<{ id: string; job_prefix: string }>(
      'SELECT id, job_prefix FROM workflow.workflow_runs WHERE id = ANY($1)',
      [[created, resilient, defaulted]]
    );
    expect(
      Object.fromEntries(rows.map((row) => [row.id, row.job_prefix]))
    ).toEqual({
      [created]: 'app_c_',
      [resilient]: 'app_c_',
      [defaulted]: 'workflow_',
    });
  });

  /**
   * Runs ended (cancelled) and then moved back to `running`, as a
   * `run_started` racing the run's end did before #5136. The row keeps its
   * completion time, which `WorkflowRunSchema` rejects on a running run.
   */
  async function endedRunsMarkedRunning(
    world: ReturnType<typeof createWorld>,
    runIds: string[]
  ) {
    for (const runId of runIds) {
      await world.events.create(runId, runEvent('run_created'));
      await world.events.create(runId, {
        eventType: 'run_cancelled',
        specVersion: SPEC_VERSION_CURRENT,
      });
    }
    await pool.query(
      `UPDATE workflow.workflow_runs
         SET status = 'running', started_at = now()
         WHERE id = ANY($1)`,
      [runIds]
    );
  }

  test('a run row that fails the run schema is skipped and logged, not thrown out of start()', async () => {
    const world = createWorld({ pool, jobPrefix: 'app_f_' });
    // Increasing ids, so the listing (newest first) reads every invalid run
    // before the valid one. Over a page of them (20) puts a page made only of
    // invalid rows ahead of it.
    const nextId = monotonicFactory();
    const valid = `wrun_${nextId()}`;
    const invalid = Array.from({ length: 21 }, () => `wrun_${nextId()}`);
    await world.events.create(valid, runEvent('run_created'));
    await endedRunsMarkedRunning(world, invalid);
    await expect(world.runs.get(invalid[0])).rejects.toThrow('completedAt');

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(world.start()).resolves.toBeUndefined();
      const ours = new Set([valid, ...invalid]);
      // Legacy runs from the other tests are recovered too; leave them out.
      expect(
        (await queuedRunIds('app_f_flows')).filter((id) => ours.has(id))
      ).toEqual([valid]);

      const skipped = error.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('Skipping run'));
      expect(skipped).toHaveLength(invalid.length);
      for (const runId of invalid) {
        expect(skipped).toContainEqual(
          expect.stringContaining(`Skipping run ${runId} `)
        );
      }
      expect(skipped[0]).toContain('completedAt');
    } finally {
      error.mockRestore();
      await world.close();
    }
  });

  test('migration 0038 puts an ended run marked running back in its terminal status', async () => {
    const world = createWorld({ pool, jobPrefix: 'app_g_' });
    const ended = `wrun_${ulid()}`;
    const noTerminalEvent = `wrun_${ulid()}`;
    const active = `wrun_${ulid()}`;
    try {
      await endedRunsMarkedRunning(world, [ended]);
      await world.events.create(noTerminalEvent, runEvent('run_created'));
      await world.events.create(active, runEvent('run_created'));
      await pool.query(
        `UPDATE workflow.workflow_runs
           SET status = 'running', completed_at = now()
           WHERE id = $1`,
        [noTerminalEvent]
      );

      // `bootstrap` applied it already; it is idempotent, so apply it again.
      const migration = readFileSync(
        fileURLToPath(
          new URL(
            '../src/drizzle/migrations/0038_repair_ended_runs_marked_active.sql',
            import.meta.url
          )
        ),
        'utf8'
      );
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const statement of migration.split('--> statement-breakpoint')) {
          await client.query(statement);
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      const repaired = await world.runs.get(ended);
      expect(repaired.status).toBe('cancelled');
      expect(repaired.completedAt).toBeInstanceOf(Date);
      // Without a terminal event there is no status to restore.
      await expect(world.runs.get(noTerminalEvent)).rejects.toThrow(
        'completedAt'
      );
      expect((await world.runs.get(active)).status).toBe('pending');
    } finally {
      await world.close();
    }
  });
});
