import { Client, type ClientConfig, type Pool } from 'pg';
import { cloneClientConfig, connectionErrorCode, Mutex } from './util.js';

/**
 * Delay between attempts to re-establish a `LISTEN` connection after it
 * dropped (database restart, failover, `pg_terminate_backend`).
 */
export const LISTEN_RECONNECT_DELAY_MS = 1_000;

/**
 * Upper bound on a single reconnect attempt when the pool sets no
 * `connectionTimeoutMillis`. `pg` defaults to no timeout, so a connect into a
 * network partition would otherwise stall the reconnect loop indefinitely.
 */
const LISTEN_RECONNECT_CONNECT_TIMEOUT_MS = 10_000;

export type ListenConnectionSource =
  | { connectionString: string }
  | { pool: Pool };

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

export interface ListenSubscription {
  close: () => Promise<void>;
}

export interface SharedListener {
  /**
   * Subscribe to a PostgreSQL `NOTIFY` channel on the shared dedicated client.
   * `channel` must be a trusted identifier.
   *
   * Opens the underlying connection lazily on the first subscription and
   * multiplexes all channels onto that single client. A failure to connect or
   * issue `LISTEN` rejects. Once connected, a dropped connection is replaced
   * every {@link LISTEN_RECONNECT_DELAY_MS} and every active channel is
   * re-subscribed automatically.
   */
  subscribe(
    channel: string,
    onPayload: (payload: string) => Promise<void> | void,
    options?: ListenChannelOptions
  ): Promise<ListenSubscription>;
  /** Unlisten from every channel, stop reconnecting, and close the client. */
  close(): Promise<void>;
}

interface Subscriber {
  readonly onPayload: (payload: string) => Promise<void> | void;
  readonly onReconnect?: () => void;
  readonly onDisconnect?: () => void;
  closed: boolean;
}

/**
 * Multiplexes PostgreSQL `LISTEN`/`NOTIFY` channels onto one dedicated
 * `pg.Client` opened lazily on the first subscription.
 *
 * Sharing one connection across streams, run-status waits, live event feeds,
 * and invocation notifications keeps a process's direct-connection footprint
 * to a single session—important on hosted Postgres platforms (Neon, Supabase,
 * PlanetScale) whose direct endpoints have tighter connection limits than
 * their transaction poolers.
 */
