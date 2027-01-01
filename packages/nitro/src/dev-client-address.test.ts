import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createDevClientAddressMiddleware,
  DEV_CLIENT_ADDRESS_HEADER,
  devClientAddress,
  UNKNOWN_CLIENT_ADDRESS,
  withDevClientAddressSource,
} from './dev-client-address.js';

const tcp = { address: () => ({ address: '::', port: 3000 }) };

function req(remoteAddress?: string, forwardedFor?: string) {
  return {
    headers: { 'x-forwarded-for': forwardedFor },
    socket: { remoteAddress, server: tcp },
  };
}

/** The address derived for a real connection to a server listening on `at`. */
function connect(at: string | number, options: RequestOptions) {
  return new Promise<string>((resolve, reject) => {
    const server = createServer((incoming: IncomingMessage, res) => {
      res.end(devClientAddress(incoming));
    });
    server.listen(at, () => {
      const address = server.address();
      const target =
        typeof address === 'string'
          ? { socketPath: address }
          : { port: address?.port };
      httpRequest({ ...options, ...target }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => server.close(() => resolve(body)));
      })
        .on('error', reject)
        .end();
    });
  });
}

describe('devClientAddress', () => {
  it.each([
    ['127.0.0.1'],
    ['::1'],
    ['::ffff:127.0.0.1'],
    ['10.0.0.5'],
    ['::ffff:192.168.1.20'],
  ])('reports the peer %s', (peer) => {
    expect(devClientAddress(req(peer))).toBe(peer);
  });

  it('takes the last forwarded entry from a local proxy', () => {
    expect(devClientAddress(req('127.0.0.1', '127.0.0.1, 10.0.0.5'))).toBe(
      '10.0.0.5'
    );
  });

  it('ignores a forwarded address from a remote peer', () => {
    expect(devClientAddress(req('10.0.0.5', '127.0.0.1'))).toBe('10.0.0.5');
  });

  it('knows no address for a TCP connection that lost its peer', () => {
    expect(devClientAddress(req(undefined, '127.0.0.1'))).toBe(
      UNKNOWN_CLIENT_ADDRESS
    );
  });

  it('reads a real TCP connection', async () => {
    await expect(connect(0, { host: '127.0.0.1' })).resolves.toMatch(
      /127\.0\.0\.1$/
    );
  });

  it.skipIf(process.platform === 'win32')(
    'treats a Unix socket as local',
    async () => {
      const socket = path.join(tmpdir(), `wf-dev-client-${process.pid}.sock`);
      await expect(connect(socket, {})).resolves.toBe('127.0.0.1');
    }
  );
});

describe('the address handed to the dashboard', () => {
  const token = 'token';
  const read = new Function(
    `${withDevClientAddressSource(token)}; return withDevClientAddress;`
  )() as (request: Request) => Request & { ip: string };
  const request = (value?: string) =>
    new Request('http://localhost/_workflow', {
      headers:
        value === undefined ? {} : { [DEV_CLIENT_ADDRESS_HEADER]: value },
    });

  it.each([
    ['Nitro v3', (node: object) => ({ runtime: { node: { req: node } } })],
    ['Nitro v2', (node: object) => ({ node: { req: node }, req: node })],
  ])('replaces a client-sent header under %s', (_name, event) => {
    const node = req('10.0.0.5');
    Object.assign(node.headers, {
      [DEV_CLIENT_ADDRESS_HEADER]: `${token} 127.0.0.1`,
    });
    createDevClientAddressMiddleware(token)(event(node));
    const stamped = (node.headers as Record<string, string>)[
      DEV_CLIENT_ADDRESS_HEADER
    ];
    expect(read(request(stamped)).ip).toBe('10.0.0.5');
  });

  // What Nitro v3 forwards to the worker is a copy of `event.req.headers`,
  // not the Node request's `headers` object.
  it('writes the address to the request headers that are forwarded', () => {
    const incoming = request(`${token} 127.0.0.1`);
    createDevClientAddressMiddleware(token)({
      req: incoming,
      runtime: { node: { req: req('10.0.0.5') } },
    });
    expect(read(new Request(incoming.url, incoming)).ip).toBe('10.0.0.5');
  });

  it('uses the server-reported address without a Node request', () => {
    const incoming = Object.assign(request(), { ip: '10.0.0.5' });
    createDevClientAddressMiddleware(token)({ req: incoming });
    expect(
      read(request(incoming.headers.get(DEV_CLIENT_ADDRESS_HEADER)!)).ip
    ).toBe('10.0.0.5');
  });

  it.each([
    [undefined],
    ['127.0.0.1'],
    ['other 127.0.0.1'],
    [token],
  ])('knows no address for the header %s', (value) => {
    expect(read(request(value)).ip).toBe(UNKNOWN_CLIENT_ADDRESS);
  });
});
