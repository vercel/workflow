/**
 * Unit coverage for the WS events transport's failure and lifecycle paths.
 *
 * These are the parts that are effectively unreachable from the e2e suite:
 * they need a socket to break at a specific moment (a send that fails
 * mid-flight, an error after open, a superseded socket closing late), which
 * a live deployment won't reproduce on demand. The happy path is already
 * covered end-to-end by the `e2e-vercel-ws-transport` jobs, so the emphasis
 * here is "nothing hangs and nothing is silent".
 *
 * `ws` is replaced with a fake we can drive directly — the real one needs a
 * live server to reach `'open'`. Fake timers throughout so the reconnect
 * backoff is deterministic and a microtask flush is a single `tick()`.
 */

import { decode } from 'cbor-x';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { decodeFrame, encodeFrame } from './frames.js';
import { REQUEST_TIMEOUT_MS } from './http-core.js';
import { injectTraceContextIntoHeaders } from './telemetry.js';
import { encodeWsFrameMessages, WsPartAssembler } from './ws-parts.js';
import {
  getWsEventsTransport,
  isWsEventsTransportEnabled,
  openWsChannel,
  resetWsEventsTransportsForTest,
  resolveWsTransport,
  toEventsWsUrl,
  WS_PROBE_DELAY_MS,
  WS_PROBE_PONG_TIMEOUT_MS,
} from './ws-transport.js';

type Listener = (...args: unknown[]) => void;

const { FakeWebSocket, sockets } = vi.hoisted(() => {
  const sockets: FakeSocket[] = [];

  class FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = 0;
    binaryType = '';
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly sent: Uint8Array[] = [];
    /** Queued outcomes for upcoming `send` calls: an error fails that send,
     *  `undefined` lets it through. */
    readonly sendErrors: Array<Error | undefined> = [];
    pings = 0;
    pingError: Error | undefined;
    /** When true, `ping()` immediately replies with a `'pong'` event once written. */
    autoPong = false;
    /** When true, `ping()` holds its write callback until `flushPingWrite()` is called. */
    deferPingWrite = false;
    private readonly pendingPingCallbacks: Array<(err?: Error) => void> = [];
    terminated = false;
    private readonly listeners = new Map<string, Listener[]>();

    constructor(url: string, options?: { headers?: Record<string, string> }) {
      this.url = url;
      this.headers = options?.headers ?? {};
      sockets.push(this);
    }

    on(event: string, cb: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(cb);
      this.listeners.set(event, list);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of [...(this.listeners.get(event) ?? [])]) cb(...args);
    }

    send(data: Uint8Array, cb?: (err?: Error) => void): void {
      const err = this.sendErrors.shift();
      if (err) {
        cb?.(err);
        return;
      }
      this.sent.push(data);
      cb?.();
    }

    ping(_data?: unknown, _mask?: boolean, cb?: (err?: Error) => void): void {
      if (this.pingError) {
        cb?.(this.pingError);
        return;
      }
      this.pings++;
      if (this.deferPingWrite) {
        if (cb) this.pendingPingCallbacks.push(cb);
        return;
      }
      cb?.();
      if (this.autoPong) {
        this.emit('pong');
      }
    }

    flushPingWrite(err?: Error): void {
      const cb = this.pendingPingCallbacks.shift();
      cb?.(err);
      if (!err && this.autoPong) {
        this.emit('pong');
      }
    }

    close(code = 1000): void {
      if (this.readyState === FakeSocket.CLOSED) return;
      this.readyState = FakeSocket.CLOSED;
      this.emit('close', code);
    }

    terminate(): void {
      this.terminated = true;
      if (this.readyState === FakeSocket.CONNECTING) {
        this.failHandshake(new Error('terminated while connecting'));
        return;
      }
      this.close(1006);
    }

    // ---- test drivers ----

    /** Complete the handshake. */
    open(): void {
      this.readyState = FakeSocket.OPEN;
      this.emit('open');
    }

    /** Fail the handshake the way `ws` does: 'error', then 'close'. */
    failHandshake(err = new Error('ECONNREFUSED')): void {
      this.emit('error', err);
      this.close(1006);
    }

    /** An error on an already-open socket (broken pipe, protocol fault). */
    errorAfterOpen(err = new Error('EPIPE')): void {
      this.emit('error', err);
    }

    /**
     * Half-dead: no longer usable for new work (so the transport will open
     * a replacement) but hasn't emitted `'close'` yet — the window in which
     * a superseded socket can still fire a late close.
     */
    stall(): void {
      this.readyState = FakeSocket.CLOSING;
    }

    deliver(frame: Uint8Array): void {
      this.emit('message', Buffer.from(frame));
    }
  }

  return { FakeWebSocket: FakeSocket, sockets };
});

vi.mock('ws', () => ({ WebSocket: FakeWebSocket }));

const WS_URL = 'wss://vercel-workflow.com/api/websockets/v1/runs/wrun_test';
const EMPTY = new Uint8Array(0);

/** Flush pending microtasks (and any timers due right now). */
const tick = () => vi.advanceTimersByTimeAsync(0);

/** Build a request frame the way `postEventFrameOverWs` does. */
const eventFrame = (reqId: number) =>
  encodeFrame(
    { reqId, type: 'event', event: { eventType: 'run_created' } },
    EMPTY
  );

/** An `event_ack` reply for `reqId`. */
const ackFrame = (reqId: number, status = 201, body = EMPTY) =>
  encodeFrame({ reqId, type: 'event_ack', status }, body);

/** Read the `reqId`s off the frames this transport put on the wire. */
const sentReqIds = (socket: { sent: Uint8Array[] }): unknown[] =>
  socket.sent.map((raw) => {
    const metaLen = new DataView(
      raw.buffer,
      raw.byteOffset,
      raw.byteLength
    ).getUint32(0, false);
    const meta = decode(raw.subarray(4, 4 + metaLen)) as { reqId?: unknown };
    return meta.reqId;
  });

const latest = () => sockets[sockets.length - 1];

/**
 * Wait for the transport to construct its next socket. Header resolution is
 * async (token thunk, trace-context injection, and a one-time
 * `@opentelemetry/api` import on the first upgrade of the process), so the
 * number of microtask turns before `new WebSocket()` is not fixed — poll rather
 * than encode a count that shifts whenever the upgrade grows an await.
 */
async function nextSocket(): Promise<ReturnType<typeof latest>> {
  const before = sockets.length;
  for (let i = 0; i < 50; i++) {
    await tick();
    if (sockets.length > before) return latest();
  }
  throw new Error('transport never constructed a socket');
}

/**
 * Start a request and let its socket finish the handshake. The returned
 * promise already has a no-op rejection handler attached so tests that
 * don't assert on it can't trip an unhandled-rejection warning.
 */
async function connectAndSend(
  transport: ReturnType<typeof getWsEventsTransport>
) {
  const promise = transport.request(eventFrame);
  void promise.catch(() => {});
  const socket = await nextSocket();
  socket.open();
  await tick();
  return { promise, socket };
}

let errorSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let debugSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  // The upgrade injects trace context, whose first call imports the optional
  // `@opentelemetry/api` peer. Module loading needs the real event loop, which
  // fake timers can't drive — settle the memoized import here so every upgrade
  // under test is microtasks only.
  await injectTraceContextIntoHeaders(new Headers());
});

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  resetWsEventsTransportsForTest();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete process.env.WORKFLOW_REQUEST_TIMEOUT_MS;
  delete process.env.WORKFLOW_WS_MAX_MESSAGE_BYTES;
  delete process.env.DEBUG;
});

const headers = async () => ({ authorization: 'Bearer token-1' });

const joined = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.map((args) => args.join(' ')).join('\n');

const loggedErrors = () => joined(errorSpy);

/**
 * Everything the transport says about a *healthy* connection is debug-gated, so
 * the assertions below have to distinguish "printed the line" from "printed it
 * unconditionally". This is what a user without `DEBUG` set sees.
 */
const loggedWithoutDebug = () =>
  `${joined(logSpy)}\n${joined(warnSpy)}\n${joined(debugSpy)}`;

describe('toEventsWsUrl', () => {
  it('upgrades the scheme and scopes the path to one run', () => {
    expect(toEventsWsUrl('https://vercel-workflow.com/api', 'wrun_abc')).toBe(
      'wss://vercel-workflow.com/api/websockets/v1/runs/wrun_abc'
    );
  });

  it('uses ws: for a plaintext base URL and encodes the runId', () => {
    expect(toEventsWsUrl('http://localhost:3000/api/', 'a/b')).toBe(
      'ws://localhost:3000/api/websockets/v1/runs/a%2Fb'
    );
  });
});

describe('request/reply', () => {
  it('resolves a request with the reply frame matched by reqId', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    expect(socket.sent).toHaveLength(1);

    socket.deliver(ackFrame(1, 201, new Uint8Array([1, 2])));
    await tick();

    await expect(promise).resolves.toMatchObject({
      meta: { reqId: 1, type: 'event_ack', status: 201 },
      body: new Uint8Array([1, 2]),
    });
  });

  it('multiplexes concurrent requests and matches each reply to its caller', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: first, socket } = await connectAndSend(transport);
    const second = transport.request(eventFrame);
    await tick();

    expect(sentReqIds(socket)).toEqual([1, 2]);

    // Replies arrive out of order — correlation is by reqId, not arrival.
    socket.deliver(ackFrame(2, 200));
    socket.deliver(ackFrame(1, 201));
    await tick();

    await expect(second).resolves.toMatchObject({ meta: { reqId: 2 } });
    await expect(first).resolves.toMatchObject({ meta: { reqId: 1 } });
  });
});

describe('isConnected', () => {
  // `run_started` takes HTTP while this is false (events-v4.ts), so it must
  // not report a socket that is still connecting, or one that closed.
  it('is false until the handshake completes, and false again once closed', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    expect(transport.isConnected()).toBe(false);

    const { promise, socket } = await connectAndSend(transport);
    expect(transport.isConnected()).toBe(true);
    socket.deliver(ackFrame(1, 201));
    await tick();
    await promise;

    socket.close();
    await tick();
    expect(transport.isConnected()).toBe(false);
  });

  it('is false while the socket is still connecting', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const pending = transport.request(eventFrame);
    void pending.catch(() => {});
    await nextSocket();
    expect(transport.isConnected()).toBe(false);
  });
});

describe('large frames', () => {
  /** Byte equality without a deep diff, which is slow on multi-MiB arrays. */
  const sameBytes = (a: Uint8Array | undefined, b: Uint8Array) =>
    a !== undefined && Buffer.from(a).equals(Buffer.from(b));
  // The smallest message limit the env var allows.
  const LIMIT = 2 * 1024 * 1024;
  const bytes = (size: number) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = (i * 7 + 3) & 0xff;
    return out;
  };

  beforeEach(() => {
    process.env.WORKFLOW_WS_MAX_MESSAGE_BYTES = String(LIMIT);
  });

  it('sends a request over the limit as parts that rebuild to the frame', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const payload = bytes(LIMIT * 3 + 5);
    const event = { eventType: 'step_completed', specVersion: 4 };
    const promise = transport.request((reqId) =>
      encodeFrame({ reqId, type: 'event', event }, payload)
    );
    const socket = await nextSocket();
    socket.open();
    await tick();

    expect(socket.sent.length).toBeGreaterThan(2);
    for (const message of socket.sent) {
      expect(message.byteLength).toBeLessThanOrEqual(LIMIT);
    }
    const assembler = new WsPartAssembler();
    const frames = socket.sent.flatMap((message) => {
      const frame = assembler.accept(decodeFrame(message));
      return frame ? [frame] : [];
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.meta).toEqual({ reqId: 1, type: 'event', event });
    expect(sameBytes(frames[0]?.body, payload)).toBe(true);

    socket.deliver(ackFrame(1));
    await expect(promise).resolves.toMatchObject({
      meta: { reqId: 1, status: 201 },
      requestParts: socket.sent.length,
      replyParts: 1,
    });
  });

  it('offers the frame-parts and run-heartbeat flags on every upgrade', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { socket } = await connectAndSend(transport);
    expect(socket.headers['x-workflow-ws-flags']).toBe(
      'frame-parts, run-heartbeat'
    );
  });

  it('fails the request when a later part cannot be sent', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const promise = transport.request((reqId) =>
      encodeFrame(
        { reqId, type: 'event', event: { eventType: 'step_completed' } },
        bytes(LIMIT * 3)
      )
    );
    void promise.catch(() => {});
    const socket = await nextSocket();
    socket.sendErrors.push(undefined, new Error('EPIPE'));
    socket.open();
    await tick();

    await expect(promise).rejects.toThrow(/send failed: EPIPE/);
  });

  it('fails the request when the socket closes partway through a split reply', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    const [head] = encodeWsFrameMessages(
      { reqId: 1, type: 'event_ack', status: 200 },
      bytes(LIMIT * 3),
      LIMIT
    );
    if (head) socket.deliver(head);
    await tick();
    socket.close(1006);
    await tick();

    await expect(promise).rejects.toThrow(/closed \(code 1006\)/);
  });

  it('reads through a split reply for a request that already settled', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: first, socket } = await connectAndSend(transport);
    const second = transport.request(eventFrame);
    await tick();
    socket.deliver(ackFrame(2));
    await expect(second).resolves.toMatchObject({ meta: { reqId: 2 } });

    // A late split reply for reqId 2, which is no longer pending, then the
    // reply request 1 is waiting for.
    for (const part of encodeWsFrameMessages(
      { reqId: 2, type: 'event_ack', status: 200 },
      bytes(LIMIT * 2),
      LIMIT
    )) {
      socket.deliver(part);
    }
    socket.deliver(ackFrame(1));
    await tick();

    await expect(first).resolves.toMatchObject({ meta: { reqId: 1 } });
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    expect(loggedErrors()).toMatch(/split reply for unknown reqId 2/);
  });

  it('sends a request under the limit as one message', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    expect(socket.sent).toHaveLength(1);
    socket.deliver(ackFrame(1));
    await expect(promise).resolves.toMatchObject({ requestParts: 1 });
  });

  it('rebuilds a reply sent as parts and resolves the matching request', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: first, socket } = await connectAndSend(transport);
    const second = transport.request(eventFrame);
    await tick();

    const replyBody = bytes(LIMIT * 4);
    const parts = encodeWsFrameMessages(
      { reqId: 1, type: 'event_ack', status: 200 },
      replyBody,
      LIMIT
    );
    // A whole reply for another request can arrive between parts.
    const [head, ...rest] = parts;
    if (head) socket.deliver(head);
    socket.deliver(ackFrame(2, 201));
    for (const part of rest) socket.deliver(part);
    await tick();

    await expect(second).resolves.toMatchObject({ meta: { reqId: 2 } });
    await expect(first).resolves.toMatchObject({
      meta: { reqId: 1, type: 'event_ack', status: 200 },
      replyParts: parts.length,
    });
    expect(sameBytes((await first).body, replyBody)).toBe(true);
  });

  it('fails the connection on a whole reply for a reqId whose split reply is open', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    const [head] = encodeWsFrameMessages(
      { reqId: 1, type: 'event_ack', status: 200 },
      bytes(LIMIT * 2),
      LIMIT
    );
    if (head) socket.deliver(head);
    socket.deliver(ackFrame(1));
    await tick();

    await expect(promise).rejects.toThrow(/while its split frame is open/);
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });

  it('fails the connection on a part that breaks the protocol', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);

    const [, continuation] = encodeWsFrameMessages(
      { reqId: 1, type: 'event_ack', status: 200 },
      bytes(LIMIT * 2),
      LIMIT
    );
    if (continuation) socket.deliver(continuation);
    await tick();

    await expect(promise).rejects.toThrow(/part protocol.*no open frame/);
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });
});

