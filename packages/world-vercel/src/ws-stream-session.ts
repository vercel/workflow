import type { Attributes, Span } from '@opentelemetry/api';
import { getVercelOidcToken } from '@vercel/oidc';
import { StreamError, StreamWriteOutcomeUnknownError } from '@workflow/errors';
import { timerDelayMs } from '@workflow/utils';
import type { StreamWriteSession } from '@workflow/world';
import type { WebSocket } from 'ws';
import { createThrottleWaiter, sleep } from './event-retry.js';
import { decodeFrame } from './frames.js';
import {
  getRequestTimeoutMs,
  headersToRecord,
  parseRetryAfter,
  withHttpClientSpan,
} from './http-core.js';
import {
  MAX_CHUNKS_PER_STREAM_WRITE,
  normalizeStreamChunks,
} from './stream-chunks.js';
import { streamUnwritableError } from './stream-errors.js';
import {
  encodeStreamWsCloseRequest,
  encodeStreamWsWriteRequest,
  getStreamWsProtocolV1Url,
  parseStreamWsReply,
  type StreamWriteDedupe,
  type StreamWriterId,
  StreamWriterIdSchema,
  type StreamWsErrorMeta,
  streamWsWriteBatchEnd,
} from './stream-ws-protocol-v1.js';
import { injectTraceContextIntoHeaders, trace } from './telemetry.js';
import type { APIConfig } from './utils.js';
import { getHttpConfig, getHttpUrl } from './utils.js';
import { wsMaxMessageBytes } from './ws-parts.js';
import {
  beginNormalWsClose,
  STREAM_WS_INITIAL_CONNECT_TIMEOUT_MS,
  STREAM_WS_RECONNECT_BUDGET_MS,
} from './ws-stream-connect.js';
import {
  discardIdleStreamSocket,
  hasIdleStreamSocket,
  type IdleStreamSocket,
  parkIdleStreamSocket,
  streamSocketPoolKey,
  takeIdleStreamSocket,
} from './ws-stream-pool.js';
import { isWsStreamsTransportEnabled } from './ws-transport-enabled.js';

type Mode =
  | 'deferred'
  | 'waiting_to_connect'
  | 'connecting'
  | 'draining'
  | 'ws'
  | 'http'
  | 'closed'
  | 'poisoned';
type WriteTiming = {
  startedAt: number;
  sessionFirstWrite: boolean;
};
type WriteMetadata = {
  chunkSeq: number;
  numChunks: number;
};
type ConnectionTiming = {
  attempt: number;
  configStartedAt: number;
  configFinishedAt?: number;
  socketStartedAt?: number;
  openedAt?: number;
  firstWriteSent: boolean;
  /** Taken open from an earlier writer of the same stream. */
  reused?: boolean;
};
type Operation = 'write' | 'close';
type PendingRequest = {
  reqId: number;
  operation: Operation;
  resolve: (meta: Record<string, unknown>) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  sentAt?: number;
  replyReceivedAt?: number;
};
const MAX_IDLE_RECONNECTS = 3;

/** A session write's position in its writer's sequence, sent over HTTP. */
export type StreamHttpWrite = {
  /** Writer-local sequence of the first chunk. */
  chunkSeq: number;
  /** A resend of a write whose earlier outcome the writer lost. */
  resend?: boolean;
};

/** One HTTP append of at most `MAX_CHUNKS_PER_STREAM_WRITE` chunks. */
export type StreamHttpWriter = (
  chunks: (string | Uint8Array)[],
  attributes?: Attributes,
  onRequestDispatched?: () => void,
  write?: StreamHttpWrite
) => Promise<{ dedupe?: StreamWriteDedupe } | undefined>;

/** What became of a write whose outcome the writer lost. */
type StreamWriteResendOutcome =
  | 'resent-acked'
  | 'resent-duplicate-acked'
  | 'unsupported'
  | 'failed';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorStatus(error: unknown): number | undefined {
  const status =
    typeof error === 'object' && error !== null
      ? (error as { status?: unknown }).status
      : undefined;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Resend bounds for a write whose outcome is unknown. The first resend goes
 * out at once (a lost socket is most of these, and a new HTTP request
 * succeeds right away); later ones back off exponentially from
 * `STREAM_WRITE_RESEND_BASE_DELAY_MS`, so the four attempts span about 3.5s
 * of waiting, enough for a backend whose transient errors ask for a retry
 * within a couple of seconds. No resend starts once
 * `STREAM_WRITE_RESEND_DEADLINE_MS` has passed: well inside the 60s request
 * timeout, and short enough that a step blocked on a write fails while it
 * still has time to retry.
 */
export const STREAM_WRITE_RESEND_MAX_ATTEMPTS = 4;
export const STREAM_WRITE_RESEND_BASE_DELAY_MS = 500;
export const STREAM_WRITE_RESEND_DEADLINE_MS = 15_000;

/** Wait before resend `attempt` (0-based): none, then exponential. */
export function streamWriteResendDelayMs(attempt: number): number {
  return attempt === 0
    ? 0
    : STREAM_WRITE_RESEND_BASE_DELAY_MS * 2 ** (attempt - 1);
}

/**
 * Whether a failed resend is worth another: no response, a 5xx, or a 429
 * (rejected before applying, past the HTTP layer's own throttle retries).
 * Every other status is definite and would answer the same way again: 400
 * (malformed, or a range overlapping an applied one), 401/403 (the invocation's
 * credentials), 404/410 (run or stream gone), 412 (the backend cannot check a
 * resend on this stream), 413 (too large). 409 is handled as fatal before this.
 */
function isRetryableResendFailure(error: unknown): boolean {
  const status = errorStatus(error);
  return status === undefined || status >= 500 || status === 429;
}

/**
 * Whether a dispatched HTTP append may have applied: any failure but a
 * definite rejection (a status below 500). A 409 is definite and fatal.
 */
function hasUnknownWriteOutcome(error: unknown): boolean {
  const status = errorStatus(error);
  return status === undefined || status >= 500;
}

function now(): number {
  return performance.now();
}

function firstWriteAttributes(
  write: WriteTiming | undefined,
  connection: ConnectionTiming | undefined,
  sessionCreatedAt: number
): Attributes {
  if (!write) return {};
  return {
    'workflow.stream.ws.session_first_write': write.sessionFirstWrite,
    'workflow.stream.ws.connection_first_write':
      connection?.firstWriteSent === false,
    'workflow.stream.ws.connection_attempt': connection?.attempt ?? 0,
    'workflow.stream.ws.connection_reused': connection?.reused === true,
    'workflow.stream.ws.session_to_write_ms':
      write.startedAt - sessionCreatedAt,
  };
}

function recordFirstWriteSetup(
  span: Span | undefined,
  write: WriteTiming,
  connection: ConnectionTiming | undefined
): void {
  if (connection) connection.firstWriteSent = true;
  const openedAt = connection?.openedAt;
  const socketStartedAt = connection?.socketStartedAt;
  const configFinishedAt = connection?.configFinishedAt;
  span?.setAttributes({
    'workflow.stream.ws.write_wait_for_open_ms': openedAt
      ? Math.max(0, openedAt - write.startedAt)
      : 0,
    ...(socketStartedAt && configFinishedAt
      ? {
          'workflow.stream.ws.connect_setup_ms':
            socketStartedAt - configFinishedAt,
        }
      : {}),
    ...(socketStartedAt && openedAt
      ? { 'workflow.stream.ws.connect_ms': openedAt - socketStartedAt }
      : {}),
    ...(configFinishedAt && connection
      ? {
          'workflow.stream.ws.config_token_ms':
            configFinishedAt - connection.configStartedAt,
        }
      : {}),
  });
}

function recordFirstWriteSend(
  span: Span | undefined,
  write: WriteTiming,
  connection: ConnectionTiming | undefined,
  pending: PendingRequest
): void {
  const sentAt = now();
  pending.sentAt = sentAt;
  span?.setAttributes({
    'workflow.stream.ws.write_to_send_ms': sentAt - write.startedAt,
    ...(connection?.openedAt
      ? {
          'workflow.stream.ws.open_to_send_ms': Math.max(
            0,
            sentAt - connection.openedAt
          ),
        }
      : {}),
  });
}

function recordFirstWriteReply(
  span: Span | undefined,
  write: WriteTiming,
  pending: PendingRequest | undefined
): void {
  if (pending?.sentAt === undefined || pending.replyReceivedAt === undefined) {
    return;
  }
  const processedAt = now();
  span?.setAttributes({
    'workflow.stream.ws.send_to_reply_ms':
      pending.replyReceivedAt - pending.sentAt,
    'workflow.stream.ws.reply_processing_ms':
      processedAt - pending.replyReceivedAt,
    'workflow.stream.ws.write_total_ms': processedAt - write.startedAt,
  });
}
const OIDC_FORCE_REFRESH_BUFFER_MS = 24 * 60 * 60 * 1000;

/**
 * Kept on every socket for its whole life. A socket changes owners (writer,
 * idle pool, next writer), and `ws` throws an `error` emitted with no listener.
 */
function ignoreSocketError(): void {}

function readAuthorization(headers: Headers): string | null {
  return headers.get('authorization');
}

class StreamWsRequestNotSentError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
    this.name = 'StreamWsRequestNotSentError';
  }
}

