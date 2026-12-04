/**
 * RPC client for calling server functions via the /api/rpc resource route.
 *
 * Uses CBOR encoding for both requests and responses to preserve
 * Uint8Array values (binary serialized data) across the wire.
 * Client-side code is responsible for hydrating/deserializing the data.
 */

import type {
  BulkCancelWorkflowRunsResult,
  Event,
  Hook,
  RunUsage,
  Step,
  WorkflowRun,
  WorkflowRunStatus,
} from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { apiBase } from '~/lib/api-base';
import type {
  EnvMap,
  HealthCheckResult,
  HookListItem,
  HookTokenResult,
  PaginatedResult,
  ResumeHookResult,
  ServerActionResult,
  StartWorkflowRunResult,
  StopSleepOptions,
  StopSleepResult,
} from '~/lib/types';

async function readRpcErrorMessage(res: Response): Promise<string | undefined> {
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/cbor')) {
    try {
      const buffer = await res.arrayBuffer();
      const errorBody = decode(new Uint8Array(buffer));
      if (typeof errorBody?.error?.message === 'string') {
        return errorBody.error.message;
      }
    } catch {
      // Fall through to generic status error
    }
    return undefined;
  }
  if (contentType.includes('text/plain')) {
    const text = (await res.text()).trim();
    return text || undefined;
  }
  return undefined;
}

async function rpc<T>(method: string, params?: any): Promise<T> {
  const res = await fetch(`${apiBase()}/api/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/cbor',
      Accept: 'application/cbor',
    },
    body: new Uint8Array(encode({ method, params: params ?? {} })),
  });
  if (!res.ok) {
    const message = await readRpcErrorMessage(res);
    throw new Error(
      message ?? `RPC call ${method} failed: ${res.status} ${res.statusText}`
    );
  }
  const buffer = await res.arrayBuffer();
  return decode(new Uint8Array(buffer));
}

// --- Data fetching functions (same signatures as the old server actions) ---

export async function fetchRuns(
  worldEnv: EnvMap,
  params: {
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    workflowName?: string;
    status?: WorkflowRunStatus;
    startTime?: string;
    endTime?: string;
  }
): Promise<ServerActionResult<PaginatedResult<WorkflowRun>>> {
  return rpc('fetchRuns', { worldEnv, params });
}

export async function fetchRun(
  worldEnv: EnvMap,
  runId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<WorkflowRun>> {
  return rpc('fetchRun', { worldEnv, runId, resolveData });
}

export async function fetchRunUsage(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<RunUsage | null>> {
  return rpc('fetchRunUsage', { worldEnv, runId });
}

export async function fetchStep(
  worldEnv: EnvMap,
  runId: string,
  stepId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<Step>> {
  return rpc('fetchStep', { worldEnv, runId, stepId, resolveData });
}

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
  return rpc('fetchEvents', { worldEnv, runId, params });
}

export async function fetchEvent(
  worldEnv: EnvMap,
  runId: string,
  eventId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<Event>> {
  return rpc('fetchEvent', { worldEnv, runId, eventId, resolveData });
}

export async function fetchEventsByCorrelationId(
  worldEnv: EnvMap,
  correlationId: string,
  params: {
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    withData?: boolean;
    /** The run the correlation id belongs to; it is unique per run, not globally. */
    runId: string;
  }
): Promise<ServerActionResult<PaginatedResult<Event>>> {
  return rpc('fetchEventsByCorrelationId', {
    worldEnv,
    correlationId,
    params,
  });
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
  return rpc('fetchHooks', { worldEnv, params });
}

export async function fetchHookToken(
  worldEnv: EnvMap,
  runId: string,
  hookId: string
): Promise<ServerActionResult<HookTokenResult>> {
  return rpc('fetchHookToken', { worldEnv, runId, hookId });
}

export async function fetchHook(
  worldEnv: EnvMap,
  hookId: string,
  resolveData: 'none' | 'all' = 'all'
): Promise<ServerActionResult<Hook>> {
  return rpc('fetchHook', { worldEnv, hookId, resolveData });
}

export async function cancelRun(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<void>> {
  return rpc('cancelRun', { worldEnv, runId });
}

export async function bulkCancelRuns(
  worldEnv: EnvMap,
  runIds: string[]
): Promise<ServerActionResult<BulkCancelWorkflowRunsResult>> {
  return rpc('bulkCancelRuns', { worldEnv, runIds });
}

export async function recreateRun(
  worldEnv: EnvMap,
  runId: string,
  deploymentId?: string
): Promise<ServerActionResult<string>> {
  return rpc('recreateRun', { worldEnv, runId, deploymentId });
}

export async function startWorkflowRun(
  worldEnv: EnvMap,
  workflowId: string,
  args: unknown[]
): Promise<ServerActionResult<StartWorkflowRunResult>> {
  return rpc('startWorkflowRun', { worldEnv, workflowId, args });
}

export async function reenqueueRun(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<void>> {
  return rpc('reenqueueRun', { worldEnv, runId });
}

export async function wakeUpRun(
  worldEnv: EnvMap,
  runId: string,
  options?: StopSleepOptions
): Promise<ServerActionResult<StopSleepResult>> {
  return rpc('wakeUpRun', { worldEnv, runId, options });
}

export async function resumeHook(
  worldEnv: EnvMap,
  token: string,
  payload: unknown
): Promise<ServerActionResult<ResumeHookResult>> {
  return rpc('resumeHook', { worldEnv, token, payload });
}

export async function fetchStreams(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<string[]>> {
  return rpc('fetchStreams', { worldEnv, runId });
}

export async function fetchWorkflowsManifest(
  worldEnv: EnvMap
): Promise<ServerActionResult<any>> {
  return rpc('fetchWorkflowsManifest', { worldEnv });
}

export async function runHealthCheck(
  worldEnv: EnvMap,
  options?: { timeout?: number }
): Promise<ServerActionResult<HealthCheckResult>> {
  return rpc('runHealthCheck', { worldEnv, options });
}

export async function getEncryptionKeyForRun(
  worldEnv: EnvMap,
  runId: string
): Promise<ServerActionResult<Uint8Array | null>> {
  return rpc('getEncryptionKeyForRun', { worldEnv, runId });
}

// Streams can't go through CBOR RPC: stream reading uses a dedicated resource
// route at /api/stream/:streamId.
