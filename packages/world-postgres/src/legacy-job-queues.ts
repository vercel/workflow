import type { Pool } from 'pg';

/**
 * Removes the Graphile named queues that earlier versions created per run.
 *
 * Before run leases (`run-lease.ts`), a spec 9 run's orchestrator deliveries,
 * and invoke mode's executor lane, ran in a Graphile named queue per run,
 * `<jobPrefix>flows:<runId>` or `<jobPrefix>flows:<runId>:executor`, on the
 * tasks `<jobPrefix>flows` and `<jobPrefix>flows_executor`. Those versions
 * predate pinned deployments, so no per-run queue carries a deployment id.
 * Graphile Worker never deletes a named queue's row, so those versions left
 * one row per run in `_private_job_queues` for good
 * (https://github.com/vercel/workflow/issues/5378), and Graphile's `get_job`
 * locks every available queue row on each poll, so every poll got slower as
 * runs accumulated. This version adds no job to a named queue; this removes
 * the rows earlier versions left.
 *
 * Only this application's rows are touched: a queue name must start with
 * exactly `<jobPrefix>flows:wrun_`, and a job must be on exactly one of the
 * two tasks above. Another application sharing the `graphile_worker` schema
 * under a longer prefix (`billing_admin_` next to `billing_`) never matches,
 * so its queues are neither removed nor counted in this process's logs.
 *
 * A row is removed only while it is unlocked and no job is in its queue. It
 * is removed in batches, skipping rows another session has locked (a
 * `get_job` that is about to lock the queue), so the removal never waits on
 * Graphile Worker, and only an `add_job` for one of the queues being removed
 * waits, for that one batch. A process on an earlier version that still adds
 * jobs to per-run queues during a rolling upgrade recreates the row when it
 * adds one.
 *
 * One interleaving cannot be fenced without locking the whole table, which
 * would pause every `get_job` and `add_job` in the shared schema: Graphile's
 * `add_job` first ensures the queue row exists, without locking it, then
 * inserts the job with that row's id (there is no foreign key). A removal
 * cannot see a job that is not committed yet, so it can remove the queue of
 * a job that commits right after, leaving the job naming a queue that no
 * longer exists, which `get_job` never picks up. The reclaim therefore also
 * moves this application's jobs whose queue no longer exists out of it
 * (`job_queue_id = NULL`). That repair is idempotent and does not depend on
 * the process that removed the row: every process repairs on its first
 * reclaim, on every {@link REPAIR_EVERY_RECLAIMS}th one after, and on the
 * {@link REPAIRS_AFTER_REMOVAL} after any that removed a row. A job left that
 * way is therefore repaired by whichever upgraded process reclaims next,
 * within about {@link REPAIR_EVERY_RECLAIMS} reclaims, even when the process
 * that removed its queue exits first. The repair reads every job of the two
 * tasks that is in a named queue, which is why it is not run on every
 * reclaim. Such a job then runs outside a named queue, as this version's
 * jobs all do; a process on an earlier version that picks up an executor job
 * outside its run's queue transfers it back to that queue, as it does for
 * any job it finds there.
 *
 * Reads Graphile Worker's internal tables, as `job-lease.ts` does, which is
 * why `package.json` pins graphile-worker exactly.
 */
export interface LegacyJobQueues {
  /**
   * Removes up to `maxBatches` batches of empty per-run queues, then moves
   * jobs whose queue no longer exists out of it, when a repair is due.
   * Returns how many of each. `stopping` ends the removal between batches
   * (the queue is closing).
   */
  reclaim(stopping?: () => boolean): Promise<{ queues: number; jobs: number }>;
}