describe('per-connection reqId and pending map', () => {
  it('restarts reqId at 1 on a new connection', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.deliver(ackFrame(1));
    await tick();
    await promise;

    socket.close(1001);
    await tick();

    const { socket: second } = await connectAndSend(transport);
    // The protocol defines reqId as a per-connection counter; a
    // transport-wide counter would have put 2 on the wire here.
    expect(sentReqIds(second)).toEqual([1]);
  });

  it("a superseded socket's late close cannot reject the live socket's request", async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { socket: first } = await connectAndSend(transport);
    // Take the first socket out of rotation without emitting 'close' yet.
    first.stall();

    const { promise: live, socket: second } = await connectAndSend(transport);
    expect(second).not.toBe(first);

    // The stale socket finally closes. Its reqId 1 is the same id the live
    // socket is waiting on — one shared pending map would reject it here.
    first.close(1006);
    await tick();

    second.deliver(ackFrame(1, 201));
    await tick();
    await expect(live).resolves.toMatchObject({ meta: { reqId: 1 } });
  });

  it('fails the requests riding a socket when it closes', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);

    socket.close(1001);
    await tick();

    await expect(promise).rejects.toThrow(/connection closed \(code 1001\)/);
  });
});

describe('failures are never silent', () => {
  it('rejects the request when send fails instead of hanging', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const promise = transport.request(eventFrame);
    void promise.catch(() => {});
    await tick();
    // `ws.send()` reports a non-OPEN socket through its callback rather
    // than throwing; without that callback wired up, this request would
    // never settle.
    latest().sendErrors.push(new Error('WebSocket is not open'));
    latest().open();
    await tick();

    await expect(promise).rejects.toThrow(/WebSocket is not open/);
  });

  it('logs a post-open socket error and tears the connection down', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);

    socket.errorAfterOpen(new Error('EPIPE'));
    await tick();

    expect(loggedErrors()).toContain('socket error');
    expect(loggedErrors()).toContain('EPIPE');
    // The error handler closes explicitly, so in-flight work fails fast
    // instead of waiting on a dead socket.
    await expect(promise).rejects.toThrow(/connection closed/);
  });

  /**
   * The three ways a reply can arrive that no caller can be matched to. Each
   * one used to log and return — which left the request that provoked it in
   * `pending` with nothing in existence that could ever settle it, so the
   * caller hung until the server's own drain (~680s from connect), typically
   * past the invocation's `maxDuration`. The frame is unanswerable either way;
   * the only choice is whether the waiter finds out.
   */
  describe.each([
    [
      'an undecodable frame',
      () => new Uint8Array([0, 0, 0]),
      'could not decode',
    ],
    [
      'the reserved malformed-frame sentinel',
      () =>
        encodeFrame(
          { reqId: -1, type: 'error', status: 400 },
          new TextEncoder().encode(JSON.stringify({ message: 'bad frame' }))
        ),
      'malformed-frame error',
    ],
    [
      'a reply with a non-numeric reqId',
      () =>
        encodeFrame({ reqId: 'one', type: 'event_ack', status: 201 }, EMPTY),
      'no numeric reqId',
    ],
  ])('%s', (_name, frame, logged) => {
    it('is logged loudly', async () => {
      const transport = getWsEventsTransport(WS_URL, headers);
      const { socket } = await connectAndSend(transport);

      socket.deliver(frame());
      await tick();

      expect(loggedErrors()).toContain(logged);
    });

    it('fails the in-flight request instead of leaving it to hang', async () => {
      const transport = getWsEventsTransport(WS_URL, headers);
      const { promise, socket } = await connectAndSend(transport);

      socket.deliver(frame());
      await tick();

      await expect(promise).rejects.toThrow(/events WS transport/);
    });

    it('drops the connection so the next write gets a fresh socket', async () => {
      const transport = getWsEventsTransport(WS_URL, headers);
      const { socket } = await connectAndSend(transport);
      const before = sockets.length;

      socket.deliver(frame());
      await tick();
      // The `close` handler's eager reconnect fires on the backoff timer.
      await vi.advanceTimersByTimeAsync(1000);

      expect(sockets.length).toBeGreaterThan(before);
      expect(latest()).not.toBe(socket);
    });
  });

  it("surfaces the server's message on a malformed-frame error", async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { socket } = await connectAndSend(transport);

    socket.deliver(
      encodeFrame(
        { reqId: -1, type: 'error', status: 400 },
        new TextEncoder().encode(JSON.stringify({ message: 'bad frame' }))
      )
    );
    await tick();

    // Not just the sentinel id: why the server rejected our frame is the only
    // thing that makes this actionable, since it is a bug on this side.
    expect(loggedErrors()).toContain('bad frame');
  });

  it('logs but tolerates a reply that matches no in-flight request', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    socket.deliver(ackFrame(999));
    await tick();

    expect(loggedErrors()).toContain('unknown reqId 999');
    // The deliberate exception to the three cases above: an id nobody is
    // waiting on means that request already settled (a send error, or its own
    // deadline with the reply arriving late), so nothing is orphaned — while
    // the request still in flight has done nothing wrong. Failing its socket
    // would punish it for a race that resolved correctly.
    expect(settled).toBe(false);
    expect(sockets).toHaveLength(1);
  });

  it('fails a request that never gets a reply, rather than waiting for the drain', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    expect(socket.sent).toHaveLength(1);

    // A server that acks nothing and never closes: no error, no drain, no
    // frame. Before the deadline the only thing that ended this wait was the
    // invocation's own SIGTERM.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);

    await expect(promise).rejects.toThrow(/timed out after/);
  });

  it('takes the silent connection down with the timed-out request', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    void promise.catch(() => {});

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(socket.readyState).toBe(3);
    expect(sockets).toHaveLength(1);
    expect(getWsEventsTransport(WS_URL, headers)).not.toBe(transport);
  });

  it('disarms the deadline once a reply lands', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);

    socket.deliver(ackFrame(1));
    await tick();
    await expect(promise).resolves.toMatchObject({ meta: { reqId: 1 } });

    // A deadline left armed would later fail a connection the caller is long
    // done with — and on a reused socket, the unrelated writes riding it.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1000);
    expect(socket.pings).toBe(0);
    expect(loggedErrors()).not.toContain('timed out');
  });

  it('probes a silent socket and terminates it early when no pong arrives', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    // Before the probe delay elapses, no ping is sent and the request waits.
    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS - 1);
    expect(socket.pings).toBe(0);
    expect(settled).toBe(false);

    // At the probe delay, one control-frame ping goes out.
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.pings).toBe(1);
    expect(settled).toBe(false);

    // With no pong before WS_PROBE_PONG_TIMEOUT_MS, the black-holed socket is
    // terminated well before the 60s request deadline.
    await vi.advanceTimersByTimeAsync(WS_PROBE_PONG_TIMEOUT_MS);
    await expect(promise).rejects.toThrow(
      /timed out after .* with no reply or keepalive pong/
    );
    expect(socket.terminated).toBe(true);
    expect(WS_PROBE_DELAY_MS + WS_PROBE_PONG_TIMEOUT_MS).toBeLessThan(
      REQUEST_TIMEOUT_MS
    );

    // Evicts the channel so retries fall back to HTTP rather than reopening a
    // socket on the same broken path.
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(1);
    expect(getWsEventsTransport(WS_URL, headers)).not.toBe(transport);
  });

  it('keeps waiting on a slow write when the server answers liveness probes', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.autoPong = true;

    // Survives past the 15s probe window because pongs prove the TCP pipe is
    // alive, even though the server write takes 25s.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(socket.pings).toBe(2);
    expect(socket.terminated).toBe(false);

    socket.deliver(ackFrame(1));
    await tick();
    await expect(promise).resolves.toMatchObject({ meta: { reqId: 1 } });
  });

  it('still enforces REQUEST_TIMEOUT_MS if a server pongs forever without replying', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.autoPong = true;

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    await expect(promise).rejects.toThrow(
      /timed out after 60000ms with no reply/
    );
    expect(socket.terminated).toBe(true);
  });

  it('fails and terminates the connection immediately if the probe ping fails', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.pingError = new Error('EPIPE');

    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS);
    await expect(promise).rejects.toThrow(/keepalive probe .* failed: EPIPE/);
    expect(socket.terminated).toBe(true);
  });

  it('does not start the pong timer until ws confirms the ping was written', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.deferPingWrite = true;
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    // At WS_PROBE_DELAY_MS the ping is queued behind a backpressured send.
    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS);
    expect(socket.pings).toBe(1);

    // Waiting longer than WS_PROBE_PONG_TIMEOUT_MS while the ping is still
    // queued must NOT tear down the socket prematurely.
    await vi.advanceTimersByTimeAsync(WS_PROBE_PONG_TIMEOUT_MS * 2);
    expect(settled).toBe(false);
    expect(socket.terminated).toBe(false);
    expect(socket.pings).toBe(1);

    // Once ws confirms the ping frame was written, the 5s pong countdown begins.
    socket.flushPingWrite();
    await vi.advanceTimersByTimeAsync(WS_PROBE_PONG_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(socket.terminated).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).rejects.toThrow(
      /timed out after .* with no reply or keepalive pong/
    );
    expect(socket.terminated).toBe(true);
  });

  it('shares one probe across concurrent requests and cleans up only when all settle', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: first, socket } = await connectAndSend(transport);
    const second = transport.request(eventFrame);
    await tick();
    expect(socket.sent).toHaveLength(2);

    // Both requests share a single probe ping at WS_PROBE_DELAY_MS.
    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS);
    expect(socket.pings).toBe(1);

    // When the first request receives its reply, inbound activity clears the
    // active pong deadline and re-arms the probe for the still-pending second
    // request.
    socket.deliver(ackFrame(1));
    await tick();
    await expect(first).resolves.toMatchObject({ meta: { reqId: 1 } });

    // No failure during the old pong window, and no second probe yet.
    await vi.advanceTimersByTimeAsync(WS_PROBE_PONG_TIMEOUT_MS);
    expect(socket.terminated).toBe(false);
    expect(socket.pings).toBe(1);

    // After a full WS_PROBE_DELAY_MS of silence since the first reply, the
    // second request triggers a fresh probe and replies before pong timeout.
    await vi.advanceTimersByTimeAsync(
      WS_PROBE_DELAY_MS - WS_PROBE_PONG_TIMEOUT_MS
    );
    expect(socket.pings).toBe(2);

    socket.deliver(ackFrame(2));
    await tick();
    await expect(second).resolves.toMatchObject({ meta: { reqId: 2 } });

    // With all requests settled, probe timers are cleared and no further pings
    // fire even across the full request timeout window.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1000);
    expect(socket.pings).toBe(2);
    expect(socket.terminated).toBe(false);
  });

  it('ignores a stale probe write callback so it cannot arm a leaked timer for a later probe', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: first, socket } = await connectAndSend(transport);
    const second = transport.request(eventFrame);
    socket.deferPingWrite = true;
    await tick();
    expect(socket.sent).toHaveLength(2);

    // Ping A is queued at WS_PROBE_DELAY_MS; its write callback has not fired.
    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS);
    expect(socket.pings).toBe(1);

    // ACK 1 arrives while Ping A is still queued, clearing Ping A and arming
    // the next probe window for Request 2.
    socket.deliver(ackFrame(1));
    await tick();
    await expect(first).resolves.toMatchObject({ meta: { reqId: 1 } });

    // Ping B is queued WS_PROBE_DELAY_MS later for Request 2.
    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS);
    expect(socket.pings).toBe(2);

    // Ping A's late write callback fires while Ping B is active, then Ping B's
    // write callback fires. Without per-probe identity, Ping A would arm a
    // pong timer that Ping B then overwrites and leaks.
    socket.flushPingWrite();
    socket.flushPingWrite();

    // ACK 2 arrives before Ping B's pong deadline expires.
    await vi.advanceTimersByTimeAsync(1_000);
    socket.deliver(ackFrame(2));
    await tick();
    await expect(second).resolves.toMatchObject({ meta: { reqId: 2 } });

    // Advancing past both pong deadlines and the full request timeout must
    // leave the healthy socket open — no stale timer from Ping A may fire.
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1000);
    expect(socket.terminated).toBe(false);
    expect(socket.readyState).toBe(1);
    expect(socket.pings).toBe(2);
  });

  it('does not close a healthy replacement socket when a superseded socket probe times out', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: stalledReq, socket: firstSocket } =
      await connectAndSend(transport);

    // First socket enters probe pong-wait at WS_PROBE_DELAY_MS.
    await vi.advanceTimersByTimeAsync(WS_PROBE_DELAY_MS);
    expect(firstSocket.pings).toBe(1);

    // First socket begins closing (close handshake still pending), so a new
    // write opens a healthy replacement socket before firstSocket emits 'close'.
    firstSocket.stall();
    const healthyReq = transport.request(eventFrame);
    await tick();
    const replacementSocket = latest();
    expect(replacementSocket).not.toBe(firstSocket);
    replacementSocket.open();
    await tick();
    expect(replacementSocket.sent).toHaveLength(1);

    // First socket's probe deadline fires. It must fail/terminate only
    // firstSocket and leave replacementSocket and its in-flight request intact.
    await vi.advanceTimersByTimeAsync(WS_PROBE_PONG_TIMEOUT_MS);
    await expect(stalledReq).rejects.toThrow(
      /timed out after .* with no reply or keepalive pong/
    );
    expect(firstSocket.terminated).toBe(true);
    expect(replacementSocket.terminated).toBe(false);
    expect(replacementSocket.readyState).toBe(1);
    expect(getWsEventsTransport(WS_URL, headers)).toBe(transport);

    // Replacement socket completes its in-flight request normally.
    replacementSocket.deliver(ackFrame(1));
    await tick();
    await expect(healthyReq).resolves.toMatchObject({ meta: { reqId: 1 } });
  });

  it('logs a drain notice under DEBUG without settling in-flight work', async () => {
    process.env.DEBUG = 'workflow:*';
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    socket.deliver(encodeFrame({ type: 'drain', graceMs: 10_000 }, EMPTY));
    await tick();

    expect(joined(debugSpy)).toContain('drain notice');
    expect(settled).toBe(false);
  });

  it('stays silent on a drain notice without DEBUG', async () => {
    // Both drain reasons — the socket outliving the server's max duration, and
    // its bearer nearing expiry — are routine on the WS default, and the
    // transport reconnects from the close that follows. A healthy long-lived
    // run must not narrate that.
    const transport = getWsEventsTransport(WS_URL, headers);
    const { socket } = await connectAndSend(transport);

    socket.deliver(encodeFrame({ type: 'drain', graceMs: 10_000 }, EMPTY));
    await tick();

    expect(loggedWithoutDebug()).not.toContain('drain notice');
  });
});

