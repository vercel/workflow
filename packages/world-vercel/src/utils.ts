import os from 'node:os';
import { inspect } from 'node:util';
import { getVercelOidcToken } from '@vercel/oidc';
import { WorkflowWorldError } from '@workflow/errors';
import type { SerializedData } from '@workflow/world';
import { nodeHttpFetch } from '@workflow/world/node-http.js';
import { decode, encode } from 'cbor-x';
import type { z } from 'zod';
import type { GetEncryptionKeyForRun } from './encryption.js';
import {
  getDispatcher,
  getNodeHttpAgents,
  NODE_HTTP_BODY_TIMEOUT_MS,
  NODE_HTTP_HEADERS_TIMEOUT_MS,
} from './http-client.js';
import {
  describeTransportFailure,
  errorForResponse,
  formatVercelDiagnostics,
  getRequestTimeoutMs,
  HTTP_DEBUG_ENABLED,
  httpClientSpanAttributes,
  httpLog,
  logCurlRepro,
  parseRetryAfter,
  validateHttpUrl,
} from './http-core.js';
import { RESPONSE_DEADLINE_CODE } from './response-deadline.js';
import {
  ErrorType,
  getSpanKind,
  HttpResponseStatusCode,
  injectTraceContextIntoHeaders,
  trace,
  WorkflowHttpTransport,
  WorldParseFormat,
} from './telemetry.js';
import { version } from './version.js';

/**
 * Inline backend URL override. Must remain an empty string on
 * `main`. It is rewritten by external CI for branch-deployment testing.
 * Prefer `VERCEL_WORKFLOW_SERVER_URL` for deployment-time configuration.
 */
// biome-ignore format: External CI replaces only this line with a deployment URL that may exceed the formatter width.
export const WORKFLOW_SERVER_URL_OVERRIDE = '';

/**
 * HTTP methods that are safe to transparently re-issue inside the adapter.
 * A retry re-sends the request, so it is only safe for idempotent reads. A
 * write could be applied twice. Writes rely on the workflow runtime's
 * idempotent replay (and server-side correlation-id de-duplication) instead.
 */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

/**
 * How many extra times to re-issue an idempotent request when reading or
 * decoding the response body fails transiently, such as a truncated/terminated
 * stream, a connection reset mid-body, or a gateway returning a non-CBOR/JSON
 * body. The shared `RetryAgent` (see `http-client.ts`) already retries
 * connection and 5xx failures, but body-consumption errors surface *after* it
 * has handed back the response, so they are never seen by its retry logic and
 * must be retried here.
 */
export const MAX_BODY_PARSE_RETRIES = 2;

/** Base delay for the exponential backoff between body-parse retries. */
const BODY_PARSE_RETRY_BASE_MS = 100;

/**
 * Effective backend URL override. The inline constant wins when
 * set; otherwise falls back to the `VERCEL_WORKFLOW_SERVER_URL` env var.
 *
 * When set, requests bypass the default production host
 * (`https://vercel-workflow.com`). When using the proxy
 * (`api.vercel.com/v1/workflow`), this value is forwarded via the
 * `x-vercel-workflow-api-url` header so the proxy routes the request to
 * the override URL.
 */
const getWorkflowServerUrlOverride = (): string =>
  WORKFLOW_SERVER_URL_OVERRIDE || process.env.VERCEL_WORKFLOW_SERVER_URL || '';

