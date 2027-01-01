import { createHash } from 'node:crypto';
import { Client, type Pool } from 'pg';
import type { ListenSubscription, SharedListener } from './listen.js';
import { cloneClientConfig, connectionErrorCode } from './util.js';

export const INVOCATION_INPUT_TOPIC = 'workflow_invocation_input';
export const INVOCATION_RESULT_TOPIC = 'workflow_invocation_result';
export const INVOCATION_FALLBACK_MS = 1_000;
const RECONNECT_BACKOFF_MS = 1_000;

type Topic = typeof INVOCATION_INPUT_TOPIC | typeof INVOCATION_RESULT_TOPIC;

/** Hash identifiers for notifications. Payloads and results remain in the table. */
export function invocationNotificationKey(...ids: string[]): string {
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

export interface InvocationWatch {
  readonly revision: number;
  wait(since: number, timeoutMs: number, signal: AbortSignal): Promise<void>;
  dispose(): void;
}

/**
 * Share one on-demand LISTEN connection among input readers and response waiters.
 * Notify readers when rows may have changed; readers must query the table.
 * After subscribing or reconnecting, notify all readers to cover earlier writes.
 *
 * When a process-wide {@link SharedListener} is provided, invocation topics are
 * multiplexed onto that shared connection instead of opening another client.
 */
export function createInvocationNotifications(
  pool: Pool,
  sharedListener?: SharedListener
) {
  const watches = new Map<string, Set<() => void>>();
  let client: Client | undefined;
  let sharedSubscriptions: ListenSubscription[] | undefined;
  let connecting: Promise<void> | undefined;
  let retryAfter = 0;
  let closed = false;
  let degraded = false;
  const ending = new Set<Promise<void>>();

  const endConnection = (connection: Client) => {
    const promise = connection.end().catch(() => {});
    ending.add(promise);
    void promise.then(() => ending.delete(promise));
    return promise;
  };

  const wakeAll = () => {
    for (const callbacks of watches.values()) {
      for (const callback of callbacks) callback();
    }
  };

  const disconnected = (connection: Client, reason: string) => {
    // An old connection's delayed end/error must not retire its replacement.
    if (client !== connection) return;
    client = undefined;
    retryAfter = Date.now() + RECONNECT_BACKOFF_MS;
    if (!closed && !degraded) {
      degraded = true;
      // State transitions and error codes only, never a raw pg error message
      // or the connection options.
      console.warn(
        `[world-postgres] Invocation notifications unavailable (${reason}); using fallback reads`
      );
    }
    wakeAll();
    // Keep the error observer installed through shutdown: pg may emit another
    // error while an in-flight connect/LISTEN is unwinding.
    void endConnection(connection);
  };

  const notifyTopic = (channel: string, payload: string) => {
    for (const notify of watches.get(`${channel}:${payload}`) ?? []) {
      notify();
    }
  };

  const ensureListening = () => {
    if (sharedListener) {
      if (
        closed ||
        sharedSubscriptions ||
        connecting ||
        Date.now() < retryAfter
      )
        return;
      connecting = (async () => {
        try {
          const listenOpts = {
            onDisconnect: () => {
              wakeAll();
            },
            onReconnect: () => {
              wakeAll();
            },
          };
          // Attach lifecycle hooks to one of the two channels only: both share
          // the same underlying connection, so attaching to both would call
          // `wakeAll()` twice per disconnect or reconnect.
          const inputSub = await sharedListener.subscribe(
            INVOCATION_INPUT_TOPIC,
            (payload) => notifyTopic(INVOCATION_INPUT_TOPIC, payload),
            listenOpts
          );
          let resultSub: ListenSubscription;
          try {
            resultSub = await sharedListener.subscribe(
              INVOCATION_RESULT_TOPIC,
              (payload) => notifyTopic(INVOCATION_RESULT_TOPIC, payload)
            );
          } catch (error) {
            await inputSub.close().catch(() => {});
            throw error;
          }
          if (closed) {
            await Promise.all([
              inputSub.close().catch(() => {}),
              resultSub.close().catch(() => {}),
            ]);
            return;
          }
          sharedSubscriptions = [inputSub, resultSub];
          if (degraded) {
            degraded = false;
            console.warn('[world-postgres] Invocation notifications restored');
          }
          wakeAll();
        } catch (error) {
          retryAfter = Date.now() + RECONNECT_BACKOFF_MS;
          if (!closed && !degraded) {
            degraded = true;
            console.warn(
              `[world-postgres] Invocation notifications unavailable (subscription failed: ${connectionErrorCode(error)}); using fallback reads`
            );
          }
          wakeAll();
        } finally {
          connecting = undefined;
        }
      })();
      return;
    }

    if (closed || client || connecting || Date.now() < retryAfter) return;
    const connection = new Client(
      cloneClientConfig(pool.options, {
        application_name: `${pool.options.application_name ?? 'workflow'}:invocations`,
        connectionTimeoutMillis: pool.options.connectionTimeoutMillis || 1_000,
        query_timeout: pool.options.query_timeout || 1_000,
      })
    );
    client = connection;
    connection.on('error', () => disconnected(connection, 'connection error'));
    connection.on('end', () => disconnected(connection, 'connection ended'));
    connection.on('notification', (notification) => {
      if (closed || client !== connection) return;
      notifyTopic(notification.channel, notification.payload ?? '');
    });
    connecting = (async () => {
      try {
        await connection.connect();
        if (closed || client !== connection) return;
        // Fixed, trusted channel names. Attach observers before LISTEN.
        await connection.query(
          `LISTEN ${INVOCATION_INPUT_TOPIC}; LISTEN ${INVOCATION_RESULT_TOPIC}`
        );
        if (!closed && client === connection) {
          if (degraded) {
            degraded = false;
            console.warn('[world-postgres] Invocation notifications restored');
          }
          wakeAll();
        }
      } catch (error) {
        disconnected(
          connection,
          `subscription failed: ${connectionErrorCode(error)}`
        );
      } finally {
        connecting = undefined;
      }
    })();
  };

  return {
    watch(topic: Topic, key: string): InvocationWatch {
      let revision = 0;
      let disposed = false;
      const waiters = new Set<() => void>();
      const notify = () => {
        revision++;
        for (const finish of waiters) finish();
      };
      const address = `${topic}:${key}`;
      const callbacks = watches.get(address) ?? new Set<() => void>();
      callbacks.add(notify);
      if (!closed) watches.set(address, callbacks);
      ensureListening();

      return {
        get revision() {
          return revision;
        },
        async wait(since, timeoutMs, signal) {
          signal.throwIfAborted();
          ensureListening();
          if (closed || disposed || revision !== since || timeoutMs <= 0)
            return;
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              waiters.delete(finish);
              signal.removeEventListener('abort', finish);
              resolve();
            };
            const timer = setTimeout(finish, timeoutMs);
            waiters.add(finish);
            signal.addEventListener('abort', finish, { once: true });
          });
          signal.throwIfAborted();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          callbacks.delete(notify);
          if (callbacks.size === 0) watches.delete(address);
          notify();
        },
      };
    },
    async close() {
      closed = true;
      wakeAll();
      watches.clear();
      const subs = sharedSubscriptions;
      sharedSubscriptions = undefined;
      if (subs) {
        await Promise.all(subs.map((sub) => sub.close().catch(() => {})));
      }
      const connection = client;
      client = undefined;
      if (connection) await endConnection(connection);
      await connecting;
      await Promise.all(ending);
    },
  };
}