/**
 * A correlated 429. The server rejected the request before applying it, so it
 * may be resent (workflow-stream-ws/v1 "Retryable rejection").
 */
class StreamWsThrottledError extends Error {
  constructor(
    message: string,
    /** Seconds, from the frame's `retryAfter`. */
    readonly retryAfter: number | undefined
  ) {
    super(message);
    this.name = 'StreamWsThrottledError';
  }
}

/**
 * A sent write whose outcome is unknown: its socket closed or errored before
 * the reply, the reply timed out or could not be read, or it was a correlated
 * 5xx. The socket is already retired; the write's owner resends it or fails
 * the writer.
 */
class StreamWsWriteOutcomeUnknown extends Error {
  constructor(readonly reason: unknown) {
    super(errorMessage(reason), { cause: reason });
    this.name = 'StreamWsWriteOutcomeUnknown';
  }
}

/**
 * A correlated 5xx on close. Close is idempotent and the server's close barrier
 * returns retriable 503s, so it is retried over HTTP, whose close dispatcher
 * retries 5xx. An append 5xx has an unknown outcome and stays terminal.
 */
class StreamWsCloseRetriableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamWsCloseRetriableError';
  }
}

function asBytes(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (typeof raw === 'string') return new TextEncoder().encode(raw);
  return new Uint8Array(raw as ArrayBufferLike);
}

/**
 * One stateful stream-writer lifetime. Requests are deliberately serialized,
 * so at most one write's outcome can be unknown at a time. Serialization is
 * also what makes a correlated 429 retryable: v1 permits a resend only when no
 * other request was outstanding when the rejection arrived, which always holds
 * here.
 *
 * Every write names this writer and its writer-local `chunkSeq` (frame
 * `writerId`, or HTTP headers). Once the backend has acknowledged one with a
 * `dedupe` outcome, it deduplicates this writer's resends, so a write whose
 * outcome is unknown (socket closed or errored before the reply, reply timeout,
 * a correlated 5xx, or an HTTP append that failed after dispatch) is resent,
 * unchanged, over HTTP, with bounded retries (`recoverUnknownWrite`). A resend
 * the backend acknowledges continues the writer; without the capability, or
 * when no resend settles it, the writer fails with
 * `StreamWriteOutcomeUnknownError`.
 *
 * A socket outlives the writer that opened it. On release, an open socket with
 * nothing outstanding goes to the process-wide idle pool (`ws-stream-pool.ts`),
 * and so does an initial upgrade that is still opening; the next writer of the
 * same run and stream takes it and writes its first group over it. v1 binds a
 * connection to a run and stream only: `writerId` and `chunkSeq` are
 * observational, so successive writers may share one connection. A writer owns
 * the socket exclusively until it releases it, so requests from two writers
 * never interleave on one connection.
 */
class VercelStreamWriteSession implements StreamWriteSession {
  private mode: Mode = 'connecting';
  private socket: WebSocket | undefined;
  private connect = Promise.resolve();
  private transportDecision = Promise.resolve();
  private tail = Promise.resolve();
  private inbound = Promise.resolve();
  private nextReqId = 1;
  private pending: PendingRequest | undefined;
  private poisonError: unknown;
  /** The socket that returned a 429 whose retry is still waiting. */
  private throttledSocket: WebSocket | undefined;
  /** Aborted on dispose or poison, ending any throttle wait early. */
  private readonly terminated = new AbortController();
  private wsUrl: string | undefined;
  private closeAcknowledged = false;
  private idleReconnects = 0;
  private drainReason: 'auth_expiry' | 'max_duration' | undefined;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private releaseDrainWait: (() => void) | undefined;
  private lastAuthorization: string | null = null;
  private readonly sessionCreatedAt = now();
  private sessionHasWrite = false;
  private connectionAttempt = 0;
  private connectionTiming: ConnectionTiming | undefined;
  /** Removes this writer's listeners from `socket` before handing it on. */
  private detachSocket: (() => void) | undefined;
  /**
   * Released while the initial upgrade was still opening: when it opens, the
   * socket goes to the idle pool for the next writer of this stream.
   */
  private parkOnOpen = false;
  /**
   * The `writerId` in the URL `socket` was opened with. It differs from this
   * writer's own id on a socket taken from an earlier writer, and it is the id
   * the backend attributes every request on that connection to.
   */
  private connectionWriterId: string | undefined;
  /**
   * The backend acknowledged one of this writer's writes with a `dedupe`
   * outcome, so it deduplicates the writer's resends. Carried with a pooled
   * socket to the next writer of the same stream, whose backend it is.
   */
  private writerDedupe = false;

  constructor(
    private readonly runId: string,
    private readonly name: string,
    private readonly writerId: StreamWriterId,
    private readonly config: APIConfig | undefined,
    private readonly writeHttp: StreamHttpWriter,
    private readonly closeHttp: () => Promise<void>,
    private readonly connectAfterFirstWrite: boolean
  ) {
    if (connectAfterFirstWrite) {
      this.mode = 'deferred';
    } else {
      this.startInitialConnect();
    }
  }

