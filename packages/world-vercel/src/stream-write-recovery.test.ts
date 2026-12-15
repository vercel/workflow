import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  carriesNonce,
  checkStreamWriteOutcome,
  STREAM_WRITE_RECOVERY_MAX_SCAN_CHUNKS,
  STREAM_WRITE_RECOVERY_PAGE_LIMIT,
  STREAM_WRITE_RECOVERY_SETTLE_MS,
  type StreamTailReader,
} from './stream-write-recovery.js';

const encoder = new TextEncoder();

/** One length-prefixed frame, as core writes each stream chunk. */
function frame(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, payload.byteLength);
  out.set(payload, 4);
  return out;
}

/** An `encr` frame: prefix, random 12-byte nonce, ciphertext and tag. */
function encrypted(): Uint8Array {
  return frame(
    new Uint8Array([...encoder.encode('encr'), ...randomBytes(12 + 24)])
  );
}

function plain(text: string): Uint8Array {
  return frame(encoder.encode(`devl${text}`));
}

/** An in-memory stream, read the way the backend pages committed chunks. */
function memoryStream(chunks: Uint8Array[]) {
  const reader = {
    getInfo: vi.fn(async () => ({ tailIndex: chunks.length - 1, done: false })),
    getChunks: vi.fn(async (cursor: string | undefined, limit: number) => {
      const start = cursor ? Number(cursor) : 0;
      const end = Math.min(chunks.length, start + limit);
      return {
        data: chunks
          .slice(start, end)
          .map((data, i) => ({ index: start + i, data })),
        cursor: end < chunks.length ? String(end) : null,
        hasMore: end < chunks.length,
        done: false,
      };
    }),
  } satisfies StreamTailReader;
  return { chunks, reader };
}

async function check(
  reader: StreamTailReader,
  pending: Uint8Array[],
  anchor: Uint8Array | undefined
) {
  const result = checkStreamWriteOutcome({ reader, pending, anchor });
  await vi.advanceTimersByTimeAsync(STREAM_WRITE_RECOVERY_SETTLE_MS);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('carriesNonce', () => {
  it('recognizes encrypted frames only', () => {
    expect(carriesNonce(encrypted())).toBe(true);
    expect(carriesNonce(plain('hello'))).toBe(false);
    // The prefix alone, without room for a nonce and tag.
    expect(carriesNonce(frame(encoder.encode('encr')))).toBe(false);
    // Raw bytes that are not one length-prefixed frame.
    expect(carriesNonce(encrypted().subarray(4))).toBe(false);
  });
});

describe('checkStreamWriteOutcome with encrypted chunks', () => {
  it('finds an applied write among chunks other writers interleaved', async () => {
    const anchor = encrypted();
    const pending = [encrypted(), encrypted()];
    const { reader } = memoryStream([
      encrypted(),
      anchor,
      encrypted(),
      pending[0],
      encrypted(),
      pending[1],
    ]);
    await expect(check(reader, pending, anchor)).resolves.toMatchObject({
      verdict: 'applied',
      rule: 'nonce',
      scannedChunks: 6,
    });
  });

  it('reports a missing write as not applied', async () => {
    const anchor = encrypted();
    const { reader } = memoryStream([anchor, encrypted()]);
    await expect(check(reader, [encrypted()], anchor)).resolves.toMatchObject({
      verdict: 'not_applied',
      rule: 'nonce',
    });
    // Absence is confirmed against a second tail read.
    expect(reader.getInfo).toHaveBeenCalledTimes(2);
  });

  it('decides a first write, which has no anchor', async () => {
    const pending = [encrypted()];
    const { reader } = memoryStream([encrypted(), pending[0]]);
    await expect(check(reader, pending, undefined)).resolves.toMatchObject({
      verdict: 'applied',
    });
  });

  it('treats a partly applied write as ambiguous', async () => {
    const anchor = encrypted();
    const pending = [encrypted(), encrypted()];
    const { reader } = memoryStream([anchor, pending[0]]);
    await expect(check(reader, pending, anchor)).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'partial',
    });
  });

  it('treats a read that does not show the anchor as ambiguous', async () => {
    const { reader } = memoryStream([encrypted()]);
    await expect(
      check(reader, [encrypted()], encrypted())
    ).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'anchor_missing',
    });
  });

  it('reads every page', async () => {
    const anchor = encrypted();
    const pending = [encrypted()];
    const chunks = Array.from(
      { length: STREAM_WRITE_RECOVERY_PAGE_LIMIT },
      encrypted
    );
    chunks.push(anchor, pending[0]);
    const { reader } = memoryStream(chunks);
    await expect(check(reader, pending, anchor)).resolves.toMatchObject({
      verdict: 'applied',
      scannedChunks: chunks.length,
    });
    expect(reader.getChunks).toHaveBeenCalledTimes(2);
  });
});

