import type { Attributes, Span } from '@opentelemetry/api';
import { getVercelOidcToken } from '@vercel/oidc';
import { timerDelayMs } from '@workflow/utils';
import type { StreamWriteSession } from '@workflow/world';
import type { WebSocket } from 'ws';
import { createThrottleWaiter } from './event-retry.js';
import { decodeFrame } from './frames.js';
import {
  getRequestTimeoutMs,
  headersToRecord,
  parseRetryAfter,
  withHttpClientSpan,
} from './http-core.js';
import { normalizeStreamChunks } from './stream-chunks.js';
import { streamUnwritableError } from './stream-errors.js';
import {
  encodeStreamWsCloseRequest,
  encodeStreamWsWriteRequest,
  getStreamWsProtocolV1Url,
  parseStreamWsReply,
  type StreamWriterId,
  StreamWriterIdSchema,
  type StreamWsErrorMeta,
  streamWsWriteBatchEnd,
} from './stream-ws-protocol-v1.js';
import { injectTraceContextIntoHeaders } from './telemetry.js';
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
 * One stateful stream-writer lifetime. Requests are deliberately serialized;
 * an unacknowledged frame has an unknown outcome and poisons the session rather
 * than being replayed over HTTP or another socket. Serialization is also what
 * makes a correlated 429 retryable: v1 permits a resend only when no other
 * request was outstanding when the rejection arrived, which always holds here.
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

  constructor(
    private readonly runId: string,
    private readonly name: string,
    private readonly writerId: StreamWriterId,
    private readonly config: APIConfig | undefined,
    private readonly writeHttp: (
      chunks: (string | Uint8Array)[],
      attributes?: Attributes,
      onRequestDispatched?: () => void
    ) => Promise<void>,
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
      await this.writeFirstGroup(chunks, timing);
      return;
    }
    if (this.mode === 'waiting_to_connect') {
      await this.writeSecondGroupAndStartConnect(chunks, timing);
      return;
    }
    if (this.shouldWriteHttpWhileConnecting()) {
      await this.writeWhileInitialConnectRuns(chunks, timing);
      return;
    }
    await this.transportDecision;
    this.assertUsable();
    if (this.mode === 'http') {
      await this.writeHttpOrFail(chunks);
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
              },
              batch
            ),
          offset === 0 ? timing : undefined,
          { chunkSeq: chunkSeq + offset, numChunks: batch.length },
          maxMessageBytes
        );
      } catch (error) {
        if (!(error instanceof StreamWsRequestNotSentError)) throw error;
        this.fallbackToHttpBeforeSend();
        await this.writeHttpOrFail(chunks.slice(offset));
        return;
      }
      if (reply.type !== 'write_ack') {
        throw this.poison(
          new Error(`stream WebSocket write received ${reply.type}`)
        );
      }
      offset = end;
    }
  }

  /**
   * An HTTP write whose outcome may be unknown fails the writer, as on every
   * other transport, so a queued write cannot apply ahead of it.
   */
  private async writeHttpOrFail(
    chunks: (string | Uint8Array)[]
  ): Promise<void> {
    try {
      await this.writeHttp(chunks);
    } catch (error) {
      this.failUnknown(error);
      throw this.poisonError;
    }
  }

  private shouldWriteHttpWhileConnecting(): boolean {
    return this.mode === 'connecting' && this.connectionAttempt === 1;
  }

  private async writeWhileInitialConnectRuns(
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    // Continue complete groups over HTTP while the initial socket opens in the
    // background. No write waits for the upgrade; the serial operation chain
    // prevents WS from overtaking HTTP. An HTTP failure poisons the writer
    // because its outcome may be unknown and must never be replayed over WS.
    try {
      await this.writeHttp(chunks, {
        'workflow.stream.ws.session_first_write': timing.sessionFirstWrite,
        'workflow.stream.ws.connection_attempt': this.connectionAttempt,
        'workflow.stream.ws.connecting_at_write': true,
        'workflow.stream.ws.session_to_write_ms':
          timing.startedAt - this.sessionCreatedAt,
      });
    } catch (error) {
      this.failUnknown(error);
      throw this.poisonError;
    }
  }

  private async writeSecondGroupAndStartConnect(
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    try {
      await this.writeHttp(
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
      this.failUnknown(error);
      throw this.poisonError;
    }
  }

  private async writeFirstGroup(
    chunks: (string | Uint8Array)[],
    timing: WriteTiming
  ): Promise<void> {
    // Keep socket setup off the first-chunk critical path. Only a confirmed
    // HTTP success may start the background upgrade; an ambiguous outcome must
    // never be followed by work on another transport.
    try {
      await this.writeHttp(chunks, {
        'workflow.stream.ws.session_first_write': timing.sessionFirstWrite,
        'workflow.stream.ws.connection_attempt': 0,
        'workflow.stream.ws.connecting_at_write': false,
        'workflow.stream.ws.connect_deferred_at_write': true,
        'workflow.stream.ws.http_group_ordinal': 1,
        'workflow.stream.ws.session_to_write_ms':
          timing.startedAt - this.sessionCreatedAt,
      });
    } catch (error) {
      this.failUnknown(error);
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
            // unknown outcome and must poison rather than replay.
            const timer = setTimeout(() => {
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
                if (!error) return;
                this.failUnknown(error);
              });
            } catch (error) {
              this.failUnknown(error);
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
    // Every other status is terminal: v1 defines 429 as the only known
    // non-applied outcome, and an append's status alone cannot prove whether
    // its chunks were written. A 409 append also means the stream takes no
    // more chunks, so retrying the step cannot help (`markStreamUnwritable`).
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
  writeHttp: (
    chunks: (string | Uint8Array)[],
    attributes?: Attributes,
    onRequestDispatched?: () => void
  ) => Promise<void>,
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
