import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  Event,
  EventResult,
  GetEventParams,
  Hook,
  ListEventsParams,
  ListHooksParams,
  PaginatedResponse,
  ResolveData,
  Step,
  StepWithoutData,
  Storage,
  StructuredError,
  Wait,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  EventSchema,
  HookSchema,
  isLegacySpecVersion,
  isTerminalWorkflowRunStatus,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  StepSchema,
  stripEventDataRefs,
  TERMINAL_WORKFLOW_RUN_STATUSES,
  validateUlidTimestamp,
  WorkflowRunSchema,
} from '@workflow/world';
import { and, asc, desc, eq, gt, lt, notInArray, sql } from 'drizzle-orm';
import { monotonicFactory } from 'ulid';
import { type Drizzle, Schema } from './drizzle/index.js';
import type { SerializedContent } from './drizzle/schema.js';
import { compact } from './util.js';

/**
 * The transaction handle passed to `drizzle.transaction(...)` callbacks.
 * Used by helpers that have to run as a statement of an existing transaction.
 */
type DrizzleTx = Parameters<Parameters<Drizzle['transaction']>[0]>[0];

/**
 * Parse legacy errorJson (text column with JSON-stringified StructuredError).
 * Used for backwards compatibility when reading from deprecated error column.
 */
function parseErrorJson(errorJson: string | null): StructuredError | null {
  if (!errorJson) return null;
  try {
    const parsed = JSON.parse(errorJson);
    if (typeof parsed === 'object' && parsed.message !== undefined) {
      return {
        message: parsed.message,
        stack: parsed.stack,
        code: parsed.code,
      };
    }
    // Not a structured error object, treat as plain string
    return { message: String(parsed) };
  } catch {
    // Not JSON, treat as plain string error message
    return { message: errorJson };
  }
}

/**
 * Deserialize run data, handling legacy error fields.
 * The error field should already be deserialized from CBOR or fallback to errorJson.
 * This function only handles very old legacy fields (errorStack, errorCode).
 */
function deserializeRunError(run: any): WorkflowRun {
  const { errorStack, errorCode, ...rest } = run;

  // If no legacy fields, return as-is (error is already a StructuredError or undefined)
  if (!errorStack && !errorCode) {
    return rest as WorkflowRun;
  }

  // Very old legacy: separate errorStack/errorCode fields
  const existingError = rest.error as StructuredError | undefined;
  return {
    ...rest,
    error: {
      message: existingError?.message || '',
      stack: existingError?.stack || errorStack,
      code: existingError?.code || errorCode,
    },
  } as WorkflowRun;
}

/**
 * Deserialize step data, mapping DB columns to interface fields.
 * The error field should already be deserialized from CBOR or fallback to errorJson.
 */
function deserializeStepError(step: any): Step {
  const { startedAt, ...rest } = step;

  return {
    ...rest,
    startedAt,
  } as Step;
}

/**
 * `runs.list`.
 *
 * With `skipInvalidRows`, a row that fails `WorkflowRunSchema` is left out of
 * the page and logged, instead of failing the whole listing. The cursor and
 * `hasMore` still come from the rows read, so a page holding only such rows
 * does not end the listing early.
 */
function createRunsList(
  drizzle: Drizzle,
  { skipInvalidRows = false }: { skipInvalidRows?: boolean } = {}
): Storage['runs']['list'] {
  const { runs } = Schema;
  return (async (params) => {
    const limit = params?.pagination?.limit ?? 20;
    const fromCursor = params?.pagination?.cursor;
    // Run ids are ULIDs, so id order is creation order.
    const sortOrder = params?.pagination?.sortOrder ?? 'desc';
    const orderFn = sortOrder === 'asc' ? asc : desc;
    const cursorFn = sortOrder === 'asc' ? gt : lt;

    const all = await drizzle
      .select()
      .from(runs)
      .where(
        and(
          map(fromCursor, (c) => cursorFn(runs.runId, c)),
          map(params?.workflowName, (wf) => eq(runs.workflowName, wf)),
          map(params?.status, (wf) => eq(runs.status, wf))
        )
      )
      .orderBy(orderFn(runs.runId))
      .limit(limit + 1);
    const values = all.slice(0, limit);
    const hasMore = all.length > limit;

    const resolveData = params?.resolveData ?? 'all';
    return {
      data: values.flatMap((v) => {
        v.output ||= v.outputJson;
        v.input ||= v.inputJson;
        v.executionContext ||= v.executionContextJson;
        v.error ||= parseErrorJson(v.errorJson);
        const deserialized = deserializeRunError(compact(v));
        const parsed = skipInvalidRows
          ? parseRecoverableRun(deserialized)
          : WorkflowRunSchema.parse(deserialized);
        return parsed ? [filterRunData(parsed, resolveData)] : [];
      }),
      hasMore,
      cursor: values.at(-1)?.runId ?? null,
    };
  }) as Storage['runs']['list'];
}

/**
 * The run, or `undefined` after logging why its row fails `WorkflowRunSchema`.
 * The log names the failing fields, not the row's input, output or error.
 */
function parseRecoverableRun(row: WorkflowRun): WorkflowRun | undefined {
  const result = WorkflowRunSchema.safeParse(row);
  if (result.success) return result.data;
  const reason = result.error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  console.error(
    `[world-postgres] Skipping run ${row.runId} in startup recovery: its row (status ${JSON.stringify(row.status)}) does not match the run schema (${reason}). The run is not re-enqueued until its row is repaired.`
  );
  return undefined;
}

/**
 * A `runs.list` for startup recovery. A run whose row fails
 * `WorkflowRunSchema` is logged and left out, so it cannot fail `start()`.
 * The public `runs.list` still throws on such a row.
 */
export function createRecoverableRunsList(
  drizzle: Drizzle
): Storage['runs']['list'] {
  // One run whose row no longer parses (a running run with a completion
  // time, written by the race #5136 closed) costs that run's recovery, not
  // every boot of the World.
  return createRunsList(drizzle, { skipInvalidRows: true });
}

export function createRunsStorage(drizzle: Drizzle): Storage['runs'] {
  const { runs } = Schema;
  const get = drizzle
    .select()
    .from(runs)
    .where(eq(runs.runId, sql.placeholder('id')))
    .limit(1)
    .prepare('workflow_runs_get');

  return {
    get: (async (id, params) => {
      const [value] = await get.execute({ id });
      if (!value) {
        throw new WorkflowRunNotFoundError(id);
      }
      value.output ||= value.outputJson;
      value.input ||= value.inputJson;
      value.executionContext ||= value.executionContextJson;
      value.error ||= parseErrorJson(value.errorJson);
      const deserialized = deserializeRunError(compact(value));
      const parsed = WorkflowRunSchema.parse(deserialized);
      const resolveData = params?.resolveData ?? 'all';
      return filterRunData(parsed, resolveData);
    }) as Storage['runs']['get'],
    list: createRunsList(drizzle),
  };
}

function map<T, R>(obj: T | null | undefined, fn: (v: T) => R): undefined | R {
  return obj ? fn(obj) : undefined;
}

/**
 * Handle events for legacy runs (pre-event-sourcing, specVersion < 2).
 * Legacy runs use different behavior:
 * - run_cancelled: Skip event storage, directly update run
 * - wait_completed: Store event only (no entity mutation)
 * - hook_received: Store event only (hooks exist via old system, no entity mutation)
 * - Other events: Throw error (not supported for legacy runs)
 */
