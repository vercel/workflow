import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { debugLog } from './debug-log.js';
import { parseWindowsNetstatPortsForPid } from './get-port-internals.js';
import { globalSingleton } from './global-singleton.js';
import { WORKFLOW_ROUTE_BASE } from './workflow-routes.js';

const execFileAsync = promisify(execFile);

/**
 * Parses a port string and returns it if valid (0-65535), otherwise undefined.
 */
function parsePort(value: string, radix = 10): number | undefined {
  const port = parseInt(value, radix);
  if (!Number.isNaN(port) && port >= 0 && port <= 65535) {
    return port;
  }
  return undefined;
}

// NOTE: We build /proc paths dynamically to prevent @vercel/nft from tracing them.
// NFT's static analysis tries to bundle any file path literal it finds (e.g., '/proc/net/tcp').
// Since /proc is a virtual Linux filesystem, this causes build failures in @sveltejs/adapter-vercel.
const join = (arr: string[], sep: string) => arr.join(sep);
const PROC_ROOT = join(['', 'proc'], '/');

/**
 * Gets ALL listening ports for the current process on Linux by reading /proc filesystem.
 * Returns ports in order of file descriptor (deterministic ordering).
 */
async function getLinuxPorts(pid: number): Promise<number[]> {
  const listenState = '0A'; // TCP LISTEN state in /proc/net/tcp
  const tcpFiles = [`${PROC_ROOT}/net/tcp`, `${PROC_ROOT}/net/tcp6`] as const;

  // Step 1: Get socket inodes from /proc/<pid>/fd/ in order
  // We preserve order to maintain deterministic behavior
  // Use both array (for order) and Set (for O(1) lookup)
  const socketInodes: string[] = [];
  const socketInodesSet = new Set<string>();
  const fdPath = `${PROC_ROOT}/${pid}/fd`;

  try {
    const fds = await readdir(fdPath);
    // Sort FDs numerically to ensure deterministic order (FDs are always numeric strings)
    const sortedFds = fds.sort((a, b) => {
      const numA = Number.parseInt(a, 10);
      const numB = Number.parseInt(b, 10);
      return numA - numB;
    });

    const results = await Promise.allSettled(
      sortedFds.map(async (fd) => {
        const link = await readlink(`${fdPath}/${fd}`);
        // Socket links look like: socket:[12345]
        const match = link.match(/^socket:\[(\d+)\]$/);
        return match?.[1] ?? null;
      })
    );

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) {
        socketInodes.push(result.value);
        socketInodesSet.add(result.value);
      }
    }
  } catch {
    // Process might not exist or no permission
    return [];
  }

  if (socketInodes.length === 0) {
    return [];
  }

  // Step 2: Read /proc/net/tcp and /proc/net/tcp6 to find listening sockets
  // Format: sl local_address rem_address st ... inode
  // local_address is hex IP:port, st=0A means LISTEN
  const inodeToPort = new Map<string, number>();

  for (const tcpFile of tcpFiles) {
    try {
      // Not a file of the app: without the ignore comment, every Turbopack
      // build warns that this dynamic path traces the whole project.
      const content = await readFile(
        /* turbopackIgnore: true */ tcpFile,
        'utf8'
      );
      const lines = content.split('\n').slice(1); // Skip header

      for (const line of lines) {
        if (!line.trim()) continue; // Skip empty lines

        const parts = line.trim().split(/\s+/);
        if (parts.length < 10) continue;

        const localAddr = parts[1]; // e.g., "00000000:0BB8" (0.0.0.0:3000)
        const state = parts[3]; // "0A" = LISTEN
        const inode = parts[9];

        if (!localAddr || state !== listenState || !inode) continue;
        if (!socketInodesSet.has(inode)) continue;

        // Extract port from hex format (e.g., "0BB8" -> 3000)
        const colonIndex = localAddr.indexOf(':');
        if (colonIndex === -1) continue;

        const portHex = localAddr.slice(colonIndex + 1);
        if (!portHex) continue;

        const port = parsePort(portHex, 16);
        if (port !== undefined) {
          inodeToPort.set(inode, port);
        }
      }
    } catch {}
  }

  // Return all ports in socket inode order (deterministic)
  const ports: number[] = [];
  for (const inode of socketInodes) {
    const port = inodeToPort.get(inode);
    if (port !== undefined) {
      ports.push(port);
    }
  }

  return ports;
}

