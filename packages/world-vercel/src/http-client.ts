import type { IncomingHttpHeaders } from 'node:http';
import { globalSingleton } from '@workflow/utils';
import { envNumber, isNodeHttpEnabled } from '@workflow/world';
import {
  createNodeHttpAgents,
  destroyNodeHttpAgents,
  type NodeHttpAgents,
} from '@workflow/world/node-http.js';
import {
  Agent,
  DecoratorHandler,
  type Dispatcher,
  RetryAgent,
  type RetryHandler,
} from 'undici';
import { QUEUE_REQUEST_DEADLINE_CODE } from './queue-request-deadline.js';
import { RESPONSE_DEADLINE_CODE } from './response-deadline.js';
import type { APIConfig } from './utils.js';
import { version } from './version.js';

/**
 * This module's process-wide state: the shared connection pools.
 *
 * On `globalThis` rather than at module scope because a bundler can put several
 * copies of this file in one process (see `globalSingleton`). Per-copy pools
 * would mean per-copy keep-alive connections: a `register()` that warms the
 * world would warm a pool no route ever dispatches on, and every layer would
 * pay its own TCP and TLS handshake on its first request. The recycler's
 * failure accounting would be split the same way, so a wedged origin would have
 * to be detected once per copy.
 */
const pools = globalSingleton('@workflow/world-vercel//httpPools', 1, () => ({
  dispatcher: undefined as RetryAgent | undefined,
  queueDispatcher: undefined as RetryAgent | undefined,
  streamDispatcher: undefined as RetryAgent | undefined,
  streamCloseDispatcher: undefined as RetryAgent | undefined,
  nodeHttpAgents: undefined as NodeHttpAgents | undefined,
}));

/**
 * Shared between all agents: connection pooling only. `pipelining` is
 * deliberately NOT set here: undici overloads that single option to mean both
 * "H1 pipelining depth" and "max in-flight H2 streams per connection", and the
 * two paths want opposite values. Each agent sets it explicitly below.
 */
const BASE_AGENT_OPTIONS = {
  connections: 8,
  keepAliveTimeout: 10_000,
};

/**
 * Per-phase deadlines for the `node:http` transport under `WORKFLOW_NODE_HTTP`,
 * matching undici's `headersTimeout` / `bodyTimeout` defaults (300s).
 *
 * The undici agents configured in this module never set these explicitly, so
 * they inherit undici's 300s defaults, which bound a dead-but-not-reset socket.
 * `nodeHttpFetch` arms neither timer unless a value is passed, so the same
 * values must be supplied at every node:http call site; otherwise a request
 * that opts out of the whole-request deadline (`timeoutMs: null`) would have no
 * per-phase deadline at all and could hang until the function itself times out.
 */
export const NODE_HTTP_HEADERS_TIMEOUT_MS = 300_000;
export const NODE_HTTP_BODY_TIMEOUT_MS = 300_000;

/**
 * In-flight H2 streams allowed per connection. Matches undici's
 * `maxConcurrentStreams` default (100), which is the real ceiling once the
 * server's SETTINGS_MAX_CONCURRENT_STREAMS is known, so this only has to be
 * large enough not to be the binding constraint. The Vercel edge advertises
 * SETTINGS_MAX_CONCURRENT_STREAMS 160, so it isn't.
 *
 * Note that undici's `maxConcurrentStreams` *option* is not this gate: it only
 * seeds `peerMaxConcurrentStreams` at connect time and is then overwritten by
 * the server's SETTINGS. Raising it is inert: measured at ±1.6% (inside a 6.1%
 * noise floor) across every workload shape. `pipelining` is the only knob that
 * actually gates in-flight streams; see EVENTS_AGENT_OPTIONS.
 */
const H2_MAX_IN_FLIGHT_STREAMS = 100;

/**
 * H2 *receive* flow-control windows for the events agent, in bytes.
 *
 * undici defaults to a 256 KiB stream window and a 512 KiB connection window.
 * Both are far below the bandwidth-delay product of this path: a Vercel Function
 * sees roughly 9 ms RTT to the edge (measured from iad1 against
 * edge-terminated routes), so once a response exceeds the window the origin has
 * to stop and wait for a WINDOW_UPDATE, costing a round trip per window's worth
 * of body. Event-log reads on replay are exactly that shape.
 *
 * The two windows have to be raised together, because whichever is left small
 * becomes the binding constraint on its own:
 *  - a single read (one in-flight stream) is capped by the *stream* window;
 *    raising only the connection window changes nothing.
 *  - concurrent reads share the *connection* window; raising only the stream
 *    window relocates the stall to the connection level, and measured
 *    slightly *worse* than leaving both alone.
 * Measured against a loopback H2 origin mirroring the edge's SETTINGS at 10 ms
 * RTT, these cut read wall time by 76–86% versus undici's defaults across 1, 4
 * and 32 concurrent reads, against noise floors of 0.3–3.9%.
 *
 * Sizing: the stream window is what binds a single read, and 4 MiB captures that
 * win in full (a 4 MiB page goes from 216 ms to 17 ms; 2 MiB only reaches 29 ms).
 * That single-read shape is the one replay actually produces, since event-log
 * pages are read sequentially and page size is server-driven with no byte cap, so
 * a page carrying large step payloads can be multiple MiB. The connection window
 * has to be several times the stream window or concurrent reads stall on it
 * instead: at 32 concurrent reads 8 MiB is no better than 1 MiB/8 MiB while
 * 16 MiB is 25% faster, and 32 MiB adds nothing further.
 *
 * Cost: a receive window is a ceiling on how many unacked bytes the origin may
 * have in flight toward this process, so 8 connections x 16 MiB bounds the
 * transport's worst-case buffering. Under an adversarial slow consumer (8
 * concurrent 8 MiB bodies read one chunk per ms) peak RSS measured ~60–100 MiB
 * above the smaller settings. It is a ceiling rather than an allocation, and only
 * fills when the origin outruns the consumer; the events readers decode a whole
 * response body anyway, so those bytes reach app memory either way. The write
 * path is unaffected, since receive windows don't govern uploads, and with four
 * interleaved controls every setting lands within a 1.3% noise floor.
 */
const H2_STREAM_WINDOW_BYTES = 4 * 1024 * 1024;
const H2_CONNECTION_WINDOW_BYTES = 16 * 1024 * 1024;

/**
 * Options for the default undici Agent: the queue client (webhook
 * respondWith), v3 `makeRequest`, deployment resolution, and run-key fetch.
 * Exported so tests can assert the transport configuration.
 *
 * HTTP/2 is intentionally OFF here: it deadlocks the webhook respondWith
 * mechanism and hangs duplex streaming in Vercel Functions (observed as 120s
 * E2E timeouts on the webhook/hook workflows). Only the events API, which
 * doesn't use those mechanisms, opts into H2; see EVENTS_AGENT_OPTIONS.
 */
export const DEFAULT_AGENT_OPTIONS = {
  ...BASE_AGENT_OPTIONS,
  allowH2: false,
  // HTTP/1.1 pipelining is disabled (pipelining: 1) because it causes
  // head-of-line blocking that deadlocks the webhook respondWith mechanism.
  pipelining: 1,
} as const;

