import { TERMINAL_WORKFLOW_RUN_STATUSES } from '@workflow/world';
import { inArray, type SQL, sql } from 'drizzle-orm';
import {
  type PostgresWorldConfig,
  resolveJobPrefix,
  UNPINNED_DEPLOYMENT_ID,
} from './config.js';
import { type Drizzle, type DrizzleHandle, Schema } from './drizzle/index.js';
import { isTransientLockFailure, purgeRunUserData } from './retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a finished run is kept, counted from its `completed_at`. Each half
 * is off (kept forever) when unset.
 *
 * - `dataRetentionMs`: then its user data is deleted the way `$retention: 0`
 *   deletes it at finish (see `purgeRunUserData`): payloads cleared,
 *   `expired_at` stamped, rows kept.
 * - `metadataRetentionMs`: then the run and every row of it are deleted.
 *
 * A run's data never outlives its rows, so a data retention at or past the
 * metadata retention has no effect of its own.
 */
export interface RetentionPolicy {
  dataRetentionMs?: number;
  metadataRetentionMs?: number;
}

export const DATA_RETENTION_ENV = 'WORKFLOW_POSTGRES_DATA_RETENTION_DAYS';
export const METADATA_RETENTION_ENV =
  'WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS';

/**
 * The World's retention policy: each `config` option, else its environment
 * variable, in days. `undefined` when both are off, so nothing is scheduled.
 *
 * Throws on a value that is set but not a positive number. A typo here must
 * not be read as "off", which keeps data a deployment asked to have deleted,
 * nor as some other number of days.
 */
export function resolveRetentionPolicy(
  config: Pick<
    PostgresWorldConfig,
    'dataRetentionDays' | 'metadataRetentionDays'
  >,
  env: NodeJS.ProcessEnv = process.env
): RetentionPolicy | undefined {
  const dataRetentionMs = retentionMs(
    'dataRetentionDays',
    DATA_RETENTION_ENV,
    config.dataRetentionDays,
    env
  );
  const metadataRetentionMs = retentionMs(
    'metadataRetentionDays',
    METADATA_RETENTION_ENV,
    config.metadataRetentionDays,
    env
  );
  if (dataRetentionMs === undefined && metadataRetentionMs === undefined) {
    return undefined;
  }
  return { dataRetentionMs, metadataRetentionMs };
}

function retentionMs(
  option: string,
  envName: string,
  configured: number | undefined,
  env: NodeJS.ProcessEnv
): number | undefined {
  let days: number;
  let source: string;
  if (configured !== undefined) {
    days = configured;
    source = option;
  } else {
    const raw = env[envName]?.trim();
    if (!raw) return undefined;
    days = Number(raw);
    source = envName;
  }
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(
      `${source} must be a positive number of days, got ${JSON.stringify(configured ?? env[envName])}. Leave it unset to keep finished runs.`
    );
  }
  return days * DAY_MS;
}

/**
 * The Graphile task of a World's retention sweep, scheduled by Graphile
 * Worker's cron (see `RETENTION_SWEEP_CRON`). Named by the base job prefix,
 * without the deployment, like the purge backstop's (`purgeTask`): a run is
 * swept by whichever deployment of the app claims the tick, including after
 * the deployment that ran it has been retired.
 */
export function retentionSweepTask(jobPrefix: string): string {
  return `${jobPrefix}retention_sweep`;
}

/** The retention sweep's task of a World configured with `config`. */
export function worldRetentionSweepTask(
  config: Pick<PostgresWorldConfig, 'jobPrefix'>
): string {
  return retentionSweepTask(resolveJobPrefix({ jobPrefix: config.jobPrefix }));
}

/**
 * Every 5 minutes. Graphile Worker's cron adds one job per tick across every
 * runner sharing the database (`_private_known_crontabs`), so the cadence
 * does not grow with the number of processes.
 */
export const RETENTION_SWEEP_CRON = '*/5 * * * *';

/** Runs per sweep transaction. */
export const RETENTION_SWEEP_BATCH_SIZE = 100;

/**
 * How long one sweep job keeps starting batches. A backlog (the first sweep
 * after turning retention on, say) is worked off over several ticks rather
 * than in one job that holds a worker and a connection for as long as it
 * takes.
 */
