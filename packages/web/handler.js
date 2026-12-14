/**
 * Framework-agnostic, in-process entry point for @workflow/web.
 *
 * Unlike `server.js` (which starts a standalone HTTP server of its own), this
 * exports a single Web-standard fetch handler that another server can mount
 * under an arbitrary base path — e.g. `@workflow/nitro` mounting the dashboard
 * at `/_workflow` without spawning a second server/port.
 *
 *   import { createWorkflowWebHandler } from "@workflow/web/handler";
 *   const handler = await createWorkflowWebHandler({ basename: "/_workflow" });
 *   const response = await handler(request); // (request: Request) => Response
 *
 * The handler serves both the prebuilt static client assets (from `build/client`)
 * and the React Router SSR app. It reads the prebuilt `build/` as-is in every
 * mode (it never runs Vite), so consumers must have built @workflow/web first
 * (the published package ships `build/`).
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAuth } from './auth.js';
import { checkRequest, normalizeAllowedHosts } from './host-guard.js';
import { recordDashboard } from './registry.js';
import { createStaticHandler } from './static.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(__dirname, 'build');
const clientDir = path.join(buildDir, 'client');
const serverEntry = path.join(buildDir, 'server', 'index.js');

/** Normalize a mount path: `/` or empty -> "" (root); otherwise strip trailing slash. */
function normalizeBasename(basename) {
  if (!basename || basename === '/') return '';
  return basename.endsWith('/') ? basename.slice(0, -1) : basename;
}

// One handler per basename, lazily constructed and memoized so repeated
// requests reuse the same React Router handler and module import.
const handlerCache = new Map();

/**
 * @param {import('./handler.js').CreateWorkflowWebHandlerOptions} [options]
 *   `allowedHosts`: host names, besides `localhost`, `*.localhost` and IP
 *   literals, that requests may address the dashboard by (see `host-guard.js`).
 *   Defaults to `WORKFLOW_WEB_ALLOWED_HOSTS`; `true` or `"*"` disables the
 *   check. `auth` and `readOnly`: see `auth.js`; they default to the
 *   `WORKFLOW_WEB_AUTH*` variables and `WORKFLOW_WEB_READ_ONLY`.
 * @returns {Promise<(request: Request) => Promise<Response>>}
 */
export async function createWorkflowWebHandler(options = {}) {
  const basename = normalizeBasename(options.basename ?? '/');
  const allowedHosts = normalizeAllowedHosts(
    options.allowedHosts ?? process.env.WORKFLOW_WEB_ALLOWED_HOSTS
  );
  // Throws for an invalid configuration, so the host never serves the
  // dashboard with less protection than it was configured with.
  const auth = await createAuth({
    auth: options.auth,
    readOnly: options.readOnly,
    basename,
  });
  if (auth.config.mode !== 'local') {
    console.info(`[workflow-web] ${basename || '/'}: ${auth.describe}`);
  }
  if (options.world !== undefined) provideWorld(options.world);
  let promise = handlerCache.get(basename);
  if (!promise) {
    promise = buildHandler(basename).catch((err) => {
      handlerCache.delete(basename);
      throw err;
    });
    handlerCache.set(basename, promise);
  }
  const handler = await promise;
  // The host server owns the connection and usually listens on every
  // interface without validating `Host` itself, so the dashboard applies the
  // same guard and authentication as the standalone server. Both run before
  // the registry records the request's origin, so a rejected request never
  // advertises its host.
  return async (request) => {
    const rejection = checkRequest(request, allowedHosts);
    if (rejection) return rejection;
    const result = await auth.handle(request, { allowedHosts });
    if ('response' in result) return result.response;
    return handler(request, result.context);
  };
}

/**
 * Read by `getWorldFromEnv` in the server build
 * (`app/server/workflow-server-actions.server.ts`).
 */
const PROVIDED_WORLD_KEY = Symbol.for('@workflow/web//world');

/**
 * Register the World every dashboard in this process reads. The server build
 * keeps its data access in module scope, so there is one per process.
 *
 * @param {object | (() => object | Promise<object>)} world
 */
function provideWorld(world) {
  if (
    (typeof world !== 'object' && typeof world !== 'function') ||
    world === null
  ) {
    throw new TypeError(
      'createWorkflowWebHandler: `world` must be a World or a function returning one'
    );
  }
  const current = globalThis[PROVIDED_WORLD_KEY];
  if (current !== undefined && current !== world) {
    throw new Error(
      'createWorkflowWebHandler: a different `world` was already provided in this process; every dashboard in a process shares one World'
    );
  }
  globalThis[PROVIDED_WORLD_KEY] = world;
}

async function buildHandler(basename) {
  if (!existsSync(serverEntry) || !existsSync(clientDir)) {
    throw new Error(
      '@workflow/web has not been built (missing build/). ' +
        'Run `pnpm --filter @workflow/web build` before embedding the dashboard.'
    );
  }

  const mod = await import(pathToFileURL(serverEntry).href);
  if (typeof mod.createFetchHandler !== 'function') {
    throw new Error(
      '@workflow/web build does not export createFetchHandler; rebuild the package.'
    );
  }
  const ssr = mod.createFetchHandler(basename || '/');
  const serveStatic = createStaticHandler({
    dir: clientDir,
    basename,
    // The host owns the connection and may compress the response itself. Even
    // where it doesn't, this runs inside someone else's process — spending its
    // CPU and libuv threads on brotli for what is almost always a localhost
    // dev server is a bad trade. `server.js` leaves compression on, since it
    // can be self-hosted over a real network.
    compress: false,
  });

  return async (request, authContext) => {
    // Advertise this dashboard so the CLI can defer to it (best-effort, once).
    // Done on first request because that's when the public origin is known.
    try {
      const origin = new URL(request.url).origin;
      recordDashboard({
        url: origin + basename,
        basename,
        world:
          process.env.WORKFLOW_TARGET_WORLD ||
          (process.env.VERCEL_DEPLOYMENT_ID ? 'vercel' : 'local'),
      });
    } catch {
      // ignore — registration must never affect request handling
    }

    const staticResponse = await serveStatic(request);
    if (staticResponse) return staticResponse;
    return ssr(request, { auth: authContext });
  };
}
