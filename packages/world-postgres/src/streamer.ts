import { EventEmitter } from 'node:events';
import { debugLog, globalSingleton } from '@workflow/utils';
import type {
  GetChunksOptions,
  StreamChunksResponse,
  Streamer,
  StreamInfoResponse,
} from '@workflow/world';
import { and, asc, between, eq, gt, lt, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Client, type Pool, type PoolClient } from 'pg';
import { incrementBase32, monotonicFactory, TIME_LEN } from 'ulid';
import * as z from 'zod';
import { type Drizzle, Schema } from './drizzle/index.js';
import { cloneClientConfig, connectionErrorCode, Mutex } from './util.js';

const StreamPublishMessage = z.object({
  streamId: z.string(),
  chunkId: z.templateLiteral(['chnk_', z.string()]),
  firstChunkId: z.templateLiteral(['chnk_', z.string()]).optional(),
  rangeFollows: z.literal(true).optional(),
});

interface StreamChunkEvent {
  id: `chnk_${string}`;
  data: Uint8Array;
  eof: boolean;
}

class Rc<T extends { drop(): void }> {
  private refCount = 0;
  constructor(private resource: T) {}
  acquire() {
    this.refCount++;
    return {
      ...this.resource,
      [Symbol.dispose]: () => {
        this.release();
      },
    };
  }
  release() {
    this.refCount--;
    if (this.refCount <= 0) {
      this.resource.drop();
    }
  }
}

/**
 * Class id of the transaction-scoped advisory lock that orders writes to one
 * stream (`pg_advisory_xact_lock(class, streamLockKey(stream_id))`). The class
 * keeps these locks apart from advisory locks other code takes on the same
 * database. Two streams whose names hash alike share a lock, which only
 * serializes their writes.
 */
const STREAM_LOCK_CLASS = 0x5753_7472;

/**
 * The second key of a stream's advisory lock: a 32-bit FNV-1a hash of its
 * name, as a signed `int4`. Every process derives the same key from a name.
 */
function streamLockKey(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash | 0;
}

/**
 * Attempts an append makes to land above the stream's highest id before it
 * inserts regardless (see `appendChunks`).
 */
const MAX_APPEND_ATTEMPTS = 3;

/**
 * Delay between attempts to re-establish a `LISTEN` connection after it
 * dropped (database restart, failover, `pg_terminate_backend`).
 */
export const LISTEN_RECONNECT_DELAY_MS = 1_000;

/**
 * Fallback polling interval for active `streams.get()` readers, in ms.
 *
 * `LISTEN`/`NOTIFY` delivers chunks immediately when available; this bounds
 * the latency of missed notifications (for example behind a transaction-mode
 * connection pooler such as PgBouncer with `pool_mode = transaction`, or
 * while a dropped `LISTEN` connection is reconnecting). Matches
 * `RUN_STATUS_POLL_INTERVAL_MS` and `INVOCATION_FALLBACK_MS`.
 */
export const STREAM_POLL_INTERVAL_MS = 1_000;

/**
 * Upper bound on a single reconnect attempt when the pool sets no
 * `connectionTimeoutMillis`. `pg` defaults to no timeout, so a connect into a
 * network partition would otherwise stall the reconnect loop indefinitely.
 */
const LISTEN_RECONNECT_CONNECT_TIMEOUT_MS = 10_000;

/**
 * Pools for which we have already logged a non-session PgBouncer `pool_mode`
 * warning. Shared across channels and bundler module copies so a World that
 * opens several `LISTEN` connections on one pool logs once.
 */
const warnedNonSessionPools = () =>
  globalSingleton(
    '@workflow/world-postgres//warnedNonSessionPools',
    1,
    () => new WeakSet<Pool>()
  );

export interface ListenChannelOptions {
  /**
   * Runs after a dropped connection has been replaced and `LISTEN` is active
   * again. A `NOTIFY` sent while no connection listened is lost, so callers
   * that cannot tolerate a missed notification re-read their state here.
   */
  onReconnect?: () => void;
  /**
   * Runs once per outage, when the active connection drops (before any
   * reconnect attempt). A `NOTIFY` sent from here until `onReconnect` is
   * lost.
   */
  onDisconnect?: () => void;
}

/**
 * Subscribe to a PostgreSQL NOTIFY channel using a dedicated client created
 * from the pool's connection options. `channel` must be a trusted identifier.
 *
 * A failure to establish the first connection rejects. Once subscribed, a
 * dropped connection is replaced every {@link LISTEN_RECONNECT_DELAY_MS} until
 * `LISTEN` succeeds again or the subscription is closed.
 */
