/**
 * Vercel-specific key management for workflow encryption.
 *
 * This module handles:
 * - HKDF key derivation (deployment key + projectId + runId → per-run key)
 * - Cross-deployment key retrieval via the Vercel API
 *
 * The actual AES-GCM encrypt/decrypt operations are in @workflow/core/encryption
 * which is browser-compatible. This module is Node.js only (uses node:crypto
 * for HKDF and the Vercel API for key retrieval).
 */

import { webcrypto } from 'node:crypto';
import type { WorkflowRun, World } from '@workflow/world';
import * as z from 'zod';
import { getDispatcher } from './http-client.js';
import {
  formatVercelDiagnostics,
  instrumentedFetch,
  resolveVercelApiToken,
} from './http-core.js';
import {
  getRunKeyRateLimit,
  type RunKeyRateLimit,
  RunKeyRateLimitRetry,
} from './run-key-retry.js';
import { HttpRequestResendCount } from './telemetry.js';
import { getVercelApiUrl } from './utils.js';

const KEY_BYTES = 32; // 256 bits = 32 bytes (AES-256)

/**
 * Resolves a run's 32-byte encryption key from its ID, or `undefined` to
 * store the run unencrypted. `context` carries the run's `deploymentId` when
 * the caller knows it.
 */
export type GetEncryptionKeyForRun = (
  runId: string,
  context?: { deploymentId?: string } & Record<string, unknown>
) => Promise<Uint8Array | undefined>;

/**
 * The World's `getEncryptionKeyForRun()`, which the runtime calls either with
 * a run or with a run ID and a context. Both shapes reach `resolve` as a run
 * ID and the run's `deploymentId`, so they return the same key.
 */
export function toWorldKeyFunction(resolve: GetEncryptionKeyForRun) {
  function getEncryptionKeyForRun(
    run: WorkflowRun
  ): Promise<Uint8Array | undefined>;
  function getEncryptionKeyForRun(
    runId: string,
    context?: Record<string, unknown>
  ): Promise<Uint8Array | undefined>;
  function getEncryptionKeyForRun(
    run: WorkflowRun | string,
    context?: Record<string, unknown>
  ) {
    return typeof run === 'string'
      ? resolve(run, context)
      : resolve(run.runId, { deploymentId: run.deploymentId });
  }
  return getEncryptionKeyForRun;
}

/**
 * Most cross-deployment run keys one `getEncryptionKeyForRun` instance holds.
 * Least recently used entries are evicted first. Each entry is a 32-byte key
 * plus its lookup string, so a full cache stays well under 1 MB.
 */
export const RUN_KEY_CACHE_MAX_ENTRIES = 1000;

class RunKeyFetchError extends Error {
  readonly status: number;
  /** Set when the run-key rate limiter itself returned the 429. */
  readonly rateLimit?: RunKeyRateLimit;

  constructor(
    message: string,
    status: number,
    options?: { rateLimit?: RunKeyRateLimit; cause?: unknown }
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = 'RunKeyFetchError';
    this.status = status;
    this.rateLimit = options?.rateLimit;
  }
}

/**
 * Derive a per-run AES-256 encryption key using HKDF-SHA256.
 *
 * The derivation uses `projectId|runId` as the HKDF info parameter,
 * ensuring that each run has a unique encryption key even when sharing
 * the same deployment key.
 *
 * @param deploymentKey - Raw 32-byte deployment key
 * @param projectId - Vercel project ID for context isolation
 * @param runId - Workflow run ID for per-run key isolation
 * @returns Raw 32-byte AES-256 key
 */
export async function deriveRunKey(
  deploymentKey: Uint8Array,
  projectId: string,
  runId: string
): Promise<Uint8Array> {
  if (deploymentKey.length !== KEY_BYTES) {
    throw new Error(
      `Invalid deployment key length: expected ${KEY_BYTES} bytes for AES-256, got ${deploymentKey.length} bytes`
    );
  }
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('projectId must be a non-empty string');
  }

  const baseKey = await webcrypto.subtle.importKey(
    'raw',
    deploymentKey,
    'HKDF',
    false,
    ['deriveBits']
  );

  const info = new TextEncoder().encode(`${projectId}|${runId}`);

  // Zero salt is acceptable per RFC 5869 Section 3.1 when the input key
  // material has high entropy (as is the case with our random deployment key).
  // The `info` parameter provides per-run context separation.
  const derivedBits = await webcrypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info,
    },
    baseKey,
    KEY_BYTES * 8 // bits
  );

  return new Uint8Array(derivedBits);
}

/**
 * Send one run-key request. A non-2xx response throws a RunKeyFetchError,
 * carrying the rate limit when the run-key limiter itself returned the 429.
 */
