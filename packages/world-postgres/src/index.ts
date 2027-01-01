import type { Queue, Storage, World, WorldCapabilities } from '@workflow/world';
import {
  mintedSpecVersion,
  orchestratorRunIdOf,
  reenqueueActiveRuns,
} from '@workflow/world';
import { Pool } from 'pg';
import {
  DEFAULT_CONNECTION_STRING,
  type PostgresWorldConfig,
  type PostgresWorldOptions,
  resolveConnectionStrings,
  resolveJobPrefix,
  resolvePreparedStatementsEnv,
  UNPINNED_DEPLOYMENT_ID,
} from './config.js';
import { handleConnectionErrors } from './connection-errors.js';
import { createClient, type Drizzle } from './drizzle/index.js';
import {
  createKeyListResolver,
  parseEncryptionKeysEnv,
  toWorldKeyFunction,
} from './encryption.js';
import { createSharedListener } from './listen.js';
import { createQueue, MAX_SHUTDOWN_GRACE_MS } from './queue.js';
import { worldPurgeTask } from './retention.js';
import { createRunEventsFeed, type RunEventsFeed } from './run-events.js';
import {
  createRunStatusListener,
  type RunStatusListener,
} from './run-status.js';
import { createSnapshotsStorage } from './snapshots.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRecoverableRunsList,
  createRunsStorage,
  createStepsStorage,
} from './storage.js';
import { createStreamer } from './streamer.js';
import { withTransportErrors } from './transport-errors.js';

/**
 * The World's storage. A lost database connection surfaces from every method
 * as a retryable transport error (see `withTransportErrors`), not as the raw
 * `pg` error, so the runtime retries the delivery instead of failing a run.
 */
function createStorage(
  drizzle: Drizzle,
  runStatusListener: RunStatusListener,
  jobPrefix: string,
  appPrefix: string,
  purgeTask: string,
  runEventsFeed: RunEventsFeed,
  rateLimitScope: string,
  preparedStatements?: boolean
): Storage {
  return {
    runs: withTransportErrors(
      createRunsStorage(drizzle, runStatusListener, { preparedStatements })
    ),
    events: withTransportErrors(
      createEventsStorage(drizzle, {
        jobPrefix,
        appPrefix,
        purgeTask,
        runEventsFeed,
        rateLimitScope,
        preparedStatements,
      })
    ),
    hooks: withTransportErrors(
      createHooksStorage(drizzle, { preparedStatements })
    ),
    steps: withTransportErrors(createStepsStorage(drizzle)),
    experimental_snapshots: withTransportErrors(
      createSnapshotsStorage(drizzle)
    ),
  };
}

function getPositiveIntEnv(name: string): number | undefined {
  const parsed = parseInt(process.env[name] || '', 10);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** An integer from 0 to `max`, or `undefined` for a variable unset or out of range. */
function getNonNegativeIntEnv(name: string, max: number): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return parsed <= max ? parsed : undefined;
}

/**
 * `options` with every option it leaves out taken from its environment
 * variable, so a caller can pass the options it cares about (an encryption
 * callback, say) and keep the deployment's `WORKFLOW_POSTGRES_*` settings.
 * An option passed explicitly, `false` included, wins over its variable.
 */