/**
 * Gets ALL listening ports for the current process on macOS using lsof.
 * Returns ports in the order they appear in lsof output.
 */
async function getDarwinPorts(pid: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('lsof', [
      '-a',
      '-i',
      '-P',
      '-n',
      '-p',
      pid.toString(),
    ]);

    const ports: number[] = [];
    const lines = stdout.split('\n');

    for (const line of lines) {
      if (line.includes('LISTEN')) {
        // Column 9 (0-indexed: 8) contains the address like "*:3000" or "127.0.0.1:3000"
        const parts = line.trim().split(/\s+/);
        const addr = parts[8];
        if (addr) {
          const colonIndex = addr.lastIndexOf(':');
          if (colonIndex !== -1) {
            const port = parsePort(addr.slice(colonIndex + 1));
            if (port !== undefined) {
              ports.push(port);
            }
          }
        }
      }
    }

    return ports;
  } catch {
    return [];
  }
}

/**
 * Gets ALL listening ports for the current process on Windows using netstat.
 * Returns ports in the order they appear in netstat output.
 */
async function getWindowsPorts(pid: number): Promise<number[]> {
  try {
    // No `-p tcp`: on Windows it lists IPv4 sockets only, which hides servers
    // bound to `::1` (Vite's default `localhost` host resolves there).
    const { stdout } = await execFileAsync('cmd', [
      '/c',
      'netstat -ano | findstr LISTENING',
    ]);

    return parseWindowsNetstatPortsForPid(stdout, pid);
  } catch {
    return [];
  }
}

/**
 * Gets all listening ports for the current process.
 * @returns Array of port numbers the process is listening on, in deterministic order.
 */
export async function getAllPorts(): Promise<number[]> {
  const { pid, platform } = process;

  try {
    switch (platform) {
      case 'linux':
        return await getLinuxPorts(pid);
      case 'darwin':
        return await getDarwinPorts(pid);
      case 'win32':
        return await getWindowsPorts(pid);
      default:
        return [];
    }
  } catch (error) {
    // `DEBUG`, not `NODE_ENV`: development is exactly when port detection runs
    // (the local world resolves the dev server's port on every start), so
    // gating on it made the diagnostic unconditional for the only audience
    // that reaches this code. Detection failing is recoverable — the caller
    // falls through to its own resolution — so it is a debug line, not a warn.
    debugLog('[getAllPorts] Detection failed:', error);
    return [];
  }
}

/**
 * Gets the port number that the process is listening on.
 * @returns The port number that the process is listening on, or undefined if the process is not listening on any port.
 */
export async function getPort(): Promise<number | undefined> {
  const ports = await getAllPorts();
  return ports[0];
}

// Configuration for HTTP probing
const PROBE_TIMEOUT_MS = 500;
const PROBE_ENDPOINT = `${WORKFLOW_ROUTE_BASE}/flow?__health`;

export interface ProbeOptions {
  endpoint?: string;
  timeout?: number;
}

/**
 * Probes a port to check if it's serving the workflow HTTP server.
 * Uses HEAD request to minimize overhead.
 *
 * @returns the HTTP status the health check endpoint answered with (200 for
 * the workflow server), or undefined when no answer came: a timeout, a refused
 * connection or another network error.
 */
