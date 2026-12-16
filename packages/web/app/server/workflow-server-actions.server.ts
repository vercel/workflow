/**
 * Server-only module for workflow data access.
 *
 * The `.server.ts` suffix ensures Vite excludes this from client bundles.
 * These functions are called from React Router route loaders/actions.
 */

import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as workflowRunHelpers from '@workflow/core/runtime';
import {
  type HealthCheckResult,
  healthCheck,
} from '@workflow/core/runtime/helpers';
import {
  resumeHookOnWorld,
  resumeHook as resumeHookRuntime,
} from '@workflow/core/runtime/resume-hook';

import { WorkflowRunNotFoundError, WorkflowWorldError } from '@workflow/errors';
import { isVercelWorldTarget } from '@workflow/utils';
import { findWorkflowDataDir } from '@workflow/utils/check-data-dir';
import type {
  BulkCancelWorkflowRunsResult,
  Event,
  Hook,
  RunUsage,
  Step,
  WorkflowRun,
  WorkflowRunStatus,
  World,
} from '@workflow/world';
import {
  CancellationJobRequestSchema,
  USAGE_READ_FAILED,
  USAGE_READ_FAILED_MESSAGE,
  USAGE_UNAVAILABLE,
} from '@workflow/world';
import { createWorld as createLocalWorld } from '@workflow/world-local';
import { createWorld as createVercelBackendWorld } from '@workflow/world-vercel';
import type { HookListItem, HookTokenResult } from '~/lib/types';

/**
 * Environment variable map for world configuration.
 *
 * NOTE: This type is still exported for potential future use cases where
 * dynamic world configuration at runtime may be needed. Currently, the
 * @workflow/web package uses server-side environment variables exclusively
 * and does not pass EnvMap from the client. The server actions still accept
 * this parameter for backwards compatibility and future extensibility.
 */
export type EnvMap = Record<string, string | undefined>;

/**
 * Public configuration info that is safe to send to the client.
 *
 * IMPORTANT:
 * - The web UI must not be able to read arbitrary server env vars.
 * - The only env-derived data we expose is from a strict per-world allowlist.
 */
export interface PublicServerConfig {
  /** Human-readable backend name for display (e.g., "PostgreSQL", "Local", "Vercel") */
  backendDisplayName: string;
  /** The raw backend identifier (e.g., "@workflow/world-postgres", "local", "vercel") */
  backendId: string;
  /**
   * Safe, whitelisted, env-derived values.
   *
   * Keys MUST match the canonical environment variable names (e.g. "WORKFLOW_VERCEL_PROJECT").
   * This keeps configuration naming consistent across CLI + web + docs.
   */
  publicEnv: Record<string, string>;
  /**
   * Keys for env vars that are allowed/known but considered sensitive.
   * The server will NOT return their values; UIs should display `*****`.
   */
  sensitiveEnvKeys: string[];
  /**
   * Additional safe, derived info for display (never contains secrets).
   * These keys are not env var names; they are UI-friendly derived fields.
   */
  displayInfo?: Record<string, string>;
}

/**
 * Map from WORKFLOW_TARGET_WORLD value to human-readable display name
 */
function getBackendDisplayName(targetWorld: string | undefined): string {
  if (!targetWorld) return 'Local';
  switch (targetWorld) {
    case 'local':
      return 'Local';
    case 'vercel':
      return 'Vercel';
    case '@workflow/world-postgres':
    case 'postgres':
      return 'PostgreSQL';
    default:
      // For custom worlds, try to make a readable name
      if (targetWorld.startsWith('@')) {
        // Extract package name without scope for display
        const parts = targetWorld.split('/');
        return parts[parts.length - 1] || targetWorld;
      }
      return targetWorld;
  }
}

function getEffectiveBackendId(): string {
  const targetWorld = process.env.WORKFLOW_TARGET_WORLD;
  if (targetWorld) {
    return targetWorld;
  }
  // Match @workflow/core/runtime defaulting: vercel if VERCEL_DEPLOYMENT_ID is set, else local.
  return process.env.VERCEL_DEPLOYMENT_ID ? 'vercel' : 'local';
}

function getObservabilityCwd(): string {
  const raw = process.env.WORKFLOW_OBSERVABILITY_CWD;
  if (!raw) {
    return process.cwd();
  }
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

/**
 * The data directory ensureLocalWorldDataDirEnv() fell back to because none was
 * found, so that later calls keep looking for one.
 */
let fallbackLocalDataDir: string | undefined;

/**
 * Ensure local-world env is derived consistently when running `packages/web` directly.
 *
 * Without this, the UI may *display* a dataDir detected from WORKFLOW_OBSERVABILITY_CWD,
 * while the actual World reads from `WORKFLOW_LOCAL_DATA_DIR` (defaulting to `.workflow-data`
 * under the web package cwd), resulting in "no runs" even though data exists.
 */
async function ensureLocalWorldDataDirEnv(): Promise<void> {
  const current = process.env.WORKFLOW_LOCAL_DATA_DIR;
  if (current && current !== fallbackLocalDataDir) return;

  const cwd = getObservabilityCwd();
  const info = await findWorkflowDataDir(cwd);

  // Prefer a discovered workflow-data directory (e.g. `.next/workflow-data`).
  if (info.dataDir) {
    process.env.WORKFLOW_LOCAL_DATA_DIR = info.dataDir;
    fallbackLocalDataDir = undefined;
    return;
  }

  // Fall back to a canonical location under the target project directory.
  // The app may not have run a workflow yet, so look again on the next call:
  // once it creates its data directory (e.g. `.next/workflow-data`), the env
  // var changes, and with it the world cache key.
  fallbackLocalDataDir = path.resolve(cwd, '.workflow-data');
  process.env.WORKFLOW_LOCAL_DATA_DIR = fallbackLocalDataDir;
}

/**
 * Extract hostname from a database URL without exposing credentials.
 */
function extractHostnameFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Extract database name from a URL where pathname is like "/dbname".
 * (Works for postgres/mongodb-style URLs; returns undefined when not applicable.)
 */
function extractDatabaseFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    const dbName = parsed.pathname?.slice(1);
    return dbName || undefined;
  } catch {
    return undefined;
  }
}