export interface APIConfig {
  token?: string;
  /**
   * Base URL of the Vercel REST API. Defaults to `https://api.vercel.com`.
   *
   * Point it at an API proxy that authenticates requests itself, such as the
   * one Vercel CLI starts for its extensions and passes in `VERCEL_API`.
   * Requests to the Vercel API then go there, and `token` becomes optional:
   * without one they are sent without an `Authorization` header, and no
   * ambient credential (`VERCEL_TOKEN`, OIDC) is sent in its place.
   */
  vercelApiUrl?: string;
  headers?: RequestInit['headers'];
  /**
   * Custom HTTP dispatcher passed to every `fetch()` call (e.g. an undici
   * `Agent`/`RetryAgent`). Defaults to shared undici dispatchers with
   * operation-specific retry policies.
   *
   * Typed as `unknown` on purpose: undici's `Dispatcher` type is nominally
   * version-specific (it differs across v6/v7/v8 and the `undici-types`
   * bundled with each `@types/node` major), so a concrete type would reject a
   * dispatcher from a different undici version. Callers may pass any undici
   * version's dispatcher, or any object implementing the dispatcher contract.
   *
   * Note: when provided, this dispatcher replaces *every* default, including
   * those for stream writes and closes. Do not retry stream append PUTs in a
   * dispatcher: fetch supplies a one-shot body, and retries after 5xx or
   * uncertain network failures can duplicate an already-persisted append.
   * The built-in append dispatcher disables retries; the SDK retries fresh
   * requests above fetch for confirmed 429s and selected connection failures.
   * A custom dispatcher disables that SDK append retry loop.
   */
  dispatcher?: unknown;
  projectConfig?: {
    /** The real Vercel project ID (e.g., prj_xxx) */
    projectId?: string;
    /** The project name/slug (e.g., my-app), used for dashboard URLs */
    projectName?: string;
    teamId?: string;
    environment?: string;
    /**
     * Git branch whose newest READY deployment `resolveLatestDeploymentId()`
     * resolves to outside a deployment, when `environment` is `preview`.
     * Preview deployments are per branch, so this is required there; other
     * environments ignore it. Inside a deployment the deployment's own branch
     * is used instead.
     */
    gitBranch?: string;
  };
  /**
   * Resolves each run's 32-byte AES-256 encryption key, or `undefined` to
   * store the run unencrypted, allowing callers to supply project-scoped or
   * externally managed keys (for example via
   * `deriveRunKey(projectKey, projectId, runId)`) instead of deployment-pinned
   * `VERCEL_DEPLOYMENT_KEY` / `/v1/workflow/run-key` lookups.
   *
   * Returning `undefined` disables encryption for that run; it does not fall
   * back to `VERCEL_DEPLOYMENT_KEY` or `/v1/workflow/run-key`. Errors thrown
   * by the callback propagate and fail the operation that needed the key.
   *
   * Every process reading or writing a run must return the same 32-byte key
   * for that run. Callers migrating existing runs from deployment-pinned keys
   * can compose with `createGetEncryptionKeyForRun(...)`. The runtime calls
   * this on every delivery and the built-in `runKeyCache` only applies to the
   * default implementation, so callbacks performing I/O should cache keys
   * themselves.
   */
  getEncryptionKeyForRun?: GetEncryptionKeyForRun;
  /**
   * The spec version this World declared when it was created. Set by
   * `createWorld`, which reads `mintedSpecVersion()` once; `run_started`
   * attests at most this value as `executorSpecVersion` (see
   * `executorSpecVersionFor`), so the attestation never exceeds what the
   * runtime validated, even if `WORKFLOW_SPEC_VERSION` changes in-process
   * afterwards.
   *
   * @internal
   */
  mintedSpecVersion?: number;
}

export const DEFAULT_RESOLVE_DATA_OPTION = 'all';

/**
 * Pass-through helper that preserves the wire-format error field as-is.
 *
 * In the current event-sourced model (specVersion >= 2), the `error` field
 * on run/step entities is `SerializedData` (a Uint8Array) produced by
 * `dehydrateStepError` / `dehydrateRunError`. Consumers hydrate it via
 * `hydrateStepError` / `hydrateRunError` to reconstruct the original
 * thrown value.
 *
 * This helper exists for backward compatibility with the old API that
 * expected a domain-level transformation. New code should treat the
 * `error` field as opaque `SerializedData`.
 */
export function deserializeError<T extends Record<string, any>>(obj: any): T {
  return obj as T;
}

/**
 * Pass-through helper for outgoing update requests. In the current
 * event-sourced model, the `error` field on `UpdateStepRequest` is
 * `SerializedData` (Uint8Array) and does not need transformation.
 */
export function serializeError<T extends { error?: SerializedData }>(
  data: T
): T {
  return data;
}

/**
 * Joins User-Agent product tokens with spaces per the RFC 9110 `User-Agent`
 * grammar (`product *( RWS ( product / comment ) )`), skipping empty parts.
 * Never join UA products with `Headers.append()`. Repeated header values
 * combine with `", "`, and a comma glued to a product token breaks
 * whitespace-delimited parsers on the receiving side.
 */