export const RETENTION_SWEEP_BUDGET_MS = 60_000;

export interface RetentionSweepResult {
  /** Runs whose user data was deleted. */
  dataDeleted: number;
  /** Runs deleted, with all their rows. */
  runsDeleted: number;
  /** False when the sweep stopped at its budget with work left. */
  complete: boolean;
}

export interface RetentionSweepOptions {
  batchSize?: number;
  /** `Date.now()` at which no further batch is started. */
  deadline?: number;
  /**
   * How long a swept run's tombstone (`workflow_swept_runs`) is kept before
   * the sweep deletes it. It must outlive anything that can still arrive
   * for the run: `createWorld` passes {@link graphileJobLifetimeMs} of its
   * jobs. Unset, tombstones are kept.
   */
  tombstoneRetentionMs?: number;
}

/**
 * The longest a Graphile job can wait to be delivered again, from its first
 * attempt to its last: Graphile Worker waits `exp(min(attempt, 10))` seconds
 * after a failed attempt, and a job has `maxAttempts`. Plus a day, for a
 * locked job whose worker died (Graphile Worker releases it after 4 hours)
 * and for one delayed when it was added.
 */
export function graphileJobLifetimeMs(maxAttempts: number): number {
  let seconds = 0;
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    seconds += Math.exp(Math.min(attempt, 10));
  }
  return Math.ceil(seconds * 1000) + DAY_MS;
}

/**
 * Whether the retention sweep deleted run `runId`. Run ids are never reused,
 * so a tombstone means the run existed, finished, and was deleted.
 */
export async function wasSwept(
  drizzle: DrizzleHandle,
  runId: string
): Promise<boolean> {
  const { rows } = await drizzle.execute(
    sql`SELECT 1 FROM ${Schema.sweptRuns} WHERE run_id = ${runId}`
  );
  return rows.length > 0;
}

/**
 * Delete what `policy` says is past its retention, for the runs of the app
 * whose base job prefix is `jobPrefix`.
 *
 * Only runs in a terminal state are touched, and their age is counted from
 * `completed_at` on the database clock, so processes whose clocks disagree
 * still agree on what is due.
 *
 * The scope is the runs this app created, those stamped with `jobPrefix` as
 * their `app_prefix`. Apps sharing a database with distinct prefixes
 * therefore keep their own retention. A run created before that stamp
 * existed is scoped by its `job_prefix` instead (see `inScope`).
 *
 * Each deleted run leaves a tombstone, kept for `tombstoneRetentionMs`, and
 * the sweep deletes the tombstones older than that.
 *
 * Several sweeps can run at once (a tick that outlasts the next one): the
 * deletions skip runs another transaction holds, and the data deletion is
 * idempotent.
 */
export async function sweepRetention(
  drizzle: Drizzle,
  policy: RetentionPolicy,
  jobPrefix: string,
  {
    batchSize = RETENTION_SWEEP_BATCH_SIZE,
    deadline = Date.now() + RETENTION_SWEEP_BUDGET_MS,
    tombstoneRetentionMs,
  }: RetentionSweepOptions = {}
): Promise<RetentionSweepResult> {
  const result: RetentionSweepResult = {
    dataDeleted: 0,
    runsDeleted: 0,
    complete: true,
  };
  const { dataRetentionMs, metadataRetentionMs } = policy;

  // Rows first: deleting a run deletes its data too, so a run due for both
  // is not first rewritten by the data deletion only to be deleted after.
  if (metadataRetentionMs !== undefined) {
    result.complete = await inBatches(batchSize, deadline, async () => {
      const deleted = await deleteRunBatch(
        drizzle,
        metadataRetentionMs,
        jobPrefix,
        batchSize
      );
      result.runsDeleted += deleted;
      return deleted;
    });
    if (!result.complete) return result;
  }

  if (
    dataRetentionMs !== undefined &&
    (metadataRetentionMs === undefined || dataRetentionMs < metadataRetentionMs)
  ) {
    result.complete = await inBatches(batchSize, deadline, async () => {
      const runIds = await selectRunsWithDataDue(
        drizzle,
        dataRetentionMs,
        jobPrefix,
        batchSize
      );
      for (const runId of runIds) {
        if (await deleteRunData(drizzle, runId)) result.dataDeleted++;
      }
      return runIds.length;
    });
    if (!result.complete) return result;
  }

  if (tombstoneRetentionMs !== undefined) {
    result.complete = await inBatches(batchSize, deadline, () =>
      deleteTombstoneBatch(drizzle, tombstoneRetentionMs, batchSize)
    );
  }

  return result;
}

