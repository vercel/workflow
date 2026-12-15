import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createWorld } from '../src/index.js';
import { migrateDatabase } from '../src/migrate-database.js';
import { TestPool } from './pool.js';

const MIGRATIONS = fileURLToPath(
  new URL('../src/drizzle/migrations', import.meta.url)
);
const journalTags: string[] = JSON.parse(
  readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')
).entries.map((entry: { tag: string }) => entry.tag);

/**
 * A client that leaves its backend session open when it disconnects, the way
 * a transaction-mode pooler (PgBouncer, Supabase, Neon) keeps the backend and
 * hands it to its next client. A session-level lock taken on it outlives the
 * caller.
 */
class PoolerClient extends Client {
  static readonly keptOpen = new Set<PoolerClient>();

  static async closeKeptOpen(): Promise<void> {
    const clients = [...PoolerClient.keptOpen];
    PoolerClient.keptOpen.clear();
    await Promise.all(clients.map((client) => client.closeSession()));
  }

  override end(): Promise<void>;
  override end(callback: (error: Error) => void): void;
  override end(callback?: (error: Error) => void): Promise<void> | void {
    PoolerClient.keptOpen.add(this);
    if (!callback) return Promise.resolve();
    (callback as () => void)();
  }

  closeSession(): Promise<void> {
    return super.end();
  }
}

if (process.platform === 'win32') {
  // These tests rely on a docker container.
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  describe('migrateDatabase', () => {
    let container: StartedPostgreSqlContainer;
    let databases = 0;
    const pools: TestPool[] = [];

    /** The URL of a new, empty database. */
    async function createDatabase(): Promise<string> {
      const name = `migrate_database_${++databases}`;
      const admin = new TestPool({
        connectionString: container.getConnectionUri(),
      });
      try {
        await admin.query(`CREATE DATABASE "${name}"`);
      } finally {
        await admin.end();
      }
      const url = new URL(container.getConnectionUri());
      url.pathname = `/${name}`;
      return url.toString();
    }

    function poolOn(url: string, max: number): TestPool {
      const pool = new TestPool({ connectionString: url, max });
      pools.push(pool);
      return pool;
    }

    async function graphileMigrations(pool: TestPool): Promise<number> {
      const { rows } = await pool.query<{ count: string }>(
        'SELECT count(*) FROM graphile_worker.migrations'
      );
      return Number(rows[0]?.count);
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:15-alpine').start();
    }, 120_000);

    afterAll(async () => {
      await Promise.all(pools.map((pool) => pool.end()));
      await container?.stop();
    });

    test('sets up a new database over a pool of one, and leaves the pool open', async () => {
      const pool = poolOn(await createDatabase(), 1);

      const { applied } = await migrateDatabase(pool);

      expect(applied).toEqual(journalTags);
      expect(await graphileMigrations(pool)).toBeGreaterThan(0);
      await expect(
        pool.query('SELECT 1 FROM workflow.workflow_runs LIMIT 1')
      ).resolves.toBeDefined();
    });

    test('a second call applies nothing', async () => {
      const url = await createDatabase();
      await migrateDatabase(url);
      const pool = poolOn(url, 2);
      const graphileBefore = await graphileMigrations(pool);

      const { applied } = await migrateDatabase(pool);

      expect(applied).toEqual([]);
      expect(await graphileMigrations(pool)).toBe(graphileBefore);
    });

    test('concurrent callers on a new database converge', async () => {
      const url = await createDatabase();
      const callers = Array.from({ length: 5 }, () => poolOn(url, 1));

      const results = await Promise.all(
        callers.map((pool) => migrateDatabase(pool))
      );

      expect(results.flatMap((result) => result.applied)).toEqual(journalTags);
      const { rows } = await poolOn(url, 1).query<{ count: string }>(
        'SELECT count(*) FROM workflow_drizzle.workflow_migrations'
      );
      expect(Number(rows[0]?.count)).toBe(journalTags.length);
    });

    test('releases its lock when disconnecting leaves the session open', async () => {
      const url = await createDatabase();
      const pool = new TestPool({
        connectionString: url,
        max: 1,
        Client: PoolerClient,
      });
      try {
        await migrateDatabase(pool);

        const { rows } = await poolOn(url, 1).query<{ count: string }>(
          `SELECT count(*) FROM pg_locks
           JOIN pg_database ON pg_database.oid = pg_locks.database
           WHERE locktype = 'advisory' AND granted
             AND datname = current_database()`
        );
        expect(PoolerClient.keptOpen.size).toBeGreaterThan(0);
        expect(Number(rows[0]?.count)).toBe(0);
      } finally {
        await pool.end();
        await PoolerClient.closeKeptOpen();
      }
    });

    test('installs Graphile Worker in graphileSchema only, where a World with the same option finds it', async () => {
      const pool = poolOn(await createDatabase(), 4);
      const graphileSchema = 'migrate_jobs';

      await migrateDatabase(pool, { graphileSchema });

      const schemas = async () =>
        (
          await pool.query<{ nspname: string }>(
            `SELECT nspname FROM pg_namespace
              WHERE nspname IN ('graphile_worker', $1)`,
            [graphileSchema]
          )
        ).rows.map((row) => row.nspname);
      expect(await schemas()).toEqual([graphileSchema]);

      const world = createWorld({
        pool,
        graphileSchema,
        applicationManagedShutdown: true,
      });
      try {
        await world.start();
        const runId = `wrun_${ulid()}`;
        await world.queue('__wkf_workflow_migrated', { runId });
        const { rows } = await pool.query(
          `SELECT task_identifier FROM ${graphileSchema}.jobs
            WHERE task_identifier = 'workflow_flows'`
        );
        expect(rows).toHaveLength(1);
      } finally {
        await world.close?.();
      }
      expect(await schemas()).toEqual([graphileSchema]);
    });

    test('reads migrations from migrationsFolder', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'world-postgres-bundled-'));
      cpSync(MIGRATIONS, folder, { recursive: true });

      const { applied } = await migrateDatabase(await createDatabase(), {
        migrationsFolder: folder,
      });

      expect(applied).toEqual(journalTags);
    });
  });
}