  write(chunkSeq: number, chunks: (string | Uint8Array)[]): Promise<void> {
    const timing: WriteTiming = {
      startedAt: now(),
      sessionFirstWrite: !this.sessionHasWrite,
    };
    this.sessionHasWrite = true;
    return this.enqueue(() => this.writeInternal(chunkSeq, chunks, timing));
  }

  private async writeInternal(
    chunkSeq: number,
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    this.assertUsable();
    if (this.mode === 'deferred' && !(await this.adoptIdleSocket())) {
      this.assertUsable();
      await this.writeFirstGroup(chunkSeq, chunks, timing);
      return;
    }
    if (this.mode === 'waiting_to_connect') {
      await this.writeSecondGroupAndStartConnect(chunkSeq, chunks, timing);
      return;
    }
    if (this.shouldWriteHttpWhileConnecting()) {
      await this.writeWhileInitialConnectRuns(chunkSeq, chunks, timing);
      return;
    }
    await this.transportDecision;
    this.assertUsable();
    if (this.mode === 'http') {
      await this.writeHttpOrFail(chunkSeq, chunks);
      return;
    }
    // The platform drops any WebSocket frame over 16 MiB with no close frame,
    // leaving an unknown outcome that poisons the writer. Split each group into
    // ordered write requests bounded by both chunk count and message bytes. At
    // defaults (1 MiB core groups, 10 MiB chunks, 12 MiB budget) a group is one
    // request; a single chunk too large for one message goes to HTTP unsent.
    const maxMessageBytes = wsMaxMessageBytes();
    const binaryChunks = normalizeStreamChunks(chunks);
    for (let offset = 0; offset < chunks.length; ) {
      const end = streamWsWriteBatchEnd(binaryChunks, offset, maxMessageBytes);
      const batch = binaryChunks.slice(offset, end);
      let reply: Record<string, unknown>;
      try {
        reply = await this.requestRetryingThrottle(
          'write',
          (reqId) =>
            encodeStreamWsWriteRequest(
              {
                type: 'write',
                reqId,
                chunkSeq: chunkSeq + offset,
                numChunks: batch.length,
                writerId: this.writerId,
              },
              batch
            ),
          offset === 0 ? timing : undefined,
          { chunkSeq: chunkSeq + offset, numChunks: batch.length },
          maxMessageBytes
        );
      } catch (error) {
        // Settles the rest of the group over HTTP, or throws.
        await this.finishGroupAfterWsFailure(
          error,
          batch,
          chunkSeq + offset,
          chunkSeq + end,
          chunks,
          offset,
          end
        );
        return;
      }
      if (reply.type !== 'write_ack') {
        throw this.poison(
          new Error(`stream WebSocket write received ${reply.type}`)
        );
      }
      this.observeDedupe(reply.dedupe as StreamWriteDedupe | undefined);
      offset = end;
    }
  }

  /**
   * A WS write request failed. If it was never sent, the group from it on
   * goes over HTTP. If its outcome is unknown (its socket is then retired),
   * it is settled by resending, the rest of the group goes over HTTP, and the
   * writer reconnects for later groups; anything that cannot be settled fails
   * the writer. Any other failure is rethrown.
   */
  private async finishGroupAfterWsFailure(
    error: unknown,
    batch: (string | Uint8Array)[],
    batchSeq: number,
    restSeq: number,
    chunks: (string | Uint8Array)[],
    offset: number,
    end: number
  ): Promise<void> {
    if (error instanceof StreamWsRequestNotSentError) {
      this.fallbackToHttpBeforeSend();
      await this.writeHttpOrFail(batchSeq, chunks.slice(offset));
      return;
    }
    if (!(error instanceof StreamWsWriteOutcomeUnknown)) throw error;
    try {
      await this.recoverUnknownWrite(error.reason, batch, batchSeq, 'ws');
      await this.writeHttpPages(restSeq, chunks.slice(end));
    } catch (failure) {
      this.failWriter(failure);
      throw this.poisonError;
    }
    this.reconnectAfterResend();
  }

  /**
   * An HTTP write that fails, and whose outcome its resend (if any) could not
   * settle, fails the writer, as on every other transport, so a queued write
   * cannot apply ahead of it.
   */
  private async writeHttpOrFail(
    chunkSeq: number,
    chunks: (string | Uint8Array)[]
  ): Promise<void> {
    try {
      await this.writeHttpPages(chunkSeq, chunks);
    } catch (error) {
      this.failWriter(error);
      throw this.poisonError;
    }
  }

  /**
   * Writes one group over HTTP, one request per `MAX_CHUNKS_PER_STREAM_WRITE`
   * chunks, so each request names exactly the writer range it carries and a
   * failed one can be resent alone. A request that never dispatched, or that
   * the backend definitely rejected, throws as it failed.
   */
  private async writeHttpPages(
    chunkSeq: number,
    chunks: (string | Uint8Array)[],
    attributes?: Attributes,
    onRequestDispatched?: () => void
  ): Promise<void> {
    for (
      let offset = 0;
      offset < chunks.length;
      offset += MAX_CHUNKS_PER_STREAM_WRITE
    ) {
      const page = chunks.slice(offset, offset + MAX_CHUNKS_PER_STREAM_WRITE);
      const pageSeq = chunkSeq + offset;
      const first = offset === 0;
      let dispatched = false;
      try {
        const result = await this.writeHttp(
          page,
          first ? attributes : undefined,
          () => {
            dispatched = true;
            if (first) onRequestDispatched?.();
          },
          { chunkSeq: pageSeq }
        );
        this.observeDedupe(result?.dedupe);
      } catch (error) {
        if (!dispatched || !hasUnknownWriteOutcome(error)) throw error;
        await this.recoverUnknownWrite(error, page, pageSeq, 'http');
      }
    }
  }

  private observeDedupe(dedupe: StreamWriteDedupe | undefined): void {
    if (dedupe !== undefined) this.writerDedupe = true;
  }

