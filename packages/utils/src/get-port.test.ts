import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectWorkflowPort,
  getAllPorts,
  getPort,
  getWorkflowPort,
  resetWorkflowPortWarningForTesting,
} from './get-port';
import { parseWindowsNetstatPortsForPid } from './get-port-internals';

describe('getPort', () => {
  let servers: http.Server[] = [];

  afterEach(() => {
    servers.forEach((server) => {
      server.close();
    });
    servers = [];
  });

  it('should return undefined when no ports are in use', async () => {
    const port = await getPort();

    expect(port).toBeUndefined();
  });

  it('should handle servers listening on specific ports', async () => {
    const server = http.createServer();
    servers.push(server);

    // Listen on a specific port instead of 0
    const specificPort = 3000;
    server.listen(specificPort);

    const port = await getPort();

    expect(port).toEqual(specificPort);
  });

  it('should return the port number that the server is listening', async () => {
    const server = http.createServer();
    servers.push(server);

    server.listen(0);

    const port = await getPort();
    const addr = server.address() as AddressInfo;

    expect(typeof port).toBe('number');
    expect(port).toEqual(addr.port);
  });

  it('should return the first port of the server', async () => {
    const server1 = http.createServer();
    const server2 = http.createServer();
    servers.push(server1);
    servers.push(server2);

    server1.listen(0);
    server2.listen(0);

    const port = await getPort();
    const addr1 = server1.address() as AddressInfo;

    expect(port).toEqual(addr1.port);
  });

  it('should return consistent results when called multiple times', async () => {
    const server = http.createServer();
    servers.push(server);
    server.listen(0);

    const port1 = await getPort();
    const port2 = await getPort();
    const port3 = await getPort();

    expect(port1).toEqual(port2);
    expect(port2).toEqual(port3);
  });

  it('should handle IPv6 addresses', async (ctx) => {
    const server = http.createServer();
    servers.push(server);

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '::1', resolve);
      });
    } catch (error) {
      // Skip only when the host has no IPv6 loopback.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') {
        ctx.skip();
      }
      throw error;
    }

    const port = await getPort();
    const addr = server.address() as AddressInfo;

    expect(port).toEqual(addr.port);
  });

  it('should handle multiple calls in sequence', async () => {
    const server = http.createServer();
    servers.push(server);

    server.listen(0);

    const port1 = await getPort();
    const port2 = await getPort();
    const addr = server.address() as AddressInfo;

    // Should return the same port each time
    expect(port1).toEqual(addr.port);
    expect(port2).toEqual(addr.port);
  });

  it('should handle closed servers', async () => {
    const server = http.createServer();

    server.listen(0);
    const addr = server.address() as AddressInfo;
    const serverPort = addr.port;

    // Close the server before calling getPort
    server.close();

    const port = await getPort();

    // Port should not be the closed server's port
    expect(port).not.toEqual(serverPort);
  });

  it('should handle server restart on same port', async () => {
    const server1 = http.createServer();
    servers.push(server1);
    server1.listen(3000);

    const port1 = await getPort();
    expect(port1).toEqual(3000);

    server1.close();
    servers = servers.filter((s) => s !== server1);

    // Small delay to ensure port is released
    await new Promise((resolve) => setTimeout(resolve, 100));

    const server2 = http.createServer();
    servers.push(server2);
    server2.listen(3000);

    const port2 = await getPort();
    expect(port2).toEqual(3000);
  });

  it('should handle concurrent getPort calls', async () => {
    // Workflow makes lots of concurrent getPort calls
    const server = http.createServer();
    servers.push(server);
    server.listen(0);

    const addr = server.address() as AddressInfo;

    // Call getPort concurrently 10 times
    const results = await Promise.all(
      Array(10)
        .fill(0)
        .map(() => getPort())
    );

    // All should return the same port without errors
    results.forEach((port) => {
      expect(port).toEqual(addr.port);
    });
  });
});

describe('getAllPorts', () => {
  let servers: http.Server[] = [];

  afterEach(() => {
    servers.forEach((server) => {
      server.close();
    });
    servers = [];
  });

  it('should return empty array when no ports are listening', async () => {
    const ports = await getAllPorts();
    expect(ports).toEqual([]);
  });

  it('should return all listening ports', async () => {
    const server1 = http.createServer();
    const server2 = http.createServer();
    servers.push(server1, server2);

    await new Promise<void>((resolve) => server1.listen(0, resolve));
    await new Promise<void>((resolve) => server2.listen(0, resolve));

    const ports = await getAllPorts();
    const addr1 = server1.address() as AddressInfo;
    const addr2 = server2.address() as AddressInfo;

    expect(ports).toContain(addr1.port);
    expect(ports).toContain(addr2.port);
    // On Windows, each server may report both IPv4 and IPv6, so we check >= 2
    expect(ports.length).toBeGreaterThanOrEqual(2);
  });

  it('should return ports in deterministic order', async () => {
    const server1 = http.createServer();
    const server2 = http.createServer();
    servers.push(server1, server2);

    await new Promise<void>((resolve) => server1.listen(0, resolve));
    await new Promise<void>((resolve) => server2.listen(0, resolve));

    // Call multiple times and verify order is consistent
    const ports1 = await getAllPorts();
    const ports2 = await getAllPorts();
    const ports3 = await getAllPorts();

    expect(ports1).toEqual(ports2);
    expect(ports2).toEqual(ports3);
  });
});