async function handleLegacyEventPostgres(
  drizzle: Drizzle,
  runId: string,
  eventId: string,
  data: any,
  currentRun: { status: string; specVersion: number | null },
  params?: { resolveData?: ResolveData }
): Promise<EventResult> {
  const resolveData = params?.resolveData ?? 'all';

  switch (data.eventType) {
    case 'run_cancelled': {
      // Legacy: Skip event storage, directly update run to cancelled
      const now = new Date();

      // Update run status to cancelled
      await drizzle
        .update(Schema.runs)
        .set({
          status: 'cancelled',
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(Schema.runs.runId, runId));

      // Delete all hooks and waits for this run
      await Promise.all([
        drizzle.delete(Schema.hooks).where(eq(Schema.hooks.runId, runId)),
        drizzle.delete(Schema.waits).where(eq(Schema.waits.runId, runId)),
      ]);

      // Fetch updated run for return value
      const [updatedRun] = await drizzle
        .select()
        .from(Schema.runs)
        .where(eq(Schema.runs.runId, runId))
        .limit(1);

      // Return without event (legacy behavior skips event storage)
      // Type assertion: EventResult expects WorkflowRun, filterRunData may return WorkflowRunWithoutData
      return {
        run: updatedRun
          ? (filterRunData(
              deserializeRunError(compact(updatedRun)),
              resolveData
            ) as WorkflowRun)
          : undefined,
      };
    }

    case 'wait_completed':
    case 'hook_received': {
      // Legacy: Store event only (no entity mutation)
      // - wait_completed: for replay purposes
      // - hook_received: hooks exist via old system, just record the event
      const [insertedEvent] = await drizzle
        .insert(Schema.events)
        .values({
          runId,
          eventId,
          correlationId: data.correlationId,
          eventType: data.eventType,
          eventData: 'eventData' in data ? data.eventData : undefined,
          specVersion: SPEC_VERSION_CURRENT,
        })
        .returning({ createdAt: Schema.events.createdAt });

      const event = EventSchema.parse({
        ...data,
        ...insertedEvent,
        runId,
        eventId,
      });
      return { event: stripEventDataRefs(event, resolveData) };
    }

    default:
      throw new Error(
        `Event type '${data.eventType}' not supported for legacy runs ` +
          `(specVersion: ${currentRun.specVersion || 'undefined'}). ` +
          `Please upgrade @workflow packages.`
      );
  }
}

export function createEventsStorage(drizzle: Drizzle): Storage['events'] {
  const ulid = monotonicFactory();
  const { events } = Schema;

  // Prepared statements for validation queries (performance optimization)
  const getRunForValidation = drizzle
    .select({
      status: Schema.runs.status,
      specVersion: Schema.runs.specVersion,
    })
    .from(Schema.runs)
    .where(eq(Schema.runs.runId, sql.placeholder('runId')))
    .limit(1)
    .prepare('events_get_run_for_validation');

  const getStepForValidation = drizzle
    .select({
      status: Schema.steps.status,
      startedAt: Schema.steps.startedAt,
      retryAfter: Schema.steps.retryAfter,
    })
    .from(Schema.steps)
    .where(
      and(
        eq(Schema.steps.runId, sql.placeholder('runId')),
        eq(Schema.steps.stepId, sql.placeholder('stepId'))
      )
    )
    .limit(1)
    .prepare('events_get_step_for_validation');

  const getHookByToken = drizzle
    .select({ hookId: Schema.hooks.hookId, runId: Schema.hooks.runId })
    .from(Schema.hooks)
    .where(eq(Schema.hooks.token, sql.placeholder('token')))
    .limit(1)
    .prepare('events_get_hook_by_token');

  // Used to distinguish a real same-hook duplicate from an orphaned
  // hook row left behind by a process / database interruption between
  // the hook INSERT and the events INSERT below (see the recovery
  // logic in the hook_created branch).
  const getHookCreatedEvent = drizzle
    .select({ eventId: events.eventId })
    .from(events)
    .where(
      and(
        eq(events.runId, sql.placeholder('runId')),
        eq(events.correlationId, sql.placeholder('correlationId')),
        eq(events.eventType, sql.placeholder('eventType'))
      )
    )
    .limit(1)
    .prepare('events_get_hook_created_for_run_correlation');

  return {
    async create(runId, data, params): Promise<EventResult> {
      let eventId: string | undefined;
      const getEventId = () => (eventId ??= `wevt_${ulid()}`);
      // Populated by the branches below that write their own event log entry in
      // the same transaction as the guarded entity mutation (run_created,
      // step_started, step_completed, step_failed, hook_disposed,
      // hook_received); the shared insert further
      // down is skipped when this is already set.
      let value: { createdAt: Date } | undefined;

      // For run_created events, use client-provided runId or generate one server-side
      let effectiveRunId: string;
      if (data.eventType === 'run_created' && (!runId || runId === '')) {
        effectiveRunId = `wrun_${ulid()}`;
      } else if (!runId) {
        throw new Error('runId is required for non-run_created events');
      } else {
        effectiveRunId = runId;
      }

      // Validate client-provided runId timestamp is within acceptable threshold
      if (data.eventType === 'run_created' && runId && runId !== '') {
        const validationError = validateUlidTimestamp(effectiveRunId, 'wrun_');
        if (validationError) {
          throw new WorkflowWorldError(validationError);
        }
      }

      // specVersion is always sent by the runtime, but we provide a fallback for safety
      const effectiveSpecVersion = data.specVersion ?? SPEC_VERSION_CURRENT;

      // Track entity created/updated for EventResult
      let run: WorkflowRun | undefined;
      let step: Step | undefined;
      let hook: Hook | undefined;
      let wait: Wait | undefined;
      const now = new Date();

      // Helper to check if run is in terminal state
      const isRunTerminal = (status: string) =>
        ['completed', 'failed', 'cancelled'].includes(status);

      // Helper to check if step is in terminal state
      const isStepTerminal = (status: string) =>
        ['completed', 'failed', 'cancelled'].includes(status);

      // Terminal step statuses for use in SQL WHERE clauses (atomic guard).
      // Must match the Vercel world's conditional expressions:
      //   ne(status, 'completed') AND ne(status, 'failed') AND ne(status, 'cancelled')
      const terminalStepStatuses: (typeof Schema.steps.status.enumValues)[number][] =
        ['completed', 'failed', 'cancelled'];

      // ============================================================
      // VALIDATION: Terminal state and event ordering checks
      // ============================================================

      // Get current run state for validation (if not creating a new run)
      // Skip run validation for step_completed and step_retrying - they only operate
      // on running steps, and running steps are always allowed to modify regardless
      // of run state. This optimization saves database queries per step event.
      let currentRun: { status: string; specVersion: number | null } | null =
        null;
      const skipRunValidationEvents = ['step_completed', 'step_retrying'];
      if (
        data.eventType !== 'run_created' &&
        !skipRunValidationEvents.includes(data.eventType)
      ) {
        // Use prepared statement for better performance
        const [runValue] = await getRunForValidation.execute({
          runId: effectiveRunId,
        });
        currentRun = runValue ?? null;

        // Resilient start: run_started on non-existent run with eventData
        // creates the run first, so the queue can bootstrap a run that
        // failed to create during start().
        if (
          data.eventType === 'run_started' &&
          !currentRun &&
          'eventData' in data &&
          data.eventData
        ) {
          const runInputData = (data as any).eventData as {
            deploymentId?: string;
            workflowName?: string;
            input?: any;
            executionContext?: Record<string, any>;
          };
          if (
            runInputData.deploymentId &&
            runInputData.workflowName &&
            runInputData.input !== undefined
          ) {
            // Create run + run_created event atomically. The
            // transaction ensures we never have an orphaned run
            // without its run_created event.
            const { deploymentId, workflowName } = runInputData;
            const createdRun = await drizzle.transaction(async (tx) => {
              const [inserted] = await tx
                .insert(Schema.runs)
                .values({
                  runId: effectiveRunId,
                  deploymentId,
                  workflowName,
                  specVersion: effectiveSpecVersion,
                  input: runInputData.input as SerializedContent,
                  executionContext: runInputData.executionContext as
                    | SerializedContent
                    | undefined,
                  status: 'pending',
                })
                .onConflictDoNothing()
                .returning();

              if (!inserted) {
                return undefined;
              }
              // This synthetic run_created is the run's first event, so it
              // has to become visible together with the run row itself.
              const runCreatedEventId = `wevt_${ulid()}`;
              await tx.insert(events).values({
                runId: effectiveRunId,
                eventId: runCreatedEventId,
                eventType: 'run_created',
                eventData: {
                  deploymentId: runInputData.deploymentId,
                  workflowName: runInputData.workflowName,
                  input: runInputData.input,
                  executionContext: runInputData.executionContext,
                },
                specVersion: effectiveSpecVersion,
              });
              return inserted;
            });

            if (createdRun) {
              currentRun = {
                status: 'pending',
                specVersion: effectiveSpecVersion,
              };
            } else {
              // Run already exists (concurrent run_created won the
              // race). Re-read so downstream logic sees the real state.
              const [runValue] = await getRunForValidation.execute({
                runId: effectiveRunId,
              });
              currentRun = runValue ?? null;
            }
          }
        }
      }

      // ============================================================
      // VERSION COMPATIBILITY: Check run spec version
      // ============================================================
      // For events that have fetched the run, check version compatibility.
      // Skip for run_created (no existing run) and runtime events (step_completed, step_retrying).
      if (currentRun) {
        // Check if run requires a newer world version
        if (requiresNewerWorld(currentRun.specVersion)) {
          throw new RunNotSupportedError(
            currentRun.specVersion!,
            SPEC_VERSION_CURRENT
          );
        }

        // Route to legacy handler for pre-event-sourcing runs
        if (isLegacySpecVersion(currentRun.specVersion)) {
          return handleLegacyEventPostgres(
            drizzle,
            effectiveRunId,
            getEventId(),
            data,
            currentRun,
            params
          );
        }
      }

      // Run terminal state validation
      if (currentRun && isRunTerminal(currentRun.status)) {
        const runTerminalEvents = [
          'run_started',
          'run_completed',
          'run_failed',
        ];

        // Idempotent operation: run_cancelled on already cancelled run is allowed
        if (
          data.eventType === 'run_cancelled' &&
          currentRun.status === 'cancelled'
        ) {
          // Get full run for return value
          const [fullRun] = await drizzle
            .select()
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .limit(1);

          // Create the event (still record it)
          const [value] = await drizzle
            .insert(Schema.events)
            .values({
              runId: effectiveRunId,
              eventId: getEventId(),
              correlationId: data.correlationId,
              eventType: data.eventType,
              eventData: 'eventData' in data ? data.eventData : undefined,
              specVersion: effectiveSpecVersion,
            })
            .returning({ createdAt: Schema.events.createdAt });

          const result = {
            ...data,
            ...value,
            runId: effectiveRunId,
            eventId: getEventId(),
          };
          const parsed = EventSchema.parse(result);
          const resolveData = params?.resolveData ?? 'all';
          return {
            event: stripEventDataRefs(parsed, resolveData),
            run: fullRun ? deserializeRunError(compact(fullRun)) : undefined,
          };
        }

        // For run_started on terminal runs, use RunExpiredError so the
        // runtime knows to exit without retrying.
        if (data.eventType === 'run_started') {
          throw new RunExpiredError(
            `Workflow run "${effectiveRunId}" is already in terminal state "${currentRun.status}"`
          );
        }

        // Other run state transitions are not allowed on terminal runs
        if (
          runTerminalEvents.includes(data.eventType) ||
          data.eventType === 'run_cancelled'
        ) {
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${currentRun.status}"`
          );
        }

        // Creating new entities on terminal runs is not allowed
        if (
          data.eventType === 'step_created' ||
          data.eventType === 'hook_created' ||
          data.eventType === 'wait_created'
        ) {
          throw new EntityConflictError(
            `Cannot create new entities on run in terminal state "${currentRun.status}"`
          );
        }
      }

      // Step-related event validation (ordering and terminal state)
      // Fetch status + startedAt so we can reuse for step_started (avoid double read)
      // Skip validation for step_completed/step_failed - use conditional UPDATE instead
      let validatedStep: {
        status: string;
        startedAt: Date | null;
        retryAfter: Date | null;
      } | null = null;
      const stepEventsNeedingValidation = ['step_started', 'step_retrying'];
      if (
        stepEventsNeedingValidation.includes(data.eventType) &&
        data.correlationId
      ) {
        // Use prepared statement for better performance
        const [existingStep] = await getStepForValidation.execute({
          runId: effectiveRunId,
          stepId: data.correlationId,
        });

        validatedStep = existingStep ?? null;

        // Event ordering: step must exist before these events
        if (!validatedStep) {
          throw new WorkflowWorldError(
            `Step "${data.correlationId}" not found`
          );
        }

        // Step terminal state validation
        if (isStepTerminal(validatedStep.status)) {
          throw new EntityConflictError(
            `Cannot modify step in terminal state "${validatedStep.status}"`
          );
        }

        // On terminal runs: only allow completing/failing in-progress steps
        if (currentRun && isRunTerminal(currentRun.status)) {
          if (validatedStep.status !== 'running') {
            throw new RunExpiredError(
              `Cannot modify non-running step on run in terminal state "${currentRun.status}"`
            );
          }
        }
      }

      // Hook-related event validation (existence).
      //
      // An unlocked read outside any transaction, so it settles only the case
      // where the hook was already gone when the request arrived. It is NOT
      // what orders a delivery against a disposal: the disposal can commit in
      // the gap between this read and the append. Both writers take the hook's
      // row lock for that — see the `hook_disposed` and `hook_received`
      // branches below.
      const hookEventsRequiringExistence = ['hook_disposed', 'hook_received'];
      if (
        hookEventsRequiringExistence.includes(data.eventType) &&
        data.correlationId
      ) {
        const [existingHook] = await drizzle
          .select({ hookId: Schema.hooks.hookId })
          .from(Schema.hooks)
          .where(eq(Schema.hooks.hookId, data.correlationId))
          .limit(1);

        if (!existingHook) {
          throw new HookNotFoundError(data.correlationId);
        }
      }

      // ============================================================
      // Entity creation/updates based on event type
      // ============================================================

      // Handle run_created event: create the run entity atomically
      if (data.eventType === 'run_created') {
        const eventData = (data as any).eventData as {
          deploymentId: string;
          workflowName: string;
          input: any[];
          executionContext?: Record<string, any>;
        };
        // The run row and its run_created event have to become visible
        // together: committed separately, a crash between the two writes
        // leaves a run with no first event, which no replay can reconstruct.
        const created = await drizzle.transaction(async (tx) => {
          const [runValue] = await tx
            .insert(Schema.runs)
            .values({
              runId: effectiveRunId,
              deploymentId: eventData.deploymentId,
              workflowName: eventData.workflowName,
              // Propagate specVersion from the event to the run entity
              specVersion: effectiveSpecVersion,
              input: eventData.input as SerializedContent,
              executionContext: eventData.executionContext as
                | SerializedContent
                | undefined,
              status: 'pending',
            })
            .onConflictDoNothing()
            .returning();
          // No row back means the run already exists: the resilient start path
          // (run_started on a non-existent run) won a TOCTOU race and created
          // it. Surface the conflict rather than returning `{ run: undefined }`
          // — start() already treats EntityConflictError as benign, and falling
          // through would append a duplicate run_created event to the log.
          if (!runValue) {
            throw new EntityConflictError(
              `Workflow run "${effectiveRunId}" already exists`
            );
          }
          const [eventValue] = await tx
            .insert(events)
            .values({
              runId: effectiveRunId,
              eventId: getEventId(),
              correlationId: data.correlationId,
              eventType: 'run_created',
              eventData,
              specVersion: effectiveSpecVersion,
            })
            .returning({ createdAt: events.createdAt });
          if (!eventValue) {
            throw new EntityConflictError(
              `Workflow run "${effectiveRunId}" already exists`
            );
          }
          return { runValue, eventValue };
        });
        value = created.eventValue;
        run = deserializeRunError(compact(created.runValue));
      }

      // Strip eventData from run_started — it belongs on run_created only.
      // Computed here (rather than further down) so the run branches below
      // can write their own event with it.
      const storedEventData =
        data.eventType === 'run_started'
          ? undefined
          : 'eventData' in data
            ? data.eventData
            : undefined;

      // Writes this create's own event on `tx`, as the last statement of the
      // transaction that made the entity change the event records. The entity
      // row and its event then commit together: committed separately, a
      // process that dies between the two leaves an entity in a state its
      // event log does not explain, which replay cannot repair. Allocating the
      // position last, after the change has taken its row locks, also keeps a
      // writer that had to wait from carrying an earlier position into a later
      // insert. Sets `eventId`, so the generic insert below is skipped.
      const insertOwnEvent = async (
        tx: DrizzleTx
      ): Promise<{ createdAt: Date }> => {
        const ownEventId = `wevt_${ulid()}`;
        eventId = ownEventId;
        const [eventValue] = await tx
          .insert(events)
          .values({
            runId: effectiveRunId,
            eventId: ownEventId,
            correlationId: data.correlationId,
            eventType: data.eventType,
            eventData: storedEventData,
            specVersion: effectiveSpecVersion,
          })
          .returning({ createdAt: events.createdAt });
        if (!eventValue) {
          throw new EntityConflictError(
            `${data.eventType} for run "${effectiveRunId}" could not be created`
          );
        }
        return eventValue;
      };

      // Translate unique-violation on the entity-creation partial index
      // (workflow_events_entity_creation_unique) into EntityConflictError
      // so the runtime's existing dedup catch path can handle it. Without
      // this, two concurrent invocations producing identical
      // correlationIds (e.g. snapshot runtime deterministic ULIDs) would
      // surface as unhandled DB errors instead of dedup signals.
      // Drizzle wraps the underlying pg error in DrizzleQueryError; the
      // pg error (with .code === '23505') lives on .cause. We additionally
      // gate on the violated constraint name so other 23505 violations on
      // these event types (e.g. the events primary key, or any future
      // unique constraint we might add) don't get misclassified as a
      // correlationId conflict.
      const asCorrelationConflict = (err: unknown): unknown => {
        const isEntityCreatingEvent =
          data.eventType === 'step_created' ||
          data.eventType === 'hook_created' ||
          data.eventType === 'wait_created';
        const pgErr = (err as { code?: string; constraint?: string } | null)
          ?.code
          ? (err as { code?: string; constraint?: string })
          : ((err as { cause?: { code?: string; constraint?: string } } | null)
              ?.cause ?? {});
        if (
          isEntityCreatingEvent &&
          pgErr.code === '23505' &&
          pgErr.constraint === 'workflow_events_entity_creation_unique'
        ) {
          return new EntityConflictError(
            `${data.eventType} for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`
          );
        }
        return err;
      };

      // Handle run_started event: update run status
      if (data.eventType === 'run_started') {
        // If the run is already running, return it without inserting a
        // duplicate run_started event.  This makes run_started idempotent
        // for concurrent invocations: replay is deterministic, so letting
        // multiple callers proceed with the same run is safe.  We skip
        // preloaded events here because this is a rare race-condition path
        // — the runtime falls back to loading events separately.
        if (currentRun?.status === 'running') {
          const [fullRun] = await drizzle
            .select()
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .limit(1);
          if (fullRun) {
            return { run: deserializeRunError(compact(fullRun)) };
          }
        }

        // One transaction with its event: a run left `running` without its
        // run_started would take the early return above on every later
        // delivery, so the event would never be written.
        // The UPDATE is guarded like the terminal one below: a run that ended
        // after the validation read above must not move back to `running`,
        // which would leave a row with a completion and a live status.
        value = await drizzle.transaction(async (tx) => {
          const [runValue] = await tx
            .update(Schema.runs)
            .set({
              status: 'running',
              startedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(Schema.runs.runId, effectiveRunId),
                notInArray(Schema.runs.status, TERMINAL_WORKFLOW_RUN_STATUSES)
              )
            )
            .returning();
          if (runValue) {
            run = deserializeRunError(compact(runValue));
          } else {
            const [existing] = await tx
              .select({ status: Schema.runs.status })
              .from(Schema.runs)
              .where(eq(Schema.runs.runId, effectiveRunId))
              .limit(1);
            if (existing && isTerminalWorkflowRunStatus(existing.status)) {
              throw new RunExpiredError(
                `Workflow run "${effectiveRunId}" is already in terminal state "${existing.status}"`
              );
            }
          }
          return insertOwnEvent(tx);
        });
      }

      // Terminal run statuses for use in SQL WHERE clauses (atomic guard).
      // Must match the Vercel world's conditional expressions:
      //   ne(status, 'completed') AND ne(status, 'failed') AND ne(status, 'cancelled')
      const terminalRunStatuses: (typeof Schema.runs.status.enumValues)[number][] =
        ['completed', 'failed', 'cancelled'];

      // Handle run_completed, run_failed and run_cancelled: move the run to
      // its terminal state, remove its hooks and waits, and write the terminal
      // event, all in ONE transaction. Committed separately, a process that
      // dies after the UPDATE leaves a terminal run with no terminal event,
      // and every redelivery is then refused as terminal.
      // The guarded UPDATE prevents transitioning an already-terminal run.
      // Note: idempotent run_cancelled on already-cancelled runs is handled
      // earlier in the pre-validation block (creates event and returns early).
      if (
        data.eventType === 'run_completed' ||
        data.eventType === 'run_failed' ||
        data.eventType === 'run_cancelled'
      ) {
        let terminalSet: Partial<typeof Schema.runs.$inferInsert>;
        if (data.eventType === 'run_completed') {
          const eventData = (data as any).eventData as { output?: any };
          terminalSet = {
            status: 'completed',
            output: eventData.output as SerializedContent | undefined,
          };
        } else if (data.eventType === 'run_failed') {
          const eventData = (data as any).eventData as {
            error: any;
            errorCode?: string;
          };
          const errorMessage =
            typeof eventData.error === 'string'
              ? eventData.error
              : (eventData.error?.message ?? 'Unknown error');
          terminalSet = {
            status: 'failed',
            error: {
              message: errorMessage,
              stack: eventData.error?.stack,
              code: eventData.errorCode,
            },
          };
        } else {
          terminalSet = { status: 'cancelled' };
        }
        value = await drizzle.transaction(async (tx) => {
          const [runValue] = await tx
            .update(Schema.runs)
            .set({ ...terminalSet, completedAt: now, updatedAt: now })
            .where(
              and(
                eq(Schema.runs.runId, effectiveRunId),
                notInArray(Schema.runs.status, terminalRunStatuses)
              )
            )
            .returning();
          if (runValue) {
            run = deserializeRunError(compact(runValue));
          } else {
            const [existing] = await tx
              .select({ status: Schema.runs.status })
              .from(Schema.runs)
              .where(eq(Schema.runs.runId, effectiveRunId))
              .limit(1);
            if (!existing) {
              throw new WorkflowRunNotFoundError(effectiveRunId);
            }
            if (isRunTerminal(existing.status)) {
              throw new EntityConflictError(
                `Cannot transition run from terminal state "${existing.status}"`
              );
            }
          }

          // Delete all hooks and waits for this run to allow token reuse.
          // Before the event insert, so every row lock this transaction needs
          // is held before it takes a position: a hook_disposed holding a
          // hook's lock while it inserts must never wait on a position this
          // transaction holds.
          await tx
            .delete(Schema.hooks)
            .where(eq(Schema.hooks.runId, effectiveRunId));
          await tx
            .delete(Schema.waits)
            .where(eq(Schema.waits.runId, effectiveRunId));

          return insertOwnEvent(tx);
        });
      }

      // Handle step_started event: increment attempt and set the step to
      // running, then write the matching event log entry in the same
      // transaction. The guarded UPDATE takes the step row lock; keeping the
      // event INSERT behind that lock prevents a late step_started from being
      // ordered after a concurrent terminal event that already won the row.
      if (data.eventType === 'step_started') {
        value = await drizzle.transaction(async (tx) => {
          // Retried steps may be scheduled for later. Keep this check inside
          // the transaction so the step_started write cannot slip past it.
          if (
            validatedStep?.retryAfter &&
            validatedStep.retryAfter.getTime() > Date.now()
          ) {
            throw new TooEarlyError(
              `Cannot start step "${data.correlationId}": retryAfter timestamp has not been reached yet`,
              {
                retryAfter: Math.ceil(
                  (validatedStep.retryAfter.getTime() - Date.now()) / 1000
                ),
              }
            );
          }

          // The terminal-state guard is part of the UPDATE, not just the
          // earlier validation read. That closes the race where another
          // writer completes/fails the step between validation and start.
          const [stepValue] = await tx
            .update(Schema.steps)
            .set({
              status: 'running',
              // Increment attempt counter using SQL
              attempt: sql`${Schema.steps.attempt} + 1`,
              // Only set startedAt on first start — use COALESCE so concurrent
              // step_started calls can't clobber the original timestamp.
              startedAt: sql`COALESCE(${Schema.steps.startedAt}, ${now.toISOString()})`,
              // Always clear retryAfter now that the step has started
              retryAfter: null,
            })
            .where(
              and(
                eq(Schema.steps.runId, effectiveRunId),
                eq(Schema.steps.stepId, data.correlationId!),
                // Only update if not already in terminal state (prevents TOCTOU race)
                notInArray(Schema.steps.status, terminalStepStatuses)
              )
            )
            .returning();

          if (stepValue) {
            step = deserializeStepError(compact(stepValue));
          } else {
            // Step not updated - check if it exists and why
            const [existing] = await tx
              .select({ status: Schema.steps.status })
              .from(Schema.steps)
              .where(
                and(
                  eq(Schema.steps.runId, effectiveRunId),
                  eq(Schema.steps.stepId, data.correlationId!)
                )
              )
              .limit(1);
            if (!existing) {
              throw new WorkflowWorldError(
                `Step "${data.correlationId}" not found`
              );
            }
            if (isStepTerminal(existing.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${existing.status}"`
              );
            }
          }

          // Allocate the step_started ULID only after the guarded step UPDATE
          // has acquired and passed the row lock. Without a sequence, this is
          // the local ordering guarantee we can provide: a writer blocked on
          // the step row will not carry an older event id into a later insert.
          const stepStartedEventId = `wevt_${ulid()}`;
          eventId = stepStartedEventId;
          const [eventValue] = await tx
            .insert(events)
            .values({
              runId: effectiveRunId,
              eventId: stepStartedEventId,
              correlationId: data.correlationId,
              eventType: data.eventType,
              eventData: storedEventData,
              specVersion: effectiveSpecVersion,
            })
            .returning({ createdAt: events.createdAt });

          if (!eventValue) {
            throw new EntityConflictError(
              `Event ${stepStartedEventId} could not be created`
            );
          }
          return eventValue;
        });
      }

      // Handle step_completed and step_failed events: move the step to its
      // terminal state and write the matching event log entry in ONE
      // transaction, as step_started does. Committed separately, a process
      // that dies between the two leaves a terminal step with no terminal
      // event: the replayed step_started is then refused as terminal and the
      // run never advances past the step. The guarded UPDATE also takes the
      // step row lock, so the event id is allocated behind it.
      if (
        data.eventType === 'step_completed' ||
        data.eventType === 'step_failed'
      ) {
        const terminalEventData = (data as any).eventData as {
          result?: any;
          error?: any;
          stack?: string;
        };
        const errorMessage =
          typeof terminalEventData.error === 'string'
            ? terminalEventData.error
            : (terminalEventData.error?.message ?? 'Unknown error');
        const terminalSet =
          data.eventType === 'step_completed'
            ? {
                status: 'completed' as const,
                output: terminalEventData.result as
                  | SerializedContent
                  | undefined,
                completedAt: now,
              }
            : {
                status: 'failed' as const,
                error: {
                  message: errorMessage,
                  stack: terminalEventData.stack,
                },
                completedAt: now,
              };

        value = await drizzle.transaction(async (tx) => {
          const [stepValue] = await tx
            .update(Schema.steps)
            .set(terminalSet)
            .where(
              and(
                eq(Schema.steps.runId, effectiveRunId),
                eq(Schema.steps.stepId, data.correlationId!),
                notInArray(Schema.steps.status, terminalStepStatuses)
              )
            )
            .returning();

          if (stepValue) {
            step = deserializeStepError(compact(stepValue));
          } else {
            // Step not updated - check if it exists and why
            const [existing] = await tx
              .select({ status: Schema.steps.status })
              .from(Schema.steps)
              .where(
                and(
                  eq(Schema.steps.runId, effectiveRunId),
                  eq(Schema.steps.stepId, data.correlationId!)
                )
              )
              .limit(1);
            if (!existing) {
              throw new WorkflowWorldError(
                `Step "${data.correlationId}" not found`
              );
            }
            if (isStepTerminal(existing.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${existing.status}"`
              );
            }
          }

          // Allocated only after the guarded UPDATE has acquired and passed the
          // step row lock, matching step_started's ordering guarantee: a writer
          // blocked on the row must not carry an earlier id into a later insert.
          const terminalEventId = `wevt_${ulid()}`;
          eventId = terminalEventId;
          const [eventValue] = await tx
            .insert(events)
            .values({
              runId: effectiveRunId,
              eventId: terminalEventId,
              correlationId: data.correlationId,
              eventType: data.eventType,
              eventData: storedEventData,
              specVersion: effectiveSpecVersion,
            })
            .returning({ createdAt: events.createdAt });

          if (!eventValue) {
            throw new EntityConflictError(
              `Event for step "${data.correlationId}" could not be created`
            );
          }
          return eventValue;
        });
      }

      // Handle step_retrying event: sets status back to 'pending', records error
      // Uses conditional UPDATE to prevent retrying an already-terminal step.
      if (data.eventType === 'step_retrying') {
        const eventData = (data as any).eventData as {
          error?: any;
          stack?: string;
          retryAfter?: Date;
        };
        const errorMessage =
          typeof eventData.error === 'string'
            ? eventData.error
            : (eventData.error?.message ?? 'Unknown error');

        // One transaction with its event, as step_started does: a step put
        // back to pending without its step_retrying would retry with no
        // record of the failed attempt in the log.
        value = await drizzle.transaction(async (tx) => {
          const [stepValue] = await tx
            .update(Schema.steps)
            .set({
              status: 'pending',
              error: {
                message: errorMessage,
                stack: eventData.stack,
              },
              retryAfter: eventData.retryAfter,
            })
            .where(
              and(
                eq(Schema.steps.runId, effectiveRunId),
                eq(Schema.steps.stepId, data.correlationId!),
                notInArray(Schema.steps.status, terminalStepStatuses)
              )
            )
            .returning();
          if (stepValue) {
            step = deserializeStepError(compact(stepValue));
          } else {
            // Step not updated - check if it exists and why
            const [existing] = await tx
              .select({ status: Schema.steps.status })
              .from(Schema.steps)
              .where(
                and(
                  eq(Schema.steps.runId, effectiveRunId),
                  eq(Schema.steps.stepId, data.correlationId!)
                )
              )
              .limit(1);
            if (!existing) {
              throw new WorkflowWorldError(
                `Step "${data.correlationId}" not found`
              );
            }
            if (isStepTerminal(existing.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${existing.status}"`
              );
            }
          }
          return insertOwnEvent(tx);
        });
      }

      // Handle hook_created event: create hook entity
      // Uses prepared statement for token uniqueness check (performance optimization)
      if (data.eventType === 'hook_created') {
        const eventData = (data as any).eventData as {
          token: string;
          metadata?: any;
          isWebhook?: boolean;
        };

        // Check for duplicate token using prepared statement
        const [existingHook] = await getHookByToken.execute({
          token: eventData.token,
        });
        if (existingHook) {
          // Idempotency: if the existing hook is the *same* (runId, hookId)
          // we are trying to create, this is either a duplicate / replayed
          // processing of the same hook_created (not a real conflict), or
          // an orphaned hook row from a prior crashed attempt (the hook
          // INSERT below landed but the events INSERT below didn't —
          // these writes are not in one transaction). Distinguish by
          // checking whether the `hook_created` event actually exists in
          // the event log:
          //   - exists → real duplicate: throw EntityConflictError so the
          //     runtime's concurrent-replay catch path (matching the
          //     step_created path) swallows it, instead of producing a
          //     self-conflict in the event log that would later replay
          //     as HookConflictError.
          //     See https://github.com/vercel/workflow/issues/2283.
          //   - missing → orphaned hook row (crash between hook INSERT
          //     and events INSERT): skip the hook insert (the existing
          //     row already has the desired state) and fall through to
          //     the events INSERT below, completing the partial write.
          if (
            existingHook.runId === effectiveRunId &&
            existingHook.hookId === data.correlationId
          ) {
            const [existingEvent] = await getHookCreatedEvent.execute({
              runId: effectiveRunId,
              correlationId: data.correlationId,
              eventType: 'hook_created',
            });
            if (existingEvent) {
              throw new EntityConflictError(
                `Hook "${data.correlationId}" already created`
              );
            }
            // Orphaned hook row: hook row exists but no hook_created
            // event in the log. Skip the hook insert below (the row
            // already exists with our (runId, hookId)) and let the
            // outer code path emit the hook_created event, completing
            // the partial write. We also re-fetch the existing hook
            // row so the EventResult carries the actual persisted
            // entity rather than `undefined`.
            const [recoveredHookValue] = await drizzle
              .select()
              .from(Schema.hooks)
              .where(eq(Schema.hooks.hookId, data.correlationId!))
              .limit(1);
            if (recoveredHookValue) {
              recoveredHookValue.metadata ||= recoveredHookValue.metadataJson;
              hook = HookSchema.parse(compact(recoveredHookValue));
            }
          } else {
            // Cross-hook / cross-run conflict: a different
            // (runId, hookId) holds this token. Create a hook_conflict
            // event instead of throwing 409 — this lets the workflow
            // continue and fail gracefully when the hook is awaited.
            const conflictEventData = {
              token: eventData.token,
              conflictingRunId: existingHook.runId,
            };
            const conflictEventId = getEventId();

            const [conflictValue] = await drizzle
              .insert(events)
              .values({
                runId: effectiveRunId,
                eventId: conflictEventId,
                correlationId: data.correlationId,
                eventType: 'hook_conflict',
                eventData: conflictEventData,
                specVersion: effectiveSpecVersion,
              })
              .returning({ createdAt: events.createdAt });

            if (!conflictValue) {
              throw new EntityConflictError(
                `Event ${conflictEventId} could not be created`
              );
            }

            const conflictResult = {
              eventType: 'hook_conflict' as const,
              correlationId: data.correlationId,
              eventData: conflictEventData,
              ...conflictValue,
              runId: effectiveRunId,
              eventId: conflictEventId,
            };
            const parsedConflict = EventSchema.parse(conflictResult);
            const resolveData = params?.resolveData ?? 'all';
            return {
              event: stripEventDataRefs(parsedConflict, resolveData),
              run,
              step,
              hook: undefined,
            };
          }
        } else {
          const [hookValue] = await drizzle
            .insert(Schema.hooks)
            .values({
              runId: effectiveRunId,
              hookId: data.correlationId!,
              token: eventData.token,
              metadata: eventData.metadata as SerializedContent,
              ownerId: '', // TODO: get from context
              projectId: '', // TODO: get from context
              environment: '', // TODO: get from context
              // Propagate specVersion from the event to the hook entity
              specVersion: effectiveSpecVersion,
              isWebhook: eventData.isWebhook,
            })
            .onConflictDoNothing()
            .returning();
          if (hookValue) {
            hookValue.metadata ||= hookValue.metadataJson;
            hook = HookSchema.parse(compact(hookValue));
          }
        }
      }

      // Handle hook_disposed event: delete the hook entity and append the
      // disposal in ONE transaction.
      //
      // `DELETE ... RETURNING` ensures only one concurrent caller succeeds — if
      // no rows are returned, the hook was already disposed. The delete also
      // takes the hook row's lock, and the transaction is what holds it until
      // the `hook_disposed` row exists. Committed separately (as this used to
      // be), the lock is released at the delete's own autocommit, which leaves a
      // window for a resume to pass its existence check and land its
      // `hook_received` AFTER this disposal. That order is durable, and it
      // corrupts the owning run for good: no replay can consume a delivery
      // behind the disposal that retired the hook's consumer, so it strands,
      // every replay reports divergence and the run ends in
      // CorruptedEventLogError. See vercel/workflow#2781, which fixed the same
      // ordering for world-local.
      if (data.eventType === 'hook_disposed' && data.correlationId) {
        const disposedHookId = data.correlationId;
        value = await drizzle.transaction(async (tx) => {
          const [deleted] = await tx
            .delete(Schema.hooks)
            .where(eq(Schema.hooks.hookId, disposedHookId))
            .returning({ hookId: Schema.hooks.hookId });
          if (!deleted) {
            throw new EntityConflictError(
              `Hook "${disposedHookId}" already disposed`
            );
          }

          // Allocated only after the lock is held, matching hook_received's
          // ordering guarantee: a writer that had to wait must not carry an
          // earlier id into a later insert.
          const disposedEventId = `wevt_${ulid()}`;
          eventId = disposedEventId;
          const [eventValue] = await tx
            .insert(events)
            .values({
              runId: effectiveRunId,
              eventId: disposedEventId,
              correlationId: disposedHookId,
              eventType: data.eventType,
              eventData: storedEventData,
              specVersion: effectiveSpecVersion,
            })
            .returning({ createdAt: events.createdAt });
          if (!eventValue) {
            throw new EntityConflictError(
              `Event for hook "${disposedHookId}" could not be created`
            );
          }
          return eventValue;
        });
      }

      // Handle hook_received event: re-check the hook under its own row lock
      // and append the delivery in the SAME transaction.
      //
      // This is the ordering the unlocked existence read near the top of
      // `create` cannot settle. `FOR UPDATE` blocks on the disposer's `DELETE`,
      // which holds that lock until its `hook_disposed` row is committed, then
      // re-evaluates: either this delivery got the lock first and its
      // `hook_received` is ordered BEFORE the disposal, or the disposer got it
      // and the row is gone and this delivery is refused. The one order that is
      // unreachable is the one that corrupts the run — a `hook_received`
      // journaled behind its hook's `hook_disposed`, which no replay can
      // consume.
      //
      // Under READ COMMITTED (Postgres' default, which these transactions use)
      // a locked read of a row deleted by the transaction it waited on returns
      // no row rather than raising, so the refusal needs no
      // serialization-failure handling. Reported as HookNotFoundError, matching
      // the unlocked check and the public resume contract for a hook that can
      // no longer receive.
      if (data.eventType === 'hook_received' && data.correlationId) {
        const receivedHookId = data.correlationId;
        value = await drizzle.transaction(async (tx) => {
          const [liveHook] = await tx
            .select({ hookId: Schema.hooks.hookId })
            .from(Schema.hooks)
            .where(eq(Schema.hooks.hookId, receivedHookId))
            .for('update')
            .limit(1);
          if (!liveHook) {
            throw new HookNotFoundError(receivedHookId);
          }

          // Allocated only after the row lock is acquired, matching
          // step_started's ordering guarantee: a writer blocked on a lock must
          // not carry an earlier id into a later insert.
          const receivedEventId = `wevt_${ulid()}`;
          eventId = receivedEventId;
          const [eventValue] = await tx
            .insert(events)
            .values({
              runId: effectiveRunId,
              eventId: receivedEventId,
              correlationId: receivedHookId,
              eventType: data.eventType,
              eventData: storedEventData,
              specVersion: effectiveSpecVersion,
            })
            .returning({ createdAt: events.createdAt });

          if (!eventValue) {
            throw new EntityConflictError(
              `Event for hook "${receivedHookId}" could not be created`
            );
          }
          return eventValue;
        });
      }

      // Handle wait_created event: create the wait entity and its event in ONE
      // transaction. Committed separately, a process that dies between the
      // two leaves a wait row with no wait_created, and every redelivery is
      // then refused as a duplicate, so the event is never written.
      if (data.eventType === 'wait_created') {
        const eventData = (data as any).eventData as {
          resumeAt?: Date;
        };
        const waitId = `${effectiveRunId}-${data.correlationId}`;
        try {
          value = await drizzle.transaction(async (tx) => {
            let [waitValue] = await tx
              .insert(Schema.waits)
              .values({
                waitId,
                runId: effectiveRunId,
                status: 'waiting',
                resumeAt: eventData.resumeAt,
                specVersion: effectiveSpecVersion,
              })
              .onConflictDoNothing()
              .returning();
            if (!waitValue) {
              const [existingEvent] = await tx
                .select({ eventId: events.eventId })
                .from(events)
                .where(
                  and(
                    eq(events.runId, effectiveRunId),
                    eq(events.correlationId, data.correlationId!),
                    eq(events.eventType, 'wait_created')
                  )
                )
                .limit(1);
              if (!existingEvent) {
                // A waiting row without its event was left by the old
                // non-transactional path. Keep the row and complete the
                // missing event, as step_created does, so existing orphans
                // recover while new partial writes cannot happen. A row that
                // already completed is not touched: its wait_created would
                // land behind its completion.
                [waitValue] = await tx
                  .select()
                  .from(Schema.waits)
                  .where(
                    and(
                      eq(Schema.waits.waitId, waitId),
                      eq(Schema.waits.status, 'waiting')
                    )
                  )
                  .for('update')
                  .limit(1);
              }
              if (!waitValue) {
                throw new EntityConflictError(
                  `Wait "${data.correlationId}" already exists`
                );
              }
            }
            wait = {
              waitId: waitValue.waitId,
              runId: waitValue.runId,
              status: waitValue.status,
              resumeAt: waitValue.resumeAt ?? undefined,
              completedAt: waitValue.completedAt ?? undefined,
              createdAt: waitValue.createdAt,
              updatedAt: waitValue.updatedAt,
              specVersion: waitValue.specVersion ?? undefined,
            };
            return insertOwnEvent(tx);
          });
        } catch (err) {
          throw asCorrelationConflict(err);
        }
      }

      // Handle wait_completed event: transition the wait to 'completed' and
      // write its event in ONE transaction. Committed separately, a process
      // that dies between the two leaves a completed wait with no
      // wait_completed: every later completion is refused as a duplicate,
      // while replay still sees an elapsed, uncompleted wait and schedules
      // another attempt, forever. The conditional UPDATE rejects duplicate
      // completions (same pattern as step_completed).
      if (data.eventType === 'wait_completed') {
        const waitId = `${effectiveRunId}-${data.correlationId}`;
        value = await drizzle.transaction(async (tx) => {
          let [waitValue] = await tx
            .update(Schema.waits)
            .set({
              status: 'completed',
              completedAt: now,
            })
            .where(
              and(
                eq(Schema.waits.waitId, waitId),
                eq(Schema.waits.status, 'waiting')
              )
            )
            .returning();
          if (!waitValue) {
            // Wait not updated - check if it exists and why. Locked, so that
            // of two writers completing an orphan below only the first
            // writes: the second waits here, then finds its event.
            const [existing] = await tx
              .select()
              .from(Schema.waits)
              .where(eq(Schema.waits.waitId, waitId))
              .for('update')
              .limit(1);
            if (!existing) {
              throw new WorkflowWorldError(
                `Wait "${data.correlationId}" not found`
              );
            }
            if (existing.status === 'completed') {
              const [existingEvent] = await tx
                .select({ eventId: events.eventId })
                .from(events)
                .where(
                  and(
                    eq(events.runId, effectiveRunId),
                    eq(events.correlationId, data.correlationId!),
                    eq(events.eventType, 'wait_completed')
                  )
                )
                .limit(1);
              if (existingEvent) {
                throw new EntityConflictError(
                  `Wait "${data.correlationId}" already completed`
                );
              }
              // A completed row without its event was left by the old
              // non-transactional path. Write the missing event rather than
              // refusing, so the run that is looping on it recovers.
              waitValue = existing;
            }
          }
          if (waitValue) {
            wait = {
              waitId: waitValue.waitId,
              runId: waitValue.runId,
              status: waitValue.status,
              resumeAt: waitValue.resumeAt ?? undefined,
              completedAt: waitValue.completedAt ?? undefined,
              createdAt: waitValue.createdAt,
              updatedAt: waitValue.updatedAt,
              specVersion: waitValue.specVersion ?? undefined,
            };
          }
          return insertOwnEvent(tx);
        });
      }

      try {
        if (!value) {
          // Handle step_created event: create the step entity and append its
          // event log entry in ONE transaction. Committed separately (as this
          // used to be), a crash between the two writes leaves a step row with
          // no matching `step_created` event, which no replay can reconstruct.
          if (data.eventType === 'step_created') {
            const eventData = (data as any).eventData as {
              stepName: string;
              input: any;
            };
            const created = await drizzle.transaction(async (tx) => {
              let [stepValue] = await tx
                .insert(Schema.steps)
                .values({
                  runId: effectiveRunId,
                  stepId: data.correlationId!,
                  stepName: eventData.stepName,
                  input: eventData.input as SerializedContent,
                  status: 'pending',
                  attempt: 0,
                  // Propagate specVersion from the event to the step entity
                  specVersion: effectiveSpecVersion,
                })
                .onConflictDoNothing()
                .returning();
              if (!stepValue) {
                const [existingEvent] = await tx
                  .select({ eventId: events.eventId })
                  .from(events)
                  .where(
                    and(
                      eq(events.runId, effectiveRunId),
                      eq(events.correlationId, data.correlationId!),
                      eq(events.eventType, 'step_created')
                    )
                  )
                  .limit(1);
                if (existingEvent) {
                  throw new EntityConflictError(
                    `step_created for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`
                  );
                }

                // A row without its matching event was left by the old
                // non-transactional path. Keep the row and complete the
                // missing event inside this transaction so existing orphans
                // remain recoverable while new partial writes cannot escape.
                [stepValue] = await tx
                  .select()
                  .from(Schema.steps)
                  .where(
                    and(
                      eq(Schema.steps.runId, effectiveRunId),
                      eq(Schema.steps.stepId, data.correlationId!)
                    )
                  )
                  .limit(1);
                if (!stepValue) {
                  throw new EntityConflictError(
                    `step_created for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`
                  );
                }
              }

              const [eventValue] = await tx
                .insert(events)
                .values({
                  runId: effectiveRunId,
                  eventId: getEventId(),
                  correlationId: data.correlationId,
                  eventType: data.eventType,
                  eventData: storedEventData,
                  specVersion: effectiveSpecVersion,
                })
                .returning({ createdAt: events.createdAt });
              if (!eventValue) {
                throw new EntityConflictError(
                  `step_created for run "${effectiveRunId}" could not be created`
                );
              }
              return { eventValue, stepValue };
            });

            step = deserializeStepError(compact(created.stepValue));
            value = created.eventValue;
          } else {
            [value] = await drizzle
              .insert(events)
              .values({
                runId: effectiveRunId,
                eventId: getEventId(),
                correlationId: data.correlationId,
                eventType: data.eventType,
                eventData: storedEventData,
                specVersion: effectiveSpecVersion,
              })
              .returning({ createdAt: events.createdAt });
          }
        }
      } catch (err) {
        throw asCorrelationConflict(err);
      }
      if (!value) {
        throw new EntityConflictError(
          `Event ${getEventId()} could not be created`
        );
      }
      const result = {
        ...data,
        ...value,
        runId: effectiveRunId,
        eventId: getEventId(),
        ...(storedEventData !== undefined
          ? { eventData: storedEventData }
          : {}),
      };
      // Strip eventData leaked by ...data spread for run_started events.
      // The eventData (run input for resilient start) belongs on
      // run_created only; storedEventData is already undefined above.
      if (data.eventType === 'run_started') {
        delete (result as any).eventData;
      }
      const parsed = EventSchema.parse(result);
      const resolveData = params?.resolveData ?? 'all';

      // For run_started: include all events so the runtime can skip
      // the initial events.list call and reduce TTFB.
      let allEvents: Event[] | undefined;
      let cursor: string | null | undefined;
      let hasMore: boolean | undefined;
      if (data.eventType === 'run_started' && run) {
        const eventRows = await drizzle
          .select()
          .from(Schema.events)
          .where(eq(Schema.events.runId, effectiveRunId))
          .orderBy(Schema.events.eventId);
        allEvents = eventRows.map((e) => {
          e.eventData ||= e.eventDataJson;
          const parsed = EventSchema.parse(compact(e));
          return stripEventDataRefs(parsed, resolveData);
        });
        cursor = allEvents.at(-1)?.eventId ?? null;
        hasMore = false;
      }

      return {
        event: stripEventDataRefs(parsed, resolveData),
        run,
        step,
        hook,
        wait,
        events: allEvents,
        cursor,
        hasMore,
      };
    },
    async get(
      runId: string,
      eventId: string,
      params?: GetEventParams
    ): Promise<Event> {
      const [value] = await drizzle
        .select()
        .from(events)
        .where(and(eq(events.runId, runId), eq(events.eventId, eventId)))
        .limit(1);

      if (!value) {
        throw new WorkflowWorldError(`Event not found: ${eventId}`);
      }

      value.eventData ||= value.eventDataJson;
      const parsed = EventSchema.parse(compact(value));
      const resolveData = params?.resolveData ?? 'all';
      return stripEventDataRefs(parsed, resolveData);
    },
    async list(params: ListEventsParams): Promise<PaginatedResponse<Event>> {
      const limit = params?.pagination?.limit ?? 100;
      const sortOrder = params.pagination?.sortOrder || 'asc';
      const order =
        sortOrder === 'desc'
          ? { by: desc(events.eventId), compare: lt }
          : { by: events.eventId, compare: gt };
      const all = await drizzle
        .select()
        .from(events)
        .where(
          and(
            eq(events.runId, params.runId),
            map(params.pagination?.cursor, (c) =>
              order.compare(events.eventId, c)
            )
          )
        )
        .orderBy(order.by)
        .limit(limit + 1);

      const values = all.slice(0, limit);

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => {
          v.eventData ||= v.eventDataJson;
          const parsed = EventSchema.parse(compact(v));
          return stripEventDataRefs(parsed, resolveData);
        }),
        cursor: values.at(-1)?.eventId ?? null,
        hasMore: all.length > limit,
      };
    },
    async listByCorrelationId(params) {
      const limit = params?.pagination?.limit ?? 100;
      const sortOrder = params.pagination?.sortOrder || 'asc';
      const order =
        sortOrder === 'desc'
          ? { by: desc(events.eventId), compare: lt }
          : { by: events.eventId, compare: gt };
      const all = await drizzle
        .select()
        .from(events)
        .where(
          and(
            eq(events.correlationId, params.correlationId),
            params.runId !== undefined
              ? eq(events.runId, params.runId)
              : undefined,
            map(params.pagination?.cursor, (c) =>
              order.compare(events.eventId, c)
            )
          )
        )
        .orderBy(order.by)
        .limit(limit + 1);

      const values = all.slice(0, limit);

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => {
          v.eventData ||= v.eventDataJson;
          const parsed = EventSchema.parse(compact(v));
          return stripEventDataRefs(parsed, resolveData);
        }),
        cursor: values.at(-1)?.eventId ?? null,
        hasMore: all.length > limit,
      };
    },
  };
}

