import { z } from 'zod';
import { EventTypeSchema } from './events.js';
import { WorkflowRunStatusSchema } from './runs.js';
import type { PaginatedResponse, PaginationOptions } from './shared.js';
import { StepStatusSchema } from './steps.js';
import type { RunUsage } from './usage.js';
import { WaitStatusSchema } from './waits.js';

/**
 * Timezone-naive datetime string, e.g. `2026-07-13 17:09:11.593`: the
 * shape ClickHouse-backed analytics endpoints serialize `DateTime64`
 * values as. Such values are UTC by convention but carry no designator.
 */
const NAIVE_DATETIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/**
 * Date coercion that parses timezone-naive strings as UTC.
 *
 * `z.coerce.date()` delegates to `new Date(value)`, which interprets a
 * naive string in the **process's local timezone**. That is only correct
 * when the process runs in UTC (e.g. the deployed observability web app's
 * server actions) and is wrong by the local UTC offset everywhere else:
 * the CLI on a laptop, `workflow web --localUi`, tests. Normalizing naive
 * strings to an explicit `Z` designator makes parsing timezone-independent.
 * Values that already carry timezone information (a `Z` or `±hh:mm`
 * offset), and non-string inputs (Date, epoch number), are forwarded
 * without modification before coercion.
 */
const UTCDateSchema = z.preprocess((value) => {
  if (typeof value === 'string' && NAIVE_DATETIME.test(value)) {
    return `${value.replace(' ', 'T')}Z`;
  }
  return value;
}, z.coerce.date());

const NullableDateSchema = UTCDateSchema.nullable().optional();
const NullableStringSchema = z.string().nullable().optional();
const NullableBooleanSchema = z.boolean().nullable().optional();

// Keep analytics object schemas standalone even when they mirror storage
// metadata fields. This namespace is an explicit metadata-only read contract;
// payload and secret fields should only appear here through deliberate opt-in.
export const AnalyticsRunSchema = z.object({
  runId: z.string(),
  status: WorkflowRunStatusSchema,
  deploymentId: z.string(),
  workflowName: z.string(),
  specVersion: z.coerce.number().optional(),
  attributes: z.record(z.string(), z.string()).default({}),
  createdAt: UTCDateSchema,
  updatedAt: UTCDateSchema,
  startedAt: NullableDateSchema,
  completedAt: NullableDateSchema,
  errorCode: NullableStringSchema,
  workflowCoreVersion: NullableStringSchema,
  workflowEncryptionEnabled: NullableBooleanSchema,
});

/**
 * A non-negative count. CBOR delivers an integer of 2^32 or more that was
 * encoded as a 64-bit integer as a `bigint`; it is read as a number.
 */
const UsageCountSchema = z.preprocess(
  (value) => (typeof value === 'bigint' ? Number(value) : value),
  z.number().int().nonnegative()
);

const UsageAmountSchema = z.preprocess(
  (value) => (typeof value === 'bigint' ? Number(value) : value),
  z.number().nonnegative()
);

/**
 * A run's usage aggregates, returned by `GET /v2/analytics/runs/:runId`
 * with `include=usage`. Experimental, read only behind
 * `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1`.
 *
 * - `asOf`: when the counts were taken. Analytics ingestion can lag behind
 *   it, so the newest events may be missing.
 * - `eventGroups` and `stepGroups`: event counts, as in
 *   `RunUsageAggregates`. Step events are counted once, in `stepGroups`;
 *   a `step_*` type in `eventGroups` is rejected, since it would count those
 *   events twice.
 * - `hookGroups`: events per hook. Metadata only, like the rest of this
 *   namespace: no token (a token resumes its hook), so hooks are labelled by
 *   their id. Each hook appears once, and together they hold no more events
 *   than the `hook_*` event groups.
 * - `dataWritten`: the Workflow Storage Writes the backend bills for the run, by
 *   entity. Bytes are totals per entity, not per event type or per step.
 *   Writes for sleeps and attributes count under `run`, as on the Local
 *   World. `null` when the backend has no storage record for the run (a run
 *   older than its storage records), which is not the same as nothing
 *   written.
 * - `stepGroups[].dataWritten`: optional, the bytes the steps with that name
 *   wrote. Their sum can be less than `dataWritten.step`, since bytes a
 *   backend cannot tie to a named step count only in the total.
 * - `dataRetained`: Workflow Storage Retention, or `null`/absent when there
 *   is none.
 */
