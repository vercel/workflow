import { EventEmitter } from 'node:events';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Drizzle } from './drizzle/index.js';
import {
  createStreamer,
  LISTEN_RECONNECT_DELAY_MS,
  listenChannel,
  STREAM_POLL_INTERVAL_MS,
} from './streamer.js';

vi.mock('pg', () => ({
  Client: vi.fn(function Client() {
    return {
      connect: vi.fn(async () => {}),
      query: vi.fn(async () => {}),
      on: vi.fn(),
      removeListener: vi.fn(),
      end: vi.fn(async () => {}),
    };
  }),
  Pool: vi.fn(),
}));

const fakePool = {
  options: {},
  query: vi.fn(async () => ({ rows: [] })),
} as any;

/**
 * Minimal fake for the drizzle query chain used by `streams.get()`:
 * `drizzle.select(...).from(...).where(...).orderBy(...)`.
 */
function createFakeDrizzle(
  rows: () => Promise<Array<{ id: string; eof: boolean; data: Buffer }>>
): Drizzle {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => rows(),
          limit: () => rows(),
        }),
      }),
    }),
  } as unknown as Drizzle;
}

describe('postgres streamer reader listener cleanup', () => {
  // `createStreamer()` keeps its EventEmitter private, so capture any
  // emitter that receives a `strm:*` listener via a prototype spy.
  let streamEmitters: Set<EventEmitter>;

  const listenerCount = (name: string) => {
    let count = 0;
    for (const emitter of streamEmitters) {
      count += emitter.listenerCount(`strm:${name}`);
    }
    return count;
  };

  beforeEach(() => {
    streamEmitters = new Set();
    const originalOn = EventEmitter.prototype.on;
    vi.spyOn(EventEmitter.prototype, 'on').mockImplementation(function (
      this: EventEmitter,
      eventName,
      listener
    ) {
      if (typeof eventName === 'string' && eventName.startsWith('strm:')) {
        streamEmitters.add(this);
      }
      return originalOn.call(this, eventName, listener);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes the listener when a persisted EOF closes the stream', async () => {
    const drizzle = createFakeDrizzle(async () => [
      {
        id: 'chnk_00000000000000000000000001',
        eof: false,
        data: Buffer.from('hello'),
      },
      {
        id: 'chnk_00000000000000000000000002',
        eof: true,
        data: Buffer.from([]),
      },
    ]);
    const streamer = createStreamer(fakePool, drizzle);

    const warnings: Error[] = [];
    const onWarning = (warning: Error) => warnings.push(warning);
    process.on('warning', onWarning);

    try {
      // Repeated reads of the same completed stream must not accumulate
      // listeners (issue reproduction uses 12 readers to trip the default
      // max-listeners threshold of 10).
      for (let i = 0; i < 12; i++) {
        const stream = await streamer.streams.get('run_1', 'stream-eof');
        const reader = stream.getReader();
        let done = false;
        while (!done) {
          ({ done } = await reader.read());
        }
        expect(listenerCount('stream-eof')).toBe(0);
      }

      // Warnings are emitted via process.nextTick; flush before asserting.
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        warnings.filter((w) => w.name === 'MaxListenersExceededWarning')
      ).toEqual([]);
    } finally {
      process.removeListener('warning', onWarning);
      await streamer.close();
    }
  });

  it('removes the listener when the initial chunk query rejects', async () => {
    const drizzle = createFakeDrizzle(async () => {
      throw new Error('initial query failed');
    });
    const streamer = createStreamer(fakePool, drizzle);

    try {
      for (let i = 0; i < 12; i++) {
        const stream = await streamer.streams.get('run_1', 'stream-err');
        const reader = stream.getReader();
        await expect(reader.read()).rejects.toThrow('initial query failed');
      }
      expect(listenerCount('stream-err')).toBe(0);
    } finally {
      await streamer.close();
    }
  });

  it('removes the listener when a live EOF arrives via notification', async () => {
    // No persisted EOF: the reader tails live events and is closed by an
    // EOF chunk delivered through the LISTEN emitter.
    const drizzle = createFakeDrizzle(async () => [
      {
        id: 'chnk_00000000000000000000000001',
        eof: false,
        data: Buffer.from('hello'),
      },
    ]);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      for (let i = 0; i < 12; i++) {
        const stream = await streamer.streams.get('run_1', 'stream-live-eof');
        const reader = stream.getReader();
        await reader.read();
        expect(listenerCount('stream-live-eof')).toBe(1);

        for (const emitter of streamEmitters) {
          emitter.emit('strm:stream-live-eof', {
            id: 'chnk_00000000000000000000000002',
            eof: true,
            data: Buffer.from([]),
          });
        }
        expect(await reader.read()).toEqual({ done: true, value: undefined });
        expect(listenerCount('stream-live-eof')).toBe(0);
      }
    } finally {
      await streamer.close();
    }
  });

  it('detaches and fails pending readers when the streamer is closed', async () => {
    // No EOF chunk: readers stay open, tailing live events.
    const drizzle = createFakeDrizzle(async () => [
      {
        id: 'chnk_00000000000000000000000001',
        eof: false,
        data: Buffer.from('hello'),
      },
    ]);
    const streamer = createStreamer(fakePool, drizzle);

    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    for (let i = 0; i < 10; i++) {
      const stream = await streamer.streams.get('run_1', 'stream-open');
      readers.push(stream.getReader());
      // Consume the persisted chunk; the reader keeps waiting for more.
      await readers[i].read();
    }
    expect(listenerCount('stream-open')).toBe(10);

    // An outstanding read() must settle once the streamer shuts down: the
    // LISTEN client is gone, so nothing could ever wake it otherwise.
    const pending = readers[0].read();

    await streamer.close();
    expect(listenerCount('stream-open')).toBe(0);
    await expect(pending).rejects.toThrow('streamer has been closed');
    for (const reader of readers) {
      await expect(reader.read()).rejects.toThrow('streamer has been closed');
    }
  });

  it('rejects streams.get() after the streamer is closed', async () => {
    const drizzle = createFakeDrizzle(async () => []);
    const streamer = createStreamer(fakePool, drizzle);
    await streamer.close();

    await expect(
      streamer.streams.get('run_1', 'stream-after-close')
    ).rejects.toThrow('streamer has been closed');
    // A rejected get() must not leave a listener behind on the dead emitter.
    expect(listenerCount('stream-after-close')).toBe(0);
  });

  it('cleans up when cancelled while the initial query is in flight', async () => {
    let resolveQuery!: (
      rows: Array<{ id: string; eof: boolean; data: Buffer }>
    ) => void;
    const drizzle = createFakeDrizzle(
      () => new Promise((resolve) => (resolveQuery = resolve))
    );
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const stream = await streamer.streams.get('run_1', 'stream-cancel-early');
      const reader = stream.getReader();
      expect(listenerCount('stream-cancel-early')).toBe(1);
      await reader.cancel();
      expect(listenerCount('stream-cancel-early')).toBe(0);

      // The query resolving into a cancelled stream is dropped; the listener
      // count must not bounce back.
      resolveQuery([
        {
          id: 'chnk_00000000000000000000000001',
          eof: false,
          data: Buffer.from('hello'),
        },
        {
          id: 'chnk_00000000000000000000000002',
          eof: true,
          data: Buffer.from([]),
        },
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(listenerCount('stream-cancel-early')).toBe(0);
    } finally {
      await streamer.close();
    }
  });

  it('does not count a redelivered skipped chunk against the start offset', async () => {
    const drizzle = createFakeDrizzle(async () => []);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      // startIndex 2: skip 'first' and 'second', deliver from 'third'.
      const stream = await streamer.streams.get('run_1', 'stream-offset', 2);
      const reader = stream.getReader();
      const first = {
        id: 'chnk_00000000000000000000000001',
        eof: false,
        data: Buffer.from('first'),
      };
      const emit = (chunk: typeof first) => {
        for (const emitter of streamEmitters) {
          emitter.emit('strm:stream-offset', chunk);
        }
      };
      // Let start() finish its (empty) initial query so notifications are
      // enqueued directly rather than buffered.
      await new Promise((resolve) => setImmediate(resolve));

      emit(first);
      // A redelivered NOTIFY for the chunk that was just skipped must not
      // decrement the remaining offset a second time.
      emit(first);
      emit({
        id: 'chnk_00000000000000000000000002',
        eof: false,
        data: Buffer.from('second'),
      });
      emit({
        id: 'chnk_00000000000000000000000003',
        eof: false,
        data: Buffer.from('third'),
      });

      const result = await reader.read();
      expect(result.done).toBe(false);
      expect(Buffer.from(result.value as Uint8Array).toString()).toBe('third');
    } finally {
      await streamer.close();
    }
  });

  it('still cleans up on explicit consumer cancellation', async () => {
    const drizzle = createFakeDrizzle(async () => []);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const stream = await streamer.streams.get('run_1', 'stream-cancel');
      const reader = stream.getReader();
      expect(listenerCount('stream-cancel')).toBe(1);
      await reader.cancel();
      expect(listenerCount('stream-cancel')).toBe(0);
    } finally {
      await streamer.close();
    }
  });
});