const joinUserAgentProducts = (
  ...products: (string | null | undefined)[]
): string => products.filter(Boolean).join(' ');

const getUserAgent = () => {
  const deploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  if (deploymentId) {
    return `@workflow/world-vercel/${version} node-${process.version} ${os.platform()} (${os.arch()}) ${deploymentId}`;
  }
  return `@workflow/world-vercel/${version} node-${process.version} ${os.platform()} (${os.arch()})`;
};

export interface HttpConfig {
  baseUrl: string;
  headers: Headers;
  usingProxy: boolean;
}

/** The Vercel REST API base URL for `config`, without a trailing slash. */
export const getVercelApiUrl = (
  config?: Pick<APIConfig, 'vercelApiUrl'>
): string =>
  (config?.vercelApiUrl || 'https://api.vercel.com').replace(/\/+$/, '');

export const getHttpUrl = (
  config?: APIConfig
): { baseUrl: string; usingProxy: boolean } => {
  const projectConfig = config?.projectConfig;
  const defaultHost =
    getWorkflowServerUrlOverride() || 'https://vercel-workflow.com';
  const customProxyUrl = process.env.WORKFLOW_VERCEL_BACKEND_URL;
  const defaultProxyUrl = `${getVercelApiUrl(config)}/v1/workflow`;
  // Use proxy when we have project config (for authentication via Vercel API)
  const usingProxy = Boolean(projectConfig?.projectId && projectConfig?.teamId);
  // When using proxy, requests go through api.vercel.com (with x-vercel-workflow-api-url header if override is set)
  // When not using proxy, use the default backend URL (with /api path appended)
  const baseUrl = usingProxy
    ? customProxyUrl || defaultProxyUrl
    : `${defaultHost}/api`;
  return { baseUrl, usingProxy };
};

/**
 * The environment this client's writes will be attributed to by the backend.
 *
 * Two distinct auth paths, two distinct sources. This must mirror both
 * exactly, because callers compare it against the environment a *different*
 * client reported to detect a cross-tenant fork (see `World.getEnvironment`):
 *
 * - **With `projectConfig`** (CLI, CI, the observability dashboard, or anything
 *   going through the api.vercel.com proxy with a Vercel auth token): the proxy
 *   attributes the write to the `x-vercel-environment` header, so the answer is
 *   whatever {@link getHeaders} puts there. Both read this one function so they
 *   cannot drift; the `|| 'production'` default is part of that contract, not
 *   an incidental fallback.
 *
 * - **Without `projectConfig`** (inside a Vercel deployment, authenticating
 *   with the per-request OIDC token): the backend reads the token's
 *   `environment` claim, which the platform mints as
 *   `customEnvironment?.slug ?? envTarget`, and `VERCEL_TARGET_ENV` is
 *   populated from exactly the same pair (`customEnvironmentSlug ||
 *   envTarget`), so it matches the claim by construction. `VERCEL_ENV` alone
 *   would be wrong for Vercel *custom* environments: it reports `preview`
 *   there while the claim (and therefore the tenant) carries the custom
 *   environment's slug, which would make the cross-environment guard refuse a
 *   legitimate delivery. `VERCEL_ENV` remains as the fallback for contexts
 *   where `VERCEL_TARGET_ENV` isn't injected (e.g. `vercel dev`).
 *
 * Note for custom environments on the `projectConfig` path: the proxy accepts
 * a custom environment's slug **or ID** in `x-vercel-environment` but always
 * attributes the write to the **slug**. Configure the slug (not the ID) so the
 * value stamped into `runInput` matches what the consuming deployment sees.
 *
 * Returns `undefined` when neither source is available (e.g. a bare Node
 * process with no Vercel env vars). `undefined` is the honest answer there and
 * callers skip their checks. Guessing `'production'` would fabricate a
 * mismatch against a genuine preview deployment.
 */
export const resolveClientEnvironment = (
  config: APIConfig | undefined
): string | undefined => {
  const projectConfig = config?.projectConfig;
  if (projectConfig) {
    return projectConfig.environment || 'production';
  }
  return process.env.VERCEL_TARGET_ENV || process.env.VERCEL_ENV || undefined;
};