// `$1` is `<jobPrefix>flows:wrun_`. Compared with `starts_with` and the rest
// with a pattern, so a job prefix needs no escaping and matches only itself.
const removeSql = (schema: string) => `WITH empty_queues AS (
  SELECT job_queues.id
  FROM ${schema}._private_job_queues AS job_queues
  WHERE starts_with(job_queues.queue_name, $1::text)
    AND substr(job_queues.queue_name, length($1::text) + 1) ~ '^[^:]+(:executor)?$'
    AND job_queues.locked_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM ${schema}._private_jobs AS jobs
      WHERE jobs.job_queue_id = job_queues.id
    )
  LIMIT $2::int
  FOR UPDATE OF job_queues SKIP LOCKED
)
DELETE FROM ${schema}._private_job_queues AS job_queues
USING empty_queues
WHERE job_queues.id = empty_queues.id
  AND job_queues.locked_at IS NULL
RETURNING job_queues.id`;

// `$1` is the task identifiers that earlier versions put in per-run queues.
const repairSql = (schema: string) => `UPDATE ${schema}._private_jobs AS jobs
SET job_queue_id = NULL
FROM ${schema}._private_tasks AS tasks
WHERE tasks.id = jobs.task_id
  AND tasks.identifier = ANY($1::text[])
  AND jobs.job_queue_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM ${schema}._private_job_queues AS job_queues
    WHERE job_queues.id = jobs.job_queue_id
  )
RETURNING jobs.id`;

/** Queue rows one statement removes. */
export const DEFAULT_RECLAIM_BATCH_SIZE = 1_000;
/** Statements one `reclaim()` runs at most, so a large backlog is spread out. */
export const DEFAULT_RECLAIM_MAX_BATCHES = 20;
/**
 * Reclaims after one that removed a queue row that also repair jobs left
 * naming a removed queue: the job whose `add_job` raced a removal commits
 * when that `add_job` does, after the removal.
 */
export const REPAIRS_AFTER_REMOVAL = 5;
/**
 * Every process repairs on every this-many reclaims, whether or not it
 * removed anything, so a job left naming a queue that another process
 * removed before exiting is repaired by a process still running.
 */
export const REPAIR_EVERY_RECLAIMS = 10;

export function createLegacyJobQueues(
  pool: Pool,
  {
    jobPrefix,
    batchSize = DEFAULT_RECLAIM_BATCH_SIZE,
    maxBatches = DEFAULT_RECLAIM_MAX_BATCHES,
  }: {
    /** This World's job prefix without a deployment id (`resolveJobPrefix`). */
    jobPrefix: string;
    batchSize?: number;
    maxBatches?: number;
  }
): LegacyJobQueues {
  // The schema Graphile Worker itself resolves when no `schema` option is
  // passed, which this World never passes.
  const schema = escapeIdentifier(
    process.env.GRAPHILE_WORKER_SCHEMA || 'graphile_worker'
  );
  const removeQuery = removeSql(schema);
  const repairQuery = repairSql(schema);
  // The names earlier versions gave this application's per-run queues and
  // the tasks of their jobs (`getJobQueueName()` and `executorTask()` there).
  const queuePrefix = `${jobPrefix}flows:wrun_`;
  const tasks = [`${jobPrefix}flows`, `${jobPrefix}flows_executor`];
  // Reclaims after a removal that still repair.
  let repairsOwed = 0;
  // Reclaims so far. The first is periodic, so a process repairs as soon as
  // it starts: one that removed rows may have exited before its repairs ran.
  let reclaims = 0;

  return {
    async reclaim(stopping = () => false) {
      let queues = 0;
      for (let batch = 0; batch < maxBatches && !stopping(); batch++) {
        const removed =
          (await pool.query(removeQuery, [queuePrefix, batchSize])).rowCount ??
          0;
        queues += removed;
        // This reclaim's repair, and the next ones'.
        if (removed > 0) repairsOwed = REPAIRS_AFTER_REMOVAL + 1;
        if (removed < batchSize) break;
      }
      const periodic = reclaims++ % REPAIR_EVERY_RECLAIMS === 0;
      if (repairsOwed === 0 && !periodic) return { queues, jobs: 0 };
      const jobs = (await pool.query(repairQuery, [tasks])).rowCount ?? 0;
      if (repairsOwed > 0) repairsOwed--;
      return { queues, jobs };
    },
  };
}

/** Quote an SQL identifier, as `pg`'s `escapeIdentifier` does. */
function escapeIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}