function withEnvDefaults(options: PostgresWorldOptions): PostgresWorldConfig {
  const { connectionString, directConnectionString } =
    resolveConnectionStrings(options);
  const settings = {
    directConnectionString,
    preparedStatements:
      options.preparedStatements ?? resolvePreparedStatementsEnv(),
    jobPrefix: options.jobPrefix ?? process.env.WORKFLOW_POSTGRES_JOB_PREFIX,
    deploymentId:
      options.deploymentId ??
      (process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID || undefined),
    queueConcurrency:
      options.queueConcurrency ??
      (parseInt(process.env.WORKFLOW_POSTGRES_WORKER_CONCURRENCY || '50', 10) ||
        50),
    pollInterval:
      options.pollInterval ??
      getPositiveIntEnv('WORKFLOW_POSTGRES_POLL_INTERVAL_MS'),
    applicationManagedShutdown:
      options.applicationManagedShutdown ??
      process.env.WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN === '1',
    shutdownGraceMs:
      options.shutdownGraceMs ??
      getNonNegativeIntEnv(
        'WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS',
        MAX_SHUTDOWN_GRACE_MS
      ),
    skipWorkers:
      options.skipWorkers ?? process.env.WORKFLOW_POSTGRES_SKIP_WORKERS === '1',
    enableInvoke:
      options.enableInvoke ?? process.env.WORKFLOW_POSTGRES_INVOKE === '1',
  };
  if (options.pool !== undefined) return { ...options, ...settings };
  return {
    ...options,
    ...settings,
    connectionString: connectionString ?? DEFAULT_CONNECTION_STRING,
  };
}