export const getHeaders = (
  config: APIConfig | undefined,
  options: { usingProxy: boolean }
): Headers => {
  const projectConfig = config?.projectConfig;
  const headers = new Headers(config?.headers);
  headers.set(
    'User-Agent',
    joinUserAgentProducts(getUserAgent(), headers.get('User-Agent'))
  );
  if (projectConfig) {
    // Derived from the same helper `getEnvironment` uses so the header and the
    // value stamped into `runInput` can never disagree. A drift between them
    // would make the cross-environment guard either miss a real fork or
    // reject a legitimate start.
    headers.set(
      'x-vercel-environment',
      // biome-ignore lint/style/noNonNullAssertion: projectConfig is present, so the helper always returns a string
      resolveClientEnvironment(config)!
    );
    if (projectConfig.projectId) {
      headers.set('x-vercel-project-id', projectConfig.projectId);
    }
    if (projectConfig.teamId) {
      headers.set('x-vercel-team-id', projectConfig.teamId);
    }
  }
  // Only set workflow-api-url header when using the proxy, since the proxy
  // forwards it to the backend. When not using proxy, requests go
  // directly to the backend so this header has no effect.
  const workflowServerUrlOverride = getWorkflowServerUrlOverride();
  if (workflowServerUrlOverride && options.usingProxy) {
    headers.set('x-vercel-workflow-api-url', workflowServerUrlOverride);
  }
  return headers;
};

export async function getHttpConfig(config?: APIConfig): Promise<HttpConfig> {
  const { baseUrl, usingProxy } = getHttpUrl(config);
  const headers = getHeaders(config, { usingProxy });

  if (usingProxy) {
    // The api-workflow proxy authenticates the caller with a regular Vercel
    // auth token; it does not accept OIDC. Fail loudly instead of letting
    // an opaque 401 bubble up at request time. A custom `vercelApiUrl` is an
    // API proxy that authenticates requests itself, so it needs no token.
    if (config?.token) {
      headers.set('Authorization', `Bearer ${config.token}`);
    } else if (!config?.vercelApiUrl) {
      throw new Error(
        'world-vercel: api-workflow proxy requested ' +
          `(${baseUrl}) but no Vercel auth token was provided. ` +
          'Pass one as `config.token` (the SDK reads it from ' +
          '`WORKFLOW_VERCEL_AUTH_TOKEN`).'
      );
    }
  } else {
    // Direct backend path. The bearer prefers an explicit
    // config.token (CLI / GitHub Actions runner / local dev) and falls
    // back to the per-request Vercel OIDC token. The trusted-sources
    // bypass header always uses the per-request OIDC token.
    let oidcToken: string | undefined;
    try {
      oidcToken = await getVercelOidcToken();
    } catch {
      // No OIDC available outside a Vercel function context.
    }
    const authToken = config?.token ?? oidcToken;
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }
    if (oidcToken) {
      headers.set('x-vercel-trusted-oidc-idp-token', oidcToken);
    }
  }

  return { baseUrl, headers, usingProxy };
}