describe('handshake deadline', () => {
  it('fails a write waiting on a handshake that never completes', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    const promise = transport.request(eventFrame);
    void promise.catch(() => {});
    const socket = await nextSocket();

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);

    await expect(promise).rejects.toThrow(/handshake .* timed out after/);
    expect(socket.readyState).toBe(3);
    expect(socket.sent).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('terminates a stalled socket whose channel was already released, without an error log', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    const socket = await nextSocket();
    transport.release('invocation complete');

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);

    expect(socket.readyState).toBe(3);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('closes the channel so later writes take HTTP', async () => {
    const config = { token: 'test-token' };
    openWsChannel('wrun_1', config);
    await nextSocket();
    expect(resolveWsTransport('wrun_1', config).kind).toBe('open');

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(resolveWsTransport('wrun_1', config).kind).toBe('no_channel');
    expect(sockets).toHaveLength(1);
  });

  it('covers a token fetch that never resolves', async () => {
    let release: (value: Record<string, string>) => void = () => {};
    const stalledHeaders = () =>
      new Promise<Record<string, string>>((resolve) => {
        release = resolve;
      });
    const transport = getWsEventsTransport(WS_URL, stalledHeaders);
    transport.open();
    const promise = transport.request(eventFrame);
    void promise.catch(() => {});

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);

    await expect(promise).rejects.toThrow(/handshake .* timed out after/);
    expect(getWsEventsTransport(WS_URL, headers)).not.toBe(transport);

    release({ authorization: 'Bearer late' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(0);
  });

  it('honours WORKFLOW_REQUEST_TIMEOUT_MS', async () => {
    process.env.WORKFLOW_REQUEST_TIMEOUT_MS = '15000';
    const transport = getWsEventsTransport(WS_URL, headers);
    const promise = transport.request(eventFrame);
    void promise.catch(() => {});
    const socket = await nextSocket();

    await vi.advanceTimersByTimeAsync(14_000);
    expect(socket.readyState).toBe(0);

    await vi.advanceTimersByTimeAsync(1_001);
    await expect(promise).rejects.toThrow(/timed out after 15000ms/);
  });

  it('is disarmed once the handshake completes', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.deliver(ackFrame(1));
    await expect(promise).resolves.toMatchObject({ meta: { reqId: 1 } });

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 2);

    expect(socket.readyState).toBe(1);
    expect(getWsEventsTransport(WS_URL, headers)).toBe(transport);
    expect(loggedErrors()).not.toContain('timed out');
  });

  it('is disarmed once a handshake fails on its own', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const promise = transport.request(eventFrame);
    void promise.catch(() => {});
    (await nextSocket()).failHandshake();
    await expect(promise).rejects.toThrow('ECONNREFUSED');

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 2);

    expect(loggedErrors()).not.toContain('handshake');
  });

  it('bounds a stalled eager reconnect and stops reconnecting', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.close(1006);
    await expect(promise).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    const joined = transport.request(eventFrame);
    void joined.catch(() => {});

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
    await expect(joined).rejects.toThrow(/handshake .* timed out/);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].readyState).toBe(3);
    expect(getWsEventsTransport(WS_URL, headers)).not.toBe(transport);
  });
});

