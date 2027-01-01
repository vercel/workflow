/**
 * The dev server's client address, for the embedded dashboard.
 *
 * Under `nitro dev` and Vite, routes run in a worker that the dev server
 * proxies to, so the socket a handler sees there is the proxy's, always
 * loopback. The dashboard serves loopback clients only until authentication is
 * configured, so it has to know who connected to the dev server itself. A dev
 * middleware, which runs in the process that owns the socket, writes that
 * address into a request header, and the dashboard handler exposes it as
 * `request.ip`, where `@workflow/web` reads it.
 *
 * The header carries a token generated for this process and known only to the
 * middleware and the handler, so a value a client sends is never believed, and
 * a request that did not pass through the middleware has no known address.
 */

export const DEV_CLIENT_ADDRESS_HEADER = 'x-workflow-dev-client-address';

/** Stands for an address that could not be determined; never loopback. */
export const UNKNOWN_CLIENT_ADDRESS = 'unknown';

interface DevRequest {
  headers: Record<string, string | string[] | undefined>;
  socket?: {
    remoteAddress?: string;
    /** The `net.Server` that accepted the connection. */
    server?: { address?: () => unknown };
  };
}

/** The address of the client of the dev server, given its Node request. */
export function devClientAddress(req: DevRequest): string {
  const peer = req.socket?.remoteAddress;
  // A Unix socket or named pipe has no peer address, and only a local process
  // can connect to it. Ask the server rather than the connection: a closed TCP
  // connection loses its peer address too.
  const local = peer
    ? /^(::1|(::ffff:)?127\.[\d.]+)$/i.test(peer)
    : typeof req.socket?.server?.address?.() === 'string';
  if (!local) return peer || UNKNOWN_CLIENT_ADDRESS;
  // A proxy on this machine (the Nuxt CLI runs one) appends the client it
  // forwards for to `X-Forwarded-For`. Only the last entry is its own. It is
  // read from local connections only, so it can narrow access, not widen it.
  const forwarded = [req.headers['x-forwarded-for'] ?? []]
    .flat()
    .join(',')
    .split(',')
    .at(-1)
    ?.trim();
  return forwarded || peer || '127.0.0.1';
}

/**
 * Dev middleware that stamps each request with its client address. Accepts the
 * events of both h3 v2 (Nitro v3) and h3 v1 (Nitro v2).
 */
export function createDevClientAddressMiddleware(token: string) {
  const middleware = (event: any): void => {
    const nodeReq = event.runtime?.node?.req ?? event.node?.req;
    // Without a Node request (Bun, Deno) the server's own `ip` is the peer's.
    const address = nodeReq
      ? devClientAddress(nodeReq)
      : event.req?.ip || UNKNOWN_CLIENT_ADDRESS;
    const value = `${token} ${address}`;
    // h3 v1 proxies the Node request's headers. Nitro v3 forwards a copy of
    // `event.req.headers`, which does not see later writes to the Node object.
    // (h3 v1 has an `event.req` too: the Node request, without `headers.set`.)
    if (nodeReq) nodeReq.headers[DEV_CLIENT_ADDRESS_HEADER] = value;
    event.req?.headers.set?.(DEV_CLIENT_ADDRESS_HEADER, value);
  };
  // h3 v1 warns about plain functions that are not marked as event handlers.
  return Object.assign(middleware, { __is_handler__: true as const });
}

/**
 * Source for the dashboard's virtual handler: expose the stamped address as
 * `request.ip`, replacing the proxy's.
 */
export function withDevClientAddressSource(token: string): string {
  return /* js */ `
function withDevClientAddress(request) {
  const [token, address] = (request.headers.get(${JSON.stringify(DEV_CLIENT_ADDRESS_HEADER)}) ?? "").split(" ");
  Object.defineProperty(request, "ip", {
    configurable: true,
    value: token === ${JSON.stringify(token)} && address ? address : ${JSON.stringify(UNKNOWN_CLIENT_ADDRESS)},
  });
  return request;
}
`;
}
