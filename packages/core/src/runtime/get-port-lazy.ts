/**
 * Lazy loader for the port detection in `@workflow/utils/get-port` that
 * prevents bundlers (Turbopack, esbuild) from statically tracing it and its filesystem
 * operations (readdir, readFile, readlink) into the flow route bundle.
 *
 * Uses createRequire with a dynamically constructed specifier so the
 * dependency is invisible to bundler static analysis.
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createWorkflowHealthEndpoint, globalSingleton } from '@workflow/utils';
import { runtimeLogger } from '../logger.js';

/**
 * What a port resolver answers: a detection result, or a bare port from an
 * older `@workflow/utils` copy (or a test), which is taken as confirmed.
 */
type PortResolution =
  | number
  | undefined
  | { port: number | undefined; confirmed: boolean };

type PortResolver = () => Promise<PortResolution>;

// The state lives on `globalThis` (see `globalSingleton`) rather than at module
// scope. The resolved port is a fact about the process, not about one copy of
// this module, and per-copy caches would each pay the ~60ms `lsof` discovery
// and could each pin their own answer.
const portState = globalSingleton('@workflow/core//devServerPort', 2, () => ({
  getPort: undefined as PortResolver | undefined,
  // A port that answered the workflow health probe, pinned for the process.
  cachedPort: undefined as number | undefined,
  inFlight: undefined as Promise<number | undefined> | undefined,
  // Until this time (ms since epoch), discovery is known to find no port.
  noPortUntil: undefined as number | undefined,
  // A port that did not answer the probe, used until a later discovery finds
  // one that does. Rediscovered in the background after `fallbackUntil`.
  fallbackPort: undefined as number | undefined,
  fallbackUntil: undefined as number | undefined,
  // How long `fallbackPort` was last kept for. Doubles while rediscovery keeps
  // returning the same unconfirmed port (see `UNCONFIRMED_PORT_MAX_TTL_MS`).
  fallbackTtlMs: undefined as number | undefined,
}));

// How long a "no port" answer is reused before the OS is asked again. Long
// enough that a process without a listening port (a separate worker) does not
// query the OS on every step, short enough that a server that starts
// listening later is still found.
export const NO_PORT_TTL_MS = 5_000;

// How long an unconfirmed port (one that did not answer the health probe) is
// reused before discovery runs again. Rediscovery happens in the background,
// so the call that triggers it does not wait for `lsof` and the probes.
export const UNCONFIRMED_PORT_TTL_MS = 5_000;

// The longest an unconfirmed port is reused. Each rediscovery that returns
// the same unconfirmed port doubles its TTL, starting at
// `UNCONFIRMED_PORT_TTL_MS`, up to this cap. A port that never confirms (an
// HTTPS dev server, a server bound to one non-loopback interface, a health
// check that does not answer 200) would otherwise be looked up every
// `UNCONFIRMED_PORT_TTL_MS` for the life of the process, and each lookup
// spawns `lsof` (macOS) or `netstat` (Windows). The TTL resets when the
// answer changes.
export const UNCONFIRMED_PORT_MAX_TTL_MS = 60_000;

// Per-process cache of the resolved port. The workflow server listens on a
// stable port for the lifetime of the process, but discovery queries the OS
// for the process's listening sockets. On macOS that shells out to `lsof`
// (~60ms), which the runtime would otherwise pay on EVERY workflow replay or
// step invocation. `portState.inFlight` dedupes concurrent calls so discovery
// never runs more than once at a time.
//
// Only a port that answered the workflow health probe is pinned for the
// lifetime of the process. The process can listen on more than one port (a
// devtools event bus, an inspector, a second server), and the first listening
// port is not necessarily the one serving the workflow routes; pinning it
// would point webhook and workflow URLs at the wrong server until a restart.
// When no port answers (the routes are not ready yet, or never answer), the
// first port is used for `UNCONFIRMED_PORT_TTL_MS` and then rediscovered,
// backing off to `UNCONFIRMED_PORT_MAX_TTL_MS` while the answer stays the same.

export async function getPortLazy(): Promise<number | undefined> {
  // Fast path: already confirmed a port for this process.
  if (portState.cachedPort !== undefined) {
    return portState.cachedPort;
  }
  // A discovery is already running: answer with the unconfirmed port while it
  // refreshes, or share it rather than starting a second.
  if (portState.inFlight) {
    return portState.fallbackPort ?? portState.inFlight;
  }

  // An explicit `PORT` wins over detection, matching the order the local
  // world uses to address its own queue requests. It also skips the OS query.
  const envPort = parseEnvPort(process.env.PORT);
  if (envPort !== undefined) {
    return envPort;
  }

  const now = Date.now();
  if (portState.noPortUntil !== undefined && now < portState.noPortUntil) {
    return undefined;
  }
  if (
    portState.fallbackPort !== undefined &&
    portState.fallbackUntil !== undefined &&
    now < portState.fallbackUntil
  ) {
    return portState.fallbackPort;
  }

  if (!portState.getPort) {
    portState.getPort = loadGetPort();
  }

  // `portState.getPort` is always assigned by the block above; the fallback keeps the
  // type non-nullable without a non-null assertion.
  const resolver = portState.getPort ?? (async () => undefined);
  const inFlight = resolver()
    .then((resolution) => {
      const { port, confirmed } = normalizeResolution(resolution);
      if (port === undefined) {
        // Keep `undefined` (e.g. the server is not listening yet on the first
        // replay) only for `NO_PORT_TTL_MS`, so a later call retries.
        clearFallback();
        portState.noPortUntil = Date.now() + NO_PORT_TTL_MS;
      } else if (confirmed) {
        portState.cachedPort = port;
        clearFallback();
      } else {
        const ttlMs =
          port === portState.fallbackPort &&
          portState.fallbackTtlMs !== undefined
            ? Math.min(portState.fallbackTtlMs * 2, UNCONFIRMED_PORT_MAX_TTL_MS)
            : UNCONFIRMED_PORT_TTL_MS;
        portState.fallbackPort = port;
        portState.fallbackTtlMs = ttlMs;
        portState.fallbackUntil = Date.now() + ttlMs;
      }
      return port;
    })
    .finally(() => {
      portState.inFlight = undefined;
    });
  portState.inFlight = inFlight;

  // A refresh of an unconfirmed port runs in the background: the caller gets
  // the port it got before, and the next call sees the refreshed answer.
  if (portState.fallbackPort !== undefined) {
    inFlight.catch(() => {});
    return portState.fallbackPort;
  }
  return inFlight;
}