export function createHooksStorage(drizzle: Drizzle): Storage['hooks'] {
  const { hooks } = Schema;
  const getByToken = drizzle
    .select()
    .from(hooks)
    .where(eq(hooks.token, sql.placeholder('token')))
    .limit(1)
    .prepare('workflow_hooks_get_by_token');

  return {
    async get(hookId, params) {
      const [value] = await drizzle
        .select()
        .from(hooks)
        .where(eq(hooks.hookId, hookId))
        .limit(1);
      value.metadata ||= value.metadataJson;
      const parsed = HookSchema.parse(compact(value));
      parsed.isWebhook ??= true;
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },
    async getByToken(token, params) {
      const [value] = await getByToken.execute({ token });
      if (!value) {
        throw new HookNotFoundError(token);
      }
      value.metadata ||= value.metadataJson;
      const parsed = HookSchema.parse(compact(value));
      parsed.isWebhook ??= true;
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },
    async list(params: ListHooksParams) {
      const limit = params?.pagination?.limit ?? 100;
      const fromCursor = params?.pagination?.cursor;
      const sortOrder = params?.pagination?.sortOrder ?? 'asc';
      const orderFn = sortOrder === 'asc' ? asc : desc;
      const cursorFn = sortOrder === 'asc' ? gt : lt;
      const all = await drizzle
        .select()
        .from(hooks)
        .where(
          and(
            map(params.runId, (id) => eq(hooks.runId, id)),
            map(fromCursor, (c) => cursorFn(hooks.hookId, c))
          )
        )
        .orderBy(orderFn(hooks.hookId))
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => {
          v.metadata ||= v.metadataJson;
          const parsed = HookSchema.parse(compact(v));
          return filterHookData(parsed, resolveData);
        }),
        cursor: values.at(-1)?.hookId ?? null,
        hasMore,
      };
    },
  };
}