describe('getWorkflowPort', () => {
  let servers: http.Server[] = [];

  afterEach(() => {
    servers.forEach((server) => {
      server.close();
    });
    servers = [];
    resetWorkflowPortWarningForTesting();
  });

  it('should return undefined when no ports are listening', async () => {
    const port = await getWorkflowPort();
    expect(port).toBeUndefined();
  });

  it('should return single port without probing', async () => {
    const server = http.createServer();
    servers.push(server);
    server.listen(0);

    const port = await getWorkflowPort();
    const addr = server.address() as AddressInfo;

    expect(port).toBe(addr.port);
  });

  it('should identify workflow server among multiple ports', async () => {
    // Non-workflow server (returns 404 for all requests)
    const nonWorkflowServer = http.createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });

    // Workflow server (returns 200 for health check endpoint)
    const workflowServer = http.createServer((req, res) => {
      if (req.url?.includes('__health')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Workflow SDK endpoint is healthy');
      } else if (req.url?.startsWith('/.well-known/workflow/v1/')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing required headers' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    servers.push(nonWorkflowServer, workflowServer);

    await new Promise<void>((resolve) => nonWorkflowServer.listen(0, resolve));
    await new Promise<void>((resolve) => workflowServer.listen(0, resolve));

    const port = await getWorkflowPort();
    const workflowAddr = workflowServer.address() as AddressInfo;

    expect(port).toBe(workflowAddr.port);
  });

  it('should fall back to first port when probing fails', async () => {
    // Two non-workflow servers (both return 404)
    const server1 = http.createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    const server2 = http.createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });

    servers.push(server1, server2);
    await new Promise<void>((resolve) => server1.listen(0, resolve));
    await new Promise<void>((resolve) => server2.listen(0, resolve));

    const port = await getWorkflowPort();
    const addr1 = server1.address() as AddressInfo;

    // Should fall back to first port
    expect(port).toBe(addr1.port);
  });

  it('should respect custom timeout', async () => {
    // Slow server that doesn't respond in time
    const slowServer = http.createServer(() => {
      // Never respond
    });
    // Fast workflow server (returns 200 for health check)
    const fastServer = http.createServer((req, res) => {
      if (req.url?.includes('__health')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Workflow SDK endpoint is healthy');
      } else if (req.url?.startsWith('/.well-known/workflow/v1/')) {
        res.writeHead(400);
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    servers.push(slowServer, fastServer);
    await new Promise<void>((resolve) => slowServer.listen(0, resolve));
    await new Promise<void>((resolve) => fastServer.listen(0, resolve));

    // Longer than the 500ms default, so the slow probe outlasting the default
    // shows the custom timeout applies; and long enough that the fast
    // server's probe (this process's first fetch) answers within it on a
    // loaded Windows runner. A probe that times out counts as no workflow
    // server, which would fall back to the first port.
    const timeout = 1_500;
    const start = Date.now();
    const port = await getWorkflowPort({ timeout });
    const elapsed = Date.now() - start;

    const fastAddr = fastServer.address() as AddressInfo;
    expect(port).toBe(fastAddr.port);
    // The probes run in parallel, so the never-answering server holds the
    // call for its timeout and no longer.
    expect(elapsed).toBeGreaterThanOrEqual(timeout - 50);
    // Windows enumerates ports through netstat before applying the probe timeout.
    expect(elapsed).toBeLessThan(timeout + 5000);
  });

  it('should handle concurrent getWorkflowPort calls', async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.includes('__health')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Workflow SDK endpoint is healthy');
      } else if (req.url?.startsWith('/.well-known/workflow/v1/')) {
        res.writeHead(400);
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));

    const addr = server.address() as AddressInfo;

    // Call getWorkflowPort concurrently 5 times
    const results = await Promise.all(
      Array(5)
        .fill(0)
        .map(() => getWorkflowPort())
    );

    // All should return the same port
    results.forEach((port) => {
      expect(port).toBe(addr.port);
    });
  });

  it('should find a workflow server on localhost next to an IPv4 listener', async () => {
    // For example a debugger on 127.0.0.1 and a Vite dev server on its
    // default `localhost` host, which resolves to ::1 on Windows.
    const ipv4Server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const workflowServer = http.createServer((req, res) => {
      if (req.url?.includes('__health')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Workflow SDK endpoint is healthy');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(ipv4Server, workflowServer);

    await new Promise<void>((resolve) =>
      ipv4Server.listen(0, '127.0.0.1', resolve)
    );
    await new Promise<void>((resolve) =>
      workflowServer.listen(0, 'localhost', resolve)
    );

    const port = await getWorkflowPort();
    const workflowAddr = workflowServer.address() as AddressInfo;

    expect(port).toBe(workflowAddr.port);
  });
});

describe('detectWorkflowPort', () => {
  let servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      })
    );
    servers = [];
    resetWorkflowPortWarningForTesting();
    vi.restoreAllMocks();
  });

  /** Listens on a free port; answers the health probe only when `healthy`. */
  async function listen(healthy: boolean): Promise<number> {
    const server = http.createServer((req, res) => {
      res.writeHead(healthy && req.url?.includes('__health') ? 200 : 404);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    return (server.address() as AddressInfo).port;
  }

  const fallbackWarnings = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.filter((args) =>
      String(args[0]).includes('none answered the workflow health check')
    );

  it('reports no port when none listens', async () => {
    expect(await detectWorkflowPort()).toEqual({
      port: undefined,
      confirmed: false,
    });
  });

  it('returns the only port unconfirmed without probing it by default', async () => {
    const probed: string[] = [];
    const server = http.createServer((req, res) => {
      probed.push(req.url ?? '');
      res.writeHead(200);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    expect(await detectWorkflowPort()).toEqual({ port, confirmed: false });
    expect(probed).toEqual([]);
  });

  it('confirms the only port when asked to probe it and it answers', async () => {
    const port = await listen(true);

    expect(await detectWorkflowPort({ probeSinglePort: true })).toEqual({
      port,
      confirmed: true,
    });
  });

  it('leaves a probed single port that does not answer unconfirmed, without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const port = await listen(false);

    expect(await detectWorkflowPort({ probeSinglePort: true })).toEqual({
      port,
      confirmed: false,
    });
    expect(fallbackWarnings(warn)).toHaveLength(0);
  });

  it('confirms the port that answers among several, without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await listen(false);
    const workflowPort = await listen(true);

    expect(await detectWorkflowPort()).toEqual({
      port: workflowPort,
      confirmed: true,
    });
    expect(fallbackWarnings(warn)).toHaveLength(0);
  });

  it('falls back to the first port unconfirmed and warns once, naming the ports', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await listen(false);
    const second = await listen(false);

    expect(await detectWorkflowPort()).toEqual({
      port: first,
      confirmed: false,
    });
    expect(fallbackWarnings(warn)).toHaveLength(1);
    const message = String(fallbackWarnings(warn)[0][0]);
    expect(message).toContain(`${first} (HTTP 404)`);
    expect(message).toContain(`${second} (HTTP 404)`);
    // PORT fixes webhook URLs too; the base URL only reaches the queue.
    expect(message).toMatch(/PORT[^.]*webhook URLs/);
    expect(message).toMatch(/WORKFLOW_LOCAL_BASE_URL[^.]*only[^.]*queue/);

    // Once per process: the queue resolves the port on every delivery.
    expect(await getWorkflowPort()).toBe(first);
    expect(fallbackWarnings(warn)).toHaveLength(1);
  });

  it('does not warn when a port did not answer in time, as an app compiling its route on the first request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await listen(false);
    const compiling = http.createServer(() => {
      // Answers after the probe's timeout, like a dev server compiling the
      // flow route on its first request.
    });
    servers.push(compiling);
    await new Promise<void>((resolve) => compiling.listen(0, resolve));

    expect(await detectWorkflowPort({ timeout: 100 })).toEqual({
      port: first,
      confirmed: false,
    });
    expect(fallbackWarnings(warn)).toHaveLength(0);
  });
});

