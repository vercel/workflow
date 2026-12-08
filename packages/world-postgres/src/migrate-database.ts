import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { makeWorkerUtils } from 'graphile-worker';
import { Client, Pool } from 'pg';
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
  if (typeof poolOrConnectionString === 'string') {
    const pool = new Pool({ connectionString: poolOrConnectionString, max: 1 });
    try {
      return await migrateWithPool(pool, migrationsFolder);
    } finally {
      await pool.end();
    }
  }
  return migrateWithPool(poolOrConnectionString, migrationsFolder);
}

async function migrateWithPool(
  pool: Pool,
  migrationsFolder: string
): Promise<MigrateDatabaseResult> {
  const lock = new Client(
    cloneClientConfig(pool.options, {
      application_name: `${pool.options.application_name ?? 'workflow'}:migrate`,
    })
  );
  // A lost lock connection surfaces through the query in flight; without a
  // listener its `error` event would crash the process.
  lock.on('error', () => {});
  await lock.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(hashtext($1))', [SETUP_LOCK]);
    const result = await migrate(pool, { migrationsFolder });
    const workerUtils = await makeWorkerUtils({ pgPool: pool });
    try {
      await workerUtils.migrate();
    } finally {
      await workerUtils.release();
    }
    return result;
  } finally {
    // Ending the session releases the lock, also when unlocking would fail.
    await lock.end().catch(() => {});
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
