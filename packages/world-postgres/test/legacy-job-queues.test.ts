import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { makeWorkerUtils, run, type WorkerUtils } from 'graphile-worker';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createLegacyJobQueues,
  REPAIR_EVERY_RECLAIMS,
  REPAIRS_AFTER_REMOVAL,
} from '../src/legacy-job-queues.js';
import { TestPool } from './pool.js';

/**
 * Removing the per-run Graphile queues earlier versions left
 * (`legacy-job-queues.ts`, https://github.com/vercel/workflow/issues/5378),
 * against a real Postgres and Graphile Worker schema.
 */
describe.skipIf(process.platform === 'win32')(
  'per-run Graphile queues left by earlier versions (real database)',
  () => {
    let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
    let pool: TestPool;
    let utils: WorkerUtils;

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:15-alpine').start();
      pool = new TestPool({
        connectionString: container.getConnectionUri(),
        max: 10,
      });
      utils = await makeWorkerUtils({ pgPool: pool });
      await utils.migrate();
    }, 120_000);

    afterEach(async () => {
      await pool.query(
        'TRUNCATE graphile_worker._private_jobs, graphile_worker._private_job_queues'
      );
    });

    afterAll(async () => {
      await utils?.release();
      await pool?.end();
      await container?.stop();
    });

    const reclaimer = (
      opts: {
        jobPrefix?: string;
        graphileSchema?: string;
        batchSize?: number;
        maxBatches?: number;
      } = {}
    ) =>
      createLegacyJobQueues(pool as any, { jobPrefix: 'workflow_', ...opts });

    /** A job of `task` naming a queue that no longer exists. */
    async function strandedJob(task: string) {
      const job = await utils.addJob(task, {});
      await pool.query(
        'UPDATE graphile_worker._private_jobs SET job_queue_id = -1 WHERE id = $1',
        [job.id]
      );
    }

    /**
     * Adds a job to `queueName` in a transaction that commits only after
     * `during` ran, as Graphile's `add_job` does when its insert races a
     * removal.
     */
    async function addJobDuring(
      task: string,
      queueName: string,
      during: () => Promise<void>
    ) {
      const adder = await pool.connect();
      try {
        await adder.query('BEGIN');
        await adder.query(
          `SELECT graphile_worker.add_job($1, '{}'::json, queue_name => $2)`,
          [task, queueName]
        );
        await during();
        await adder.query('COMMIT');
      } finally {
        adder.release();
      }
    }

    /** Resolves once Graphile Worker has run a job of `task`. */
    async function runsJob(task: string) {
      const ran = Promise.withResolvers<void>();
      const runner = await run({
        pgPool: pool,
        concurrency: 1,
        pollInterval: 50,
        noHandleSignals: true,
        taskList: { [task]: async () => ran.resolve() },
      });
      try {
        await ran.promise;
      } finally {
        await runner.stop();
      }
    }

    /** An empty queue row, as Graphile leaves one once its last job is done. */
    async function emptyQueue(name: string, locked = false) {
      await pool.query(
        `INSERT INTO graphile_worker._private_job_queues (queue_name, locked_at, locked_by)
         VALUES ($1, CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN 'worker' END)`,
        [name, locked]
      );
    }

    async function queueNames() {
      const { rows } = await pool.query<{ queue_name: string }>(
        'SELECT queue_name FROM graphile_worker._private_job_queues ORDER BY queue_name'
      );
      return rows.map((row) => row.queue_name);
    }

    async function jobQueueIds() {
      const { rows } = await pool.query<{
        task_identifier: string;
        queue_name: string | null;
        job_queue_id: number | null;
      }>(
        `SELECT tasks.identifier AS task_identifier, job_queues.queue_name, jobs.job_queue_id
           FROM graphile_worker._private_jobs AS jobs
           JOIN graphile_worker._private_tasks AS tasks ON tasks.id = jobs.task_id
           LEFT JOIN graphile_worker._private_job_queues AS job_queues
             ON job_queues.id = jobs.job_queue_id
          ORDER BY jobs.id`
      );
      return rows;
    }

    it("removes this World's empty, unlocked per-run queues and nothing else", async () => {
      // Left by earlier versions: an orchestrator queue and an executor queue.
      await emptyQueue('workflow_flows:wrun_01AAA');
      await emptyQueue('workflow_flows:wrun_01BBB:executor');
      // Kept: locked (a job of its queue is running), not empty, another
      // prefix's, another application's, not a per-run queue, and a name
      // with a deployment id, which no version gave a per-run queue.
      await emptyQueue('workflow_dpl-1.2@x_flows:wrun_01CCC:executor');
      await emptyQueue('workflow_flows:wrun_01LOCKED:executor', true);
      await utils.addJob(
        'workflow_flows',
        {},
        { queueName: 'workflow_flows:wrun_01BUSY:executor' }
      );
      await emptyQueue('other_flows:wrun_01OTHER:executor');
      await emptyQueue('billing:wrun_01APP');
      await emptyQueue('workflow_flows');
      await emptyQueue('workflow_flows:wrun_01X:executor:extra');
      await emptyQueue('workflow_flowsextra:wrun_01Y');

      expect(await reclaimer().reclaim()).toEqual({ queues: 2, jobs: 0 });
      expect(await queueNames()).toEqual([
        'billing:wrun_01APP',
        'other_flows:wrun_01OTHER:executor',
        'workflow_dpl-1.2@x_flows:wrun_01CCC:executor',
        'workflow_flows',
        'workflow_flows:wrun_01BUSY:executor',
        'workflow_flows:wrun_01LOCKED:executor',
        'workflow_flows:wrun_01X:executor:extra',
        'workflow_flowsextra:wrun_01Y',
      ]);
      // Idempotent.
      expect(await reclaimer().reclaim()).toEqual({ queues: 0, jobs: 0 });
    });

    it('works in the graphileSchema option, and in no other schema', async () => {
      const graphileSchema = 'legacy"jobs';
      const quoted = '"legacy""jobs"';
      const custom = await makeWorkerUtils({
        pgPool: pool,
        schema: graphileSchema,
      });
      try {
        await custom.migrate();
        await pool.query(
          `INSERT INTO ${quoted}._private_job_queues (queue_name)
           VALUES ('workflow_flows:wrun_01CUSTOM')`
        );
        const job = await custom.addJob('workflow_flows', {});
        await pool.query(
          `UPDATE ${quoted}._private_jobs SET job_queue_id = -1 WHERE id = $1`,
          [job.id]
        );
        await emptyQueue('workflow_flows:wrun_01DEFAULT');
        await strandedJob('workflow_flows');

        expect(await reclaimer({ graphileSchema }).reclaim()).toEqual({
          queues: 1,
          jobs: 1,
        });
        // The default schema's rows are another World's.
        expect(await queueNames()).toEqual(['workflow_flows:wrun_01DEFAULT']);
        expect((await jobQueueIds())[0].job_queue_id).toBe(-1);
      } finally {
        await custom.release();
        await pool.query(`DROP SCHEMA IF EXISTS ${quoted} CASCADE`);
      }
    });

    it('spreads a large backlog over several reclaims', async () => {
      await pool.query(
        `INSERT INTO graphile_worker._private_job_queues (queue_name)
         SELECT 'workflow_flows:wrun_' || n || ':executor' FROM generate_series(1, 5) AS n`
      );
      const limited = reclaimer({ batchSize: 2, maxBatches: 2 });
      expect(await limited.reclaim()).toEqual({ queues: 4, jobs: 0 });
      expect(await queueNames()).toHaveLength(1);
      expect(await limited.reclaim()).toEqual({ queues: 1, jobs: 0 });
      expect(await queueNames()).toEqual([]);
    });

    it('stops between batches once the queue is closing', async () => {
      await pool.query(
        `INSERT INTO graphile_worker._private_job_queues (queue_name)
         SELECT 'workflow_flows:wrun_' || n FROM generate_series(1, 4) AS n`
      );
      let batches = 0;
      const result = await reclaimer({ batchSize: 1, maxBatches: 10 }).reclaim(
        () => batches++ >= 2
      );
      expect(result.queues).toBe(2);
      expect(await queueNames()).toHaveLength(2);
    });

    // Graphile's `add_job` ensures the queue row exists, then inserts the job
    // with that row's id. A removal that commits between the two, before the
    // job commits, leaves the job naming a queue that is gone, which
    // `get_job` never picks up. The next reclaim moves it out of the queue.
    it('lets a job added to a queue while it was removed run', async () => {
      await emptyQueue('workflow_flows:wrun_01RACE:executor');
      const reclaim = reclaimer();
      await addJobDuring(
        'workflow_flows_executor',
        'workflow_flows:wrun_01RACE:executor',
        async () => {
          // The job is not committed yet, so the queue still looks empty.
          expect(await reclaim.reclaim()).toEqual({ queues: 1, jobs: 0 });
        }
      );
      expect(await queueNames()).toEqual([]);
      const [stranded] = await jobQueueIds();
      expect(stranded.job_queue_id).not.toBeNull();
      expect(stranded.queue_name).toBeNull();

      // The next reclaim after a removal repairs.
      expect(await reclaim.reclaim()).toEqual({ queues: 0, jobs: 1 });
      expect(await jobQueueIds()).toEqual([
        {
          task_identifier: 'workflow_flows_executor',
          queue_name: null,
          job_queue_id: null,
        },
      ]);
      // Graphile Worker now runs it.
      await runsJob('workflow_flows_executor');
    }, 30_000);

    it('lets that job run when the process that removed its queue exits before repairing', async () => {
      // A process that is already running, and has done its first reclaim.
      const survivor = reclaimer();
      expect(await survivor.reclaim()).toEqual({ queues: 0, jobs: 0 });

      await emptyQueue('workflow_flows:wrun_01EXIT:executor');
      // The process that removes the queue, then exits: it never reclaims
      // again.
      const exiting = reclaimer();
      await addJobDuring(
        'workflow_flows_executor',
        'workflow_flows:wrun_01EXIT:executor',
        async () => {
          expect(await exiting.reclaim()).toEqual({ queues: 1, jobs: 0 });
        }
      );
      const [stranded] = await jobQueueIds();
      expect(stranded.queue_name).toBeNull();
      expect(stranded.job_queue_id).not.toBeNull();

      // The surviving process repairs it within its periodic cadence.
      let repaired = 0;
      for (let i = 0; i < REPAIR_EVERY_RECLAIMS && repaired === 0; i++) {
        repaired = (await survivor.reclaim()).jobs;
      }
      expect(repaired).toBe(1);
      await runsJob('workflow_flows_executor');
    }, 30_000);

    it('lets that job run when no process survives, once the next one starts', async () => {
      await emptyQueue('workflow_flows:wrun_01RESTART');
      await addJobDuring(
        'workflow_flows',
        'workflow_flows:wrun_01RESTART',
        async () => {
          expect(await reclaimer().reclaim()).toEqual({ queues: 1, jobs: 0 });
        }
      );
      // A process started afterwards repairs on its first reclaim.
      expect(await reclaimer().reclaim()).toEqual({ queues: 0, jobs: 1 });
      await runsJob('workflow_flows');
    }, 30_000);

    it('repairs on its first reclaim, periodically, and on the ones after a removal', async () => {
      const reclaim = reclaimer();
      // Reclaims at which a queue is removed, and the reclaims expected to
      // repair: the periodic ones and the ones after a removal.
      const removals = new Set([1, REPAIR_EVERY_RECLAIMS + 2]);
      const total = 2 * REPAIR_EVERY_RECLAIMS + REPAIRS_AFTER_REMOVAL + 3;
      const repairs = new Set<number>();
      for (let i = 0; i < total; i++) {
        if (i % REPAIR_EVERY_RECLAIMS === 0) repairs.add(i);
        if (removals.has(i)) {
          for (let j = 0; j <= REPAIRS_AFTER_REMOVAL; j++) repairs.add(i + j);
        }
      }
      // Both a reclaim that repairs and one that does not.
      expect(repairs.size).toBeGreaterThan(0);
      expect(repairs.size).toBeLessThan(total);

      let pending = 0;
      for (let i = 0; i < total; i++) {
        await strandedJob('workflow_flows');
        pending++;
        if (removals.has(i)) await emptyQueue(`workflow_flows:wrun_01R${i}`);
        const expected = repairs.has(i)
          ? { queues: removals.has(i) ? 1 : 0, jobs: pending }
          : { queues: 0, jobs: 0 };
        expect(await reclaim.reclaim(), `reclaim ${i}`).toEqual(expected);
        if (repairs.has(i)) pending = 0;
      }
    });

    it("touches and counts only its own application's queues and jobs, not a longer prefix's", async () => {
      // Two applications sharing the schema: `billing_` and `billing_admin_`.
      await emptyQueue('billing_flows:wrun_01MINE');
      await emptyQueue('billing_flows:wrun_01MINE:executor');
      await emptyQueue('billing_admin_flows:wrun_01THEIRS');
      await emptyQueue('billing_admin_flows:wrun_01THEIRS:executor');
      await strandedJob('billing_flows_executor');
      await strandedJob('billing_admin_flows');
      await strandedJob('billing_admin_flows_executor');

      expect(await reclaimer({ jobPrefix: 'billing_' }).reclaim()).toEqual({
        queues: 2,
        jobs: 1,
      });
      expect(await queueNames()).toEqual([
        'billing_admin_flows:wrun_01THEIRS',
        'billing_admin_flows:wrun_01THEIRS:executor',
      ]);
      expect(
        (await jobQueueIds()).map((job) => [
          job.task_identifier,
          job.job_queue_id === null,
        ])
      ).toEqual([
        ['billing_flows_executor', true],
        ['billing_admin_flows', false],
        ['billing_admin_flows_executor', false],
      ]);

      // The other application's own reclaim takes its rows.
      expect(
        await reclaimer({ jobPrefix: 'billing_admin_' }).reclaim()
      ).toEqual({ queues: 2, jobs: 2 });
    });

    it('matches a job prefix literally, not as a pattern', async () => {
      await emptyQueue('billing_flows:wrun_01LITERAL');
      await strandedJob('billing_flows');
      // `_` and `%` are LIKE wildcards, `.` a regular expression's.
      for (const jobPrefix of ['b_lling_', 'bill%', 'b.lling_']) {
        expect(await reclaimer({ jobPrefix }).reclaim()).toEqual({
          queues: 0,
          jobs: 0,
        });
      }
      expect(await queueNames()).toEqual(['billing_flows:wrun_01LITERAL']);
    });

    it("leaves another application's jobs alone, even when their queue is gone", async () => {
      await utils.addJob('billing_task', {}, { queueName: 'billing:queue' });
      await pool.query(
        `DELETE FROM graphile_worker._private_job_queues WHERE queue_name = 'billing:queue'`
      );
      expect(await reclaimer().reclaim()).toEqual({ queues: 0, jobs: 0 });
      const [job] = await jobQueueIds();
      expect(job.job_queue_id).not.toBeNull();
    });
  }
);