export const AnalyticsRunUsageSchema = z
  .object({
    // A time string only: `z.coerce.date()` alone would read `null`, `0` or
    // `true` as 1970. A naive string is UTC, as in `UTCDateSchema`.
    asOf: z
      .string()
      .transform((value) =>
        NAIVE_DATETIME.test(value) ? `${value.replace(' ', 'T')}Z` : value
      )
      .pipe(z.coerce.date()),
    eventGroups: z.array(
      z.object({
        eventType: z.string().refine((type) => !type.startsWith('step_'), {
          message: 'step events belong in stepGroups, not eventGroups',
        }),
        events: UsageCountSchema,
      })
    ),
    stepGroups: z.array(
      z.object({
        stepName: z.string().nullable(),
        steps: UsageCountSchema,
        events: UsageCountSchema,
        created: UsageCountSchema,
        started: UsageCountSchema,
        completed: UsageCountSchema,
        failed: UsageCountSchema,
        retries: UsageCountSchema,
        restarts: UsageCountSchema,
        dataWritten: UsageCountSchema.optional(),
      })
    ),
    hookGroups: z
      .array(z.object({ hookId: z.string(), events: UsageCountSchema }))
      .optional(),
    dataWritten: z
      .object({
        run: UsageCountSchema,
        step: UsageCountSchema,
        hook: UsageCountSchema,
        stream: UsageCountSchema,
      })
      .nullable(),
    dataRetained: z
      .object({
        byteMonths: UsageAmountSchema,
        // Positive, and not necessarily whole: a retention of days is a
        // fraction of a month.
        retentionMonths: UsageAmountSchema.refine((months) => months > 0, {
          message: 'retentionMonths must be greater than 0',
        }),
      })
      .nullish()
      .transform((value) => value ?? null),
  })
  .superRefine((usage, ctx) => {
    if (!usage.hookGroups) return;
    const seen = new Set<string>();
    for (const [index, group] of usage.hookGroups.entries()) {
      if (seen.has(group.hookId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['hookGroups', index, 'hookId'],
          message: `hook ${group.hookId} appears more than once`,
        });
      }
      seen.add(group.hookId);
    }
    const grouped = usage.hookGroups.reduce((n, g) => n + g.events, 0);
    const hookEvents = usage.eventGroups
      .filter((group) => group.eventType.startsWith('hook_'))
      .reduce((n, g) => n + g.events, 0);
    if (grouped > hookEvents) {
      ctx.addIssue({
        code: 'custom',
        path: ['hookGroups'],
        message: `hook groups hold ${grouped} events, more than the ${hookEvents} hook_* events`,
      });
    }
  });

/** {@link AnalyticsRunSchema} plus `usage`, absent or `null` from a backend without it. */
export const AnalyticsRunWithUsageSchema = AnalyticsRunSchema.extend({
  usage: AnalyticsRunUsageSchema.nullish(),
});

export const AnalyticsStepSchema = z.object({
  runId: z.string(),
  stepId: z.string(),
  stepName: NullableStringSchema,
  status: StepStatusSchema,
  attempt: z.number().optional(),
  createdAt: UTCDateSchema,
  updatedAt: UTCDateSchema,
  startedAt: NullableDateSchema,
  completedAt: NullableDateSchema,
  retryAfter: NullableDateSchema,
  errorCode: NullableStringSchema,
  workflowCoreVersion: NullableStringSchema,
  workflowEncryptionEnabled: NullableBooleanSchema,
  /** Compute instance of the latest attempt's `step_started`. */
  computeInstanceId: NullableStringSchema,
});

export const AnalyticsEventSchema = z.object({
  runId: z.string(),
  eventId: z.string(),
  eventType: EventTypeSchema,
  correlationId: NullableStringSchema,
  entityId: NullableStringSchema,
  stepName: NullableStringSchema,
  workflowName: z.string(),
  deploymentId: z.string(),
  specVersion: z.coerce.number().optional(),
  runCreatedAt: UTCDateSchema,
  createdAt: UTCDateSchema,
  region: NullableStringSchema,
  vercelId: NullableStringSchema,
  requestId: NullableStringSchema,
  /** Compute instance that wrote the event. See CreateEventParams. */
  computeInstanceId: NullableStringSchema,
  resumeAt: NullableDateSchema,
  retryAfter: NullableDateSchema,
  errorCode: NullableStringSchema,
  workflowCoreVersion: NullableStringSchema,
  isWebhook: NullableBooleanSchema,
  isSystem: NullableBooleanSchema,
  workflowEncryptionEnabled: NullableBooleanSchema,
});

export const AnalyticsHookSchema = z.object({
  runId: z.string(),
  hookId: z.string(),
  status: z.enum(['created', 'received', 'disposed', 'conflict']),
  createdAt: UTCDateSchema,
  updatedAt: UTCDateSchema,
  receivedAt: NullableDateSchema,
  disposedAt: NullableDateSchema,
  isWebhook: NullableBooleanSchema,
  isSystem: NullableBooleanSchema,
  workflowCoreVersion: NullableStringSchema,
  workflowEncryptionEnabled: NullableBooleanSchema,
});

