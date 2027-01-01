import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createWorkflowBaseUrl,
  createWorkflowHealthEndpoint,
} from '@workflow/utils';
import { getWorkflowPort } from '@workflow/utils/get-port';

/**
 * How long the queue waits for its loopback target to accept connections
 * before it warns that workers have not started.
 */
export const LOOPBACK_WAIT_WARNING_MS = 5_000;

const LOOPBACK_POLL_INTERVAL_MS = 50;
const LOOPBACK_CONNECT_TIMEOUT_MS = 200;

/** Where the queue's execution base URL came from, as a log names it. */
export type ExecutionBaseUrlSource =
  | 'WORKFLOW_LOCAL_BASE_URL'
  | 'PORT'
  | 'port detection';

export type ExecutionBaseUrl = { url: string; source: ExecutionBaseUrlSource };

/**
 * The base URL workers deliver to: `WORKFLOW_LOCAL_BASE_URL`, then `PORT`
 * (as read when the queue was created, then as read now), then the port that
 * answers the workflow health check.
 */
export async function resolveExecutionBaseUrl(
  port: number | undefined
): Promise<ExecutionBaseUrl | undefined> {
  if (process.env.WORKFLOW_LOCAL_BASE_URL) {
    return {
      url: process.env.WORKFLOW_LOCAL_BASE_URL,
      source: 'WORKFLOW_LOCAL_BASE_URL',
    };
  }

  if (typeof port === 'number') {
    return {
      url: createWorkflowBaseUrl(`http://localhost:${port}`),
      source: 'PORT',
    };
  }

  if (process.env.PORT) {
    return {
      url: createWorkflowBaseUrl(`http://localhost:${process.env.PORT}`),
      source: 'PORT',
    };
  }

  const detectedPort = await getWorkflowPort({
    endpoint: createWorkflowHealthEndpoint(),
  });
  if (typeof detectedPort === 'number') {
    return {
      url: createWorkflowBaseUrl(`http://localhost:${detectedPort}`),
      source: 'port detection',
    };
  }

  return undefined;
}

/**
 * A loopback address the queue holds its runner back for. It keeps only the
 * URL's hostname and port, never its userinfo, so it is safe to log.
 */
export type LoopbackTarget = {
  /** The base URL's hostname, as the operator wrote it. */
  hostname: string;
  /** The addresses probed for it. */
  hosts: string[];
  port: number;
  source: ExecutionBaseUrlSource;
};

function getLoopbackHosts(hostname: string): string[] {
  if (hostname === 'localhost') {
    return ['127.0.0.1', '::1'];
  }
  if (hostname === '[::1]') {
    return ['::1'];
  }
  return hostname === '127.0.0.1' || hostname === '::1' ? [hostname] : [];
}

/** The loopback target of a base URL, or `undefined` for any other host. */
export function getLoopbackTarget(
  baseUrl: ExecutionBaseUrl | undefined
): LoopbackTarget | undefined {
  if (!baseUrl) {
    return undefined;
  }

  const url = new URL(baseUrl.url);
  const hosts = getLoopbackHosts(url.hostname);
  if (hosts.length === 0) {
    return undefined;
  }

  return {
    hostname: url.hostname,
    hosts,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    source: baseUrl.source,
  };
}

export async function canConnectToLoopbackTarget(
  target: LoopbackTarget
): Promise<boolean> {
  for (const host of target.hosts) {
    const reachable = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port: target.port });
      socket.unref();
      const finish = (isReachable: boolean) => {
        socket.destroy();
        resolve(isReachable);
      };

      socket.setTimeout(LOOPBACK_CONNECT_TIMEOUT_MS, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });

    if (reachable) {
      return true;
    }
  }

  return false;
}

function describeTarget(target: LoopbackTarget): string {
  return `${target.hostname}:${target.port}`;
}

/**
 * Polls `target` until it accepts a connection (`true`) or `signal` aborts
 * (`false`). Once the wait since `startedAt` passes
 * {@link LOOPBACK_WAIT_WARNING_MS}, it warns once that workers are held back,
 * and if the target connects after that, says so once.
 */
export async function waitForLoopbackTarget(
  target: LoopbackTarget,
  { signal, startedAt }: { signal: AbortSignal; startedAt: number }
): Promise<boolean> {
  let warned = false;
  while (!signal.aborted) {
    if (await canConnectToLoopbackTarget(target)) {
      if (warned && !signal.aborted) {
        const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        console.info(
          `[world-postgres] ${describeTarget(target)} accepted a connection after ${seconds}s; starting workers.`
        );
      }
      return !signal.aborted;
    }

    if (
      !warned &&
      !signal.aborted &&
      Date.now() - startedAt >= LOOPBACK_WAIT_WARNING_MS
    ) {
      warned = true;
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      console.warn(
        `[world-postgres] Waiting for ${describeTarget(target)} (from ${target.source}) to accept connections; ` +
          `nothing has answered on ${target.hosts.join(' or ')} for ${seconds}s. ` +
          'Workers will not start, and no job will run, until it does. ' +
          "If the app listens on another port, set WORKFLOW_LOCAL_BASE_URL to the app's base URL."
      );
    }

    await sleep(LOOPBACK_POLL_INTERVAL_MS, undefined, { ref: false });
  }
  return false;
}