describe('streams.get() rows written after the first EOF', () => {
  type Row = { id: string; eof: boolean; data: Buffer };

  /** The one query the catch-up loop runs: select(...).from(...).where(...).orderBy(...). */
  function fakeDrizzle(rows: Row[]): Drizzle {
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: async () => rows,
      limit: async () => rows,
    };
    return { select: () => chain } as unknown as Drizzle;
  }

  async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let out = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    return out;
  }

  it('ignores rows written after the first EOF instead of erroring the stream', async () => {
    // Several data rows before the EOF, on purpose: the catch-up loop is
    // synchronous, so all but the first sit in the controller's queue when
    // the EOF closes it. A post-EOF `enqueue` then threw out of `start()`,
    // which errors the stream and drops that queue — with a single queued
    // chunk the consumer happens to drain it first and the bug hides.
    const rows: Row[] = ['a', 'b', 'c', 'd', 'e'].map((text, i) => ({
      id: `chnk_0${i}`,
      eof: false,
      data: Buffer.from(`${text}\n`),
    }));
    rows.push(
      { id: 'chnk_10', eof: true, data: Buffer.alloc(0) },
      // A retried terminal write: the frame appended again, the stream
      // closed again.
      { id: 'chnk_11', eof: false, data: Buffer.from('e\n') },
      { id: 'chnk_12', eof: true, data: Buffer.alloc(0) }
    );
    const streamer = createStreamer(fakePool, fakeDrizzle(rows));
    try {
      const stream = await streamer.streams.get('run_1', 'stream-1', 0);
      await expect(drain(stream)).resolves.toBe('a\nb\nc\nd\ne\n');
    } finally {
      await streamer.close();
    }
  });

  it.each([
    5, 6,
  ])('a start index at or past the data count (%i) closes at the first EOF instead of consuming it', async (startIndex) => {
    // Offsets count data chunks (`getInfo` reports tailIndex = dataCount - 1),
    // so the EOF marker must never be skipped as if it were data: before this
    // guard the marker was swallowed, the post-EOF duplicate came back as
    // live data, and with no later EOF the stream never closed.
    const rows: Row[] = ['a', 'b', 'c', 'd', 'e'].map((text, i) => ({
      id: `chnk_0${i}`,
      eof: false,
      data: Buffer.from(`${text}\n`),
    }));
    rows.push(
      { id: 'chnk_10', eof: true, data: Buffer.alloc(0) },
      { id: 'chnk_11', eof: false, data: Buffer.from('e\n') }
    );
    const streamer = createStreamer(fakePool, fakeDrizzle(rows));
    try {
      const stream = await streamer.streams.get(
        'run_1',
        'stream-1',
        startIndex
      );
      await expect(drain(stream)).resolves.toBe('');
    } finally {
      await streamer.close();
    }
  }, 5_000);

  it.each([
    [-1, 'e\n'],
    [-2, 'd\ne\n'],
  ])(
    'a negative start index (%i) counts data chunks up to the first EOF only',
    async (startIndex, expected) => {
      // The negative offset used to resolve against every row, including the
      // ones after the first EOF, so `-1` on A…E + EOF + duplicate-E skipped
      // the last valid chunk and returned nothing.
      const rows: Row[] = ['a', 'b', 'c', 'd', 'e'].map((text, i) => ({
        id: `chnk_0${i}`,
        eof: false,
        data: Buffer.from(`${text}\n`),
      }));
      rows.push(
        { id: 'chnk_10', eof: true, data: Buffer.alloc(0) },
        { id: 'chnk_11', eof: false, data: Buffer.from('e\n') }
      );
      const streamer = createStreamer(fakePool, fakeDrizzle(rows));
      try {
        const stream = await streamer.streams.get(
          'run_1',
          'stream-1',
          startIndex
        );
        await expect(drain(stream)).resolves.toBe(expected);
      } finally {
        await streamer.close();
      }
    },
    5_000
  );
});