describe('eager reconnect', () => {
  it('reopens the socket after an unexpected close, with no new request', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);

    socket.close(1001);
    await tick();
    await expect(promise).rejects.toThrow();

    // Nothing is asking for a socket — the reconnect runs off its own timer.
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
  });

  it('resolves headers again on reconnect so the new socket gets a fresh token', async () => {
    let n = 0;
    const rotating = async () => ({ authorization: `Bearer token-${++n}` });
    const transport = getWsEventsTransport(WS_URL, rotating);

    const { promise, socket } = await connectAndSend(transport);
    expect(socket.headers.authorization).toBe('Bearer token-1');

    socket.close(1006);
    await tick();
    await expect(promise).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    // The frozen-token problem is per socket: a reconnect must not replay
    // the token the previous socket was opened with.
    expect(sockets[1].headers.authorization).toBe('Bearer token-2');
  });

  it('resolves headers once per socket, not once per request', async () => {
    const getHeaders = vi.fn(async () => ({ authorization: 'Bearer t' }));
    const transport = getWsEventsTransport(WS_URL, getHeaders);

    const { socket } = await connectAndSend(transport);
    void transport.request(eventFrame).catch(() => {});
    void transport.request(eventFrame).catch(() => {});
    await tick();

    expect(socket.sent).toHaveLength(3);
    expect(getHeaders).toHaveBeenCalledTimes(1);
  });

  it('gives up after the attempt cap and leaves the retry to the next request', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.close(1006);
    await tick();
    await expect(promise).rejects.toThrow();

    // Every reconnect attempt now fails its handshake. Backoff is
    // exponential from 100ms, capped at 5s, so 10s per iteration covers
    // each attempt with room to spare.
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      if (latest().readyState === 0) {
        latest().failHandshake();
        await tick();
      }
    }

    // 1 original + at most RECONNECT_MAX_ATTEMPTS reconnect attempts.
    expect(sockets.length).toBeLessThanOrEqual(6);
    expect(loggedErrors()).toContain('giving up eager reconnect');
  });

  it('reconnects lazily on the next request after giving up', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise, socket } = await connectAndSend(transport);
    socket.close(1006);
    await tick();
    await expect(promise).rejects.toThrow();

    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      if (latest().readyState === 0) {
        latest().failHandshake();
        await tick();
      }
    }
    const afterGivingUp = sockets.length;

    void transport.request(eventFrame).catch(() => {});
    await tick();

    expect(sockets.length).toBe(afterGivingUp + 1);
  });

  it('does not reconnect when a newer socket is already live', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { promise: first, socket } = await connectAndSend(transport);

    // Stale socket steps aside and a new one takes over...
    socket.stall();
    const { socket: second } = await connectAndSend(transport);
    expect(second).not.toBe(socket);

    // ...and only now does the stale one emit its close.
    socket.close(1006);
    await tick();
    await expect(first).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(2);
  });
});

