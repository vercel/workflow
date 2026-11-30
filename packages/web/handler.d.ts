import type { WorkflowWebAuth } from './auth-options.js';

export type {
  WorkflowWebAuth,
  WorkflowWebAuthOptions,
} from './auth-options.js';

/**
 * Options for {@link createWorkflowWebHandler}.
 */
export interface CreateWorkflowWebHandlerOptions {
  /**
   * Mount path the dashboard is served under (e.g. `"/_workflow"`). Routing and
   * asset URLs are reprefixed to this base. Defaults to `"/"` (root).
   */
  basename?: string;
  /**
   * Host names, besides `localhost`, `*.localhost` and IP addresses, that
   * requests may address the dashboard by in their `Host` header. Requests
   * under any other name, and cross-origin `POST`s, get a `403`. An array, or a
   * comma-separated string. `.example.com` matches the domain and its
   * subdomains; `true` or `"*"` disables the check. Defaults to
   * `WORKFLOW_WEB_ALLOWED_HOSTS`.
   */
  allowedHosts?: string | string[] | true;
  /**
   * Authentication for every request under `basename`. Defaults to the
   * `WORKFLOW_WEB_AUTH*` environment variables; without them, only loopback
   * clients are served. An invalid configuration makes
   * `createWorkflowWebHandler` reject.
   */
  auth?: WorkflowWebAuth;
  /**
   * Refuse every change to runs and hooks (cancel, recreate, re-enqueue, wake
   * up, resume, reading hook tokens). Defaults to `WORKFLOW_WEB_READ_ONLY`.
   */
  readOnly?: boolean;
  /**
   * The World the dashboard reads and acts on: an instance, or a function
   * returning one (called on first use). By default the dashboard builds its
   * own from `WORKFLOW_TARGET_WORLD` and the World's env vars. Pass your
   * application's World when env vars can't configure it, for example a
   * Postgres pool with rotating credentials. One World per process: every
   * dashboard in it shares it, and providing a different one throws.
   */
  world?: object | (() => object | Promise<object>);
}

/**
 * Create a framework-agnostic Web `Request` -> `Response` handler that serves
 * the Workflow observability UI (static client assets + React Router SSR)
 * in-process, suitable for mounting inside another server under `basename`.
 *
 * Requires `@workflow/web` to have been built (`build/` must exist); throws
 * otherwise, and for an invalid `auth` configuration.
 */
export function createWorkflowWebHandler(
  options?: CreateWorkflowWebHandlerOptions
): Promise<(request: Request) => Promise<Response>>;
