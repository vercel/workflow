import { Client, type Pool } from 'pg';
import { cloneClientConfig, connectionErrorCode } from './util.js';

/**
 * Advisory lock class for startup recovery, the first key of the two-key
 * `pg_try_advisory_xact_lock(int, int)` form: another application's one-key
 * (`bigint`) advisory locks live in a separate key space and never collide
 * with it. The stream locks use their own class (`streamer.ts`).
 */
export const RECOVERY_LOCK_CLASS = 0x5752_6563;

/**
 * The scope of a World's startup recovery: its job prefix (which carries the
 * deployment ID, when one is set) and its queue namespace, the two settings
 * that decide which runs recovery lists and where it sends them.
 */
export function recoveryLockScope(
  jobPrefix: string,
  namespace: string | undefined
): string {
  return JSON.stringify([jobPrefix, namespace ?? null]);
}

/**
 * Runs `recover` while this process holds the startup recovery lock for
 * `scope`, or skips it when another process holds that lock. Returns whether
 * `recover` ran.
 *
 * Every process that starts the World runs startup recovery, and processes
 * that start together (replicas of one deployment, a rolling restart) would
 * each list and re-enqueue the same active runs. Which process recovers does
 * not change the outcome: the listing and the queues the runs go to depend
 * only on the job prefix and namespace that `scope` names (see
 * `recoveryLockScope`), and each recovered run's job is keyed by the run. So
 * a process that starts while another recovers the same scope leaves it to
 * that one.
 *
 * The lock is a transaction lock, held by an open transaction on a
 * connection of its own (not one of the pool's, which recovery's queries and
 * Graphile Worker's `LISTEN` need), until `recover` settles. A transaction
 * stays on one server connection behind a transaction-pooling proxy, where a
 * session lock could outlive the process. Losing that connection meanwhile
 * releases the lock, and a process starting then recovers too, which repeats
 * work but loses none. When the lock cannot be taken at all (the connection
 * fails, or `pool` exposes no connection options), `recover` runs without it,
 * so a process never goes without recovery because of the lock.
 *
 * A process that starts after the holder finished recovers again, and a run
 * whose recovery job is still queued keeps one job. What a skipping process
 * gives up: a run that another process created during the holder's
 * recovery, and that process then died before enqueueing it, waits for the
 * next process to start, as it would have if no process had started after
 * the crash.
 */
export async function withRecoveryLock(
  pool: Pool,
  scope: string,
  recover: () => Promise<void>
): Promise<boolean> {
  let client: Client | undefined;
  let locked: boolean;
  try {
    client = new Client(
      cloneClientConfig(pool.options, {
        application_name: `${pool.options.application_name ?? 'workflow'}:recovery`,
      })
    );
    // Without an `error` listener a dropped connection is an uncaught
    // exception. A dropped connection only releases the lock.
    client.on('error', () => {});
    await client.connect();
    await client.query('BEGIN');
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS locked',
      [RECOVERY_LOCK_CLASS, scope]
    );
    locked = rows[0]?.locked === true;
  } catch (error) {
    await client?.end().catch(() => {});
    console.warn(
      `[world-postgres] Startup recovery lock unavailable (${connectionErrorCode(error)}); recovering without it`
    );
    await recover();
    return true;
  }
  try {
    if (!locked) return false;
    await recover();
    return true;
  } finally {
    // Ending the connection rolls back its transaction, releasing the lock.
    await client.end().catch(() => {});
  }
}