function requestRunKey(args: {
  url: string;
  token: string | null | undefined;
  dispatcher: unknown;
  runId: string;
  deploymentId: string;
  resendCount: number;
}): Promise<Response> {
  const { url, token, dispatcher, runId, deploymentId, resendCount } = args;
  // One client span per attempt. Headers are built per attempt because
  // instrumentedFetch writes the trace context and cache-bust header into
  // them. It also adds the DEBUG logging the v3/v4 paths have.
  return instrumentedFetch({
    method: 'GET',
    url,
    headers: new Headers(token ? { Authorization: `Bearer ${token}` } : {}),
    dispatcher,
    peerService: 'vercel-api',
    attributes:
      resendCount > 0 ? HttpRequestResendCount(resendCount) : undefined,
    // Preserve the prior no-timeout behavior for this Vercel-API call; the
    // shared RetryAgent still handles transient/5xx retries.
    timeoutMs: null,
    buildError: async (res) => {
      let body: string;
      try {
        body = await res.text();
      } catch {
        body = '<unable to read response body>';
      }
      return new RunKeyFetchError(
        `Failed to fetch run key for ${runId} (deployment ${deploymentId}): HTTP ${res.status} ${res.statusText}${body ? ` — ${body}` : ''}${formatVercelDiagnostics(res.headers)}`,
        res.status,
        { rateLimit: getRunKeyRateLimit(res) }
      );
    },
  });
}

/**
 * Fetch the per-run encryption key from the Vercel API.
 *
 * The API performs HKDF-SHA256 derivation server-side, so the raw
 * deployment key never leaves the API boundary. The returned key
 * is ready-to-use for AES-GCM encrypt/decrypt operations.
 *
 * Uses OpenID Connect (OIDC) token authentication (for cross-deployment runtime
 * calls like resumeHook) or falls back to VERCEL_TOKEN (for external tooling
 * like observability).
 *
 * @param deploymentId - The deployment ID that holds the base key material
 * @param projectId - The project ID for HKDF context isolation
 * @param runId - The workflow run ID for per-run key derivation
 * @param options.token - Auth token (from config). Falls back to OIDC or VERCEL_TOKEN.
 * @returns Derived 32-byte per-run AES-256 key, or `undefined` when the
 *          deployment has no key (encryption disabled for that run)
 */
export async function fetchRunKey(
  deploymentId: string,
  projectId: string,
  runId: string,
  options?: {
    /** Auth token (from config). Falls back to OIDC or VERCEL_TOKEN. */
    token?: string;
    /** Team ID for team-scoped API requests. */
    teamId?: string;
    /** Custom HTTP dispatcher. Defaults to the shared undici agent. */
    dispatcher?: unknown;
    /** Vercel API base URL; see `APIConfig.vercelApiUrl`. */
    vercelApiUrl?: string;
  }
): Promise<Uint8Array | undefined> {
  // A custom `vercelApiUrl` authenticates requests itself, so only an
  // explicit token is sent to it, and none is required.
  const token = options?.vercelApiUrl
    ? options.token
    : await resolveVercelApiToken({ token: options?.token });
  if (!token && !options?.vercelApiUrl) {
    throw new Error(
      'Cannot fetch run key: no OIDC token or VERCEL_TOKEN available'
    );
  }

  const params = new URLSearchParams({ projectId, runId });
  if (options?.teamId) {
    params.set('teamId', options.teamId);
  }
  const url = `${getVercelApiUrl(options)}/v1/workflow/run-key/${deploymentId}?${params}`;
  const dispatcher = getDispatcher({ dispatcher: options?.dispatcher });
  // The shared RetryAgent from getDispatcher() retries transport errors and
  // 5xx, but deliberately not 429 (see RETRY_AGENT_OPTIONS in http-client.ts).
  // A 429 from the run-key rate limiter is retried here instead, within the
  // bounds RunKeyRateLimitRetry describes; a firewall 429 is not retried.
  const rateLimitRetry = new RunKeyRateLimitRetry(
    `fetching run key for ${runId}`
  );
  let response: Response;
  for (let resendCount = 0; ; resendCount++) {
    try {
      response = await requestRunKey({
        url,
        token,
        dispatcher,
        runId,
        deploymentId,
        resendCount,
      });
      break;
    } catch (error) {
      if (!(error instanceof RunKeyFetchError) || !error.rateLimit) {
        throw error;
      }
      if (!(await rateLimitRetry.wait(error.rateLimit))) {
        throw new RunKeyFetchError(
          `${error.message} (rate limited; ${rateLimitRetry.stopReason})`,
          error.status,
          { rateLimit: error.rateLimit, cause: error }
        );
      }
    }
  }

  const data = await response.json();
  const result = z.object({ key: z.string().nullable() }).safeParse(data);
  if (!result.success) {
    throw new Error(
      `Invalid response from Vercel API: expected { key: string | null }. Zod error: ${result.error.message}`
    );
  }
  if (result.data.key === null) {
    return undefined;
  }
  return Buffer.from(result.data.key, 'base64');
}