describe('checkStreamWriteOutcome with unencrypted chunks', () => {
  it('finds an applied write at the tail, right after the anchor', async () => {
    const anchor = plain('a');
    // Repeats of the anchor and pending bytes earlier in the stream are fine.
    const pending = [plain('b'), plain('c')];
    const { reader } = memoryStream([
      plain('b'),
      anchor,
      plain('c'),
      anchor,
      ...pending,
    ]);
    await expect(check(reader, pending, anchor)).resolves.toMatchObject({
      verdict: 'applied',
      rule: 'exact_suffix',
    });
  });

  it('reports a stream that ends at the anchor as not applied', async () => {
    const anchor = plain('a');
    const { reader } = memoryStream([plain('b'), anchor]);
    await expect(check(reader, [plain('b')], anchor)).resolves.toMatchObject({
      verdict: 'not_applied',
    });
  });

  it('does not take another writer’s identical chunk for this write', async () => {
    // Another writer appended a byte-identical chunk and then more: the copy
    // after the anchor may be either writer's, so nothing is decided.
    const anchor = plain('a');
    const pending = [plain('delta')];
    const { reader } = memoryStream([
      anchor,
      plain('delta'),
      plain('other writer'),
    ]);
    await expect(check(reader, pending, anchor)).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'foreign_or_partial',
    });
  });

  it('cannot decide a tail that reads as both outcomes', async () => {
    const anchor = plain('a');
    const pending = [plain('a')];
    const { reader } = memoryStream([anchor, plain('a')]);
    await expect(check(reader, pending, anchor)).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'suffix_matches_both',
    });
  });

  it('cannot decide a first write, and reads nothing', async () => {
    const { reader } = memoryStream([plain('b')]);
    const result = checkStreamWriteOutcome({
      reader,
      pending: [plain('b')],
      anchor: undefined,
    });
    await expect(result).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'no_anchor',
      scannedChunks: 0,
    });
    expect(reader.getInfo).not.toHaveBeenCalled();
  });
});

describe('checkStreamWriteOutcome read guards', () => {
  it('waits before reading', async () => {
    const anchor = encrypted();
    const { reader } = memoryStream([anchor]);
    const result = checkStreamWriteOutcome({
      reader,
      pending: [encrypted()],
      anchor,
    });
    await vi.advanceTimersByTimeAsync(STREAM_WRITE_RECOVERY_SETTLE_MS - 1);
    expect(reader.getInfo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ verdict: 'not_applied' });
  });

  it('treats a chunk committed after the read as an unknown outcome', async () => {
    const anchor = encrypted();
    const { chunks, reader } = memoryStream([anchor]);
    reader.getChunks.mockImplementationOnce(async () => {
      const page = {
        data: [{ index: 0, data: anchor }],
        cursor: null,
        hasMore: false,
        done: false,
      };
      // The write lands after this page was read.
      chunks.push(encrypted());
      return page;
    });
    await expect(check(reader, [encrypted()], anchor)).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'tail_moved',
    });
  });

  it('treats a hole in the read as ambiguous', async () => {
    const anchor = encrypted();
    const { reader } = memoryStream([anchor, encrypted()]);
    reader.getChunks.mockResolvedValueOnce({
      data: [{ index: 1, data: anchor }],
      cursor: null,
      hasMore: false,
      done: false,
    });
    await expect(check(reader, [encrypted()], anchor)).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'gap',
    });
  });

  it('treats a read shorter than the tail as ambiguous', async () => {
    const anchor = encrypted();
    const { reader } = memoryStream([anchor]);
    reader.getInfo.mockResolvedValueOnce({ tailIndex: 1, done: false });
    await expect(check(reader, [encrypted()], anchor)).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'short_read',
    });
  });

  it('does not read a stream past the scan bound', async () => {
    const { reader } = memoryStream([]);
    reader.getInfo.mockResolvedValueOnce({
      tailIndex: STREAM_WRITE_RECOVERY_MAX_SCAN_CHUNKS,
      done: false,
    });
    await expect(
      check(reader, [encrypted()], encrypted())
    ).resolves.toMatchObject({
      verdict: 'ambiguous',
      reason: 'stream_too_long',
    });
    expect(reader.getChunks).not.toHaveBeenCalled();
  });

  it('propagates a failed read', async () => {
    const { reader } = memoryStream([]);
    const error = new Error('read failed');
    reader.getInfo.mockRejectedValueOnce(error);
    const rejected = expect(
      checkStreamWriteOutcome({
        reader,
        pending: [encrypted()],
        anchor: encrypted(),
      })
    ).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(STREAM_WRITE_RECOVERY_SETTLE_MS);
    await rejected;
  });
});
