// Drops PostgreSQL connections this process holds, then prints what still
// works. A dropped connection with no `'error'` listener ends the process
// instead, so the test reads a crash as a non-zero exit.
// argv[2]: `world` (a World's own pool, never started) or `caller-pool` (a
// pool the caller creates and passes in, with the exported listeners).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { createWorld, handleConnectionErrors } from '../../dist/index.js';

assert(process.env.WORKFLOW_POSTGRES_URL, 'WORKFLOW_POSTGRES_URL is required');
const name = `dropped_${randomUUID().replaceAll('-', '')}`;
const url = new URL(process.env.WORKFLOW_POSTGRES_URL);
url.searchParams.set('application_name', name);

const admin = new pg.Client({
  connectionString: process.env.WORKFLOW_POSTGRES_URL,
});
admin.on('error', () => {});
await admin.connect();
// What a database restart does to every connection at once, or, given a
// backend PID, to just that one.
const dropConnections = async (pid) =>
  (
    await admin.query(
      'SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity WHERE application_name = $1 AND ($2::int IS NULL OR pid = $2)',
      [name, pid ?? null]
    )
  ).rows[0].n;

if (process.argv[2] === 'world') {
  // Reads only, like an observability UI: no start(), so no Graphile Worker
  // listeners on the pool.
  const world = createWorld({ connectionString: url.href });
  const read = () => world.runs.list({ pagination: { limit: 1 } });
  await Promise.all([read(), read(), read()]);
  const dropped = await dropConnections();
  await sleep(500);
  await read();
  await world.close();
  console.log(JSON.stringify({ dropped, readAfterDrop: true }));
} else {
  // A pool the caller owns: createWorld() adds no listeners to it.
  const pool = new pg.Pool({ connectionString: url.href });
  handleConnectionErrors(pool);
  const world = createWorld({ pool });
  const read = () => world.runs.list({ pagination: { limit: 1 } });

  // Idle: pg-pool re-emits the error on the pool.
  await Promise.all([read(), read(), read()]);
  const droppedIdle = await dropConnections();
  await sleep(500);
  await read();

  // Checked out, as a transaction holds its client across statements:
  // pg-pool has no listener on it.
  console.warn('-- checked-out --');
  const held = await pool.connect();
  await held.query('BEGIN');
  const { pid } = (await held.query('SELECT pg_backend_pid() AS pid')).rows[0];
  const droppedCheckedOut = await dropConnections(pid);
  await sleep(500);
  const heldQueryRejected = await held.query('SELECT 1').then(
    () => false,
    () => true
  );
  held.release();
  await read();
  await pool.query('SELECT 1');

  await world.close();
  await pool.end();
  console.log(
    JSON.stringify({
      droppedIdle,
      droppedCheckedOut,
      heldQueryRejected,
      readAfterDrop: true,
    })
  );
}
await admin.end();
