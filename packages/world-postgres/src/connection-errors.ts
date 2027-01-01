import type { Pool, PoolClient } from 'pg';

export interface HandleConnectionErrorsOptions {
  /**
   * Whether the pool is shutting down, when connection errors are expected
   * and not logged. Errors after `pool.end()` are never logged; pass this to
   * also silence them earlier, from when your shutdown starts.
   */
  isClosing?: () => boolean;
}

/**
 * Keep a connection the server drops from ending the process.
 *
 * A restart or failover, `idle_session_timeout`, `pg_terminate_backend`, or a
 * proxy closing idle sockets can end a connection at any time, and `pg`
 * reports it as an `'error'` event on the client. pg-pool forwards an idle
 * client's error to the pool, but detaches its own listener while a client is
 * checked out, and Drizzle transactions and the invocation mailbox hold
 * clients across statements. An `EventEmitter` with no `'error'` listener
 * throws, so either case is an uncaught exception. Graphile Worker attaches
 * listeners like these only while its runner is up, and a World that is only
 * read from never starts one.
 *
 * Logging is all that is left to do: pg-pool discards a failed client when it
 * is released, and a checked-out client's next query rejects, so its caller
 * still sees the error.
 *
 * `createWorld()` calls this on a pool it creates. It adds no listeners to a
 * pool you pass as `pool`, which stays yours: call this on it right after
 * `new Pool()`, before the first query, since it covers only clients the pool
 * connects afterwards.
 */
export function handleConnectionErrors(
  pool: Pool,
  options: HandleConnectionErrorsOptions = {}
): void {
  const isClosing = () => pool.ending || options.isClosing?.() === true;
  const log = (error: Error & { code?: string }) => {
    if (isClosing()) return;
    // Never the error itself: pg-pool sets `error.client`, whose connection
    // parameters include the password.
    console.warn(
      `[world-postgres] Pooled PostgreSQL connection lost${error.code ? ` (${error.code})` : ''}: ${error.message}`
    );
  };
  pool.on('connect', (client: PoolClient) => {
    let lost = false;
    client.on('error', (error) => {
      // A client nobody has ended reports one drop twice: the server's error,
      // then "Connection terminated unexpectedly" as the socket closes.
      if (lost) return;
      lost = true;
      log(error);
    });
  });
  // pg-pool re-emits an idle client's error here after the listener above has
  // logged it, so this one only keeps the pool from throwing.
  pool.on('error', () => {});
}