export const listenChannel = async (
  pool: Pool,
  channel: string,
  onPayload: (payload: string) => Promise<void>,
  options: ListenChannelOptions = {}
): Promise<{ close: () => Promise<void> }> => {
  let closed = false;
  let current: Client | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // Set while the subscription is down, so the drop and the recovery each
  // log once per outage rather than once per failed attempt.
  let degraded = false;
  // The code of the last failed reconnect attempt this outage. A failure is
  // logged when its code differs from the previous one, so an outage that
  // keeps failing the same way (a wrong password: `28P01`) logs it once.
  let lastFailureCode: string | undefined;

  const onNotification = (msg: { payload?: string | undefined }) => {
    onPayload(msg.payload ?? '').catch(() => {});
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void reconnect();
    }, LISTEN_RECONNECT_DELAY_MS);
  };

  const dropped = (client: Client) => {
    // `pg` emits both `error` and `end` for one drop, and a replaced client
    // can still emit late; only the active client's first signal counts.
    if (current !== client) return;
    current = undefined;
    client.removeListener('notification', onNotification);
    void client.end().catch(() => {});
    if (closed) return;
    if (!degraded) {
      degraded = true;
      console.warn(
        `[world-postgres] LISTEN ${channel} connection lost; reconnecting`
      );
      try {
        options.onDisconnect?.();
      } catch {
        // A failing callback must not stop the reconnect.
      }
    }
    scheduleReconnect();
  };

  const subscribe = async (connectionTimeoutMillis?: number) => {
    const client = new Client(
      cloneClientConfig(
        pool.options,
        connectionTimeoutMillis ? { connectionTimeoutMillis } : undefined
      )
    );
    // PgBouncer 1.26+ sends `pgbouncer.pool_mode` as a ParameterStatus message
    // at login. Warn once per pool when it reports a mode that drops
    // `LISTEN`/`NOTIFY` (`transaction` or `statement`), since `LISTEN` itself
    // still succeeds without an error.
    (
      client.connection as
        | {
            on?: (
              event: string,
              listener: (msg: {
                parameterName?: string;
                parameterValue?: string;
              }) => void
            ) => void;
          }
        | undefined
    )?.on?.('parameterStatus', (msg) => {
      if (
        msg.parameterName === 'pgbouncer.pool_mode' &&
        msg.parameterValue &&
        msg.parameterValue !== 'session' &&
        !warnedNonSessionPools().has(pool)
      ) {
        warnedNonSessionPools().add(pool);
        console.warn(
          `[world-postgres] PgBouncer reports pool_mode=${msg.parameterValue}; LISTEN/NOTIFY is unavailable in this mode, so live streams and waits will fall back to polling. Connect directly or through a session-mode pooler for low-latency notifications.`
        );
      }
    });
    // Without an `error` listener, a server-side disconnect is rethrown by
    // the EventEmitter as an uncaught exception and ends the process. Keep it
    // attached after the client is retired: `pg` can still emit while the
    // connection unwinds.
    client.on('error', () => dropped(client));
    client.on('end', () => dropped(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${channel}`);
    } catch (err) {
      await client.end().catch(() => {});
      throw err;
    }
    if (closed) {
      // `close()` ran while this client was connecting.
      await client.end().catch(() => {});
      return false;
    }
    client.on('notification', onNotification);
    current = client;
    return true;
  };

  const reconnect = async () => {
    if (closed) return;
    let subscribed: boolean;
    try {
      subscribed = await subscribe(
        pool.options.connectionTimeoutMillis ||
          LISTEN_RECONNECT_CONNECT_TIMEOUT_MS
      );
    } catch (error) {
      const code = connectionErrorCode(error);
      if (code !== lastFailureCode) {
        lastFailureCode = code;
        console.warn(
          `[world-postgres] LISTEN ${channel} reconnect failed (${code}); retrying`
        );
      }
      scheduleReconnect();
      return;
    }
    if (!subscribed) return;
    degraded = false;
    lastFailureCode = undefined;
    console.warn(`[world-postgres] LISTEN ${channel} connection restored`);
    try {
      options.onReconnect?.();
    } catch {
      // A failing callback must not take the restored subscription down.
    }
  };

  await subscribe();

  return {
    close: async () => {
      closed = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      const client = current;
      current = undefined;
      if (!client) return;
      client.removeListener('notification', onNotification);
      try {
        await client.query(`UNLISTEN ${channel}`);
      } catch {
        // Ending the connection drops its subscriptions anyway.
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
};

export type PostgresStreamer = Streamer & {
  /** Unlisten from the LISTEN subscription and release resources. */
  close(): Promise<void>;
};

export interface CreateStreamerOptions {
  /**
   * Milliseconds between fallback reads of persisted chunks while a stream has
   * live readers. Defaults to {@link STREAM_POLL_INTERVAL_MS}. Set to `0` to
   * disable fallback polling.
   */
  pollIntervalMs?: number;
}

interface StreamReaderState {
  /** Highest chunk id processed by this reader, or `''` if none yet. */
  getLastChunkId: () => string;
  /** Deliver a polled chunk directly to this initialized reader. */
  enqueue: (chunk: StreamChunkEvent) => void;
}

interface StreamPollState {
  readonly name: string;
  readonly readers: Set<StreamReaderState>;
  timer: ReturnType<typeof setTimeout> | undefined;
  inFlight: boolean;
  lastFailureCode: string | undefined;
}

/**
 * Delay before retrying an initial `LISTEN` subscription that failed at
 * streamer construction, matching `run-status.ts` and `run-events.ts`.
 */
const INITIAL_LISTEN_RETRY_BACKOFF_MS = 5_000;

export function createStreamer(
  pool: Pool,
  drizzle: Drizzle,
  options: CreateStreamerOptions = {}
): PostgresStreamer {
  const pollIntervalMs =
    options.pollIntervalMs !== undefined &&
    Number.isFinite(options.pollIntervalMs) &&
    options.pollIntervalMs >= 0
      ? options.pollIntervalMs
      : STREAM_POLL_INTERVAL_MS;
  const ulid = monotonicFactory();
  const events = new EventEmitter<{
    [key: `strm:${string}`]: [StreamChunkEvent];
  }>();
  const { streams } = Schema;
  const genChunkId = () => `chnk_${ulid()}` as const;
  // Renders drizzle `sql` for a statement sent on a checked-out client.
  const dialect = new PgDialect();
  const mutexes = new Map<string, Rc<{ drop(): void; mutex: Mutex }>>();
  // One poll loop per stream that has at least one live reader past its
  // initial query. Shared across readers of the same stream so fan-out adds
  // no extra polling queries, and queries only `id > min(lastChunkId)`.
  const streamPolls = new Map<`strm:${string}`, StreamPollState>();
  const activePolls = new Set<Promise<void>>();
  // One abort function per reader that has not yet reached a terminal state
  // (EOF, cancel, or initial-query failure). `close()` drains this set so a
  // streamer shutdown detaches every listener still registered on `events`
  // and settles readers that would otherwise wait forever: the LISTEN client
  // is gone, so no notification can ever wake them.
  const activeReaders = new Set<() => void>();
  let closed = false;
  const streamerClosedError = () =>
    new Error('Cannot read stream: the Postgres streamer has been closed');
  const getMutex = (key: string) => {
    let mutex = mutexes.get(key);
    if (!mutex) {
      mutex = new Rc({
        mutex: new Mutex(),
        drop: () => mutexes.delete(key),
      });
      mutexes.set(key, mutex);
    }
    return mutex.acquire();
  };

  // A chunk's bytes, or none once its run's data has been deleted. The
  // deletion blanks every chunk itself, and inserts are refused after it
  // (see `appendChunks`); reads check the run as well, so bytes that
  // reach the table some other way are still never served.
  //
  // A run the retention sweep deleted has no row to check, and its
  // tombstone stands for it: a chunk a producer still open wrote as the
  // sweep committed is refused too (see `appendChunks`), and this keeps any
  // that got past that unreadable as well.
  const chunkDataUnlessRunDeleted = sql<Buffer>`CASE WHEN EXISTS (
      SELECT 1 FROM ${Schema.runs} r
      WHERE r.id = ${streams.runId} AND r.expired_at IS NOT NULL
    ) OR EXISTS (
      SELECT 1 FROM ${Schema.sweptRuns} t WHERE t.run_id = ${streams.runId}
    ) THEN ''::bytea ELSE ${streams.chunkData} END`.mapWith(streams.chunkData);

  const STREAM_TOPIC = 'workflow_event_chunk';

  const minLastChunkId = (state: StreamPollState): string | undefined => {
    let min: string | undefined;
    for (const reader of state.readers) {
      const id = reader.getLastChunkId();
      if (min === undefined || id < min) {
        min = id;
      }
    }
    return min;
  };

  const scheduleStreamPoll = (
    key: `strm:${string}`,
    state: StreamPollState
  ) => {
    if (
      closed ||
      pollIntervalMs <= 0 ||
      state.timer ||
      state.inFlight ||
      state.readers.size === 0 ||
      streamPolls.get(key) !== state
    ) {
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = undefined;
      const run = pollStream(key, state);
      activePolls.add(run);
      void run.finally(() => activePolls.delete(run));
    }, pollIntervalMs);
  };

  const resetStreamPoll = (key: `strm:${string}`) => {
    const state = streamPolls.get(key);
    if (!state?.timer) return;
    clearTimeout(state.timer);
    state.timer = undefined;
    scheduleStreamPoll(key, state);
  };

  const registerLiveReader = (
    key: `strm:${string}`,
    name: string,
    reader: StreamReaderState
  ) => {
    if (closed) return;
    let state = streamPolls.get(key);
    if (!state) {
      state = {
        name,
        readers: new Set(),
        timer: undefined,
        inFlight: false,
        lastFailureCode: undefined,
      };
      streamPolls.set(key, state);
    }
    state.readers.add(reader);
    scheduleStreamPoll(key, state);
  };

  const unregisterLiveReader = (
    key: `strm:${string}`,
    reader: StreamReaderState
  ) => {
    const state = streamPolls.get(key);
    if (!state) return;
    state.readers.delete(reader);
    if (state.readers.size === 0) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      streamPolls.delete(key);
    }
  };

  const loadChunksAfter = (
    name: string,
    afterChunkId: string
  ): Promise<StreamChunkEvent[]> =>
    drizzle
      .select({
        id: streams.chunkId,
        eof: streams.eof,
        data: chunkDataUnlessRunDeleted,
      })
      .from(streams)
      .where(
        afterChunkId
          ? and(
              eq(streams.streamId, name),
              gt(streams.chunkId, afterChunkId as `chnk_${string}`)
            )
          : eq(streams.streamId, name)
      )
      .orderBy(streams.chunkId);

  const pollStream = async (key: `strm:${string}`, state: StreamPollState) => {
    if (closed || streamPolls.get(key) !== state || state.readers.size === 0) {
      return;
    }
    state.inFlight = true;
    const resource = getMutex(key);
    try {
      await resource.mutex.andThen(async () => {
        if (
          closed ||
          streamPolls.get(key) !== state ||
          state.readers.size === 0
        ) {
          return;
        }
        const afterChunkId = minLastChunkId(state);
        if (afterChunkId === undefined) return;
        const chunks = await loadChunksAfter(state.name, afterChunkId);
        if (
          closed ||
          streamPolls.get(key) !== state ||
          state.readers.size === 0
        ) {
          return;
        }
        state.lastFailureCode = undefined;
        // Deliver only to initialized readers whose cursor is at or above
        // `afterChunkId`: a concurrent reader that finishes its initial
        // `loadPersistedChunks` query while this poll is in flight can join
        // `state.readers` with a lower cursor, and delivering rows fetched
        // past a higher `afterChunkId` to it would jump over intervening
        // chunks. Those readers catch up from their own cursor on the next
        // poll tick.
        const eligible = [...state.readers].filter(
          (reader) => reader.getLastChunkId() >= afterChunkId
        );
        for (const chunk of chunks) {
          if (
            closed ||
            streamPolls.get(key) !== state ||
            state.readers.size === 0
          ) {
            break;
          }
          for (const reader of eligible) {
            if (!state.readers.has(reader)) continue;
            reader.enqueue(chunk);
          }
        }
      });
    } catch (error) {
      if (!closed && streamPolls.get(key) === state && state.readers.size > 0) {
        const code = connectionErrorCode(error);
        if (code !== state.lastFailureCode) {
          state.lastFailureCode = code;
          // Error code only: never log raw pg messages or the stream name,
          // which can carry user data.
          console.warn(
            `[world-postgres] Stream poll failed (${code}); retrying`
          );
        }
      }
    } finally {
      resource[Symbol.dispose]();
      state.inFlight = false;
      if (!closed && streamPolls.get(key) === state && state.readers.size > 0) {
        scheduleStreamPoll(key, state);
      }
    }
  };

  let listenSub: { close: () => Promise<void> } | undefined;
  let listenRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastListenFailureCode: string | undefined;
  let listenAttempt: Promise<void> | undefined;

  const onStreamNotification = async (msg: string) => {
    const parsed = StreamPublishMessage.parse(JSON.parse(msg));

    const key = `strm:${parsed.streamId}` as const;
    if (closed || parsed.rangeFollows || !events.listenerCount(key)) {
      return;
    }

    const resource = getMutex(key);
    try {
      await resource.mutex.andThen(async () => {
        if (closed || !events.listenerCount(key)) return;
        const chunks = await drizzle
          .select({
            id: streams.chunkId,
            eof: streams.eof,
            data: chunkDataUnlessRunDeleted,
          })
          .from(streams)
          .where(
            and(
              eq(streams.streamId, parsed.streamId),
              between(
                streams.chunkId,
                parsed.firstChunkId ?? parsed.chunkId,
                parsed.chunkId
              )
            )
          )
          .orderBy(streams.chunkId);
        for (const chunk of chunks) {
          if (closed || !events.listenerCount(key)) break;
          events.emit(key, chunk);
        }
        if (chunks.length > 0) {
          resetStreamPoll(key);
        }
      });
    } finally {
      resource[Symbol.dispose]();
    }
  };

  const connectListen = () => {
    if (closed || listenSub || listenAttempt) return;
    let attempt: Promise<void> | undefined;
    attempt = (async () => {
      try {
        const sub = await listenChannel(
          pool,
          STREAM_TOPIC,
          onStreamNotification,
          { onReconnect: () => replayActiveStreams() }
        );
        if (closed) {
          await sub.close().catch(() => {});
          return;
        }
        listenSub = sub;
        if (lastListenFailureCode !== undefined) {
          lastListenFailureCode = undefined;
          console.warn(
            `[world-postgres] LISTEN ${STREAM_TOPIC} connection restored`
          );
          replayActiveStreams();
        }
      } catch (error) {
        if (closed) return;
        const code = connectionErrorCode(error);
        if (code !== lastListenFailureCode) {
          lastListenFailureCode = code;
          console.warn(
            `[world-postgres] LISTEN ${STREAM_TOPIC} unavailable (${code}); stream readers will poll`
          );
        }
        if (!listenRetryTimer) {
          listenRetryTimer = setTimeout(() => {
            listenRetryTimer = undefined;
            connectListen();
          }, INITIAL_LISTEN_RETRY_BACKOFF_MS);
        }
      } finally {
        if (listenAttempt === attempt) listenAttempt = undefined;
      }
    })();
    listenAttempt = attempt;
  };

  connectListen();

  // Notifications sent while the LISTEN connection was down are lost, and a
  // reader would then miss those chunks or wait forever for a lost EOF. After
  // a reconnect, re-emit chunks past the lowest cursor among active readers
  // (or from the beginning if any reader is still mid-initial-query). Readers
  // skip chunk ids at or below the last one they delivered, so the replay
  // only surfaces what they missed.
  const replayActiveStreams = () => {
    for (const key of events.eventNames()) {
      if (events.listenerCount(key)) void replayStream(key);
    }
  };

  const replayStream = async (key: `strm:${string}`) => {
    const resource = getMutex(key);
    try {
      await resource.mutex.andThen(async () => {
        if (closed || !events.listenerCount(key)) return;
        const state = streamPolls.get(key);
        const afterChunkId =
          state && state.readers.size === events.listenerCount(key)
            ? (minLastChunkId(state) ?? '')
            : '';
        const chunks = await loadChunksAfter(
          key.slice('strm:'.length),
          afterChunkId
        );
        for (const chunk of chunks) {
          if (closed || !events.listenerCount(key)) break;
          events.emit(key, chunk);
        }
        resetStreamPoll(key);
      });
    } catch {
      // The database is likely still recovering. Retry while a reader waits;
      // the stream name is not logged since it can carry user data.
      if (closed || !events.listenerCount(key)) return;
      console.warn(
        '[world-postgres] Stream re-read after LISTEN reconnect failed; retrying'
      );
      if (pollIntervalMs <= 0 || !streamPolls.has(key)) {
        setTimeout(() => {
          if (!closed && events.listenerCount(key)) void replayStream(key);
        }, LISTEN_RECONNECT_DELAY_MS);
      }
    } finally {
      resource[Symbol.dispose]();
    }
  };

  const loadPersistedChunks = (
    name: string,
    skip = 0
  ): Promise<StreamChunkEvent[]> =>
    drizzle
      .select({
        id: streams.chunkId,
        eof: streams.eof,
        // With `skip`, the first `skip` data rows in id order come back with an
        // empty payload: exactly the rows `get()`'s `enqueue` drops for its
        // start index, which counts data rows but not EOF markers. A change to
        // how `enqueue` counts must change this filter too. `float8` so an
        // `Infinity` start index compares as a number.
        data:
          skip > 0
            ? sql<Buffer>`CASE WHEN ${streams.eof} OR count(*) FILTER (WHERE NOT ${streams.eof}) OVER (ORDER BY ${streams.chunkId} ROWS UNBOUNDED PRECEDING) > ${skip}::float8 THEN ${chunkDataUnlessRunDeleted} ELSE ''::bytea END`.mapWith(
                streams.chunkData
              )
            : chunkDataUnlessRunDeleted,
      })
      .from(streams)
      .where(and(eq(streams.streamId, name)))
      .orderBy(streams.chunkId);

  // The chunkId of the first EOF row, if any has been written. A producer
  // that retries a terminal write can append data and EOF rows after it;
  // `getChunks`/`getInfo` bound their queries by this so those rows are
  // ignored the same way `streams.get()` ignores them.
  const findFirstEofChunkId = async (
    name: string
  ): Promise<`chnk_${string}` | null> => {
    const [row] = await drizzle
      .select({ chunkId: streams.chunkId })
      .from(streams)
      .where(and(eq(streams.streamId, name), eq(streams.eof, true)))
      .orderBy(asc(streams.chunkId))
      .limit(1);
    return row?.chunkId ?? null;
  };

  // Helper to convert chunk to Buffer
  const toBuffer = (chunk: string | Uint8Array): Buffer =>
    !Buffer.isBuffer(chunk) ? Buffer.from(chunk) : chunk;

  /**
   * Appends chunks to a stream, in one transaction. Returns whether they were
   * written.
   *
   * Chunk ids order a stream: `get()`, `getChunks()` and `getInfo()` read it
   * by id, and a live reader drops a notification whose id is not above the
   * last one it delivered. So a chunk must commit, and its notification must
   * arrive, after every chunk with a lower id. Ids taken before the insert do
   * not guarantee that once two writers share a stream, whether two steps in
   * one process or writers in processes with their own id generator and
   * clock: the write that took the lower id can commit second, and a live
   * reader then skips it while `getChunks()` still returns it.
   *
   * The transaction therefore takes a lock on the stream first, which it
   * holds until it commits, and inserts only if its first id is above the
   * stream's highest id. If not, it takes ids above that one and inserts
   * again; the lock keeps the highest id from moving in between. It sends the
   * notifications in the same transaction, and Postgres delivers them when
   * the transaction commits, in commit order. Under the lock, commit order is
   * id order.
   *
   * With `skipIfRunDeleted`, nothing is inserted once the run's data has
   * been deleted (by zero retention or on demand): a step still running when
   * its run finished would otherwise write past the deletion. The insert
   * reads `expired_at` under the run's row lock (`FOR SHARE`) and holds that
   * lock until the transaction commits, whatever the run's status or
   * retention. A deletion updates the run row first (see `purgeRunUserData`),
   * and that update conflicts with the lock, so the two serialize:
   *
   * - an insert that locks first commits before the deletion can update the
   *   run, and the deletion's later statements see the committed chunks and
   *   blank them;
   * - an insert that waits on a deletion re-reads the run row once it
   *   commits (READ COMMITTED re-checks a locked row against its newest
   *   version), sees `expired_at`, and inserts nothing.
   *
   * No chunk with data can therefore commit behind a deletion, even for a
   * moment. The lock is shared, so concurrent stream writes to one run do not
   * wait on each other for it; they wait only for a transaction that updates
   * or exclusively locks the run row, and such a transaction waits for them.
   * Postgres lets a new shared locker in ahead of a waiting updater, so
   * writes that overlap without a gap keep that updater waiting. A deletion
   * never takes the stream lock, so the two locks cannot deadlock.
   *
   * Without `skipIfRunDeleted` (`close()`, whose EOF row holds no data), the
   * insert takes the same lock but ignores `expired_at`.
   *
   * The retention sweep deletes a finished run's row instead (see
   * `deleteRunBatch` in retention-sweep.ts), under the same row lock, and
   * leaves a tombstone in the same transaction. An insert that waits on it
   * finds no row once it commits, which the insert reads as a run whose
   * stream is written without one, so every write that inserted chunks for
   * a missing run, `close()` included, checks for the tombstone in a
   * statement of its own, which sees the sweep's commit, and rolls back if
   * there is one.
   *
   * `tla/StreamPurge.tla` models this interlock and the variants that break
   * it; `test/stream-deletion-race.test.ts` races it against real Postgres,
   * and `test/stream-concurrent-writers.test.ts` covers the ordering.
   */
  const appendChunks = async (
    runId: string,
    name: string,
    chunks: { data: Buffer; eof: boolean }[],
    { skipIfRunDeleted }: { skipIfRunDeleted: boolean }
  ): Promise<boolean> => {
    const client = await pool.connect();
    try {
      // One round trip: the lock key is two integers computed here, so the
      // stream name is never written into the SQL text.
      await client.query(
        `BEGIN ISOLATION LEVEL READ COMMITTED; SELECT pg_advisory_xact_lock(${STREAM_LOCK_CLASS}, ${streamLockKey(name)})`
      );
      const { inserted, runExists } = await insertUnderStreamLock(
        client,
        runId,
        name,
        chunks,
        skipIfRunDeleted
      );
      // A run with no row is either one whose stream is written without it,
      // or one the retention sweep deleted, which leaves a tombstone. Checked
      // by its own statement: the insert's read of the run may have waited
      // for the sweep, and then found no row while its snapshot predates the
      // tombstone. This one sees it.
      const written =
        inserted && !(!runExists && (await runWasSwept(client, runId)));
      // Nothing written rolls back: a swept run's chunks were inserted above.
      await client.query(written ? 'COMMIT' : 'ROLLBACK');
      if (!written) {
        // The caller's write resolves either way, so this is the only trace
        // of the dropped chunks. No stream name: it can carry user data.
        debugLog(
          `[world-postgres] dropped ${chunks.length} stream chunk(s) written after the data of run "${runId}" was deleted`
        );
      }
      return written;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  /**
   * Insert the chunks in `appendChunks`'s transaction, which holds the stream
   * lock: retry with ids above the stream's highest while it is ahead.
   * Returns whether they were inserted, and whether the run's row was there.
   */
  const insertUnderStreamLock = async (
    client: PoolClient,
    runId: string,
    name: string,
    chunks: { data: Buffer; eof: boolean }[],
    skipIfRunDeleted: boolean
  ): Promise<{ inserted: boolean; runExists: boolean }> => {
    let chunkIds = chunks.map(() => genChunkId());
    for (let attempt = 1; ; attempt++) {
      // A writer that does not take the lock (an earlier version of this
      // World) can still move the highest id between attempts. After a few
      // attempts, insert regardless rather than never.
      const checkHead = attempt <= MAX_APPEND_ATTEMPTS;
      const query = dialect.sqlToQuery(
        appendStatement(runId, name, chunks, chunkIds, {
          checkHead,
          skipIfRunDeleted,
        })
      );
      const { rows } = await client.query<{
        head: `chnk_${string}` | null;
        inserted: number;
        run_exists: boolean;
      }>(query.sql, query.params);
      const [{ head, inserted, run_exists: runExists }] = rows;
      if (inserted === 0 && checkHead && head !== null && head >= chunkIds[0]) {
        chunkIds = chunkIdsAfter(head, chunkIds.length);
        continue;
      }
      return { inserted: inserted > 0, runExists };
    }
  };

  /** Whether the retention sweep deleted run `runId` (see `wasSwept`). */
  const runWasSwept = async (client: PoolClient, runId: string) => {
    const query = dialect.sqlToQuery(
      sql`SELECT 1 FROM ${Schema.sweptRuns} WHERE run_id = ${runId}`
    );
    const { rowCount } = await client.query(query.sql, query.params);
    return (rowCount ?? 0) > 0;
  };

  /**
   * The statement `appendChunks` runs under the stream lock: insert the
   * chunks (if `checkHead`, only when the first id is above the stream's
   * highest; if `skipIfRunDeleted`, only while the run's data exists), notify
   * each inserted chunk in id order, and return the highest id it saw and how
   * many chunks it inserted.
   */
  const appendStatement = (
    runId: string,
    name: string,
    chunks: { data: Buffer; eof: boolean }[],
    chunkIds: `chnk_${string}`[],
    {
      checkHead,
      skipIfRunDeleted,
    }: { checkHead: boolean; skipIfRunDeleted: boolean }
  ) => {
    const rows = sql.join(
      chunks.map(
        (chunk, i) =>
          sql`(${chunkIds[i]}, ${name}, ${runId}, ${chunk.data}::bytea, ${chunk.eof}::boolean)`
      ),
      sql`, `
    );
    const aboveHead = checkHead
      ? sql`COALESCE(${chunkIds[0]} > (SELECT id FROM head), true)`
      : sql`true`;
    // The run's row, read under its row lock: once, for both the insert's
    // condition and whether the run was there at all. Read for every write,
    // `close()` included: a swept run takes no chunk, not even an EOF.
    const runDataExists = skipIfRunDeleted
      ? sql`NOT COALESCE((SELECT expired_at IS NOT NULL FROM run_row), false)`
      : sql`true`;
    return sql`
      WITH head AS (
        SELECT max(id) AS id FROM ${streams} WHERE stream_id = ${name}
      ),
      run_row AS (
        SELECT r.expired_at FROM ${Schema.runs} r
        WHERE r.id = ${runId}
        FOR SHARE
      ),
      ins AS (
        INSERT INTO ${streams} (id, stream_id, run_id, data, eof)
        SELECT v.id, v.stream_id, v.run_id, v.data, v.eof
        FROM (VALUES ${rows}) AS v (id, stream_id, run_id, data, eof)
        WHERE ${aboveHead} AND ${runDataExists}
        RETURNING id
      ),
      notified AS (
        SELECT pg_notify(
          ${STREAM_TOPIC},
          CASE WHEN s.id = s.last_id
            THEN json_build_object('streamId', ${name}::text, 'chunkId', s.id, 'firstChunkId', s.first_id)
            ELSE json_build_object('streamId', ${name}::text, 'chunkId', s.id, 'rangeFollows', true)
          END::text
        )
        FROM (
          SELECT id, min(id) OVER () AS first_id, max(id) OVER () AS last_id
          FROM ins ORDER BY id
        ) AS s
      )
      SELECT
        (SELECT id FROM head) AS head,
        (SELECT count(*) FROM notified)::int AS inserted,
        EXISTS (SELECT 1 FROM run_row) AS run_exists`;
  };

  /**
   * `count` increasing chunk ids above `head`: fresh ones when this process's
   * clock is already past it, otherwise `head`'s timestamp with its random
   * part incremented, as a monotonic ULID generator does within one
   * millisecond.
   */
  const chunkIdsAfter = (
    head: `chnk_${string}`,
    count: number
  ): `chnk_${string}`[] => {
    const fresh = Array.from({ length: count }, () => genChunkId());
    if (fresh[0] > head) return fresh;
    const ulid = head.slice('chnk_'.length);
    const time = ulid.slice(0, TIME_LEN);
    let random = ulid.slice(TIME_LEN);
    return Array.from({ length: count }, () => {
      random = incrementBase32(random);
      return `chnk_${time}${random}` as const;
    });
  };

  /**
   * Writes to one stream from this World run one at a time, in call order,
   * so they also commit in call order. Each write still takes the stream
   * lock, which orders it against writers in other processes.
   */
  const writeQueues = new Map<string, Promise<void>>();
  const queueStreamWrite = <T>(
    name: string,
    task: () => Promise<T>
  ): Promise<T> => {
    const previous = writeQueues.get(name) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(
      () => {},
      () => {}
    );
    writeQueues.set(name, tail);
    void tail.then(() => {
      if (writeQueues.get(name) === tail) writeQueues.delete(name);
    });
    return run;
  };

  return {
    streams: {
      async write(
        _runId: string | Promise<string>,
        name: string,
        chunk: string | Uint8Array
      ) {
        await queueStreamWrite(name, async () => {
          // Await runId if it's a promise to ensure proper flushing
          const runId = await _runId;
          await appendChunks(
            runId,
            name,
            [{ data: toBuffer(chunk), eof: false }],
            { skipIfRunDeleted: true }
          );
        });
      },

      async writeMulti(
        _runId: string | Promise<string>,
        name: string,
        chunks: (string | Uint8Array)[]
      ) {
        if (chunks.length === 0) return;
        await queueStreamWrite(name, async () => {
          // Await runId if it's a promise to ensure proper flushing
          const runId = await _runId;
          // One statement, so the group commits together and in order.
          await appendChunks(
            runId,
            name,
            chunks.map((chunk) => ({ data: toBuffer(chunk), eof: false })),
            { skipIfRunDeleted: true }
          );
        });
      },

      async close(
        _runId: string | Promise<string>,
        name: string
      ): Promise<void> {
        await queueStreamWrite(name, async () => {
          // Await runId if it's a promise to ensure proper flushing
          const runId = await _runId;
          await appendChunks(
            runId,
            name,
            [{ data: Buffer.from([]), eof: true }],
            { skipIfRunDeleted: false }
          );
        });
      },

      async getChunks(
        _runId: string,
        name: string,
        options?: GetChunksOptions
      ): Promise<StreamChunksResponse> {
        const limit = options?.limit ?? 100;

        // Decode cursor to get the last seen chunkId
        let cursorChunkId: string | null = null;
        if (options?.cursor) {
          try {
            const decoded = JSON.parse(
              Buffer.from(options.cursor, 'base64').toString('utf-8')
            );
            cursorChunkId = decoded.c;
          } catch {
            // Invalid cursor, start from beginning
          }
        }

        // A producer that retries a terminal write can append data and EOF
        // rows after the first EOF; bound the page by it so a retried write
        // does not surface as (or inflate the count of) live data.
        const firstEofChunkId = await findFirstEofChunkId(name);

        // Fetch only data rows (exclude EOF) with limit + 1 to detect hasMore.
        // Filtering EOF here avoids the edge case where an EOF row sorting
        // mid-batch (e.g. due to clock skew) silently drops data rows.
        const rows = await drizzle
          .select({
            chunkId: streams.chunkId,
            data: chunkDataUnlessRunDeleted,
          })
          .from(streams)
          .where(
            and(
              eq(streams.streamId, name),
              eq(streams.eof, false),
              ...(firstEofChunkId
                ? [lt(streams.chunkId, firstEofChunkId)]
                : []),
              ...(cursorChunkId
                ? [gt(streams.chunkId, cursorChunkId as `chnk_${string}`)]
                : [])
            )
          )
          .orderBy(asc(streams.chunkId))
          .limit(limit + 1);

        const hasMore = rows.length > limit;
        const pageRows = rows.slice(0, limit);
        const streamDone = firstEofChunkId !== null;

        // Build the cursor index: we need a running index across pages.
        // Decode the current start index from the cursor.
        let baseIndex = 0;
        if (options?.cursor) {
          try {
            const decoded = JSON.parse(
              Buffer.from(options.cursor, 'base64').toString('utf-8')
            );
            if (typeof decoded.i === 'number') {
              baseIndex = decoded.i;
            }
          } catch {
            // Invalid cursor
          }
        }

        const chunks = pageRows.map((row, i) => ({
          index: baseIndex + i,
          data: new Uint8Array(row.data),
        }));

        const nextCursor =
          hasMore && pageRows.length > 0
            ? Buffer.from(
                JSON.stringify({
                  c: pageRows[pageRows.length - 1].chunkId,
                  i: baseIndex + pageRows.length,
                })
              ).toString('base64')
            : null;

        return {
          data: chunks,
          cursor: nextCursor,
          hasMore,
          done: streamDone,
        };
      },

      async getInfo(_runId: string, name: string): Promise<StreamInfoResponse> {
        // A producer that retries a terminal write can append data and EOF
        // rows after the first EOF; bound the count by it so those rows
        // don't inflate tailIndex.
        const firstEofChunkId = await findFirstEofChunkId(name);

        // Use COUNT(*) instead of fetching all rows into memory
        const [countResult] = await drizzle
          .select({ count: sql<number>`count(*)` })
          .from(streams)
          .where(
            and(
              eq(streams.streamId, name),
              eq(streams.eof, false),
              ...(firstEofChunkId ? [lt(streams.chunkId, firstEofChunkId)] : [])
            )
          );

        const dataCount = Number(countResult?.count ?? 0);

        return {
          tailIndex: dataCount - 1,
          done: firstEofChunkId !== null,
        };
      },

      async get(
        _runId: string,
        name: string,
        startIndex?: number
      ): Promise<ReadableStream<Uint8Array>> {
        if (closed) {
          throw streamerClosedError();
        }

        const cleanups: (() => void)[] = [];
        let cleanedUp = false;
        // Idempotent: reachable from EOF, cancel(), initial-query failure,
        // and streamer close(), and more than one of those can fire for the
        // same reader (e.g. cancel() while the initial query is in flight).
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          activeReaders.delete(abort);
          cleanups.forEach((fn) => void fn());
        };
        // `start()` runs synchronously inside the ReadableStream constructor
        // up to its first `await`, so `controller` is assigned before `get()`
        // returns and before `abort` can be invoked from `close()`.
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const abort = () => {
          cleanup();
          controller.error(streamerClosedError());
        };
        activeReaders.add(abort);

        return new ReadableStream<Uint8Array>({
          async start(ctrl) {
            controller = ctrl;
            // an empty string is always < than any string,
            // so `'' < ulid()` and `ulid() < ulid()` (maintaining order)
            let lastChunkId = '';
            let offset = startIndex ?? 0;
            let buffer = [] as StreamChunkEvent[] | null;

            function enqueue(msg: {
              id: string;
              data: Uint8Array;
              eof: boolean;
            }) {
              if (cleanedUp) {
                // The reader was cancelled or the streamer closed while the
                // initial query was in flight; the controller is no longer
                // writable. Also true once the first EOF has been delivered
                // (cleanup() runs below): a producer that retries a
                // terminal write (lost ACK, overlapping attempts) can append
                // data and EOF rows after it, and enqueuing those on the
                // already-closed controller would throw out of `start()`,
                // discarding every chunk still queued.
                return;
              }

              if (lastChunkId >= msg.id) {
                // already sent or out of order
                return;
              }
              lastChunkId = msg.id;

              // The EOF marker is not a data chunk (`getInfo`'s tailIndex
              // excludes it), so it never counts toward `offset`: a start
              // index at or past the data count must still close the
              // stream rather than consume the marker and then hang, or
              // surface rows written after it.
              if (offset > 0 && !msg.eof) {
                offset--;
                return;
              }

              if (msg.data.byteLength) {
                controller.enqueue(new Uint8Array(msg.data));
              }
              if (msg.eof) {
                cleanup();
                controller.close();
              }
            }

            function onData(data: StreamChunkEvent) {
              if (buffer) {
                buffer.push(data);
                return;
              }
              enqueue(data);
            }
            events.on(`strm:${name}`, onData);
            cleanups.push(() => {
              events.off(`strm:${name}`, onData);
            });

            // A rejection here fails the stream; detach the listener that was
            // registered above so a failing stream does not leak on each read.
            const chunks = await loadPersistedChunks(name, offset).catch(
              (err) => {
                cleanup();
                throw err;
              }
            );

            // Resolve negative offset relative to the data chunk count: the
            // rows before the first EOF marker. Rows after it (a retried
            // terminal write) are ignored by `enqueue`, so they must not
            // count here either.
            if (typeof offset === 'number' && offset < 0) {
              const firstEof = chunks.findIndex((chunk) => chunk.eof);
              const dataCount = firstEof === -1 ? chunks.length : firstEof;
              offset = Math.max(0, dataCount + offset);
            }

            for (const chunk of [...chunks, ...(buffer ?? [])]) {
              enqueue(chunk);
            }
            buffer = null;

            if (!cleanedUp) {
              const key = `strm:${name}` as const;
              const readerState: StreamReaderState = {
                getLastChunkId: () => lastChunkId,
                enqueue,
              };
              registerLiveReader(key, name, readerState);
              cleanups.push(() => {
                unregisterLiveReader(key, readerState);
              });
            }
          },
          cancel() {
            cleanup();
          },
        });
      },

      async list(runId: string): Promise<string[]> {
        // Query distinct stream IDs associated with the runId
        const results = await drizzle
          .selectDistinct({ streamId: streams.streamId })
          .from(streams)
          .where(eq(streams.runId, runId));

        return results.map((r) => r.streamId);
      },
    },

    async close() {
      closed = true;
      clearTimeout(listenRetryTimer);
      listenRetryTimer = undefined;
      for (const abort of [...activeReaders]) {
        abort();
      }
      for (const state of streamPolls.values()) {
        if (state.timer) clearTimeout(state.timer);
      }
      streamPolls.clear();
      await Promise.allSettled([...activePolls]);
      await listenAttempt;
      const sub = listenSub;
      listenSub = undefined;
      if (sub) await sub.close();
    },
  };
}