export function createWorld(options: PostgresWorldOptions = {}): World &
  Required<Pick<Queue, 'registerHandler' | 'registerRoute'>> & {
    start(): Promise<void>;
  } {
  const config = withEnvDefaults(options);
  // Before anything opens a connection, so a bad key list fails fast.
  const getEncryptionKeyForRun = resolveEncryptionKeyFunction(config);
  const maxPoolSize =
    config.maxPoolSize ?? getPositiveIntEnv('WORKFLOW_POSTGRES_MAX_POOL_SIZE');
  let closing = false;
  const pool =
    config.pool || createOwnedPool(config, maxPoolSize, () => closing);

  const drizzle = createClient(pool);
  // One shared `LISTEN` connection for streams, run-status waits, the live
  // event feed, and invocation notifications. Connects directly to
  // `directConnectionString` when configured (bypassing a transaction-mode
  // pooler), or derives from `pool.options` otherwise.
  const sharedListener = createSharedListener(
    config.directConnectionString
      ? { connectionString: config.directConnectionString }
      : { pool }
  );
  const queue = createQueue(config, pool, undefined, sharedListener);
  // Subscribes lazily on the shared `LISTEN` connection, on the first
  // `waitForTerminalStatus` call.
  const runStatusListener = createRunStatusListener(pool, sharedListener);
  // The prefix of the Graphile task this World's runner claims. Stamped on
  // every run this World creates, and the scope of its startup recovery.
  const jobPrefix = resolveJobPrefix(config);
  // `events.subscribe` for spec 9 orchestrators: shares the `LISTEN`
  // connection, subscribed on the first subscription. Lingering on it holds a
  // worker slot, so at most half of this process's slots linger at once. With
  // a single slot the feed is off: a lingering delivery would hold the only
  // slot while the background steps it waits for queue behind it.
  const workerSlots = config.queueConcurrency || 50;
  const runEventsFeed = createRunEventsFeed(
    pool,
    {
      maxLiveSubscriptions: workerSlots < 2 ? 0 : Math.floor(workerSlots / 2),
    },
    sharedListener
  );
  const storage = createStorage(
    drizzle,
    runStatusListener,
    jobPrefix,
    // The app a run belongs to, whichever deployment created it: the scope
    // of the retention sweep.
    resolveJobPrefix({ jobPrefix: config.jobPrefix }),
    worldPurgeTask(config),
    runEventsFeed,
    // Rate limit keys are shared by every deployment of this app (its base
    // `jobPrefix`, without the deployment), as on the Vercel World, where a
    // key is shared by the project's deployments in one environment.
    resolveJobPrefix({ jobPrefix: config.jobPrefix }),
    config.preparedStatements
  );
  const streamer = createStreamer(pool, drizzle, sharedListener);

  const capabilities = {
    hookRetention: { active: true },
    // `start({ hook })`: the decision, the start Hook and the run it
    // admits commit in one transaction; see start-hook.ts. Every worker
    // serving the database must run a version with start Hook support before
    // a caller passes `hook` (an older one would create a candidate's run
    // without its start Hook).
    atomicStartHook: { active: true },
    // Stored in the runs table's `dynamic_workflow_code_cbor` column; no
    // upload path, so `start()` always sends the code inline.
    dynamicWorkflowCode: true,
    hookResumeDedup: true,
    ...(config.enableInvoke ? { invoke: true } : {}),
    // One transaction re-points the token, journals the victim's
    // `hook_disposed{forceClaimedBy}` and creates the claimer's hook; see
    // the hook_created branch of storage.ts.
    hookForceClaim: true,
    // A single-orchestrator run's orchestrator deliveries take one run
    // delivery lease (see run-lease.ts), and the events storage fences
    // in-band writes and stores them at their `occurredAt` (see
    // storage.ts): the two halves of the single-writer guarantee.
    maxConcurrency: true,
    // Required by the runtime; see in-band-fence.test.ts for conformance.
    inBandFence: true,
    // An in-band write's `consumedThrough` is a column of its event row
    // (migration 0036), set by the fenced insert and read back with the row.
    consumedThrough: true,
    // `experimental_rateLimit()`: each key's next free slot is a row of
    // `workflow_rate_limits`, reserved under its lock in the fenced
    // `rate_created` write's transaction (see `reserveRateSlot` in
    // storage.ts). Not `rateEventsInBatch`: this World has no batch write.
    rateLimits: true,
    // `experimental_lock()`: each key's `LockKeyState` is a row of
    // `workflow_lock_keys`, decided under its lock in the fenced lock
    // write's transaction (see locks.ts), and a run's lock calls are
    // reclaimed in its terminal write's. Not batched either.
    locks: true,
    // Each key's queue is ordered by the calls' `priority`, in the same
    // decisions (`decideLockAcquire`), and a call's priority is kept on its
    // `workflow_lock_calls` row (migration 0039).
    lockPriority: true,
    // With a `deploymentId`, each deployment's workers claim only its own
    // runs' jobs and messages for another deployment's runs are routed to
    // its task (queue.ts), so a run executes only where it started.
    ...(config.deploymentId !== undefined
      ? { deploymentAffinity: true as const }
      : {}),
  } satisfies WorldCapabilities;
  return {
    // Spec 11 runs by default, which need the in-band fence, rate limits and
    // locks declared above; `WORKFLOW_SPEC_VERSION=8` keeps new runs on spec 8.
    specVersion: mintedSpecVersion(process.env, {
      inBandFence: capabilities.inBandFence,
      rateLimits: capabilities.rateLimits,
      locks: capabilities.locks,
    }),
    capabilities,
    ...storage,
    ...streamer,
    ...queue,
    ...(getEncryptionKeyForRun && { getEncryptionKeyForRun }),
    ...(config.streamFlushIntervalMs !== undefined && {
      streamFlushIntervalMs: config.streamFlushIntervalMs,
    }),
    async start() {
      await queue.start();
      // Recovery enqueues runs for this World's own workers. Without workers,
      // a run this process created but didn't get to enqueue is recovered the
      // next time a process with workers starts. Every boot of such a process
      // would otherwise re-enqueue every active run.
      if (config.skipWorkers) {
        // Its runs execute only on workers that share the database, the job
        // prefix and the deployment ID: if none does, they stay pending. The
        // configured prefix, not `jobPrefix` (which has the deployment ID
        // appended), so it compares with the workers' WORKFLOW_POSTGRES_JOB_PREFIX.
        console.info(
          `[world-postgres] skipWorkers: this process runs no workers. Its runs execute on processes with workers on the same database, jobPrefix ${JSON.stringify(resolveJobPrefix({ jobPrefix: config.jobPrefix }))} and deploymentId ${JSON.stringify(config.deploymentId ?? UNPINNED_DEPLOYMENT_ID)}.`
        );
        return;
      }
      // Recover only this World's runs (and unstamped legacy ones): every
      // recovered run lands in this World's own task, so a run created under
      // another `jobPrefix` would be driven by the wrong app's runner. The
      // listing leaves out runs parked on a hook or a wait (see
      // `createRecoverableRunsList`), and each run's recovery job is keyed by
      // the run, so a boot replaces the job an earlier boot left queued
      // rather than adding another. A parked run with a locked orchestrator
      // job, a delivery that may have been cut off, is recovered anyway.
      await reenqueueActiveRuns(
        {
          ...storage.runs,
          list: createRecoverableRunsList(
            drizzle,
            jobPrefix,
            await queue.lockedOrchestratorRunIds()
          ),
        },
        (queueName, message, opts) =>
          queue.queue(queueName, message, {
            ...opts,
            jobKey: `startup-recovery:${orchestratorRunIdOf(message)}`,
          }),
        'world-postgres',
        config.namespace
      );
    },
    async close() {
      closing = true;
      await queue.close();
      await streamer.close();
      await runStatusListener.close();
      await runEventsFeed.close();
      await sharedListener.close();
      if (pool !== config.pool) {
        await pool.end();
      }
    },
  };
}

