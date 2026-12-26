import { Client, type Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInvocationNotifications,
  INVOCATION_INPUT_TOPIC,
  INVOCATION_RESULT_TOPIC,
} from './invocation-notifications.js';
import { createSharedListener, LISTEN_RECONNECT_DELAY_MS } from './listen.js';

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

    // Unsubscribing the last channel closes the client.
    await subB.close();
    expect(clients[0].query).toHaveBeenCalledWith('UNLISTEN chan_b');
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
});
