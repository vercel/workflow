import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { and, gt, inArray, is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createClient, type Drizzle, Schema } from '../src/drizzle/index.js';
import { migrateDatabase } from '../src/migrate-database.js';
import { createRecoverableRunsList } from '../src/storage.js';
import { TestPool } from './pool.js';

/**
 * Migration 0005 created `workflow_runs.spec_version` as `varchar`, so the
 * database compares it as text (`'10' < '9'`). The schema declares the type
 * the database has, and SQL compares the column through `runSpecVersion`.
 */
if (process.platform === 'win32') {
  // These tests rely on a docker container.
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  describe('workflow_runs.spec_version', () => {
    let container: StartedPostgreSqlContainer;
    let pool: TestPool;
    let db: Drizzle;
    const { runs, hooks } = Schema;

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:15-alpine').start();
      pool = new TestPool({ connectionString: container.getConnectionUri() });
      await migrateDatabase(pool);
      db = createClient(pool);
    }, 120_000);

    afterAll(async () => {
      await pool?.end();
      await container?.stop();
    });

    async function insertRun(
      specVersion: number,
      extra: Partial<typeof runs.$inferInsert> = {}
    ): Promise<string> {
      const runId = `wrun_${ulid()}`;
      await db.insert(runs).values({
        runId,
        deploymentId: 'spec-version-test',
        status: 'running',
        workflowName: 'spec-version-test',
        specVersion,
        ...extra,
      });
      return runId;
    }

    test('every column has the SQL type the schema declares', async () => {
      const { rows } = await pool.query<{
        table_name: string;
        column_name: string;
        type: string;
      }>(
        `SELECT c.relname AS table_name, a.attname AS column_name,
                format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'workflow' AND c.relkind = 'r'
            AND a.attnum > 0 AND NOT a.attisdropped`
      );
      const actual = new Map(
        rows.map((row) => [`${row.table_name}.${row.column_name}`, row.type])
      );
      // drizzle's spellings of the types Postgres prints differently.
      const normalize = (type: string) =>
        ({ varchar: 'character varying', bigserial: 'bigint' })[type] ??
        type.replace(/^"?workflow"?\./, '').replaceAll('"', '');

      const declared = new Map<string, string>();
      for (const value of Object.values(Schema)) {
        if (!is(value, PgTable)) continue;
        const { name, columns } = getTableConfig(value);
        for (const column of columns) {
          declared.set(
            `${name}.${column.name}`,
            normalize(column.getSQLType())
          );
        }
      }
      expect(declared.get('workflow_runs.spec_version')).toBe(
        'character varying'
      );
      const drifted = [...declared].filter(
        ([key, type]) => normalize(actual.get(key) ?? 'missing') !== type
      );
      expect(
        drifted.map(([key, type]) => `${key}: ${type} vs ${actual.get(key)}`)
      ).toEqual([]);
    });

    test('compares numerically through runSpecVersion', async () => {
      const spec9 = await insertRun(SPEC_VERSION_SINGLE_ORCHESTRATOR);
      const spec10 = await insertRun(SPEC_VERSION_RATE_LIMITS);
      const ours = inArray(runs.runId, [spec9, spec10]);

      const above9 = await db
        .select({ runId: runs.runId })
        .from(runs)
        .where(
          and(ours, gt(Schema.runSpecVersion, SPEC_VERSION_SINGLE_ORCHESTRATOR))
        );
      expect(above9).toEqual([{ runId: spec10 }]);

      // Why: the column itself compares as text, where '10' sorts before '9'.
      const asText = await db
        .select({ runId: runs.runId })
        .from(runs)
        .where(
          and(ours, gt(runs.specVersion, SPEC_VERSION_SINGLE_ORCHESTRATOR))
        );
      expect(asText).toEqual([]);

      // Reads and writes keep the number: stored as its decimal string.
      const [read] = await db
        .select({ specVersion: runs.specVersion })
        .from(runs)
        .where(inArray(runs.runId, [spec10]));
      expect(read?.specVersion).toBe(SPEC_VERSION_RATE_LIMITS);
      const { rows } = await pool.query<{ spec_version: unknown }>(
        'SELECT spec_version FROM workflow.workflow_runs WHERE id = $1',
        [spec10]
      );
      expect(rows[0]?.spec_version).toBe(String(SPEC_VERSION_RATE_LIMITS));
    });

    test('startup recovery skips a parked run of a two-digit spec version and lists a legacy one', async () => {
      const jobPrefix = `spec_version_${ulid().toLowerCase()}_`;
      // Parked: running, an open hook, no step or wait, no wake stored.
      const parkRun = async (specVersion: number) => {
        const runId = await insertRun(specVersion, {
          jobPrefix,
          wakePending: false,
        });
        await db.insert(hooks).values({
          runId,
          hookId: `hook_${ulid()}`,
          token: `tok_${ulid()}`,
          ownerId: 'owner',
          projectId: 'project',
          environment: 'test',
        });
        return runId;
      };
      const parked = await parkRun(SPEC_VERSION_RATE_LIMITS);
      const legacy = await parkRun(SPEC_VERSION_LEGACY);

      const listed = await createRecoverableRunsList(
        db,
        jobPrefix,
        []
      )({
        status: ['running'],
        resolveData: 'none',
        pagination: { limit: 100 },
      });
      const ids = listed.data.map((run) => run.runId);
      expect(ids).toContain(legacy);
      expect(ids).not.toContain(parked);
    });
  });
}
