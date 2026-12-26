import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createStreamer } from '../src/streamer.js';
import { TestPool } from './pool.js';

const decode = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * Behind a transaction-mode connection pooler (such as PgBouncer with
 * `pool_mode = transaction`), `LISTEN` succeeds without error but `NOTIFY`
 * messages are dropped. Live `streams.get()` readers must still receive chunks
 * and EOF via the polling fallback, reading only rows past the last delivered
 * chunk id and preserving `startIndex` and run-expiration blanking.
 */
describe('Postgres stream polling fallback (no NOTIFY)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  const ulid = monotonicFactory();
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let pool: TestPool;
  let streamer: ReturnType<typeof createStreamer>;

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

    pool = new TestPool({ connectionString: dbUrl, max: 4 });
    streamer = createStreamer(pool, createClient(pool), {
      pollIntervalMs: 100,
    });
  }, 120_000);

  afterAll(async () => {
    await streamer.close();
    await pool.end();
    await container.stop();
  });

  const insertChunkWithoutNotify = async (
    runId: string,
    streamId: string,
    data: Buffer,
    eof: boolean
  ) => {
    const id = `chnk_${ulid()}`;
    await pool.query(
      `INSERT INTO workflow.workflow_stream_chunks (id, stream_id, run_id, data, eof)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, streamId, runId, data, eof]
    );
    return id;
  };

  async function payloadBytesWhile<T>(fn: () => Promise<T>) {
    let bytes = 0;
    const query = pool.query.bind(pool) as (
      ...args: unknown[]
    ) => Promise<{ rows: object[] }>;
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (
      ...args: unknown[]
    ) => {
      const res = await query(...args);
      for (const value of res.rows.flatMap(Object.values)) {
        if (Buffer.isBuffer(value)) bytes += value.byteLength;
      }
      return res;
    }) as never);
    try {
      return { value: await fn(), bytes };
    } finally {
      spy.mockRestore();
    }
  }

  test('delivers chunks and EOF inserted without NOTIFY without re-reading earlier chunks', async () => {
    const runId = `wrun_${randomUUID()}`;
    const name = `strm_${randomUUID()}`;
    const initial = 'x'.repeat(50_000);
    await insertChunkWithoutNotify(runId, name, Buffer.from(initial), false);

    const reader = (await streamer.streams.get(runId, name)).getReader();
    try {
      const first = await reader.read();
      expect(decode(first.value)).toBe(initial);

      const { value: rest, bytes } = await payloadBytesWhile(async () => {
        // Wait across multiple idle ticks, then insert without pg_notify.
        await new Promise((r) => setTimeout(r, 250));
        await insertChunkWithoutNotify(runId, name, Buffer.from('two'), false);
        await insertChunkWithoutNotify(
          runId,
          name,
          Buffer.from('three'),
          false
        );
        await insertChunkWithoutNotify(runId, name, Buffer.alloc(0), true);

        const out: string[] = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          out.push(decode(value));
        }
        return out;
      });

      expect(rest).toEqual(['two', 'three']);
      // Only the newly written chunks ('two' + 'three' = 8 bytes) were read;
      // the 50 KB initial chunk was never re-read on poll ticks.
      expect(bytes).toBe(8);
    } finally {
      await reader.cancel();
    }
  }, 15_000);

  test('startIndex stays idempotent across polling ticks', async () => {
    const runId = `wrun_${randomUUID()}`;
    const name = `strm_${randomUUID()}`;
    await insertChunkWithoutNotify(runId, name, Buffer.from('a'), false);
    await insertChunkWithoutNotify(runId, name, Buffer.from('b'), false);

    const reader = (await streamer.streams.get(runId, name, 3)).getReader();
    try {
      await new Promise((r) => setTimeout(r, 300));
      await insertChunkWithoutNotify(runId, name, Buffer.from('c'), false);
      await new Promise((r) => setTimeout(r, 300));
      await insertChunkWithoutNotify(runId, name, Buffer.from('d'), false);
      await insertChunkWithoutNotify(runId, name, Buffer.alloc(0), true);

      const first = await reader.read();
      expect(decode(first.value)).toBe('d');
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    } finally {
      await reader.cancel();
    }
  }, 15_000);

  test('blanks payload bytes for expired runs on polled chunks', async () => {
    const runId = `wrun_${randomUUID()}`;
    const name = `strm_${randomUUID()}`;
    await pool.query(
      `INSERT INTO workflow.workflow_runs (id, deployment_id, status, name, expired_at)
       VALUES ($1, 'postgres', 'completed', 'test-wf', now())`,
      [runId]
    );

    let chunkSelects = 0;
    const origQuery = pool.query.bind(pool) as (
      ...args: unknown[]
    ) => Promise<{ rows: object[] }>;
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (
      ...args: unknown[]
    ) => {
      const res = await origQuery(...args);
      const first = args[0];
      const text =
        typeof first === 'string'
          ? first
          : typeof first === 'object' && first !== null && 'text' in first
            ? String((first as { text: unknown }).text)
            : '';
      if (
        text.toLowerCase().startsWith('select') &&
        text.includes('workflow_stream_chunks')
      ) {
        chunkSelects++;
      }
      return res;
    }) as never);

    const reader = (await streamer.streams.get(runId, name)).getReader();
    try {
      // Wait for the initial SELECT to finish so the rows below are guaranteed
      // to be fetched by `pollStream` rather than `loadPersistedChunks`.
      await vi.waitFor(() => expect(chunkSelects).toBeGreaterThanOrEqual(1));
      const selectsBeforeInsert = chunkSelects;

      await insertChunkWithoutNotify(
        runId,
        name,
        Buffer.from('sensitive'),
        false
      );
      await insertChunkWithoutNotify(runId, name, Buffer.alloc(0), true);

      const chunks: Uint8Array[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      // Blanked chunks have 0 byteLength and are not enqueued; stream still closes at EOF.
      expect(chunks).toEqual([]);
      expect(chunkSelects).toBeGreaterThan(selectsBeforeInsert);
    } finally {
      spy.mockRestore();
      await reader.cancel();
    }
  }, 15_000);
});