/**
 * Nothing else in this module creates or drops a socket — the explicit
 * `open`/`release` pair is the whole lifetime. Eager reconnect renews a
 * connection forever and the server pins an invocation per connection, so a
 * channel nobody releases is a socket, and a server invocation, held until the
 * platform kills the process.
 */
describe('open/close lifecycle', () => {
  /** Run one request through to its ack, as a writing invocation would. */
  async function completeRequest(
    transport: ReturnType<typeof getWsEventsTransport>
  ) {
    const { promise, socket } = await connectAndSend(transport);
    socket.deliver(ackFrame(sentReqIds(socket)[0] as number));
    await promise;
    return socket;
  }

  it('drops the socket on release', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    const socket = await completeRequest(transport);
    expect(socket.readyState).toBe(1);

    transport.release('invocation complete');
    await tick();

    expect(socket.readyState).toBe(3);
  });

  it('drops a socket that never got a write', async () => {
    // An invocation can open a channel and write nothing — a delivery whose
    // replay finds the run already finished. The socket is not `unref`'d, so
    // stranding it holds this process and a server invocation open.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await tick();
    const socket = latest();
    socket.open();
    await tick();
    expect(socket.readyState).toBe(1);

    transport.release('invocation complete');
    await tick();

    expect(socket.readyState).toBe(3);
  });

  it('does not reconnect the socket it just released', async () => {
    // The release closes the socket, which fires the same `close` handler an
    // unexpected drop would — without the `closed` guard the eager reconnect
    // would immediately undo it.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await completeRequest(transport);

    transport.release('invocation complete');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sockets).toHaveLength(1);
  });

  it('evicts itself from the process-wide cache', async () => {
    // Membership of that cache is what `resolveWsTransport` reads as "this run
    // has a channel", so eviction is what sends later writes down the HTTP path.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await completeRequest(transport);
    expect(getWsEventsTransport(WS_URL, headers)).toBe(transport);

    transport.release('invocation complete');

    expect(getWsEventsTransport(WS_URL, headers)).not.toBe(transport);
  });

  it('holds the socket until the last holder releases', async () => {
    // Fluid runs invocations concurrently in one instance and inline step
    // executions ride the flow topic, so two invocations for one run share this
    // transport. The first to finish must not cut the other's writes short.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    transport.open();
    const socket = await completeRequest(transport);

    transport.release('first invocation complete');
    await tick();
    expect(socket.readyState).toBe(1);

    transport.release('second invocation complete');
    await tick();
    expect(socket.readyState).toBe(3);
  });

  it('ignores a release with nothing open', async () => {
    // The count floors at zero instead of going negative, which would leave the
    // next holder's release one short and pin its socket for good.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.release('unbalanced');

    transport.open();
    const socket = await completeRequest(transport);
    transport.release('invocation complete');
    await tick();

    expect(socket.readyState).toBe(3);
  });

  it('fails a write issued after the release rather than reviving the socket', async () => {
    // Unreachable through `resolveWsTransport`, which only hands back a
    // registered channel. Reviving here would resurrect exactly the socket
    // nobody owns that the explicit pair exists to rule out.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await completeRequest(transport);
    transport.release('invocation complete');

    await expect(transport.request(eventFrame)).rejects.toThrow('is closed');
    expect(sockets).toHaveLength(1);
  });

  it('does not adopt a socket that opens after the release', async () => {
    // `close()` can only drop the connection it can see, and a handshake still
    // in flight isn't one yet — so the release lands while this socket is still
    // CONNECTING, and it must not install itself on the way in.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await tick();
    const socket = latest();

    transport.release('invocation complete');
    socket.open();
    await tick();

    expect(socket.readyState).toBe(3);
  });
});

describe('open', () => {
  it('opens the socket with no write to trigger it', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);

    transport.open();
    await tick();

    expect(sockets).toHaveLength(1);
    expect(latest().headers.authorization).toBe('Bearer token-1');
  });

  it('leaves the first write with no handshake left to pay for', async () => {
    // The point of the whole exercise: the write reuses the socket the open
    // started rather than opening a second one.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await tick();
    latest().open();
    await tick();

    const promise = transport.request(eventFrame);
    await tick();

    expect(sockets).toHaveLength(1);
    latest().deliver(ackFrame(sentReqIds(latest())[0] as number));
    await expect(promise).resolves.toBeDefined();
  });

  it('joins an in-flight handshake instead of racing a second one', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);

    transport.open();
    transport.open();
    await tick();
    // A write arriving mid-handshake joins the same connect.
    void transport.request(eventFrame).catch(() => {});
    await tick();

    expect(sockets).toHaveLength(1);
  });

  it('starts no second socket once one is live', async () => {
    const transport = getWsEventsTransport(WS_URL, headers);
    const { socket } = await connectAndSend(transport);

    transport.open();
    await tick();

    expect(sockets).toHaveLength(1);
    expect(socket.readyState).toBe(1);
  });

  it('closes the channel when the handshake fails, so writes take HTTP', async () => {
    // A never-opened first connect is the one case `connect` declines to retry.
    // Leaving the channel registered would hand every write of the invocation
    // its own doomed handshake; de-registering sends them down the pooled HTTP
    // path instead, which is the floor this transport must not fall below.
    const transport = getWsEventsTransport(WS_URL, headers);
    transport.open();
    await tick();
    latest().failHandshake();
    await tick();
    // Loud either way — an unawaited open is exactly the case where the log is
    // the only signal the socket failed to come up.
    expect(loggedErrors()).toContain('socket error');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(1);
    expect(getWsEventsTransport(WS_URL, headers)).not.toBe(transport);
  });
});

/**
 * The backend tags a `drain` with why it is closing. `max_duration` means
 * the socket aged out and a plain reconnect is right; `auth_expiry` means the
 * *bearer* ran out, and reconnecting with the same one just earns a 401.
 */