/**
 * Run `batch` until it handles fewer than `batchSize` runs (nothing more is
 * due) or `deadline` passes. Returns false when it stopped at the deadline.
 */
async function inBatches(
  batchSize: number,
  deadline: number,
  batch: () => Promise<number>
): Promise<boolean> {
  for (;;) {
    if (Date.now() >= deadline) return false;
    if ((await batch()) < batchSize) return true;
  }
}

/** Delete one run's data. False when a deadlock with a late write undid it. */
async function deleteRunData(
  drizzle: Drizzle,
  runId: string
): Promise<boolean> {
  try {
    await purgeRunUserData(drizzle, runId, new Date());
    return true;
  } catch (error) {
    // Nothing was cleared, and the run is selected again by a later batch.
    if (isTransientLockFailure(error)) return false;
    throw error;
  }
}

/**
 * A run of the app whose base job prefix is `jobPrefix` (see `sweepRetention`):
 * stamped with it as its `app_prefix`.
 *
 * A run created before `app_prefix` existed is matched by its `job_prefix`,
 * the effective prefix of the World that created it: `jobPrefix`, or
 * `jobPrefix` and the run's deployment ID (a pinned deployment's prefix).
 * The second form is not matched for the unpinned deployment ID: an unpinned
 * World with the distinct prefix `${jobPrefix}postgres_` records that
 * deployment ID too, and its runs are not this app's. A run with no prefix at
 * all predates both stamps and belongs to no app in particular.
 */
function inScope(jobPrefix: string): SQL {
  return sql`(r.app_prefix = ${jobPrefix} OR (r.app_prefix IS NULL AND (
    r.job_prefix IS NULL
    OR r.job_prefix = ${jobPrefix}
    OR (r.deployment_id <> ${UNPINNED_DEPLOYMENT_ID} AND r.job_prefix = ${jobPrefix} || r.deployment_id || '_'))))`;
}

