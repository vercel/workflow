import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLoopbackTarget,
  LOOPBACK_WAIT_WARNING_MS,
  type LoopbackTarget,
  resolveExecutionBaseUrl,
  waitForLoopbackTarget,
} from './loopback-target.js';

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to listen on a loopback port');
  }
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
}

/** A loopback port nothing listens on. */
async function getClosedLoopbackPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

function targetFor(url: string): LoopbackTarget {
  const target = getLoopbackTarget({ url, source: 'WORKFLOW_LOCAL_BASE_URL' });
  if (!target) throw new Error(`${url} is not a loopback target`);
  return target;
}

describe('loopback target', () => {
  const servers: Server[] = [];
  const controllers: AbortController[] = [];
  let warn: ReturnType<typeof vi.spyOn>;
  let info: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    info = vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(async () => {
    for (const controller of controllers.splice(0)) controller.abort();
    await Promise.all(servers.splice(0).map(close));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function newController(): AbortController {
    const controller = new AbortController();
    controllers.push(controller);
    return controller;
  }

  it('names where the base URL came from', async () => {
    vi.stubEnv('WORKFLOW_LOCAL_BASE_URL', 'http://localhost:4100');
    await expect(resolveExecutionBaseUrl(4200)).resolves.toEqual({
      url: 'http://localhost:4100',
      source: 'WORKFLOW_LOCAL_BASE_URL',
    });

    vi.stubEnv('WORKFLOW_LOCAL_BASE_URL', '');
    await expect(resolveExecutionBaseUrl(4200)).resolves.toMatchObject({
      source: 'PORT',
    });
  });

  it('keeps no userinfo from the base URL', () => {
    const target = targetFor('http://user:hunter2@localhost:4100/app');
    expect(target).toEqual({
      hostname: 'localhost',
      hosts: ['127.0.0.1', '::1'],
      port: 4100,
      source: 'WORKFLOW_LOCAL_BASE_URL',
    });
    expect(JSON.stringify(target)).not.toContain('hunter2');
  });

  it('logs nothing when the target accepts connections straight away', async () => {
    const server = createServer();
    servers.push(server);
    const port = await listen(server);

    await expect(
      waitForLoopbackTarget(targetFor(`http://127.0.0.1:${port}`), {
        signal: newController().signal,
        // Even a wait past the threshold logs nothing if the first probe
        // connects.
        startedAt: Date.now() - LOOPBACK_WAIT_WARNING_MS,
      })
    ).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('does not warn before the threshold', async () => {
    const port = await getClosedLoopbackPort();
    const controller = newController();
    const waiting = waitForLoopbackTarget(
      targetFor(`http://localhost:${port}`),
      { signal: controller.signal, startedAt: Date.now() }
    );

    // Several polls, all well inside the threshold.
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    await expect(waiting).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('warns once on a closed port, then says when it connects', async () => {
    const port = await getClosedLoopbackPort();
    const controller = newController();
    const waiting = waitForLoopbackTarget(
      targetFor(`http://user:hunter2@localhost:${port}`),
      {
        signal: controller.signal,
        startedAt: Date.now() - LOOPBACK_WAIT_WARNING_MS,
      }
    );

    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    const [message] = warn.mock.calls[0] as [string];
    expect(message).toContain(`localhost:${port}`);
    expect(message).toContain('WORKFLOW_LOCAL_BASE_URL');
    expect(message).toContain('127.0.0.1 or ::1');
    expect(message).toContain('Workers will not start');
    expect(message).not.toContain('hunter2');

    // More polls fail without another warning.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();

    const server = createServer();
    servers.push(server);
    await listen(server, port);

    await expect(waiting).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]?.[0]).toContain(`localhost:${port}`);
  });

  it('stops without logging when aborted', async () => {
    const port = await getClosedLoopbackPort();
    const controller = newController();
    controller.abort();

    await expect(
      waitForLoopbackTarget(targetFor(`http://localhost:${port}`), {
        signal: controller.signal,
        startedAt: Date.now() - LOOPBACK_WAIT_WARNING_MS,
      })
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