function clearFallback(): void {
  portState.fallbackPort = undefined;
  portState.fallbackUntil = undefined;
  portState.fallbackTtlMs = undefined;
}

function normalizeResolution(resolution: PortResolution): {
  port: number | undefined;
  confirmed: boolean;
} {
  if (typeof resolution === 'number') {
    return { port: resolution, confirmed: true };
  }
  if (resolution && typeof resolution.port === 'number') {
    return { port: resolution.port, confirmed: resolution.confirmed === true };
  }
  return { port: undefined, confirmed: false };
}

function parseEnvPort(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const port = Number(value);
  return port > 0 && port <= 65535 ? port : undefined;
}

/**
 * Loads the port resolver from `@workflow/utils/get-port`: `detectWorkflowPort`,
 * which probes the listening ports for the workflow health endpoint, or
 * `getPort` from an older copy that predates it.
 *
 * The specifier is resolved from a chain of bases rather than only from
 * `process.cwd()`. Under a strict `node_modules` layout (pnpm without
 * hoisting) the app usually depends on `workflow` but not on
 * `@workflow/utils`, so a cwd-based lookup fails. `workflow` and
 * `@workflow/core` both depend on `@workflow/utils`, so resolving relative to
 * either package finds it. `import.meta.url` is not used as a base because it
 * is unavailable in CJS re-bundled outputs.
 */
function loadGetPort(): PortResolver {
  // Construct specifiers at runtime to defeat bundler static analysis.
  const spec = ['@workflow/utils', 'get-port'].join('/');
  const errors: string[] = [];
  const record = (error: unknown) =>
    errors.push(error instanceof Error ? error.message : String(error));

  let req: NodeJS.Require;
  try {
    req = createRequire(pathToFileURL(`${process.cwd()}/package.json`).href);
  } catch (error) {
    record(error);
    return failedGetPort(errors);
  }
  // Each hop resolves the next package relative to the last base that
  // resolved: cwd -> `workflow` -> `@workflow/core`. A hop that does not
  // resolve is skipped, so an app depending on `@workflow/core` alone is
  // still covered.
  const hops = ['workflow', ['@workflow', 'core'].join('/')];
  for (let i = 0; ; i++) {
    try {
      const mod = req(spec);
      if (typeof mod?.detectWorkflowPort === 'function') {
        const detect = mod.detectWorkflowPort;
        // The health endpoint is built per call: it carries the app's base
        // path, which the runtime may set after this loader first runs. The
        // only listening port is probed too, since a confirmed port is pinned
        // for the life of the process.
        return () =>
          detect({
            endpoint: createWorkflowHealthEndpoint(),
            probeSinglePort: true,
          });
      }
      if (typeof mod?.getPort === 'function') {
        return mod.getPort;
      }
      record(`${spec} has no detectWorkflowPort or getPort export`);
    } catch (error) {
      record(error);
    }
    let advanced = false;
    while (!advanced && i < hops.length) {
      try {
        req = createRequire(req.resolve(hops[i]));
        advanced = true;
      } catch (error) {
        record(error);
        i++;
      }
    }
    if (!advanced) return failedGetPort(errors);
  }
}

// Prints once per process: the failed loader is cached in `portState.getPort`,
// so later calls never reach it again. Only non-Vercel deployments resolve the
// port (on Vercel the URL comes from `VERCEL_URL`), so this never prints there.
function failedGetPort(errors: string[]): PortResolver {
  runtimeLogger.warn(
    'Could not detect the port this server listens on, so webhook and workflow URLs fall back to port 3000. Set the PORT environment variable to the port your server listens on.',
    { errors }
  );
  return async () => undefined;
}

/**
 * Resets the per-process port cache. Intended for tests; not used on the hot
 * path. Callers must let any in-flight lookup settle (await the pending
 * `getPortLazy()` call) before resetting: clearing `portState.inFlight` here does not
 * cancel an already-scheduled resolution, so a late `.then` could otherwise
 * repopulate `portState.cachedPort` after the reset and bleed into the next test.
 */
export function resetPortCacheForTesting(): void {
  portState.getPort = undefined;
  portState.cachedPort = undefined;
  portState.inFlight = undefined;
  portState.noPortUntil = undefined;
  clearFallback();
}

/**
 * Installs a fake port resolver and clears the cache. Test-only seam: the real
 * resolver is loaded via `createRequire` with a runtime-built specifier (to
 * hide it from bundlers), which also defeats module mocking, so injection is
 * the only deterministic way to exercise the caching contract.
 */
export function setPortResolverForTesting(fn: PortResolver): void {
  portState.getPort = fn;
  portState.cachedPort = undefined;
  portState.inFlight = undefined;
  portState.noPortUntil = undefined;
  clearFallback();
}
