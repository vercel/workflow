import { z } from 'zod';
import { type SerializedData, SerializedDataSchema } from './serialization.js';
import type { PaginationOptions, ResolveData } from './shared.js';
import { StartHookSchema } from './start-hook.js';

// Workflow run schemas
export const WorkflowRunStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;
export const TerminalWorkflowRunStatusSchema = WorkflowRunStatusSchema.extract([
  'completed',
  'failed',
  'cancelled',
] as const);
export type TerminalWorkflowRunStatus = z.infer<
  typeof TerminalWorkflowRunStatusSchema
>;
export const TERMINAL_WORKFLOW_RUN_STATUSES =
  TerminalWorkflowRunStatusSchema.options;

export function isTerminalWorkflowRunStatus(
  status: string
): status is TerminalWorkflowRunStatus {
  return TERMINAL_WORKFLOW_RUN_STATUSES.includes(
    status as TerminalWorkflowRunStatus
  );
}

/**
 * Base schema for the Workflow runs. Prefer using WorkflowRunSchema
 * which implements a discriminatedUnion for various states.
 *
 * Note: input/output use SerializedDataSchema to support both:
 * - specVersion >= 2: Uint8Array (binary devalue format)
 * - specVersion 1: any (legacy JSON format)
 */
export const WorkflowRunBaseSchema = z.object({
  runId: z.string(),
  status: WorkflowRunStatusSchema,
  deploymentId: z.string(),
  /**
   * The machine-readable name of the workflow function.
   *
   * This field contains a structured identifier like `workflow//./src/workflows/order//processOrder`
   * that encodes the workflow's module specifier and function name.
   *
   * Use `parseWorkflowName()` from `@workflow/utils/parse-name` to extract:
   * - `shortName`: User-friendly display name (e.g., `"processOrder"`)
   * - `moduleSpecifier`: The module path or package (e.g., `"./src/workflows/order"`)
   * - `functionName`: The full function path (e.g., `"processOrder"`)
   *
   * @example
   * ```ts
   * import { parseWorkflowName } from "@workflow/utils/parse-name";
   *
   * const parsed = parseWorkflowName(run.workflowName);
   * // parsed.shortName → "processOrder"
   * // parsed.moduleSpecifier → "./src/workflows/order"
   * ```
   */
  workflowName: z.string(),
  // Optional in database for backward compatibility, defaults to 1 (legacy) when reading
  specVersion: z.number().optional(),
  executionContext: z.record(z.string(), z.any()).optional(),
  input: SerializedDataSchema.optional(),
  output: SerializedDataSchema.optional(),
  /**
   * A dynamic run's workflow VM code, serialized through the run-payload
   * pipeline. Compression is conditional on protocol support and benefit;
   * encryption is conditional on the World supplying run key material.
   * Replay reads this opaque payload from the run rather than creation events.
   */
  dynamicWorkflowCode: SerializedDataSchema.optional(),
  /**
   * The thrown value from a run_failed event, serialized via the workflow
   * serialization pipeline. To display the error to a user, hydrate it via
   * `hydrateRunError` (with the encryption key if encryption is enabled).
   * Observability tools cannot view the error without going through the
   * decryption + hydration pipeline.
   */
  error: SerializedDataSchema.optional(),
  /**
   * The high-level error category (USER_ERROR, RUNTIME_ERROR, etc.) from a
   * run_failed event. Kept as plaintext metadata for routing and filtering
   * without needing to decrypt the full error payload.
   */
  errorCode: z.string().optional(),
  /**
   * Plaintext string-string metadata attached to the run via
   * `setAttributes()` (or, in the future, materialized
   * from `attr_set` events). Stored unencrypted alongside other
   * plaintext fields so observability surfaces can read it without
   * going through the decryption pipeline.
   *
   * Defaults to `{}` after schema parsing so consumers always receive
   * a record regardless of world. World adapters need not initialize
   * the field on disk: `world-local` JSON files written before this
   * field existed, and rows from any other adapter that omits the
   * column, both read as `{}` after Zod parses them.
   *
   * EXPERIMENTAL (MVP): the full Workflow Attributes feature replaces
   * the direct-mutation MVP path with an event-sourced model. See
   * the attributes-mvp changelog entry.
   */
  attributes: z.record(z.string(), z.string()).default({}),
  /**
   * The run's X25519 public key, base64-encoded (~44 chars).
   *
   * Lets any party that can read this run seal a payload *to* it without
   * being able to read the run's data. This is used for cross-run writes
   * such as a hook resumption from another deployment, or a child workflow
   * writing into a forwarded stream. The matching private scalar is never
   * stored: it is re-derived on demand from the deployment's own key
   * material, so this field is not secret and its presence does not weaken
   * the run's confidentiality.
   *
   * Stamped at run creation by SDKs that support sealed (`encp`) envelopes.
   * **Presence is the writer-side gate**: a run only carries a public key if
   * the runtime that created it could also open sealed payloads, and runs are
   * pinned to their creating deployment. Writers therefore seal iff this
   * field is set, and otherwise fall back to fetching the symmetric per-run
   * key. Absent on runs created by older SDKs, and on worlds that do not
   * implement `getEncryptionKeyForRun` (encryption disabled).
   */
  encryptionPublicKey: z.string().optional(),
  /**
   * The start Hook this run was admitted with through `start({ experimental_hook })`,
   * echoed by a World that admitted it (see `start-hook.ts`), with its
   * `hookId` (`startHookId(runId)`). Required on the `run_created` response,
   * on `runs.get` and on the `run_started` response. Never forwarded when a
   * run is re-run: a re-run is a new run by intent.
   */
  startHook: StartHookSchema.optional(),
  expiredAt: z.coerce.date().optional(),
  startedAt: z.coerce.date().optional(),
  completedAt: z.coerce.date().optional(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// Discriminated union based on status
export const WorkflowRunSchema = z.discriminatedUnion('status', [
  // Non-final states
  WorkflowRunBaseSchema.extend({
    status: z.enum(['pending', 'running']),
    output: z.undefined().optional(),
    error: z.undefined().optional(),
    completedAt: z.undefined().optional(),
  }),
  // Cancelled state
  WorkflowRunBaseSchema.extend({
    status: z.literal('cancelled'),
    output: z.undefined().optional(),
    error: z.undefined().optional(),
    completedAt: z.coerce.date(),
  }),
  // Completed state - output can be v1 or v2 format
  WorkflowRunBaseSchema.extend({
    status: z.literal('completed'),
    output: SerializedDataSchema.optional(),
    error: z.undefined().optional(),
    completedAt: z.coerce.date(),
  }),
  // Failed state
  WorkflowRunBaseSchema.extend({
    status: z.literal('failed'),
    output: z.undefined().optional(),
    error: SerializedDataSchema.optional(),
    completedAt: z.coerce.date(),
  }),
]);

// Inferred types
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;
/** A workflow run with its first start time materialized. */
export type StartedWorkflowRun = WorkflowRun & { startedAt: Date };

/**
 * WorkflowRun with its payload fields excluded (when resolveData='none'):
 * input, output, and a dynamic run's stored workflow code.
 * Used for listing runs without fetching the full serialized data.
 */
export type WorkflowRunWithoutData = Omit<
  WorkflowRun,
  'input' | 'output' | 'dynamicWorkflowCode'
> & {
  input: undefined;
  output: undefined;
  dynamicWorkflowCode?: undefined;
};

// Request types
export interface CreateWorkflowRunRequest {
  deploymentId: string;
  workflowName: string;
  input: SerializedData;
  executionContext?: SerializedData;
  specVersion?: number;
  /** Plaintext attributes to seed when the run is created. */
  attributes?: Record<string, string>;
}

export interface GetWorkflowRunParams {
  resolveData?: ResolveData;
}

/**
 * Params for the optional `runs.waitForTerminalStatus` long poll.
 */
export interface WaitForTerminalRunStatusParams extends GetWorkflowRunParams {
  /**
   * How long the caller is willing to wait, in milliseconds. Treat it as an
   * upper bound on the wait, not a promise about the duration: the call
   * resolves as soon as the run is terminal, and a World may also resolve
   * early with a non-terminal snapshot (see
   * {@link Storage.runs.waitForTerminalStatus}).
   *
   * Implementations clamp this to whatever their backend can hold open.
   */
  timeoutMs?: number;

  /**
   * Abandon the wait when this signal aborts. Implementations that cannot
   * observe it may ignore it; callers must not rely on it to bound the call.
   */
  signal?: AbortSignal;
}

export interface ListWorkflowRunsParams {
  workflowName?: string;
  /**
   * Filter by run status. Accepts a single status or an array of statuses;
   * with an array, runs matching *any* of the listed statuses are returned.
   * The array form lets callers express set filters (e.g. "not terminal")
   * without restating the status vocabulary in application code — see
   * `TERMINAL_WORKFLOW_RUN_STATUSES` for the complement.
   *
   * **Empty-array semantics:** `status: []` matches no runs (mirrors SQL
   * `IN ()`). To leave the filter unset, omit the field entirely — that
   * behaviour is unchanged from single-status callers.
   */
  status?: WorkflowRunStatus | WorkflowRunStatus[];
  /**
   * Only runs whose attributes hold every listed key with exactly the listed
   * value: keys are ANDed, values compared as exact strings. Combines with
   * `workflowName`, `status` and pagination, which page over the matching
   * runs only.
   *
   * `attributes: {}` is no filter, the same as omitting the field.
   *
   * Requires `WorldCapabilities.runAttributeFilter`. A World without it
   * refuses a non-empty filter with a `WorkflowWorldError`
   * (`code: 'INVALID_ARGUMENT'`, `field: 'attributes'`) and never ignores it.
   *
   * Only runs the World still stores are found: a run removed by retention
   * or cleanup is not, whatever attributes it had.
   */
  attributes?: Record<string, string>;
  pagination?: PaginationOptions;
  resolveData?: ResolveData;
}

/**
 * Whether `attributes` asks `runs.list` to filter (`{}` and `undefined` do
 * not).
 */
export function hasRunAttributeFilter(
  attributes: Record<string, string> | undefined
): attributes is Record<string, string> {
  return attributes !== undefined && Object.keys(attributes).length > 0;
}

export interface CancelWorkflowRunParams {
  resolveData?: ResolveData;
}

/**
 * Maximum number of run IDs that a single bulk cancellation request may
 * carry. Kept small enough that the backend can process one request
 * synchronously without an asynchronous job or cursor.
 */
export const BULK_CANCEL_MAX_RUN_IDS = 500;

/**
 * Request payload for cancelling many runs in a single operation.
 *
 * `runIds` must contain 1–{@link BULK_CANCEL_MAX_RUN_IDS} unique IDs.
 * `cancelReason` (max 512 chars) is recorded on each run_cancelled event,
 * mirroring the single-run {@link CancelRunOptions.cancelReason}.
 */
export const BulkCancelWorkflowRunsRequestSchema = z.object({
  runIds: z
    .array(z.string())
    .min(1)
    .max(BULK_CANCEL_MAX_RUN_IDS)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'runIds must not contain duplicates',
    }),
  cancelReason: z.string().max(512).optional(),
});
export type BulkCancelWorkflowRunsRequest = z.infer<
  typeof BulkCancelWorkflowRunsRequestSchema
>;

/**
 * Per-run outcome of a bulk cancellation.
 *
 * - `cancelled`: the run was transitioned to cancelled by this request.
 * - `already_cancelled`: the run was already cancelled (idempotent success).
 * - `not_cancellable`: the run is in a terminal, non-cancellable state
 *   (e.g. `completed`/`failed`); `status` reports the observed status.
 * - `not_found`: no run exists for this ID.
 * - `failed`: cancellation failed; `code` is a machine-readable error code
 *   and `retryable` indicates whether retrying may succeed.
 */
export const BulkCancelWorkflowRunResultSchema = z.discriminatedUnion(
  'outcome',
  [
    z.object({ runId: z.string(), outcome: z.literal('cancelled') }),
    z.object({ runId: z.string(), outcome: z.literal('already_cancelled') }),
    z.object({
      runId: z.string(),
      outcome: z.literal('not_cancellable'),
      status: z.string(),
    }),
    z.object({ runId: z.string(), outcome: z.literal('not_found') }),
    z.object({
      runId: z.string(),
      outcome: z.literal('failed'),
      code: z.string(),
      retryable: z.boolean(),
    }),
  ]
);
export type BulkCancelWorkflowRunResult = z.infer<
  typeof BulkCancelWorkflowRunResultSchema
>;

/**
 * Aggregate result of a bulk cancellation. `results` preserves the order of
 * the requested `runIds`; `summary` counts each outcome.
 */
export const BulkCancelWorkflowRunsResultSchema = z.object({
  summary: z.object({
    requested: z.number(),
    cancelled: z.number(),
    alreadyCancelled: z.number(),
    notCancellable: z.number(),
    notFound: z.number(),
    failed: z.number(),
  }),
  results: z.array(BulkCancelWorkflowRunResultSchema),
});
export type BulkCancelWorkflowRunsResult = z.infer<
  typeof BulkCancelWorkflowRunsResultSchema
>;

/**
 * Maximum number of run IDs that a single delete-data (`deleteDataMany`) request may carry.
 * world-vercel enforces the same limit on its side.
 */
export const DELETE_RUNS_DATA_MAX_RUN_IDS = 100;

/**
 * Request payload for deleting the data of many finished runs in a single
 * operation. `runIds` must contain 1–{@link DELETE_RUNS_DATA_MAX_RUN_IDS}
 * unique IDs.
 */
export const DeleteRunsDataRequestSchema = z.object({
  runIds: z
    .array(z.string())
    .min(1)
    .max(DELETE_RUNS_DATA_MAX_RUN_IDS)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'runIds must not contain duplicates',
    }),
});
export type DeleteRunsDataRequest = z.infer<typeof DeleteRunsDataRequestSchema>;