export function createStepsStorage(drizzle: Drizzle): Storage['steps'] {
  const { steps } = Schema;

  return {
    get: (async (runId, stepId, params) => {
      // If runId is not provided, query only by stepId
      const whereClause = runId
        ? and(eq(steps.stepId, stepId), eq(steps.runId, runId))
        : eq(steps.stepId, stepId);

      const [value] = await drizzle
        .select()
        .from(steps)
        .where(whereClause)
        .limit(1);

      if (!value) {
        throw new WorkflowWorldError(`Step not found: ${stepId}`);
      }
      value.output ||= value.outputJson;
      value.input ||= value.inputJson;
      value.error ||= parseErrorJson(value.errorJson);
      const deserialized = deserializeStepError(compact(value));
      const parsed = StepSchema.parse(deserialized);
      const resolveData = params?.resolveData ?? 'all';
      return filterStepData(parsed, resolveData);
    }) as Storage['steps']['get'],
    list: (async (params) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;
      // Step ids are `step_<ulid>`, so id order is creation order.
      const sortOrder = params?.pagination?.sortOrder ?? 'desc';
      const orderFn = sortOrder === 'asc' ? asc : desc;
      const cursorFn = sortOrder === 'asc' ? gt : lt;

      const all = await drizzle
        .select()
        .from(steps)
        .where(
          and(
            eq(steps.runId, params.runId),
            map(fromCursor, (c) => cursorFn(steps.stepId, c))
          )
        )
        .orderBy(orderFn(steps.stepId))
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => {
          v.output ||= v.outputJson;
          v.input ||= v.inputJson;
          v.error ||= parseErrorJson(v.errorJson);
          const deserialized = deserializeStepError(compact(v));
          const parsed = StepSchema.parse(deserialized);
          return filterStepData(parsed, resolveData);
        }),
        hasMore,
        cursor: values.at(-1)?.stepId ?? null,
      };
    }) as Storage['steps']['list'],
  };
}