/**
 * Create the `getEncryptionKeyForRun` implementation for a Vercel World.
 *
 * Resolves the per-run AES-256 key by either:
 * - Deriving it locally via HKDF when the run belongs to the current deployment
 * - Fetching it from the Vercel API when the run belongs to a different deployment
 *
 * @param projectId - Vercel project ID for HKDF context isolation
 * @param teamId - Optional team ID for team-scoped API requests
 * @param token - Optional auth token from config
 * @param dispatcher - Optional custom HTTP dispatcher from config
 * @param vercelApiUrl - Optional Vercel API base URL from config
 * @returns The `getEncryptionKeyForRun` function, or `undefined` if no projectId
 */
export function createGetEncryptionKeyForRun(
  projectId: string | undefined,
  teamId?: string,
  token?: string,
  dispatcher?: unknown,
  vercelApiUrl?: string
): World['getEncryptionKeyForRun'] {
  if (!projectId) return undefined;

  // VERCEL=1 is set inside Vercel Functions. When true, we can
  // use the local deployment key for HKDF derivation. When false (e.g., e2e
  // test runner, CLI, external tooling), we must fetch the key from the API
  // even for same-deployment runs.
  const isServerlessRuntime = process.env.VERCEL === '1';

  // Parse the local deployment key from env (lazy, only when encryption is used)
  let localDeploymentKey: Uint8Array | undefined;
  function getLocalDeploymentKey(): Uint8Array | undefined {
    if (localDeploymentKey) return localDeploymentKey;
    const deploymentKeyBase64 = process.env.VERCEL_DEPLOYMENT_KEY;
    if (!deploymentKeyBase64) return undefined;
    localDeploymentKey = Buffer.from(deploymentKeyBase64, 'base64');
    return localDeploymentKey;
  }

  // Run keys fetched from the Vercel API, as in-flight promises so concurrent
  // callers share one request. A run's key is HKDF(deployment key,
  // projectId|runId), so it never changes for a given entry, and a deployment
  // without a key never gains one: `undefined` is cached too. A rejected
  // fetch is removed, so the next call retries it. The cache lives in this
  // closure, whose projectId, teamId, token and API URL are fixed, so a key
  // is only ever returned to the same World configuration that fetched it.
  const runKeyCache = new Map<string, Promise<Uint8Array | undefined>>();

  const getCachedRunKey = (
    deploymentId: string,
    runId: string
  ): Promise<Uint8Array | undefined> => {
    const cacheKey = JSON.stringify([deploymentId, projectId, runId]);
    let promise = runKeyCache.get(cacheKey);
    if (promise) {
      // Re-insert to mark the entry as most recently used.
      runKeyCache.delete(cacheKey);
    } else {
      promise = fetchRunKey(deploymentId, projectId, runId, {
        token,
        teamId,
        dispatcher,
        vercelApiUrl,
      });
      const pending = promise;
      pending.catch(() => {
        if (runKeyCache.get(cacheKey) === pending) {
          runKeyCache.delete(cacheKey);
        }
      });
      if (runKeyCache.size >= RUN_KEY_CACHE_MAX_ENTRIES) {
        const oldest = runKeyCache.keys().next().value;
        if (oldest !== undefined) runKeyCache.delete(oldest);
      }
    }
    runKeyCache.set(cacheKey, promise);
    // Each caller gets its own copy, so one caller mutating its key cannot
    // corrupt the cached one.
    return promise.then((key) => (key ? Buffer.from(key) : undefined));
  };

  return async function getEncryptionKeyForRun(
    run: WorkflowRun | string,
    context?: Record<string, unknown>
  ): Promise<Uint8Array | undefined> {
    const runId = typeof run === 'string' ? run : run.runId;
    const deploymentId =
      typeof run === 'string'
        ? (context?.deploymentId as string | undefined)
        : run.deploymentId;

    // Inside the Vercel serverless runtime with a local deployment key:
    // use local HKDF derivation for same-deployment or unknown-deployment runs.
    if (isServerlessRuntime) {
      if (!deploymentId || deploymentId === process.env.VERCEL_DEPLOYMENT_ID) {
        const localKey = getLocalDeploymentKey();
        if (!localKey) return undefined;
        return deriveRunKey(localKey, projectId, runId);
      }
    }

    // External context (CLI, e2e tests, web dashboard) or cross-deployment:
    // fetch the derived per-run key from the Vercel API. The API performs
    // HKDF derivation server-side so the raw deployment key never leaves
    // the API boundary. The result is cached per run; see `runKeyCache`.
    if (!deploymentId) return undefined;
    return getCachedRunKey(deploymentId, runId);
  };
}