/**
 * The World's `getEncryptionKeyForRun()`, or `undefined` when encryption is
 * off: no callback and no key list in the config or in
 * WORKFLOW_POSTGRES_ENCRYPTION_KEYS. Throws on a malformed key list, or when
 * a callback and a key list are both configured, so a misconfigured process
 * refuses to start instead of failing every encrypted run it claims.
 */
function resolveEncryptionKeyFunction(config: PostgresWorldConfig) {
  const keys =
    config.encryptionKeys ??
    parseEncryptionKeysEnv(process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS);
  if (config.getEncryptionKeyForRun) {
    if (keys !== undefined) {
      throw new Error(
        'Postgres World: pass either getEncryptionKeyForRun or encryption keys (encryptionKeys or WORKFLOW_POSTGRES_ENCRYPTION_KEYS), not both'
      );
    }
    return toWorldKeyFunction(config.getEncryptionKeyForRun);
  }
  if (keys === undefined || keys.length === 0) return undefined;
  return toWorldKeyFunction(createKeyListResolver(keys));
}

/**
 * The pool the World creates when the caller passes none.
 *
 * It listens for connection errors on the pool and on every client it
 * connects (see `handleConnectionErrors`): a database restart or
 * `pg_terminate_backend` emits `error` on an idle client, which pg-pool
 * re-emits on the pool, and on a checked-out client, which pg-pool does not
 * listen on at all. With no listener either is an uncaught exception.
 * Graphile Worker listens only while the queue runs, and `pool.end()`
 * resolves before its idle clients have closed, so without this a backend
 * terminated during or after `close()` ends the process. The dropped client
 * leaves the pool, and the next query opens a new one.
 */
function createOwnedPool(
  config: PostgresWorldConfig,
  maxPoolSize: number | undefined,
  isClosing: () => boolean
): Pool {
  const pool = new Pool({
    connectionString: config.connectionString || DEFAULT_CONNECTION_STRING,
    ...(maxPoolSize !== undefined ? { max: maxPoolSize } : {}),
  });
  handleConnectionErrors(pool, { isClosing });
  return pool;
}

// Re-export schema for users who want to extend or inspect the database schema
export type {
  PostgresWorldConfig,
  PostgresWorldOptions,
} from './config.js';
// For a pool the caller passes in, which createWorld() leaves to them.
export {
  type HandleConnectionErrorsOptions,
  handleConnectionErrors,
} from './connection-errors.js';
export * from './drizzle/schema.js';
export type {
  EncryptionKeyEntry,
  GetEncryptionKeyForRun,
} from './encryption.js';
export {
  type MigrateDatabaseOptions,
  type MigrateDatabaseResult,
  migrateDatabase,
} from './migrate-database.js';