/** Finished more than `retentionMs` ago, by the database clock. */
function finishedBefore(retentionMs: number): SQL {
  const terminal = sql.join(
    TERMINAL_WORKFLOW_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `
  );
  return sql`r.completed_at < now() - make_interval(secs => ${retentionMs / 1000}::double precision)
    AND r.status IN (${terminal})`;
}

/**
 * Finished runs whose data is due and not yet deleted, oldest first. Served by
 * `workflow_runs_data_retention_idx`, which holds only finished runs whose
 * data is still there, so the scan does not grow with the runs already
 * handled.
 */
async function selectRunsWithDataDue(
  drizzle: Drizzle,
  retentionMs: number,
  jobPrefix: string,
  limit: number
): Promise<string[]> {
  const { rows } = await drizzle.execute<{ id: string }>(sql`
    SELECT r.id FROM ${Schema.runs} r
    WHERE r.expired_at IS NULL AND ${finishedBefore(retentionMs)} AND ${inScope(jobPrefix)}
    ORDER BY r.completed_at
    LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

/**
 * Delete up to `limit` finished runs past `retentionMs`, oldest first, with
 * every row that belongs to them, in one transaction. Returns how many.
 *
 * The run rows are locked first, as `purgeRunUserData` locks them: the guards
 * that refuse or clear a late write to a finished run take the run's row lock
 * (see `scrubStepWriteIfRunPurged` and the streamer), so they wait for this
 * deletion and then find no run. Runs another transaction holds are skipped
 * and taken by a later batch.
 *
 * A run with a hook whose token is still retained (`token_retention_until`)
 * is kept until that passes: a hook's token is held while its run is not
 * finished, and with the run row gone the hook would read as belonging to a
 * live run and hold its token forever. The hooks go together with the run.
 *
 * Each run leaves a tombstone in `workflow_swept_runs`, in the same
 * transaction, which refuses what can still arrive for it once its row is
 * gone (see `wasSwept`, the resilient start and the streamer).
 */
async function deleteRunBatch(
  drizzle: Drizzle,
  retentionMs: number,
  jobPrefix: string,
  limit: number
): Promise<number> {
  try {
    return await drizzle.transaction(async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`
        SELECT r.id FROM ${Schema.runs} r
        WHERE ${finishedBefore(retentionMs)} AND ${inScope(jobPrefix)}
          AND NOT EXISTS (
            SELECT 1 FROM ${Schema.hooks} h
            WHERE h.run_id = r.id AND h.token_retention_until > now()
          )
        ORDER BY r.completed_at
        LIMIT ${limit}
        FOR UPDATE OF r SKIP LOCKED`);
      const runIds = rows.map((row) => row.id);
      if (runIds.length === 0) return 0;

      const {
        events,
        eventSlots,
        steps,
        hooks,
        waits,
        streams,
        invocations,
        snapshots,
        startHookAdmissions,
        runDeliveryLeases,
        runs,
        sweptRuns,
      } = Schema;
      await tx
        .insert(sweptRuns)
        .values(runIds.map((runId) => ({ runId })))
        .onConflictDoNothing();
      // Every table keyed by run is indexed on `run_id` (or leads its
      // primary key with it). Stream chunks written before migration 0003
      // have no `run_id` and are not reached.
      await tx.delete(events).where(inArray(events.runId, runIds));
      await tx.delete(eventSlots).where(inArray(eventSlots.runId, runIds));
      await tx.delete(steps).where(inArray(steps.runId, runIds));
      await tx.delete(hooks).where(inArray(hooks.runId, runIds));
      await tx.delete(waits).where(inArray(waits.runId, runIds));
      await tx.delete(streams).where(inArray(streams.runId, runIds));
      await tx.delete(invocations).where(inArray(invocations.runId, runIds));
      await tx.delete(snapshots).where(inArray(snapshots.runId, runIds));
      await tx
        .delete(startHookAdmissions)
        .where(inArray(startHookAdmissions.runId, runIds));
      await tx
        .delete(runDeliveryLeases)
        .where(inArray(runDeliveryLeases.runId, runIds));
      await tx.delete(runs).where(inArray(runs.runId, runIds));
      return runIds.length;
    });
  } catch (error) {
    // Postgres fails a transaction it picks to break a deadlock (a late write
    // to one of these runs, holding a child row, waiting for the run's lock).
    // Nothing was deleted; the next tick takes the batch again.
    if (isTransientLockFailure(error)) return 0;
    throw error;
  }
}

/**
 * Delete up to `limit` tombstones older than `retentionMs`, of every app:
 * each World keeps them the same time. Returns how many.
 */
async function deleteTombstoneBatch(
  drizzle: Drizzle,
  retentionMs: number,
  limit: number
): Promise<number> {
  const { rowCount } = await drizzle.execute(sql`
    DELETE FROM ${Schema.sweptRuns} WHERE run_id IN (
      SELECT run_id FROM ${Schema.sweptRuns}
      WHERE swept_at < now() - make_interval(secs => ${retentionMs / 1000}::double precision)
      ORDER BY swept_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)`);
  return rowCount ?? 0;
}

/**
 * The retention sweep's Graphile task handler (see `retentionSweepTask`).
 * Throws when a sweep fails, so Graphile Worker logs the failure; the next
 * tick sweeps again either way.
 */
export function createRetentionSweepTask(
  drizzle: Drizzle,
  policy: RetentionPolicy,
  jobPrefix: string,
  options: Pick<RetentionSweepOptions, 'tombstoneRetentionMs'> = {}
) {
  return async (): Promise<void> => {
    const result = await sweepRetention(drizzle, policy, jobPrefix, options);
    if (
      (result.dataDeleted > 0 || result.runsDeleted > 0 || !result.complete) &&
      process.env.WORKFLOW_JSON_MODE !== '1'
    ) {
      console.info(
        `[world-postgres] Retention sweep deleted the data of ${result.dataDeleted} run(s) and ${result.runsDeleted} run(s) with their rows${result.complete ? '' : '; more is due and the next sweep continues'}`
      );
    }
  };
}
