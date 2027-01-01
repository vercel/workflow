import { ulid } from 'ulid';
import { describe, expect, test } from 'vitest';
import type { Streamer } from '../interfaces.js';
import type { StreamChunk } from '../shared.js';

/**
 * Conformance for a World's `streams` (the `Streamer` interface), whether the
 * World implements it or a composed World replaces it with its own.
 *
 * What the runtime relies on, whatever the streamer stores chunks in:
 *
 * - A stream's chunks are numbered from 0, densely, in the order their writes
 *   committed. `getChunks`, `get(startIndex)` and `getInfo` agree on that
 *   numbering, including when several writers append to one stream at once.
 * - `getInfo().tailIndex` is the index of the last DATA chunk (`-1` when there
 *   is none), and `done` is whether the stream was closed. Closing a stream
 *   adds no chunk: whatever marker the streamer stores for the end does not
 *   move `tailIndex` and is never delivered as data. The runtime's
 *   reconnecting reader treats a read as complete only once
 *   `done && startIndex + chunksDelivered > tailIndex`; a `tailIndex` that
 *   counts the end marker makes every finished read reconnect until it runs
 *   out of attempts.
 * - `get(runId, name, startIndex)` delivers the bytes of every chunk from
 *   `startIndex` on, in order, waits for chunks written later, and ends once
 *   the stream is closed and every chunk was delivered, including when
 *   `startIndex` is at or past the end. A negative `startIndex` counts back
 *   from the number of chunks written when the read starts, clamped to 0.
 *   Chunk boundaries need not survive `get()`; only the bytes and their order
 *   do.
 * - `writeMulti` appends its chunks in order, one index each, as one group.
 * - `close` is idempotent, and a chunk written after it is never delivered
 *   and never counted.
 * - A stream can be written, closed and read for a run id the World has no
 *   run for (the runtime's health check does so).
 * - `list(runId)` names every stream written for the run.
 *
 * Chunks are written as length-prefixed frames, as the runtime writes them,
 * so the suite can count the chunks a `get()` delivered the way the runtime's
 * reader does.
 *
 * Import it from a World's own test file and call it at module level: in this
 * repository by relative path, like the other test-support modules, and from
 * a published World as `@workflow/world/test-support/streams-conformance.js`.
 */
export interface StreamsConformanceOptions {
  /** Describe-block name, usually the World's name. */
  name: string;
  /** The streams under test. Called once per test. */
  streams: () => Streamer['streams'];
  /**
   * A second `streams` over the same backing store as the one passed in (for
   * example a second instance on the same database), used as the second
   * writer and as a reader in another process would be. Omit when the
   * streamer cannot have two instances over one store; the tests then use the
   * first instance for both.
   */
  secondStreams?: (first: Streamer['streams']) => Streamer['streams'];
  /**
   * The run id a test writes its streams under. Defaults to a fresh
   * `wrun_<ulid>` with no stored run; return the id of a created run when the
   * streamer requires one.
   */
  newRunId?: () => string | Promise<string>;
  /**
   * How long a `get()` may take to deliver what a test expects before the
   * test fails. Defaults to 10 seconds.
   */
  readTimeoutMs?: number;
}

const FRAME_HEADER_SIZE = 4;

/** One chunk as the runtime writes it: a 4-byte big-endian length, then the payload. */
function frame(payload: string): Uint8Array {
  const body = new TextEncoder().encode(payload);
  const out = new Uint8Array(FRAME_HEADER_SIZE + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, FRAME_HEADER_SIZE);
  return out;
}

/** Complete frames at the start of `bytes`, plus any incomplete trailing bytes. */
function parseFrames(bytes: Uint8Array): {
  frames: string[];
  trailingBytes: number;
} {
  const frames: string[] = [];
  let offset = 0;
  while (offset + FRAME_HEADER_SIZE <= bytes.length) {
    const length = new DataView(
      bytes.buffer,
      bytes.byteOffset + offset,
      FRAME_HEADER_SIZE
    ).getUint32(0, false);
    const end = offset + FRAME_HEADER_SIZE + length;
    if (end > bytes.length) break;
    frames.push(
      new TextDecoder().decode(bytes.subarray(offset + FRAME_HEADER_SIZE, end))
    );
    offset = end;
  }
  return { frames, trailingBytes: bytes.length - offset };
}