// Keep this list in sync with `worlds-manifest.json` env + credentialsNote.
const WORLD_ENV_ALLOWLIST_BY_TARGET_WORLD: Record<string, string[]> = {
  // Official
  local: [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_LOCAL_DATA_DIR',
    'WORKFLOW_MANIFEST_PATH',
    'WORKFLOW_OBSERVABILITY_CWD',
    'PORT',
  ],
  '@workflow/world-local': [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_LOCAL_DATA_DIR',
    'WORKFLOW_MANIFEST_PATH',
    'WORKFLOW_OBSERVABILITY_CWD',
    'PORT',
  ],
  postgres: ['WORKFLOW_TARGET_WORLD', 'WORKFLOW_POSTGRES_URL'],
  '@workflow/world-postgres': [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_POSTGRES_URL',
  ],
  vercel: [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_VERCEL_ENV',
    'WORKFLOW_VERCEL_TEAM',
    'WORKFLOW_VERCEL_PROJECT',
    'WORKFLOW_VERCEL_PROJECT_NAME',
    'WORKFLOW_VERCEL_AUTH_TOKEN',
  ],
  '@workflow/world-vercel': [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_VERCEL_ENV',
    'WORKFLOW_VERCEL_TEAM',
    'WORKFLOW_VERCEL_PROJECT',
    'WORKFLOW_VERCEL_PROJECT_NAME',
    'WORKFLOW_VERCEL_AUTH_TOKEN',
  ],

  // Community (from worlds-manifest.json)
  '@workflow-worlds/starter': ['WORKFLOW_TARGET_WORLD'],
  '@workflow-worlds/turso': [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_TURSO_DATABASE_URL',
  ],
  '@workflow-worlds/mongodb': [
    'WORKFLOW_TARGET_WORLD',
    'WORKFLOW_MONGODB_URI',
    'WORKFLOW_MONGODB_DATABASE_NAME',
  ],
  '@workflow-worlds/redis': ['WORKFLOW_TARGET_WORLD', 'WORKFLOW_REDIS_URI'],
  'workflow-world-jazz': [
    'WORKFLOW_TARGET_WORLD',
    // credentialsNote:
    'JAZZ_API_KEY',
    'JAZZ_WORKER_ACCOUNT',
    'JAZZ_WORKER_SECRET',
  ],
};

function getAllowedEnvKeysForBackend(backendId: string): string[] {
  return (
    WORLD_ENV_ALLOWLIST_BY_TARGET_WORLD[backendId] ?? ['WORKFLOW_TARGET_WORLD']
  );
}

// Keep this list in sync with `worlds-manifest.json` env + credentialsNote.
//
// IMPORTANT: This is intentionally explicit (no heuristics). We only redact values for env
// vars that are known + whitelisted and that we *know* contain secrets/credentials.
const WORLD_SENSITIVE_ENV_KEYS = new Set<string>([
  // Official
  'WORKFLOW_POSTGRES_URL',
  'WORKFLOW_VERCEL_AUTH_TOKEN',

  // Community
  'WORKFLOW_TURSO_DATABASE_URL',
  'WORKFLOW_MONGODB_URI',
  'WORKFLOW_REDIS_URI',
  'JAZZ_API_KEY',
  'JAZZ_WORKER_SECRET',
]);

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== null && value !== '';
}

