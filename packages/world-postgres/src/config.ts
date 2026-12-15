import type { Pool } from 'pg';
import type {
  EncryptionKeyEntry,
  GetEncryptionKeyForRun,
} from './encryption.js';

type PgConnectionConfig =
  | { connectionString: string; maxPoolSize?: number; pool?: undefined }
  | { pool: Pool; connectionString?: undefined; maxPoolSize?: undefined };

type PostgresWorldSettings = {
  /**
   * Prefix of the Graphile Worker tasks this World enqueues to and claims
   * from (`${jobPrefix}flows`). Apps sharing a database keep their jobs apart
   * by using distinct prefixes. Each run is stamped with the prefix of the
   * World that created it, and `start()` re-enqueues only the active runs
   * stamped with this World's prefix (plus unstamped runs, created before
   * the stamp existed). Defaults to WORKFLOW_POSTGRES_JOB_PREFIX, then
   * `workflow_`.
   */
  jobPrefix?: string;
  /**
   * Schema Graphile Worker installs its tables and functions into, and that
   * every query this World makes against them uses. Pass it to keep the
   * queue in a schema of your choosing without setting a process-wide
   * environment variable, for example when the World runs inside a database
   * that already has its own schema layout. Every process sharing the queue
   * must use the same schema. Defaults to GRAPHILE_WORKER_SCHEMA, then
   * `graphile_worker`.
   */
  graphileSchema?: string;
  /**
   * Pins every run to the deployment (for example, the container image
   * version) that started it, the way Vercel deployments do.
   *
   * Set, it becomes part of this World's effective job prefix
   * (`${jobPrefix}${deploymentId}_`), so each deployment's workers claim only
   * the jobs of runs that deployment started, and startup recovery re-enqueues
   * only those runs. A message enqueued for another deployment (a hook
   * resumed from a newer deployment, say) is routed to that deployment's
   * task, and the World declares `deploymentAffinity`. Keep a deployment's
   * workers running until its runs have finished: nothing else claims them.
   *
   * Letters, digits, `.`, `-`, `_` and `@`, and not `postgres`. The
   * effective prefix must fit Graphile Worker's 128 character names: at most
   * 72 characters with the default `jobPrefix`, and in general
   * `jobPrefix` and `deploymentId` together at most 81. Defaults to
   * WORKFLOW_POSTGRES_DEPLOYMENT_ID. Unset, every process sharing the
   * `jobPrefix` claims every run, and `getDeploymentId()` reports `postgres`.
   *
   * Runs started without it record `postgres` and stay on the unpinned task:
   * keep a process without `deploymentId` running until they finish.
   */
  deploymentId?: string;
  /**
   * namespace for queue topic prefixes (e.g. 'custom' → '__custom_wkf_workflow_').
   * defaults to WORKFLOW_QUEUE_NAMESPACE env var if not provided.
   */
  namespace?: string;
  /** Concurrent jobs per process. Defaults to WORKFLOW_POSTGRES_WORKER_CONCURRENCY, then 50. */
  queueConcurrency?: number;
  /**
   * Milliseconds between idle job fetches per worker. Defaults to
   * WORKFLOW_POSTGRES_POLL_INTERVAL_MS, then 500.
   */
  pollInterval?: number;
  /**
   * Run no workers in this process. `start()` still prepares the queue, so
   * this World can start runs, resume hooks, cancel runs and read them, but
   * it claims none of the jobs those create, and doesn't recover interrupted
   * runs at startup. Processes with workers on the same database, `jobPrefix`
   * and `deploymentId` (when one is set) execute those runs; a run on another
   * deployment ID stays pending. A run this process created but didn't get
   * to enqueue is recovered the next time such a process starts. Use it for
   * processes that should send work but not execute it, such as those far
   * from the database. Defaults to WORKFLOW_POSTGRES_SKIP_WORKERS being `1`.
   */
  skipWorkers?: boolean;
  /**
   * Enable experimental invoke() delivery with one Graphile execution queue
   * per run. Defaults to WORKFLOW_POSTGRES_INVOKE being `1`.
   */
  enableInvoke?: boolean;
  /**
   * Seconds a running delivery's Graphile job lock may go unrenewed before
   * another process releases any of this World's jobs for redelivery. Use the
   * same value on every process that shares the database, keep it well above
   * the longest time a process can go without running its timers (a blocked
   * event loop) or getting a pool connection, and set it only once every
   * process runs a version that renews its locks. 30 is a good value when
   * more than one process shares the database.
   *
   * Defaults to WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS. When neither is
   * set, every delivery still renews its lock and registers its worker as
   * renewing (`workflow.workflow_job_lock_holders`, migration 0030), and only
   * the jobs that own a spec 9 run's delivery lease (migration 0031) whose
   * holder registered are released, after 300 seconds unrenewed; other jobs keep Graphile Worker's
   * fixed 4 hour reset. `0` turns renewal and the release of stale locks off,
   * which leaves recovery to that reset and to restarts.
   */
  jobLockStaleSeconds?: number;
  /**
   * Whether the application coordinates shutdown instead of Graphile Worker
   * responding automatically. The application must await world.close().
   * Defaults to WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN being `1`.
   */
  applicationManagedShutdown?: boolean;
  /**
   * Milliseconds `close()` (and Graphile Worker's own signal handler) lets
   * running deliveries finish before it aborts them. An aborted delivery is
   * failed for a retry and its step runs again on another process. Set it a
   * little below the time the platform gives a stopping process, such as a
   * Kubernetes pod's `terminationGracePeriodSeconds`, less what the
   * application needs to shut down around `close()`. Defaults to
   * WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS, then 5000.
   */
  shutdownGraceMs?: number;
  /**
   * Days after a run finishes until its user data (inputs, outputs, errors,
   * event payloads, hook metadata, stream chunks and VM snapshots) is
   * deleted, the way `start({ retention: 0 })` deletes it at finish: the
   * run's rows are kept and read back as expired. Fractions of a day are
   * accepted.
   *
   * Defaults to WORKFLOW_POSTGRES_DATA_RETENTION_DAYS. Unset, user data is
   * kept. A worker process's retention sweep enforces it (see
   * `retention-sweep.ts`): set the same value on every process sharing the
   * database and `jobPrefix`.
   */
  dataRetentionDays?: number;
  /**
   * Days after a run finishes until the run and every row of it are deleted.
   * A run with a hook whose token is still retained (`createHook({
   * minRetention })`) is kept until that retention ends. Fractions of a day
   * are accepted.
   *
   * Defaults to WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS. Unset, runs are
   * kept. Enforced like {@link dataRetentionDays}.
   */
  metadataRetentionDays?: number;
  /**
   * Root keys for end-to-end encryption of workflow payloads (inputs, return
   * values, errors, hook payloads and metadata, and stream chunks). Each run
   * uses the newest entry whose `from` is at or before the run's creation
   * time, and derives its own key from that entry's root key with HKDF. Runs
   * created before the oldest entry, or under an entry with a `null` key, are
   * stored unencrypted, so a new entry's `from` has to be later than the time
   * every process sharing the database has loaded it.
   *
   * Defaults to WORKFLOW_POSTGRES_ENCRYPTION_KEYS, a JSON array of
   * `{ "id", "from", "key" }` entries with base64 keys, `createWorld()` throws on a malformed list.
   * Can't be combined with `getEncryptionKeyForRun`.
   */
  encryptionKeys?: EncryptionKeyEntry[];
  /**
   * Resolves each run's 32-byte encryption key, or `undefined` to store the
   * run unencrypted, for key schemes `encryptionKeys` doesn't cover. Every
   * process must return the same key for a run, and the runtime calls it on
   * every delivery, so cache any I/O it does. Errors fail the operation that
   * needed the key. Can't be combined with `encryptionKeys` or
   * WORKFLOW_POSTGRES_ENCRYPTION_KEYS.
   */
  getEncryptionKeyForRun?: GetEncryptionKeyForRun;
  /**
   * Override the flush interval (in ms) for buffered stream writes.
   * Default is 10ms. Set to 0 for immediate flushing.
   */
  streamFlushIntervalMs?: number;
};