export const AnalyticsWaitSchema = z.object({
  runId: z.string(),
  waitId: z.string(),
  status: WaitStatusSchema,
  resumeAt: NullableDateSchema,
  createdAt: UTCDateSchema,
  updatedAt: UTCDateSchema,
  completedAt: NullableDateSchema,
  workflowCoreVersion: NullableStringSchema,
  workflowEncryptionEnabled: NullableBooleanSchema,
});

export const AnalyticsAttributeKeySchema = z.object({
  key: z.string(),
  runCount: z.coerce.number(),
  firstSeenAt: UTCDateSchema,
  lastSeenAt: UTCDateSchema,
});

export type AnalyticsRun = z.infer<typeof AnalyticsRunSchema>;
export type AnalyticsRunUsage = z.infer<typeof AnalyticsRunUsageSchema>;
export type AnalyticsStep = z.infer<typeof AnalyticsStepSchema>;
export type AnalyticsEvent = z.infer<typeof AnalyticsEventSchema>;
export type AnalyticsHook = z.infer<typeof AnalyticsHookSchema>;
export type AnalyticsWait = z.infer<typeof AnalyticsWaitSchema>;
export type AnalyticsAttributeKey = z.infer<typeof AnalyticsAttributeKeySchema>;

export interface AnalyticsListRunsParams {
  workflowName?: string;
  status?: AnalyticsRun['status'];
  /**
   * Bound the listing to runs active between `startTime` and `endTime`
   * (ISO 8601 timestamps). Both must be provided together. A bounded window
   * lets the backend prune its scan, so the ClickHouse-backed Vercel
   * implementation is faster with one. Requesting a window
   * older than the plan's observability lookback fails with
   * `observability-upgrade-required`.
   */
  startTime?: string;
  endTime?: string;
  /**
   * Restrict the listing to runs whose latest attribute snapshot matches
   * every provided key=value pair (up to 8 pairs). Matching is
   * latest-write-wins: a run whose attribute moved from `v1` to `v2` no
   * longer matches `v1`. Reserved `$`-prefixed keys may be used in filters
   * even though user writes to that namespace are rejected.
   */
  attributes?: Record<string, string>;
  pagination?: PaginationOptions;
}

export interface AnalyticsListAttributesParams {
  workflowName?: string;
  /**
   * Bound the listing to attribute writes between `startTime` and `endTime`
   * (ISO 8601 timestamps). Both must be provided together. Requesting a
   * window older than the plan's observability lookback fails with
   * `observability-upgrade-required`.
   */
  startTime?: string;
  endTime?: string;
  pagination?: PaginationOptions;
}

export interface AnalyticsListRunScopedParams {
  runId: string;
  pagination?: PaginationOptions;
}

export interface AnalyticsListEventsParams
  extends AnalyticsListRunScopedParams {
  eventType?: AnalyticsEvent['eventType'];
  correlationId?: string;
}

/**
 * @deprecated Parameters of the deprecated `analytics.events.listByCorrelationId`.
 * Use `AnalyticsListEventsParams` with `list({ runId, correlationId })`.
 */
export interface AnalyticsListEventsByCorrelationIdParams {
  correlationId: string;
  /** The run the correlation id belongs to; see `ListEventsByCorrelationIdParams`. */
  runId: string;
  pagination?: PaginationOptions;
}

/** Maximum number of event IDs accepted by one analytics batch lookup. */
export const ANALYTICS_EVENTS_GET_MANY_LIMIT = 100;

/**
 * Maximum `pagination.limit` the run-scoped analytics listings accept:
 * `events.list`, `events.listByCorrelationId`, `steps.list`, `waits.list`.
 *
 * Exported so a World implementation can reject an over-large page before a
 * request goes out. The backend validates the same bound and answers 400, and
 * a caller that wraps the listing in a `catch` — the common shape, since
 * analytics is an optional capability — sees only a swallowed failure and an
 * empty result. Failing in-process with the bound named is diagnosable.
 */
export const ANALYTICS_RUN_SCOPED_PAGE_LIMIT = 1000;

/**
 * Maximum `pagination.limit` the remaining analytics listings accept:
 * `runs.list`, `attributes.list`, `hooks.list`.
 *
 * Deliberately separate from {@link ANALYTICS_RUN_SCOPED_PAGE_LIMIT}: these
 * listings scan across runs rather than within one, and the backend caps them
 * an order of magnitude lower. Two names beat one constant that is right for
 * half its call sites.
 */
export const ANALYTICS_PAGE_LIMIT = 100;