export async function makeRequest<T>({
  endpoint,
  options = {},
  config = {},
  schema,
  data,
  onResponse,
  retryConnectTimeout = false,
}: {
  endpoint: string;
  options?: Omit<RequestInit, 'body'>;
  config?: APIConfig;
  schema: z.ZodSchema<T>;
  /** Request body data - will be CBOR encoded */
  data?: unknown;
  /** Optional callback invoked with the raw Response before body consumption. Use to read response headers. */
  onResponse?: (response: Response) => void;
  /** Retry an idempotent read once when connecting timed out before a request was sent. */
  retryConnectTimeout?: boolean;
}): Promise<T> {
  // Normalized once: `Request` used to do this uppercasing on the way into
  // `fetch`, and both the idempotency check and the curl repro read it.
  const method = (options.method || 'GET').toUpperCase();
  const { baseUrl, headers } = await getHttpConfig(config);
  const url = `${baseUrl}${endpoint}`;
  validateHttpUrl(url);

  // Standard OTEL span name for HTTP client: "{method}"
  // See: https://opentelemetry.io/docs/specs/semconv/http/http-spans/#name
  return trace(
    `http ${method}`,
    { kind: await getSpanKind('CLIENT') },
    async (span) => {
      // Set standard OTEL HTTP client attributes
      span?.setAttributes(
        httpClientSpanAttributes({
          method,
          url,
          peerService: 'workflow-server',
        })
      );

      headers.set('Accept', 'application/cbor');

      // Explicitly propagate the active trace context (traceparent /
      // tracestate / baggage) onto the outgoing request so the backend
      // can parent its spans to this client span without relying on the
      // customer app having undici auto-instrumentation. No-ops when no
      // OTEL SDK is registered.
      await injectTraceContextIntoHeaders(headers);

      // Encode body as CBOR if data is provided
      let body: Buffer | undefined;
      if (data !== undefined) {
        headers.set('Content-Type', 'application/cbor');
        body = encode(data);
      }

      // Reading or decoding the response body can fail transiently even on a
      // successful (2xx) response, such as a truncated/terminated stream, a
      // connection reset mid-body, or a gateway returning a non-CBOR/JSON
      // body. The RetryAgent retries connection/5xx failures, but it has
      // already handed back the response by the time we consume the body, so
      // we retry such failures here. Only idempotent reads are re-issued; a
      // write must not be replayed (it could be applied twice).
      const canRetryRead = IDEMPOTENT_METHODS.has(method);
      let parseResult: ParseResult;
      let responseDiagnostics = '';
      for (let attempt = 0; ; attempt++) {
        // NOTE: Set a unique header on every attempt to bypass RSC request
        // memoization (and to avoid replaying a memoized truncated body).
        // See: https://github.com/vercel/workflow/issues/618
        headers.set('X-Request-Time', Date.now().toString());

        // Compose user-passed abort signal (unused at time of writing)
        // with the max request timeout
        const timeoutSignal = AbortSignal.timeout(getRequestTimeoutMs());
        const signal = options.signal
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;
        // `WORKFLOW_NODE_HTTP` takes this request off undici entirely, rather
        // than leaving it on the undici behind `fetch`. `getNodeHttpAgents`
        // returns the pool only when no caller dispatcher was supplied, so
        // an explicit `config.dispatcher` still keeps the request on `fetch`.
        //
        // Agent selection and `Request` construction (which validates the URL
        // and the headers) sit outside the try on purpose: the catch below
        // reads everything it sees as a failure of the request on the wire,
        // and these run before there is one.
        const nodeAgents = getNodeHttpAgents(config);
        const undiciRequest = nodeAgents
          ? undefined
          : new Request(url, {
              ...options,
              body,
              headers,
              signal,
              // The workflow API answers directly, so a 3xx is a misdirected
              // request rather than a hop to take. Following it would re-send
              // `x-vercel-trusted-oidc-idp-token` to whatever host the
              // `Location` names — fetch only strips `Authorization` across
              // origins, not other credential headers. Matches the node:http
              // transport, which never follows redirects.
              redirect: 'manual',
            });
        const undiciDispatcher = nodeAgents ? undefined : getDispatcher(config);
        // Both transports issue the same span against the same URL, so this
        // is the only thing that tells them apart in a trace.
        span?.setAttributes({
          ...WorkflowHttpTransport(nodeAgents ? 'node-http' : 'undici'),
        });
        const fetchStart = Date.now();
        let response: Response;
        // Ends the wait for response headers at the request deadline itself,
        // not only through `signal`. As on the events path (#6059), an abort
        // has been seen not to end a held request in production: the wait then
        // lasted until the function's `maxDuration`, and a caller awaiting it
        // beside an events read (the spec 9 setup's `runs.get`) was held with
        // it. Racing the timer settles the wait even when the abort is lost.
        let headersDeadline: ReturnType<typeof setTimeout> | undefined;
        const headersDeadlineExpired = new Promise<never>(
          (_resolve, reject) => {
            const timeoutMs = getRequestTimeoutMs();
            headersDeadline = setTimeout(
              () =>
                reject(
                  Object.assign(
                    new Error(
                      `No response within the ${timeoutMs}ms request deadline`
                    ),
                    { name: 'TimeoutError', code: RESPONSE_DEADLINE_CODE }
                  )
                ),
              timeoutMs
            );
            headersDeadline.unref?.();
          }
        );
        try {
          const pending = nodeAgents
            ? nodeHttpFetch(url, {
                method,
                headers,
                body,
                signal,
                agents: nodeAgents,
                // Match undici's per-phase defaults (which the undici agents
                // inherit implicitly): without these the node:http path arms
                // no stalled-socket deadline.
                headersTimeoutMs: NODE_HTTP_HEADERS_TIMEOUT_MS,
                bodyTimeoutMs: NODE_HTTP_BODY_TIMEOUT_MS,
              })
            : fetch(
                undiciRequest as Request,
                {
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- undici v7 dispatcher types don't match @types/node's RequestInit
                  dispatcher: undiciDispatcher,
                } as any
              );
          try {
            response = await Promise.race([pending, headersDeadlineExpired]);
          } catch (error) {
            // A response that arrives after the deadline is released unread.
            pending.then(
              (late) => late.body?.cancel().catch(() => undefined),
              () => undefined
            );
            throw error;
          } finally {
            clearTimeout(headersDeadline);
          }
        } catch (error) {
          const elapsed = Date.now() - fetchStart;
          // AbortSignal.timeout() surfaces as a DOMException with name
          // 'TimeoutError'. Map to WorkflowWorldError so existing catch
          // sites treat it like any other world transport failure.
          if (
            error instanceof Error &&
            (error.name === 'TimeoutError' || error.name === 'AbortError')
          ) {
            const timeoutError = new WorkflowWorldError(
              `${method} ${endpoint} timed out after ${elapsed}ms`,
              { url, code: 'TIMEOUT', cause: error }
            );
            span?.setAttributes({ ...ErrorType('TIMEOUT') });
            span?.recordException?.(timeoutError);
            throw timeoutError;
          }
          // The request produced no response (RetryAgent retries exhausted,
          // socket reset, connect/DNS/TLS failure, dead h2 session, …), so
          // this is a transport failure whether or not the code is one we
          // have seen before. Surface it as a retryable WorkflowWorldError so
          // the runtime redrives via the queue instead of failing the run
          // with a backend outage attributed to user code. See
          // describeTransportFailure.
          const transportCode = describeTransportFailure(error);
          if (transportCode) {
            if (
              retryConnectTimeout &&
              canRetryRead &&
              transportCode === 'UND_ERR_CONNECT_TIMEOUT' &&
              attempt === 0
            ) {
              await new Promise((resolve) =>
                setTimeout(resolve, BODY_PARSE_RETRY_BASE_MS)
              );
              continue;
            }
            const transportError = new WorkflowWorldError(
              `${method} ${endpoint} transport failure after ${elapsed}ms (${transportCode})`,
              { url, code: 'TRANSPORT', cause: error }
            );
            span?.setAttributes({ ...ErrorType('TRANSPORT') });
            span?.recordException?.(transportError);
            throw transportError;
          }
          throw error;
        }
        const fetchMs = Date.now() - fetchStart;

        responseDiagnostics = formatVercelDiagnostics(response.headers);
        httpLog(method, endpoint, response, fetchMs);

        span?.setAttributes({
          ...HttpResponseStatusCode(response.status),
        });

        if (!response.ok) {
          const errorData: {
            message?: string;
            code?: string;
            error?: string;
            details?: unknown;
          } = await parseResponseBody(response)
            .then(
              (r) =>
                r.data as {
                  message?: string;
                  code?: string;
                  error?: string;
                  details?: unknown;
                }
            )
            .catch(() => ({}));
          const errorCode = errorData.code ?? errorData.error;
          logCurlRepro(method, url, headers);

          // Used by 425 and 429. The RetryAgent no longer retries 429
          // in-process (see http-client.ts), so every 429 reaches here.
          const retryAfter = parseRetryAfter(
            response.headers.get('Retry-After')
          );

          const defaultMessage =
            (errorData.message ||
              `${method} ${endpoint} -> HTTP ${response.status}: ${response.statusText}`) +
            responseDiagnostics;

          // Map the status to the typed error the runtime branches on (shared
          // with the v4 path via errorForResponse). A firewall-challenge 429 is
          // routed to the retryable transport path via `mitigated`.
          const error = errorForResponse(response.status, defaultMessage, {
            url,
            code: errorCode,
            retryAfter,
            mitigated: response.headers.get('x-vercel-mitigated'),
            details: errorData.details,
          });
          span?.setAttributes({
            ...ErrorType(errorCode || `HTTP ${response.status}`),
          });
          span?.recordException?.(error);
          throw error;
        }

        // Expose response headers to caller before consuming the body
        onResponse?.(response);

        // Parse the response body (CBOR or JSON) with tracing
        try {
          parseResult = await trace('world.parse', async (parseSpan) => {
            const result = await parseResponseBody(response);
            // Extract format and size from debug context for attributes
            const contentType = response.headers.get('Content-Type') || '';
            const isCbor = contentType.includes('application/cbor');
            parseSpan?.setAttributes({
              ...WorldParseFormat(isCbor ? 'cbor' : 'json'),
            });
            return result;
          });
          // Body read and decoded successfully.
          break;
        } catch (error) {
          if (canRetryRead && attempt < MAX_BODY_PARSE_RETRIES) {
            const backoffMs = BODY_PARSE_RETRY_BASE_MS * 2 ** attempt;
            span?.setAttributes({
              ...ErrorType('PARSE_ERROR_RETRYING'),
            });
            if (HTTP_DEBUG_ENABLED) {
              console.debug(
                `[workflow:world-vercel:http] ${method} ${endpoint} body parse failed (attempt ${attempt + 1}/${MAX_BODY_PARSE_RETRIES + 1}); retrying in ${backoffMs}ms: ${error}`
              );
            }
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
            continue;
          }
          const contentType = response.headers.get('Content-Type') || 'unknown';
          throw new WorkflowWorldError(
            `Failed to parse response body for ${method} ${endpoint}${responseDiagnostics} (Content-Type: ${contentType}):\n\n${error}`,
            { url, code: 'PARSE_ERROR', cause: error }
          );
        }
      }

      // Validate against the schema with tracing
      const result = await trace('world.validate', async () => {
        const validationResult = schema.safeParse(parseResult.data);
        if (!validationResult.success) {
          const issues = validationResult.error.issues
            .map(
              (i) =>
                `  ${i.path.length > 0 ? i.path.join('.') : '<root>'}: ${i.message}`
            )
            .join('\n');
          const debugContext = process.env.DEBUG
            ? `\n\nResponse context: ${parseResult.getDebugContext()}`
            : '';
          throw new WorkflowWorldError(
            `Schema validation failed for ${method} ${endpoint}${responseDiagnostics}:\n${issues}${debugContext}`,
            { url, code: 'SCHEMA_VALIDATION', cause: validationResult.error }
          );
        }
        return validationResult.data;
      });

      return result;
    }
  );
}

