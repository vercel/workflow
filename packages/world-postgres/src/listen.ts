import { Client, type ClientConfig, type Pool } from 'pg';
import { cloneClientConfig, connectionErrorCode, Mutex } from './util.js';

/**
 * Delay between attempts to re-establish a `LISTEN` connection after it
 * dropped (database restart, failover, `pg_terminate_backend`).
 */
export const LISTEN_RECONNECT_DELAY_MS = 1_000;

/**
 * Upper bound on a single `LISTEN` connect attempt when the pool sets no
 * `connectionTimeoutMillis`. `pg` defaults to no timeout, so connecting into a
 * network partition or firewalled direct endpoint would otherwise hang
 * indefinitely.
 */
const LISTEN_CONNECT_TIMEOUT_MS = 10_000;

/** `pg.Pool` keeps the client class it connects with, which typings omit. */
type PoolWithClient = Pool & {
  Client?: new (config: ClientConfig) => Client;
};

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
  ready: boolean;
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
  let closing: Promise<void> | undefined;
  let current: Client | undefined;
  let connecting: Promise<Client> | undefined;
  let reconnecting: Promise<void> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // Incremented whenever idle state is reset or the listener closes, so an
  // older in-flight connect/reconnect can never overwrite a newer client.
  let generation = 0;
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

  const clientClass = (): (new (config: ClientConfig) => Client) =>
    ('pool' in source && (source.pool as PoolWithClient).Client) || Client;

  const connectTimeoutMs = () =>
    ('pool' in source && source.pool.options.connectionTimeoutMillis) ||
    LISTEN_CONNECT_TIMEOUT_MS;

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

  const hasReadySubscribers = (): boolean => {
    for (const subs of channels.values()) {
      for (const sub of subs) {
        if (sub.ready && !sub.closed) return true;
      }
    }
    return false;
  };

  const readyChannelNames = (): string[] => {
    const names: string[] = [];
    for (const [name, subs] of channels) {
      for (const sub of subs) {
        if (sub.ready && !sub.closed) {
          names.push(name);
          break;
        }
      }
    }
    return names;
  };

  const channelLabel = () => {
    const names = readyChannelNames();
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
      try {
        Promise.resolve(sub.onPayload(payload)).catch(() => {});
      } catch {
        // A synchronous throw must not crash the process or starve other subscribers.
      }
    }
  };

  const notifySubscribers = (kind: 'onDisconnect' | 'onReconnect') => {
    for (const subs of [...channels.values()]) {
      for (const sub of [...subs]) {
        if (!sub.ready || sub.closed) continue;
        try {
          sub[kind]?.();
        } catch {
          // A failing callback must not break the shared listener.
        }
      }
    }
  };

  const resetIdleState = () => {
    generation++;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    degraded = false;
    lastFailureCode = undefined;
  };

  const retireClient = (client: Client) => {
    if (current === client) {
      current = undefined;
      listeningChannels.clear();
    }
    client.removeListener('notification', onNotification);
    return client.end().catch(() => {});
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer || !hasReadySubscribers()) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void runReconnect();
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
    if (closed || !hasReadySubscribers()) return;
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
    expectedGen: number,
    connectionTimeoutMillis: number,
    initialChannels: string[] = []
  ): Promise<Client | undefined> => {
    const ClientCtor = clientClass();
    const client = new ClientCtor(buildClientConfig(connectionTimeoutMillis));
    let clientDropped = false;
    const onDrop = () => {
      clientDropped = true;
      dropped(client);
    };
    // Without an `error` listener, a server-side disconnect is rethrown by
    // the EventEmitter as an uncaught exception and ends the process. Keep it
    // attached after the client is retired: `pg` can still emit while the
    // connection unwinds.
    client.on('error', onDrop);
    client.on('end', onDrop);
    try {
      await client.connect();
      if (clientDropped) {
        throw new Error('LISTEN connection dropped during connect');
      }
      for (const channel of initialChannels) {
        await client.query(`LISTEN ${channel}`);
        if (clientDropped) {
          throw new Error(`LISTEN ${channel} dropped during setup`);
        }
      }
    } catch (err) {
      await client.end().catch(() => {});
      throw err;
    }
    if (closed || expectedGen !== generation || current !== undefined) {
      // `close()`, idle reset, or a newer client superseded this attempt.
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
    if (reconnecting) {
      await reconnecting;
    }
    if (closed) {
      throw new Error('Cannot subscribe: listener has been closed');
    }
    if (degraded) {
      throw new Error('LISTEN unavailable: connection is reconnecting');
    }
    if (current) return current;
    if (connecting) return connecting;
    const expectedGen = generation;
    let opening: Promise<Client> | undefined;
    opening = (async () => {
      const client = await connectClient(expectedGen, connectTimeoutMs());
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

  const runReconnect = () => {
    if (reconnecting) return reconnecting;
    let attempt: Promise<void> | undefined;
    attempt = (async () => {
      try {
        await reconnect();
      } finally {
        if (reconnecting === attempt) reconnecting = undefined;
      }
    })();
    reconnecting = attempt;
    return attempt;
  };

  const reconnect = async () => {
    if (closed || !hasReadySubscribers()) {
      resetIdleState();
      return;
    }
    const expectedGen = generation;
    const activeChannels = readyChannelNames();
    let client: Client | undefined;
    try {
      client = await connectClient(
        expectedGen,
        connectTimeoutMs(),
        activeChannels
      );
    } catch (error) {
      if (closed || !hasReadySubscribers() || expectedGen !== generation) {
        if (!hasReadySubscribers()) resetIdleState();
        return;
      }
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

    // Reconcile any channels that unsubscribed while `connectClient` was in
    // flight, under `commandMutex` so it serializes with `unsubscribe`.
    const stillActive = await commandMutex.andThen(async () => {
      if (closed || current !== client) return false;
      if (!hasReadySubscribers()) {
        resetIdleState();
        await retireClient(client);
        return false;
      }
      for (const ch of [...listeningChannels]) {
        if (!channels.has(ch)) {
          listeningChannels.delete(ch);
          await client.query(`UNLISTEN ${ch}`).catch(() => {});
        }
      }
      return current === client && !closed;
    });
    // `await commandMutex.andThen(...)` yields across a microtask boundary, so
    // `client` can drop or `close()` can run after the callback returned true.
    // Re-check synchronously before clearing `degraded` and firing `onReconnect`.
    if (!stillActive || closed || current !== client) return;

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
          // Skip `UNLISTEN` when no channels remain at all: closing the socket
          // below drops every subscription and immediately frees `current` so
          // a concurrent `subscribe()` opens a fresh client instead of racing.
          if (channels.size > 0 && current && listeningChannels.has(channel)) {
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
        if (client) {
          await retireClient(client);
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

      const sub: Subscriber = {
        onPayload,
        onReconnect: options.onReconnect,
        onDisconnect: options.onDisconnect,
        ready: false,
        closed: false,
      };

      // Retry once if a concurrent last-unsubscribe retired `client` right
      // before we entered `commandMutex`.
      for (let attempt = 0; ; attempt++) {
        const client = await ensureClient();
        const registered = await commandMutex.andThen(async () => {
          if (closed) {
            throw new Error(`LISTEN ${channel} aborted`);
          }
          if (current !== client) {
            if (!degraded && attempt === 0) return false;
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
            } catch (err) {
              subs.delete(sub);
              if (subs.size === 0) channels.delete(channel);
              if (channels.size === 0) {
                resetIdleState();
                if (current === client) {
                  await retireClient(client);
                }
              }
              throw err;
            }
            if (closed || current !== client) {
              subs.delete(sub);
              if (subs.size === 0) channels.delete(channel);
              if (channels.size === 0) resetIdleState();
              throw new Error(`LISTEN ${channel} aborted`);
            }
            listeningChannels.add(channel);
          }
          sub.ready = true;
          return true;
        });
        if (registered) break;
      }

      return {
        close: () => unsubscribe(channel, sub),
      };
    },

    close() {
      if (closing) return closing;
      closing = (async () => {
        closed = true;
        resetIdleState();
        for (const subs of channels.values()) {
          for (const sub of subs) sub.closed = true;
        }
        channels.clear();
        listeningChannels.clear();
        await connecting?.catch(() => undefined);
        await reconnecting?.catch(() => undefined);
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
      })();
      return closing;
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
    await listener.subscribe(channel, onPayload, options);
  } catch (err) {
    await listener.close();
    throw err;
  }
  return {
    close: () => listener.close(),
  };
};