describe('parseWindowsNetstatPortsForPid', () => {
  it('only returns listening ports owned by the requested PID', () => {
    const ports = parseWindowsNetstatPortsForPid(
      [
        '  Proto  Local Address          Foreign Address        State           PID',
        '  TCP    0.0.0.0:22             0.0.0.0:0              LISTENING       4',
        '  TCP    127.0.0.1:55812        0.0.0.0:0              LISTENING       4',
        '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       55812',
        '  TCP    [::1]:3001             [::]:0                 LISTENING       55812',
        '  TCP    127.0.0.1:3002         0.0.0.0:0              ESTABLISHED     55812',
      ].join('\n'),
      55812
    );

    expect(ports).toEqual([3000, 3001]);
  });

  it('reports a dual-stack listener once', () => {
    // Rows in `netstat -ano` format (without `-p tcp`): a server on `::`
    // gets an IPv4 and an IPv6 row, a server on `::1` only one.
    const ports = parseWindowsNetstatPortsForPid(
      [
        '  TCP    0.0.0.0:56875          0.0.0.0:0              LISTENING       12140',
        '  TCP    [::]:56875             [::]:0                 LISTENING       12140',
        '  TCP    [::1]:56871            [::]:0                 LISTENING       12140',
      ].join('\r\n'),
      12140
    );

    expect(ports).toEqual([56875, 56871]);
  });
});
