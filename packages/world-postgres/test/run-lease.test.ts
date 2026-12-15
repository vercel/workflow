import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { makeWorkerUtils, type WorkerUtils } from 'graphile-worker';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRunLeases, type LeftJob } from '../src/run-lease.js';
import { isUncommittedConnectionLoss } from '../src/transport-errors.js';
import { TestPool } from './pool.js';

/**
 * Per-run delivery leases (`run-lease.ts`) against a real Postgres and
 * Graphile Worker schema. Graphile jobs are added and locked by hand, so each
 * test sets up exactly the owner state it needs.
 */
describe.skipIf(process.platform === 'win32')(
  'run delivery leases (real database)',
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
      await pool.query('CREATE SCHEMA IF NOT EXISTS workflow');
      await pool.query(
        await readFile(
          new URL(
            '../src/drizzle/migrations/0031_add_run_delivery_leases.sql',
            import.meta.url
          ),
          'utf8'
        )
      );
    }, 120_000);

    afterEach(async () => {
      await pool.query(
        'TRUNCATE graphile_worker._private_jobs, workflow.workflow_run_delivery_leases'
      );
    });

    afterAll(async () => {
      await utils?.release();
      await pool?.end();
      await container?.stop();
    });

    /** A Graphile job, optionally locked as a running delivery holds it. */
    async function job(
      opts: { locked?: boolean; attempts?: number; maxAttempts?: number } = {}
    ) {
      const added = await utils.addJob(
        'lease_test',
        { n: Math.random() },
        { maxAttempts: opts.maxAttempts ?? 25 }
      );
      await pool.query(
        `UPDATE graphile_worker._private_jobs
            SET locked_at = CASE WHEN $2 THEN now() END,
                locked_by = CASE WHEN $2 THEN 'worker' END,
                attempts = $3
          WHERE id = $1`,
        [added.id, opts.locked ?? true, opts.attempts ?? 1]
      );
      return String(added.id);
    }

    const left = (marker: string): LeftJob => ({
      task: 'lease_test',
      payload: { marker },
      jobKey: `left:${marker}`,
      maxAttempts: 7,
    });

    async function row(runId: string) {
      const { rows } = await pool.query(
        'SELECT owner_job_id::text AS owner, wake, wake_resume, deferred FROM workflow.workflow_run_delivery_leases WHERE run_id = $1',
        [runId]
      );
      return rows[0];
    }

    async function jobsByKey(key: string) {
      const { rows } = await pool.query(
        'SELECT tasks.identifier AS task_identifier, jobs.payload, jobs.max_attempts FROM graphile_worker._private_jobs AS jobs JOIN graphile_worker._private_tasks AS tasks ON tasks.id = jobs.task_id WHERE jobs.key = $1',
        [key]
      );
      return rows;
    }

    it('gives the lease to one delivery and leaves the others’ messages for it', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      const second = await job();
      const third = await job();
      const fourth = await job();

      await expect(
        leases.claim('run_a', owner, left('own'), 'wake', false)
      ).resolves.toEqual({ owner: true });
      await expect(
        leases.claim('run_a', second, left('plain'), 'wake', false)
      ).resolves.toEqual({ owner: false });
      // A wake with a resume's timing replaces a plain one, and later plain
      // wakes do not replace it.
      await expect(
        leases.claim('run_a', third, left('resume'), 'wake', true)
      ).resolves.toEqual({ owner: false });
      await leases.claim('run_a', fourth, left('later'), 'wake', false);
      // A message no re-run covers is kept, in order.
      await leases.claim('run_a', second, left('start'), 'deferred', false);
      await leases.claim('run_a', third, left('hook'), 'deferred', false);

      expect(await row('run_a')).toEqual({
        owner,
        wake: left('resume'),
        wake_resume: true,
        deferred: [left('start'), left('hook')],
      });
      // The owner's re-run takes the wake; the deferred ones stay.
      await expect(leases.takeWake('run_a', owner)).resolves.toEqual(
        left('resume')
      );
      await expect(leases.takeWake('run_a', owner)).resolves.toBeUndefined();
      // Only the owner takes it.
      await leases.claim('run_a', second, left('plain'), 'wake', false);
      await expect(leases.takeWake('run_a', second)).resolves.toBeUndefined();
      expect((await row('run_a')).wake).toEqual(left('plain'));
    });

    it('re-adds what was left on the lease as jobs when it is released, and frees it', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      const other = await job();
      await leases.claim('run_b', owner, left('own'), 'wake', false);
      await leases.claim('run_b', other, left('wake'), 'wake', false);
      await leases.claim('run_b', other, left('start'), 'deferred', false);

      await leases.release('run_b', owner);

      expect(await row('run_b')).toBeUndefined();
      for (const marker of ['wake', 'start']) {
        expect(await jobsByKey(`left:${marker}`)).toEqual([
          {
            task_identifier: 'lease_test',
            payload: { marker },
            max_attempts: 7,
          },
        ]);
      }
      // Free: the next delivery takes it.
      await expect(
        leases.claim('run_b', other, left('next'), 'wake', false)
      ).resolves.toEqual({ owner: true });
    });

    it('releases a lease with nothing left on it without re-adding anything', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      await leases.claim('run_c', owner, left('own'), 'wake', false);
      await leases.release('run_c', owner);
      expect(await row('run_c')).toBeUndefined();
      expect(await jobsByKey('left:own')).toEqual([]);
      // Releasing a lease this job does not own changes nothing.
      const other = await job();
      await leases.claim('run_c', other, left('own'), 'wake', false);
      await leases.release('run_c', owner);
      expect((await row('run_c')).owner).toBe(other);
    });

    it('gives a crashed holder’s redelivery, the same job, its lease back', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      const other = await job();
      await leases.claim('run_d', owner, left('own'), 'wake', false);
      await leases.claim('run_d', other, left('wake'), 'wake', false);
      // The holder died and its lock was released: the job waits to be
      // redelivered, with attempts left, so it still owns the lease.
      await pool.query(
        'UPDATE graphile_worker._private_jobs SET locked_at = NULL, locked_by = NULL WHERE id = $1',
        [owner]
      );
      await expect(
        leases.claim('run_d', other, left('again'), 'wake', false)
      ).resolves.toEqual({ owner: false });
      await expect(
        leases.claim('run_d', owner, left('own'), 'wake', false)
      ).resolves.toEqual({ owner: true });
      // With what was left for it.
      expect((await row('run_d')).wake).toEqual(left('wake'));
    });

    it('lets the next delivery take over a lease whose owner can no longer run, keeping what was left on it', async () => {
      const leases = createRunLeases(pool);
      const completed = await job();
      const exhausted = await job({ attempts: 3, maxAttempts: 3 });
      const other = await job();
      await leases.claim('run_e', completed, left('own'), 'wake', false);
      await leases.claim('run_e', other, left('start'), 'deferred', false);
      // Its job finished without releasing (a failed release, say).
      await pool.query(
        'DELETE FROM graphile_worker._private_jobs WHERE id = $1',
        [completed]
      );
      await expect(
        leases.claim('run_e', other, left('own'), 'wake', false)
      ).resolves.toEqual({ owner: true });
      expect(await row('run_e')).toMatchObject({
        owner: other,
        deferred: [left('start')],
      });

      // A job that used its last attempt and is no longer locked will
      // never run again.
      await leases.claim('run_f', exhausted, left('own'), 'wake', false);
      await pool.query(
        'UPDATE graphile_worker._private_jobs SET locked_at = NULL, locked_by = NULL WHERE id = $1',
        [exhausted]
      );
      await expect(
        leases.claim('run_f', other, left('own'), 'wake', false)
      ).resolves.toEqual({ owner: true });
    });

    it('keeps a running delivery on its last attempt as the owner', async () => {
      const leases = createRunLeases(pool);
      const last = await job({ attempts: 3, maxAttempts: 3 });
      const other = await job();
      await leases.claim('run_g', last, left('own'), 'wake', false);
      await expect(
        leases.claim('run_g', other, left('wake'), 'wake', false)
      ).resolves.toEqual({ owner: false });
    });

    it('adds a handoff’s continuation and hands it the lease in one transaction', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      const other = await job();
      await leases.claim('run_h', owner, left('own'), 'wake', false);
      const continuation = {
        task: 'lease_test',
        payload: { marker: 'continuation' },
        jobKey: 'continuation:run_h',
        jobKeyMode: 'preserve_run_at' as const,
        maxAttempts: 9,
        priority: -1,
      };
      await expect(leases.handoff('run_h', owner, continuation)).resolves.toBe(
        true
      );
      const [added] = (
        await pool.query<{
          id: string;
          priority: number;
          max_attempts: number;
        }>(
          "SELECT id::text AS id, priority, max_attempts FROM graphile_worker._private_jobs WHERE key = 'continuation:run_h'"
        )
      ).rows;
      expect(added).toMatchObject({ priority: -1, max_attempts: 9 });
      expect((await row('run_h')).owner).toBe(added!.id);

      // A delivery that finds the continuation owning the lease, while it
      // waits to start, leaves its message for it.
      await expect(
        leases.claim('run_h', other, left('wake'), 'wake', false)
      ).resolves.toEqual({ owner: false });
      await expect(
        leases.claim('run_h', added!.id, left('own'), 'wake', false)
      ).resolves.toEqual({ owner: true });
      await expect(leases.takeWake('run_h', added!.id)).resolves.toEqual(
        left('wake')
      );

      // The old owner can no longer hand it on, though its continuation is
      // still added.
      await expect(
        leases.handoff('run_h', owner, {
          ...continuation,
          jobKey: 'continuation:late',
        })
      ).resolves.toBe(false);
      expect(await jobsByKey('continuation:late')).toHaveLength(1);
      expect((await row('run_h')).owner).toBe(added!.id);
    });

    it('never shows a handoff’s continuation to a worker before it owns the lease', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      await leases.claim('run_k', owner, left('own'), 'wake', false);
      // Hold the lease row from another session, so the handoff's transaction
      // stops after adding the continuation and before handing it the lease.
      const blocker = await pool.connect();
      await blocker.query('BEGIN');
      await blocker.query(
        "SELECT 1 FROM workflow.workflow_run_delivery_leases WHERE run_id = 'run_k' FOR UPDATE"
      );
      const handoff = leases.handoff('run_k', owner, {
        task: 'lease_test',
        payload: { marker: 'continuation' },
        jobKey: 'continuation:run_k',
        jobKeyMode: 'preserve_run_at',
        maxAttempts: 9,
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        // A worker polling now sees no continuation.
        expect(await jobsByKey('continuation:run_k')).toEqual([]);
      } finally {
        await blocker.query('COMMIT');
        blocker.release();
      }
      await expect(handoff).resolves.toBe(true);
      expect(await jobsByKey('continuation:run_k')).toHaveLength(1);
    });

    it('recovers the leases whose owner can no longer run, re-adding what was left on them', async () => {
      const leases = createRunLeases(pool);
      // Died on its last attempt: the stale-lock sweep unlocked it, and it
      // will never run again.
      const exhausted = await job({ attempts: 3, maxAttempts: 3 });
      // Completed without releasing.
      const gone = await job();
      // Still running on its last attempt, and one waiting to be redelivered.
      const running = await job({ attempts: 3, maxAttempts: 3 });
      const waiting = await job({ locked: false, attempts: 1 });
      const other = await job();
      for (const [runId, owner] of [
        ['run_x1', exhausted],
        ['run_x2', gone],
        ['run_x3', running],
        ['run_x4', waiting],
      ] as const) {
        await leases.claim(runId, owner, left('own'), 'wake', false);
        await leases.claim(
          runId,
          other,
          left(`${runId}:hook`),
          'deferred',
          false
        );
      }
      await leases.claim('run_x1', other, left('run_x1:wake'), 'wake', false);
      await pool.query(
        'UPDATE graphile_worker._private_jobs SET locked_at = NULL, locked_by = NULL WHERE id = $1',
        [exhausted]
      );
      await pool.query(
        'DELETE FROM graphile_worker._private_jobs WHERE id = $1',
        [gone]
      );

      await expect(leases.recoverOrphans()).resolves.toEqual({
        leases: 2,
        jobs: 3,
      });
      expect(await row('run_x1')).toBeUndefined();
      expect(await row('run_x2')).toBeUndefined();
      for (const marker of ['run_x1:hook', 'run_x1:wake', 'run_x2:hook']) {
        expect(await jobsByKey(`left:${marker}`)).toEqual([
          {
            task_identifier: 'lease_test',
            payload: { marker },
            max_attempts: 7,
          },
        ]);
      }
      // Live owners keep their leases and what was left for them.
      expect((await row('run_x3')).owner).toBe(running);
      expect((await row('run_x4')).owner).toBe(waiting);
      expect(await jobsByKey('left:run_x3:hook')).toEqual([]);
      await expect(leases.recoverOrphans()).resolves.toEqual({
        leases: 0,
        jobs: 0,
      });
    });

    it('keeps a lease that a new owner took over while recovery waited for it', async () => {
      const leases = createRunLeases(pool);
      const gone = await job();
      await leases.claim('run_t', gone, left('own'), 'wake', false);
      await pool.query(
        'DELETE FROM graphile_worker._private_jobs WHERE id = $1',
        [gone]
      );
      // A take-over in progress holds the orphaned lease's row.
      const takeover = await pool.connect();
      await takeover.query('BEGIN');
      await takeover.query(
        "SELECT 1 FROM workflow.workflow_run_delivery_leases WHERE run_id = 'run_t' FOR UPDATE"
      );
      // Recovery starts, taking its snapshot, and waits for that row.
      const recovery = leases.recoverOrphans();
      await expect
        .poll(
          async () =>
            (
              await pool.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE wait_event_type = 'Lock'
                    AND query LIKE '%workflow_run_delivery_leases%FOR UPDATE%'`
              )
            ).rows[0]!.n,
          { timeout: 5_000 }
        )
        .toBe(1);
      // The new owner's job is created after recovery's snapshot, and the
      // take-over commits.
      const owner = await job();
      await takeover.query(
        "UPDATE workflow.workflow_run_delivery_leases SET owner_job_id = $1 WHERE run_id = 'run_t'",
        [owner]
      );
      await takeover.query('COMMIT');
      takeover.release();

      await expect(recovery).resolves.toEqual({ leases: 0, jobs: 0 });
      expect((await row('run_t')).owner).toBe(owner);
    });

    it('keeps one executor wake however many executor deliveries find the lease held', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      await leases.claim('run_e1', owner, left('own'), 'wake', false);
      const executorWake = (marker: string): LeftJob => ({
        ...left(marker),
        executor: true,
      });
      // An ordinary wake first; the first executor wake replaces it, and
      // later ones, and later ordinary ones, do not.
      await leases.claim('run_e1', await job(), left('plain'), 'wake', false);
      for (let n = 0; n < 20; n++) {
        await expect(
          leases.claim(
            'run_e1',
            await job(),
            executorWake(`invoke:${n}`),
            'wake',
            false
          )
        ).resolves.toEqual({ owner: false });
      }
      await leases.claim('run_e1', await job(), left('later'), 'wake', true);
      expect(await row('run_e1')).toMatchObject({
        wake: executorWake('invoke:0'),
        deferred: [],
      });
      // An ordinary owner's re-run does not take it: it is re-added on
      // release, once.
      await expect(leases.takeWake('run_e1', owner)).resolves.toBeUndefined();
      await leases.release('run_e1', owner);
      expect(await jobsByKey('left:invoke:0')).toHaveLength(1);
      expect(await jobsByKey('left:invoke:1')).toEqual([]);
    });

    it('keeps at most maxDeferred deferred messages on a lease, and reports the rest busy', async () => {
      const leases = createRunLeases(pool, { maxDeferred: 2 });
      const owner = await job();
      await leases.claim('run_c1', owner, left('own'), 'wake', false);
      const results = [];
      for (const marker of ['hook:1', 'hook:2', 'hook:3', 'hook:4']) {
        results.push(
          await leases.claim(
            'run_c1',
            await job(),
            left(marker),
            'deferred',
            false
          )
        );
      }
      expect(results).toEqual([
        { owner: false },
        { owner: false },
        { owner: 'busy' },
        { owner: 'busy' },
      ]);
      // Wakes still collapse into their slot when the list is full.
      await expect(
        leases.claim('run_c1', await job(), left('wake'), 'wake', false)
      ).resolves.toEqual({ owner: false });
      expect(await row('run_c1')).toMatchObject({
        wake: left('wake'),
        deferred: [left('hook:1'), left('hook:2')],
      });
      // Release re-adds a bounded set.
      await leases.release('run_c1', owner);
      for (const marker of ['hook:1', 'hook:2', 'wake']) {
        expect(await jobsByKey(`left:${marker}`)).toHaveLength(1);
      }
    });

    it('serializes concurrent claims: exactly one delivery owns the lease', async () => {
      const leases = createRunLeases(pool);
      const jobs = await Promise.all(Array.from({ length: 8 }, () => job()));
      const results = await Promise.all(
        jobs.map((id) => leases.claim('run_i', id, left(id), 'wake', false))
      );
      expect(results.filter((result) => result.owner === true)).toHaveLength(1);
      expect(results.filter((result) => result.owner === false)).toHaveLength(
        7
      );
    });

    it('fences takeWake and release on the worker holding the job lock', async () => {
      const leases = createRunLeases(pool);
      const owner = await job();
      const other = await job();
      await pool.query(
        `UPDATE graphile_worker._private_jobs SET locked_by = 'worker-a' WHERE id = $1`,
        [owner]
      );
      await leases.claim('run_fence', owner, left('own'), 'wake', false);

      // Suppose owner's lock is swept and worker-b claims the same job id (attempt 2).
      await pool.query(
        `UPDATE graphile_worker._private_jobs SET locked_by = 'worker-b', attempts = 2 WHERE id = $1`,
        [owner]
      );
      await expect(
        leases.claim('run_fence', owner, left('own'), 'wake', false)
      ).resolves.toEqual({ owner: true });

      // Stale worker-a must not delete worker-b's empty lease.
      await leases.release('run_fence', owner, 'worker-a');
      expect(await row('run_fence')).toMatchObject({ owner });

      // Another delivery leaves a wake for worker-b.
      await leases.claim('run_fence', other, left('wake'), 'wake', false);
      // Stale worker-a must neither steal worker-b's wake nor release its non-empty lease.
      await expect(
        leases.takeWake('run_fence', owner, 'worker-a')
      ).resolves.toBeUndefined();
      await leases.release('run_fence', owner, 'worker-a');
      expect(await row('run_fence')).toMatchObject({
        owner,
        wake: left('wake'),
      });
      expect(await jobsByKey('left:wake')).toEqual([]);

      // Stale worker-a must not hand worker-b's lease to a continuation of
      // its own, though the continuation is still added.
      const continuation = {
        task: 'lease_test',
        payload: { marker: 'continuation' },
        jobKey: 'continuation:run_fence',
        jobKeyMode: 'preserve_run_at' as const,
        maxAttempts: 9,
      };
      await expect(
        leases.handoff('run_fence', owner, continuation, 'worker-a')
      ).resolves.toBe(false);
      expect(await jobsByKey('continuation:run_fence')).toHaveLength(1);
      expect(await row('run_fence')).toMatchObject({
        owner,
        wake: left('wake'),
      });

      // Current holder worker-b can still take the wake and release the lease.
      await expect(
        leases.takeWake('run_fence', owner, 'worker-b')
      ).resolves.toEqual(left('wake'));
      await leases.release('run_fence', owner, 'worker-b');
      expect(await row('run_fence')).toBeUndefined();
    });

    it('reports a missing table instead of failing the delivery', async () => {
      await pool.query(
        'ALTER TABLE workflow.workflow_run_delivery_leases RENAME TO leases_aside'
      );
      try {
        const leases = createRunLeases(pool);
        const owner = await job();
        await expect(
          leases.claim('run_j', owner, left('own'), 'wake', false)
        ).resolves.toEqual({ owner: undefined });
      } finally {
        await pool.query(
          'ALTER TABLE workflow.leases_aside RENAME TO workflow_run_delivery_leases'
        );
      }
    });
  }
);

describe('takeWake connection failures', () => {
  const lost = (code: string) =>
    Object.assign(new Error(`connect ${code}`), { code });

  it('marks a failure to connect as unsent, since no statement was sent', async () => {
    const error = lost('EHOSTUNREACH');
    const leases = createRunLeases({
      connect: () => Promise.reject(error),
    } as unknown as Pool);
    const thrown = await leases
      .takeWake('run_x', '1', 'worker')
      .catch((caught: unknown) => caught);
    expect(thrown).toBe(error);
    expect(isUncommittedConnectionLoss(thrown)).toBe(true);
  });

  it('leaves the same error on an open connection ambiguous, since the wake may be cleared', async () => {
    const error = lost('EHOSTUNREACH');
    let released = 0;
    const leases = createRunLeases({
      connect: () =>
        Promise.resolve({
          query: () => Promise.reject(error),
          release: () => {
            released++;
          },
        }),
    } as unknown as Pool);
    const thrown = await leases
      .takeWake('run_x', '1', 'worker')
      .catch((caught: unknown) => caught);
    expect(thrown).toBe(error);
    expect(isUncommittedConnectionLoss(thrown)).toBe(false);
    expect(released).toBe(1);
  });
});
