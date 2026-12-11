/**
 * A finished run's `getWritable()` streams end once the write that may have
 * been its last activity has committed (see `RunActivityEnd`).
 */
import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { IN_BAND_SEQ_AT_RUN_CREATION } from '@workflow/world';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { runStreamEndConformance } from '../../world/src/test-support/run-stream-end-conformance.js';
import { createWorld } from '../src/index.js';
import { TestPool } from './pool.js';

describe('world-postgres', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: TestPool;
  let world: ReturnType<typeof createWorld>;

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
    pool = new TestPool({ connectionString: dbUrl, max: 8 });
    world = createWorld({ pool });
  }, 120_000);

  afterAll(async () => {
    await world?.close?.();
    await pool?.end();
    await container?.stop();
  });

  runStreamEndConformance({
    name: 'world-postgres',
    world: () => ({ events: world.events, streams: world.streams }),
    newRunId: () => `wrun_${ulid()}`,
    atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
  });
});