/**
 * Per-run outcome of deleting a run's data. Deleting data never deletes the
 * run's metadata: the run, step, event and hook records, with their IDs,
 * names, statuses, timestamps and the run's attributes, stay.
 *
 * - `deleted`: the run's data was deleted by this request.
 * - `already_deleted`: the run's data was already gone (an earlier deletion,
 *   a run started with `experimental_retention: 0`, or a World-side
 *   expiry). Anything an earlier pass left behind is deleted too.
 * - `skipped`: the run has not finished, so nothing was deleted; `reason` is
 *   machine-readable (`run_not_terminal`) and `status` reports the observed
 *   status. Cancel the run first to delete its data.
 * - `not_created`: the ID named a run that was cancelled before it was ever
 *   created (a `start()` with a start Hook); what it held is deleted.
 * - `not_found`: no run exists for this ID.
 * - `failed`: the deletion did not complete; `code` is a machine-readable
 *   error code and `retryable` indicates whether retrying may succeed.
 *   Deletion is idempotent, so a retry finishes what this one left.
 *
 * The union is closed, as bulk cancel's is: a client rejects the whole
 * response when it meets an outcome it doesn't know. So adding an outcome is
 * a breaking change for older clients, which would report an error for a
 * deletion the World had already carried out (safe to retry, but
 * misleading). Add one only alongside a client that understands it.
 */