export function createSharedListener(
  source: ListenConnectionSource
): SharedListener {
  let closed = false;
  let current: Client | undefined;
  let connecting: Promise<Client> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // Set while a previously established connection is down, so the drop and
  // the recovery each log once per outage rather than once per attempt.
  let degraded = false;
  // The code of the last failed reconnect attempt this outage. A failure is
  // logged when its code differs from the previous one, so an outage that
  // keeps failing the same way (a wrong password: `28P01`) logs it once.
  let lastFailureCode: string | undefined;

  const channels = new Map<string, Set<Subscriber>>();
  const listeningChannels = new Set<string>();
  const commandMutex = new Mutex();

  const buildClientConfig = (
    connectionTimeoutMillis?: number
  ): ClientConfig => {
    const overrides: Partial<ClientConfig> | undefined = connectionTimeoutMillis
      ? { connectionTimeoutMillis }
      : undefined;
    if ('connectionString' in source) {
      return {
        connectionString: source.connectionString,
        ...overrides,
      };
    }
    return cloneClientConfig(source.pool.options, overrides);
  };

  const reconnectTimeoutMs = () =>
    ('pool' in source && source.pool.options.connectionTimeoutMillis) ||
    LISTEN_RECONNECT_CONNECT_TIMEOUT_MS;

  const channelLabel = () => {
    const names = [...channels.keys()];
    return names.length === 1 ? names[0] : names.join(', ') || 'shared';
  };

  const onNotification = (msg: {
    channel?: string | undefined;
    payload?: string | undefined;
  }) => {
    const targetChannel =
      msg.channel ??
      (channels.size === 1 ? [...channels.keys()][0] : undefined);
    if (!targetChannel) return;
    const subs = channels.get(targetChannel);
    if (!subs) return;
    const payload = msg.payload ?? '';
    for (const sub of [...subs]) {
      if (sub.closed) continue;
      Promise.resolve(sub.onPayload(payload)).catch(() => {});
    }
  };

  const notifySubscribers = (kind: 'onDisconnect' | 'onReconnect') => {
    for (const subs of [...channels.values()]) {
      for (const sub of [...subs]) {
        if (sub.closed) continue;
        try {
          sub[kind]?.();
        } catch {
          // A failing callback must not break the shared listener.
        }
      }
    }
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer || channels.size === 0) return;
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
    listeningChannels.clear();
    client.removeListener('notification', onNotification);
    void client.end().catch(() => {});
    if (closed || channels.size === 0) return;
    if (!degraded) {
      degraded = true;
      console.warn(
        `[world-postgres] LISTEN ${channelLabel()} connection lost; reconnecting`
      );
      notifySubscribers('onDisconnect');
    }
    scheduleReconnect();
  };

  const connectClient = async (
    connectionTimeoutMillis?: number,
    initialChannels: string[] = []
  ): Promise<Client | undefined> => {
    const client = new Client(buildClientConfig(connectionTimeoutMillis));
    // Without an `error` listener, a server-side disconnect is rethrown by
    // the EventEmitter as an uncaught exception and ends the process. Keep it
    // attached after the client is retired: `pg` can still emit while the
    // connection unwinds.
    client.on('error', () => dropped(client));
    client.on('end', () => dropped(client));
    try {
      await client.connect();
      for (const channel of initialChannels) {
        await client.query(`LISTEN ${channel}`);
      }
    } catch (err) {
      await client.end().catch(() => {});
      throw err;
    }
    if (closed) {
      // `close()` ran while this client was connecting.
      await client.end().catch(() => {});
      return undefined;
    }
    client.on('notification', onNotification);
    current = client;
    for (const channel of initialChannels) {
      listeningChannels.add(channel);
    }
    return client;
  };

  const ensureClient = async (): Promise<Client> => {
    if (current) return current;
    if (connecting) return connecting;
    const opening = (async () => {
      const client = await connectClient();
      if (!client) {
        throw new Error('Cannot subscribe: listener has been closed');
      }
      return client;
    })();
    connecting = opening;
    try {
      return await opening;
    } finally {
      if (connecting === opening) connecting = undefined;
    }
  };

  const resetIdleState = () => {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    degraded = false;
    lastFailureCode = undefined;
  };

  const reconnect = async () => {
    if (closed || channels.size === 0) {
      resetIdleState();
      return;
    }
    const activeChannels = [...channels.keys()];
    let client: Client | undefined;
    try {
      client = await connectClient(reconnectTimeoutMs(), activeChannels);
    } catch (error) {
      const code = connectionErrorCode(error);
      if (code !== lastFailureCode) {
        lastFailureCode = code;
        console.warn(
          `[world-postgres] LISTEN ${channelLabel()} reconnect failed (${code}); retrying`
        );
      }
      scheduleReconnect();
      return;
    }
    if (!client) return;
    if (channels.size === 0) {
      // Last subscriber left while we were reconnecting.
      current = undefined;
      listeningChannels.clear();
      client.removeListener('notification', onNotification);
      await client.end().catch(() => {});
      degraded = false;
      lastFailureCode = undefined;
      return;
    }
    degraded = false;
    lastFailureCode = undefined;
    console.warn(
      `[world-postgres] LISTEN ${channelLabel()} connection restored`
    );
    notifySubscribers('onReconnect');
  };

  const unsubscribe = async (channel: string, sub: Subscriber) => {
    if (sub.closed) return;
    sub.closed = true;
    await commandMutex.andThen(async () => {
      const subs = channels.get(channel);
      if (subs) {
        subs.delete(sub);
        if (subs.size === 0) {
          channels.delete(channel);
          if (current && listeningChannels.has(channel)) {
            listeningChannels.delete(channel);
            try {
              await current.query(`UNLISTEN ${channel}`);
            } catch {
              // Ending the connection or a later drop clears it anyway.
            }
          }
        }
      }
      if (channels.size === 0) {
        resetIdleState();
        const client = current;
        current = undefined;
        listeningChannels.clear();
        if (client) {
          client.removeListener('notification', onNotification);
          await client.end().catch(() => {});
        }
      }
    });
  };

  return {
    async subscribe(channel, onPayload, options = {}) {
      if (closed) {
        throw new Error('Cannot subscribe: listener has been closed');
      }
      if (degraded) {
        throw new Error(
          `LISTEN ${channel} unavailable: connection is reconnecting`
        );
      }

      const client = await ensureClient();
      const sub: Subscriber = {
        onPayload,
        onReconnect: options.onReconnect,
        onDisconnect: options.onDisconnect,
        closed: false,
      };

      await commandMutex.andThen(async () => {
        if (closed || current !== client) {
          throw new Error(`LISTEN ${channel} aborted`);
        }
        let subs = channels.get(channel);
        if (!subs) {
          subs = new Set();
          channels.set(channel, subs);
        }
        subs.add(sub);
        if (!listeningChannels.has(channel)) {
          try {
            await client.query(`LISTEN ${channel}`);
            listeningChannels.add(channel);
          } catch (err) {
            subs.delete(sub);
            if (subs.size === 0) channels.delete(channel);
            if (channels.size === 0) {
              // If the connection dropped while this first LISTEN was in
              // flight, `dropped()` marked `degraded = true` and scheduled a
              // reconnect. Clear that state now that no subscribers remain,
              // so later `subscribe()` calls aren't stuck failing forever.
              resetIdleState();
              if (current === client) {
                current = undefined;
                listeningChannels.clear();
                client.removeListener('notification', onNotification);
                await client.end().catch(() => {});
              }
            }
            throw err;
          }
        }
      });

      return {
        close: () => unsubscribe(channel, sub),
      };
    },

    async close() {
      closed = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      for (const subs of channels.values()) {
        for (const sub of subs) sub.closed = true;
      }
      channels.clear();
      listeningChannels.clear();
      await connecting?.catch(() => undefined);
      const client = current;
      current = undefined;
      if (!client) return;
      client.removeListener('notification', onNotification);
      try {
        await client.query('UNLISTEN *');
      } catch {
        // Ending the connection drops its subscriptions anyway.
      } finally {
        await client.end().catch(() => {});
      }
    },
  };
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
): Promise<ListenSubscription> => {
  const listener = createSharedListener({ pool });
  try {
    return await listener.subscribe(channel, onPayload, options);
  } catch (err) {
    await listener.close();
    throw err;
  }
};
