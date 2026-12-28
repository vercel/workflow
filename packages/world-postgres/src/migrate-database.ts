import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeWorkerUtils } from 'graphile-worker';
import { Client, type ClientConfig, Pool } from 'pg';
import { resolvePreparedStatementsEnv } from './config.js';
import { migrate } from './migrator.js';
import { cloneClientConfig } from './util.js';

export interface MigrateDatabaseOptions {
  /**
   * A drizzle-kit migrations folder (`meta/_journal.json` plus one SQL file
   * per entry). Defaults to the folder this package ships,
   * `src/drizzle/migrations`. Pass it when the package is bundled into your
   * app, where that folder can't be found next to the code: copy the folder
   * into your build output and point this at the copy.
   */
  migrationsFolder?: string;
  /**
   * Whether Graphile Worker may use named prepared statements during migration.
   * Set to `false` behind transaction-mode poolers that disallow prepared
   * statements (such as Supabase's shared Supavisor pooler on port 6543).
   * Defaults to `WORKFLOW_POSTGRES_PREPARED_STATEMENTS` (`0`/`false` disables),
   * otherwise `true`.
   */
  preparedStatements?: boolean;
}

export interface MigrateDatabaseResult {
  /** Tags of the World's migrations this call applied, in order. */
  applied: string[];
}

/**
 * Serializes `migrateDatabase` callers. It must differ from the key the
 * migrator's own transaction lock uses, which a pooled connection takes while
 * this one is held.
 */
const SETUP_LOCK = 'workflow_postgres.migrate_database';

/** How long a caller waits between attempts to take {@link SETUP_LOCK}. */
const LOCK_RETRY_MS = 250;

/** `pg.Pool` keeps the client class it connects with, which typings omit. */
type PoolWithClient = Pool & {
  Client?: new (config: ClientConfig) => Client;
};

/**
 * Brings a database up to the schema this release needs: the World's
 * migrations, then Graphile Worker's. It is what the `bootstrap` command runs,
 * for callers that manage their own pool (custom authentication, a pooler, a
 * migration step in their own startup) or can't run a CLI.
 *
 * Safe to run from several processes at once, for example every replica of a
 * deployment on startup: callers take turns on an advisory lock, and later
 * ones find nothing left to apply. Run it before `world.start()` on a new
 * database, because `start()` also creates Graphile Worker's schema and that
 * step is not safe against a concurrent caller.
 *
 * Given a connection string, it opens and closes its own pool. Given a pool,
 * it leaves the pool open, and holds the lock on one extra connection made
 * with the pool's settings, so it works with a pool of any size.
 */
export async function migrateDatabase(
  poolOrConnectionString: Pool | string,
  options: MigrateDatabaseOptions = {}
): Promise<MigrateDatabaseResult> {
  const migrationsFolder = options.migrationsFolder ?? shippedMigrations();
  const preparedStatements =
    options.preparedStatements ?? resolvePreparedStatementsEnv();
  if (typeof poolOrConnectionString === 'string') {
    const pool = new Pool({ connectionString: poolOrConnectionString, max: 1 });
    try {
      return await migrateWithPool(pool, migrationsFolder, preparedStatements);
    } finally {
      await pool.end();
    }
  }
  return migrateWithPool(
    poolOrConnectionString,
    migrationsFolder,
    preparedStatements
  );
}

async function migrateWithPool(
  pool: Pool,
  migrationsFolder: string,
  preparedStatements?: boolean
): Promise<MigrateDatabaseResult> {
  // The pool's own client class, so a custom one passed as `new Pool({
  // Client })` (for example for authentication) also makes this connection.
  const PoolClientClass = (pool as PoolWithClient).Client ?? Client;
  const lock = new PoolClientClass(
    cloneClientConfig(pool.options, {
      application_name: `${pool.options.application_name ?? 'workflow'}:migrate`,
    })
  );
  // A lost lock connection surfaces through the query in flight; without a
  // listener its `error` event would crash the process.
  lock.on('error', () => {});
  await lock.connect();
  try {
    await takeSetupLock(lock);
    const result = await migrate(pool, { migrationsFolder });
    const workerUtils = await makeWorkerUtils({
      pgPool: pool,
      ...(preparedStatements === false && { noPreparedStatements: true }),
    });
    try {
      await workerUtils.migrate();
    } finally {
      await workerUtils.release();
    }
    return result;
  } finally {
    // Ending the transaction releases the lock; closing the connection
    // releases it too if the rollback can't be sent.
    await lock.query('ROLLBACK').catch(() => {});
    await lock.end().catch(() => {});
  }
}

/**
 * Takes {@link SETUP_LOCK} on `lock` and returns with its transaction open;
 * ending the transaction or the connection releases it.
 *
 * The lock is transaction-scoped. A session lock would outlive the call
 * behind a transaction-mode pooler (PgBouncer, Supabase, Neon), which keeps
 * the backend session open after the client disconnects, and block every
 * later caller. The open transaction also pins `lock` to one backend while
 * the migrations run.
 *
 * Waiting callers retry rather than block on the lock, so they hold no
 * backend between attempts: behind a pooler with no more server connections
 * than there are callers, blocked waiters would take every connection and leave
 * none for the holder's migrations.
 */
async function takeSetupLock(lock: Client): Promise<void> {
  for (;;) {
    await lock.query('BEGIN');
    // The transaction sits idle while the migrations run on the pool, so a
    // database-level idle-in-transaction timeout must not end it early.
    await lock.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    const { rows } = await lock.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
      [SETUP_LOCK]
    );
    if (rows[0]?.locked) return;
    await lock.query('ROLLBACK');
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

function shippedMigrations(): string {
  let folder: string | undefined;
  try {
    folder = fileURLToPath(
      new URL('../src/drizzle/migrations', import.meta.url)
    );
  } catch {
    // `import.meta.url` is not a file URL in some bundled output.
  }
  if (!folder || !existsSync(folder)) {
    throw new Error(
      "Can't find @workflow/world-postgres's migrations folder" +
        (folder ? ` at ${folder}` : '') +
        '. If the package is bundled into your app, copy its' +
        ' src/drizzle/migrations folder into your build output and pass it' +
        ' as `migrationsFolder`.'
    );
  }
  return folder;
}
