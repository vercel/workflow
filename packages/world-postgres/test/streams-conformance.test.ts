import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { streamsConformance } from '../../world/src/test-support/streams-conformance.js';
import { createClient } from '../src/drizzle/index.js';
import { createStreamer, type PostgresStreamer } from '../src/streamer.js';
import { TestPool } from './pool.js';

if (process.platform === 'win32') {
  describe('streams conformance (world-postgres)', () => {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
  });
} else {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  const pools: TestPool[] = [];
  const streamers: PostgresStreamer[] = [];
  let dbUrl: string;

  // One streamer per simulated process: each has its own pool, LISTEN client
  // and chunk-id generator.
  const newStreamer = () => {
    const pool = new TestPool({ connectionString: dbUrl, max: 4 });
    const streamer = createStreamer(pool, createClient(pool));
    pools.push(pool);
    streamers.push(streamer);
    return streamer;
  };

  let first: PostgresStreamer;
  let second: PostgresStreamer;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    dbUrl = container.getConnectionUri();
    process.env.DATABASE_URL = dbUrl;
    process.env.WORKFLOW_POSTGRES_URL = dbUrl;
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });
    first = newStreamer();
    second = newStreamer();
  }, 120_000);

  afterAll(async () => {
    for (const streamer of streamers) await streamer.close();
    for (const pool of pools) await pool.end();
    await container?.stop();
  });

  streamsConformance({
    name: 'world-postgres',
    streams: () => first.streams,
    secondStreams: () => second.streams,
  });
}
