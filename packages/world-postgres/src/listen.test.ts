import { Client, type Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInvocationNotifications,
  INVOCATION_INPUT_TOPIC,
  INVOCATION_RESULT_TOPIC,
} from './invocation-notifications.js';
import {
  createSharedListener,
  LISTEN_RECONNECT_DELAY_MS,
  listenChannel,
} from './listen.js';

vi.mock('pg', () => ({
  Client: vi.fn(),
  Pool: vi.fn(),
}));

type FakeClient = {
  connect: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  emit: (event: string, ...args: unknown[]) => void;
};

function makeFakeClient(
  overrides: {
    connect?: () => Promise<void>;
    query?: (sql: string) => Promise<void>;
  } = {}
): FakeClient {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    connect: vi.fn(overrides.connect ?? (async () => {})),
    query: vi.fn(overrides.query ?? (async () => {})),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(fn);
    }),
    end: vi.fn(async () => {}),
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
  };
}

describe('createSharedListener', () => {
  afterEach(() => {
    vi.mocked(Client).mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('multiplexes multiple channels onto one client and routes payloads by channel', async () => {
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient();
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });

    // Lazy: no client until the first subscription.
    expect(Client).not.toHaveBeenCalled();

    const receivedA: string[] = [];
    const receivedB: string[] = [];
    const subA = await listener.subscribe('chan_a', async (p) => {
      receivedA.push(p);
    });
    const subB = await listener.subscribe('chan_b', async (p) => {
      receivedB.push(p);
    });

    expect(Client).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Client).mock.calls[0][0]).toEqual({
      connectionString: 'postgres://direct.example.com:5432/db',
      connectionTimeoutMillis: 10_000,
    });
    expect(clients[0].query).toHaveBeenCalledWith('LISTEN chan_a');
    expect(clients[0].query).toHaveBeenCalledWith('LISTEN chan_b');

    clients[0].emit('notification', { channel: 'chan_a', payload: 'p1' });
    clients[0].emit('notification', { channel: 'chan_b', payload: 'p2' });
    await Promise.resolve();

    expect(receivedA).toEqual(['p1']);
    expect(receivedB).toEqual(['p2']);

    // Unsubscribing one channel runs UNLISTEN for it and keeps the client open.
    await subA.close();
    expect(clients[0].query).toHaveBeenCalledWith('UNLISTEN chan_a');
    expect(clients[0].end).not.toHaveBeenCalled();

    // Unsubscribing the last channel closes the client directly (ending the
    // socket drops remaining LISTEN registrations).
    await subB.close();
    expect(clients[0].end).toHaveBeenCalledTimes(1);

    await listener.close();
  });

  it('reconnects once and re-subscribes every active channel after a drop', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient();
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });

    const onDisconnectA = vi.fn();
    const onReconnectA = vi.fn();
    const onDisconnectB = vi.fn();
    const onReconnectB = vi.fn();
    const payloads: string[] = [];

    await listener.subscribe(
      'chan_a',
      async (p) => {
        payloads.push(`a:${p}`);
      },
      { onDisconnect: onDisconnectA, onReconnect: onReconnectA }
    );
    await listener.subscribe(
      'chan_b',
      async (p) => {
        payloads.push(`b:${p}`);
      },
      { onDisconnect: onDisconnectB, onReconnect: onReconnectB }
    );

    // Drop the shared connection.
    clients[0].emit('error', new Error('terminated'));
    expect(onDisconnectA).toHaveBeenCalledTimes(1);
    expect(onDisconnectB).toHaveBeenCalledTimes(1);

    // New subscribe attempts during reconnect reject fast.
    await expect(listener.subscribe('chan_c', async () => {})).rejects.toThrow(
      'reconnecting'
    );

    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);

    expect(clients).toHaveLength(2);
    expect(clients[1].query).toHaveBeenCalledWith('LISTEN chan_a');
    expect(clients[1].query).toHaveBeenCalledWith('LISTEN chan_b');
    expect(onReconnectA).toHaveBeenCalledTimes(1);
    expect(onReconnectB).toHaveBeenCalledTimes(1);

    clients[1].emit('notification', { channel: 'chan_b', payload: 'after' });
    await Promise.resolve();
    expect(payloads).toEqual(['b:after']);

    await listener.close();
    expect(clients[1].query).toHaveBeenCalledWith('UNLISTEN *');
    expect(clients[1].end).toHaveBeenCalledTimes(1);
  });

  it('rejects cleanly on initial connect failure without starting a reconnect loop', async () => {
    vi.useFakeTimers();
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return makeFakeClient({
            connect: async () => {
              throw new Error('connect refused');
            },
          }) as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://down:5432/db',
    });

    await expect(listener.subscribe('chan_a', async () => {})).rejects.toThrow(
      'connect refused'
    );

    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS * 5);
    expect(Client).toHaveBeenCalledTimes(1);

    await listener.close();
  });

  it('clears degraded state if the connection drops while the first LISTEN is in flight', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempt = 0;
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const currentAttempt = ++attempt;
          const fake = makeFakeClient({
            query: async () => {
              if (currentAttempt === 1) {
                // Simulate server dropping the connection while the first
                // LISTEN is still in flight.
                fake.emit('error', new Error('connection terminated'));
                throw new Error('connection terminated');
              }
            },
          });
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });

    await expect(listener.subscribe('chan_a', async () => {})).rejects.toThrow(
      'connection terminated'
    );

    // No dangling reconnect loop when no subscribers remain.
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS * 3);
    expect(clients).toHaveLength(1);

    // A later subscription must succeed rather than stay stuck in reconnecting.
    const sub = await listener.subscribe('chan_a', async () => {});
    expect(clients).toHaveLength(2);
    expect(clients[1].query).toHaveBeenCalledWith('LISTEN chan_a');

    await sub.close();
    await listener.close();
  });

  it('multiplexes invocation notifications onto the shared listener', async () => {
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient();
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    const fakePool = { options: {} } as Pool;

    // First channel from another subsystem (e.g. streamer).
    const streamSub = await listener.subscribe(
      'workflow_event_chunk',
      async () => {}
    );
    const invocations = createInvocationNotifications(fakePool, listener);
    const watch = invocations.watch(INVOCATION_INPUT_TOPIC, 'key-1');
    await vi.waitFor(() => {
      expect(clients[0].query).toHaveBeenCalledWith(
        `LISTEN ${INVOCATION_RESULT_TOPIC}`
      );
    });

    // Still only one Client opened for all three channels.
    expect(Client).toHaveBeenCalledTimes(1);
    expect(clients[0].query).toHaveBeenCalledWith(
      'LISTEN workflow_event_chunk'
    );
    expect(clients[0].query).toHaveBeenCalledWith(
      `LISTEN ${INVOCATION_INPUT_TOPIC}`
    );

    const before = watch.revision;
    clients[0].emit('notification', {
      channel: INVOCATION_INPUT_TOPIC,
      payload: 'key-1',
    });
    await Promise.resolve();
    expect(watch.revision).toBe(before + 1);

    watch.dispose();
    await invocations.close();
    // Shared client remains alive for streamSub.
    expect(clients[0].end).not.toHaveBeenCalled();

    await streamSub.close();
    await listener.close();
  });

  it('does not leak a client or drop subscriptions when unsubscribe + subscribe race an in-flight reconnect', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveReconnectConnect!: () => void;
    let attempt = 0;
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const n = ++attempt;
          const fake = makeFakeClient({
            connect: async () => {
              if (n === 2) {
                await new Promise<void>((r) => {
                  resolveReconnectConnect = r;
                });
              }
            },
          });
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });

    const subA = await listener.subscribe('chan_a', async () => {});
    clients[0].emit('error', new Error('dropped'));
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);
    expect(clients).toHaveLength(2);

    // While reconnect (clients[1]) is mid-connect, subA unsubscribes and a
    // new subB subscribes. subB must wait for reconnect to settle (or supersede
    // it cleanly) without leaking any client or losing LISTEN chan_b.
    await subA.close();
    const receivedB: string[] = [];
    const subBPromise = listener.subscribe('chan_b', (p) => {
      receivedB.push(p);
    });
    resolveReconnectConnect();
    const subB = await subBPromise;

    // Stale reconnect client (clients[1]) was closed rather than leaked.
    expect(clients[1].end).toHaveBeenCalled();
    const activeClient = clients[clients.length - 1];
    expect(activeClient.query).toHaveBeenCalledWith('LISTEN chan_b');

    activeClient.emit('notification', { channel: 'chan_b', payload: 'ok' });
    await Promise.resolve();
    expect(receivedB).toEqual(['ok']);

    await subB.close();
    await listener.close();
  });

  it('rejects instead of installing a zombie client when connection drops during connect/LISTEN setup', async () => {
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient({
            connect: async () => {
              // Emit drop synchronously while connect resolves.
              fake.emit('error', new Error('57P01'));
            },
          });
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    await expect(listener.subscribe('chan_a', async () => {})).rejects.toThrow(
      'dropped during connect'
    );
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    await listener.close();
  });

  it('awaits an in-flight reconnect on close() and stops reconnecting via listenChannel().close()', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveReconnect!: () => void;
    let attempt = 0;
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const n = ++attempt;
          const fake = makeFakeClient({
            connect: async () => {
              if (n === 2) {
                await new Promise<void>((r) => {
                  resolveReconnect = r;
                });
              }
            },
          });
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const sub = await listenChannel(
      { options: {} } as Pool,
      'chan_a',
      async () => {}
    );
    clients[0].emit('error', new Error('dropped'));
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);
    expect(clients).toHaveLength(2);

    let closeResolved = false;
    const closing = sub.close().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    resolveReconnect();
    await closing;
    expect(closeResolved).toBe(true);
    expect(clients[1].end).toHaveBeenCalled();

    // No further reconnect attempts after close().
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS * 5);
    expect(clients).toHaveLength(2);
  });

  it('isolates synchronous throws in onPayload so other subscribers still receive the notification', async () => {
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient();
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    const received: string[] = [];
    await listener.subscribe('chan_a', () => {
      throw new Error('sync bug');
    });
    await listener.subscribe('chan_a', (p) => {
      received.push(p);
    });

    expect(() =>
      clients[0].emit('notification', { channel: 'chan_a', payload: 'hello' })
    ).not.toThrow();
    expect(received).toEqual(['hello']);

    await listener.close();
  });

  it('wakes invocation watches once per disconnect and once per reconnect on SharedListener', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient();
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    const invocations = createInvocationNotifications(
      { options: {} } as Pool,
      listener
    );
    const watch = invocations.watch(INVOCATION_INPUT_TOPIC, 'key-1');
    await vi.waitFor(() => {
      expect(clients[0].query).toHaveBeenCalledWith(
        `LISTEN ${INVOCATION_RESULT_TOPIC}`
      );
    });

    const beforeDrop = watch.revision;
    clients[0].emit('error', new Error('dropped'));
    expect(watch.revision).toBe(beforeDrop + 1);

    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);
    expect(watch.revision).toBe(beforeDrop + 2);

    watch.dispose();
    await invocations.close();
    await listener.close();
  });

  it('UNLISTENs a channel that unsubscribed while reconnect was in flight', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveReconnect!: () => void;
    let attempt = 0;
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const n = ++attempt;
          const fake = makeFakeClient({
            connect: async () => {
              if (n === 2) {
                await new Promise<void>((r) => {
                  resolveReconnect = r;
                });
              }
            },
          });
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    const subA = await listener.subscribe('chan_a', async () => {});
    const subB = await listener.subscribe('chan_b', async () => {});

    clients[0].emit('error', new Error('dropped'));
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);

    // subB unsubscribes while reconnect is connecting; chan_a stays active.
    await subB.close();
    resolveReconnect();
    await vi.waitFor(() => {
      expect(clients[1].query).toHaveBeenCalledWith('UNLISTEN chan_b');
    });

    await subA.close();
    await listener.close();
  });

  it('keeps degraded state and re-subscribes existing channels if a reconnected client drops on the microtask after reconciliation', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveReconnect!: () => void;
    let attempt = 0;
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const n = ++attempt;
          const fake = makeFakeClient({
            connect: async () => {
              if (n === 2) {
                await new Promise<void>((r) => {
                  resolveReconnect = r;
                });
              }
            },
            query: async (sql: string) => {
              if (n === 2 && sql === 'UNLISTEN chan_b') {
                // Fire a drop right after `commandMutex.andThen` returns true
                // and before `reconnect()` resumes past its `await`.
                void Promise.resolve()
                  .then(() => Promise.resolve())
                  .then(() => {
                    fake.emit('error', new Error('dropped after reconcile'));
                  });
              }
            },
          });
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    const onDisconnect = vi.fn();
    const onReconnect = vi.fn();
    const subA = await listener.subscribe('chan_a', async () => {}, {
      onDisconnect,
      onReconnect,
    });
    const subB = await listener.subscribe('chan_b', async () => {});

    clients[0].emit('error', new Error('initial drop'));
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);
    expect(clients).toHaveLength(2);

    // Unsubscribe chan_b mid-reconnect so reconciliation runs `UNLISTEN chan_b`.
    await subB.close();
    resolveReconnect();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // The dropped reconnect client must not have cleared `degraded` or fired
    // `onReconnect`, so a concurrent subscribe still rejects instead of opening
    // a new client that drops `chan_a`.
    expect(onReconnect).not.toHaveBeenCalled();
    await expect(listener.subscribe('chan_c', async () => {})).rejects.toThrow(
      'reconnecting'
    );

    // Next reconnect restores `chan_a` cleanly.
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);
    expect(clients).toHaveLength(3);
    expect(clients[2].query).toHaveBeenCalledWith('LISTEN chan_a');
    expect(onReconnect).toHaveBeenCalledTimes(1);

    await subA.close();
    await listener.close();
  });

  it('waits for client teardown to finish when close() is called concurrently', async () => {
    let resolveEnd!: () => void;
    const clients: FakeClient[] = [];
    vi.mocked(Client).mockImplementation(
      class {
        constructor() {
          const fake = makeFakeClient();
          fake.end.mockImplementation(
            () =>
              new Promise<void>((r) => {
                resolveEnd = r;
              })
          );
          clients.push(fake);
          // biome-ignore lint/correctness/noConstructorReturn: fake client instance
          return fake as any;
        }
      } as any
    );

    const listener = createSharedListener({
      connectionString: 'postgres://direct.example.com:5432/db',
    });
    await listener.subscribe('chan_a', async () => {});

    let firstResolved = false;
    let secondResolved = false;
    const first = listener.close().then(() => {
      firstResolved = true;
    });
    const second = listener.close().then(() => {
      secondResolved = true;
    });
    await vi.waitFor(() => {
      expect(clients[0].end).toHaveBeenCalledTimes(1);
    });
    expect(firstResolved).toBe(false);
    expect(secondResolved).toBe(false);

    resolveEnd();
    await Promise.all([first, second]);
    expect(firstResolved).toBe(true);
    expect(secondResolved).toBe(true);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
  });
});