describe('drain reason', () => {
  const drainFrame = (reason?: string) =>
    encodeFrame(
      { type: 'drain', graceMs: 5_000, ...(reason ? { reason } : {}) },
      EMPTY
    );

  /** Headers thunk that records the `forceRefresh` flag it was called with
   *  and hands out a different bearer each time when asked to rotate. */
  const trackingHeaders = (tokens: string[]) => {
    const calls: boolean[] = [];
    let i = 0;
    const fn = async ({ forceRefresh }: { forceRefresh: boolean }) => {
      calls.push(forceRefresh);
      const token = tokens[Math.min(i, tokens.length - 1)];
      i++;
      return { authorization: `Bearer ${token}` };
    };
    return { fn, calls };
  };

  it('asks for a refreshed token after an auth_expiry drain', async () => {
    const { fn, calls } = trackingHeaders(['token-1', 'token-2']);
    const transport = getWsEventsTransport(WS_URL, fn);
    const { socket } = await connectAndSend(transport);

    socket.deliver(drainFrame('auth_expiry'));
    await tick();
    socket.close(1001);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(calls).toEqual([false, true]);
    expect(latest().headers.authorization).toBe('Bearer token-2');
  });

  it('does not ask for a refresh on an ordinary max_duration drain', async () => {
    const { fn, calls } = trackingHeaders(['token-1']);
    const transport = getWsEventsTransport(WS_URL, fn);
    const { socket } = await connectAndSend(transport);

    socket.deliver(drainFrame('max_duration'));
    await tick();
    socket.close(1001);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(calls).toEqual([false, false]);
  });

  it('treats a drain with no reason as max_duration', async () => {
    // Servers predating the field only ever drained for maxDuration.
    const { fn, calls } = trackingHeaders(['token-1']);
    const transport = getWsEventsTransport(WS_URL, fn);
    const { socket } = await connectAndSend(transport);

    socket.deliver(drainFrame());
    await tick();
    socket.close(1001);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(calls).toEqual([false, false]);
  });

  it('stops reconnecting when the refresh yields the same token', async () => {
    // Inside a Vercel function the bearer is the invocation's own and can't
    // be refreshed mid-invocation. Reconnecting would 401 five times and
    // burn the attempt budget; the next write (likely a new invocation with
    // a new token) is the thing worth waiting for.
    const { fn } = trackingHeaders(['token-1']);
    const transport = getWsEventsTransport(WS_URL, fn);
    const { socket } = await connectAndSend(transport);

    socket.deliver(drainFrame('auth_expiry'));
    await tick();
    socket.close(1001);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sockets).toHaveLength(1);
    expect(loggedErrors()).toContain('same token');
  });

  it('still reconnects lazily once a new token is available', async () => {
    const tokens = ['token-1', 'token-1', 'token-2'];
    const { fn } = trackingHeaders(tokens);
    const transport = getWsEventsTransport(WS_URL, fn);
    const { socket } = await connectAndSend(transport);

    socket.deliver(drainFrame('auth_expiry'));
    await tick();
    socket.close(1001);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(1);

    // A later write, by which point the process is serving a new invocation.
    const { socket: revived } = await connectAndSend(transport);
    expect(revived.headers.authorization).toBe('Bearer token-2');
  });
});

/**
 * Which transport a write takes, and which socket it takes it on — the layer
 * `createWorkflowRunEventV4` and the queue handler call into. Covered here
 * rather than in `events-v4-ws.test.ts` because that file mocks
 * `resolveWsTransport` wholesale (it has to: the URL resolution and the header
 * thunk are intra-module calls that an export-level mock cannot intercept), so
 * this is the only place the real selection code runs.
 */
