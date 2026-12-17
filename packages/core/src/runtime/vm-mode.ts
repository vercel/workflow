/**
 * VM engine selection for workflow execution.
 *
 * The Node.js `node:vm` engine is the default. The QuickJS WASM engine is
 * opt-in per run via the `runtime` start option or the `WORKFLOW_VM` env
 * var, both recorded as `executionContext.workflowVm`.
 *
 * Both engines implement the same event-replay execution model: on every
 * workflow handler invocation the workflow function is re-executed from the
 * top and the recorded event log resolves awaited primitives. The QuickJS
 * engine runs the workflow code in a QuickJS WASM VM (via quickjs-wasi)
 * instead of a `node:vm` context, which makes it usable on platforms that
 * do not implement `node:vm` (e.g. Cloudflare Workers) and is the
 * foundation for VM-memory snapshotting.
 */

import { WorkflowRuntimeError } from '@workflow/errors';
import { inspectValue } from '@workflow/utils/inspect-value';
import type { WorkflowRun } from '@workflow/world';

/**
 * Known workflow VM engines. Any other `WORKFLOW_VM` value is treated as
 * a misconfiguration and rejected at startup.
 */
export const WORKFLOW_VMS = ['node', 'quickjs'] as const;

export type WorkflowVmMode = (typeof WORKFLOW_VMS)[number];

/** The engine of a run when neither the run nor `WORKFLOW_VM` names one. */
export const DEFAULT_WORKFLOW_VM: WorkflowVmMode = 'node';

/**
 * Whether the run records its engine (`executionContext.workflowVm`), so
 * every delivery of it runs on that engine. A run that records none runs
 * on whatever `WORKFLOW_VM` says on the process that handles each delivery,
 * which can differ from one delivery to the next.
 */
export function recordsWorkflowVm(
  executionContext: Record<string, unknown> | undefined
): boolean {
  return typeof executionContext?.workflowVm === 'string';
}

/**
 * The `WORKFLOW_VM` value for QuickJS with compact snapshots. It is a setting
 * of the deployment, read when it is built and when it runs, and not an engine
 * of its own: its runs are stamped `quickjs`, like any other QuickJS run.
 */
export const COMPACT_QUICKJS = 'quickjs-compact';

/** Whether `WORKFLOW_VM` asks for QuickJS with compact snapshots. */
export function isCompactQuickJSEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.WORKFLOW_VM === COMPACT_QUICKJS;
}

/**
 * Read and validate the `WORKFLOW_VM` env var.
 *
 * Returns the configured engine, or `undefined` if unset/empty.
 * Throws {@link WorkflowRuntimeError} if the value is set but not one of
 * the known engines, since catching misconfiguration early is better than
 * silently falling back to the default.
 */
export function getWorkflowVmFromEnv(
  env: NodeJS.ProcessEnv = process.env
): WorkflowVmMode | undefined {
  const raw = env.WORKFLOW_VM;
  if (raw === undefined || raw === '') return undefined;
  if (raw === COMPACT_QUICKJS) return 'quickjs';
  if ((WORKFLOW_VMS as readonly string[]).includes(raw)) {
    return raw as WorkflowVmMode;
  }
  throw new WorkflowRuntimeError(
    `Invalid WORKFLOW_VM value: "${raw}". ` +
      `Expected one of: ${[...WORKFLOW_VMS, COMPACT_QUICKJS].join(', ')}.`
  );
}

/**
 * The engine `start()` stamps into a new run's `executionContext`: the
 * `runtime` start option when given, otherwise the calling process's
 * `WORKFLOW_VM`. Returns `undefined` when neither is set, so the run uses
 * the workflow handler's `WORKFLOW_VM` (or the default).
 *
 * Throws {@link WorkflowRuntimeError} for an unknown option or env value.
 */