function filterStepData(step: Step, resolveData: 'none'): StepWithoutData;
function filterStepData(step: Step, resolveData: 'all'): Step;
function filterStepData(
  step: Step,
  resolveData: ResolveData
): Step | StepWithoutData;
function filterStepData(
  step: Step,
  resolveData: ResolveData
): Step | StepWithoutData {
  if (resolveData === 'none') {
    const { input: _, output: __, ...rest } = step;

    return { input: undefined, output: undefined, ...rest };
  }
  return step;
}

function filterRunData(
  run: WorkflowRun,
  resolveData: 'none'
): WorkflowRunWithoutData;
function filterRunData(run: WorkflowRun, resolveData: 'all'): WorkflowRun;
function filterRunData(
  run: WorkflowRun,
  resolveData: ResolveData
): WorkflowRun | WorkflowRunWithoutData;
function filterRunData(
  run: WorkflowRun,
  resolveData: ResolveData
): WorkflowRun | WorkflowRunWithoutData {
  if (resolveData === 'none') {
    const { input: _, output: __, ...rest } = run;

    return { input: undefined, output: undefined, ...rest };
  }
  return run;
}

function filterHookData(hook: Hook, resolveData: ResolveData): Hook {
  if (resolveData === 'none' && 'metadata' in hook) {
    const { metadata: _, ...rest } = hook;

    return { metadata: undefined, ...rest };
  }
  return hook;
}