/**
 * Connections the queue client's agent may open to VQS.
 *
 * Deliberately far above `BASE_AGENT_OPTIONS.connections` (8). That cap is
 * sized for the control-plane paths, where a single invocation issues a handful
 * of requests and the pool is what stops one process opening a connection per
 * request. The queue client's shape is the opposite: it issues roughly two
 * small requests per invocation (one `acknowledgeMessage`, plus a
 * `changeVisibility` per renewal interval), so its concurrency tracks how many
 * invocations the compute instance is serving at once, not any per-request
 * fan-out.
 *
 * With the two sharing one 8-connection pool, invocation concurrency became the
 * binding constraint on acknowledging messages, and that is a worse place for a
 * queue than a slow ack: waiting for a free connection is not covered by
 * `headersTimeout`, which undici only arms once a request reaches a socket.
 * The k-th queued request therefore settled at `ceil(k / 8) x headersTimeout`,
 * so a transport fault that should have surfaced as one timed-out ack instead
 * grew without bound as the backlog deepened, and each invocation the platform
 * killed for exceeding `maxDuration` left its message unacknowledged for the
 * queue to redeliver, adding another ack to the same queue.
 *
 * Override with `WORKFLOW_VERCEL_QUEUE_CONNECTIONS`.
 */
export const QUEUE_AGENT_CONNECTIONS = 64;

/**
 * Total deadline for one queue-client request, measured from `dispatch`.
 *
 * The queue client is the only request path in this package with no deadline of
 * its own: `makeRequest` and `instrumentedFetch` wrap every call in
 * `AbortSignal.timeout(getRequestTimeoutMs())`, but `QueueClient` calls global
 * `fetch` itself and cannot be handed one (it accepts a `dispatcher` and no
 * `fetch` override). Left alone it inherits undici's 300s `headersTimeout`
 * default, plus however long the request waited for a connection first.
 *
 * 30s rather than `REQUEST_TIMEOUT_MS` (60s): this bounds the calls that hold a
 * message's lease, and it has to leave the visibility-renewal loop room to
 * notice a failure and retry (`@vercel/queue` renews at 60s intervals and
 * retries a failed renewal after 3s) before the 300s lease lapses.
 *
 * Override with `WORKFLOW_VERCEL_QUEUE_TIMEOUT_MS`; the clamp floor keeps a
 * misconfigured value from failing healthy acknowledgements.
 */
export const QUEUE_REQUEST_TIMEOUT_MS = 30_000;

/** Effective queue-request deadline, read per call so tests can override it. */
export const getQueueRequestTimeoutMs = (): number =>
  envNumber('WORKFLOW_VERCEL_QUEUE_TIMEOUT_MS', QUEUE_REQUEST_TIMEOUT_MS, {
    integer: true,
    min: 5_000,
    max: 120_000,
  });

/**
 * How long an idle queue connection stays in the pool.
 *
 * A Fluid instance publishes in bursts (one or two sends per invocation), so
 * the gap between sends on one connection is set by traffic, not by the
 * request. Any gap above `keepAliveTimeout` reopens the connection inside the
 * send, adding a TCP and TLS handshake to the send's latency. 60s keeps
 * instances that publish every 10-60s on a warm connection.
 *
 * The queue endpoint sends no `Keep-Alive` hint, so this value must stay below
 * the endpoint's own idle timeout; otherwise the client could reuse a socket
 * the server has already closed.
 *
 * Override with `WORKFLOW_VERCEL_QUEUE_KEEP_ALIVE_MS`; the clamp ceiling keeps
 * a misconfigured value below the endpoint's idle timeout.
 */
export const QUEUE_AGENT_KEEP_ALIVE_TIMEOUT_MS = 60_000;

/**
 * Options for the queue client's undici Agent: the default H1 configuration,
 * with its own connection budget (see QUEUE_AGENT_CONNECTIONS), a longer idle
 * timeout (see QUEUE_AGENT_KEEP_ALIVE_TIMEOUT_MS), and explicit
 * per-phase deadlines rather than undici's 300s defaults, since nothing else
 * bounds this path.
 */
export function getQueueAgentOptions() {
  const timeoutMs = getQueueRequestTimeoutMs();
  return {
    ...DEFAULT_AGENT_OPTIONS,
    connections: envNumber(
      'WORKFLOW_VERCEL_QUEUE_CONNECTIONS',
      QUEUE_AGENT_CONNECTIONS,
      { integer: true, min: 1, max: 1024 }
    ),
    keepAliveTimeout: envNumber(
      'WORKFLOW_VERCEL_QUEUE_KEEP_ALIVE_MS',
      QUEUE_AGENT_KEEP_ALIVE_TIMEOUT_MS,
      { integer: true, min: 1_000, max: 240_000 }
    ),
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  };
}

/**
 * `DecoratorHandler` forwards every dispatch callback to the handler it wraps,
 * but its published type declares only a constructor, so `super.onRequestStart`
 * and friends are invisible to TypeScript. This re-types the base with the
 * callbacks the subclass below overrides, as present rather than optional, so
 * the subclass can be written against real types instead of `any`.
 */
interface ForwardingHandler {
  onRequestStart(
    controller: Dispatcher.DispatchController,
    context: unknown
  ): void;
  onRequestUpgrade(
    controller: Dispatcher.DispatchController,
    statusCode: number,
    headers: IncomingHttpHeaders,
    socket: unknown
  ): void;
  onResponseStart(
    controller: Dispatcher.DispatchController,
    statusCode: number,
    headers: IncomingHttpHeaders,
    statusMessage?: string
  ): void;
  onResponseData(
    controller: Dispatcher.DispatchController,
    chunk: Buffer
  ): void;
  onResponseEnd(
    controller: Dispatcher.DispatchController,
    trailers: IncomingHttpHeaders
  ): void;
  onResponseError(
    controller: Dispatcher.DispatchController,
    error: Error
  ): void;
}
type ForwardingHandlerCtor = new (
  handler: Dispatcher.DispatchHandler
) => ForwardingHandler;
const ForwardingHandler = DecoratorHandler as unknown as ForwardingHandlerCtor;

/**
 * Stands in for the controller of a request that is failed before undici has
 * handed one over, which it only does once the request reaches a connection.
 * Reads as aborted, so the RetryAgent the handler sits under passes the
 * failure on instead of weighing a retry.
 */
function unsentRequestController(error: Error): Dispatcher.DispatchController {
  return {
    aborted: true,
    paused: false,
    reason: error,
    abort() {},
    pause() {},
    resume() {},
  } as Dispatcher.DispatchController;
}

