/**
 * Which RPC methods need write access, and the check the RPC route applies.
 *
 * The authentication layer (`auth.js`, in front of the whole UI) decides each
 * request's access and passes it in the React Router load context as `auth`.
 * Read access can load every page, including decrypted data, but cannot change
 * a run or a hook.
 */

/** The authentication decision for one request, from `auth.js`. */
export interface WebAuthContext {
  /** `local`, `none`, `jwt` or `oidc`. */
  mode: string;
  access: 'read' | 'write';
  /** The token's or session's `sub` claim. */
  subject?: string;
  email?: string;
  name?: string;
}

/**
 * RPC methods that change runs or hooks. `fetchHookToken` is among them: a
 * hook's token is enough to resume the hook through the application's own
 * webhook route.
 */
export const WRITE_RPC_METHODS: ReadonlySet<string> = new Set([
  'cancelRun',
  'bulkCancelRuns',
  'recreateRun',
  'reenqueueRun',
  'wakeUpRun',
  'resumeHook',
  'fetchHookToken',
]);

/**
 * Returns an error message when `auth` may not call `method`, or undefined
 * when it may. Without an auth decision (the package's own `react-router dev`
 * server), every method is allowed.
 */
export function rpcAccessError(
  method: string,
  auth: WebAuthContext | undefined
): string | undefined {
  if (auth?.access === 'read' && WRITE_RPC_METHODS.has(method)) {
    return `Read-only access: ${method} is not allowed.`;
  }
  return undefined;
}

/**
 * The audit line for an authenticated write, or undefined when there is no
 * one to attribute it to (no authentication, or not a write).
 */
export function rpcAuditLine(
  method: string,
  params: Record<string, unknown> | undefined,
  auth: WebAuthContext | undefined
): string | undefined {
  if (!auth || !WRITE_RPC_METHODS.has(method)) return undefined;
  if (auth.mode !== 'jwt' && auth.mode !== 'oidc') return undefined;
  const who = auth.email ?? auth.subject ?? 'unknown subject';
  const target =
    typeof params?.runId === 'string'
      ? ` runId=${params.runId}`
      : Array.isArray(params?.runIds)
        ? ` runs=${params.runIds.length}`
        : '';
  return `[workflow-web] ${who} called ${method}${target}`;
}
