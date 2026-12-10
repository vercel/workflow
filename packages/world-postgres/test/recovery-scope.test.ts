import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  IN_PROCESS_QUEUE_HANDLER,
  type InProcessDelivery,
  SPEC_VERSION_CURRENT,
} from '@workflow/world';
import type { Pool } from 'pg';
import { ulid } from 'ulid';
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
    // No flow handler is registered in this process, so no World here starts
    // a runner and every recovered job stays queued where the test can read
    // it.
  }, 120_000);

  afterAll(async () => {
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

  test("a run that recorded no namespace reaches a flow handler registered under another prefix than the World's", async () => {
    // The route was built without WORKFLOW_QUEUE_NAMESPACE; the World is
    // configured with a namespace, so its own prefix is another one (#5442).
    const world = createWorld({ pool, jobPrefix: 'app_ns_', namespace: 'app' });
    const runId = `wrun_${ulid()}`;
    await world.events.create(runId, runEvent('run_created'));

    const delivered: string[] = [];
    let deliveredRun!: () => void;
    const reached = new Promise<void>((resolve) => {
      deliveredRun = resolve;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      world.registerHandler(
        '__wkf_workflow_',
        Object.assign(async () => Response.json({ ok: true }), {
          [IN_PROCESS_QUEUE_HANDLER]: async ({
            message,
          }: InProcessDelivery) => {
            const id = (message as { runId?: string }).runId;
            if (id) delivered.push(id);
            if (id === runId) deliveredRun();
            return undefined;
          },
        })
      );
      await world.start();
      await reached;
      expect(delivered).toContain(runId);
    } finally {
      warn.mockRestore();
      await world.close();
    }
  });
});