function deriveDbInfoForKey(
  key: string,
  value: string
): Record<string, string> | null {
  // Only attempt for URL-like strings.
  if (!value.includes(':')) return null;
  try {
    const parsed = new URL(value);
    const protocol = (parsed.protocol || '').replace(':', '');
    // file: URIs are not useful for hostname/db display
    if (protocol === 'file') return null;
    const hostname = extractHostnameFromUrl(value);
    const database = extractDatabaseFromUrl(value);
    const out: Record<string, string> = {};
    if (hostname) out[`derived.${key}.hostname`] = hostname;
    if (database) out[`derived.${key}.database`] = database;
    if (protocol) out[`derived.${key}.protocol`] = protocol;
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

async function getLocalDisplayInfo(): Promise<Record<string, string>> {
  const cwd = getObservabilityCwd();
  const dataDirInfo = await findWorkflowDataDir(cwd);
  const out: Record<string, string> = {
    'local.shortName': dataDirInfo.shortName,
    'local.projectDir': dataDirInfo.projectDir,
  };
  if (dataDirInfo.dataDir) {
    out['local.dataDirPath'] = dataDirInfo.dataDir;
  }
  return out;
}

function collectAllowedEnv(allowedKeys: string[]): {
  publicEnv: Record<string, string>;
  sensitiveEnvKeys: string[];
  derivedDisplayInfo: Record<string, string>;
} {
  const publicEnv: Record<string, string> = {};
  const sensitiveEnvKeys: string[] = [];
  const derivedDisplayInfo: Record<string, string> = {};

  for (const key of allowedKeys) {
    const value = process.env[key];
    if (!isSet(value)) continue;

    if (WORLD_SENSITIVE_ENV_KEYS.has(key)) {
      sensitiveEnvKeys.push(key);
      const derived = deriveDbInfoForKey(key, value);
      if (derived) Object.assign(derivedDisplayInfo, derived);
      continue;
    }

    publicEnv[key] = value;
  }

  return {
    publicEnv,
    sensitiveEnvKeys: Array.from(new Set(sensitiveEnvKeys)).sort(),
    derivedDisplayInfo,
  };
}

/**
 * Only advertise a destructive name-wide action for a known Vercel target.
 * Proxy requests use the server's team/project/environment. Direct requests
 * authenticate as the deployment: its target (including a custom environment)
 * is authoritative, not WORKFLOW_VERCEL_ENV or a guessed production default.
 * An injected World can point somewhere else entirely.
 */
function cancellationTarget() {
  if (hasProvidedWorld() || !isVercelWorldTarget(getEffectiveBackendId())) {
    return;
  }
  const { WORKFLOW_VERCEL_TEAM: team, WORKFLOW_VERCEL_PROJECT: project } =
    process.env;
  if (team && project) {
    const environment = process.env.WORKFLOW_VERCEL_ENV || 'production';
    return { environment, label: `${environment} (${team}/${project})` };
  }
  if (
    process.env.WORKFLOW_VERCEL_AUTH_TOKEN ||
    !process.env.VERCEL_DEPLOYMENT_ID
  ) {
    return;
  }
  const environment = process.env.VERCEL_TARGET_ENV || process.env.VERCEL_ENV;
  if (environment) return { environment, label: environment };
}

/**
 * Get public configuration info that is safe to send to the client.
 *
 * This is the ONLY server action that intentionally exposes env-derived data,
 * and that data is strictly whitelisted per world backend.
 */
export async function getPublicServerConfig(): Promise<PublicServerConfig> {
  if (hasProvidedWorld() && !process.env.WORKFLOW_TARGET_WORLD) {
    return {
      backendDisplayName: 'Custom',
      backendId: 'custom',
      publicEnv: {},
      sensitiveEnvKeys: [],
    };
  }

  const backendId = getEffectiveBackendId();
  const backendDisplayName = getBackendDisplayName(backendId);
  const allowedKeys = getAllowedEnvKeysForBackend(backendId);

  const { publicEnv, sensitiveEnvKeys, derivedDisplayInfo } =
    collectAllowedEnv(allowedKeys);

  const displayInfo: Record<string, string> = { ...derivedDisplayInfo };
  const target = cancellationTarget();
  if (target) {
    publicEnv.WORKFLOW_VERCEL_ENV = target.environment;
    displayInfo['vercel.cancellationTarget'] = target.label;
  }
  if (backendId === 'local' || backendId === '@workflow/world-local') {
    Object.assign(displayInfo, await getLocalDisplayInfo());
  }

  const config: PublicServerConfig = {
    backendDisplayName,
    backendId,
    publicEnv,
    sensitiveEnvKeys,
    displayInfo: Object.keys(displayInfo).length ? displayInfo : undefined,
  };

  // Provide defaults for commonly expected keys without revealing extra secrets.
  if (
    (backendId === 'vercel' || backendId === '@workflow/world-vercel') &&
    !publicEnv.WORKFLOW_VERCEL_ENV
  ) {
    config.publicEnv.WORKFLOW_VERCEL_ENV = 'production';
  }

  return config;
}

export interface PaginatedResult<T> {
  data: T[];
  cursor?: string;
  hasMore: boolean;
  pageInfo?: AnalyticsPageInfo;
}

/**
 * Structured error information that can be sent to the client
 */
export interface ServerActionError {
  message: string;
  // "Server" if the error originates in this file, "API" if the error originates in the World interface
  layer: 'server' | 'API';
  cause?: string;
  request?: {
    operation: string;
    params: Record<string, any>;
    status?: number;
    url?: string;
    code?: string;
  };
}

/**
 * Result wrapper for server actions that can return either data or error
 */
export type ServerActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: ServerActionError };

interface AnalyticsPageInfo {
  currentLookbackDays: number;
  maxLookbackDays: number;
  currentWindowStart: Date;
  maxWindowStart: Date;
  upgradeAvailable: boolean;
}

const OBSERVABILITY_UPGRADE_REQUIRED_CODE = 'observability-upgrade-required';
const OBSERVABILITY_UPGRADE_REQUIRED_MESSAGE =
  'This workflow observability data is outside your current plan window. Upgrade Observability Plus to view up to 30 days of workflow data.';

function getPageInfo(result: unknown): AnalyticsPageInfo | undefined {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('pageInfo' in result)
  ) {
    return undefined;
  }
  return (result as { pageInfo?: AnalyticsPageInfo }).pageInfo;
}

/**
 * Cache for World instances.
 *
 * IMPORTANT:
 * - We only cache non-vercel worlds.
 * - Cache keys are derived from **server-side** WORKFLOW_* env vars only.
 */
const worldCache = new Map<string, World>();

/**
 * The World the embedding application handed `createWorkflowWebHandler({
 * world })` (`handler.js`), which registers it under this key: an instance,
 * or a function returning one. It replaces the World built from env vars, for
 * applications whose World needs configuration env vars can't carry, such as
 * a pool with rotating credentials.
 */
const PROVIDED_WORLD_KEY = Symbol.for('@workflow/web//world');
let providedWorld: { source: unknown; world: Promise<World> } | undefined;

function hasProvidedWorld(): boolean {
  return (
    (globalThis as Record<symbol, unknown>)[PROVIDED_WORLD_KEY] !== undefined
  );
}

function getProvidedWorld(): Promise<World> | undefined {
  const source = (globalThis as Record<symbol, unknown>)[PROVIDED_WORLD_KEY];
  if (source === undefined) return undefined;
  if (providedWorld?.source !== source) {
    const world = Promise.resolve().then(() =>
      typeof source === 'function' ? source() : source
    ) as Promise<World>;
    providedWorld = { source, world };
    // A failed factory is retried on the next call.
    world.catch(() => {
      if (providedWorld?.world === world) providedWorld = undefined;
    });
  }
  return providedWorld.world;
}

