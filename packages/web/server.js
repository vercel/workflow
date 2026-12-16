/**
 * Production server entry point for @workflow/web.
 *
 * Can be invoked directly for self-hosting:
 *   node server.js
 *
 * Or imported by the CLI for in-process serving:
 *   import { startServer } from "@workflow/web/server"
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from 'srvx';
import { createAuth } from './auth.js';
import { checkRequest, normalizeAllowedHosts } from './host-guard.js';
import { createStaticHandler } from './static.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(__dirname, 'build');
const clientDir = path.join(buildDir, 'client');
const serverEntry = path.join(buildDir, 'server', 'index.js');

/**
 * Normalize and check a mount path: `/` or empty -> "" (root); otherwise one
 * or more `/segment`s without a trailing slash.
 *
 * @param {string | undefined} basename
 * @returns {string}
 */
export function parseBasename(basename) {
  if (!basename || basename === '/') return '';
  const trimmed = basename.endsWith('/') ? basename.slice(0, -1) : basename;
  if (
    !/^(\/[A-Za-z0-9._~-]+)+$/.test(trimmed) ||
    trimmed.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(
      `The web UI's basename must be a path such as /workflows, got ${JSON.stringify(basename)}`
    );
  }
  return trimmed;
}

/**
 * Start the production HTTP server.
 *
 * @param {number} [port] - Port to listen on. Defaults to PORT env or 3000.
 * @param {object} [options]
 * @param {string | string[] | true} [options.allowedHosts] - Host names,
 *   besides `localhost`, `*.localhost` and IP literals, that requests may
 *   address the server by: an array, or a comma-separated string in the format
 *   of `WORKFLOW_WEB_ALLOWED_HOSTS`, which is the default. `.example.com`
 *   matches the domain and its subdomains; `true` or `"*"` disables the check.
 * @param {import('./auth-options.js').WorkflowWebAuth} [options.auth] -
 *   Authentication; see `auth.js`. Defaults to the `WORKFLOW_WEB_AUTH*`
 *   variables. An invalid configuration rejects, and the server never starts.
 * @param {boolean} [options.readOnly] - Refuse changes to runs and hooks.
 *   Defaults to `WORKFLOW_WEB_READ_ONLY`.
 * @param {string} [options.basename] - Path to serve the UI under, such as
 *   `/workflows`, for a reverse proxy that forwards only that prefix. Defaults
 *   to `WORKFLOW_WEB_BASENAME`, then the root.
 * @returns {Promise<import("srvx").Server>} The listening server. The
 *   underlying Node `http.Server` remains reachable via `server.node.server`.
 */
export async function startServer(port, options = {}) {
  const basename = parseBasename(
    options.basename ?? process.env.WORKFLOW_WEB_BASENAME
  );
  const allowedHosts = normalizeAllowedHosts(
    options.allowedHosts ?? process.env.WORKFLOW_WEB_ALLOWED_HOSTS
  );
  // Before anything else: an invalid configuration must stop the start.
  const auth = await createAuth({
    auth: options.auth,
    readOnly: options.readOnly,
    basename,
  });

  // Import the compiled server build, which exports `createFetchHandler` (the
  // React Router request handler, as a Web `Request` -> `Response` function).
  const { createFetchHandler } = await import(pathToFileURL(serverEntry).href);

  // Static assets are resolved before the SSR handler ever runs. Compression is
  // left on here (unlike the embedded handler): this server can be self-hosted
  // over a real network, where trading CPU for bytes is worth it.
  const serveStatic = createStaticHandler({ dir: clientDir, basename });
  const ssr = createFetchHandler(basename || '/');
  // Without authentication only loopback clients are served, so don't listen
  // beyond loopback either. Once a mode is configured, srvx's default (`HOST`,
  // else all interfaces) applies.
  const hostname =
    process.env.HOST ||
    (auth.config.mode === 'local' ? '127.0.0.1' : undefined);

  const server = serve({
    port: port ?? parseInt(process.env.PORT || '3000', 10),
    hostname,
    async fetch(request) {
      // Reject DNS-rebound and cross-site requests before anything else runs.
      const rejection = checkRequest(request, allowedHosts);
      if (rejection) return rejection;
      if (basename) {
        const { pathname } = new URL(request.url);
        if (pathname !== basename && !pathname.startsWith(`${basename}/`)) {
          return new Response('Not Found\n', {
            status: 404,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
      }
      // `request.ip` (srvx) is the socket's address, which the `local` mode
      // checks; forwarded headers are never trusted for it.
      const result = await auth.handle(request, { allowedHosts });
      if ('response' in result) return result.response;
      return (
        (await serveStatic(request)) ?? ssr(request, { auth: result.context })
      );
    },
    // Safety net — prevents an unhandled error from taking down the server when
    // the React Router error boundary cannot render (e.g. during SSR).
    error(error) {
      console.error('Unhandled request error:', error);
      return new Response('Internal Server Error', { status: 500 });
    },
    // We print our own listening line below.
    silent: true,
  });

  await server.ready();
  console.log(
    `@workflow/web server listening on ${server.url}${basename ? basename.slice(1) : ''}`
  );
  console.log(`@workflow/web auth: ${auth.describe}`);
  return server;
}

// When run directly, start the server. Resolve symlinks so invocations like
// `node node_modules/@workflow/web/server.js` work under pnpm and similar
// symlinked layouts (import.meta.url is already canonicalized by Node).
function isEntrypoint(argv1, moduleUrl) {
  if (!argv1) return false;
  const self = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argv1) === realpathSync(self);
  } catch {
    return path.resolve(argv1) === path.resolve(self);
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