/** The payloads of the frames in `bytes`, in order. */
function unframe(bytes: Uint8Array): string[] {
  const { frames, trailingBytes } = parseFrames(bytes);
  if (trailingBytes !== 0) {
    throw new Error(
      `get() delivered ${trailingBytes} trailing byte(s) that are not a whole chunk`
    );
  }
  return frames;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const labels = (prefix: string, count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => `${prefix}${from + i}`);

/**
 * A `get()` read in the background: the frames delivered so far, and a
 * promise that settles when the stream ends (or fails on timeout).
 */
function startRead(stream: ReadableStream<Uint8Array>, timeoutMs: number) {
  const reader = stream.getReader();
  const received: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `get() did not end within ${timeoutMs} ms; it delivered ${JSON.stringify(describePartial(concat(received)))}`
        )
      );
      void reader.cancel().catch(() => {});
    }, timeoutMs);
  });
  const ended = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return unframe(concat(received));
      if (value) received.push(value);
    }
  })();
  // Observed so a read that fails after a timeout or cancel is not unhandled.
  ended.catch(() => {});
  const settled = Promise.race([ended, timedOut]).finally(() =>
    clearTimeout(timer)
  );
  settled.catch(() => {});
  return {
    frames: () => parseFrames(concat(received)).frames,
    describe: () => describePartial(concat(received)),
    ended: settled,
    cancel: () => {
      clearTimeout(timer);
      return reader.cancel();
    },
  };
}

function describePartial(bytes: Uint8Array): string[] {
  const { frames, trailingBytes } = parseFrames(bytes);
  return trailingBytes === 0
    ? frames
    : [...frames, `<${trailingBytes} trailing bytes>`];
}