function getOwnNonEmptyString(map: unknown, key: string): string | undefined {
  if (!map || typeof map !== 'object' || !Object.hasOwn(map, key)) {
    return undefined;
  }
  const value = (map as Record<string, unknown>)[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Get or create a World instance based on configuration.
 *
 * The @workflow/web UI should always pass `{}` for envMap.
 */
async function getWorldFromEnv(userEnvMap: EnvMap): Promise<World> {
  const provided = await getProvidedWorld();
  if (provided) return provided;
  const backendId = getEffectiveBackendId();
  const isVercelWorld = ['vercel', '@workflow/world-vercel'].includes(
    backendId
  );

  // For the vercel world specifically, we do not cache the world, and we only
  // apply caller-supplied project/team/env overrides when the caller also
  // supplies WORKFLOW_VERCEL_AUTH_TOKEN. Without a caller token, worldEnv is
  // ignored so the server's configured token (or CLI proxy) is always paired
  // exclusively with the server's configured project and environment.
  if (isVercelWorld) {
    const callerToken = getOwnNonEmptyString(
      userEnvMap,
      'WORKFLOW_VERCEL_AUTH_TOKEN'
    );
    if (callerToken) {
      return createVercelBackendWorld({
        token: callerToken,
        // Never route a caller-supplied token through the server's CLI proxy,
        // which would replace it with the server's own login.
        vercelApiUrl: undefined,
        projectConfig: {
          environment:
            getOwnNonEmptyString(userEnvMap, 'WORKFLOW_VERCEL_ENV') ||
            process.env.WORKFLOW_VERCEL_ENV,
          projectId:
            getOwnNonEmptyString(userEnvMap, 'WORKFLOW_VERCEL_PROJECT') ||
            process.env.WORKFLOW_VERCEL_PROJECT,
          projectName:
            getOwnNonEmptyString(userEnvMap, 'WORKFLOW_VERCEL_PROJECT_NAME') ||
            process.env.WORKFLOW_VERCEL_PROJECT_NAME,
          teamId:
            getOwnNonEmptyString(userEnvMap, 'WORKFLOW_VERCEL_TEAM') ||
            process.env.WORKFLOW_VERCEL_TEAM,
        },
      });
    }

    return createVercelBackendWorld({
      token: process.env.WORKFLOW_VERCEL_AUTH_TOKEN || undefined,
      // Set by the CLI when run as `vercel workflow`: Vercel CLI's API proxy,
      // which authenticates requests itself. Taken only from the server's own
      // environment, never from the client-provided env map, and only when no
      // token was given, since the proxy would replace it.
      vercelApiUrl: process.env.WORKFLOW_VERCEL_AUTH_TOKEN
        ? undefined
        : process.env.WORKFLOW_VERCEL_API_URL || undefined,
      projectConfig: {
        environment: process.env.WORKFLOW_VERCEL_ENV,
        projectId: process.env.WORKFLOW_VERCEL_PROJECT,
        projectName: process.env.WORKFLOW_VERCEL_PROJECT_NAME,
        teamId: process.env.WORKFLOW_VERCEL_TEAM,
      },
    });
  }

  // For other worlds, we intentionally do not trust or apply client-provided env,
  // to avoid potential security risks in self-hosted scenarios.

  // Ensure local-world reads from the same project directory the UI is inspecting.
  if (backendId === 'local' || backendId === '@workflow/world-local') {
    await ensureLocalWorldDataDirEnv();
  }

  // Cache key derived ONLY from WORKFLOW_* env vars.
  const workflowEnvEntries = Object.entries(process.env).filter(([key]) =>
    key.startsWith('WORKFLOW_')
  );
  workflowEnvEntries.sort(([a], [b]) => a.localeCompare(b));
  const cacheKey = JSON.stringify(Object.fromEntries(workflowEnvEntries));

  const cachedWorld = worldCache.get(cacheKey);
  if (cachedWorld) {
    return cachedWorld;
  }

  const world = await createWorldForBackend(backendId);
  worldCache.set(cacheKey, world);
  return world;
}

/**
 * Construct the world for the configured backend explicitly.
 *
 * `createWorld()` from `@workflow/core/runtime` is a static-injection stub:
 * framework build plugins alias it to the selected world package when the
 * user's app is built. The web UI selects its backend at runtime via env,
 * so it must construct worlds directly (mirroring the CLI's world setup).
 * The local world is a direct dependency; other world packages (e.g.
 * `@workflow/world-postgres` or community worlds) are resolved from the
 * inspected project's directory.
 */
async function createWorldForBackend(backendId: string): Promise<World> {
  if (backendId === 'local' || backendId === '@workflow/world-local') {
    // Read the key the running app wrote to its data directory, never
    // replace it: the web UI acts on that app (cancel, recreate, re-enqueue,
    // wake-up), and a new key would be one the app's routes do not hold.
    // Pass the data directory too: world-local reads its env config once, so
    // a later World would otherwise keep the first (fallback) directory.
    return createLocalWorld({
      queueAuthKey: 'read',
      dataDir: process.env.WORKFLOW_LOCAL_DATA_DIR,
    });
  }

  const cwd = getObservabilityCwd();
  let worldPath: string;
  try {
    worldPath = createRequire(path.join(cwd, 'package.json')).resolve(
      backendId,
      { paths: [cwd] }
    );
  } catch {
    throw new Error(
      `Could not resolve workflow backend package "${backendId}" from "${cwd}". ` +
        'Make sure the package is installed in the inspected project.'
    );
  }
  const mod = (await import(pathToFileURL(worldPath).href)) as {
    createWorld?: () => World | Promise<World>;
    default?: { createWorld?: () => World | Promise<World> };
  };
  // Fall back to default.createWorld for CJS packages whose named exports
  // aren't statically detectable by cjs-module-lexer.
  const createWorldFn = mod.createWorld ?? mod.default?.createWorld;
  if (typeof createWorldFn !== 'function') {
    throw new Error(
      `Workflow backend package "${backendId}" does not export createWorld().`
    );
  }
  return createWorldFn();
}

/**
 * Creates a structured error object from a caught error
 */
function createServerActionError<T>(
  error: unknown,
  operation: string,
  requestParams?: Record<string, any>
): ServerActionResult<T> {
  const err = error instanceof Error ? error : new Error(String(error));
  let errorResponse: ServerActionError;

  if (WorkflowWorldError.is(error)) {
    // API-level errors (4xx/5xx from the world backend).
    // 4xx errors are client-recoverable and shouldn't spam logs.
    const status = error.status ?? 500;
    const isClientError = status >= 400 && status < 500;
    if (!isClientError) {
      console.error(`[web-api] ${operation} error:`, err);
    }
    errorResponse = {
      message: getUserFacingErrorMessage(err, error.status, error.code),
      layer: 'API',
      cause: err.stack || err.message,
      request: {
        operation,
        params: requestParams ?? {},
        status: error.status,
        url: error.url,
        code: error.code ?? undefined,
      },
    };
  } else if (WorkflowRunNotFoundError.is(error)) {
    // Run not found — expected during polling for recently created runs.
    errorResponse = {
      message: getUserFacingErrorMessage(error, 404),
      layer: 'API',
      cause: err.stack || err.message,
      request: { operation, status: 404, params: requestParams ?? {} },
    };
  } else {
    // Unrecognized errors (e.g., world backends throwing plain Error for 4xx).
    // The error is returned to the caller — no server-side logging needed.
    errorResponse = {
      message: getUserFacingErrorMessage(err),
      layer: 'server',
      cause: err.stack || err.message,
      request: { status: 500, operation, params: requestParams ?? {} },
    };
  }

  return {
    success: false,
    error: errorResponse,
  };
}

/**
 * Converts an error into a user-facing message
 */
function getUserFacingErrorMessage(
  error: Error,
  status?: number,
  code?: string
): string {
  if (!status) {
    return `Error creating response: ${error.message}`;
  }

  if (status === 402 && code === OBSERVABILITY_UPGRADE_REQUIRED_CODE) {
    return OBSERVABILITY_UPGRADE_REQUIRED_MESSAGE;
  }

  // Check for common error patterns
  if (status === 403 || status === 401) {
    return 'Access denied. Please check your credentials and permissions.';
  }

  if (status === 404) {
    return 'The requested resource was not found.';
  }

  if (status === 500) {
    return 'Error connecting to World backend, please try again later.';
  }

  if (error.message?.includes('Network') || error.message?.includes('fetch')) {
    return 'Network error. Please check your connection and try again.';
  }

  // Return the original message for other errors
  return error.message || 'An unexpected error occurred';
}

/**
 * Helper to create successful responses.
 * Data is passed through as-is — CBOR transport preserves Uint8Array
 * and other types. Hydration happens client-side.
 */
function createResponse<T>(data: T): ServerActionResult<T> {
  return {
    success: true,
    data,
  };
}

/**
 * Fetch paginated list of workflow runs
 */
export async function fetchRuns(
  worldEnv: EnvMap,
  params: {
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    workflowName?: string;
    status?: WorkflowRunStatus;
    /**
     * Optional listing window (ISO timestamps, both required together).
     * Honored by the analytics read path, where it bounds the backend scan;
     * the runtime storage APIs have no time filter, so the fallback path
     * ignores it. Windows outside the plan's observability lookback surface
     * as a 402 `observability-upgrade-required` error.
     */
    startTime?: string;
    endTime?: string;
  }
): Promise<ServerActionResult<PaginatedResult<WorkflowRun>>> {
  const {
    cursor,
    sortOrder = 'desc',
    limit = 10,
    workflowName,
    status,
    startTime,
    endTime,
  } = params;
  try {
    const world = await getWorldFromEnv(worldEnv);
    // Prefer the metadata-only analytics read path when the backend provides
    // one; fall back to the runtime storage API otherwise.
    const result = world.analytics
      ? await world.analytics.runs.list({
          ...(workflowName ? { workflowName } : {}),
          ...(status ? { status } : {}),
          ...(startTime && endTime ? { startTime, endTime } : {}),
          pagination: { cursor, limit, sortOrder },
        })
      : await world.runs.list({
          ...(workflowName ? { workflowName } : {}),
          ...(status ? { status } : {}),
          pagination: { cursor, limit, sortOrder },
          resolveData: 'none',
        });
    return createResponse({
      data: result.data as unknown as WorkflowRun[],
      cursor: result.cursor ?? undefined,
      hasMore: result.hasMore,
      pageInfo: getPageInfo(result),
    });
  } catch (error) {
    return createServerActionError<PaginatedResult<WorkflowRun>>(
      error,
      'world.runs.list',
      params
    );
  }
}

/**
 * Fetch a single workflow run with full data
 */
export async function fetchRun(
  worldEnv: EnvMap,
  runId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<WorkflowRun>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const run = await world.runs.get(runId, { resolveData });
    return createResponse(run as WorkflowRun);
  } catch (error) {
    return createServerActionError<WorkflowRun>(error, 'world.runs.get', {
      runId,
      resolveData,
    });
  }
}

/** Whether `error` carries the World error `code`. */
function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Fetch a run's usage (events, retries, data written), counted over its
 * whole log by the World. `null` when the World does not compute usage
 * (world-local does; world-vercel only with
 * `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1`), so the UI shows nothing rather
 * than a count of the events it happened to load.
 */
export async function fetchRunUsage(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<RunUsage | null>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    // A World written against the earlier interface has only the deprecated
    // `experimental_usage`.
    const usage = world.analytics?.usage ?? world.experimental_usage;
    if (!usage) return createResponse(null);
    return createResponse(await usage.getRun(runId));
  } catch (error) {
    // The World has usage but its backend doesn't yet: the same as no usage,
    // so the page shows none and stops asking.
    if (hasErrorCode(error, USAGE_UNAVAILABLE)) return createResponse(null);
    // The backend supports usage but couldn't read it this time: an error
    // the page shows as is, with its code, so it offers to try again.
    if (hasErrorCode(error, USAGE_READ_FAILED)) {
      const err = error as Error;
      return {
        success: false,
        error: {
          message: USAGE_READ_FAILED_MESSAGE,
          layer: 'API',
          // The message only: a stack would show server paths in the page.
          cause: err.message,
          request: {
            operation: 'world.analytics.usage.getRun',
            params: { runId },
            code: USAGE_READ_FAILED,
          },
        },
      };
    }
    return createServerActionError<RunUsage | null>(
      error,
      'world.analytics.usage.getRun',
      { runId }
    );
  }
}