describe('postgres streamer listenChannel credentials', () => {
  // The tests below replace the module-level `Client` mock; put it back so a
  // test added after them gets the default fake client.
  const defaultClient = vi.mocked(Client).getMockImplementation();
  afterEach(() => {
    vi.mocked(Client).mockReset();
    if (defaultClient) vi.mocked(Client).mockImplementation(defaultClient);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retains non-enumerable password credentials on initial connect and reconnect', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const password = async () => 'dynamic-token-456';
    const poolOptions = { host: 'localhost', user: 'postgres' };
    Object.defineProperty(poolOptions, 'password', {
      value: password,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    const handlers: Record<string, () => void> = {};
    const fakeClient = {
      connect: vi.fn(async () => {}),
      query: vi.fn(async () => {}),
      on: vi.fn((event: string, handler: () => void) => {
        handlers[event] = handler;
      }),
      removeListener: vi.fn(),
      end: vi.fn(async () => {}),
    };

    vi.mocked(Client)
      .mockReset()
      .mockImplementation(
        class {
          constructor() {
            // biome-ignore lint/correctness/noConstructorReturn: fake client instance
            return fakeClient as any;
          }
        } as any
      );

    const pool = { options: poolOptions } as any;
    const sub = await listenChannel(pool, 'test_channel', async () => {});

    expect(Client).toHaveBeenCalled();
    const firstCallConfig = vi.mocked(Client).mock.calls[0][0] as any;
    expect(firstCallConfig.password).toBe(password);

    // Trigger disconnect to exercise reconnect
    handlers.error?.();
    await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);

    expect(Client).toHaveBeenCalledTimes(2);
    const reconnectConfig = vi.mocked(Client).mock.calls[1][0] as any;
    expect(reconnectConfig.password).toBe(password);
    expect(reconnectConfig.connectionTimeoutMillis).toBe(10_000);

    await sub.close();
  });

  it('logs the code of a failed reconnect once per outage, never the error message', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handlers: Record<string, () => void> = {};
    const authError = Object.assign(
      new Error('password authentication failed for user "postgres"'),
      { code: '28P01' }
    );
    let failures = 3;
    const fakeClient = {
      connect: vi.fn(async () => {
        if (vi.mocked(Client).mock.calls.length > 1 && failures-- > 0) {
          throw authError;
        }
      }),
      query: vi.fn(async () => {}),
      on: vi.fn((event: string, handler: () => void) => {
        handlers[event] = handler;
      }),
      removeListener: vi.fn(),
      end: vi.fn(async () => {}),
    };
    vi.mocked(Client)
      .mockReset()
      .mockImplementation(
        class {
          constructor() {
            // biome-ignore lint/correctness/noConstructorReturn: fake client instance
            return fakeClient as any;
          }
        } as any
      );

    const onReconnect = vi.fn();
    const sub = await listenChannel(
      { options: {} } as any,
      'test_channel',
      async () => {},
      { onReconnect }
    );
    handlers.error?.();
    for (let i = 0; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(LISTEN_RECONNECT_DELAY_MS);
    }

    expect(onReconnect).toHaveBeenCalledTimes(1);
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line.includes('reconnect failed'))).toEqual([
      '[world-postgres] LISTEN test_channel reconnect failed (28P01); retrying',
    ]);
    expect(lines.join('\n')).not.toContain('password authentication');
    await sub.close();
  });

  it('warns once per pool when PgBouncer reports a non-session pool_mode', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const makeFakeClient = (poolMode?: string) => {
      const connection = new EventEmitter();
      return {
        connection,
        connect: vi.fn(async () => {
          if (poolMode !== undefined) {
            connection.emit('parameterStatus', {
              parameterName: 'pgbouncer.pool_mode',
              parameterValue: poolMode,
            });
          }
        }),
        query: vi.fn(async () => {}),
        on: vi.fn(),
        removeListener: vi.fn(),
        end: vi.fn(async () => {}),
      };
    };

    const txPool = { options: {} } as any;
    let mode: string | undefined = 'transaction';
    vi.mocked(Client)
      .mockReset()
      .mockImplementation(
        class {
          constructor() {
            // biome-ignore lint/correctness/noConstructorReturn: fake client instance
            return makeFakeClient(mode) as any;
          }
        } as any
      );

    // Two channels on the same pool: only one warning is emitted.
    const sub1 = await listenChannel(txPool, 'ch_one', async () => {});
    const sub2 = await listenChannel(txPool, 'ch_two', async () => {});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(
      'PgBouncer reports pool_mode=transaction'
    );
    await sub1.close();
    await sub2.close();

    // Session mode must not warn.
    warn.mockClear();
    mode = 'session';
    const sessionPool = { options: {} } as any;
    const sub3 = await listenChannel(sessionPool, 'ch_three', async () => {});
    expect(warn).not.toHaveBeenCalled();
    await sub3.close();
  });
});