interface ParseResult {
  data: unknown;
  /** Lazily generates debug context for error messages (only called on failure) */
  getDebugContext: () => string;
}

/** Max length for response preview in error messages */
const MAX_PREVIEW_LENGTH = 500;

/**
 * Create a truncated preview of data for error messages.
 */
function createPreview(data: unknown): string {
  const str = inspect(data, { depth: 3, maxArrayLength: 10, breakLength: 120 });
  return str.length > MAX_PREVIEW_LENGTH
    ? `${str.slice(0, MAX_PREVIEW_LENGTH)}...`
    : str;
}

/**
 * Parse response body based on Content-Type header.
 * Supports both CBOR and JSON responses.
 * Returns parsed data along with a lazy debug context generator for error reporting.
 */
async function parseResponseBody(response: Response): Promise<ParseResult> {
  const contentType = response.headers.get('Content-Type') || '';

  if (contentType.includes('application/cbor')) {
    const buffer = await response.arrayBuffer();
    const data = decode(new Uint8Array(buffer));
    return {
      data,
      getDebugContext: () =>
        `Content-Type: ${contentType}, ${buffer.byteLength} bytes (CBOR), preview: ${createPreview(data)}`,
    };
  }

  // Fall back to JSON parsing
  const text = await response.text();
  const data = JSON.parse(text);
  return {
    data,
    getDebugContext: () =>
      `Content-Type: ${contentType}, ${text.length} bytes, preview: ${createPreview(data)}`,
  };
}
