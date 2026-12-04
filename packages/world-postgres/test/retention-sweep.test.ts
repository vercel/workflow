import { execSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { ulid } from 'ulid';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  test,
} from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createWorld } from '../src/index.js';
import { retentionSweepTask, sweepRetention } from '../src/retention-sweep.js';
import { graphileSchemaIdentifier } from '../src/run-lease.js';
import { createEventsStorage, createRunsStorage } from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';
import { TestPool } from './pool.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Every table the sweep deletes from, with the column naming the run. */
const RUN_TABLES: Array<[string, string]> = [
  ['workflow_runs', 'id'],
  ['workflow_events', 'run_id'],
  ['workflow_event_slots', 'run_id'],
  ['workflow_steps', 'run_id'],
  ['workflow_hooks', 'run_id'],
  ['workflow_waits', 'run_id'],
  ['workflow_stream_chunks', 'run_id'],
  ['workflow_invocations', 'run_id'],
  ['workflow_snapshots', 'run_id'],
];

describe('retention sweep', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: TestPool;
  let drizzle: ReturnType<typeof createClient>;
  let runs: ReturnType<typeof createRunsStorage>;
  let events: ReturnType<typeof createEventsStorage>;
  let streamer: ReturnType<typeof createStreamer>;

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
    pool = new TestPool({ connectionString: dbUrl, max: 6 });
    drizzle = createClient(pool);
    runs = createRunsStorage(drizzle);
    events = createEventsStorage(drizzle);
    streamer = createStreamer(pool, drizzle);
  }, 120_000);

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE TABLE ${RUN_TABLES.map(([t]) => `workflow.${t}`).join(', ')} RESTART IDENTITY CASCADE`
    );
  });

  afterAll(async () => {
    await streamer.close();
    await pool.end();
    await container.stop();
  });

  /**
   * A run with a step, a hook, a wait-free event log, a closed stream, an
   * invocation and a VM snapshot: a row in every table the sweep reaches.
   * `finish` ends it; `finishedAgoMs` then backdates its `completed_at`.
   */
  async function seedRun({
    finish = true,
    finishedAgoMs = 0,
    jobPrefix,
    tokenRetentionUntil,
  }: {
    finish?: boolean;
    finishedAgoMs?: number;
    jobPrefix?: string;
    tokenRetentionUntil?: Date;
  } = {}) {
    const created = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'deployment-1',
        workflowName: 'retention-sweep-workflow',
        input: new Uint8Array([1, 2, 3]),
      },
    });
    const runId = created.run?.runId;
    if (!runId) throw new Error('Expected run to be created');
    await events.create(runId, { eventType: 'run_started' });

    const stepId = `step_${ulid()}`;
    await events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 'a-step', input: new Uint8Array([4]) },
    });
    await events.create(runId, {
      eventType: 'step_started',
      correlationId: stepId,
    });
    await events.create(runId, {
      eventType: 'step_completed',
      correlationId: stepId,
      eventData: { result: new Uint8Array([5]) },
    });

    const token = `token-${ulid()}`;
    await events.create(runId, {
      eventType: 'hook_created',
      correlationId: `hook_${ulid()}`,
      eventData: {
        token,
        metadata: new Uint8Array([6]),
        ...(tokenRetentionUntil ? { tokenRetentionUntil } : {}),
      },
    });

    const streamId = `stream-${runId}`;
    await streamer.streams.write(runId, streamId, new Uint8Array([7]));
    await streamer.streams.close(runId, streamId);
    await pool.query(
      `INSERT INTO workflow.workflow_invocations(run_id, request_id, payload, result, responded_at)
       VALUES ($1, 'sweep-fixture', $2, $3, now())`,
      [runId, Buffer.from([8]), Buffer.from([9])]
    );
    await pool.query(
      'INSERT INTO workflow.workflow_snapshots(run_id, data) VALUES ($1, $2)',
      [runId, Buffer.from([10])]
    );

    if (finish) {
      await events.create(runId, {
        eventType: 'run_completed',
        eventData: { output: new Uint8Array([11]) },
      });
    }
    if (finishedAgoMs > 0) {
      await pool.query(
        `UPDATE workflow.workflow_runs
            SET completed_at = now() - make_interval(secs => $2),
                created_at = now() - make_interval(secs => $2)
          WHERE id = $1`,
        [runId, finishedAgoMs / 1000 + 1]
      );
    }
    if (jobPrefix !== undefined) {
      await pool.query(
        'UPDATE workflow.workflow_runs SET job_prefix = $2 WHERE id = $1',
        [runId, jobPrefix]
      );
    }
    return { runId, token };
  }

  async function rowCounts(runId: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const [table, key] of RUN_TABLES) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM workflow.${table} WHERE "${key}" = $1`,
        [runId]
      );
      counts[table] = rows[0].n;
    }
    return counts;
  }

  const total = (counts: Record<string, number>) =>
    Object.values(counts).reduce((a, b) => a + b, 0);

  async function knownCrontabs(identifier: string): Promise<string[]> {
    const { rows } = await pool.query(
      `SELECT identifier FROM ${graphileSchemaIdentifier()}._private_known_crontabs WHERE identifier = $1`,
      [identifier]
    );
    return rows.map((row) => row.identifier);
  }

  /** Poll `condition` until it holds, or give up after 30 seconds. */
  async function waitFor(condition: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (!(await condition()) && Date.now() < deadline) await sleep(100);
  }

  describe('metadata retention', () => {
    it('deletes a run finished longer ago than the retention, with every row of it', async () => {
      const old = await seedRun({ finishedAgoMs: 2 * DAY_MS });
      const seeded = await rowCounts(old.runId);
      // Every table holds a row of the run, so the deletion is exercised on
      // each one.
      for (const [table] of RUN_TABLES.filter(
        ([t]) => t !== 'workflow_waits' && t !== 'workflow_hooks'
      )) {
        expect(seeded[table], table).toBeGreaterThan(0);
      }

      const result = await sweepRetention(
        drizzle,
        { metadataRetentionMs: DAY_MS },
        'workflow_'
      );

      expect(result).toEqual({
        dataDeleted: 0,
        runsDeleted: 1,
        complete: true,
      });
      expect(total(await rowCounts(old.runId))).toBe(0);
    });

    it('keeps runs finished more recently than the retention, and runs that have not finished', async () => {
      const recent = await seedRun({ finishedAgoMs: HOUR_MS });
      const running = await seedRun({ finish: false });
      // Started long ago and still running: its age does not matter.
      await pool.query(
        "UPDATE workflow.workflow_runs SET created_at = now() - interval '30 days' WHERE id = $1",
        [running.runId]
      );
      const before = {
        recent: await rowCounts(recent.runId),
        running: await rowCounts(running.runId),
      };

      const result = await sweepRetention(
        drizzle,
        { metadataRetentionMs: DAY_MS },
        'workflow_'
      );

      expect(result.runsDeleted).toBe(0);
      expect(await rowCounts(recent.runId)).toEqual(before.recent);
      expect(await rowCounts(running.runId)).toEqual(before.running);
    });

    it('works through more runs than one batch holds', async () => {
      const batchSize = 2;
      const seeded = await Promise.all(
        Array.from({ length: 2 * batchSize + 1 }, () =>
          seedRun({ finishedAgoMs: 2 * DAY_MS })
        )
      );

      const result = await sweepRetention(
        drizzle,
        { metadataRetentionMs: DAY_MS },
        'workflow_',
        { batchSize }
      );

      expect(result.runsDeleted).toBe(seeded.length);
      const { rows } = await pool.query(
        'SELECT count(*)::int AS n FROM workflow.workflow_runs'
      );
      expect(rows[0].n).toBe(0);
    });

    it('stops at its deadline and reports the work left', async () => {
      await seedRun({ finishedAgoMs: 2 * DAY_MS });
      const result = await sweepRetention(
        drizzle,
        { metadataRetentionMs: DAY_MS },
        'workflow_',
        { deadline: Date.now() - 1 }
      );
      expect(result).toEqual({
        dataDeleted: 0,
        runsDeleted: 0,
        complete: false,
      });
    });

    it("keeps a run while its hook's token is retained, then deletes it and frees the token", async () => {
      const retained = await seedRun({
        finishedAgoMs: 2 * DAY_MS,
        tokenRetentionUntil: new Date(Date.now() + HOUR_MS),
      });

      await sweepRetention(
        drizzle,
        { metadataRetentionMs: DAY_MS },
        'workflow_'
      );
      expect((await rowCounts(retained.runId)).workflow_runs).toBe(1);

      // A run whose row is gone while its hook is not would read as a live
      // owner and hold the token forever, so the token must be free once the
      // run is swept.
      await pool.query(
        "UPDATE workflow.workflow_hooks SET token_retention_until = now() - interval '1 second' WHERE run_id = $1",
        [retained.runId]
      );
      await sweepRetention(
        drizzle,
        { metadataRetentionMs: DAY_MS },
        'workflow_'
      );
      expect(total(await rowCounts(retained.runId))).toBe(0);

      const claimant = await seedRun({ finish: false });
      const claimed = await events.create(claimant.runId, {
        eventType: 'hook_created',
        correlationId: `hook_${ulid()}`,
        eventData: { token: retained.token },
      });
      expect(claimed.event?.eventType).toBe('hook_created');
    });

    it("deletes only its own app's runs, and those without a prefix", async () => {
      const own = await seedRun({
        finishedAgoMs: 2 * DAY_MS,
        jobPrefix: 'app_',
      });
      const ownPinned = await seedRun({
        finishedAgoMs: 2 * DAY_MS,
        jobPrefix: 'app_deployment-1_',
      });
      const unstamped = await seedRun({ finishedAgoMs: 2 * DAY_MS });
      const other = await seedRun({
        finishedAgoMs: 2 * DAY_MS,
        jobPrefix: 'other_',
      });
      // A prefix that starts with this app's is still another app's.
      const longer = await seedRun({
        finishedAgoMs: 2 * DAY_MS,
        jobPrefix: 'app_x_',
      });

      await sweepRetention(drizzle, { metadataRetentionMs: DAY_MS }, 'app_');

      expect((await rowCounts(own.runId)).workflow_runs).toBe(0);
      expect((await rowCounts(ownPinned.runId)).workflow_runs).toBe(0);
      expect((await rowCounts(unstamped.runId)).workflow_runs).toBe(0);
      expect((await rowCounts(other.runId)).workflow_runs).toBe(1);
      expect((await rowCounts(longer.runId)).workflow_runs).toBe(1);
    });

    it('finds due runs through its partial index', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const plan = async (where: string) => {
          const { rows } = await client.query(
            `EXPLAIN SELECT id FROM workflow.workflow_runs r
              WHERE ${where} AND r.completed_at < now() - interval '1 day'
              ORDER BY r.completed_at LIMIT 10`
          );
          return rows.map((r) => r['QUERY PLAN']).join('\n');
        };
        expect(await plan('true')).toContain('workflow_runs_retention_idx');
        expect(await plan('r.expired_at IS NULL')).toContain(
          'workflow_runs_data_retention_idx'
        );
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  });

  describe('data retention', () => {
    it("deletes a run's data once it is past the retention and keeps its rows", async () => {
      const old = await seedRun({ finishedAgoMs: 2 * DAY_MS });
      const recent = await seedRun({ finishedAgoMs: HOUR_MS });
      const before = await rowCounts(old.runId);

      const result = await sweepRetention(
        drizzle,
        { dataRetentionMs: DAY_MS },
        'workflow_'
      );

      expect(result).toEqual({
        dataDeleted: 1,
        runsDeleted: 0,
        complete: true,
      });
      // Snapshots are deleted by the data deletion; every other row stays.
      expect(await rowCounts(old.runId)).toEqual({
        ...before,
        workflow_snapshots: 0,
      });
      const expired = await runs.get(old.runId);
      expect(expired.expiredAt).toBeInstanceOf(Date);
      expect(expired.input).toBeUndefined();
      expect(expired.output).toBeUndefined();
      expect((await runs.get(recent.runId)).expiredAt).toBeUndefined();

      // Already deleted: a second sweep finds nothing to do.
      expect(
        (
          await sweepRetention(
            drizzle,
            { dataRetentionMs: DAY_MS },
            'workflow_'
          )
        ).dataDeleted
      ).toBe(0);
    });

    it('deletes the data and then the run when both are configured', async () => {
      const dataDue = await seedRun({ finishedAgoMs: 2 * DAY_MS });
      const bothDue = await seedRun({ finishedAgoMs: 10 * DAY_MS });

      const result = await sweepRetention(
        drizzle,
        { dataRetentionMs: DAY_MS, metadataRetentionMs: 7 * DAY_MS },
        'workflow_'
      );

      // The run due for both is deleted outright, not first rewritten.
      expect(result).toEqual({
        dataDeleted: 1,
        runsDeleted: 1,
        complete: true,
      });
      expect((await runs.get(dataDue.runId)).expiredAt).toBeInstanceOf(Date);
      expect(total(await rowCounts(bothDue.runId))).toBe(0);
    });
  });

  describe('World', () => {
    it('rejects a retention that is not a positive number of days', () => {
      expect(() => createWorld({ pool, dataRetentionDays: 0 })).toThrow(
        /dataRetentionDays must be a positive number/
      );
      expect(() => createWorld({ pool, metadataRetentionDays: -1 })).toThrow(
        /metadataRetentionDays must be a positive number/
      );
    });

    it('schedules the sweep on Graphile cron and runs it on its workers', async () => {
      const jobPrefix = 'sweep_';
      const task = retentionSweepTask(jobPrefix);
      const graphile = graphileSchemaIdentifier();
      const old = await seedRun({ finishedAgoMs: 2 * DAY_MS, jobPrefix });
      const world = createWorld({ pool, jobPrefix, metadataRetentionDays: 1 });
      try {
        await world.start();
        // The runner registers its crontab after `start()` returns.
        await waitFor(async () => (await knownCrontabs(task)).length > 0);
        expect(await knownCrontabs(task)).toEqual([task]);

        // The job a tick adds, without waiting for the tick.
        await pool.query(`SELECT ${graphile}.add_job($1, '{}'::json)`, [task]);
        await waitFor(
          async () => (await rowCounts(old.runId)).workflow_runs === 0
        );
        expect(total(await rowCounts(old.runId))).toBe(0);
      } finally {
        await world.close();
      }
    });

    it('schedules nothing when retention is off', async () => {
      const jobPrefix = 'nosweep_';
      const world = createWorld({ pool, jobPrefix });
      try {
        // Waiting for another World's crontab gives this one the same time
        // to have registered one.
        const control = createWorld({
          pool,
          jobPrefix: 'control_',
          metadataRetentionDays: 1,
        });
        try {
          await world.start();
          await control.start();
          const controlTask = retentionSweepTask('control_');
          await waitFor(
            async () => (await knownCrontabs(controlTask)).length > 0
          );
          expect(await knownCrontabs(retentionSweepTask(jobPrefix))).toEqual(
            []
          );
        } finally {
          await control.close();
        }
      } finally {
        await world.close();
      }
    });
  });
});