describe('postgres streamer polling fallback', () => {
  type Row = {
    streamId: string;
    id: string;
    eof: boolean;
    data: Buffer;
  };

  const dialect = new PgDialect();
  const defaultClient = vi.mocked(Client).getMockImplementation();

  afterEach(() => {
    vi.mocked(Client).mockReset();
    if (defaultClient) vi.mocked(Client).mockImplementation(defaultClient);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * In-memory Drizzle fake backed by `PgDialect` so the test executes the real
   * `eq` / `gt` / `between` predicates emitted by `streamer.ts` and records
   * every query's SQL and parameters.
   */
  function createQueryingDrizzle(
    store: Row[],
    options: { failNext?: () => Error | undefined } = {}
  ) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const drizzle = {
      select: () => ({
        from: () => ({
          where: (predicate: Parameters<PgDialect['sqlToQuery']>[0]) => ({
            orderBy: async () => {
              const err = options.failNext?.();
              if (err) throw err;
              const compiled = dialect.sqlToQuery(predicate);
              queries.push(compiled);
              const [streamId, p1, p2] = compiled.params as [
                string,
                string | undefined,
                string | undefined,
              ];
              let matching = store
                .filter((r) => r.streamId === streamId)
                .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
              if (compiled.sql.includes('between') && p1 && p2) {
                matching = matching.filter((r) => r.id >= p1 && r.id <= p2);
              } else if (compiled.sql.includes(' > ') && p1) {
                matching = matching.filter((r) => r.id > p1);
              }
              return matching.map(({ id, eof, data }) => ({ id, eof, data }));
            },
          }),
        }),
      }),
    } as unknown as Drizzle;
    return { drizzle, queries };
  }

  it('delivers chunks and EOF written without NOTIFY, querying only past lastChunkId', async () => {
    vi.useFakeTimers();
    const store: Row[] = [
      {
        streamId: 's1',
        id: 'chnk_001',
        eof: false,
        data: Buffer.from('initial'),
      },
    ];
    const { drizzle, queries } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const stream = await streamer.streams.get('run_1', 's1');
      const reader = stream.getReader();

      const first = await reader.read();
      expect(Buffer.from(first.value as Uint8Array).toString()).toBe('initial');
      expect(queries).toHaveLength(1);

      // Write chunks without emitting any NOTIFY (simulating transaction-mode pooler).
      store.push(
        {
          streamId: 's1',
          id: 'chnk_002',
          eof: false,
          data: Buffer.from('polled-1'),
        },
        {
          streamId: 's1',
          id: 'chnk_003',
          eof: false,
          data: Buffer.from('polled-2'),
        }
      );

      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      expect(queries).toHaveLength(2);
      expect(queries[1].sql).toContain(' > ');
      expect(queries[1].params).toEqual(['s1', 'chnk_001']);

      const second = await reader.read();
      const third = await reader.read();
      expect(Buffer.from(second.value as Uint8Array).toString()).toBe(
        'polled-1'
      );
      expect(Buffer.from(third.value as Uint8Array).toString()).toBe(
        'polled-2'
      );

      // Next poll must advance cursor to chnk_003 and deliver EOF.
      store.push({
        streamId: 's1',
        id: 'chnk_004',
        eof: true,
        data: Buffer.alloc(0),
      });
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      expect(queries).toHaveLength(3);
      expect(queries[2].params).toEqual(['s1', 'chnk_003']);
      expect(await reader.read()).toEqual({ done: true, value: undefined });

      // After EOF, polling must stop completely.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS * 5);
      expect(queries).toHaveLength(3);
    } finally {
      await streamer.close();
    }
  });

  it('resets the poll timer when NOTIFY delivers chunks so active streams do not poll', async () => {
    vi.useFakeTimers();
    const handlers: Record<string, (msg: { payload?: string }) => void> = {};
    const fakeClient = {
      connect: vi.fn(async () => {}),
      query: vi.fn(async () => {}),
      on: vi.fn(
        (event: string, handler: (msg: { payload?: string }) => void) => {
          handlers[event] = handler;
        }
      ),
      removeListener: vi.fn(),
      end: vi.fn(async () => {}),
    };
    vi.mocked(Client)
      .mockReset()
      .mockImplementation(
        class {
          constructor() {
            // biome-ignore lint/correctness/noConstructorReturn: fake client instance
            return fakeClient as any;
          }
        } as any
      );

    const store: Row[] = [];
    const { drizzle, queries } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const stream = await streamer.streams.get('run_1', 's-notify');
      const reader = stream.getReader();
      await vi.advanceTimersByTimeAsync(0);
      expect(queries).toHaveLength(1);

      // Deliver a chunk via NOTIFY every 600ms (under the 1000ms poll interval).
      for (let i = 1; i <= 3; i++) {
        await vi.advanceTimersByTimeAsync(600);
        const id = `chnk_00${i}`;
        store.push({
          streamId: 's-notify',
          id,
          eof: false,
          data: Buffer.from(`chunk-${i}`),
        });
        handlers.notification?.({
          payload: JSON.stringify({
            streamId: 's-notify',
            chunkId: id,
            firstChunkId: id,
          }),
        });
        await vi.advanceTimersByTimeAsync(0);
        const next = await reader.read();
        expect(Buffer.from(next.value as Uint8Array).toString()).toBe(
          `chunk-${i}`
        );
      }

      // Only 1 initial query + 3 NOTIFY range queries; zero fallback polls ran.
      expect(queries).toHaveLength(4);
      expect(queries.slice(1).every((q) => q.sql.includes('between'))).toBe(
        true
      );
      await reader.cancel();
    } finally {
      await streamer.close();
    }
  });

  it('shares one poll query per tick across multiple readers on the same stream', async () => {
    vi.useFakeTimers();
    const store: Row[] = [
      {
        streamId: 'shared',
        id: 'chnk_001',
        eof: false,
        data: Buffer.from('a'),
      },
    ];
    const { drizzle, queries } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const r1 = (await streamer.streams.get('run_1', 'shared')).getReader();
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('a');

      // Second chunk written before r2 opens (no NOTIFY, so r1 is still at chnk_001).
      store.push({
        streamId: 'shared',
        id: 'chnk_002',
        eof: false,
        data: Buffer.from('b'),
      });
      const r2 = (await streamer.streams.get('run_1', 'shared')).getReader();
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('a');
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('b');

      // Two initial queries so far (one per reader).
      expect(queries).toHaveLength(2);

      store.push({
        streamId: 'shared',
        id: 'chnk_003',
        eof: false,
        data: Buffer.from('c'),
      });
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      // One shared poll query using min(chnk_001, chnk_002) = chnk_001 catches r1
      // up on both 'b' and 'c' while r2 receives only 'c'.
      expect(queries).toHaveLength(3);
      expect(queries[2].params).toEqual(['shared', 'chnk_001']);

      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('b');
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('c');
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('c');

      // Next poll uses converged cursor chnk_003 and still runs only one query.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(queries).toHaveLength(4);
      expect(queries[3].params).toEqual(['shared', 'chnk_003']);

      await r1.cancel();
      // Still polling while r2 is open.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(queries).toHaveLength(5);

      await r2.cancel();
      // Last reader cancelled: polling stops.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS * 3);
      expect(queries).toHaveLength(5);
    } finally {
      await streamer.close();
    }
  });

  it('preserves startIndex across polling ticks without double-skipping', async () => {
    vi.useFakeTimers();
    const store: Row[] = [
      { streamId: 's-off', id: 'chnk_001', eof: false, data: Buffer.from('a') },
      { streamId: 's-off', id: 'chnk_002', eof: false, data: Buffer.from('b') },
    ];
    const { drizzle, queries } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      // startIndex = 3 skips a, b, c and delivers d.
      const reader = (
        await streamer.streams.get('run_1', 's-off', 3)
      ).getReader();
      await vi.advanceTimersByTimeAsync(0);

      // Idle polls must not consume the remaining offset.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS * 2);
      expect(queries.at(-1)?.params).toEqual(['s-off', 'chnk_002']);

      store.push({
        streamId: 's-off',
        id: 'chnk_003',
        eof: false,
        data: Buffer.from('c'),
      });
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      // Another idle poll after c was skipped must query past chnk_003.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(queries.at(-1)?.params).toEqual(['s-off', 'chnk_003']);

      store.push(
        {
          streamId: 's-off',
          id: 'chnk_004',
          eof: false,
          data: Buffer.from('d'),
        },
        {
          streamId: 's-off',
          id: 'chnk_005',
          eof: true,
          data: Buffer.alloc(0),
        }
      );
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      const next = await reader.read();
      expect(Buffer.from(next.value as Uint8Array).toString()).toBe('d');
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    } finally {
      await streamer.close();
    }
  });

  it('logs a transient poll error once per outage without raw message or stream name and recovers', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let failuresRemaining = 2;
    const store: Row[] = [
      {
        streamId: 'secret-user-stream',
        id: 'chnk_001',
        eof: false,
        data: Buffer.from('first'),
      },
    ];
    let queryNum = 0;
    const { drizzle } = createQueryingDrizzle(store, {
      failNext: () => {
        queryNum++;
        // Let initial query succeed, fail the next two polls.
        if (queryNum > 1 && failuresRemaining-- > 0) {
          return Object.assign(new Error('secret db connection details'), {
            code: '57P01',
          });
        }
        return undefined;
      },
    });
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const reader = (
        await streamer.streams.get('run_1', 'secret-user-stream')
      ).getReader();
      expect(
        Buffer.from((await reader.read()).value as Uint8Array).toString()
      ).toBe('first');

      store.push({
        streamId: 'secret-user-stream',
        id: 'chnk_002',
        eof: false,
        data: Buffer.from('recovered'),
      });

      // Two failing ticks: only one warning logged.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS * 2);
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toBe(
        '[world-postgres] Stream poll failed (57P01); retrying'
      );
      expect(line).not.toContain('secret-user-stream');
      expect(line).not.toContain('secret db');

      // Third tick succeeds and delivers the chunk.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(
        Buffer.from((await reader.read()).value as Uint8Array).toString()
      ).toBe('recovered');
      await reader.cancel();
    } finally {
      await streamer.close();
    }
  });

  it('falls back to polling without unhandled rejection if initial LISTEN fails', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fakeClient = {
      connect: vi.fn(async () => {}),
      query: vi.fn(async () => {
        throw Object.assign(new Error('LISTEN not supported'), {
          code: '0A000',
        });
      }),
      on: vi.fn(),
      removeListener: vi.fn(),
      end: vi.fn(async () => {}),
    };
    vi.mocked(Client)
      .mockReset()
      .mockImplementation(
        class {
          constructor() {
            // biome-ignore lint/correctness/noConstructorReturn: fake client instance
            return fakeClient as any;
          }
        } as any
      );

    const store: Row[] = [];
    const { drizzle } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const reader = (
        await streamer.streams.get('run_1', 's-no-listen')
      ).getReader();
      await vi.advanceTimersByTimeAsync(0);

      expect(
        warn.mock.calls.some((call) =>
          String(call[0]).includes('LISTEN workflow_event_chunk unavailable')
        )
      ).toBe(true);

      store.push(
        {
          streamId: 's-no-listen',
          id: 'chnk_001',
          eof: false,
          data: Buffer.from('via-poll'),
        },
        {
          streamId: 's-no-listen',
          id: 'chnk_002',
          eof: true,
          data: Buffer.alloc(0),
        }
      );
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      expect(
        Buffer.from((await reader.read()).value as Uint8Array).toString()
      ).toBe('via-poll');
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    } finally {
      await streamer.close();
    }
  });

  it('disables polling when pollIntervalMs is 0', async () => {
    vi.useFakeTimers();
    const store: Row[] = [];
    const { drizzle, queries } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle, { pollIntervalMs: 0 });

    try {
      const reader = (
        await streamer.streams.get('run_1', 's-no-poll')
      ).getReader();
      await vi.advanceTimersByTimeAsync(0);
      expect(queries).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS * 5);
      expect(queries).toHaveLength(1);
      await reader.cancel();
    } finally {
      await streamer.close();
    }
  });

  it('does not drop chunks for a concurrent reader whose initial query is still in flight', async () => {
    vi.useFakeTimers();
    const store: Row[] = [
      {
        streamId: 's-race',
        id: 'chnk_001',
        eof: false,
        data: Buffer.from('1'),
      },
    ];
    let holdFirstQuery = true;
    let releaseSlowReader!: () => void;
    const { drizzle: innerDrizzle } = createQueryingDrizzle(store);
    const drizzle = {
      select: () => ({
        from: () => ({
          where: (predicate: Parameters<PgDialect['sqlToQuery']>[0]) => ({
            orderBy: async () => {
              const result = await (innerDrizzle as any)
                .select()
                .from()
                .where(predicate)
                .orderBy();
              if (holdFirstQuery) {
                holdFirstQuery = false;
                await new Promise<void>((resolve) => {
                  releaseSlowReader = resolve;
                });
              }
              return result;
            },
          }),
        }),
      }),
    } as unknown as Drizzle;

    const streamer = createStreamer(fakePool, drizzle);

    try {
      // R2 starts first; its snapshot sees only chnk_001 and is held in flight.
      const r2 = (await streamer.streams.get('run_1', 's-race')).getReader();
      await vi.advanceTimersByTimeAsync(0);

      // chnk_002 commits without NOTIFY, then R1 opens and sees chnk_001..chnk_002.
      store.push({
        streamId: 's-race',
        id: 'chnk_002',
        eof: false,
        data: Buffer.from('2'),
      });
      const r1 = (await streamer.streams.get('run_1', 's-race')).getReader();
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('1');
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('2');

      // chnk_003 + EOF commit without NOTIFY; pollStream fires while R2's
      // initial query is still in flight. Poll delivers to R1 directly without
      // polluting R2's buffer and skipping chnk_002.
      store.push(
        {
          streamId: 's-race',
          id: 'chnk_003',
          eof: false,
          data: Buffer.from('3'),
        },
        {
          streamId: 's-race',
          id: 'chnk_004',
          eof: true,
          data: Buffer.alloc(0),
        }
      );
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('3');
      expect(await r1.read()).toEqual({ done: true, value: undefined });

      // Now R2's initial query resolves with [chnk_001], registers as a live
      // reader at chnk_001, and the next poll delivers chnk_002, chnk_003, EOF.
      releaseSlowReader();
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('1');
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('2');
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('3');
      expect(await r2.read()).toEqual({ done: true, value: undefined });
    } finally {
      await streamer.close();
    }
  });

  it('does not skip chunks when a lagging reader registers while a higher-cursor poll is in flight', async () => {
    vi.useFakeTimers();
    const store: Row[] = [
      {
        streamId: 's-inflight',
        id: 'chnk_001',
        eof: false,
        data: Buffer.from('1'),
      },
    ];
    let queryCount = 0;
    let releaseSlowInit!: () => void;
    let releaseInFlightPoll!: () => void;
    const { drizzle: innerDrizzle } = createQueryingDrizzle(store);
    const drizzle = {
      select: () => ({
        from: () => ({
          where: (predicate: Parameters<PgDialect['sqlToQuery']>[0]) => ({
            orderBy: async () => {
              const idx = ++queryCount;
              const result = await (innerDrizzle as any)
                .select()
                .from()
                .where(predicate)
                .orderBy();
              if (idx === 1) {
                await new Promise<void>((r) => {
                  releaseSlowInit = r;
                });
              } else if (idx === 3) {
                await new Promise<void>((r) => {
                  releaseInFlightPoll = r;
                });
              }
              return result;
            },
          }),
        }),
      }),
    } as unknown as Drizzle;

    const streamer = createStreamer(fakePool, drizzle);

    try {
      const r2 = (
        await streamer.streams.get('run_1', 's-inflight')
      ).getReader();
      await vi.advanceTimersByTimeAsync(0);

      store.push({
        streamId: 's-inflight',
        id: 'chnk_002',
        eof: false,
        data: Buffer.from('2'),
      });
      const r1 = (
        await streamer.streams.get('run_1', 's-inflight')
      ).getReader();
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('1');
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('2');

      store.push(
        {
          streamId: 's-inflight',
          id: 'chnk_003',
          eof: false,
          data: Buffer.from('3'),
        },
        {
          streamId: 's-inflight',
          id: 'chnk_004',
          eof: true,
          data: Buffer.alloc(0),
        }
      );
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);

      // R2 finishes its initial query and registers at chnk_001 while R1's
      // poll (afterChunkId = chnk_002) is still in flight.
      releaseSlowInit();
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('1');

      releaseInFlightPoll();
      await vi.advanceTimersByTimeAsync(0);
      expect(
        Buffer.from((await r1.read()).value as Uint8Array).toString()
      ).toBe('3');
      expect(await r1.read()).toEqual({ done: true, value: undefined });

      // Next poll starts from R2's cursor (chnk_001) and delivers 2, 3, EOF.
      await vi.advanceTimersByTimeAsync(STREAM_POLL_INTERVAL_MS);
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('2');
      expect(
        Buffer.from((await r2.read()).value as Uint8Array).toString()
      ).toBe('3');
      expect(await r2.read()).toEqual({ done: true, value: undefined });
    } finally {
      await streamer.close();
    }
  });

  it('retries initial LISTEN failure on backoff and restores live notifications', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handlers: Record<string, (msg: { payload?: string }) => void> = {};
    let listenAttempts = 0;
    const fakeClient = {
      connect: vi.fn(async () => {}),
      query: vi.fn(async () => {
        listenAttempts++;
        if (listenAttempts === 1) {
          throw Object.assign(new Error('transient startup failure'), {
            code: '57P03',
          });
        }
      }),
      on: vi.fn(
        (event: string, handler: (msg: { payload?: string }) => void) => {
          handlers[event] = handler;
        }
      ),
      removeListener: vi.fn(),
      end: vi.fn(async () => {}),
    };
    vi.mocked(Client)
      .mockReset()
      .mockImplementation(
        class {
          constructor() {
            // biome-ignore lint/correctness/noConstructorReturn: fake client instance
            return fakeClient as any;
          }
        } as any
      );

    const store: Row[] = [];
    const { drizzle } = createQueryingDrizzle(store);
    const streamer = createStreamer(fakePool, drizzle);

    try {
      const reader = (
        await streamer.streams.get('run_1', 's-retry-listen')
      ).getReader();
      await vi.advanceTimersByTimeAsync(0);
      expect(listenAttempts).toBe(1);

      // Advance past the 5s initial LISTEN retry backoff; second attempt succeeds.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(listenAttempts).toBe(2);
      expect(
        warn.mock.calls.some((call) =>
          String(call[0]).includes(
            'LISTEN workflow_event_chunk connection restored'
          )
        )
      ).toBe(true);

      // Live NOTIFY now delivers immediately (without waiting for a poll tick).
      store.push({
        streamId: 's-retry-listen',
        id: 'chnk_001',
        eof: false,
        data: Buffer.from('live-again'),
      });
      handlers.notification?.({
        payload: JSON.stringify({
          streamId: 's-retry-listen',
          chunkId: 'chnk_001',
          firstChunkId: 'chnk_001',
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        Buffer.from((await reader.read()).value as Uint8Array).toString()
      ).toBe('live-again');
      await reader.cancel();
    } finally {
      await streamer.close();
    }
  });
});