/** A World configuration with every option resolved. */
export type PostgresWorldConfig = PgConnectionConfig & PostgresWorldSettings;

type PgConnectionOptions =
  | { connectionString?: string; maxPoolSize?: number; pool?: undefined }
  | { pool: Pool; connectionString?: undefined; maxPoolSize?: undefined };

/**
 * What `createWorld()` accepts. Every option left out falls back to its
 * environment variable (`connectionString` to WORKFLOW_POSTGRES_URL, then
 * DATABASE_URL), so passing one option keeps the rest of the deployment's
 * configuration.
 */
export type PostgresWorldOptions = PgConnectionOptions & PostgresWorldSettings;

const DEFAULT_JOB_PREFIX = 'workflow_';

const DEFAULT_GRAPHILE_SCHEMA = 'graphile_worker';

/**
 * The effective `graphileSchema`, unquoted: the `schema` option this World
 * passes to Graphile Worker, and the schema its own queries against
 * Graphile's tables use (see `graphileSchemaIdentifier`). Both must come from
 * here, so that the World never reads or writes jobs in another schema than
 * the one its runner works in.
 */
export function resolveGraphileSchema(
  config: Pick<PostgresWorldConfig, 'graphileSchema'> = {}
): string {
  return (
    config.graphileSchema ||
    process.env.GRAPHILE_WORKER_SCHEMA ||
    DEFAULT_GRAPHILE_SCHEMA
  );
}