/**
 * Maximum key=value pairs one runs listing may filter by. Each pair adds an
 * aggregate condition to the backend's attribute prefilter, so the bound is
 * about query complexity rather than result size.
 */
export const ANALYTICS_MAX_ATTRIBUTE_FILTERS = 8;

export interface AnalyticsListHooksParams {
  /**
   * The run to list hooks for. Optional: without it the listing covers the
   * project's hooks with activity inside the backend's lookback window (the
   * window the other cross-run listings use), ordered by creation time and
   * honouring `pagination.sortOrder`.
   */
  runId?: string;
  pagination?: PaginationOptions;
}

export interface AnalyticsListWaitsParams extends AnalyticsListRunScopedParams {
  status?: AnalyticsWait['status'];
}

export interface Analytics {
  runs: {
    get(runId: string): Promise<AnalyticsRun>;
    list(
      params?: AnalyticsListRunsParams
    ): Promise<PaginatedResponse<AnalyticsRun>>;
  };
  attributes: {
    /**
     * List the distinct attribute keys observed on runs in the window,
     * with run counts and first/last seen timestamps. Ordered
     * alphabetically by key.
     */
    list(
      params?: AnalyticsListAttributesParams
    ): Promise<PaginatedResponse<AnalyticsAttributeKey>>;
  };
  steps: {
    get(runId: string, stepId: string): Promise<AnalyticsStep>;
    list(
      params: AnalyticsListRunScopedParams
    ): Promise<PaginatedResponse<AnalyticsStep>>;
  };
  events: {
    get(runId: string, eventId: string): Promise<AnalyticsEvent>;
    /**
     * Retrieves the analytics rows present for a bounded set of event IDs in
     * one run. Missing rows are omitted because analytics ingestion may lag
     * canonical storage. Duplicate IDs are looked up once; result ordering is
     * not guaranteed.
     */
    getMany(
      runId: string,
      eventIds: readonly string[]
    ): Promise<AnalyticsEvent[]>;
    list(
      params: AnalyticsListEventsParams
    ): Promise<PaginatedResponse<AnalyticsEvent>>;
    /**
     * @deprecated Use `list({ runId, correlationId })`, which issues the same
     * request and additionally accepts an `eventType` filter.
     *
     * This method was the analytics counterpart of the cross-run correlation
     * lookup, which took the correlation id alone. Requiring a `runId` (a
     * correlation id is unique per run, not globally) left it a special case
     * of `list` with no behaviour of its own. Scheduled for removal in the
     * next major.
     *
     * Note this is unrelated to the storage `events.listByCorrelationId`,
     * which is not deprecated and keeps a distinct endpoint.
     */
    listByCorrelationId(
      params: AnalyticsListEventsByCorrelationIdParams
    ): Promise<PaginatedResponse<AnalyticsEvent>>;
  };
  hooks: {
    get(hookId: string, params?: { runId?: string }): Promise<AnalyticsHook>;
    /**
     * List one run's hooks (`runId`), or the project's hooks when `runId` is
     * omitted. The run-less listing is bounded by the backend's lookback
     * window, so callers should surface `pageInfo` as for `runs.list`.
     */
    list(
      params?: AnalyticsListHooksParams
    ): Promise<PaginatedResponse<AnalyticsHook>>;
  };
  waits: {
    get(runId: string, waitId: string): Promise<AnalyticsWait>;
    list(
      params: AnalyticsListWaitsParams
    ): Promise<PaginatedResponse<AnalyticsWait>>;
  };
  /**
   * Per-run usage (events, retries, data written) for observability
   * surfaces such as `workflow inspect run --usage`.
   *
   * @experimental OPTIONAL, and its shape (`RunUsage`) may change without a
   * major version bump. world-local implements it, and world-vercel does
   * behind `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1`; consumers feature-detect
   * (`world.analytics?.usage?.…`) and show nothing when it is absent.
   *
   * Implementations must count the run's whole log, not a page of it, and
   * must not read every event to do so. One that reads analytics, which can
   * lag behind the log, sets `RunUsage.asOf` to when its counts were taken.
   *
   * Unlike the listings above, `RunUsage` may name a hook by its token
   * (`hookGroups[].token`): world-local does, world-vercel names hooks by id.
   */
  usage?: {
    /**
     * Usage of one run, read from one consistent view of its log (or, from
     * analytics, as of `RunUsage.asOf`). Rejects with
     * `WorkflowRunNotFoundError` for a run this World does not see, with a
     * `USAGE_UNAVAILABLE` error when its backend has no usage for the run,
     * and with a retryable `USAGE_READ_FAILED` error when its backend
     * couldn't read it this time.
     */
    getRun(runId: string): Promise<RunUsage>;
  };
}