export function resolveWorkflowVmForStart(
  option: unknown,
  env: NodeJS.ProcessEnv = process.env
): WorkflowVmMode | undefined {
  if (option === undefined) return getWorkflowVmFromEnv(env);
  if (
    typeof option === 'string' &&
    (WORKFLOW_VMS as readonly string[]).includes(option)
  ) {
    return option as WorkflowVmMode;
  }
  throw new WorkflowRuntimeError(
    `Invalid start() runtime option: ${inspectValue(option)}. ` +
      `Expected one of: ${WORKFLOW_VMS.join(', ')}.`
  );
}

/**
 * Whether to use the QuickJS WASM VM for a given run.
 *
 * The run's `executionContext.workflowVm` (stamped by the SDK at `start()`
 * from the `runtime` option or the client's `WORKFLOW_VM`) takes precedence so a run keeps
 * executing on the engine it started on. When the run doesn't specify an
 * engine, the `WORKFLOW_VM` env var on the workflow handler decides.
 * The default is the `node:vm` engine.
 *
 * Throws if `WORKFLOW_VM` or `executionContext.workflowVm` is set to an
 * unknown value.
 */
export function useQuickJSVm(
  workflowRun: Pick<WorkflowRun, 'executionContext'>
): boolean {
  const vmFromRun = (
    workflowRun.executionContext as { workflowVm?: string } | undefined
  )?.workflowVm;
  if (vmFromRun !== undefined) {
    if (!(WORKFLOW_VMS as readonly string[]).includes(vmFromRun)) {
      throw new WorkflowRuntimeError(
        `Invalid executionContext.workflowVm value: "${vmFromRun}". ` +
          `Expected one of: ${WORKFLOW_VMS.join(', ')}.`
      );
    }
    return vmFromRun === 'quickjs';
  }
  return (getWorkflowVmFromEnv() ?? DEFAULT_WORKFLOW_VM) === 'quickjs';
}

/**
 * Snapshot threshold the QuickJS engine uses when neither the run's
 * `executionContext` nor `WORKFLOW_SNAPSHOT_THRESHOLD` specifies one.
 * Short runs (most workflows) never reach it and so never pay the
 * snapshot cost; long-running runs stop scaling their resume cost with
 * total event-log length. Set `WORKFLOW_SNAPSHOT_THRESHOLD=0` to opt out.
 */
export const DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD = 1000;

/**
 * Read and validate the `WORKFLOW_SNAPSHOT_THRESHOLD` env var.
 *
 * The threshold is the number of processed events after which the QuickJS
 * engine persists a VM-memory snapshot at suspension, so subsequent
 * invocations restore the VM and replay only the events recorded since —
 * instead of re-executing the workflow from the top against the full log.
 *
 * When unset, the QuickJS engine uses
 * {@link DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD}. `0` explicitly disables
 * snapshotting. `1` effectively snapshots at every suspension.
 *
 * Returns the configured threshold, or `undefined` if unset/empty.
 * Throws {@link WorkflowRuntimeError} for non-integer or negative values.
 */
export function getSnapshotThresholdFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  const raw = env.WORKFLOW_SNAPSHOT_THRESHOLD;
  if (raw === undefined || raw === '') return undefined;
  // Digits only: `Number()` would also accept "1e3", "0x10" and " 5 ".
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new WorkflowRuntimeError(
      `Invalid WORKFLOW_SNAPSHOT_THRESHOLD value: "${raw}". ` +
        'Expected a non-negative integer (0 disables snapshotting).'
    );
  }
  return parsed;
}

/**
 * The snapshot threshold `start()` stamps into a new run's
 * `executionContext`: the client's `WORKFLOW_SNAPSHOT_THRESHOLD` when set,
 * otherwise {@link DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD} for QuickJS runs.
 *
 * Stamping the default (rather than leaving it implicit) matters because
 * the World keys the per-run event limit on the persisted policy: runs with
 * `workflowVm: "quickjs"` and a positive `snapshotThreshold` are exempt
 * from the default event-count ceiling. Without the stamp, a run started
 * with only `WORKFLOW_VM=quickjs` would snapshot at runtime but still be
 * failed at the ceiling.
 *
 * Throws {@link WorkflowRuntimeError} on an invalid env value.
 */