/**
 * The effective `jobPrefix`: the one the queue builds its Graphile task names
 * from, and the one stamped on the runs this World creates. Both must come
 * from here, so that recovery only ever re-enqueues a run into the task whose
 * runner claims it.
 *
 * Pass `deploymentId` to resolve the prefix of another deployment sharing this
 * World's `jobPrefix`, the task a message for one of its runs goes to.
 */
export function resolveJobPrefix(
  config: Pick<PostgresWorldConfig, 'jobPrefix' | 'deploymentId'>,
  deploymentId: string | undefined = config.deploymentId
): string {
  const base = config.jobPrefix || DEFAULT_JOB_PREFIX;
  if (deploymentId === undefined) {
    return base;
  }
  assertValidDeploymentId(deploymentId, base);
  return `${base}${deploymentId}_`;
}

const DEPLOYMENT_ID = /^[A-Za-z0-9._@-]+$/;

/**
 * The deployment id a run records when no `deploymentId` is set (see
 * `getDeploymentId()`). Reserved: a run recorded with it is unpinned, and its
 * jobs are on the unpinned task (`${jobPrefix}flows`).
 */
export const UNPINNED_DEPLOYMENT_ID = 'postgres';

/**
 * The longest effective job prefix whose Graphile names fit: Graphile Worker
 * limits task identifiers and queue names to 128 characters. Runs no longer
 * use per-run named queues (see `run-lease.ts`), but earlier versions put a
 * spec 9 run's jobs in `${prefix}flows:${runId}:executor`, where a run id is
 * `wrun_` and a ULID (31 characters); the bound keeps those fitting while
 * such processes share the database during a rolling upgrade.
 */
export const MAX_JOB_PREFIX_LENGTH =
  128 - 'flows:'.length - 'wrun_'.length - 26 - ':executor'.length;

/**
 * Throws unless `deploymentId` is usable with this `jobPrefix`: letters,
 * digits, `.`, `-`, `_` and `@`, not the reserved
 * {@link UNPINNED_DEPLOYMENT_ID}, and short enough that the effective prefix
 * `${jobPrefix}${deploymentId}_` is at most {@link MAX_JOB_PREFIX_LENGTH}
 * characters (72 with the default `workflow_`).
 */
export function assertValidDeploymentId(
  deploymentId: string,
  jobPrefix: string = DEFAULT_JOB_PREFIX
): void {
  const maxLength = MAX_JOB_PREFIX_LENGTH - jobPrefix.length - 1;
  if (
    !DEPLOYMENT_ID.test(deploymentId) ||
    deploymentId.length > maxLength ||
    deploymentId === UNPINNED_DEPLOYMENT_ID
  ) {
    throw new Error(
      `Invalid Postgres World deploymentId ${JSON.stringify(deploymentId)}: use letters, digits, ".", "-", "_" or "@", at most ${Math.max(0, maxLength)} characters with jobPrefix ${JSON.stringify(jobPrefix)}, and not ${JSON.stringify(UNPINNED_DEPLOYMENT_ID)}`
    );
  }
}