  /**
   * Settles a write whose outcome is unknown by resending it, unchanged (same
   * writer, `chunkSeq` and chunks) over HTTP, marked as a resend. The backend
   * acknowledges a resend of a write that already applied without appending
   * it again, and refuses one it cannot prove either way, so no resend can
   * duplicate. A resend that fails transiently (no response, a 5xx, or a 429
   * past the HTTP layer's own retries) is retried with exponential backoff,
   * at most `STREAM_WRITE_RESEND_MAX_ATTEMPTS` times and only while
   * `STREAM_WRITE_RESEND_DEADLINE_MS` has not passed. Writes are serialized,
   * so no later write of this writer starts until this one settles.
   *
   * Throws when the writer cannot continue: the backend has not shown it
   * deduplicates this writer's writes, a resend was definitely refused (a 409
   * stays fatal, as on any write), or the attempts ran out.
   */
  private async recoverUnknownWrite(
    reason: unknown,
    chunks: (string | Uint8Array)[],
    chunkSeq: number,
    transport: 'ws' | 'http'
  ): Promise<void> {
    const attributes: Attributes = {
      'workflow.stream.writer_id': this.writerId,
      'workflow.stream.chunk_seq': chunkSeq,
      'workflow.stream.num_chunks': chunks.length,
      'workflow.stream.transport': transport,
      'workflow.stream.write.unknown_reason': errorMessage(reason),
    };
    if (!this.writerDedupe) {
      this.reportResend('unsupported', attributes, reason);
      throw new StreamWriteOutcomeUnknownError(
        `Stream write outcome unknown (${errorMessage(reason)}); the backend has not confirmed it can deduplicate a resend, so the write was not resent`,
        { cause: reason, status: errorStatus(reason) }
      );
    }
    await trace('workflow.stream.write.resend', async (span) => {
      span?.setAttributes(attributes);
      const settled = await this.resendUntilSettled(chunks, chunkSeq);
      span?.setAttributes({
        'workflow.stream.write.resend_outcome': settled.outcome,
        'workflow.stream.write.resend_attempts': settled.attempts,
      });
      this.reportResend(
        settled.outcome,
        {
          ...attributes,
          'workflow.stream.write.resend_attempts': settled.attempts,
        },
        settled.error
      );
      if (settled.outcome !== 'failed') return;
      // A 409: the stream takes no more chunks; retrying the step cannot help.
      if (settled.fatal) throw settled.error;
      throw new StreamWriteOutcomeUnknownError(
        `Stream write outcome unknown (${errorMessage(reason)}); ${settled.attempts} resend(s) did not settle it: ${errorMessage(settled.error)}`,
        { cause: settled.error, status: errorStatus(settled.error) }
      );
    });
  }

  private async resendOnce(
    chunks: (string | Uint8Array)[],
    chunkSeq: number
  ): Promise<'resent-acked' | 'resent-duplicate-acked'> {
    const result = await this.writeHttp(chunks, undefined, undefined, {
      chunkSeq,
      resend: true,
    });
    this.observeDedupe(result?.dedupe);
    return result?.dedupe === 'duplicate'
      ? 'resent-duplicate-acked'
      : 'resent-acked';
  }

  /** The resend attempts of `recoverUnknownWrite`, within its bounds. */
  private async resendUntilSettled(
    chunks: (string | Uint8Array)[],
    chunkSeq: number
  ): Promise<
    | {
        outcome: 'resent-acked' | 'resent-duplicate-acked';
        attempts: number;
        error?: undefined;
        fatal?: undefined;
      }
    | { outcome: 'failed'; attempts: number; error: unknown; fatal: boolean }
  > {
    const startedAt = now();
    let error: unknown;
    let attempts = 0;
    while (attempts < STREAM_WRITE_RESEND_MAX_ATTEMPTS) {
      const delay = streamWriteResendDelayMs(attempts);
      if (now() - startedAt + delay > STREAM_WRITE_RESEND_DEADLINE_MS) break;
      if (delay > 0) {
        // Rejects only on dispose or poison, which assertUsable reports.
        await sleep(delay, this.terminated.signal).catch(() =>
          this.assertUsable()
        );
      }
      attempts++;
      try {
        return { outcome: await this.resendOnce(chunks, chunkSeq), attempts };
      } catch (caught) {
        error = caught;
        if (StreamError.is(caught) && caught.status === 409) {
          return { outcome: 'failed', attempts, error, fatal: true };
        }
        if (!isRetryableResendFailure(caught)) break;
      }
    }
    return { outcome: 'failed', attempts, error, fatal: false };
  }

  private reportResend(
    outcome: StreamWriteResendOutcome,
    attributes: Attributes,
    error?: unknown
  ): void {
    const recovered =
      outcome === 'resent-acked' || outcome === 'resent-duplicate-acked';
    (recovered ? console.info : console.warn)(
      `world-vercel: stream write outcome unknown, ${outcome}`,
      {
        runId: this.runId,
        stream: this.name,
        ...attributes,
        ...(error === undefined ? {} : { error: errorMessage(error) }),
      }
    );
  }

  /**
   * After a resend, later groups go back to a socket: reconnect as after a
   * clean idle close, under the same cap, or stay on HTTP.
   */
  private reconnectAfterResend(): void {
    if (this.mode !== 'http' || this.parkOnOpen) return;
    if (this.idleReconnects >= MAX_IDLE_RECONNECTS) return;
    this.idleReconnects++;
    this.mode = 'connecting';
    this.connect = this.startConnect();
    this.transportDecision = this.makeTransportDecision(true);
  }

  /**
   * Retires the socket a write's unknown outcome came from, so its later
   * events cannot affect the writer, and leaves the writer on HTTP until the
   * write is settled.
   */
  private retireSocketAfterUnknownWrite(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.detachSocket?.();
    this.detachSocket = undefined;
    this.drainReason = undefined;
    this.mode = 'http';
    this.transportDecision = Promise.resolve();
    this.finishDrainWait();
    socket?.close(1011, 'unknown stream write outcome');
  }

  private shouldWriteHttpWhileConnecting(): boolean {
    return this.mode === 'connecting' && this.connectionAttempt === 1;
  }

  private async writeWhileInitialConnectRuns(
    chunkSeq: number,
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    // Continue complete groups over HTTP while the initial socket opens in the
    // background. No write waits for the upgrade; the serial operation chain
    // prevents WS from overtaking HTTP. An HTTP failure its resend cannot
    // settle poisons the writer.
    try {
      await this.writeHttpPages(chunkSeq, chunks, {
        'workflow.stream.ws.session_first_write': timing.sessionFirstWrite,
        'workflow.stream.ws.connection_attempt': this.connectionAttempt,
        'workflow.stream.ws.connecting_at_write': true,
        'workflow.stream.ws.session_to_write_ms':
          timing.startedAt - this.sessionCreatedAt,
      });
    } catch (error) {
      this.failWriter(error);
      throw this.poisonError;
    }
  }

  private async writeSecondGroupAndStartConnect(
    chunkSeq: number,
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    try {
      await this.writeHttpPages(
        chunkSeq,
        chunks,
        {
          'workflow.stream.ws.session_first_write': timing.sessionFirstWrite,
          'workflow.stream.ws.connection_attempt': 0,
          'workflow.stream.ws.connecting_at_write': false,
          'workflow.stream.ws.connect_after_http_group': 2,
          'workflow.stream.ws.session_to_write_ms':
            timing.startedAt - this.sessionCreatedAt,
        },
        () => {
          if (this.mode !== 'waiting_to_connect') return;
          this.startInitialConnect();
        }
      );
    } catch (error) {
      this.failWriter(error);
      throw this.poisonError;
    }
  }

  private async writeFirstGroup(
    chunkSeq: number,
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    // Keep socket setup off the first-chunk critical path. Only a confirmed
    // HTTP success (or a settled resend) may start the background upgrade; an
    // unsettled outcome must never be followed by work on another transport.
    try {
      await this.writeHttpPages(chunkSeq, chunks, {
        'workflow.stream.ws.session_first_write': timing.sessionFirstWrite,
        'workflow.stream.ws.connection_attempt': 0,
        'workflow.stream.ws.connecting_at_write': false,
        'workflow.stream.ws.connect_deferred_at_write': true,
        'workflow.stream.ws.http_group_ordinal': 1,
        'workflow.stream.ws.session_to_write_ms':
          timing.startedAt - this.sessionCreatedAt,
      });
    } catch (error) {
      this.failWriter(error);
      throw this.poisonError;
    }
    if (this.mode === 'deferred') this.mode = 'waiting_to_connect';
  }