export function getSnapshotThresholdForStart(
  workflowVm: WorkflowVmMode | undefined,
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  const fromEnv = getSnapshotThresholdFromEnv(env);
  if (fromEnv !== undefined) return fromEnv;
  return workflowVm === 'quickjs'
    ? DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD
    : undefined;
}

/**
 * Resolve the snapshot threshold for a run: the run's stamped
 * `executionContext.snapshotThreshold` (set by the SDK at `start()` when
 * `WORKFLOW_SNAPSHOT_THRESHOLD` is set on the client) wins so a run keeps
 * the policy it started with; otherwise the handler's env var; otherwise
 * {@link DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD}. Only consulted by the QuickJS
 * engine.
 *
 * Throws on an invalid value. The workflow handler uses
 * {@link getSnapshotThresholdForHandler}, which doesn't.
 */
export function getSnapshotThreshold(workflowRun: WorkflowRun): number {
  return (
    getConfiguredSnapshotThreshold(workflowRun) ??
    DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD
  );
}

/**
 * The snapshot threshold explicitly configured for a run (stamped into its
 * `executionContext` or set via `WORKFLOW_SNAPSHOT_THRESHOLD` on the
 * handler), or `undefined` when the run falls back to
 * {@link DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD}.
 *
 * Throws on an invalid value.
 */
export function getConfiguredSnapshotThreshold(
  workflowRun: WorkflowRun
): number | undefined {
  const fromRun = (
    workflowRun.executionContext as { snapshotThreshold?: unknown } | undefined
  )?.snapshotThreshold;
  if (fromRun !== undefined) {
    if (
      typeof fromRun !== 'number' ||
      !Number.isInteger(fromRun) ||
      fromRun < 0
    ) {
      throw new WorkflowRuntimeError(
        `Invalid executionContext.snapshotThreshold value: "${fromRun}". ` +
          'Expected a non-negative integer.'
      );
    }
    return fromRun;
  }
  return getSnapshotThresholdFromEnv();
}

/**
 * Whether the run's snapshot threshold was explicitly configured rather
 * than falling back to {@link DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD}. Never
 * throws: an invalid value counts as configured.
 *
 * `start()` stamps the default into QuickJS runs (see
 * {@link getSnapshotThresholdForStart}), so a stamped value equal to the
 * default is treated as unconfigured unless `WORKFLOW_SNAPSHOT_THRESHOLD`
 * is also set on the handler.
 */
export function isSnapshotThresholdConfigured(
  workflowRun: WorkflowRun
): boolean {
  try {
    const configured = getConfiguredSnapshotThreshold(workflowRun);
    if (configured === undefined) return false;
    if (configured !== DEFAULT_QUICKJS_SNAPSHOT_THRESHOLD) return true;
    return getSnapshotThresholdFromEnv() !== undefined;
  } catch {
    return true;
  }
}

/**
 * {@link getSnapshotThreshold} for the workflow handler: an invalid value
 * disables snapshotting (with a warning through `onInvalid`) instead of
 * throwing. Snapshotting is an optimization, and a throw here would fail
 * every invocation of every QuickJS run on the deployment into a retry
 * loop over a config typo. `start()` still rejects an invalid client-side
 * value up front.
 */
export function getSnapshotThresholdForHandler(
  workflowRun: WorkflowRun,
  onInvalid: (message: string) => void
): number {
  try {
    return getSnapshotThreshold(workflowRun);
  } catch (err) {
    onInvalid((err as Error).message);
    return 0;
  }
}

/**
 * Whether `WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED` opts the handler into
 * persisting VM snapshots for runs without an encryption key. A snapshot is
 * executable VM state that also holds the run's in-memory data, so by
 * default the runtime only snapshots runs whose World supplies an
 * encryption key (which also authenticates the snapshot on restore).
 */
export function isUnencryptedSnapshottingAllowed(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = env.WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED;
  return raw === '1' || raw === 'true';
}
