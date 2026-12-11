/**
 * A finished run's `getWritable()` streams end once the write that may have
 * been its last activity has committed (see `RunActivityEnd`).
 */
import { execSync } from 'node:child_process';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { IN_BAND_SEQ_AT_RUN_CREATION } from '@workflow/world';
import { getRunWritableStreamName } from '@workflow/world/run-streams';
import { and, eq } from 'drizzle-orm';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { runStreamEndConformance } from '../../world/src/test-support/run-stream-end-conformance.js';
import { createClient, Schema } from '../src/drizzle/index.js';
import { createWorld } from '../src/index.js';
import { createStreamer } from '../src/streamer.js';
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

  // The run's terminal write and its last step's outcome commit in two
  // transactions, each of which may miss the other's write: the step's
  // outcome then re-reads the run after its commit (`ifRunFinished`).
  test('a step outcome that saw its run running re-reads it after commit', async () => {
    const drizzle = createClient(pool);
    const streamer = createStreamer(pool, drizzle);
    const runId = `wrun_${ulid()}`;
    const stepId = `step_${runId.slice(-26)}_1`;
    const create = world.events.create as (
      runId: string,
      data: Record<string, unknown>
    ) => Promise<unknown>;
    const event = (request: Record<string, unknown>) =>
      create(runId, { specVersion: 9, ...request });
    await create(runId, {
      eventType: 'run_created',
      specVersion: 9,
      eventData: {
        deploymentId: 'dpl_stream_end',
        workflowName: 'streamEndRace',
        input: new Uint8Array([1]),
      },
    });
    await event({ eventType: 'run_started' });
    const name = getRunWritableStreamName(runId);
    await world.streams.write(runId, name, new Uint8Array([1]));

    // A step outcome whose transaction saw the run running, committed while
    // it still is (no step left running either): nothing to end.
    await streamer.endSettledRunStreams({
      runId,
      waitForRunningSteps: true,
      ifRunFinished: true,
    });
    expect((await world.streams.getInfo(runId, name)).done).toBe(false);

    await event({
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 'step//race', input: new Uint8Array([1]) },
    });
    await event({ eventType: 'step_started', correlationId: stepId });

    // The run's terminal write commits while the step still reads running.
    await event({
      eventType: 'run_completed',
      eventData: { output: new Uint8Array([1]) },
    });
    expect((await world.streams.getInfo(runId, name)).done).toBe(false);

    // The step's outcome commits, its transaction having read the run before
    // the terminal write committed.
    await drizzle
      .update(Schema.steps)
      .set({ status: 'completed' })
      .where(
        and(eq(Schema.steps.runId, runId), eq(Schema.steps.stepId, stepId))
      );
    await streamer.endSettledRunStreams({
      runId,
      waitForRunningSteps: true,
      ifRunFinished: true,
    });
    expect((await world.streams.getInfo(runId, name)).done).toBe(true);
    await streamer.close?.();
  });
});