/**
 * Fetch a single step with full data
 */
export async function fetchStep(
  worldEnv: EnvMap,
  runId: string,
  stepId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<Step>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const step = await world.steps.get(runId, stepId, { resolveData });
    return createResponse(step as Step);
  } catch (error) {
    return createServerActionError<Step>(error, 'world.steps.get', {
      runId,
      stepId,
      resolveData,
    });
  }
}

/**
 * Fetch paginated list of events for a run
 */
export async function fetchEvents(
  worldEnv: EnvMap,
  runId: string,
  params: {
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    withData?: boolean;
  }
): Promise<ServerActionResult<PaginatedResult<Event>>> {
  const { cursor, sortOrder = 'asc', limit = 1000, withData = false } = params;
  try {
    const world = await getWorldFromEnv(worldEnv);
    // Run-scoped, so it reads storage rather than analytics. The analytics
    // namespace is a metadata mirror with a shorter retention window and
    // asynchronous ingestion, so it returned an empty list for a run older
    // than that window and could trail a run still executing. This listing
    // backs both the trace viewer and the events tab.
    const result = await world.events.list({
      runId,
      pagination: { cursor, limit, sortOrder },
      resolveData: withData ? 'all' : 'none',
    });
    return createResponse({
      data: result.data as unknown as Event[],
      cursor: result.cursor ?? undefined,
      hasMore: result.hasMore,
      pageInfo: getPageInfo(result),
    });
  } catch (error) {
    return createServerActionError<PaginatedResult<Event>>(
      error,
      'world.events.list',
      {
        runId,
        ...params,
      }
    );
  }
}

