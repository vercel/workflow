import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  getQueueTopicPrefix,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { makeWorkerUtils } from 'graphile-worker';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createQueue, type PostgresQueue } from '../src/queue.js';
import { TestPool } from './pool.js';

/**
 * The default job-lease policy, with neither `jobLockStaleSeconds` nor
 * `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS` set: every delivery renews its
 * lock and registers its worker as renewing, and the sweep releases only the
 * jobs whose holder registered.
 * Real Graphile Workers against a real Postgres; the default window is
 * shortened to {@link STALE_SECONDS} through the queue's test hook.
 */
describe.skipIf(process.platform === 'win32')(
  'Postgres queue default job lease (real database and Graphile)',
  () => {
    const STALE_SECONDS = 2;
    const originalBaseUrl = process.env.WORKFLOW_LOCAL_BASE_URL;
    const originalStaleEnv =
      process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS;
    let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
    let connectionString: string;
    let pool: Pool;
    let server: Server;
    let deliveries: Array<{ attempt: string }> = [];
    let respond: (response: ServerResponse) => void = (response) =>
      response.end('{}');
    let releaseHeldResponses = () => {};
    const queues: PostgresQueue[] = [];
    const children: ChildProcess[] = [];

    /** A live host on the default policy, with a short default window. */
    function startQueue() {
      const queue = createQueue(
        {
          connectionString,
          queueConcurrency: 1,
          applicationManagedShutdown: true,
        },
        pool,
        { defaultJobLockStaleSeconds: STALE_SECONDS }
      );
      queues.push(queue);
      return queue;
    }

    async function jobRows() {
      return (
        await pool.query<{
          id: string;
          attempts: number;
          queue_name: string | null;
          locked_by: string | null;
          locked_at: Date | null;
        }>(
          'SELECT id, attempts, queue_name, locked_by, locked_at FROM graphile_worker.jobs ORDER BY id'
        )
      ).rows;
    }

    /** The Graphile job that owns the run's delivery lease, if any. */
    async function leaseOwner(runId: string) {
      const { rows } = await pool.query<{ owner_job_id: string }>(
        'SELECT owner_job_id FROM workflow.workflow_run_delivery_leases WHERE run_id = $1',
        [runId]
      );
      return rows[0]?.owner_job_id;
    }

    async function holders() {
      return (
        await pool.query<{ worker_id: string }>(
          'SELECT worker_id FROM workflow.workflow_job_lock_holders'
        )
      ).rows.map((row) => row.worker_id);
    }

    /**
     * Runs `crashing-queue.mjs`, which claims one delivery and holds it, and
     * SIGKILLs it once the claim is in. Returns the orphaned job.
     */
    async function orphanJob(env: Record<string, string>) {
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(
            new URL('./fixtures/crashing-queue.mjs', import.meta.url)
          ),
        ],
        {
          env: {
            ...process.env,
            DEBUG: '',
            WORKFLOW_POSTGRES_URL: connectionString,
            ...env,
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      );
      children.push(child);
      const exited = once(child, 'exit');
      if (!child.stdout) throw new Error('Expected piped stdout');
      let claimed = false;
      for await (const line of createInterface({ input: child.stdout })) {
        if (/^claimed (\S+)$/.test(line)) {
          claimed = true;
          break;
        }
      }
      expect(claimed).toBe(true);
      child.kill('SIGKILL');
      await exited;
      const [orphan] = await jobRows();
      expect(orphan).toMatchObject({ attempts: 1 });
      expect(orphan!.locked_by).not.toBeNull();
      return orphan!;
    }

    const sleep = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    beforeAll(async () => {
      delete process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS;
      container = await new PostgreSqlContainer('postgres:15-alpine').start();
      connectionString = container.getConnectionUri();
      pool = new TestPool({ connectionString, max: 10 });
      const utils = await makeWorkerUtils({ pgPool: pool });
      await utils.migrate();
      await utils.release();
      // The holder table, as `bootstrap` creates it (migration 0030).
      await pool.query('CREATE SCHEMA IF NOT EXISTS workflow');
      await pool.query(
        await readFile(
          new URL(
            '../src/drizzle/migrations/0030_add_job_lock_holders.sql',
            import.meta.url
          ),
          'utf8'
        )
      );
      // And the run delivery leases (migration 0031).
      await pool.query(
        await readFile(
          new URL(
            '../src/drizzle/migrations/0031_add_run_delivery_leases.sql',
            import.meta.url
          ),
          'utf8'
        )
      );
      server = createServer(async (request, response) => {
        await request.toArray();
        deliveries.push({
          attempt: String(request.headers['x-vqs-message-attempt']),
        });
        respond(response);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Expected a TCP server');
      process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${address.port}`;
    }, 120_000);

    afterEach(async () => {
      releaseHeldResponses();
      for (const child of children.splice(0)) child.kill('SIGKILL');
      await Promise.all(queues.splice(0).map((queue) => queue.close()));
      await pool.query(
        'TRUNCATE graphile_worker._private_jobs, graphile_worker._private_job_queues, workflow.workflow_job_lock_holders, workflow.workflow_run_delivery_leases'
      );
      deliveries = [];
      respond = (response) => response.end('{}');
      releaseHeldResponses = () => {};
    });

    afterAll(async () => {
      if (originalBaseUrl === undefined) {
        delete process.env.WORKFLOW_LOCAL_BASE_URL;
      } else {
        process.env.WORKFLOW_LOCAL_BASE_URL = originalBaseUrl;
      }
      if (originalStaleEnv !== undefined) {
        process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS = originalStaleEnv;
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      await pool.end();
      await container.stop();
    });

    test("another host wakes a SIGKILLed worker's spec 9 run within the window", async () => {
      const runId = 'wrun_default_killed';
      const orphan = await orphanJob({
        CRASHING_QUEUE_RUN_ID: runId,
        CRASHING_QUEUE_RUN_SPEC_VERSION: String(
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        ),
      });
      // A plain job, not in a per-run named queue, that owns the run's lease.
      expect(orphan.queue_name).toBeNull();
      expect(await leaseOwner(runId)).toBe(orphan.id);
      // The dead worker registered as renewing before its delivery ran.
      expect(await holders()).toContain(orphan.locked_by);

      // A live host on the default policy: nothing restarts, and nothing
      // re-enqueues the run.
      await startQueue().start();

      await expect
        .poll(() => deliveries, { timeout: 15_000, interval: 100 })
        .toEqual([{ attempt: '2' }]);
      await expect.poll(jobRows, { timeout: 5_000, interval: 100 }).toEqual([]);
    }, 30_000);

    test('a live slow spec 9 delivery that renews is not released', async () => {
      const release = Promise.withResolvers<void>();
      releaseHeldResponses = release.resolve;
      respond = (response) => {
        release.promise.then(() => response.end('{}'));
      };
      const first = startQueue();
      // A second host whose sweeps would release the job if its lock went
      // stale.
      const second = startQueue();
      await Promise.all([first.start(), second.start()]);

      await first.queue(`${getQueueTopicPrefix('workflow')}test`, {
        runId: 'wrun_default_slow',
        runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      } as never);
      await expect
        .poll(() => deliveries.length, { timeout: 5_000, interval: 50 })
        .toBe(1);
      const [claimed] = await jobRows();
      expect(claimed!.queue_name).toBeNull();
      expect(await leaseOwner('wrun_default_slow')).toBe(claimed!.id);

      // Hold the delivery for three stale windows.
      await sleep(STALE_SECONDS * 3 * 1000);
      const [held] = await jobRows();
      expect(held).toMatchObject({
        id: claimed!.id,
        attempts: 1,
        locked_by: claimed!.locked_by,
      });
      expect((held!.locked_at as Date).getTime()).toBeGreaterThan(
        (claimed!.locked_at as Date).getTime() + STALE_SECONDS * 1000
      );

      release.resolve();
      await expect.poll(jobRows, { timeout: 5_000, interval: 100 }).toEqual([]);
      expect(deliveries).toEqual([{ attempt: '1' }]);
    }, 30_000);

    test('leaves the spec 9 job of a holder that does not renew (an earlier version) locked', async () => {
      // `jobLockStaleSeconds: 0` behaves as a 5.1.0 process on its default:
      // it neither renews nor registers.
      const orphan = await orphanJob({
        CRASHING_QUEUE_RUN_ID: 'wrun_default_old_holder',
        CRASHING_QUEUE_RUN_SPEC_VERSION: String(
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        ),
        CRASHING_QUEUE_STALE_SECONDS: '0',
      });
      expect(await holders()).not.toContain(orphan.locked_by);

      await startQueue().start();
      // Several sweeps past the window.
      await sleep(STALE_SECONDS * 4 * 1000);

      expect(deliveries).toEqual([]);
      expect(await jobRows()).toMatchObject([
        { id: orphan.id, attempts: 1, locked_by: orphan.locked_by },
      ]);
    }, 30_000);

    test("another host redelivers a SIGKILLed worker's queued step within the window", async () => {
      const orphan = await orphanJob({
        CRASHING_QUEUE_RUN_ID: 'wrun_default_step',
        CRASHING_QUEUE_RUN_SPEC_VERSION: String(
          SPEC_VERSION_SINGLE_ORCHESTRATOR
        ),
        CRASHING_QUEUE_STEP_ID: 'step_default_killed',
      });
      expect(await leaseOwner('wrun_default_step')).toBeUndefined();
      expect(await holders()).toContain(orphan.locked_by);

      await startQueue().start();

      await expect
        .poll(() => deliveries, { timeout: 15_000, interval: 100 })
        .toEqual([{ attempt: '2' }]);
      await expect.poll(jobRows, { timeout: 5_000, interval: 100 }).toEqual([]);
    }, 30_000);

    test('a live slow step that renews is not released', async () => {
      const release = Promise.withResolvers<void>();
      releaseHeldResponses = release.resolve;
      respond = (response) => {
        release.promise.then(() => response.end('{}'));
      };
      const first = startQueue();
      const second = startQueue();
      await Promise.all([first.start(), second.start()]);

      await first.queue(
        `${getQueueTopicPrefix('workflow')}test`,
        {
          runId: 'wrun_default_slow_step',
          runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          stepId: 'step_default_slow',
        } as never,
        { idempotencyKey: 'step_default_slow' }
      );
      await expect
        .poll(() => deliveries.length, { timeout: 5_000, interval: 50 })
        .toBe(1);
      const [claimed] = await jobRows();
      expect(await leaseOwner('wrun_default_slow_step')).toBeUndefined();

      await sleep(STALE_SECONDS * 3 * 1000);
      expect(await jobRows()).toMatchObject([
        { id: claimed!.id, attempts: 1, locked_by: claimed!.locked_by },
      ]);

      release.resolve();
      await expect.poll(jobRows, { timeout: 5_000, interval: 100 }).toEqual([]);
      expect(deliveries).toEqual([{ attempt: '1' }]);
    }, 30_000);

    test('leaves the queued step of a holder that does not renew (an earlier version) locked', async () => {
      const orphan = await orphanJob({
        CRASHING_QUEUE_STEP_ID: 'step_default_old_holder',
        CRASHING_QUEUE_STALE_SECONDS: '0',
      });
      expect(await holders()).not.toContain(orphan.locked_by);

      await startQueue().start();
      await sleep(STALE_SECONDS * 4 * 1000);

      expect(deliveries).toEqual([]);
      expect(await jobRows()).toMatchObject([
        { id: orphan.id, attempts: 1, locked_by: orphan.locked_by },
      ]);
    }, 30_000);

    test("redelivers a SIGKILLed worker's spec 8 job, which owns no run lease", async () => {
      const orphan = await orphanJob({});
      expect(await holders()).toContain(orphan.locked_by);

      await startQueue().start();

      await expect
        .poll(() => deliveries, { timeout: 15_000, interval: 100 })
        .toEqual([{ attempt: '2' }]);
      await expect.poll(jobRows, { timeout: 5_000, interval: 100 }).toEqual([]);
    }, 30_000);
  }
);
