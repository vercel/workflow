import type { StreamChunksResponse, StreamInfoResponse } from '@workflow/world';
import { sleep } from './event-retry.js';

/**
 * Tail check for a stream write whose outcome is unknown: its WebSocket closed
 * before the reply, or its HTTP append failed after the body may have reached
 * the backend.
 *
 * The check reads the stream's committed chunks and looks for the pending
 * write's bytes after the last chunk this writer knows was acknowledged (the
 * anchor). It never claims an outcome it cannot tell apart from another
 * writer's chunks; anything it cannot decide is `ambiguous`, and the caller
 * fails the writer exactly as it would without the check.
 *
 * Two match rules, picked by the pending chunks' bytes:
 *
 * - `nonce`: every pending chunk (and the anchor) is an encrypted frame. Each
 *   carries a random AES-GCM nonce, so no other writer can produce the same
 *   bytes, and other writers' chunks may interleave anywhere. Found in order
 *   after the anchor: applied. Absent: not applied. Some present: ambiguous.
 * - `exact_suffix`: any other chunk. Another writer of the same stream may
 *   write byte-identical chunks, so a match only counts where the stream's
 *   tail is exactly this writer's anchor followed by the pending chunks
 *   (applied) or ends at the anchor (not applied). Any other tail means some
 *   other writer appended in the window, or the write applied in part, and is
 *   ambiguous. A writer with no acknowledged chunk has no anchor, so this rule
 *   cannot decide its first write.
 */

/**
 * Wait before the first read. When a connection is lost, the backend may
 * still be applying the write it received; reading at once would miss it and
 * the resend would append the chunks twice.
 */
export const STREAM_WRITE_RECOVERY_SETTLE_MS = 1000;
/** Chunks per read page (the backend's maximum page size). */
export const STREAM_WRITE_RECOVERY_PAGE_LIMIT = 1000;
/**
 * Longest stream the check reads. Chunk reads page from the start of the
 * stream, so the cost grows with the stream's length rather than with the
 * unacknowledged window; past this the outcome stays unknown.
 */
export const STREAM_WRITE_RECOVERY_MAX_SCAN_CHUNKS = 20_000;
/** Tail checks one writer may run before an unknown outcome fails it. */
export const STREAM_WRITE_MAX_RECOVERIES = 3;

/** Reads the stream being written, bound to its run and name. */
export interface StreamTailReader {
  getInfo(): Promise<StreamInfoResponse>;
  getChunks(
    cursor: string | undefined,
    limit: number
  ): Promise<StreamChunksResponse>;
}

export type StreamWriteMatchRule = 'nonce' | 'exact_suffix';

export type StreamWriteTailCheck = {
  verdict: 'applied' | 'not_applied' | 'ambiguous';
  rule: StreamWriteMatchRule;
  /** Why the verdict is `ambiguous`. */
  reason?: string;
  /** Committed chunks read, or 0 when the check decided without reading. */
  scannedChunks: number;
};

const FRAME_LENGTH_BYTES = 4;
const FORMAT_PREFIX_BYTES = 4;
/** AES-GCM nonce plus tag: the least an encrypted payload carries. */
const MIN_ENCRYPTED_PAYLOAD_BYTES = 12 + 16;
const NONCE_FORMAT_PREFIXES = new Set(['encr', 'encp']);
const prefixDecoder = new TextDecoder();

/**
 * Whether `chunk` is one length-prefixed encrypted frame (`encr` or sealed
 * `encp`), whose payload starts with a random nonce. A raw byte-stream chunk
 * whose own bytes happen to look like one is indistinguishable here.
 */
export function carriesNonce(chunk: Uint8Array): boolean {
  if (
    chunk.byteLength <
    FRAME_LENGTH_BYTES + FORMAT_PREFIX_BYTES + MIN_ENCRYPTED_PAYLOAD_BYTES
  ) {
    return false;
  }
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (view.getUint32(0) !== chunk.byteLength - FRAME_LENGTH_BYTES) return false;
  return NONCE_FORMAT_PREFIXES.has(
    prefixDecoder.decode(
      chunk.subarray(
        FRAME_LENGTH_BYTES,
        FRAME_LENGTH_BYTES + FORMAT_PREFIX_BYTES
      )
    )
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return (
    a.byteLength === b.byteLength &&
    Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
      Buffer.from(b.buffer, b.byteOffset, b.byteLength)
    )
  );
}

function bytesKey(chunk: Uint8Array): string {
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
    'latin1'
  );
}

interface TailMatcher {
  push(chunk: Uint8Array, index: number): void;
  verdict(): Pick<StreamWriteTailCheck, 'verdict' | 'reason'>;
}

/** Positions of nonce-bearing chunks; each can only be this writer's. */
class NonceMatcher implements TailMatcher {
  private readonly positions = new Map<string, number>();
  private readonly lengths = new Set<number>();
  private readonly anchorKey: string | undefined;
  private readonly anchorAt: number[] = [];
  private readonly found: number[][];

  constructor(pending: readonly Uint8Array[], anchor: Uint8Array | undefined) {
    this.found = pending.map(() => []);
    pending.forEach((chunk, position) => {
      this.positions.set(bytesKey(chunk), position);
      this.lengths.add(chunk.byteLength);
    });
    if (anchor) {
      this.anchorKey = bytesKey(anchor);
      this.lengths.add(anchor.byteLength);
    }
  }

  push(chunk: Uint8Array, index: number): void {
    if (!this.lengths.has(chunk.byteLength)) return;
    const key = bytesKey(chunk);
    if (key === this.anchorKey) this.anchorAt.push(index);
    const position = this.positions.get(key);
    if (position !== undefined) this.found[position].push(index);
  }