export const DeleteRunDataResultSchema = z.discriminatedUnion('outcome', [
  z.object({ runId: z.string(), outcome: z.literal('deleted') }),
  z.object({ runId: z.string(), outcome: z.literal('already_deleted') }),
  z.object({
    runId: z.string(),
    outcome: z.literal('skipped'),
    reason: z.string(),
    status: z.string(),
  }),
  z.object({ runId: z.string(), outcome: z.literal('not_created') }),
  z.object({ runId: z.string(), outcome: z.literal('not_found') }),
  z.object({
    runId: z.string(),
    outcome: z.literal('failed'),
    code: z.string(),
    retryable: z.boolean(),
  }),
]);
export type DeleteRunDataResult = z.infer<typeof DeleteRunDataResultSchema>;

/**
 * Aggregate result of deleting the data of many runs. `results` preserves
 * the order of the requested `runIds`; `summary` counts each outcome.
 */
export const DeleteRunsDataResultSchema = z.object({
  summary: z.object({
    requested: z.number(),
    deleted: z.number(),
    alreadyDeleted: z.number(),
    skipped: z.number(),
    notCreated: z.number(),
    notFound: z.number(),
    failed: z.number(),
  }),
  results: z.array(DeleteRunDataResultSchema),
});
export type DeleteRunsDataResult = z.infer<typeof DeleteRunsDataResultSchema>;