async function waitUntil(
  condition: () => boolean,
  timeoutMs: number,
  describeState: () => string
) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs} ms: ${describeState()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function streamsConformance(options: StreamsConformanceOptions): void {
  const timeoutMs = options.readTimeoutMs ?? 10_000;
  // Long enough for the slowest test's reads and writes on a real database.
  const testTimeout = timeoutMs * 3;
  const newRunId = options.newRunId ?? (() => `wrun_${ulid()}`);
  // Stream names are global in the runtime, unique by construction (a run's
  // own streams embed its id), so a streamer may key on the name alone.
  const newName = () => `strm_${ulid()}_user`;

  async function setup() {
    const streams = options.streams();
    const second = options.secondStreams?.(streams) ?? streams;
    return { streams, second, runId: await newRunId(), name: newName() };
  }

  async function writeAll(
    streams: Streamer['streams'],
    runId: string,
    name: string,
    payloads: string[]
  ) {
    for (const payload of payloads) {
      await streams.write(runId, name, frame(payload));
    }
  }

  async function allChunks(
    streams: Streamer['streams'],
    runId: string,
    name: string,
    limit = 100
  ) {
    const chunks: StreamChunk[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await streams.getChunks(runId, name, { cursor, limit });
      chunks.push(...page.data);
      if (!page.hasMore) return { chunks, done: page.done };
      expect(page.cursor).toEqual(expect.any(String));
      cursor = page.cursor ?? undefined;
    }
  }

  const payloadsOf = (chunks: StreamChunk[]) =>
    chunks.map((chunk) => unframe(chunk.data)[0]);

  async function readToEnd(
    streams: Streamer['streams'],
    runId: string,
    name: string,
    startIndex?: number
  ) {
    return startRead(await streams.get(runId, name, startIndex), timeoutMs)
      .ended;
  }

  describe(`streams conformance (${options.name})`, () => {
    test(
      'an unwritten stream has tailIndex -1 and is not done',
      async () => {
        const { streams, runId, name } = await setup();
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: -1,
          done: false,
        });
        const page = await streams.getChunks(runId, name);
        expect(page).toMatchObject({ data: [], hasMore: false, done: false });
      },
      testTimeout
    );

    test(
      'tailIndex is the index of the last chunk, and chunks read back in write order',
      async () => {
        const { streams, runId, name } = await setup();
        await writeAll(streams, runId, name, ['a', 'b', 'c']);
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: 2,
          done: false,
        });
        const { chunks, done } = await allChunks(streams, runId, name);
        expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
        expect(payloadsOf(chunks)).toEqual(['a', 'b', 'c']);
        expect(done).toBe(false);
      },
      testTimeout
    );

    test(
      'closing adds no chunk: tailIndex stays at the last data chunk and done becomes true',
      async () => {
        const { streams, runId, name } = await setup();
        await writeAll(streams, runId, name, ['a', 'b', 'c']);
        await streams.close(runId, name);
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: 2,
          done: true,
        });
        const { chunks, done } = await allChunks(streams, runId, name);
        expect(payloadsOf(chunks)).toEqual(['a', 'b', 'c']);
        expect(done).toBe(true);
      },
      testTimeout
    );

    test(
      'a closed stream with no chunks has tailIndex -1, is done, and reads as empty',
      async () => {
        const { streams, runId, name } = await setup();
        await streams.close(runId, name);
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: -1,
          done: true,
        });
        expect(await readToEnd(streams, runId, name)).toEqual([]);
        expect(await streams.getChunks(runId, name)).toMatchObject({
          data: [],
          hasMore: false,
          done: true,
        });
      },
      testTimeout
    );

    // The check the runtime's reconnecting reader makes when a read ends
    // (`isVerifiedComplete` in @workflow/core): from any start index, a read
    // of a closed stream delivers exactly the chunks above it, then ends, and
    // the metadata confirms nothing is missing.
    test(
      'a read of a closed stream from any startIndex delivers the rest, ends, and is verified complete',
      async () => {
        const { streams, runId, name } = await setup();
        const payloads = labels('c', 4);
        await writeAll(streams, runId, name, payloads);
        await streams.close(runId, name);
        const info = await streams.getInfo(runId, name);
        for (const startIndex of [0, 1, 3, 4, 7]) {
          const delivered = await readToEnd(streams, runId, name, startIndex);
          expect(delivered, `startIndex ${startIndex}`).toEqual(
            payloads.slice(startIndex)
          );
          // Past the tail the resume position does not move, as in the
          // runtime, which resumes at `startIndex + chunksDelivered`.
          const resumeAt = Math.min(startIndex, payloads.length);
          expect(
            info.done && resumeAt + delivered.length > info.tailIndex,
            `startIndex ${startIndex}: done ${info.done}, tailIndex ${info.tailIndex}, delivered ${delivered.length}`
          ).toBe(true);
        }
      },
      testTimeout
    );

    test(
      'a negative startIndex counts back from the end, clamped to 0',
      async () => {
        const { streams, runId, name } = await setup();
        const payloads = labels('c', 5);
        await writeAll(streams, runId, name, payloads);
        await streams.close(runId, name);
        expect(await readToEnd(streams, runId, name, -2)).toEqual(['c3', 'c4']);
        expect(await readToEnd(streams, runId, name, -5)).toEqual(payloads);
        expect(await readToEnd(streams, runId, name, -50)).toEqual(payloads);
      },
      testTimeout
    );

    test(
      'a negative startIndex on an open stream resolves at the start of the read, then reads live',
      async () => {
        const { streams, second, runId, name } = await setup();
        await writeAll(streams, runId, name, ['c0', 'c1', 'c2']);
        const read = startRead(await second.get(runId, name, -1), timeoutMs);
        await waitUntil(
          () => read.frames().length === 1,
          timeoutMs,
          () => `delivered ${JSON.stringify(read.describe())}`
        );
        await writeAll(streams, runId, name, ['c3']);
        await streams.close(runId, name);
        expect(await read.ended).toEqual(['c2', 'c3']);
      },
      testTimeout
    );

    test(
      'a live read delivers chunks written after it started, and ends when the stream closes',
      async () => {
        const { streams, second, runId, name } = await setup();
        const read = startRead(await second.get(runId, name), timeoutMs);
        await writeAll(streams, runId, name, ['a']);
        await waitUntil(
          () => read.frames().length === 1,
          timeoutMs,
          () => `delivered ${JSON.stringify(read.describe())}`
        );
        if (streams.writeMulti) {
          await streams.writeMulti(runId, name, [frame('b'), frame('c')]);
        } else {
          await writeAll(streams, runId, name, ['b', 'c']);
        }
        await streams.close(runId, name);
        expect(await read.ended).toEqual(['a', 'b', 'c']);
      },
      testTimeout
    );

    test(
      'a live read from a startIndex past the tail waits for that chunk',
      async () => {
        const { streams, second, runId, name } = await setup();
        await writeAll(streams, runId, name, ['c0', 'c1']);
        const read = startRead(await second.get(runId, name, 4), timeoutMs);
        await writeAll(streams, runId, name, ['c2', 'c3', 'c4', 'c5']);
        await streams.close(runId, name);
        expect(await read.ended).toEqual(['c4', 'c5']);
      },
      testTimeout
    );

    test(
      'writeMulti appends its chunks in order, one index each',
      async (ctx) => {
        const { streams, runId, name } = await setup();
        if (!streams.writeMulti) {
          ctx.skip();
          return;
        }
        await writeAll(streams, runId, name, ['a']);
        await streams.writeMulti(runId, name, ['b', 'c', 'd'].map(frame));
        await writeAll(streams, runId, name, ['e']);
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: 4,
          done: false,
        });
        const { chunks } = await allChunks(streams, runId, name);
        expect(chunks.map((c) => c.index)).toEqual([0, 1, 2, 3, 4]);
        expect(payloadsOf(chunks)).toEqual(['a', 'b', 'c', 'd', 'e']);
        await streams.close(runId, name);
        expect(await readToEnd(streams, runId, name, 2)).toEqual([
          'c',
          'd',
          'e',
        ]);
      },
      testTimeout
    );

    test(
      'getChunks pages through every chunk with dense indices, and the last page reports done',
      async () => {
        const { streams, runId, name } = await setup();
        const payloads = labels('c', 25);
        if (streams.writeMulti) {
          await streams.writeMulti(runId, name, payloads.map(frame));
        } else {
          await writeAll(streams, runId, name, payloads);
        }
        const open = await allChunks(streams, runId, name, 10);
        expect(open.chunks.map((c) => c.index)).toEqual(
          payloads.map((_, i) => i)
        );
        expect(payloadsOf(open.chunks)).toEqual(payloads);
        expect(open.done).toBe(false);

        await streams.close(runId, name);
        const closed = await allChunks(streams, runId, name, 10);
        expect(payloadsOf(closed.chunks)).toEqual(payloads);
        expect(closed.done).toBe(true);
      },
      testTimeout
    );

    test(
      'concurrent writers: every chunk once, each writer in its own order, one numbering for every reader',
      async () => {
        const { streams, second, runId, name } = await setup();
        const live = startRead(await second.get(runId, name), timeoutMs);
        const fromA = labels('a', 20);
        const fromB = labels('b', 20);
        await Promise.all([
          writeAll(streams, runId, name, fromA),
          writeAll(second, runId, name, fromB),
        ]);
        await streams.close(runId, name);

        const { chunks } = await allChunks(streams, runId, name);
        const order = payloadsOf(chunks);
        expect(chunks.map((c) => c.index)).toEqual(order.map((_, i) => i));
        expect([...order].sort()).toEqual([...fromA, ...fromB].sort());
        expect(order.filter((p) => p.startsWith('a'))).toEqual(fromA);
        expect(order.filter((p) => p.startsWith('b'))).toEqual(fromB);
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: order.length - 1,
          done: true,
        });

        // A live reader, a reader from the start and a reader resuming by
        // index all see the order `getChunks` numbered.
        expect(await live.ended).toEqual(order);
        expect(await readToEnd(second, runId, name)).toEqual(order);
        expect(await readToEnd(streams, runId, name, 17)).toEqual(
          order.slice(17)
        );
      },
      testTimeout
    );

    test(
      'closing twice is harmless, and a chunk written after close is never delivered or counted',
      async () => {
        const { streams, runId, name } = await setup();
        await writeAll(streams, runId, name, ['a']);
        await streams.close(runId, name);
        await streams.close(runId, name);
        // A streamer may refuse the write or accept and ignore it.
        await streams.write(runId, name, frame('late')).catch(() => {});
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: 0,
          done: true,
        });
        const { chunks, done } = await allChunks(streams, runId, name);
        expect(payloadsOf(chunks)).toEqual(['a']);
        expect(done).toBe(true);
        expect(await readToEnd(streams, runId, name)).toEqual(['a']);
        expect(await readToEnd(streams, runId, name, 1)).toEqual([]);
      },
      testTimeout
    );

    test(
      'string chunks are stored as their UTF-8 bytes',
      async () => {
        const { streams, runId, name } = await setup();
        await streams.write(runId, name, 'héllo ✓');
        await streams.close(runId, name);
        const { chunks } = await allChunks(streams, runId, name);
        expect(chunks.map((c) => Array.from(c.data))).toEqual([
          Array.from(new TextEncoder().encode('héllo ✓')),
        ]);
      },
      testTimeout
    );

    test(
      'a stream works for a run id with no stored run, as the health check uses it',
      async () => {
        const streams = options.streams();
        const runId = `wrun_hc_${ulid()}`;
        const name = `__health_check__${ulid()}`;
        await streams.write(runId, name, frame('ok'));
        await streams.close(runId, name);
        expect(await streams.getInfo(runId, name)).toEqual({
          tailIndex: 0,
          done: true,
        });
        expect(await readToEnd(streams, runId, name)).toEqual(['ok']);
      },
      testTimeout
    );

    test(
      "list names every stream written for the run, and no other run's",
      async () => {
        const { streams, runId, name } = await setup();
        const closedOnly = newName();
        const otherRun = await newRunId();
        const otherName = newName();
        await writeAll(streams, runId, name, ['a']);
        await streams.close(runId, closedOnly);
        await writeAll(streams, otherRun, otherName, ['b']);
        const listed = await streams.list(runId);
        expect([...listed].sort()).toEqual([name, closedOnly].sort());
      },
      testTimeout
    );

    test(
      'cancelling a live read stops it without affecting the stream',
      async () => {
        const { streams, runId, name } = await setup();
        await writeAll(streams, runId, name, ['a']);
        const read = startRead(await streams.get(runId, name), timeoutMs);
        await waitUntil(
          () => read.frames().length === 1,
          timeoutMs,
          () => `delivered ${JSON.stringify(read.describe())}`
        );
        await read.cancel();
        await writeAll(streams, runId, name, ['b']);
        await streams.close(runId, name);
        expect(await readToEnd(streams, runId, name)).toEqual(['a', 'b']);
      },
      testTimeout
    );
  });
}