  verdict(): Pick<StreamWriteTailCheck, 'verdict' | 'reason'> {
    if (this.anchorKey !== undefined && this.anchorAt.length !== 1) {
      // Absent: the read does not show this writer's acknowledged chunks yet.
      return {
        verdict: 'ambiguous',
        reason:
          this.anchorAt.length === 0 ? 'anchor_missing' : 'anchor_repeated',
      };
    }
    if (this.positions.size !== this.found.length) {
      return { verdict: 'ambiguous', reason: 'pending_repeated' };
    }
    if (this.found.some((at) => at.length > 1)) {
      return { verdict: 'ambiguous', reason: 'pending_repeated' };
    }
    const present = this.found.filter((at) => at.length === 1);
    if (present.length === 0) return { verdict: 'not_applied' };
    if (present.length !== this.found.length) {
      return { verdict: 'ambiguous', reason: 'partial' };
    }
    let previous = this.anchorAt[0] ?? -1;
    for (const [index] of this.found) {
      if (index <= previous) {
        return { verdict: 'ambiguous', reason: 'out_of_order' };
      }
      previous = index;
    }
    return { verdict: 'applied' };
  }
}

/** The last `pending.length + 1` chunks: anchor plus pending, at most. */
class ExactSuffixMatcher implements TailMatcher {
  private readonly tail: Uint8Array[] = [];

  constructor(
    private readonly pending: readonly Uint8Array[],
    private readonly anchor: Uint8Array
  ) {}

  push(chunk: Uint8Array): void {
    this.tail.push(chunk);
    if (this.tail.length > this.pending.length + 1) this.tail.shift();
  }

  verdict(): Pick<StreamWriteTailCheck, 'verdict' | 'reason'> {
    const { tail, pending } = this;
    const anchor = this.anchor;
    const endsAtAnchor =
      tail.length > 0 && sameBytes(tail[tail.length - 1], anchor);
    const endsWithWrite =
      tail.length === pending.length + 1 &&
      sameBytes(tail[0], anchor) &&
      pending.every((chunk, i) => sameBytes(tail[i + 1], chunk));
    if (endsWithWrite && !endsAtAnchor) return { verdict: 'applied' };
    if (endsAtAnchor && !endsWithWrite) return { verdict: 'not_applied' };
    return {
      verdict: 'ambiguous',
      reason: endsWithWrite ? 'suffix_matches_both' : 'foreign_or_partial',
    };
  }
}

/**
 * Feeds every committed chunk to `matcher`, including any committed after the
 * caller's tail read. Returns how many were read, and a reason when the read
 * cannot support a verdict.
 */
async function readCommittedChunks(
  reader: StreamTailReader,
  matcher: TailMatcher,
  signal: AbortSignal | undefined
): Promise<{ count: number; reason?: string }> {
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await reader.getChunks(
      cursor,
      STREAM_WRITE_RECOVERY_PAGE_LIMIT
    );
    for (const chunk of page.data) {
      // A hole could be where this write landed.
      if (chunk.index !== count) return { count, reason: 'gap' };
      matcher.push(chunk.data, count);
      count++;
    }
    if (count > STREAM_WRITE_RECOVERY_MAX_SCAN_CHUNKS) {
      return { count, reason: 'stream_too_long' };
    }
    if (!page.hasMore || !page.cursor || page.data.length === 0) {
      return { count };
    }
    cursor = page.cursor;
  }
}

/**
 * Decides whether `pending`, a write whose outcome is unknown, was applied.
 * Throws when a read fails, or with `signal`'s reason when it aborts.
 *
 * @param anchor The last chunk this writer had acknowledged before `pending`.
 */
export async function checkStreamWriteOutcome({
  reader,
  pending,
  anchor,
  signal,
}: {
  reader: StreamTailReader;
  pending: readonly Uint8Array[];
  anchor: Uint8Array | undefined;
  signal?: AbortSignal;
}): Promise<StreamWriteTailCheck> {
  const rule: StreamWriteMatchRule =
    pending.every(carriesNonce) && (!anchor || carriesNonce(anchor))
      ? 'nonce'
      : 'exact_suffix';
  if (rule === 'exact_suffix' && !anchor) {
    return {
      verdict: 'ambiguous',
      rule,
      reason: 'no_anchor',
      scannedChunks: 0,
    };
  }
  await sleep(STREAM_WRITE_RECOVERY_SETTLE_MS, signal);

  const before = await reader.getInfo();
  const ambiguous = (reason: string, scannedChunks: number) =>
    ({ verdict: 'ambiguous', rule, reason, scannedChunks }) as const;
  if (before.tailIndex + 1 > STREAM_WRITE_RECOVERY_MAX_SCAN_CHUNKS) {
    return ambiguous('stream_too_long', 0);
  }

  const matcher: TailMatcher =
    rule === 'nonce'
      ? new NonceMatcher(pending, anchor)
      : new ExactSuffixMatcher(pending, anchor as Uint8Array);
  const read = await readCommittedChunks(reader, matcher, signal);
  if (read.reason) return ambiguous(read.reason, read.count);
  const next = read.count;
  // Fewer chunks than the tail promised: the read lags the stream.
  if (next - 1 < before.tailIndex) return ambiguous('short_read', next);

  const { verdict, reason } = matcher.verdict();
  if (verdict === 'not_applied') {
    // Absence only holds for the chunks read. A chunk committed since (this
    // write landing late, or another writer) leaves the outcome unknown.
    const after = await reader.getInfo();
    if (after.tailIndex !== next - 1) return ambiguous('tail_moved', next);
  }
  return { verdict, rule, reason, scannedChunks: next };
}
