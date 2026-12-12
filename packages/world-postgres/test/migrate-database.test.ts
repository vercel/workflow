import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { migrateDatabase } from '../src/migrate-database.js';
import { TestPool } from './pool.js';

const MIGRATIONS = fileURLToPath(
  new URL('../src/drizzle/migrations', import.meta.url)
);
const journalTags: string[] = JSON.parse(
  readFileSync(join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')
).entries.map((entry: { tag: string }) => entry.tag);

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