/**
 * Fetch a single event by run ID and event ID
 */
export async function fetchEvent(
  worldEnv: EnvMap,
  runId: string,
  eventId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<Event>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const event = await world.events.get(runId, eventId, { resolveData });
    return createResponse(event as Event);
  } catch (error) {
    return createServerActionError<Event>(error, 'world.events.get', {
      runId,
      eventId,
      resolveData,
    });
  }
}

/**
 * Fetch paginated events for a step correlation ID.
 */
export async function fetchEventsByCorrelationId(
  worldEnv: EnvMap,
  correlationId: string,
  params: {
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    withData?: boolean;
    /**
     * The run the correlation id belongs to. A correlation id is unique per
     * run, not globally — a slot-numbered run numbers its own steps — so the
     * search is always made from a run's page and names it.
     */
    runId: string;
  }
): Promise<ServerActionResult<PaginatedResult<Event>>> {
  const {
    cursor,
    sortOrder = 'asc',
    limit = 100,
    withData = false,
    runId,
  } = params;
  try {
    const world = await getWorldFromEnv(worldEnv);
    // Run-scoped, so it reads storage — see `fetchEvents` for why the
    // analytics path was withdrawn. `runId` is required, which keeps the
    // answer scoped to one run: a correlation id is unique within its run,
    // not across runs.
    const result = await world.events.listByCorrelationId({
      correlationId,
      runId,
      pagination: { cursor, limit, sortOrder },
      resolveData: withData ? 'all' : 'none',
    });
    return createResponse({
      data: result.data as unknown as Event[],
      cursor: result.cursor ?? undefined,
      hasMore: result.hasMore,
      pageInfo: getPageInfo(result),
    });
  } catch (error) {
    return createServerActionError<PaginatedResult<Event>>(
      error,
      'world.events.listByCorrelationId',
      {
        correlationId,
        ...params,
      }
    );
  }
}

/**
 * Fetch paginated list of hooks
 */
export function hookToListItem(hook: Hook): HookListItem {
  const { token: _token, ...hookListItem } = hook;
  return hookListItem;
}

export async function fetchHooks(
  worldEnv: EnvMap,
  params: {
    runId?: string;
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
  }
): Promise<ServerActionResult<PaginatedResult<HookListItem>>> {
  const { runId, cursor, sortOrder = 'desc', limit = 10 } = params;
  try {
    const world = await getWorldFromEnv(worldEnv);
    // Prefer the metadata-only analytics read path when the backend provides
    // one and the run scope required by analytics is present. The hook list is
    // metadata only — the secret `token` is fetched on demand per hook via
    // `fetchHookToken` for the copy-token and resume affordances — so the list
    // never carries it.
    if (world.analytics && runId) {
      const result = await world.analytics.hooks.list({
        runId,
        pagination: { cursor, limit, sortOrder },
      });
      return createResponse({
        data: result.data as unknown as HookListItem[],
        cursor: result.cursor ?? undefined,
        hasMore: result.hasMore,
        pageInfo: getPageInfo(result),
      });
    }
    const result = await world.hooks.list({
      ...(runId ? { runId } : {}),
      pagination: { cursor, limit, sortOrder },
      resolveData: 'none',
    });
    return createResponse({
      data: result.data.map(hookToListItem),
      cursor: result.cursor ?? undefined,
      hasMore: result.hasMore,
      pageInfo: getPageInfo(result),
    });
  } catch (error) {
    return createServerActionError<PaginatedResult<HookListItem>>(
      error,
      'world.hooks.list',
      params
    );
  }
}

/**
 * Fetch a single hook's secret token on demand.
 *
 * Hook list rows are metadata-only; the token is read from the runtime storage
 * API one hook at a time, only when the user reveals/copies it or resumes the
 * hook. This keeps the secret out of bulk list responses.
 */
export async function fetchHookToken(
  worldEnv: EnvMap,
  runId: string,
  hookId: string
): Promise<ServerActionResult<HookTokenResult>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const hook = await world.hooks.get(hookId, { resolveData: 'none' });
    return createResponse({ token: hook.token });
  } catch (error) {
    return createServerActionError<HookTokenResult>(error, 'world.hooks.get', {
      runId,
      hookId,
    });
  }
}

/**
 * Fetch a single hook with full data
 */
export async function fetchHook(
  worldEnv: EnvMap,
  hookId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<Hook>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const hook = await world.hooks.get(hookId, { resolveData });
    return createResponse(hook as Hook);
  } catch (error) {
    return createServerActionError<Hook>(error, 'world.hooks.get', {
      hookId,
      resolveData,
    });
  }
}

/**
 * Cancel a workflow run
 */
export async function cancelRun(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<void>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    await workflowRunHelpers.cancelRun(world, runId);
    return createResponse(undefined);
  } catch (error) {
    return createServerActionError<void>(error, 'world.events.create', {
      runId,
    });
  }
}

/**
 * Bulk-cancel workflow runs in a single operation.
 *
 * Delegates to `cancelRuns`, which uses the world's native batch endpoint when
 * available and otherwise falls back to bounded-concurrency single-run
 * cancellation. Per-run outcomes are reported in the returned summary rather
 * than thrown, so a partial failure still resolves.
 */
export async function bulkCancelRuns(
  worldEnv: EnvMap,
  runIds: string[]
): Promise<ServerActionResult<BulkCancelWorkflowRunsResult>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const result = await workflowRunHelpers.cancelRuns(world, runIds);
    return createResponse(result);
  } catch (error) {
    return createServerActionError<BulkCancelWorkflowRunsResult>(
      error,
      'world.runs.cancelMany',
      { runIdCount: runIds.length }
    );
  }
}

/**
 * The target is an assertion about the confirmation shown, never a routing
 * instruction. Do not accept worldEnv or drop a narrower selection here.
 */