describe('transport selection', () => {
  afterEach(() => {
    delete process.env.WORKFLOW_EVENTS_TRANSPORT;
  });

  /** A World that routes through the api-workflow proxy. */
  const proxyConfig = {
    token: 'test-token',
    projectConfig: { projectId: 'prj_1', teamId: 'team_1' },
  };
  const directConfig = { token: 'test-token' };

  /**
   * The gate is the whole safety story for this feature, and since the default
   * flipped it is the HTTP path that is now reached only by opting out.
   * Nothing on either side pins the *choice* of path — the two transports are
   * built to be indistinguishable at the result layer, so a future edit that
   * moved the default again would sail through with every other assertion in
   * this file still green. This table is the only thing that would fail, which
   * is why it enumerates the boundary rather than spot-checking two values.
   */
  describe('isWsEventsTransportEnabled', () => {
    it.each([
      // `http` opts out, case-insensitively and trimmed: whoever reaches for
      // the escape hatch is the last person who should have it silently
      // ignored over a capital letter.
      ['http', false],
      ['HTTP', false],
      ['Http', false],
      ['  http  ', false],
      // Everything else takes the default, including values that look like a
      // half-remembered opt-out. Unrecognized input resolving to `ws` is the
      // deliberate half of the asymmetry above.
      ['ws', true],
      ['WS', true],
      ['', true],
      ['https', true],
      ['off', true],
      ['false', true],
    ])('%o resolves to ws=%o', (value, expected) => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = value;
      expect(isWsEventsTransportEnabled()).toBe(expected);
    });

    it('defaults to ws when unset', () => {
      expect(isWsEventsTransportEnabled()).toBe(true);
    });
  });

  /**
   * The write path's availability check. A lookup, never a create: it answers
   * "did this invocation open a channel", and every `null` means write over HTTP.
   */
  describe('resolveWsTransport', () => {
    it('finds no channel for a run nothing opened one for', () => {
      // The default for every writer that isn't the flow route — `start()`
      // writing `run_created` most of all, where one write would not repay a
      // handshake.
      expect(resolveWsTransport('wrun_1', directConfig)).toEqual({
        kind: 'no_channel',
      });
      expect(sockets).toHaveLength(0);
    });

    it('scopes the channel to one run and memoizes it per URL', () => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      openWsChannel('wrun_1', directConfig);
      openWsChannel('wrun_2', directConfig);

      const open = (runId: string) => {
        const resolved = resolveWsTransport(runId, directConfig);
        if (resolved.kind !== 'open') throw new Error(`no channel: ${runId}`);
        return resolved;
      };
      const first = open('wrun_1');
      const second = open('wrun_1');

      expect(first.wsUrl).toContain('/websockets/v1/runs/wrun_1');
      expect(second.transport).toBe(first.transport);
      expect(open('wrun_2').transport).not.toBe(first.transport);
    });

    it('finds no channel once the channel is closed', () => {
      // What makes a late write — one the runtime issues after the invocation
      // that opened the channel has returned — fall back instead of failing.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      const release = openWsChannel('wrun_1', directConfig);
      expect(resolveWsTransport('wrun_1', directConfig).kind).toBe('open');

      release?.();

      expect(resolveWsTransport('wrun_1', directConfig).kind).toBe(
        'no_channel'
      );
    });

    it('says proxy for a World behind the api-workflow proxy', () => {
      // That gateway does not forward a raw upgrade, so the caller has to fall
      // back to HTTP rather than attempt a connection it can't serve.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      openWsChannel('wrun_1', proxyConfig);

      expect(resolveWsTransport('wrun_1', proxyConfig)).toEqual({
        kind: 'proxy',
      });
      expect(sockets).toHaveLength(0);
    });

    it('logs the proxy fallback and the ws-in-use notice once per process, under DEBUG', () => {
      process.env.DEBUG = 'workflow:*';
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';

      openWsChannel('wrun_1', proxyConfig);
      openWsChannel('wrun_2', proxyConfig);
      openWsChannel('wrun_1', directConfig);
      openWsChannel('wrun_2', directConfig);

      // Every event takes the resolve path, so a per-request line would be noise.
      expect(
        debugSpy.mock.calls.filter(([m]) => String(m).includes('falling back'))
      ).toHaveLength(1);
      expect(
        debugSpy.mock.calls.filter(([m]) => String(m).includes('using ws'))
      ).toHaveLength(1);
    });

    it('names the run URL and the open channel count on a miss, under DEBUG', () => {
      // A write that finds no channel falls back to HTTP with nothing else to
      // show for it. The count is what tells a channel that closed early (others
      // still open) apart from a registry this module copy cannot see (zero
      // while the run's socket is up elsewhere in the process).
      process.env.DEBUG = 'workflow:*';
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      openWsChannel('wrun_open', directConfig);

      expect(resolveWsTransport('wrun_missing', directConfig).kind).toBe(
        'no_channel'
      );

      const misses = debugSpy.mock.calls
        .map(([m]) => String(m))
        .filter((m) => m.includes('no ws events channel'));
      expect(misses).toHaveLength(1);
      expect(misses[0]).toContain('/websockets/v1/runs/wrun_missing');
      expect(misses[0]).toMatch(/\(1 open for @workflow\/world-vercel@[^)]+\)/);
    });

    it('says nothing about a miss without DEBUG', () => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      expect(resolveWsTransport('wrun_missing', directConfig).kind).toBe(
        'no_channel'
      );
      expect(loggedWithoutDebug()).not.toContain('no ws events channel');
    });

    it('says nothing about the transport it selected without DEBUG', () => {
      // The regression this pins: both lines were written while WS was opt-in,
      // where "using ws" and "you asked for ws but this World can't" reported a
      // choice the caller had made. On the WS default nobody asked, so every
      // deployment printed the first after each cold start and every CLI
      // command — all `projectConfig` Worlds — printed the second.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';

      openWsChannel('wrun_1', proxyConfig);
      openWsChannel('wrun_2', directConfig);

      expect(loggedWithoutDebug()).not.toContain('using ws');
      expect(loggedWithoutDebug()).not.toContain('falling back');
    });
  });

  /**
   * The flow route calls these on every message, for every World — including the
   * HTTP default and the proxy World that can't speak WS at all. So "does
   * nothing, quietly" is as much the contract as the open itself: a throw or an
   * await would land on the critical path of every invocation, WS or not.
   */
  describe('openWsChannel', () => {
    it('opens the run’s socket when the gate is on', async () => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';

      openWsChannel('wrun_1', directConfig);
      await tick();

      expect(sockets).toHaveLength(1);
      expect(latest().url).toContain('/websockets/v1/runs/wrun_1');
      expect(latest().headers.authorization).toBe('Bearer test-token');
    });

    it('does nothing when the gate is off', async () => {
      // Explicitly off. Before the default flipped this was the ambient state
      // of the suite, so the test read as if it were asserting nothing in
      // particular; it is in fact the only thing pinning "gate off means no
      // socket is ever opened".
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'http';
      openWsChannel('wrun_1', directConfig);
      await tick();

      expect(sockets).toHaveLength(0);
      // And nothing registered, so writes resolve no channel either.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      expect(resolveWsTransport('wrun_1', directConfig).kind).toBe(
        'no_channel'
      );
    });

    it('does nothing for a World behind the api-workflow proxy', async () => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      openWsChannel('wrun_1', proxyConfig);
      await tick();

      expect(sockets).toHaveLength(0);
    });
  });

  /**
   * The release `openWsChannel` hands back. Bound to the instance it claimed,
   * so it can only ever give up that claim — see the note on `openWsChannel`.
   */
  describe('the channel release', () => {
    it('closes the run’s socket', async () => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      const release = openWsChannel('wrun_1', directConfig);
      await tick();
      latest().open();
      await tick();
      expect(latest().readyState).toBe(1);

      release?.();
      await tick();

      expect(latest().readyState).toBe(3);
    });

    it('leaves another run’s socket alone', async () => {
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      openWsChannel('wrun_1', directConfig);
      await tick();
      const first = latest();
      first.open();
      const release2 = openWsChannel('wrun_2', directConfig);
      await tick();
      latest().open();
      await tick();

      release2?.();
      await tick();

      expect(first.readyState).toBe(1);
    });

    it('holds the socket until every concurrent opener has released', async () => {
      // Two invocations for one run in one instance: the first to finish must
      // not close the channel the second is still writing over.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      const releaseA = openWsChannel('wrun_1', directConfig);
      const releaseB = openWsChannel('wrun_1', directConfig);
      await tick();
      latest().open();
      await tick();

      releaseA?.();
      await tick();
      expect(latest().readyState).toBe(1);

      releaseB?.();
      await tick();
      expect(latest().readyState).toBe(3);
    });

    it('does not release a channel a later invocation opened', async () => {
      // A refused upgrade evicts the instance, so the next opener for the same
      // run is registered under the same URL as a *different* channel. A
      // release resolved from the URL would find that one and drop a socket
      // still in use; this one holds the instance it incremented.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      const releaseA = openWsChannel('wrun_1', directConfig);
      await tick();
      sockets[0].failHandshake();
      await tick();
      expect(resolveWsTransport('wrun_1', directConfig).kind).toBe(
        'no_channel'
      );

      openWsChannel('wrun_1', directConfig);
      await tick();
      sockets[1].open();
      await tick();
      expect(sockets[1].readyState).toBe(1);

      releaseA?.();
      await tick();

      expect(sockets[1].readyState).toBe(1);
      expect(resolveWsTransport('wrun_1', directConfig).kind).toBe('open');
    });

    it('is inert when called twice', async () => {
      // Double-releasing must not consume the other holder's claim, which is
      // the same over-decrement by another route.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      const releaseA = openWsChannel('wrun_1', directConfig);
      openWsChannel('wrun_1', directConfig);
      await tick();
      latest().open();
      await tick();

      releaseA?.();
      releaseA?.();
      await tick();

      expect(latest().readyState).toBe(1);
    });

    it('hands the next invocation a fresh channel when its open lands after the release', async () => {
      // The other interleaving at refcount 1. Both halves run start to finish
      // with no await, so a release either sees the next opener's increment or
      // it doesn't — and when it doesn't, that opener must end up with a live
      // channel of its own rather than the instance just de-registered.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'ws';
      const release = openWsChannel('wrun_1', directConfig);
      await tick();
      latest().open();
      await tick();
      const first = latest();

      release?.();
      openWsChannel('wrun_1', directConfig);
      await tick();
      latest().open();
      await tick();

      expect(first.readyState).toBe(3);
      expect(latest()).not.toBe(first);
      expect(latest().readyState).toBe(1);
      // Registered, so this invocation's writes take the socket rather than
      // silently spending the whole invocation on the HTTP fallback.
      expect(resolveWsTransport('wrun_1', directConfig).kind).toBe('open');
    });

    it('is undefined when the gate is off', () => {
      // Nothing was claimed, so there is nothing for the flow route to release.
      process.env.WORKFLOW_EVENTS_TRANSPORT = 'http';
      expect(openWsChannel('wrun_1', directConfig)).toBeUndefined();
      expect(sockets).toHaveLength(0);
    });
  });
});