/**
 * Wraps a dispatcher so every request it carries ends after `timeoutMs`,
 * measured from `dispatch` and therefore including any time spent waiting for
 * a free connection.
 *
 * That last part is the whole point, and neither of the two obvious ways to get
 * it works:
 *
 * - `opts.signal` is ignored at the `dispatch` level. undici's higher-level
 *   `request` / `fetch` entry points translate a signal before dispatching, so
 *   injecting one from an interceptor changes nothing (measured: a request
 *   given a 2s injected signal still settled at the 60s `headersTimeout`).
 * - A timer armed in `onRequestStart` cannot see the wait either, because
 *   undici raises that callback only once the request reaches a connection.
 *
 * So the timer is armed in the interceptor, at dispatch. When it fires, two
 * things happen:
 *
 * - The request is aborted through the controller `onRequestStart` handed
 *   over, if it has one. A request that is still queued has none, and is
 *   aborted the instant it reaches a connection, so it is never sent late.
 * - The caller is failed there and then, by handing its handler the deadline
 *   error directly, and everything the request does afterwards is dropped.
 *
 * The second is what makes this a bound. An abort alone ends the caller's
 * wait only if the request has reached a connection and the transport acts
 * on the abort: a request held in the pool queue, connecting or in a TLS
 * handshake has no controller to abort, so it used to wait for the requests
 * ahead of it to end first, and if one of those never did, neither did it.
 * The queue client awaits these calls with nothing else racing them (it
 * accepts a dispatcher and no `fetch` or signal), so this is the only place
 * its wait can be ended.
 *
 * Exported so tests can compose it over a dispatcher that holds requests.
 */