export async function startCancellationJob(
  params: Record<string, unknown>
): Promise<ServerActionResult<string>> {
  const { target, ...request } = params;
  const scope = cancellationTarget();
  if (!scope || target !== scope.label) {
    return {
      success: false,
      error: {
        layer: 'server',
        message:
          'Cancellation target unavailable or changed. Reload and check the environment.',
      },
    };
  }
  const parsed = CancellationJobRequestSchema.safeParse(request);
  if (
    !parsed.success ||
    !('workflowName' in parsed.data) ||
    'limit' in parsed.data ||
    'cancelReason' in parsed.data
  ) {
    return {
      success: false,
      error: {
        layer: 'server',
        message: 'Provide only an exact workflow name and a submission key.',
      },
    };
  }
  try {
    const job = await workflowRunHelpers.startCancellationJob(
      await getWorldFromEnv({}),
      {
        ...parsed.data,
        cancelReason: 'Cancelled via Workflow Web UI',
      }
    );
    return createResponse(job.jobId);
  } catch (error) {
    return createServerActionError<string>(
      error,
      'world.cancellationJobs.start'
    );
  }
}

/** The read-only progress route uses the same server-side target as submission. */
export async function getCancellationJob(jobId: string) {
  if (!cancellationTarget()) return;
  return workflowRunHelpers.getCancellationJob(
    await getWorldFromEnv({}),
    jobId
  );
}

/**
 * Start a new workflow run.
 *
 * This requires the ID of an existing run of which to re-use the deployment ID of.
 */
export async function recreateRun(
  worldEnv: EnvMap,
  runId: string,
  deploymentId?: string
): Promise<ServerActionResult<string>> {
  try {
    const world = await getWorldFromEnv({ ...worldEnv });
    const newRunId = await workflowRunHelpers.recreateRunFromExisting(
      world,
      runId,
      {
        deploymentId,
      }
    );
    return createResponse(newRunId);
  } catch (error) {
    return createServerActionError<string>(error, 'recreateRun', { runId });
  }
}

/**
 * Re-enqueue a workflow run.
 *
 * This re-enqueues the workflow orchestration layer. It's a no-op unless the workflow
 * got stuck due to an implementation issue in the World. Useful for debugging custom Worlds.
 */
export async function reenqueueRun(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<void>> {
  try {
    const world = await getWorldFromEnv({ ...worldEnv });
    await workflowRunHelpers.reenqueueRun(world, runId);
    return createResponse(undefined);
  } catch (error) {
    return createServerActionError<void>(error, 'reenqueueRun', { runId });
  }
}

export interface StopSleepResult {
  /** Number of pending sleeps that were stopped */
  stoppedCount: number;
}

export interface StopSleepOptions {
  /**
   * Optional list of specific correlation IDs to target.
   * If provided, only these sleep calls will be interrupted.
   * If not provided, all pending sleep calls will be interrupted.
   */
  correlationIds?: string[];
}

/**
 * Wake up a workflow run by interrupting pending sleep() calls.
 *
 * This finds wait_created events without matching wait_completed events,
 * creates wait_completed events for them, and then re-enqueues the run.
 *
 * @param worldEnv - Environment configuration for the World
 * @param runId - The run ID to wake up
 * @param options - Optional settings to narrow down targeting (specific correlation IDs)
 */
export async function wakeUpRun(
  worldEnv: EnvMap,
  runId: string,
  options?: StopSleepOptions
): Promise<ServerActionResult<StopSleepResult>> {
  try {
    const world = await getWorldFromEnv({ ...worldEnv });
    const result = await workflowRunHelpers.wakeUpRun(world, runId, options);
    return createResponse(result);
  } catch (error) {
    return createServerActionError<StopSleepResult>(error, 'wakeUpRun', {
      runId,
      correlationIds: options?.correlationIds,
    });
  }
}

export interface ResumeHookResult {
  /** The hook ID that was resumed */
  hookId: string;
  /** The run ID associated with the hook */
  runId: string;
}

/**
 * Resume a hook by sending a payload.
 *
 * This sends a payload to a hook identified by its token, which resumes
 * the associated workflow run. The payload will be available as the return
 * value of the `createHook()` call in the workflow.
 *
 * @param worldEnv - Environment configuration for the World
 * @param token - The hook token
 * @param payload - The JSON payload to send to the hook
 */
export async function resumeHook(
  worldEnv: EnvMap,
  token: string,
  payload: unknown
): Promise<ServerActionResult<ResumeHookResult>> {
  try {
    // Initialize the world so resumeHookRuntime can access it
    const world = await getWorldFromEnv({ ...worldEnv });

    const hook = getProvidedWorld()
      ? await resumeHookOnWorld(world, token, payload)
      : await resumeHookRuntime(token, payload);

    return createResponse({
      hookId: hook.hookId,
      runId: hook.runId,
    });
  } catch (error) {
    return createServerActionError<ResumeHookResult>(error, 'resumeHook', {
      token,
    });
  }
}

const CHUNKS_PAGE_SIZE = 500;

export interface StreamChunksResult {
  buffer: Uint8Array;
  /** Cursor the client should send back on the next poll to resume, or null */
  cursor: string | null;
  /** Whether the stream is fully closed (no more chunks will ever be written) */
  done: boolean;
}

/**
 * Fetch stream chunks using paginated batch API.
 *
 * When `startCursor` is provided, only chunks after that position are
 * returned — used for incremental polling so previously-seen data is
 * never re-transferred. Returns a `cursor` the client passes back on
 * the next request.
 */
export async function readStreamChunksServerAction(
  env: EnvMap,
  streamId: string,
  runId: string,
  startCursor?: string
): Promise<StreamChunksResult | ServerActionError> {
  try {
    const world = await getWorldFromEnv(env);
    const allChunks: Uint8Array[] = [];
    let pageCursor: string | undefined = startCursor;
    let streamDone = false;
    // Track the last non-null cursor so we can resume from the start of
    // the final page on the next poll. When getChunks returns
    // cursor=null we've exhausted all pages, but this saved cursor lets
    // the client re-fetch only the last page + any new chunks.
    let resumeCursor: string | null = startCursor ?? null;

    do {
      const result = await world.streams.getChunks(runId, streamId, {
        limit: CHUNKS_PAGE_SIZE,
        cursor: pageCursor,
      });

      for (const chunk of result.data) {
        allChunks.push(chunk.data);
      }

      streamDone = result.done;
      if (result.cursor) {
        resumeCursor = result.cursor;
      }
      pageCursor = result.cursor ?? undefined;
    } while (pageCursor);

    let totalSize = 0;
    for (const chunk of allChunks) {
      totalSize += chunk.length;
    }

    const body = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of allChunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }

    return { buffer: body, cursor: resumeCursor, done: streamDone };
  } catch (error) {
    const actionError = createServerActionError(
      error,
      'world.streams.getChunks',
      { streamId, runId }
    );
    if (!actionError.success) {
      return actionError.error;
    }
    throw new Error();
  }
}

