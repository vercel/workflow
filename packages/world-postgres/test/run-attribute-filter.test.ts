import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { type AnyEventRequest, SPEC_VERSION_CURRENT } from '@workflow/world';
import type { Pool } from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { runAttributeFilterConformance } from '../../world/src/test-support/run-attribute-filter-conformance.js';
import { createClient } from '../src/drizzle/index.js';
import { createWorld } from '../src/index.js';
import { createEventsStorage, createRunsStorage } from '../src/storage.js';
import { TestPool } from './pool.js';

/**
 * `runs.list({ attributes })`: a `@>` containment match on the runs table's
 * `attributes` column, served by its GIN index.
 */
describe('run attribute filter (world-postgres)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: Pool;
  let storage: {
    runs: ReturnType<typeof createRunsStorage>;
    events: ReturnType<typeof createEventsStorage>;
  };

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
    pool = new TestPool({ connectionString: dbUrl });
    const drizzle = createClient(pool);
    storage = {
      runs: createRunsStorage(drizzle),
      events: createEventsStorage(drizzle),
    };
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  runAttributeFilterConformance({
    name: 'world-postgres',
    storage: () => storage,
    capabilities: () => createWorld({ pool }).capabilities,
    newRunId: () => `wrun_${ulid()}`,
  });

  test('the attributes column has a jsonb_path_ops GIN index', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'workflow' AND tablename = 'workflow_runs'
         AND indexdef ILIKE '%gin%'`
    );
    expect(rows.map((r) => r.indexdef)).toEqual([
      expect.stringMatching(/USING gin \(attributes jsonb_path_ops\)/),
    ]);
  });

  test('the containment match can use that index', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // The test table is tiny, so the planner would pick a scan otherwise.
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM workflow.workflow_runs
         WHERE attributes @> '{"order":"7"}'::jsonb`
      );
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(
        'workflow_runs_attributes_index'
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('matches values literally, quotes and all', async () => {
    const runId = `wrun_${ulid()}`;
    const value = `a"b\\c'${ulid()}`;
    await storage.events.create(runId, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_CURRENT,
      eventData: {
        deploymentId: 'dpl_attr_filter',
        workflowName: 'attrFilterWorkflow',
        input: new Uint8Array([1]),
        attributes: { odd: value },
      },
    } as AnyEventRequest);
    const page = await storage.runs.list({
      attributes: { odd: value },
      resolveData: 'none',
    });
    expect(page.data.map((r) => r.runId)).toEqual([runId]);
  });
});
