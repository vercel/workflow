import { StreamError, StreamExpiredError } from '@workflow/errors';
import { SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./version.js', () => ({
  version: '0.0.0-test',
  WORKFLOW_CORE_COPY_MARKER: '__WORKFLOW_CORE_COPY__@0.0.0-test__',
}));

import { setWorld } from './runtime/world.js';
import {
  createReconnectingFramedStream,
  FRAMED_STREAM_MAX_RECONNECTS,
  FRAMED_STREAM_MAX_STALLS_BELOW_TAIL,
  FRAMED_STREAM_MAX_TOTAL_RECONNECTS,
  FRAMED_STREAM_MIN_STALL_SESSION_MS,
} from './serialization.js';

const FRAME_HEADER_SIZE = 4;
const RUN_ID = 'run-1';

function encodeFrame(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER_SIZE + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length, false);
  out.set(payload, FRAME_HEADER_SIZE);
  return out;
}

function payloadFrame(n: number): Uint8Array {
  return encodeFrame(new Uint8Array([n]));
}

/**
 * Build a stream from a scripted pull sequence. Each entry either
 * enqueues a value or errors — this keeps the stream from transitioning
 * to the errored state before earlier values are actually read (which
 * `start()`-time `controller.error` does immediately). An `elapse` entry
 * advances the (fake) system clock before the next entry, modelling a
 * session the server holds open.
 */
function scriptedStream(
  steps: Array<
    | { kind: 'value'; value: Uint8Array }
    | { kind: 'error'; err: unknown }
    | { kind: 'close' }
    | { kind: 'elapse'; ms: number }
  >,
  onCancel?: (reason?: unknown) => void
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        let step = steps[i++];
        while (step?.kind === 'elapse') {
          vi.setSystemTime(Date.now() + step.ms);
          step = steps[i++];
        }
        if (!step) {
          controller.close();
          return;
        }
        if (step.kind === 'value') controller.enqueue(step.value);
        else if (step.kind === 'error') controller.error(step.err);
        else controller.close();
      },
      cancel(reason) {
        onCancel?.(reason);
      },
    },
    // Pull only when the reader reads, so an `elapse` entry runs during the
    // session rather than while `streams.get` is still opening it.
    { highWaterMark: 0 }
  );
}

async function readAll(
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    if (r.value) chunks.push(r.value);
  }
  return chunks;
}

/**
 * Reads a stream to its end, pushing each chunk into `out` as it arrives, and
 * returns the error the stream failed with, if any.
 */
async function readInto(
  stream: ReadableStream<Uint8Array>,
  out: Uint8Array[]
): Promise<unknown> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      out.push(value);
    }
  } catch (error) {
    return error;
  }
}

/**
 * Builds a mock world whose `streams.get` returns a prepared sequence per
 * `startIndex`. Each call records the requested startIndex so assertions can
 * check reconnect positioning.
 */
function makeWorldWithScriptedStreams(
  scripts: Record<number, () => ReadableStream<Uint8Array>>,
  getInfo?: () => Promise<{ tailIndex: number; done: boolean }>
): { world: World; calls: number[] } {
  const calls: number[] = [];
  const world = {
    specVersion: SPEC_VERSION_CURRENT,
    streams: {
      get: vi.fn(async (_runId: string, _name: string, startIndex?: number) => {
        const idx = startIndex ?? 0;
        calls.push(idx);
        const factory = scripts[idx];
        if (!factory) {
          throw new Error(`unexpected startIndex ${idx}`);
        }
        return factory();
      }),
      ...(getInfo ? { getInfo: vi.fn(getInfo) } : {}),
    },
  } as unknown as World;
  return { world, calls };
}