/**
 * List all stream IDs for a run
 */
export async function fetchStreams(
  env: EnvMap,
  runId: string
): Promise<ServerActionResult<string[]>> {
  try {
    const world = await getWorldFromEnv(env);
    const streams = await world.streams.list(runId);
    return createResponse(streams);
  } catch (error) {
    return createServerActionError<string[]>(error, 'world.streams.list', {
      runId,
    });
  }
}

/**
 * Fetch the workflows manifest from the workflow route directory
 * The manifest is generated at build time and contains static structure info about workflows
 *
 * Configuration priority:
 * 1. WORKFLOW_MANIFEST_PATH - explicit path to the manifest file
 * 2. WORKFLOW_LOCAL_DATA_DIR - local world data directory (manifest.json)
 * 3. Standard Next.js app router locations (app/.well-known/workflow/v1/manifest.json)
 * 4. WORKFLOW_EMBEDDED_DATA_DIR - legacy data directory
 */
export async function fetchWorkflowsManifest(
  _worldEnv: EnvMap
): Promise<ServerActionResult<any>> {
  // Ensure local-world data dir is derived when running packages/web directly.
  await ensureLocalWorldDataDirEnv();

  const cwd = getObservabilityCwd();

  // Helper to resolve path (absolute or relative to cwd)
  const resolvePath = (p: string) =>
    path.isAbsolute(p) ? p : path.join(cwd, p);

  // Build list of paths to try, in priority order
  const manifestPaths: string[] = [];

  // 1. Explicit manifest path configuration (highest priority)
  if (process.env.WORKFLOW_MANIFEST_PATH) {
    manifestPaths.push(resolvePath(process.env.WORKFLOW_MANIFEST_PATH));
  }

  // 2. Local world data directory manifest
  if (process.env.WORKFLOW_LOCAL_DATA_DIR) {
    const localDataDir = resolvePath(process.env.WORKFLOW_LOCAL_DATA_DIR);
    manifestPaths.push(path.join(localDataDir, 'manifest.json'));

    // When local data lives in `.next/workflow-data`, the manifest is typically
    // generated under the project app router path, not inside the data dir.
    const localInfo = await findWorkflowDataDir(localDataDir);
    manifestPaths.push(
      path.join(
        localInfo.projectDir,
        'app/.well-known/workflow/v1/manifest.json'
      ),
      path.join(
        localInfo.projectDir,
        'src/app/.well-known/workflow/v1/manifest.json'
      )
    );
  }

  // 3. Standard Next.js app router locations
  manifestPaths.push(
    path.join(cwd, 'app/.well-known/workflow/v1/manifest.json'),
    path.join(cwd, 'src/app/.well-known/workflow/v1/manifest.json')
  );

  // 4. Legacy data directory locations
  if (process.env.WORKFLOW_EMBEDDED_DATA_DIR) {
    manifestPaths.push(
      path.join(
        resolvePath(process.env.WORKFLOW_EMBEDDED_DATA_DIR),
        'manifest.json'
      )
    );
  }

  // Try each path until we find the manifest
  for (const manifestPath of manifestPaths) {
    try {
      const content = await fs.readFile(manifestPath, 'utf-8');
      const manifest = JSON.parse(content);
      return createResponse(manifest);
    } catch (_err) {
      // Continue to next path
    }
  }

  // If no manifest found, return an empty manifest
  // This allows the UI to work without workflows graph data
  return createResponse({
    version: '1.0.0',
    steps: {},
    workflows: {},
  });
}

/**
 * Run a queue-based health check on a workflow endpoint.
 *
 * This sends a health check message through the Queue infrastructure,
 * bypassing Vercel Deployment Protection. The endpoint processes the
 * message and writes a response to a stream, which we then read to
 * verify the endpoint is healthy.
 *
 * @param worldEnv - Environment configuration for the World
 * @param options - Optional configuration (timeout in ms)
 */
export async function runHealthCheck(
  worldEnv: EnvMap,
  options?: { timeout?: number }
): Promise<ServerActionResult<HealthCheckResult>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    const result = await healthCheck(world, options);
    return createResponse({
      ...result,
    });
  } catch (error) {
    // For health check failures, we want to return success=true with healthy=false
    // so the UI can display the error properly, rather than propagating the server
    // action error. This allows the health check result to be parsed by the UI
    // even when the endpoint is down or unreachable.
    const errorMessage = error instanceof Error ? error.message : String(error);
    return createResponse({
      healthy: false,
      error: errorMessage,
      latencyMs: undefined,
    });
  }
}

// ---------------------------------------------------------------------------
// Encryption key retrieval for client-side decryption
// ---------------------------------------------------------------------------

/**
 * Retrieve the encryption key for a specific run.
 *
 * The World resolves the per-run AES-256 key (including HKDF derivation
 * and cross-deployment key retrieval). The raw key bytes are returned
 * to the browser for client-side decryption via core's AES-GCM.
 */
export async function getEncryptionKeyForRun(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<Uint8Array | null>> {
  try {
    const world = await getWorldFromEnv(worldEnv);
    if (!world.getEncryptionKeyForRun) {
      return createResponse(null);
    }
    // The key lookup needs only the run's deploymentId, which survives
    // `resolveData: 'none'`; the default ('all') would make the World resolve
    // the run's whole input and output just to hand back that one field.
    const { deploymentId } = await world.runs.get(runId, {
      resolveData: 'none',
    });
    const key = await world.getEncryptionKeyForRun(runId, { deploymentId });
    return createResponse(key ?? null);
  } catch (error) {
    return createServerActionError<Uint8Array | null>(
      error,
      'getEncryptionKeyForRun',
      { runId }
    );
  }
}