export function deadlineInterceptor(
  timeoutMs: number
): (dispatch: Dispatcher['dispatch']) => Dispatcher['dispatch'] {
  class DeadlineHandler extends ForwardingHandler {
    /** Set when the deadline fired, to the error the request ends with. */
    #expired: Error | undefined;
    /** Whether the wrapped handler has been given its last callback. */
    #settled = false;
    #controller: Dispatcher.DispatchController | undefined;
    #timer: ReturnType<typeof setTimeout>;

    constructor(handler: Dispatcher.DispatchHandler) {
      super(handler);
      this.#timer = setTimeout(() => {
        const error = Object.assign(
          new Error(`Queue request exceeded its ${timeoutMs}ms deadline`),
          // Lets a send's retry policy tell it apart (queue-send-retry.ts).
          { code: QUEUE_REQUEST_DEADLINE_CODE }
        );
        this.#expired = error;
        // An abort that takes effect reports back through `onResponseError`,
        // possibly before this returns. Whether or not it does, the caller
        // is failed now.
        this.#controller?.abort(error);
        this.#fail(this.#controller ?? unsentRequestController(error), error);
      }, timeoutMs);
      // Never hold the process open for a deadline with nothing left to abort.
      this.#timer.unref?.();
    }

    #fail(controller: Dispatcher.DispatchController, error: Error): void {
      if (this.#settled) return;
      this.#settled = true;
      clearTimeout(this.#timer);
      super.onResponseError(controller, error);
    }

    onRequestStart(
      controller: Dispatcher.DispatchController,
      context: unknown
    ): void {
      this.#controller = controller;
      if (this.#expired) {
        // Reached a connection after its deadline: its caller has already
        // been failed, so it is cancelled unsent.
        controller.abort(this.#expired);
        return;
      }
      super.onRequestStart(controller, context);
    }

    onRequestUpgrade(
      controller: Dispatcher.DispatchController,
      statusCode: number,
      headers: IncomingHttpHeaders,
      socket: unknown
    ): void {
      if (this.#settled) return;
      super.onRequestUpgrade(controller, statusCode, headers, socket);
    }

    onResponseStart(
      controller: Dispatcher.DispatchController,
      statusCode: number,
      headers: IncomingHttpHeaders,
      statusMessage?: string
    ): void {
      if (this.#settled) return;
      super.onResponseStart(controller, statusCode, headers, statusMessage);
    }

    onResponseData(
      controller: Dispatcher.DispatchController,
      chunk: Buffer
    ): void {
      if (this.#settled) return;
      super.onResponseData(controller, chunk);
    }

    onResponseEnd(
      controller: Dispatcher.DispatchController,
      trailers: IncomingHttpHeaders
    ): void {
      if (this.#settled) return;
      this.#settled = true;
      clearTimeout(this.#timer);
      super.onResponseEnd(controller, trailers);
    }

    onResponseError(
      controller: Dispatcher.DispatchController,
      error: Error
    ): void {
      this.#fail(controller, error);
    }
  }

  return (dispatch) => (opts, handler) =>
    dispatch(opts, new DeadlineHandler(handler));
}

/**
 * Per-phase deadlines for the events agents: time to response headers, and the
 * longest silence allowed between body chunks. On the HTTP/2 path undici arms
 * `bodyTimeout` as the stream's idle timeout (`client-h2.js`
 * `stream.setTimeout`), so this is also how long a black-holed stream is waited
 * on before it fails with UND_ERR_INFO "stream timeout".
 *
 * Left alone these inherit undici's 300s defaults, which outlast the runtime's
 * 240s replay budget: one silent stream then costs the whole delivery, and the
 * failure only surfaces after the replay has already been abandoned. 60s
 * matches `REQUEST_TIMEOUT_MS`, the whole-request deadline every v3 request
 * already runs under. It bounds silence, not total duration, so a large
 * event-log page that keeps streaming is unaffected.
 */
export const EVENTS_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Options for the events API undici Agent. Exported so tests can assert that
 * HTTP/2 stays enabled *and* that it is actually configured to multiplex.
 *
 * The v4 events endpoints are the hottest path (an event write per step
 * transition, plus event-log reads on replay) and are plain request/response
 * (or, for LIST, a streamed *response*), none of which trip the webhook /
 * duplex-streaming H2 issues that keep the default agent on H1. Multiplexing
 * removes per-request connection setup and head-of-line blocking here.
 * Re-enabling H2 more broadly is gated on resolving those issues (notably the
 * earlier SvelteKit-on-Vercel-prod hang).
 *
 * `pipelining` must be set for H2 to multiplex at all. undici gates in-flight
 * requests per connection on `getPipelining(client)`, which reads
 * `client[kPipelining] ?? httpContext.defaultPipelining ?? 1`. `client-h2.js`
 * sets `defaultPipelining: Infinity`, but the Client constructor coerces
 * `pipelining` to a number (`pipelining != null ? pipelining : 1`), so
 * `kPipelining` is never nullish and H2's Infinity is unreachable, leaving one
 * in-flight stream per connection. Before this was set, the H2 agent behaved
 * byte-for-byte like the H1 agent: 16 concurrent requests produced 8 in-flight
 * requests over 8 TCP connections. See nodejs/undici#4143.
 *
 * Multiplexing interacts with flow control, which is why the receive windows are
 * raised here too. Concentrating N streams onto one connection makes them share
 * that connection's single receive window, so the download side gets *worse* as
 * multiplexing improves unless the window grows with it: at 32 concurrent reads,
 * `pipelining: 1` measured 70% faster than `pipelining: 100` on downloads purely
 * because spreading streams over 8 connections gave them 8 separate windows.
 * Raising the windows removes that trade-off: the multiplexed agent then beats
 * both.
 */
export const EVENTS_AGENT_OPTIONS = {
  ...BASE_AGENT_OPTIONS,
  headersTimeout: EVENTS_REQUEST_TIMEOUT_MS,
  bodyTimeout: EVENTS_REQUEST_TIMEOUT_MS,
  allowH2: true,
  pipelining: H2_MAX_IN_FLIGHT_STREAMS,
  initialWindowSize: H2_STREAM_WINDOW_BYTES,
  connectionWindowSize: H2_CONNECTION_WINDOW_BYTES,
} as const;

/**
 * Events-agent options with HTTP/2 off entirely, which `WORKFLOW_H2_MULTIPLEX=0`
 * selects. Identical to the H1 default agent, so the kill switch puts the events
 * path back on the transport it used before H2 was enabled there.
 *
 * Leaving `allowH2: true` and only skipping the multiplexing interceptor is not a
 * mitigation for an H2 transport fault: undici never evicts an HTTP/2 session
 * when a stream times out (`client-h2.js`: "We do not destroy the socket as we
 * can continue using the session"), and `keepAliveTimeout` is not consulted on
 * the H2 path at all, so a session whose flow has been black-holed while the TCP
 * connection stays established is never retired. Measured against a loopback h2
 * origin behind a TCP proxy that black-holes one flow: with `allowH2: true` one
 * request in eight kept failing indefinitely, while `allowH2: false` evicted the
 * socket on the first timeout and recovered on the next request. The kill switch
 * has to reach `allowH2` to get that behavior back.
 */
export const EVENTS_AGENT_OPTIONS_NO_H2 = {
  ...BASE_AGENT_OPTIONS,
  headersTimeout: EVENTS_REQUEST_TIMEOUT_MS,
  bodyTimeout: EVENTS_REQUEST_TIMEOUT_MS,
  allowH2: false,
  pipelining: 1,
} as const;

/**
 * Options for the stream write/close Agents. H2 is enabled (these send a
 * fully-buffered body, or none, so they avoid the duplex-streaming issues that
 * keep the long-lived live-read on plain `fetch`), but multiplexing is
 * deliberately left OFF: `pipelining: 1`, one in-flight request per
 * connection.
 *
 * Stream appends are not idempotent. Multiplexing N appends onto one connection
 * makes a single connection failure leave all N outcomes uncertain. Keep the
 * existing one-request-per-connection failure isolation. Appends retry only
 * confirmed 429s and known pre-connect failures; uncertain outcomes are not
 * resent.
 *
 * Note this is currently belt-and-braces: undici's H2 `busy()` check already
 * serializes non-idempotent requests (`client-h2.js`: `if
 * (request.idempotent === false) return true`), so PUTs would not multiplex even
 * at a higher pipelining value. Setting it explicitly means the safety property
 * does not silently depend on that upstream detail.
 */
export const STREAM_AGENT_OPTIONS = {
  ...BASE_AGENT_OPTIONS,
  allowH2: true,
  pipelining: 1,
} as const;

const RETRY_AGENT_OPTIONS: RetryHandler.RetryOptions = {
  // Observe Retry-After header if received
  retryAfter: true,
  // Retry 5xx in-process (genuine transient blips recover fast), but NOT 429.
  // The Vercel firewall issues a challenge as a 429: our server-to-server
  // client cannot solve a challenge, so in-process retries re-trigger it
  // ~5× per request and amplify load against an already-overloaded firewall
  // during an incident. Letting 429 pass through surfaces it immediately to
  // makeRequest, which maps it to a ThrottleError carrying the
  // `x-vercel-mitigated` / `x-vercel-id` headers, and the queue does the
  // (backed-off) retry instead. This is the long-standing "let 429s pass
  // through" intent. (undici default is [500, 502, 503, 504, 429].)
  statusCodes: [500, 502, 503, 504],
};

/**
 * Retry options for the events agents: RETRY_AGENT_OPTIONS, plus a retry when
 * the peer resets a single HTTP/2 stream.
 *
 * The Vercel edge resets individual streams on a busy multiplexed connection
 * with RST_STREAM ENHANCE_YOUR_CALM or INTERNAL_ERROR, which Node surfaces as
 * ERR_HTTP2_STREAM_ERROR. undici's default `errorCodes` do not include it, so
 * without this a reset event-log read fails the whole delivery instead of being
 * re-sent. The rest of undici's defaults are kept as-is.
 *
 * Only idempotent methods are affected: `methods` keeps undici's default, which
 * excludes POST, so an event write that may already have committed is never
 * replayed (the multiplexing interceptor's `idempotent` flag feeds only the
 * `busy()` gates, not retries; see h2MultiplexInterceptor).
 */
export const EVENTS_RETRY_AGENT_OPTIONS: RetryHandler.RetryOptions = {
  ...RETRY_AGENT_OPTIONS,
  errorCodes: [
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'ENETDOWN',
    'ENETUNREACH',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'EPIPE',
    'UND_ERR_SOCKET',
    'ERR_HTTP2_STREAM_ERROR',
  ],
};

/**
 * Disable dispatcher-level append retries. Fetch supplies a one-shot reader,
 * so retrying here would reuse a consumed body. instrumentedFetch owns the
 * append retry loop and constructs each request from preserved bytes. Only
 * confirmed 429s and known pre-connect failures can safely resend an append.
 * maxRetries also excludes code-less errors, which errorCodes alone cannot.
 * Empty statusCodes lets actual HTTP responses reach the fetch-level policy.
 */
export const STREAM_RETRY_OPTIONS: RetryHandler.RetryOptions = {
  maxRetries: 0,
  methods: ['PUT'],
  statusCodes: [],
  errorCodes: [],
};

/**
 * Retry options for stream CLOSE (the `X-Stream-Done` PUT). Unlike chunk
 * appends, close is idempotent on the server: a duplicate close of a
 * completed stream early-returns, and the close-barrier protocol's durable
 * `closing` fence is an if_not_exists stamp that a re-entered close resumes
 * so a 5xx whose effect may or may not have applied is safe to retry,
 * and the server's close barrier *relies* on it: a transient reconciliation
 * failure (or an unsafe close shape awaiting in-flight backups) is surfaced
 * as a retriable 503 with the stream left durably closing, expecting the
 * writer to close again. Without 5xx here, that 503 would reject
 * `writer.close()` outright and leave the stream fenced until run expiry.
 * 429 keeps the same pass-through-to-queue reasoning as chunk writes not
 * applying: close is one terminal request, so honoring Retry-After
 * in-process is the cleaner behavior. Exported so a test can pin the
 * close-is-retriable contract.
 */
export const STREAM_CLOSE_RETRY_OPTIONS: RetryHandler.RetryOptions = {
  retryAfter: true,
  methods: ['PUT'],
  statusCodes: [429, 500, 502, 503, 504],
};

/**
 * Largest body the H2 multiplexing interceptor will re-buffer. Event frames are
 * small CBOR payloads; the cap is a guard against an unexpectedly large write
 * being held in memory twice, not a tuning knob.
 */
const H2_REBUFFER_MAX_BYTES = 1 << 20; // 1 MiB

/**
 * Set `WORKFLOW_H2_MULTIPLEX=0` to take the events API off HTTP/2 entirely: no
 * multiplexing interceptor *and* `allowH2: false` (see
 * EVENTS_AGENT_OPTIONS_NO_H2 for why both are needed for this to be a usable
 * kill switch). Read when a dispatcher is built, so it applies to agents created
 * after it is set.
 */
function h2EventsEnabled(): boolean {
  return process.env.WORKFLOW_H2_MULTIPLEX !== '0';
}

function contentLength(headers: unknown): number {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return Number.NaN;
  }
  const record = headers as Record<string, unknown>;
  const raw = record['content-length'] ?? record['Content-Length'];
  return typeof raw === 'string' || typeof raw === 'number'
    ? Number(raw)
    : Number.NaN;
}

/**
 * Undici interceptor that lets the events API actually multiplex over H2.
 *
 * `pipelining` (see EVENTS_AGENT_OPTIONS) is necessary but not sufficient:
 * undici's H2 `busy()` check reports the connection busy, serializing the
 * request behind whatever is in flight, for two more reasons, both of which
 * every events request trips.
 *
 * 1. Non-idempotent method. `client-h2.js` returns busy when
 *    `request.idempotent === false`, and undici only treats GET/HEAD as
 *    idempotent by default (`core/request.js`), so every event-write POST
 *    serializes. We mark them idempotent for *concurrency* purposes only: in
 *    undici 7 the flag feeds nothing but the H1/H2 `busy()` gates. It does not
 *    cause resends. Retries are governed solely by RetryAgent, whose
 *    `methods` default (`['GET','HEAD','OPTIONS','PUT','DELETE','TRACE']`)
 *    excludes POST, so an event write is still never replayed. See
 *    nodejs/undici#5390.
 *
 * 2. Streamed request body. `client-h2.js` also returns busy for a body that is
 *    a stream / async iterable, because such a body can error mid-flight and
 *    take unrelated in-flight requests down with it. events-v4 hands us a fully
 *    materialized `Uint8Array`, but it dispatches through the global `fetch`
 *    (deliberately, since that is what keeps v4 traffic visible in Vercel's
 *    outgoing-requests view, see events-v4.ts), and `fetch` converts every body
 *    into an
 *    async iterable on the way down. Draining it back into a Buffer restores the
 *    buffered-body shape undici needs, at the cost of one copy of an
 *    already-in-memory payload. Bodies without a usable `content-length`, or
 *    above H2_REBUFFER_MAX_BYTES, are not buffered blind; see below.
 *
 * Without both of these, `pipelining` alone leaves the events agent at one
 * in-flight request per connection.
 *
 * A streamed body that is NOT re-buffered must not reach the H2 connection at
 * all. `busy()` holds it until the connection has zero in-flight streams, and
 * undici's `_resume` (`client.js`) stops dispatching at the first busy request,
 * so everything queued behind it waits too. On an instance running many
 * workflows at once the shared connection never drains, and the request (plus
 * the queue behind it) hangs with no timer armed, since `headersTimeout` only
 * starts once a request reaches a socket. In production this was the first POST
 * of a delivery carrying a multi-MiB run input (`run_started`) or event batch,
 * which never left the process and pinned the invocation until the replay
 * budget or `maxDuration` ran out. Before undici 7.30.0 a failed stream also
 * left a phantom running slot behind (nodejs/undici#5410, #5569), so one peer
 * reset shut the gate on that connection for good; the upgrade fixes the count,
 * but a busy connection still starves the request. When `fallback` is given, such requests are
 * sent over it instead; createEventsDispatcher passes a plain HTTP/1.1 agent,
 * where a streamed body occupies one connection of its own.
 */
export function createH2MultiplexInterceptor(
  fallback?: Pick<Dispatcher, 'dispatch'>
) {
  return (dispatch: Dispatcher['dispatch']): Dispatcher['dispatch'] =>
    (opts, handler) => {
      const body = opts.body;
      const isAsyncIterable =
        !!body &&
        typeof body !== 'string' &&
        !Buffer.isBuffer(body) &&
        typeof (body as unknown as Record<symbol, unknown>)[
          Symbol.asyncIterator
        ] === 'function';
      const length = contentLength(opts.headers);

      if (!isAsyncIterable) {
        return dispatch({ ...opts, idempotent: true }, handler);
      }
      if (!(length >= 0) || length > H2_REBUFFER_MAX_BYTES) {
        return fallback
          ? fallback.dispatch(opts, handler)
          : dispatch({ ...opts, idempotent: true }, handler);
      }

      // Drain asynchronously, then dispatch. Returning `true` reports "no
      // backpressure", which is accurate: the request is accepted, and the pool
      // gate we are lifting is exactly the one that would have reported drain.
      void (async () => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of body as AsyncIterable<Uint8Array>) {
            chunks.push(Buffer.from(chunk));
          }
          dispatch(
            { ...opts, body: Buffer.concat(chunks), idempotent: true },
            handler
          );
        } catch (error) {
          // Surface a drain failure the way undici would have surfaced a body
          // error, so the awaiting fetch() rejects instead of hanging.
          handler.onError?.(error as Error);
        }
      })();
      return true;
    };
}

/**
 * The multiplexing interceptor with no fallback: a streamed body it does not
 * re-buffer is passed through to the H2 connection. Kept for callers composing
 * their own dispatcher; createEventsDispatcher supplies an H1 fallback.
 */
export const h2MultiplexInterceptor = createH2MultiplexInterceptor();

/**
 * Consecutive transport failures on the *same* shared dispatcher before it is
 * retired and rebuilt.
 *
 * The count is what separates a fault undici recovers from on its own from one it
 * does not. On HTTP/1.1, and on H2 for connection-level events (GOAWAY, socket
 * reset), undici destroys the connection as part of failing the request, so the
 * next request opens a fresh one and a single failure is the whole story. The
 * case this exists for is the one where it doesn't: an H2 stream timeout leaves
 * the session in place by design, so if the flow underneath it has been
 * black-holed while TCP stays established, every later request routed onto that
 * session times out too, indefinitely. Requiring several failures in a row means
 * the self-healing paths never trigger a rebuild, and the wedged-session path
 * always does.
 */
export const EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES = 3;

/**
 * Floor on how often a recycler will rebuild, so a persistently unreachable
 * origin can't turn every few requests into a fresh TLS handshake.
 */
const RECYCLE_MIN_INTERVAL_MS = 5_000;

/**
 * How long a retired dispatcher is left dispatchable before it is closed.
 *
 * A request that resolved the dispatcher just before the swap has not dispatched
 * yet, and `close()` would reject it with ClientClosedError, turning a healthy
 * event write into a step retry. The delay makes that race impossible in
 * practice; the retired agent serves those few requests and then closes.
 */
const RETIRED_CLOSE_DELAY_MS = 5_000;

/**
 * Backstop for `close()` never settling. Closing is graceful: it waits for
 * in-flight requests, which on a black-holed session means waiting for each
 * stream's own timeout. Anything still in flight this long after retirement is
 * wedged by definition, so the sockets get freed the hard way.
 */
const RETIRED_DESTROY_DELAY_MS = 60_000;

/**
 * Errors from an established connection or a session that can no longer accept
 * requests. These are the failures a rebuild can fix; DNS, connect
 * and TLS errors are excluded because a new agent would hit the same wall, and an
 * abort is excluded because it is the caller's own doing.
 */
const RECYCLABLE_ERROR_CODES = new Set([
  // Covers H2 stream timeout, frameError and GOAWAY (undici InformationalError).
  'UND_ERR_INFO',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  // Node can surface these directly instead of undici's UND_ERR_INFO. Once
  // repeated, retire the pool even when classification used its fallback.
  // Keep this scoped to session/stream failures: ERR_HTTP2_* also contains
  // request-validation and caller-cancellation errors a new pool cannot fix.
  'ERR_HTTP2_GOAWAY_SESSION',
  'ERR_HTTP2_INVALID_SESSION',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_HTTP2_STREAM_ERROR',
  // A request that got no response within its deadline, wherever it was held:
  // on a silent stream, or in the pool with no stream and so no stream timeout.
  RESPONSE_DEADLINE_CODE,
]);

/** Guard against a self-referential `cause` chain. */
const MAX_CAUSE_DEPTH = 8;

/**
 * True when `error` (or anything in its `cause` chain) is a transport failure a
 * dispatcher rebuild can fix. The chain walk is required, not defensive: `fetch`
 * rejects with `TypeError: fetch failed` and hangs the undici error off `cause`,
 * so the code is never on the error the caller sees. Exported for tests.
 */
export function isRecyclableTransportError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && depth < MAX_CAUSE_DEPTH; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && RECYCLABLE_ERROR_CODES.has(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export interface DispatcherRecycler {
  /** The current shared dispatcher, built on first use. */
  get(): RetryAgent;
  /**
   * Record the transport-level outcome of one request: `error` when the
   * `fetch()`/dispatch itself failed, nothing when a response arrived (whatever
   * its status; an HTTP error is the origin answering, so the transport worked).
   *
   * `dispatcher` is the dispatcher the request actually used. Outcomes from any
   * other dispatcher are ignored, which covers both a caller-supplied override
   * and the tail of the batch that provoked a rebuild: those requests were issued
   * on the now-retired agent, and counting them would immediately recycle its
   * replacement too.
   */
  note(dispatcher: unknown, error?: unknown): void;
}

/**
 * Wraps a dispatcher factory with the failure accounting that retires a wedged
 * connection pool. Exported so a test can drive the whole loop against a
 * loopback origin; production uses the events recycler below.
 */
export function createDispatcherRecycler(
  factory: () => RetryAgent,
  label: string
): DispatcherRecycler {
  let current: RetryAgent | undefined;
  let consecutiveFailures = 0;
  let lastRecycledAt = 0;

  function retire(stale: RetryAgent): void {
    const closeTimer = setTimeout(() => {
      void Promise.resolve(stale.close?.()).catch(() => undefined);
    }, RETIRED_CLOSE_DELAY_MS);
    const destroyTimer = setTimeout(() => {
      void Promise.resolve(stale.destroy?.()).catch(() => undefined);
    }, RETIRED_DESTROY_DELAY_MS);
    // Never hold the process open for a pool we have already given up on.
    closeTimer.unref?.();
    destroyTimer.unref?.();
  }

  return {
    get(): RetryAgent {
      current ??= factory();
      return current;
    },

    note(dispatcher: unknown, error?: unknown): void {
      if (!current || dispatcher !== current) return;
      if (error === undefined) {
        consecutiveFailures = 0;
        return;
      }
      if (!isRecyclableTransportError(error)) return;
      consecutiveFailures++;
      if (consecutiveFailures < EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES) {
        return;
      }
      const now = Date.now();
      if (now - lastRecycledAt < RECYCLE_MIN_INTERVAL_MS) return;
      lastRecycledAt = now;
      consecutiveFailures = 0;
      const stale = current;
      // Swap first: subsequent requests build and use a fresh pool, and the
      // stale agent stops receiving `note` calls.
      current = undefined;
      // Breadcrumb on stderr (stdout is a machine-parsed contract in the CLI):
      // a rebuild means the transport was stuck, which is worth seeing in
      // function logs even though the SDK recovered on its own.
      console.warn(
        `[workflow] ${label}: rebuilding connection pool after ${EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES} consecutive transport failures`
      );
      retire(stale);
    },
  };
}

/**
 * The shared events dispatcher, with the failure accounting that makes a
 * black-holed HTTP/2 session self-healing. See createDispatcherRecycler and
 * EVENTS_RECYCLE_AFTER_CONSECUTIVE_FAILURES.
 */
const eventsRecycler = globalSingleton(
  // Version-keyed for the same reason as the WS registry in `ws-transport.ts`:
  // this holds a recycler closed over *this* copy's `createEventsDispatcher`,
  // so an unversioned key would silently apply one published version's undici
  // and HTTP/2 options, and its failure accounting, to another's requests. The
  // plain connection pools above stay unversioned: sharing a keep-alive pool
  // across copies is the point, and they hold no module-local behavior.
  `@workflow/world-vercel//eventsDispatcherRecycler@${version}`,
  1,
  () =>
    createDispatcherRecycler(() => createEventsDispatcher(), 'events transport')
);

/**
 * Record the transport-level outcome of a v4 events request so a wedged
 * connection pool gets retired. No-ops for a caller-supplied dispatcher. Called
 * by `fetchV4`; see DispatcherRecycler.note.
 */
export function noteEventsTransportOutcome(
  dispatcher: unknown,
  error?: unknown
): void {
  eventsRecycler.note(dispatcher, error);
}

/**
 * Resolution order shared by every `get*Dispatcher` below:
 *
 *  1. `config.dispatcher`: an explicit caller override always wins, including
 *     under `WORKFLOW_NODE_HTTP`. Supplying a dispatcher is an instruction to
 *     use undici, so the request stays on `fetch` with that dispatcher.
 *  2. `undefined` when `WORKFLOW_NODE_HTTP` is on. Nothing then dispatches
 *     through undici at all: `instrumentedFetch` and `makeRequest` read the same
 *     flag and send the request over `node:http` / `node:https` instead, using
 *     the pool from `getNodeHttpAgents` and none of the HTTP/2, receive-window
 *     or retry configuration below. See `isNodeHttpEnabled` for what that costs.
 *  3. the shared per-call-site undici agent.
 *
 * Read per call (not memoized) so the flag can be toggled within a process.
 */
function resolveDispatcher(
  config: APIConfig | undefined,
  buildDefault: () => RetryAgent
): unknown {
  if (config?.dispatcher) return config.dispatcher;
  return isNodeHttpEnabled() ? undefined : buildDefault();
}

/**
 * Shared `node:http` / `node:https` connection pool for `WORKFLOW_NODE_HTTP`
 * mode, or `undefined` when the request should go over undici.
 *
 * There is one pool rather than the four the undici side maintains, because
 * the four differ only in the two things Node's core client cannot express:
 * HTTP/2 (with its multiplexing and receive windows) and a `RetryAgent` policy.
 * Strip those and the remaining configuration is `BASE_AGENT_OPTIONS`, which is
 * identical across all four, so splitting the pool would buy nothing but
 * fragmentation of the sockets.
 *
 * Built on first use and then kept for the life of the process: keep-alive is
 * the point, and a pool rebuilt per request would open a connection per
 * request.
 */
export function getNodeHttpAgents(
  config?: APIConfig
): NodeHttpAgents | undefined {
  if (config?.dispatcher) return undefined;
  if (!isNodeHttpEnabled()) return undefined;
  pools.nodeHttpAgents ??= createNodeHttpAgents({
    maxSockets: BASE_AGENT_OPTIONS.connections,
    keepAliveMs: BASE_AGENT_OPTIONS.keepAliveTimeout,
  });
  return pools.nodeHttpAgents;
}

/** Drop the shared node:http pool. Exported for tests; production keeps it. */
export function _resetNodeHttpAgentsForTests(): void {
  if (pools.nodeHttpAgents) destroyNodeHttpAgents(pools.nodeHttpAgents);
  pools.nodeHttpAgents = undefined;
}

/**
 * Resolves the undici dispatcher for a request: the caller's override, or the
 * shared default agent (HTTP/1.1). Returns `undefined` under
 * `WORKFLOW_NODE_HTTP`, which routes the request off undici entirely.
 */
export function getDispatcher(config?: APIConfig): unknown {
  return resolveDispatcher(config, getDefaultDispatcher);
}

/**
 * Resolves the dispatcher for the `@vercel/queue` client's HTTP sends.
 *
 * This path is the one exception to `WORKFLOW_NODE_HTTP`'s promise of taking
 * every request off undici, because `QueueClient` accepts a `dispatcher` and no
 * `fetch` override: there is nothing here to hand the request off to. What
 * `undefined` does instead is drop the request onto the runtime's OWN undici,
 * the copy behind global `fetch`, rather than the copy this package bundles.
 *
 * That distinction is the whole reason the flag has to reach this path. The
 * deployments the flag exists for are the ones where *the bundled copy* is
 * unusable: a bundler that mangles undici's internals, or a build that pairs a
 * bundled undici with a different one inside the runtime. On such a deployment
 * every other request survives (the flag moves them to `node:http`) while the
 * queue client keeps dispatching through the broken copy, and a queue message
 * whose `acknowledgeMessage` never resolves is redelivered for as long as the
 * platform keeps killing the invocation that holds it.
 *
 * The cost of honoring the flag is real but much smaller than that: the request
 * loses this path's own agent (see getQueueAgentOptions) and lands on undici's
 * global agent (unlimited connections, 4s keep-alive, and no deadline of the
 * kind deadlineInterceptor arms). Under a flag whose entire premise is "the
 * bundled undici is not usable here", losing that tuning is the correct trade:
 * the global agent's unlimited connections at least cannot reproduce the pool
 * queue wait the dedicated agent exists to bound.
 *
 * With the flag off the fallback is the queue's OWN dispatcher, not the shared
 * default one. The two paths have opposite concurrency shapes and only this one
 * has no deadline of its own; see QUEUE_AGENT_CONNECTIONS and
 * QUEUE_REQUEST_TIMEOUT_MS.
 *
 * An explicit `config.dispatcher` still wins over the flag, exactly as it does
 * on every other path, because supplying one is an instruction to use undici.
 */
export function getQueueDispatcher(config?: APIConfig): unknown {
  return resolveDispatcher(config, getDefaultQueueDispatcher);
}

/**
 * Resolves the dispatcher for the v4 events API: the caller's override, or the
 * shared HTTP/2 events agent. See EVENTS_AGENT_OPTIONS for why the events API
 * uses H2 while the default path stays on H1.
 *
 * The shared agent is not a fixed instance for the life of the process: repeated
 * transport failures retire it and the next call here builds a replacement (see
 * noteEventsTransportOutcome). Resolve it per request rather than caching the
 * returned value.
 *
 * Under `WORKFLOW_NODE_HTTP` there is no undici pool to recycle: `undefined` is
 * returned, the recycler is never asked for an agent, and
 * `noteEventsTransportOutcome` no-ops (its `!current` guard). Node's own agent
 * evicts a socket when the request on it fails, so there is no equivalent
 * wedged-session failure mode to recover from.
 */
export function getEventsDispatcher(config?: APIConfig): unknown {
  return resolveDispatcher(config, () => eventsRecycler.get());
}

/**
 * Resolves the dispatcher for stream appends: the caller's override, or the
 * shared HTTP/2 stream agent. The default has no dispatcher-level retries;
 * instrumentedFetch owns fresh-request append retries instead.
 */
export function getStreamDispatcher(config?: APIConfig): unknown {
  return resolveDispatcher(config, getDefaultStreamDispatcher);
}

/**
 * Resolves the dispatcher for stream CLOSE: the caller's override, or the
 * shared close agent whose retry policy includes 5xx, since close is idempotent
 * (see STREAM_CLOSE_RETRY_OPTIONS), unlike chunk appends.
 */
export function getStreamCloseDispatcher(config?: APIConfig): unknown {
  return resolveDispatcher(config, getDefaultStreamCloseDispatcher);
}

/** Build a shared undici RetryAgent wrapping an Agent with the given options. */
function makeRetryDispatcher(
  agentOptions: typeof DEFAULT_AGENT_OPTIONS,
  retryOptions: RetryHandler.RetryOptions
): RetryAgent {
  return new RetryAgent(new Agent(agentOptions), retryOptions);
}

/**
 * Builds the events-API dispatcher: the H2 agent plus the interceptor that makes
 * H2 actually multiplex. Exported (rather than only reachable through the
 * `getEventsDispatcher` singleton) so a test can exercise this exact wiring
 * against a loopback server via `agentOverrides`. Asserting on
 * EVENTS_AGENT_OPTIONS alone cannot catch the composition being dropped.
 */
export function createEventsDispatcher(
  agentOverrides?: Partial<Agent.Options>
): RetryAgent {
  const h2 = h2EventsEnabled();
  const agent = new RetryAgent(
    new Agent({
      ...(h2 ? EVENTS_AGENT_OPTIONS : EVENTS_AGENT_OPTIONS_NO_H2),
      ...agentOverrides,
    }),
    EVENTS_RETRY_AGENT_OPTIONS
  );
  if (!h2 || !supportsCompose(agent)) {
    return agent;
  }
  // HTTP/1.1 agent for the bodies the interceptor will not re-buffer; see
  // createH2MultiplexInterceptor for why they cannot share the H2 connection.
  const streamedBodyAgent = new RetryAgent(
    new Agent({ ...EVENTS_AGENT_OPTIONS_NO_H2, ...agentOverrides }),
    EVENTS_RETRY_AGENT_OPTIONS
  );
  // The interceptor wraps the RetryAgent (rather than the Agent inside it) so
  // that retries re-send the *drained* body. RetryHandler captures its own copy
  // of the request body up front: `wrapRequestBody` (undici core/util.js) hands
  // an async-iterable body to a fresh `BodyAsyncIterable`. Composed inside, that
  // copy would wrap the stream the interceptor is about to consume, so a retry
  // would re-iterate an exhausted stream and send an empty body. Composed
  // outside, RetryHandler captures the Buffer and replays it verbatim.
  return withBoundLifecycle(
    agent,
    agent.compose(
      createH2MultiplexInterceptor(streamedBodyAgent)
    ) as unknown as RetryAgent,
    streamedBodyAgent
  );
}

/**
 * Whether `dispatcher` can take interceptors through `Dispatcher.compose()`.
 *
 * False under Bun: `import { Agent } from 'undici'` resolves to Bun's built-in
 * `undici` module even when the package is installed, and its dispatcher
 * classes are stubs with no `compose` or `dispatch`. Bun's `fetch` also ignores
 * the `dispatcher` option, so there is nothing for an interceptor to wrap;
 * callers skip composing and return the plain dispatcher.
 *
 * Under Bun every dispatcher setting in this file is therefore inert, not just
 * the interceptors: `connections`, `pipelining`, `allowH2`, `keepAliveTimeout`,
 * `headersTimeout`, `bodyTimeout`, the retry options, and the queue path's
 * deadline (deadlineInterceptor). A hung queue request is bounded only by Bun's
 * own `fetch` default (300s, the length of the message lease), so the
 * visibility-renewal loop gets no retry window. The runtime-neutral fix is an
 * `AbortSignal` on the `fetch` call inside `@vercel/queue`, which Bun honors;
 * that needs a change there and is out of scope here.
 */
export function supportsCompose(dispatcher: Agent | RetryAgent): boolean {
  return typeof (dispatcher as Partial<Agent>).compose === 'function';
}

/**
 * Restores `close()`/`destroy()` on a composed dispatcher.
 *
 * `Dispatcher.compose()` returns `new Proxy(this, { get: (t, k) => k ===
 * 'dispatch' ? composed : t[k] })`, so every other method comes back unbound and
 * runs with the Proxy as `this`. For a RetryAgent that means `close()` throws
 * `TypeError: Cannot read private member #agent from an object whose class did
 * not declare it`. Binding the lifecycle methods to the real instance keeps the
 * composed dispatcher disposable.
 *
 * `companion` is a second dispatcher the composed one routes some requests to
 * (the events path's HTTP/1.1 agent for streamed bodies). It is closed and
 * destroyed together with `agent`, so retiring the dispatcher (see
 * createDispatcherRecycler) releases both pools.
 */
function withBoundLifecycle(
  agent: RetryAgent,
  composed: RetryAgent,
  companion?: RetryAgent
): RetryAgent {
  return new Proxy(composed, {
    get: (target, key) => {
      if (key !== 'close' && key !== 'destroy') {
        return target[key as keyof RetryAgent];
      }
      const own = (agent[key] as (...args: unknown[]) => unknown).bind(agent);
      if (!companion) return own;
      const other = (companion[key] as (...args: unknown[]) => unknown).bind(
        companion
      );
      return async (...args: unknown[]) => {
        await Promise.all([own(...args), other(...args)]);
      };
    },
  });
}

/**
 * Builds a stream write/close dispatcher. Exported for the same reason as
 * `createEventsDispatcher`, so a test can assert the inverse property, that
 * these deliberately do NOT multiplex.
 */
export function createStreamDispatcher(
  retryOptions: RetryHandler.RetryOptions,
  agentOverrides?: Partial<Agent.Options>
): RetryAgent {
  return new RetryAgent(
    new Agent({ ...STREAM_AGENT_OPTIONS, ...agentOverrides }),
    retryOptions
  );
}

/**
 * Builds the queue client's dispatcher: its own H1 agent (see
 * getQueueAgentOptions), carrying the deadline interceptor, wrapped in the
 * shared retry policy.
 *
 * The interceptor sits INSIDE the RetryAgent, unlike the events path's
 * multiplexing interceptor (see createEventsDispatcher). Two reasons, and the
 * first is not optional: `RetryAgent.prototype.close` reads a private field
 * through `this`, and `compose()` returns a Proxy, so composing on the outside
 * leaves a dispatcher that throws on `close()`. The second is that it costs
 * nothing here: every request this dispatcher carries is a POST
 * (`acknowledgeMessage`, `changeVisibility`), and RETRY_AGENT_OPTIONS inherits
 * undici's default `methods`, which never retries POST. Per-attempt and
 * per-request are therefore the same deadline on this path. They would diverge
 * if a retryable method were ever added here.
 *
 * Exported so a test can exercise this exact wiring rather than the singleton.
 */
export function createQueueDispatcher(): RetryAgent {
  const agent = new Agent(getQueueAgentOptions());
  return new RetryAgent(
    supportsCompose(agent)
      ? agent.compose(deadlineInterceptor(getQueueRequestTimeoutMs()))
      : agent,
    RETRY_AGENT_OPTIONS
  );
}

/**
 * Returns the shared dispatcher for the `@vercel/queue` client.
 *
 * Separate from the default agent because the two paths have opposite
 * concurrency shapes and only this one has no deadline of its own; see
 * QUEUE_AGENT_CONNECTIONS and QUEUE_REQUEST_TIMEOUT_MS.
 */
function getDefaultQueueDispatcher(): RetryAgent {
  pools.queueDispatcher ??= createQueueDispatcher();
  return pools.queueDispatcher;
}

/**
 * Returns the shared default RetryAgent.
 *
 * - HTTP/1.1 (see DEFAULT_AGENT_OPTIONS)
 * - Connection pooling (up to 8 connections per origin)
 * - Retry: Automatic retry on 5xx or network errors with exponential backoff
 *   (idempotent methods only; undici's default never retries POST), observing
 *   the `Retry-After` header when present.
 */
function getDefaultDispatcher(): RetryAgent {
  pools.dispatcher ??= makeRetryDispatcher(
    DEFAULT_AGENT_OPTIONS,
    RETRY_AGENT_OPTIONS
  );
  return pools.dispatcher;
}

/**
 * Returns the shared HTTP/2 dispatcher used for stream appends.
 *
 * Its RetryAgent wrapper is retained for the shared write/close factory, but
 * append retries are disabled here (see STREAM_RETRY_OPTIONS). The streamer
 * opts into fresh-request retries above fetch only for this default dispatcher.
 * It opts into H2 (the write requests send a fully-buffered body, so they
 * don't hit the duplex-streaming H2 issues that keep the long-lived live-read
 * on plain `fetch`) via STREAM_AGENT_OPTIONS, which, unlike the events agent,
 * keeps multiplexing off so a connection-level failure cannot leave several
 * append outcomes uncertain at once.
 */
function getDefaultStreamDispatcher(): RetryAgent {
  pools.streamDispatcher ??= createStreamDispatcher(STREAM_RETRY_OPTIONS);
  return pools.streamDispatcher;
}

/** Shared agent for the idempotent stream close (5xx retriable). */
function getDefaultStreamCloseDispatcher(): RetryAgent {
  pools.streamCloseDispatcher ??= createStreamDispatcher(
    STREAM_CLOSE_RETRY_OPTIONS
  );
  return pools.streamCloseDispatcher;
}