  release(): Promise<void> {
    return this.enqueue(async () => {
      if (this.mode === 'closed' || this.mode === 'poisoned') return;
      // Already released while its upgrade opens: keep the hand-off.
      if (this.parkOnOpen) return;
      // A released handle remains usable over HTTP with the same sequence
      // space. It never reconnects; its socket goes to the next writer.
      if (this.mode === 'ws' && this.parkSocket()) return;
      if (
        this.mode === 'connecting' &&
        this.connectionAttempt === 1 &&
        !this.parkOnOpen
      ) {
        // Let the initial upgrade finish for the next writer rather than
        // discarding a handshake that is already paid for.
        this.parkOnOpen = true;
        this.mode = 'http';
        this.transportDecision = Promise.resolve();
        return;
      }
      this.fallbackToHttpBeforeSend('stream writer released');
    });
  }

  dispose(): void {
    if (this.mode === 'closed') return;
    this.mode = 'closed';
    this.parkOnOpen = false;
    this.terminated.abort();
    this.finishDrainWait();
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('stream writer transport disposed'));
    }
    this.socket?.close(1000, 'stream writer disposed');
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      this.assertUsable();
      // A socket for a closed stream is no use to the next writer. A writer
      // whose first operation is close does not take an idle socket either:
      // an HTTP close measured faster than a close over the socket.
      this.abandonParkOnOpen('stream closed');
      if (
        this.mode === 'deferred' ||
        this.mode === 'waiting_to_connect' ||
        (this.connectAfterFirstWrite &&
          this.mode === 'connecting' &&
          this.connectionAttempt === 1)
      ) {
        await this.closeStreamOverHttp();
        this.mode = 'closed';
        this.socket?.close(1000, 'stream closed over HTTP');
        return;
      }
      await this.transportDecision;
      this.assertUsable();
      if (this.mode === 'http') {
        await this.closeStreamOverHttp();
        this.mode = 'closed';
        return;
      }
      await this.closeOverWs();
    });
  }

  /** An idle socket for a closed stream would only fail the next writer. */
  private async closeStreamOverHttp(): Promise<void> {
    await this.closeHttp();
    const { baseUrl } = getHttpUrl(this.config);
    discardIdleStreamSocket(
      streamSocketPoolKey(baseUrl, this.runId, this.name),
      'stream closed'
    );
  }

  private async closeOverWs(): Promise<void> {
    let reply: Record<string, unknown>;
    try {
      reply = await this.requestRetryingThrottle('close', (reqId) =>
        encodeStreamWsCloseRequest({ type: 'close', reqId })
      );
    } catch (error) {
      const httpRetry =
        error instanceof StreamWsRequestNotSentError ||
        error instanceof StreamWsCloseRetriableError;
      if (!httpRetry) throw error;
      // Idempotent: a retriable close failure already switched to HTTP.
      this.fallbackToHttpBeforeSend();
      await this.closeStreamOverHttp();
      this.mode = 'closed';
      return;
    }
    if (reply.type !== 'close_ack') {
      throw this.poison(
        new Error(`stream WebSocket close received ${reply.type}`)
      );
    }
    this.mode = 'closed';
    if (this.socket) beginNormalWsClose(this.socket, 'stream closed');
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => {});
    return result;
  }

  private assertUsable(): void {
    if (this.mode === 'poisoned') throw this.poisonError;
    if (this.mode === 'closed') throw new Error('stream writer is closed');
  }

  private startInitialConnect(): void {
    this.mode = 'connecting';
    this.connect = this.startConnect();
    this.transportDecision = this.makeTransportDecision(false);
  }

  /** One shared bounded decision for all operations queued while connecting. */
  private makeTransportDecision(reconnecting: boolean): Promise<void> {
    return new Promise((resolve) => {
      let decided = false;
      const decide = () => {
        if (decided) return;
        decided = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          if (this.mode === 'connecting') {
            this.mode = 'http';
            this.socket?.close(1000, 'connect budget expired');
          }
          this.abandonParkOnOpen('connect budget expired');
          decide();
        },
        reconnecting
          ? STREAM_WS_RECONNECT_BUDGET_MS
          : STREAM_WS_INITIAL_CONNECT_TIMEOUT_MS
      );
      timer.unref?.();
      void this.connect.then(decide);
    });
  }

  private startConnect(forceRefresh = false): Promise<void> {
    const startedAt = now();
    const timing: ConnectionTiming = {
      attempt: ++this.connectionAttempt,
      configStartedAt: startedAt,
      firstWriteSent: false,
    };
    this.connectionTiming = timing;
    return this.connectSocket(forceRefresh, timing).catch(() => {
      // Every failure before OPEN is a safe, session-long HTTP fallback. The
      // HTTP request itself still surfaces auth/configuration errors normally.
      if (this.mode === 'connecting') this.mode = 'http';
      this.parkOnOpen = false;
    });
  }

  /** Whether an in-flight connect should still produce a socket. */
  private wantsSocket(): boolean {
    return (
      this.mode === 'connecting' || (this.parkOnOpen && this.mode === 'http')
    );
  }

  private abandonParkOnOpen(reason: string): void {
    if (!this.parkOnOpen) return;
    this.parkOnOpen = false;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000, reason);
  }

  /**
   * Takes an idle socket for this stream before the first group, so a writer
   * that follows another one in the same process skips both the HTTP-first
   * groups and the handshake. Free when the pool has nothing for this stream.
   */
  private async adoptIdleSocket(): Promise<boolean> {
    if (!isWsStreamsTransportEnabled()) return false;
    const { baseUrl, usingProxy } = getHttpUrl(this.config);
    if (usingProxy) return false;
    const key = streamSocketPoolKey(baseUrl, this.runId, this.name);
    if (!hasIdleStreamSocket(key)) return false;
    let authorization: string | null;
    try {
      authorization = readAuthorization(
        (await getHttpConfig(this.config)).headers
      );
    } catch {
      return false;
    }
    if (this.mode !== 'deferred') return false;
    const idle = takeIdleStreamSocket(key, authorization);
    if (!idle) return false;
    const at = now();
    const timing: ConnectionTiming = {
      attempt: ++this.connectionAttempt,
      configStartedAt: at,
      configFinishedAt: at,
      firstWriteSent: false,
    };
    this.connectionTiming = timing;
    this.adopt(idle, timing);
    return true;
  }

  private adopt(idle: IdleStreamSocket, timing: ConnectionTiming): void {
    timing.reused = true;
    timing.openedAt = now();
    this.socket = idle.ws;
    this.wsUrl = idle.wsUrl;
    this.connectionWriterId =
      new URL(idle.wsUrl).searchParams.get('writerId') ?? undefined;
    this.lastAuthorization = idle.authorization;
    this.nextReqId = Math.max(this.nextReqId, idle.nextReqId);
    if (idle.writerDedupe) this.writerDedupe = true;
    this.mode = 'ws';
    this.transportDecision = Promise.resolve();
    this.attachSocket(idle.ws);
  }

  /**
   * Hands an open socket with nothing outstanding to the idle pool. A draining
   * or throttled socket is not reusable and takes the HTTP fallback instead.
   */
  private parkSocket(): boolean {
    const ws = this.socket;
    if (
      !ws ||
      ws.readyState !== 1 ||
      this.pending ||
      this.throttledSocket ||
      this.closeAcknowledged
    ) {
      return false;
    }
    this.socket = undefined;
    this.mode = 'http';
    this.transportDecision = Promise.resolve();
    this.park(ws);
    return true;
  }

  private park(ws: WebSocket): void {
    this.detachSocket?.();
    this.detachSocket = undefined;
    const { baseUrl } = getHttpUrl(this.config);
    parkIdleStreamSocket(streamSocketPoolKey(baseUrl, this.runId, this.name), {
      ws,
      wsUrl: this.wsUrl ?? ws.url,
      authorization: this.lastAuthorization,
      nextReqId: this.nextReqId,
      writerDedupe: this.writerDedupe,
    });
  }

  /** This writer's listeners for an open socket it owns. */
  private attachSocket(ws: WebSocket): void {
    const onError = (error: unknown) => {
      // Like close, let an already-delivered reply finish decoding so a
      // reset right behind a 429 sees the throttled state.
      void this.inbound.then(() => {
        // A released/replaced socket no longer owns this writer. Its teardown
        // error must not poison later HTTP writes.
        if (ws !== this.socket) return;
        if (this.isIdleThrottledSocket(ws)) {
          this.leaveThrottledSocketForHttp();
          return;
        }
        this.failUnknown(error);
      });
    };
    const onClose = (code: unknown) => {
      // A server may queue close immediately after its terminal reply. Let
      // the already-delivered message finish decoding first. Pass the socket
      // so a late close from a forced drain cannot retire its replacement.
      void this.inbound.then(() => this.handleSocketClose(Number(code), ws));
    };
    const onMessage = (raw: unknown) => {
      const receivedAt = now();
      this.inbound = this.inbound.then(() =>
        this.handleMessage(asBytes(raw), receivedAt)
      );
    };
    ws.on('error', onError);
    ws.on('close', onClose);
    ws.on('message', onMessage);
    this.detachSocket?.();
    this.detachSocket = () => {
      ws.off('error', onError);
      ws.off('close', onClose);
      ws.off('message', onMessage);
    };
  }

  private async connectSocket(
    forceRefresh: boolean,
    timing: ConnectionTiming
  ): Promise<void> {
    if (!isWsStreamsTransportEnabled()) {
      this.mode = 'http';
      return;
    }
    if (forceRefresh) {
      // Included in config_token_ms: a slow refresh must not disappear from the
      // first write after an auth-expiry reconnect.
      // Outside a Vercel function this invalidates @vercel/oidc's cached token.
      // Inside one, the invocation header remains authoritative; reconnecting
      // still re-resolves headers rather than retaining the old upgrade object.
      await getVercelOidcToken({
        expirationBufferMs: OIDC_FORCE_REFRESH_BUFFER_MS,
      }).catch(() => undefined);
    }
    const httpPromise = getHttpConfig(this.config).then((http) => {
      timing.configFinishedAt = now();
      return http;
    });
    const [{ WebSocket: WebSocketImpl }, http] = await Promise.all([
      import('ws'),
      httpPromise,
    ]);
    if (!this.wantsSocket()) return;
    if (
      forceRefresh &&
      readAuthorization(http.headers) === this.lastAuthorization
    ) {
      // A Vercel invocation's context token cannot be refreshed in place. Do
      // not reconnect with the bearer the server is explicitly draining.
      this.mode = 'http';
      return;
    }
    this.lastAuthorization = readAuthorization(http.headers);
    if (http.usingProxy) {
      this.mode = 'http';
      return;
    }
    if (!this.wantsSocket()) return;
    const poolKey = streamSocketPoolKey(http.baseUrl, this.runId, this.name);
    if (!forceRefresh && this.mode === 'connecting') {
      const idle = takeIdleStreamSocket(poolKey, this.lastAuthorization);
      if (idle) {
        this.adopt(idle, timing);
        return;
      }
    }
    if (this.parkOnOpen && hasIdleStreamSocket(poolKey)) {
      // Released, and the next writer already has a socket to take.
      this.parkOnOpen = false;
      return;
    }
    const url = getStreamWsProtocolV1Url(
      http.baseUrl,
      this.runId,
      this.name,
      this.writerId
    );
    this.wsUrl = url.toString();
    this.connectionWriterId = this.writerId;
    await withHttpClientSpan(
      {
        method: 'GET',
        url: this.wsUrl,
        spanName: 'workflow.stream.ws.connect',
        attributes: { 'workflow.stream.transport': 'ws' },
      },
      async () => {
        await injectTraceContextIntoHeaders(http.headers);
        if (!this.wantsSocket()) return;
        timing.socketStartedAt = now();
        const ws = new WebSocketImpl(url, {
          headers: headersToRecord(http.headers),
        });
        this.socket = ws;
        ws.binaryType = 'nodebuffer';
        ws.on('error', ignoreSocketError);

        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = () => {
            settled = true;
            ws.off('open', onOpen);
            ws.off('unexpected-response', onDeclined);
            ws.off('error', onFailed);
            ws.off('close', onFailed);
            resolve();
          };
          const onFailed = () => {
            if (settled) return;
            if (this.mode === 'connecting') this.mode = 'http';
            if (this.parkOnOpen && ws === this.socket) {
              this.parkOnOpen = false;
              this.socket = undefined;
            }
            settle();
          };
          const onOpen = () => {
            if (settled) return;
            timing.openedAt = now();
            if (this.mode === 'connecting') {
              this.mode = 'ws';
              this.attachSocket(ws);
            } else if (
              this.parkOnOpen &&
              this.mode === 'http' &&
              ws === this.socket
            ) {
              this.parkOnOpen = false;
              this.socket = undefined;
              this.park(ws);
            } else {
              ws.close(1000, 'HTTP fallback selected');
            }
            settle();
          };
          const onDeclined = (_request: unknown, response: unknown) => {
            // Listening transfers response cleanup responsibility from `ws`
            // to us. Drain when possible, then destroy the declined upgrade.
            const res = response as {
              resume?: () => void;
              destroy?: () => void;
            };
            res.resume?.();
            res.destroy?.();
            ws.close(1000, 'upgrade declined');
            onFailed();
          };
          ws.on('open', onOpen);
          ws.on('unexpected-response', onDeclined);
          ws.on('error', onFailed);
          ws.on('close', onFailed);
        });
      }
    );
  }

  private async handleMessage(
    raw: Uint8Array,
    receivedAt: number
  ): Promise<void> {
    try {
      const frame = decodeFrame(raw);
      const reply = parseStreamWsReply(frame.meta, frame.body);
      if (reply.type === 'drain') {
        this.handleDrain(reply.reason, reply.graceMs);
        return;
      }
      const pending = this.pending;
      if (
        !pending ||
        reply.reqId === undefined ||
        reply.reqId !== pending.reqId
      ) {
        if (reply.type === 'error') {
          throw new Error(
            `stream WebSocket connection failed (${reply.status}): ${reply.message ?? 'unknown error'}`
          );
        }
        throw new Error('stream WebSocket reply cannot be correlated');
      }
      this.pending = undefined;
      pending.replyReceivedAt = receivedAt;
      clearTimeout(pending.timer);
      if (reply.type === 'close_ack') this.closeAcknowledged = true;
      if (reply.type === 'error') {
        pending.reject(this.requestError(pending, reply));
      } else {
        if (reply.type === 'write_ack') this.idleReconnects = 0;
        pending.resolve(reply);
      }
    } catch (error) {
      this.failUnknown(error);
    }
  }

  private handleDrain(
    reason: 'auth_expiry' | 'max_duration',
    graceMs: number
  ): void {
    if (this.mode === 'draining') {
      if (reason === 'auth_expiry') this.drainReason = reason;
      return;
    }
    if (this.mode !== 'ws') return;
    this.mode = 'draining';
    this.drainReason = reason;
    this.transportDecision = new Promise<void>((resolve) => {
      this.releaseDrainWait = resolve;
    });
    const socket = this.socket;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      if (this.mode !== 'draining' || socket !== this.socket) return;
      if (this.pending) {
        this.failUnknown(
          new Error('stream WebSocket drain expired before request reply')
        );
        return;
      }
      socket?.close(1001, 'stream drain grace expired');
      this.handleSocketClose(1001, socket);
    }, timerDelayMs(graceMs));
    this.drainTimer.unref?.();
  }

  private handleSocketClose(code: number, socket = this.socket): void {
    if (socket !== this.socket) return;
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    if (
      this.mode === 'closed' ||
      this.mode === 'http' ||
      this.mode === 'poisoned' ||
      this.closeAcknowledged
    ) {
      return;
    }
    if (this.pending) {
      this.failUnknown(new Error('stream WebSocket closed before reply'));
      return;
    }
    if (socket && this.isIdleThrottledSocket(socket) && this.mode === 'ws') {
      // The server ended the connection after a retryable rejection. A
      // draining connection instead takes the normal drain path below.
      this.leaveThrottledSocketForHttp();
      return;
    }
    if (this.mode === 'draining' && code !== 1001) {
      // No request is pending, so there is no unknown write to protect. The
      // promised drain close shape was not honored; fail closed to HTTP rather
      // than leaving queued operations parked forever.
      this.drainReason = undefined;
      this.mode = 'http';
      this.socket = undefined;
      this.finishDrainWait();
      return;
    }
    if (this.mode === 'draining') {
      const forceRefresh = this.drainReason === 'auth_expiry';
      this.drainReason = undefined;
      if (this.idleReconnects >= MAX_IDLE_RECONNECTS) {
        this.mode = 'http';
        this.socket = undefined;
        this.finishDrainWait();
        return;
      }
      this.idleReconnects++;
      this.mode = 'connecting';
      this.socket = undefined;
      this.connect = this.startConnect(forceRefresh);
      const nextDecision = this.makeTransportDecision(true);
      this.transportDecision = nextDecision;
      void nextDecision.then(() => this.finishDrainWait());
      return;
    }
    // Clean idle infrastructure close: reconnect with the same writer identity
    // and next writer-local sequence, but cap eager attempts so a draining
    // server cannot create an open/close hot loop for the invocation lifetime.
    // Do not proactively recycle an accepted v1 connection: without a drain
    // control frame, the client cannot fence a concurrent server-side teardown
    // from a newly opened socket. A future protocol may add that handshake.
    if (this.idleReconnects >= MAX_IDLE_RECONNECTS) {
      this.mode = 'http';
      this.socket = undefined;
      return;
    }
    this.idleReconnects++;
    this.mode = 'connecting';
    this.socket = undefined;
    this.connect = this.startConnect();
    this.transportDecision = this.makeTransportDecision(true);
  }

  private async request(
    operation: Operation,
    buildFrame: (reqId: number) => Uint8Array,
    writeTiming?: WriteTiming,
    writeMetadata?: WriteMetadata,
    maxMessageBytes = wsMaxMessageBytes()
  ): Promise<Record<string, unknown>> {
    this.assertUsable();
    const ws = this.socket;
    if (this.mode !== 'ws' || !ws || ws.readyState !== 1) {
      throw new StreamWsRequestNotSentError(
        new Error('stream WebSocket is not open before send')
      );
    }
    const reqId = this.nextReqId++;
    let frame: Uint8Array;
    try {
      frame = buildFrame(reqId);
    } catch (error) {
      throw new StreamWsRequestNotSentError(error);
    }
    if (frame.byteLength > maxMessageBytes) {
      throw new StreamWsRequestNotSentError(
        new Error(
          `stream WebSocket message is ${frame.byteLength} bytes; maximum is ${maxMessageBytes}`
        )
      );
    }
    const connectionTiming = this.connectionTiming;
    const connectionFirstWrite = connectionTiming?.firstWriteSent === false;
    const detailedTiming =
      writeTiming && (writeTiming.sessionFirstWrite || connectionFirstWrite)
        ? writeTiming
        : undefined;
    return withHttpClientSpan(
      {
        method: 'POST',
        url: this.wsUrl ?? 'ws://unknown',
        spanName: 'workflow.stream.write',
        attributes: {
          'workflow.stream.transport': 'ws',
          'workflow.stream.ws.req_id': reqId,
          'workflow.stream.ws.writer_id': this.writerId,
          ...(this.connectionWriterId &&
          this.connectionWriterId !== this.writerId
            ? {
                'workflow.stream.ws.connection_writer_id':
                  this.connectionWriterId,
              }
            : {}),
          ...(writeMetadata
            ? {
                'workflow.stream.ws.chunk_seq': writeMetadata.chunkSeq,
                'workflow.stream.ws.num_chunks': writeMetadata.numChunks,
              }
            : {}),
          ...firstWriteAttributes(
            detailedTiming,
            connectionTiming,
            this.sessionCreatedAt
          ),
        },
      },
      async (span) => {
        if (detailedTiming) {
          recordFirstWriteSetup(span, detailedTiming, connectionTiming);
        }
        let pending: PendingRequest | undefined;
        const response = new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            // With no v1 progress/control reply, silence cannot distinguish a
            // slow accepted request from a dead socket. Expiry is therefore an
            // unknown outcome, settled like any other (`failUnknown`). Every
            // callback below checks that the request is still the pending
            // one, so one from a retired request or socket changes nothing.
            const timer = setTimeout(() => {
              if (this.pending !== pending) return;
              this.failUnknown(
                new Error(
                  `stream WebSocket request ${reqId} timed out with no reply`
                )
              );
            }, getRequestTimeoutMs());
            timer.unref?.();
            pending = { reqId, operation, resolve, reject, timer };
            this.pending = pending;
            try {
              if (detailedTiming) {
                recordFirstWriteSend(
                  span,
                  detailedTiming,
                  connectionTiming,
                  pending
                );
              }
              ws.send(frame, (error) => {
                // Ignore a delayed send error from a socket that already
                // timed out and retired: otherwise it would poison the
                // recovered writer or fail a later write on a new socket.
                if (!error || this.pending !== pending) return;
                this.failUnknown(error);
              });
            } catch (error) {
              if (this.pending === pending) this.failUnknown(error);
            }
          }
        );
        try {
          return await response;
        } finally {
          if (detailedTiming) {
            recordFirstWriteReply(span, detailedTiming, pending);
          }
        }
      }
    );
  }

  private finishDrainWait(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    const release = this.releaseDrainWait;
    this.releaseDrainWait = undefined;
    release?.();
  }

  private fallbackToHttpBeforeSend(reason = 'HTTP fallback before send'): void {
    this.mode = 'http';
    this.drainReason = undefined;
    const socket = this.socket;
    this.socket = undefined;
    // HTTP writes must not wait for a retired upgrade to finish negotiating.
    this.transportDecision = Promise.resolve();
    this.finishDrainWait();
    if (socket) beginNormalWsClose(socket, reason);
  }

  /**
   * Classifies a correlated error and applies its session effect
   * synchronously, before a close the server queued behind it is handled.
   */
  private requestError(
    pending: PendingRequest,
    reply: StreamWsErrorMeta
  ): unknown {
    const detail = `(${reply.status}): ${reply.message ?? 'unknown error'}`;
    if (reply.status === 429) {
      // The one retryable rejection: the request did not apply. Remember the
      // socket so its close (servers before the retryable-rejection contract
      // always send one) moves the session to HTTP instead of reconnecting.
      this.throttledSocket = this.socket;
      return new StreamWsThrottledError(
        `stream WebSocket ${pending.operation} throttled ${detail}`,
        parseRetryAfter(reply.retryAfter)
      );
    }
    if (
      pending.operation === 'close' &&
      reply.status >= 500 &&
      reply.status <= 599
    ) {
      this.fallbackToHttpBeforeSend('stream close retried over HTTP');
      return new StreamWsCloseRetriableError(
        `stream WebSocket close failed ${detail}`
      );
    }
    if (
      pending.operation === 'write' &&
      reply.status >= 500 &&
      reply.status <= 599 &&
      this.mode !== 'poisoned' &&
      this.mode !== 'closed'
    ) {
      // An append 5xx (such as the server's deadline answer) may have
      // applied. The server ends the connection after it.
      this.retireSocketAfterUnknownWrite();
      return new StreamWsWriteOutcomeUnknown(
        new Error(`stream WebSocket write failed ${detail}`)
      );
    }
    // Every other status is terminal: v1 defines 429 as the only known
    // non-applied outcome. A 409 append also means the stream takes no more
    // chunks, so retrying the step cannot help (`markStreamUnwritable`).
    const message = `stream WebSocket request failed ${detail}`;
    const poisoned = this.poison(
      pending.operation === 'write' && reply.status === 409
        ? streamUnwritableError(message)
        : new Error(message)
    );
    this.socket?.close(1011, 'stream request failed');
    return poisoned;
  }

  /**
   * Sends one request, resending it (same frame contents, new reqId) after
   * each correlated 429 on the shared event-write throttle budget. A resend
   * whose socket closed meanwhile, or one past the budget, throws
   * StreamWsRequestNotSentError, which callers turn into an HTTP fallback.
   */
  private async requestRetryingThrottle(
    operation: Operation,
    buildFrame: (reqId: number) => Uint8Array,
    writeTiming?: WriteTiming,
    writeMetadata?: WriteMetadata,
    maxMessageBytes?: number
  ): Promise<Record<string, unknown>> {
    // `bounded`: past the budget the request falls back to HTTP, whose default
    // undici transport has its own 429 policy, rather than failing the write,
    // so a longer wait on the socket would buy little.
    const waitOutThrottle = createThrottleWaiter(
      operation === 'write' ? 'writing stream chunks' : 'writing stream close',
      'bounded'
    );
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request(
          operation,
          buildFrame,
          attempt === 0 ? writeTiming : undefined,
          writeMetadata,
          maxMessageBytes
        );
      } catch (error) {
        if (!(error instanceof StreamWsThrottledError)) throw error;
        await this.waitOutThrottle(waitOutThrottle, error);
      }
    }
  }

  private async waitOutThrottle(
    wait: (error: StreamWsThrottledError, signal: AbortSignal) => Promise<void>,
    error: StreamWsThrottledError
  ): Promise<void> {
    try {
      await wait(error, this.terminated.signal);
    } catch {
      // Disposed or poisoned during the wait.
      this.assertUsable();
      // Budget exhausted. The request did not apply and nothing is
      // outstanding, so hand it to HTTP, whose default undici transport applies
      // its own 429 policy, rather than failing a write HTTP would complete.
      this.fallbackToHttpBeforeSend('stream request throttled');
      throw new StreamWsRequestNotSentError(error);
    } finally {
      this.throttledSocket = undefined;
    }
    // A drain during the wait parks here until its reconnect is decided; the
    // resend then goes over the new socket, or over HTTP.
    await this.transportDecision;
    this.assertUsable();
  }

  private isIdleThrottledSocket(socket: WebSocket): boolean {
    return (
      !this.pending && socket === this.throttledSocket && socket === this.socket
    );
  }

  /**
   * The connection ended after a retryable rejection with nothing outstanding:
   * the rejected request did not apply, so it and everything after it can go
   * over HTTP rather than reconnecting.
   */
  private leaveThrottledSocketForHttp(): void {
    this.drainReason = undefined;
    this.mode = 'http';
    this.socket = undefined;
    this.finishDrainWait();
  }

  private failUnknown(error: unknown): void {
    const pending = this.pending;
    if (
      pending?.operation === 'write' &&
      this.mode !== 'poisoned' &&
      this.mode !== 'closed'
    ) {
      // The write may or may not have applied. Hand it to the write that sent
      // it (`writeInternal`), which resends it or fails the writer.
      this.pending = undefined;
      clearTimeout(pending.timer);
      this.retireSocketAfterUnknownWrite();
      pending.reject(new StreamWsWriteOutcomeUnknown(error));
      return;
    }
    this.failWriter(error);
  }

  /** Fails the writer for good with `error`. */
  private failWriter(error: unknown): void {
    const poisoned = this.poison(error);
    this.finishDrainWait();
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(poisoned);
    }
    this.socket?.close(1011, 'unknown stream write outcome');
  }

  private poison(error: unknown): unknown {
    if (this.mode !== 'poisoned') {
      this.mode = 'poisoned';
      this.poisonError = error;
      this.terminated.abort();
    }
    return this.poisonError;
  }
}

export function createStreamWriteSession(
  runId: string,
  name: string,
  writerId: string,
  config: APIConfig | undefined,
  writeHttp: StreamHttpWriter,
  closeHttp: () => Promise<void>,
  connectAfterFirstWrite = true
): StreamWriteSession {
  return new VercelStreamWriteSession(
    runId,
    name,
    StreamWriterIdSchema.parse(writerId),
    config,
    writeHttp,
    closeHttp,
    connectAfterFirstWrite
  );
}