async function probePort(
  port: number,
  options: ProbeOptions = {}
): Promise<number | undefined> {
  const { endpoint = PROBE_ENDPOINT, timeout = PROBE_TIMEOUT_MS } = options;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(`http://localhost:${port}${endpoint}`, {
      method: 'HEAD',
      signal: controller.signal,
    });
    return response.status;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface WorkflowPortDetection {
  /** The port to address, or undefined when the process listens on none. */
  port: number | undefined;
  /**
   * Whether `port` answered the workflow health probe. `false` for a fallback
   * (no listening port answered) and, unless `probeSinglePort` is set, for
   * the only listening port, which is returned without a probe.
   */
  confirmed: boolean;
}

export interface DetectWorkflowPortOptions extends ProbeOptions {
  /**
   * Probe the port even when it is the only one the process listens on. Off
   * by default: with one port there is nothing else to pick, so a probe only
   * tells a caller that keeps the answer whether to trust it.
   */
  probeSinglePort?: boolean;
}

// Process-wide (see `globalSingleton`) so the fallback warning prints once per
// process, not once per bundled copy of this module.
const fallbackState = globalSingleton(
  '@workflow/utils//workflowPortFallback',
  1,
  () => ({ warned: false })
);

/**
 * Finds the workflow server port among the process's listening ports and
 * reports whether it answered the health probe.
 *
 * With several listening ports, each is probed in parallel and the first that
 * answers 200 is returned (`confirmed: true`). When none does, the first port
 * is returned unconfirmed. If every port answered with another status, none
 * serves the workflow routes (a devtools listener, an inspector, a second
 * server), and a warning naming the ports prints once per process.
 *
 * @param options - Optional configuration for probing
 */
export async function detectWorkflowPort(
  options: DetectWorkflowPortOptions = {}
): Promise<WorkflowPortDetection> {
  const { probeSinglePort = false, ...probeOptions } = options;
  const ports = await getAllPorts();

  if (ports.length === 0) {
    return { port: undefined, confirmed: false };
  }

  if (ports.length === 1 && !probeSinglePort) {
    return { port: ports[0], confirmed: false };
  }

  // Probe all ports in parallel
  const probeResults = await Promise.all(
    ports.map(async (port) => ({
      port,
      status: await probePort(port, probeOptions),
    }))
  );

  // Return first port that responded as workflow server
  const workflowPort = probeResults.find((r) => r.status === 200);
  if (workflowPort) {
    return { port: workflowPort.port, confirmed: true };
  }

  // Warn only when every port answered, each with something other than the
  // health check's 200: then none of them serves the workflow routes. A port
  // that did not answer in time may be the app's, still compiling the route
  // on its first request as Vite's dev server does, which is an ordinary startup
  // race, so that case stays a debug line. If the fallback is wrong there,
  // the local queue's 404 log names the URL it called.
  const answered = probeResults.every((r) => r.status !== undefined);
  if (ports.length > 1 && answered && !fallbackState.warned) {
    fallbackState.warned = true;
    const seen = probeResults
      .map((r) => `${r.port} (HTTP ${r.status})`)
      .join(', ');
    console.warn(
      `[workflow] This process listens on ports ${seen}, and none answered the workflow health check (${probeOptions.endpoint ?? PROBE_ENDPOINT}) with 200, so workflow requests go to port ${ports[0]}. If that is not your app's port (queue deliveries fail with 404, or webhook URLs point elsewhere), set the PORT environment variable to it: PORT sets the port of both queue deliveries and webhook URLs. WORKFLOW_LOCAL_BASE_URL sets only where queue deliveries go.`
    );
  } else {
    debugLog(
      '[detectWorkflowPort] No port answered the health check, falling back to the first:',
      probeResults
    );
  }
  return { port: ports[0], confirmed: false };
}

/**
 * Gets the workflow server port by probing all listening ports.
 * This is more reliable than getPort() when other services (like Node.js inspector)
 * may also be listening on ports.
 *
 * The only listening port is returned without a probe, and when several ports
 * listen and none answers the probe the first is returned (see
 * {@link detectWorkflowPort}, which also says whether the port answered).
 *
 * @param options - Optional configuration for probing
 * @returns The port number of the workflow server, or undefined if not found
 */
export async function getWorkflowPort(
  options?: ProbeOptions
): Promise<number | undefined> {
  return (await detectWorkflowPort(options)).port;
}

/**
 * Lets the fallback warning of {@link detectWorkflowPort} print again.
 * Intended for tests.
 *
 * @internal
 */
export function resetWorkflowPortWarningForTesting(): void {
  fallbackState.warned = false;
}
