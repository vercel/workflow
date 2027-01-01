import { z } from 'zod';
import { encodeFrame } from './frames.js';
import {
  encodeNormalizedMultiChunks,
  MAX_CHUNKS_PER_STREAM_WRITE,
  normalizeStreamChunks,
} from './stream-chunks.js';

/**
 * The independently versioned WebSocket protocol for stream writes.
 *
 * This is not a REST API or persisted workflow-spec version. A breaking change
 * to framing, ordering, acknowledgements, retries, or mandatory control frames
 * needs a new `/websockets/vN` endpoint rather than a spec-version bump.
 */
export const STREAM_WS_PROTOCOL_V1 = 'workflow-stream-ws/v1';

/** Shared v1 request-work bound; this is not a per-second rate limit. */
export const STREAM_WS_V1_MAX_CHUNKS_PER_WRITE = MAX_CHUNKS_PER_STREAM_WRITE;
/** Shared v1 size bound for each decoded chunk. */
export const STREAM_WS_V1_MAX_CHUNK_BYTES = 10 * 1024 * 1024;
/**
 * Upper bound on a write message's bytes outside its chunk records: the two
 * u32 frame length prefixes plus the CBOR metadata, which is at most 100 bytes
 * (safe-integer `reqId` and `chunkSeq`, `numChunks` at the count bound, and a
 * `writerId`).
 */
export const STREAM_WS_V1_WRITE_ENVELOPE_MAX_BYTES = 128;
/** Each chunk record in a write body is a u32 length prefix plus its bytes. */
const CHUNK_RECORD_PREFIX_BYTES = 4;

const NonnegativeIntegerSchema = z.number().int().nonnegative();
const RequestIdSchema = NonnegativeIntegerSchema;

/**
 * One in-memory WritableStream lifetime, including HTTP/WS transitions.
 *
 * Not a fence: the same writer id can appear on multiple connections, and v1
 * does not use it to reject either connection. A write frame (or HTTP append)
 * that names it is idempotent per writer on servers that support it (see
 * `StreamWsWriteRequestMetaSchema`).
 */