describe('createReconnectingFramedStream', () => {
  afterEach(() => {
    setWorld(undefined as unknown as World);
  });

  it('passes through complete frames and closes cleanly on EOF', async () => {
    const { world, calls } = makeWorldWithScriptedStreams({
      0: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(1) },
          { kind: 'value', value: payloadFrame(2) },
          { kind: 'value', value: payloadFrame(3) },
          { kind: 'close' },
        ]),
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(1), payloadFrame(2), payloadFrame(3)]);
    expect(calls).toEqual([0]);
  });

  it('forwards a frame delivered across multiple reads', async () => {
    const full = payloadFrame(42);
    const { world } = makeWorldWithScriptedStreams({
      0: () =>
        scriptedStream([
          // Split frame into 3 byte-level reads to prove boundary-aware
          // buffering works regardless of transport chunking.
          { kind: 'value', value: full.slice(0, 2) },
          { kind: 'value', value: full.slice(2, 4) },
          { kind: 'value', value: full.slice(4) },
          { kind: 'close' },
        ]),
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual(full);
  });

  it('reconnects with startIndex = consumed count on upstream error', async () => {
    const { world, calls } = makeWorldWithScriptedStreams({
      0: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(1) },
          { kind: 'value', value: payloadFrame(2) },
          // Simulate server 2-minute abort mid-frame: deliver the first
          // 3 bytes of a frame then error. The wrapper should discard
          // those partial bytes and reopen at the right index.
          { kind: 'value', value: payloadFrame(3).slice(0, 3) },
          { kind: 'error', err: new Error('max-duration abort') },
        ]),
      2: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(3) },
          { kind: 'value', value: payloadFrame(4) },
          { kind: 'close' },
        ]),
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([
      payloadFrame(1),
      payloadFrame(2),
      payloadFrame(3),
      payloadFrame(4),
    ]);
    // First connection: startIndex=0. After 2 frames consumed, reconnect
    // opens a fresh stream at startIndex=2.
    expect(calls).toEqual([0, 2]);
  });

  it('retries the reopen itself against the budget instead of failing fatally', async () => {
    // After 2 frames the connection drops (read error → reconnect at index 2).
    // The first *reopen* attempt also fails — the server is briefly
    // unavailable during the reconnect window. That transient failure of the
    // reopen is the exact blip this wrapper exists to survive, so it must be
    // counted against the budget and retried, not treated as fatal. The
    // second reopen succeeds and the stream completes.
    const calls: number[] = [];
    let reopenAttempts = 0;
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(
          async (_runId: string, _name: string, startIndex?: number) => {
            const idx = startIndex ?? 0;
            calls.push(idx);
            if (idx === 0) {
              return scriptedStream([
                { kind: 'value', value: payloadFrame(1) },
                { kind: 'value', value: payloadFrame(2) },
                { kind: 'error', err: new Error('max-duration abort') },
              ]);
            }
            // Reopen at index 2: throw on the first attempt, succeed on the next.
            reopenAttempts++;
            if (reopenAttempts === 1) {
              throw new Error('reopen failed: server briefly unavailable');
            }
            return scriptedStream([
              { kind: 'value', value: payloadFrame(3) },
              { kind: 'close' },
            ]);
          }
        ),
      },
    } as unknown as World;
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    // The failed reopen did not surface to the consumer; the stream recovered.
    expect(chunks).toEqual([payloadFrame(1), payloadFrame(2), payloadFrame(3)]);
    // index 0 once, then index 2 twice — the failed reopen and the retry both
    // resume from the same position.
    expect(calls).toEqual([0, 2, 2]);
  });

  it('surfaces retention expiry from a reconnect without retrying it', async () => {
    const expired = new StreamExpiredError(
      'stream expired',
      RUN_ID,
      's',
      new Date('2026-08-10T14:40:00.000Z')
    );
    let calls = 0;
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(async () => {
          calls++;
          if (calls === 1) {
            return scriptedStream([
              { kind: 'value', value: payloadFrame(1) },
              { kind: 'error', err: new Error('connection dropped') },
            ]);
          }
          throw expired;
        }),
      },
    } as unknown as World;
    setWorld(world);

    const reader = createReconnectingFramedStream(RUN_ID, 's', 0).getReader();
    expect((await reader.read()).value).toEqual(payloadFrame(1));
    await expect(reader.read()).rejects.toBe(expired);
    expect(calls).toBe(2);
  });

  it('respects an initial non-zero startIndex on reconnect', async () => {
    const { world, calls } = makeWorldWithScriptedStreams({
      10: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(10) },
          { kind: 'error', err: new Error('abort') },
        ]),
      11: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(11) },
          { kind: 'close' },
        ]),
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 10);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(10), payloadFrame(11)]);
    expect(calls).toEqual([10, 11]);
  });

  it('does not reconnect when startIndex is negative', async () => {
    const { world, calls } = makeWorldWithScriptedStreams({
      [-5]: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(99) },
          { kind: 'error', err: new Error('abort') },
        ]),
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', -5);
    await expect(readAll(stream)).rejects.toThrow(/abort/);
    expect(calls).toEqual([-5]);
  });

  it('cancel aborts the upstream reader', async () => {
    const cancelSpy = vi.fn();
    const { world } = makeWorldWithScriptedStreams({
      0: () => {
        // Keep the upstream pending after the first value so cancel
        // actually has a live stream to abort; an auto-closed upstream
        // would swallow the cancel per web-streams spec.
        let pulls = 0;
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (pulls++ === 0) {
              controller.enqueue(payloadFrame(1));
              return;
            }
            await new Promise(() => {}); // hang forever
          },
          cancel(reason) {
            cancelSpy(reason);
          },
        });
      },
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    await reader.cancel('client abort');

    expect(cancelSpy).toHaveBeenCalled();
  });

  it('does not reconnect when canceled during completion verification', async () => {
    const infoStarted = Promise.withResolvers<void>();
    const infoGate = Promise.withResolvers<void>();
    const { world, calls } = makeWorldWithScriptedStreams(
      {
        0: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(1) },
            { kind: 'close' },
          ]),
      },
      async () => {
        infoStarted.resolve();
        await infoGate.promise;
        return { tailIndex: 0, done: false };
      }
    );
    setWorld(world);

    const reader = createReconnectingFramedStream(RUN_ID, 's', 0).getReader();
    expect((await reader.read()).value).toEqual(payloadFrame(1));
    const pendingRead = reader.read();
    await infoStarted.promise;

    await reader.cancel('client abort');
    infoGate.resolve();
    await pendingRead;

    expect(calls).toEqual([0]);
  });

  it('cancels a reconnect source acquired after the consumer cancels', async () => {
    const reconnectStarted = Promise.withResolvers<void>();
    const reconnectGate = Promise.withResolvers<void>();
    const cancelSpy = vi.fn();
    let connections = 0;
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(async () => {
          connections++;
          if (connections === 1) {
            return scriptedStream([
              { kind: 'value', value: payloadFrame(1) },
              { kind: 'error', err: new Error('connection dropped') },
            ]);
          }
          reconnectStarted.resolve();
          await reconnectGate.promise;
          return new ReadableStream<Uint8Array>({
            async pull() {
              await new Promise(() => {});
            },
            cancel(reason) {
              cancelSpy(reason);
            },
          });
        }),
      },
    } as unknown as World;
    setWorld(world);

    const reader = createReconnectingFramedStream(RUN_ID, 's', 0).getReader();
    expect((await reader.read()).value).toEqual(payloadFrame(1));
    const pendingRead = reader.read();
    await reconnectStarted.promise;

    await reader.cancel('client abort');
    reconnectGate.resolve();
    await pendingRead;

    await vi.waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith('client abort');
    });
    expect(world.streams.get).toHaveBeenCalledTimes(2);
  });

  it('stops retrying when a pending reconnect rejects after cancellation', async () => {
    const reconnectStarted = Promise.withResolvers<void>();
    const reconnectGate = Promise.withResolvers<void>();
    let connections = 0;
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(async () => {
          connections++;
          if (connections === 1) {
            return scriptedStream([
              { kind: 'value', value: payloadFrame(1) },
              { kind: 'error', err: new Error('connection dropped') },
            ]);
          }
          reconnectStarted.resolve();
          await reconnectGate.promise;
          throw new Error('reconnect failed');
        }),
      },
    } as unknown as World;
    setWorld(world);

    const reader = createReconnectingFramedStream(RUN_ID, 's', 0).getReader();
    expect((await reader.read()).value).toEqual(payloadFrame(1));
    const pendingRead = reader.read();
    await reconnectStarted.promise;

    await reader.cancel('client abort');
    reconnectGate.resolve();
    await pendingRead;

    expect(world.streams.get).toHaveBeenCalledTimes(2);
  });

  it('emits every complete frame packed into a single read', async () => {
    // One transport read carrying three back-to-back frames must surface as
    // three separate downstream chunks — exercises the inner drain loop.
    const packed = new Uint8Array([
      ...payloadFrame(1),
      ...payloadFrame(2),
      ...payloadFrame(3),
    ]);
    const { world } = makeWorldWithScriptedStreams({
      0: () =>
        scriptedStream([{ kind: 'value', value: packed }, { kind: 'close' }]),
    });
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(1), payloadFrame(2), payloadFrame(3)]);
  });

  it('starts key resolution concurrently with the first stream GET', async () => {
    let resolveStream: (stream: ReadableStream<Uint8Array>) => void;
    const streamPromise = new Promise<ReadableStream<Uint8Array>>((resolve) => {
      resolveStream = resolve;
    });
    let resolveKey: () => void;
    const keyPromise = new Promise<void>((resolve) => {
      resolveKey = resolve;
    });
    const get = vi.fn().mockReturnValue(streamPromise);
    const prefetchKey = vi.fn().mockReturnValue(keyPromise);
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      streams: { get },
    } as unknown as World);

    const read = readAll(
      createReconnectingFramedStream(RUN_ID, 's', 0, prefetchKey)
    );
    await vi.waitFor(() => {
      expect(get).toHaveBeenCalledOnce();
      expect(prefetchKey).toHaveBeenCalledOnce();
    });

    resolveKey?.();
    resolveStream?.(
      scriptedStream([
        { kind: 'value', value: payloadFrame(7) },
        { kind: 'close' },
      ])
    );
    await expect(read).resolves.toEqual([payloadFrame(7)]);
  });

  it('finishes key resolution before the first raw frame', async () => {
    let releaseFrame: () => void;
    const frameReady = new Promise<void>((resolve) => {
      releaseFrame = resolve;
    });
    const prefetchKey = vi.fn().mockResolvedValue(undefined);
    const { world } = makeWorldWithScriptedStreams({
      0: () =>
        new ReadableStream({
          async pull(controller) {
            await frameReady;
            controller.enqueue(payloadFrame(7));
            controller.close();
          },
        }),
    });
    setWorld(world);

    const read = readAll(
      createReconnectingFramedStream(RUN_ID, 's', 0, prefetchKey)
    );
    await vi.waitFor(() => expect(prefetchKey).toHaveBeenCalledOnce());
    // The resolver has already settled by the time the raw frame is released.
    await Promise.resolve();
    releaseFrame?.();
    await expect(read).resolves.toEqual([payloadFrame(7)]);
    expect(prefetchKey).toHaveBeenCalledOnce();
  });

  it('prefetches one key promise across reconnects', async () => {
    const prefetchKey = vi.fn().mockResolvedValue(undefined);
    const { world, calls } = makeWorldWithScriptedStreams({
      0: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(1) },
          { kind: 'error', err: new Error('connection reset') },
        ]),
      1: () =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(2) },
          { kind: 'close' },
        ]),
    });
    setWorld(world);

    await expect(
      readAll(createReconnectingFramedStream(RUN_ID, 's', 0, prefetchKey))
    ).resolves.toEqual([payloadFrame(1), payloadFrame(2)]);
    expect(calls).toEqual([0, 1]);
    expect(prefetchKey).toHaveBeenCalledOnce();
  });

  it('keeps a stream GET failure primary when its speculative key lookup also fails', async () => {
    const streamError = new Error('stream connection failed');
    const keyError = new Error('key lookup failed');
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      streams: { get: vi.fn().mockRejectedValue(streamError) },
    } as unknown as World);

    await expect(
      readAll(
        createReconnectingFramedStream(RUN_ID, 's', -1, () =>
          Promise.reject(keyError)
        )
      )
    ).rejects.toThrow('stream connection failed');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('observes a rejected speculative key lookup after cancellation', async () => {
    const keyError = new Error('key lookup failed');
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    const stream = createReconnectingFramedStream(RUN_ID, 's', 0, () =>
      Promise.reject(keyError)
    );
    const reader = stream.getReader();
    const pending = reader.read();
    await reader.cancel();
    await expect(pending).resolves.toMatchObject({ done: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('cancels an acquired underlying reader while a prefetched key is pending', async () => {
    let cancelCount = 0;
    let resolveKey: () => void;
    const prefetchKey = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        resolveKey = resolve;
      })
    );
    const source = new ReadableStream<Uint8Array>({
      pull() {
        // Keep the first raw read pending until the consumer cancels.
      },
      cancel() {
        cancelCount++;
      },
    });
    const get = vi.fn().mockResolvedValue(source);
    setWorld({
      specVersion: SPEC_VERSION_CURRENT,
      streams: { get },
    } as unknown as World);

    const reader = createReconnectingFramedStream(
      RUN_ID,
      's',
      0,
      prefetchKey
    ).getReader();
    const pendingRead = reader.read();
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    await reader.cancel();
    await expect(pendingRead).resolves.toMatchObject({ done: true });
    expect(cancelCount).toBe(1);
    resolveKey?.();
  });

  it('threads runId through to streams.get', async () => {
    const getSpy = vi.fn(
      async (_runId: string, _name: string, _startIndex?: number) =>
        scriptedStream([
          { kind: 'value', value: payloadFrame(7) },
          { kind: 'close' },
        ])
    );
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: { get: getSpy },
    } as unknown as World;
    setWorld(world);

    const stream = createReconnectingFramedStream('run-abc', 'my-stream', 3);
    await readAll(stream);

    expect(getSpy).toHaveBeenCalledWith('run-abc', 'my-stream', 3);
  });

  it('errors after the maximum consecutive reconnects with no progress', async () => {
    // Every connection errors before delivering a frame, so no forward
    // progress is ever made. The wrapper must give up rather than reconnect
    // forever.
    const calls: number[] = [];
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(
          async (_runId: string, _name: string, startIndex?: number) => {
            calls.push(startIndex ?? 0);
            return scriptedStream([
              { kind: 'error', err: new Error('always fails') },
            ]);
          }
        ),
      },
    } as unknown as World;
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const error = await readAll(stream).catch((cause: unknown) => cause);
    expect(StreamError.is(error)).toBe(true);
    expect(error).toHaveProperty(
      'message',
      expect.stringMatching(/exceeded maximum reconnection attempts/)
    );
    // Initial connect + one connect per allowed reconnect; the following
    // reconnect throws before opening another stream.
    expect(calls).toHaveLength(FRAMED_STREAM_MAX_RECONNECTS + 1);
    // No progress ⇒ every attempt resumes from the original index.
    expect(calls.every((i) => i === 0)).toBe(true);
  });

  it('resets the reconnect budget after forward progress', async () => {
    // Deliver exactly one frame per connection and then error, far more
    // times than the consecutive-failure cap. Because every reconnect makes
    // progress, the budget resets and the stream must NOT be capped — it
    // completes once a connection finally closes cleanly. Without the reset
    // this would throw at FRAMED_STREAM_MAX_RECONNECTS.
    const lastIndex = FRAMED_STREAM_MAX_RECONNECTS + 5;
    const calls: number[] = [];
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(
          async (_runId: string, _name: string, startIndex?: number) => {
            const idx = startIndex ?? 0;
            calls.push(idx);
            // Payload encodes the absolute index so ordering can be asserted.
            return scriptedStream([
              { kind: 'value', value: payloadFrame(idx) },
              idx < lastIndex
                ? { kind: 'error', err: new Error('transient') }
                : { kind: 'close' },
            ]);
          }
        ),
      },
    } as unknown as World;
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    // One frame per index 0..lastIndex inclusive, in order.
    expect(chunks.map((c) => c[FRAME_HEADER_SIZE])).toEqual(
      Array.from({ length: lastIndex + 1 }, (_, i) => i)
    );
    // Reconnected once per error — well beyond the cap — without erroring,
    // and each reconnect resumed at the next index.
    expect(calls.length).toBeGreaterThan(FRAMED_STREAM_MAX_RECONNECTS + 1);
    expect(calls).toEqual(Array.from({ length: lastIndex + 1 }, (_, i) => i));
  });

  it('reconnects when a clean EOF arrives before the stream is complete', async () => {
    // Infrastructure can normalize a mid-stream abort into a graceful EOF
    // (production shape: the server's max-duration cut reaches the client as
    // a clean close). The wrapper must verify completion instead of trusting
    // the EOF, and resume from the next chunk.
    let infoCalls = 0;
    const { world, calls } = makeWorldWithScriptedStreams(
      {
        0: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(1) },
            { kind: 'value', value: payloadFrame(2) },
            { kind: 'close' },
          ]),
        2: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(3) },
            { kind: 'close' },
          ]),
      },
      async () => {
        infoCalls++;
        // Not complete at the first EOF; complete (3 chunks) at the second.
        return infoCalls === 1
          ? { tailIndex: 1, done: false }
          : { tailIndex: 2, done: true };
      }
    );
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(1), payloadFrame(2), payloadFrame(3)]);
    expect(calls).toEqual([0, 2]);
    expect(infoCalls).toBe(2);
  });

  it('reconnects when a completed stream EOFs short of its tail', async () => {
    // The stream IS complete, but this session was cut mid-body: delivered
    // frames don't cover every chunk up to `done`. Trusting the EOF here
    // silently loses the tail.
    const { world, calls } = makeWorldWithScriptedStreams(
      {
        0: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(1) },
            { kind: 'close' },
          ]),
        1: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(2) },
            { kind: 'close' },
          ]),
      },
      async () => ({ tailIndex: 1, done: true })
    );
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(1), payloadFrame(2)]);
    expect(calls).toEqual([0, 1]);
  });

  it('closes on EOF when metadata confirms completion', async () => {
    const { world, calls } = makeWorldWithScriptedStreams(
      {
        0: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(1) },
            { kind: 'value', value: payloadFrame(2) },
            { kind: 'close' },
          ]),
      },
      async () => ({ tailIndex: 1, done: true })
    );
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(1), payloadFrame(2)]);
    expect(calls).toEqual([0]);
  });

  it('trusts EOF when stream metadata is unavailable', async () => {
    // A transient getInfo failure must not turn a healthy completion into an
    // error or a reconnect loop — fall back to the legacy trust-the-EOF
    // behavior.
    const { world, calls } = makeWorldWithScriptedStreams(
      {
        0: () =>
          scriptedStream([
            { kind: 'value', value: payloadFrame(1) },
            { kind: 'close' },
          ]),
      },
      async () => {
        throw new Error('metadata unavailable');
      }
    );
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    const chunks = await readAll(stream);

    expect(chunks).toEqual([payloadFrame(1)]);
    expect(calls).toEqual([0]);
  });

  it('gives up after the reconnect budget when EOF stays unverified', async () => {
    // A server that keeps clean-EOFing an incomplete stream without ever
    // making progress must exhaust the consecutive-reconnect budget, not
    // loop forever.
    const { world, calls } = makeWorldWithScriptedStreams(
      {
        0: () => scriptedStream([{ kind: 'close' }]),
      },
      // Nothing written yet: an idle stream, not a hole below the tail.
      async () => ({ tailIndex: -1, done: false })
    );
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    await expect(readAll(stream)).rejects.toThrow(
      /exceeded maximum reconnection attempts/
    );
    expect(calls).toHaveLength(FRAMED_STREAM_MAX_RECONNECTS + 1);
    expect(calls.every((i) => i === 0)).toBe(true);
  });

  it('errors at the absolute backstop when a world ignores startIndex and loops forever', async () => {
    // Pathological world: ignores startIndex and always re-delivers a frame
    // then errors. Every reconnect "makes progress", so the consecutive cap
    // never trips — only the absolute total backstop can stop the loop. This
    // guards against a misbehaving backend turning reconnect into a hang.
    let calls = 0;
    const world = {
      specVersion: SPEC_VERSION_CURRENT,
      streams: {
        get: vi.fn(async () => {
          calls++;
          return scriptedStream([
            { kind: 'value', value: payloadFrame(0) },
            { kind: 'error', err: new Error('always errors after one frame') },
          ]);
        }),
      },
    } as unknown as World;
    setWorld(world);

    const stream = createReconnectingFramedStream(RUN_ID, 's', 0);
    await expect(readAll(stream)).rejects.toThrow(
      /exceeded maximum total reconnection attempts/
    );
    // Initial connect + one connect per allowed total reconnect; the next
    // reconnect throws before opening another stream.
    expect(calls).toBe(FRAMED_STREAM_MAX_TOTAL_RECONNECTS + 1);
  });
  describe('a hole below the known tail (#4306)', () => {
    // The stream's metadata reports chunks through index 5, but chunk 2 is
    // missing server-side. The live read delivers 0..1, and every session
    // opened at index 2 stays open until the server's max duration (~2 min in
    // production) and ends without delivering a frame. Reconnecting from the
    // same index can never make progress, so the reader must fail fast with
    // an error naming the missing index instead of burning the whole
    // consecutive-reconnect budget (~50 sessions, well over an hour).
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A session the server holds open for its max duration. */
    const held = { kind: 'elapse', ms: 120_000 } as const;
    /** A session that ends right away, as during a brief server blip. */
    const quick = {
      kind: 'elapse',
      ms: FRAMED_STREAM_MIN_STALL_SESSION_MS - 1,
    } as const;

    const ends = [
      ['a clean EOF', { kind: 'close' }],
      ['an errored body', { kind: 'error', err: new Error('max duration') }],
    ] as const;

    for (const [label, end] of ends) {
      it(`fails fast when every session at the hole ends with ${label}`, async () => {
        const { world, calls } = makeWorldWithScriptedStreams(
          {
            0: () =>
              scriptedStream([
                { kind: 'value', value: payloadFrame(0) },
                { kind: 'value', value: payloadFrame(1) },
                held,
                end,
              ]),
            2: () => scriptedStream([held, end]),
          },
          async () => ({ tailIndex: 5, done: false })
        );
        setWorld(world);

        const reader = createReconnectingFramedStream(
          RUN_ID,
          's',
          0
        ).getReader();
        expect((await reader.read()).value).toEqual(payloadFrame(0));
        expect((await reader.read()).value).toEqual(payloadFrame(1));
        const error = await reader.read().catch((cause: unknown) => cause);

        expect(StreamError.is(error)).toBe(true);
        expect(error).toHaveProperty(
          'message',
          expect.stringMatching(/index 2.*tail index 5.*startIndex 3/)
        );
        // The session that delivered 0..1 then idled is not a stall; the
        // sessions opened at index 2 are.
        expect(calls.filter((i) => i === 2)).toHaveLength(
          FRAMED_STREAM_MAX_STALLS_BELOW_TAIL
        );
      });
    }

    it('fails fast again at each of two adjacent holes, so a consumer can step past both', async () => {
      // Chunks 2 and 3 are both missing (production has shown adjacent
      // missing indices). Resuming at index + 1 lands on the second hole,
      // which must fail the same bounded way, naming its own index, rather
      // than wait out the general reconnect budget. Resuming past it reads
      // the rest of the stream.
      const { world, calls } = makeWorldWithScriptedStreams(
        {
          0: () =>
            scriptedStream([
              { kind: 'value', value: payloadFrame(0) },
              { kind: 'value', value: payloadFrame(1) },
              held,
              { kind: 'error', err: new Error('max duration') },
            ]),
          2: () => scriptedStream([held, { kind: 'close' }]),
          3: () => scriptedStream([held, { kind: 'close' }]),
          4: () =>
            scriptedStream([
              { kind: 'value', value: payloadFrame(4) },
              { kind: 'value', value: payloadFrame(5) },
              { kind: 'close' },
            ]),
        },
        async () => ({ tailIndex: 5, done: true })
      );
      setWorld(world);

      // Consumer loop: on a hole error, resume after the index it names.
      const resumeAfterHole = /read from startIndex (\d+)/;
      const delivered: Uint8Array[] = [];
      const holes: number[] = [];
      let startIndex: number | undefined = 0;
      while (startIndex !== undefined) {
        const error = await readInto(
          createReconnectingFramedStream(RUN_ID, 's', startIndex),
          delivered
        );
        if (error === undefined) break;
        expect(StreamError.is(error)).toBe(true);
        const next = resumeAfterHole.exec((error as Error).message);
        expect(next).not.toBeNull();
        startIndex = Number(next?.[1]);
        holes.push(startIndex - 1);
      }

      expect(holes).toEqual([2, 3]);
      expect(delivered).toEqual([0, 1, 4, 5].map(payloadFrame));
      expect(calls.filter((i) => i === 2)).toHaveLength(
        FRAMED_STREAM_MAX_STALLS_BELOW_TAIL
      );
      expect(calls.filter((i) => i === 3)).toHaveLength(
        FRAMED_STREAM_MAX_STALLS_BELOW_TAIL
      );
    });

    it('does not count sessions that end quickly as stalls', async () => {
      // A brief server blip below the tail: several sessions at index 2 end
      // with no data almost immediately, then the chunk is served. A hole
      // session stays open for the server's max duration, so these are
      // retried against the general reconnect budget instead.
      const blips = FRAMED_STREAM_MAX_STALLS_BELOW_TAIL * 3;
      let atTwo = 0;
      const { world } = makeWorldWithScriptedStreams(
        {
          0: () =>
            scriptedStream([
              { kind: 'value', value: payloadFrame(0) },
              { kind: 'value', value: payloadFrame(1) },
              { kind: 'error', err: new Error('blip') },
            ]),
          2: () =>
            ++atTwo <= blips
              ? scriptedStream([
                  quick,
                  atTwo % 2
                    ? { kind: 'close' }
                    : { kind: 'error', err: new Error('blip') },
                ])
              : scriptedStream([{ kind: 'value', value: payloadFrame(2) }]),
        },
        async () => ({ tailIndex: 2, done: true })
      );
      setWorld(world);

      const chunks = await readAll(
        createReconnectingFramedStream(RUN_ID, 's', 0)
      );
      expect(chunks).toEqual([0, 1, 2].map(payloadFrame));
      expect(atTwo).toBe(blips + 1);
    });

    it('does not treat a chunk cut mid-frame as a hole', async () => {
      // Chunk 2 is large and every early session is cut partway through it.
      // The server is serving the chunk, so this is slow progress, not a hole.
      const big = encodeFrame(new Uint8Array(64).fill(2));
      let atTwo = 0;
      const { world } = makeWorldWithScriptedStreams(
        {
          0: () =>
            scriptedStream([
              { kind: 'value', value: payloadFrame(0) },
              { kind: 'value', value: payloadFrame(1) },
              { kind: 'error', err: new Error('cut') },
            ]),
          2: () =>
            ++atTwo <= 5
              ? scriptedStream([
                  { kind: 'value', value: big.slice(0, 20) },
                  held,
                  { kind: 'error', err: new Error('cut') },
                ])
              : scriptedStream([{ kind: 'value', value: big }]),
        },
        async () => ({ tailIndex: 2, done: true })
      );
      setWorld(world);

      const chunks = await readAll(
        createReconnectingFramedStream(RUN_ID, 's', 0)
      );
      expect(chunks).toEqual([payloadFrame(0), payloadFrame(1), big]);
      expect(atTwo).toBe(6);
    });

    it('counts only consecutive stalls, resetting when a session delivers', async () => {
      // Two stalls at index 2, then chunk 2 arrives; two more stalls at
      // index 3, then chunk 3 arrives. Four stalls in total, but never three
      // in a row, so the read completes.
      const seen: Record<number, number> = {};
      const stallTwiceThen = (idx: number) => () => {
        seen[idx] = (seen[idx] ?? 0) + 1;
        return seen[idx] <= 2
          ? scriptedStream([held, { kind: 'close' }])
          : scriptedStream([{ kind: 'value', value: payloadFrame(idx) }]);
      };
      const { world, calls } = makeWorldWithScriptedStreams(
        {
          0: () =>
            scriptedStream([
              { kind: 'value', value: payloadFrame(0) },
              { kind: 'value', value: payloadFrame(1) },
            ]),
          2: stallTwiceThen(2),
          3: stallTwiceThen(3),
        },
        async () => ({ tailIndex: 3, done: true })
      );
      setWorld(world);

      const chunks = await readAll(
        createReconnectingFramedStream(RUN_ID, 's', 0)
      );
      expect(chunks).toEqual([0, 1, 2, 3].map(payloadFrame));
      expect(calls).toEqual([0, 2, 2, 2, 3, 3, 3]);
    });

    it('keeps waiting when the session is idle at the tail', async () => {
      // Position 2 with tail 1: the reader is caught up and waiting for new
      // chunks, which is not a hole. The next session delivers.
      let infoCalls = 0;
      const { world, calls } = makeWorldWithScriptedStreams(
        {
          0: () =>
            scriptedStream([
              { kind: 'value', value: payloadFrame(0) },
              { kind: 'value', value: payloadFrame(1) },
              { kind: 'close' },
            ]),
          2: () =>
            calls.filter((i) => i === 2).length < 5
              ? scriptedStream([held, { kind: 'close' }])
              : scriptedStream([
                  { kind: 'value', value: payloadFrame(2) },
                  { kind: 'close' },
                ]),
        },
        async () => {
          infoCalls++;
          return calls.filter((i) => i === 2).length < 5
            ? { tailIndex: 1, done: false }
            : { tailIndex: 2, done: true };
        }
      );
      setWorld(world);

      const chunks = await readAll(
        createReconnectingFramedStream(RUN_ID, 's', 0)
      );
      expect(chunks).toEqual([
        payloadFrame(0),
        payloadFrame(1),
        payloadFrame(2),
      ]);
      expect(calls.filter((i) => i === 2)).toHaveLength(5);
      expect(infoCalls).toBeGreaterThan(0);
    });
  });
});