export const StreamWriterIdSchema = z
  .string()
  .regex(/^wrtr_[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{26}$/);

/**
 * v1 write metadata. `chunkSeq` is the first writer-local sequence in this
 * body, not a persisted stream-global index. It advances by `numChunks` across
 * HTTP/WS transitions.
 *
 * `writerId` names the writer whose sequence `chunkSeq` is in; it can differ
 * from the connection URL's, since an idle socket passes to the next writer of
 * the stream. With it, a server that supports writer dedupe records the
 * writer's last applied range and acknowledges a resend of an applied range
 * without appending it again (`dedupe` on the ack says it did). Without it, or
 * on an older server, a repeated sequence appends its chunks again.
 */
export const StreamWsWriteRequestMetaSchema = z.object({
  type: z.literal('write'),
  reqId: RequestIdSchema,
  chunkSeq: NonnegativeIntegerSchema,
  numChunks: z.number().int().positive().max(STREAM_WS_V1_MAX_CHUNKS_PER_WRITE),
  writerId: StreamWriterIdSchema.optional(),
});

/** v1 close metadata. Its frame body must be empty. */
export const StreamWsCloseRequestMetaSchema = z.object({
  type: z.literal('close'),
  reqId: RequestIdSchema,
});

export const StreamWsRequestMetaSchema = z.discriminatedUnion('type', [
  StreamWsWriteRequestMetaSchema,
  StreamWsCloseRequestMetaSchema,
]);

/**
 * How a server that supports writer dedupe handled a write that named its
 * writer: `applied` (recorded, so a resend of it is safe) or `duplicate` (a
 * resend of a range already applied; nothing was appended). The HTTP append
 * reports the same in `STREAM_WRITE_DEDUPE_HEADER`.
 */
export const StreamWriteDedupeSchema = z.enum(['applied', 'duplicate']);
export type StreamWriteDedupe = z.infer<typeof StreamWriteDedupeSchema>;

export const StreamWsWriteAckMetaSchema = z.object({
  type: z.literal('write_ack'),
  reqId: RequestIdSchema,
  dedupe: StreamWriteDedupeSchema.optional(),
});

export const StreamWsCloseAckMetaSchema = z.object({
  type: z.literal('close_ack'),
  reqId: RequestIdSchema,
});

/**
 * An absent request id makes the error connection-fatal. A correlated 429 is
 * the one retryable rejection: the request did not apply. `retryAfter` is the
 * server handler's `Retry-After` header, verbatim, when it set one.
 */
export const StreamWsErrorMetaSchema = z.object({
  type: z.literal('error'),
  reqId: RequestIdSchema.optional(),
  status: z.number().int(),
  message: z.string().optional(),
  retryAfter: z.string().optional(),
});

/**
 * Additive connection-level notice. It is not a request outcome: the server
 * still replies to every request admitted before this notice, then closes 1001.
 */
export const StreamWsDrainMetaSchema = z.object({
  type: z.literal('drain'),
  reason: z.enum(['auth_expiry', 'max_duration']),
  graceMs: NonnegativeIntegerSchema,
});

export const StreamWsReplyMetaSchema = z.discriminatedUnion('type', [
  StreamWsWriteAckMetaSchema,
  StreamWsCloseAckMetaSchema,
  StreamWsErrorMetaSchema,
  StreamWsDrainMetaSchema,
]);

/*
 * v1 pipelining is ordered and fail-stop. The server executes requests serially
 * in receive order. Its first failed request prevents later queued writes or
 * closes from executing and poisons the writer. The exception is a correlated
 * 429, which did not apply: a client with no other request outstanding may
 * resend it after `retryAfter`. An unknown client outcome is replayed only once
 * the server has shown it deduplicates this writer's writes (`dedupe`).
 *
 * A whole encoded message is at most 16 MiB (2^24 bytes), because the Vercel
 * proxy drops any larger WebSocket frame without a close frame, which the
 * client only observes seconds later as code 1006. The sender's limit is
 * `WORKFLOW_WS_MAX_MESSAGE_BYTES` (`wsMaxMessageBytes` in `ws-parts.ts`), so
 * one stream-write group may become several ordered write requests, each
 * bounded by chunk count and message bytes, with `chunkSeq` advancing across
 * them.
 */

export type StreamWriterId = z.infer<typeof StreamWriterIdSchema>;
export type StreamWsWriteRequestMeta = z.infer<
  typeof StreamWsWriteRequestMetaSchema
>;
export type StreamWsCloseRequestMeta = z.infer<
  typeof StreamWsCloseRequestMetaSchema
>;
export type StreamWsRequestMeta = z.infer<typeof StreamWsRequestMetaSchema>;
export type StreamWsWriteAckMeta = z.infer<typeof StreamWsWriteAckMetaSchema>;
export type StreamWsCloseAckMeta = z.infer<typeof StreamWsCloseAckMetaSchema>;
export type StreamWsErrorMeta = z.infer<typeof StreamWsErrorMetaSchema>;
export type StreamWsDrainMeta = z.infer<typeof StreamWsDrainMetaSchema>;
export type StreamWsReplyMeta = z.infer<typeof StreamWsReplyMetaSchema>;

/** Builds the independently versioned, writer-observability-aware v1 URL. */
export function getStreamWsProtocolV1Url(
  baseUrl: string,
  runId: string,
  streamId: string,
  writerId: StreamWriterId
): URL {
  const parsedWriterId = StreamWriterIdSchema.parse(writerId);
  const url = new URL(baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/websockets/v1/runs/${encodeURIComponent(runId)}/streams/${encodeURIComponent(streamId)}`;
  url.search = new URLSearchParams({ writerId: parsedWriterId }).toString();
  return url;
}

/**
 * Encodes one complete v1 write message. The outer envelope is the shared
 * frame codec; its body is the existing stream multi-chunk representation.
 */
export function encodeStreamWsWriteRequest(
  meta: StreamWsWriteRequestMeta,
  chunks: (string | Uint8Array)[]
): Uint8Array {
  // Parsing also canonicalizes metadata key order for byte-exact fixtures.
  const parsed = StreamWsWriteRequestMetaSchema.parse(meta);
  if (parsed.numChunks !== chunks.length) {
    throw new Error(
      `stream WebSocket write declares ${parsed.numChunks} chunks but received ${chunks.length}`
    );
  }
  const binaryChunks = normalizeStreamChunks(chunks);
  for (const chunk of binaryChunks) {
    const byteLength = chunk.byteLength;
    if (byteLength > STREAM_WS_V1_MAX_CHUNK_BYTES) {
      throw new Error(
        `stream WebSocket chunk is ${byteLength} bytes; maximum is ${STREAM_WS_V1_MAX_CHUNK_BYTES}`
      );
    }
  }
  return encodeFrame(parsed, encodeNormalizedMultiChunks(binaryChunks));
}

/**
 * Returns the exclusive end of the longest run of `chunks` starting at `start`
 * that fits one write request: at most `STREAM_WS_V1_MAX_CHUNKS_PER_WRITE`
 * chunks, and an encoded message of at most `maxMessageBytes` (using the
 * envelope bound, so no encoding is needed). Always takes at least one chunk;
 * a single chunk too large for one message is left to the encoded-size check
 * before send.
 */
export function streamWsWriteBatchEnd(
  chunks: readonly Uint8Array[],
  start: number,
  maxMessageBytes: number
): number {
  const countEnd = Math.min(
    chunks.length,
    start + STREAM_WS_V1_MAX_CHUNKS_PER_WRITE
  );
  let bytes =
    STREAM_WS_V1_WRITE_ENVELOPE_MAX_BYTES +
    CHUNK_RECORD_PREFIX_BYTES +
    chunks[start].byteLength;
  let end = start + 1;
  while (end < countEnd) {
    bytes += CHUNK_RECORD_PREFIX_BYTES + chunks[end].byteLength;
    if (bytes > maxMessageBytes) break;
    end++;
  }
  return end;
}

/** Encodes one complete v1 close message with an empty body. */
export function encodeStreamWsCloseRequest(
  meta: StreamWsCloseRequestMeta
): Uint8Array {
  return encodeFrame(
    StreamWsCloseRequestMetaSchema.parse(meta),
    new Uint8Array()
  );
}

/** Validates a v1 response envelope, whose body is always empty. */
export function parseStreamWsReply(
  meta: Record<string, unknown>,
  body: Uint8Array
): StreamWsReplyMeta {
  if (body.byteLength !== 0) {
    throw new Error('stream WebSocket reply body must be empty');
  }
  return StreamWsReplyMetaSchema.parse(meta);
}
