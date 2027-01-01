import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  EntityConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  InBandSupersededError,
  RunExpiredError,
  RunNotSupportedError,
  START_HOOK_ADMISSION_REJECTED,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import { debugLog } from '@workflow/utils';
import type {
  AnyEventRequest,
  AttributeChange,
  CreateEventParams,
  DeleteRunDataResult,
  Event,
  EventListResponse,
  EventLogSnapshot,
  EventResult,
  EventsResolveData,
  EventsSubscribeOptions,
  ExperimentalSetAttributesResult,
  GetEventParams,
  Hook,
  ListEventsParams,
  ListHooksParams,
  LockHandoff,
  PaginatedResponse,
  ResolveData,
  SerializedData,
  StartHook,
  Step,
  StepWithoutData,
  Storage,
  Wait,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  ATTRIBUTE_MAX_PER_RUN,
  AttributeValidationError,
  assertRateLimitKeyAllowed,
  DeleteRunsDataRequestSchema,
  decideRateLimit,
  decideRateWake,
  EVENT_ID_BODY_LENGTH,
  EVENT_ID_PREFIX,
  EventSchema,
  entityResolveData,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  getMaxEventsPerRun,
  HookSchema,
  isChildEntityCreationEvent,
  isChildEntityCreationEventType,
  isHookEventRequiringExistence,
  isLegacySpecVersion,
  isLockEventType,
  isRateEventType,
  isStartHookId,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  readRunRetention,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_LOCKS,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  StepSchema,
  slotToEventId,
  stripEventDataRefs,
  TERMINAL_STEP_STATUSES,
  TERMINAL_WORKFLOW_RUN_STATUSES,
  validateAttributeChanges,
  validateRateLimitCall,
  validateUlidTimestamp,
  WorkflowRunSchema,
} from '@workflow/world';
import { encode } from 'cbor-x';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  not,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { monotonicFactory } from 'ulid';
import { type Drizzle, type DrizzleHandle, Schema } from './drizzle/index.js';
import type { SerializedContent } from './drizzle/schema.js';
import {
  invocationDataExpired,
  invocationExpiredError,
} from './invocation-retention.js';
import {
  acquireLockCall,
  commitsBeforeRefusal,
  createLockCall,
  type LockCommit,
  reclaimRunLocks,
  releaseLockCall,
} from './locks.js';
import {
  addPurgeBackstop,
  purgeRunUserData,
  purgeRunUserDataIfZeroRetention,
  scrubStepWriteIfRunPurged,
} from './retention.js';
import { wasSwept } from './retention-sweep.js';
import { announceRunEvents, type RunEventsFeed } from './run-events.js';
import { graphileSchemaIdentifier } from './run-lease.js';
import {
  notifyRunTerminal,
  RUN_STATUS_POLL_INTERVAL_MS,
  type RunStatusListener,
} from './run-status.js';
import {
  admittedStartHook,
  decideStartHookAdmission,
  HOOK_TOKEN_CLAIM_UNIQUE,
  runStartHook,
  type StartHookDecision,
  startHookConflict,
} from './start-hook.js';
import { parseStoredEvent, parseStoredEvents } from './stored-event.js';
import { compact } from './util.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A drizzle handle, either the pool or a transaction. Slot allocation runs on
 * whichever one the caller is already inside, so the position an insert takes
 * commits or rolls back with the insert itself.
 */
type DrizzleLike = Pick<
  Drizzle,
  'insert' | 'update' | 'select' | 'with' | '$with'
>;

/** Only for legacy (pre-slot) runs; see `allocateEventId`. */
const legacyEventUlid = monotonicFactory();

/**
 * How many positions one insert will try before giving up. Reached only when a
 * run is taking concurrent writes faster than any of them can commit.
 */
const SLOT_INSERT_MAX_ATTEMPTS = 40;
/**
 * Collisions that retry the instant the conflicting writer settles.
 *
 * `ON CONFLICT DO NOTHING` does not skip an uncommitted conflicting row: the
 * unique-index check waits on that writer's transaction and only then reports
 * the conflict, so a lost race has already waited for exactly the thing the
 * next position depends on. Sleeping on top of that adds latency to a
 * suspension flush and buys nothing.
 *
 * The backoff below covers the shape blocking does not: writers that keep
 * arriving while the loop spins, where jittering the herd is the only way the
 * loop converges before it exhausts its attempts.
 */
const SLOT_INSERT_IMMEDIATE_ATTEMPTS = 8;
/** Backoff between collisions, so a wide fan-out spreads rather than lockstep. */
const SLOT_INSERT_BASE_DELAY_MS = 2;
const SLOT_INSERT_MAX_DELAY_MS = 40;

/**
 * Isolation for every transaction an event insert can run inside.
 *
 * {@link insertEventRow} answers a collision by recomputing the next position
 * and inserting again, which only terminates if the retry can see rows
 * committed since the transaction began. Under REPEATABLE READ or SERIALIZABLE
 * it cannot: every attempt reads the transaction's original snapshot, computes
 * the same taken position, and the loop runs to its limit and 503s. READ
 * COMMITTED is Postgres' default, so this is a statement of the requirement
 * rather than a change, and it keeps a database whose
 * `default_transaction_isolation` was raised from turning event writes into
 * timeouts. Inserts outside a transaction need nothing: a lone statement takes
 * a fresh snapshot at every isolation level.
 */
const SLOT_INSERT_TRANSACTION = { isolationLevel: 'read committed' } as const;

/**
 * Why a forced hook claim restarts its takeover. Each restart means the token
 * changed hands in between (another claim committed, or the owner released
 * it), so a claim restarts at most about once per concurrent claimer:
 * - `owner-changed`: the locked row no longer names the owner read before it.
 * - `row-gone`: the locked read waited on a row a concurrent takeover replaced.
 * - `claim-lost`: the token was free and a concurrent claim won the claim
 *   index.
 */
type TakeoverRestartReason = 'owner-changed' | 'row-gone' | 'claim-lost';

/** The pg error behind a drizzle wrapper, or an empty shape if there is none. */
function pgErrorOf(err: unknown): { code?: string; constraint?: string } {
  const direct = err as { code?: string; constraint?: string };
  if (direct?.code) {
    return direct;
  }
  return (
    (err as { cause?: { code?: string; constraint?: string } })?.cause ?? {}
  );
}

/**
 * The position a slot-numbered insert takes: one above the highest the run
 * already holds, read inside the INSERT that takes it.
 *
 * Nothing hands out a position ahead of the write that fills it. A writer that
 * loses a dedup race, or whose transaction rolls back, leaves the numbering
 * untouched, so a log missing a position is missing an *event* rather than
 * merely a number. The runtime depends on exactly that: it refuses to replay a
 * log with a hole, because a position nothing occupies cannot be told apart
 * from an event that never happened.
 *
 * A counter column would be cheaper and is what this used to be. It cannot
 * hold that property: a number handed out before the write lands is a number
 * lost whenever the write does not, and the resulting holes are permanent.
 *
 * The subquery is an index-only read of the primary key's last row for the
 * run, not a scan. Ordering is lexicographic, which is the same order as by
 * position because every body is zero-padded to a fixed width.
 *
 * Every numeric parameter is cast explicitly. `substring(text from $n)` with an
 * untyped parameter resolves to the *regular expression* overload rather than
 * the positional one, which quietly returns NULL for every id and hands every
 * writer the first slot.
 */
function nextSlotId(runId: string): SQL<string> {
  const bodyFrom = sql.raw(String(EVENT_ID_PREFIX.length + 1));
  const width = sql.raw(String(EVENT_ID_BODY_LENGTH));
  const noEvents = sql.raw(String(FIRST_EVENT_SLOT - 1));
  return sql<string>`${EVENT_ID_PREFIX} || lpad((coalesce((select cast(substring(prev.id from ${bodyFrom}) as bigint) from ${Schema.events} prev where prev.run_id = ${runId} order by prev.id desc limit 1), ${noEvents}) + 1)::text, ${width}, '0')`;
}

/**
 * RETURNING columns of a step write: the step row, and whether its run has
 * finished. Only a finished run's data can have been deleted (by zero
 * retention or on demand), so only then is a step write that may land after
 * the deletion checked (`scrubStepWriteIfRunPurged`), without a query for
 * every running run. A run that finishes while the step write is still open
 * cannot have its data deleted under it: the deletion updates the step row,
 * so it waits for this write to commit and then clears it.
 */
function stepRowAndRunFinished(runId: string) {
  return {
    ...getTableColumns(Schema.steps),
    runFinished: sql<boolean>`coalesce((select r.status in (${sql.join(
      TERMINAL_WORKFLOW_RUN_STATUSES.map((status) => sql`${status}`),
      sql`, `
    )}) from ${Schema.runs} r where r.id = ${runId}), false)`,
  };
}

/**
 * The id an insert for `runId` should allocate with: a slot expression for a
 * slot-numbered run, a fresh ULID for one that predates slots.
 *
 * A row in `workflow_event_slots` is the marker for the first case. Its
 * absence is exactly the "this run predates slots" signal, which is why the
 * table is still read even though nothing advances it any more.
 *
 * A legacy run keeps minting under the original `wevt_` prefix rather than
 * moving to `evnt_`: a mid-life prefix change would sort every new event
 * before every old one, since `evnt_` < `wevt_`.
 */
async function allocateEventId(
  db: DrizzleLike,
  runId: string
): Promise<string | SQL<string>> {
  const [row] = await db
    .select({ runId: Schema.eventSlots.runId })
    .from(Schema.eventSlots)
    .where(eq(Schema.eventSlots.runId, runId))
    .limit(1);
  return row ? nextSlotId(runId) : `wevt_${legacyEventUlid()}`;
}

/**
 * The refusal for a `hook_received` to a hook that no longer exists because
 * another run took its token over (`experimental_force`): a redirect, so
 * `resumeHook()` follows the token instead of dropping the payload. The
 * evidence is the hook's own `hook_disposed{forceClaimedBy}` row, which the
 * takeover writes in the hook's run; that the token now belongs to a hook
 * with a `claimedFrom` is not enough, since a hook its run disposed itself
 * may share its token with a later owner that took it from somebody else.
 * The error names the token's current owner (the end of a chain of
 * takeovers), falling back to the claimer the row names. `undefined` when
 * the hook was not taken over: the caller answers not-found.
 */
async function forceClaimRefusal(
  db: DrizzleLike,
  runId: string,
  hookId: string,
  eventData: unknown
): Promise<HookForceClaimedError | undefined> {
  const [disposal] = await db
    .select({
      eventData: Schema.events.eventData,
      eventDataJson: Schema.events.eventDataJson,
    })
    .from(Schema.events)
    .where(
      and(
        eq(Schema.events.runId, runId),
        eq(Schema.events.correlationId, hookId),
        eq(Schema.events.eventType, 'hook_disposed')
      )
    )
    .limit(1);
  const disposalData = (disposal?.eventData ?? disposal?.eventDataJson) as
    | {
        token?: unknown;
        forceClaimedBy?: { runId?: unknown; hookId?: unknown };
      }
    | undefined;
  const claimedBy = disposalData?.forceClaimedBy;
  if (
    typeof claimedBy?.runId !== 'string' ||
    typeof claimedBy.hookId !== 'string'
  ) {
    return undefined;
  }
  const requestToken = (eventData as { token?: unknown } | undefined)?.token;
  const token =
    typeof requestToken === 'string'
      ? requestToken
      : typeof disposalData?.token === 'string'
        ? disposalData.token
        : undefined;
  const [successor] =
    token === undefined
      ? []
      : await db
          .select({ runId: Schema.hooks.runId, hookId: Schema.hooks.hookId })
          .from(Schema.hooks)
          .where(eq(Schema.hooks.token, token))
          .limit(1);
  return new HookForceClaimedError(
    token ?? '',
    successor?.runId ?? claimedBy.runId,
    successor?.hookId ?? claimedBy.hookId
  );
}

/*
 * The in-band writer fence (`WorldCapabilities.inBandFence`).
 *
 * `workflow_event_slots.seq_in_band` counts the positions accepted from
 * in-band writes (writes by the run's orchestrator), `run_created` included,
 * so a run starts at {@link IN_BAND_SEQ_AT_RUN_CREATION}. An in-band create
 * is accepted only when its `expectedSeqInBand` equals the count, and the
 * check and the advance happen in the INSERT that takes the event's slot: a
 * data-modifying CTE runs
 *
 *   UPDATE workflow_event_slots SET seq_in_band = seq_in_band + 1
 *   WHERE run_id = $run AND seq_in_band = $expected
 *
 * and the event's id is the next slot only when that UPDATE matched, NULL
 * otherwise. A NULL id violates the primary key's NOT NULL, so a refused
 * write fails as a whole and allocates nothing, and an accepted one commits
 * its event and its count together: a reader never sees the count include an
 * event it cannot list.
 *
 * Several event types also update an entity row (the run's status or
 * attributes, a wait, an inline step) ahead of that insert. So every fenced
 * create runs in one transaction that first locks the run's slots row
 * (`SELECT ... FOR UPDATE`) and compares the count: a stale writer is refused
 * before it touches any row, and of concurrent writers holding the same count
 * only the first through the lock writes anything, its entity updates and
 * its event committing together. The CTE still guards the insert itself.
 * Only in-band writers take that lock; out-of-band writes never wait on it.
 *
 * A primary-key conflict (another writer took the slot first) is absorbed by
 * `ON CONFLICT DO NOTHING` after the CTE has already advanced the count, so
 * the insert puts it back before it retries at the next slot; when it cannot
 * (another in-band writer moved it meanwhile), this writer has been
 * superseded.
 *
 * Out-of-band writes never touch the count.
 */

/** Postgres error code for a NOT NULL violation. */
const NOT_NULL_VIOLATION = '23502';

/** The fence one in-band create applies to the first event it inserts for its run. */
interface PendingFence {
  runId: string;
  expected: number;
  /**
   * The write's `occurredAt`, stored as the event's `createdAt`: an in-band
   * write's time is the one its orchestrator chose, which a workflow that ran
   * ahead of the write has already read (see `Storage.events`).
   */
  occurredAt?: Date;
  /**
   * The write's `consumedThrough`, stored with the event it fences and
   * returned with it on every read (`capabilities.consumedThrough`).
   */
  consumedThrough?: number;
  /** Set once the fenced insert committed; later inserts are unfenced. */
  consumed: boolean;
}

// per-copy-ok: set and read within one `create` call, which runs entirely
// inside the module copy that defines it, so a context never has to cross a
// copy boundary.
const pendingFence = new AsyncLocalStorage<PendingFence>();

async function readSeqInBand(
  db: DrizzleLike,
  runId: string
): Promise<number | undefined> {
  const [row] = await db
    .select({ seqInBand: Schema.eventSlots.seqInBand })
    .from(Schema.eventSlots)
    .where(eq(Schema.eventSlots.runId, runId))
    .limit(1);
  return row?.seqInBand;
}

async function supersededError(
  db: DrizzleLike,
  runId: string,
  expected: number
): Promise<InBandSupersededError> {
  const current = await readSeqInBand(db, runId).catch(() => undefined);
  return new InBandSupersededError(
    `In-band write on run ${runId} expected seqInBand ${expected}, but the run is at ${current ?? 'unknown'}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
    current !== undefined ? { seqInBand: current } : undefined
  );
}

/**
 * One attempt of a fenced insert. Returns the committed row, `undefined` for
 * a slot conflict (the count was advanced and must be put back), or throws
 * {@link InBandSupersededError} when the count did not match.
 */
async function fencedInsertAttempt(
  db: DrizzleLike,
  values: Omit<typeof Schema.events.$inferInsert, 'eventId'> & {
    eventId: SQL<string>;
  },
  fence: PendingFence
): Promise<{ eventId: string; createdAt: Date } | undefined> {
  const slots = Schema.eventSlots;
  const advanced = db
    .$with('in_band_fence', { runId: slots.runId })
    .as(
      sql`update ${slots} set ${sql.identifier(slots.seqInBand.name)} = ${slots.seqInBand} + 1 where ${slots.runId} = ${fence.runId} and ${slots.seqInBand} = ${sql`${fence.expected}::integer`} returning ${slots.runId}`
    );
  try {
    const [row] = await db
      .with(advanced)
      .insert(Schema.events)
      .values({
        ...values,
        ...(fence.occurredAt ? { createdAt: fence.occurredAt } : {}),
        ...(fence.consumedThrough !== undefined
          ? { consumedThrough: fence.consumedThrough }
          : {}),
        eventId: sql<string>`(select ${values.eventId} from ${advanced})`,
      } as unknown as typeof Schema.events.$inferInsert)
      .onConflictDoNothing({
        target: [Schema.events.runId, Schema.events.eventId],
      })
      .returning({
        eventId: Schema.events.eventId,
        createdAt: Schema.events.createdAt,
      });
    return row;
  } catch (err) {
    if (pgErrorOf(err).code === NOT_NULL_VIOLATION) {
      throw await supersededError(db, fence.runId, fence.expected);
    }
    throw err;
  }
}

/**
 * Records that `runId` is owed an orchestrator delivery
 * (`workflow_runs.wake_pending`, cleared in queue.ts when one completes), in
 * the transaction of the event that wakes it: `hook_received`,
 * `hook_disposed`, `wait_completed`, `step_completed` or `step_failed`.
 * (`run_started` sets it in its own run update, for a first delivery that
 * dies after creating its hook or wait.) Called once the run row is locked,
 * or before the hook, wait or step row is, so the run row is always locked
 * first, as every other writer of both does.
 */
// ---------------------------------------------------------- rate limits

/** What a `rate_created` (or a call reserved again) asks for. */
interface RateCallRequest {
  key: string;
  limit: number;
  periodMs: number;
  burst?: number;
  expiresAt: Date | string;
  creatorMessageId?: string;
}

/** The event committed in place of a rate write. */
interface RateCommit {
  eventType: 'rate_created' | 'rate_acquired' | 'rate_failed';
  eventData: Record<string, unknown>;
}

/**
 * Reserves one call's slot on its key, under the key row's lock, in the
 * caller's transaction, and returns the event to commit in place of the
 * request: `rate_acquired` (the slot is now), `rate_created` with
 * `acquireAt` (later), or `rate_failed` (past its deadline, nothing
 * reserved). The same decision as world-local's `decideRateCreated` and the
 * Vercel World's backend.
 *
 * Race-free across runs: the row is inserted (idle) if missing, then locked
 * `FOR UPDATE` before it is read, and the new `tat` is written before the
 * transaction commits. Two transactions inserting a new key serialize on its
 * primary key (the second's insert waits for the first, then does nothing),
 * and every reservation of a key reads, under the lock, the `tat` the last
 * one committed. Taken after the run's fence lock, one key per transaction,
 * so it cannot deadlock against another run's write.
 */
async function reserveRateSlot(
  db: DrizzleLike,
  scope: string,
  request: RateCallRequest,
  // The World's own count of late wakes, for a call reserved again.
  lateWakes: number,
  // The committed event's createdAt: an in-place `rate_acquired` is never
  // after it.
  createdAt: Date
): Promise<RateCommit> {
  const call = {
    key: request.key,
    limit: request.limit,
    periodMs: request.periodMs,
    ...(request.burst !== undefined &&
      request.burst > 1 && { burst: request.burst }),
  };
  try {
    // The burst as sent, so a 0 or a fraction is refused rather than read as
    // no burst.
    validateRateLimitCall({
      ...call,
      ...(request.burst !== undefined && { burst: request.burst }),
    });
  } catch (error) {
    throw new WorkflowWorldError((error as Error).message, { status: 400 });
  }
  const requested = new Date(request.expiresAt);
  if (!Number.isFinite(requested.getTime())) {
    throw new WorkflowWorldError('rate_created requires expiresAt as a date', {
      status: 400,
    });
  }
  await db
    .insert(Schema.rateLimits)
    .values({ scope, key: call.key, tatUs: null })
    .onConflictDoNothing();
  const [row] = await db
    .select({ tatUs: Schema.rateLimits.tatUs })
    .from(Schema.rateLimits)
    .where(
      and(
        eq(Schema.rateLimits.scope, scope),
        eq(Schema.rateLimits.key, call.key)
      )
    )
    .for('update')
    .limit(1);
  // The World's clock, read under the lock, not the orchestrator's
  // `occurredAt`.
  const nowMs = Date.now();
  const nowUs = nowMs * 1000;
  // Capped at 30 days, and recorded capped.
  const expiresAt = new Date(
    Math.min(requested.getTime(), nowMs + MAX_RATE_WAIT_MS)
  );
  const tatUs = row?.tatUs ?? undefined;
  const toleranceUs = rateLimitToleranceUs(call);
  const decision = decideRateLimit({
    tatUs,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs,
    nowUs,
    deadlineUs: expiresAt.getTime() * 1000,
  });
  const recorded = {
    ...call,
    expiresAt,
    ...(lateWakes > 0 && { lateWakes }),
  };
  if (decision.status === 'deadline_exceeded') {
    return {
      eventType: 'rate_failed',
      eventData: {
        ...recorded,
        reason: 'max_wait',
        acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
      },
    };
  }
  await db
    .update(Schema.rateLimits)
    .set({ tatUs: decision.tatUs })
    .where(
      and(
        eq(Schema.rateLimits.scope, scope),
        eq(Schema.rateLimits.key, call.key)
      )
    );
  if (decision.acquireAtUs <= nowUs) {
    // Rounded down and capped at the event's own createdAt, so it is not
    // after the event, but never before the earliest slot the key had free
    // (rounded up, as a waiting call's slot is). createdAt is read before the
    // key's lock (the write's `occurredAt`, or its transaction's start), so a
    // write that waited on the lock past the key's next slot would otherwise
    // record a slot before it, under one interval after the call before it;
    // that slot is after createdAt.
    const earliestMs =
      tatUs === undefined
        ? Number.NEGATIVE_INFINITY
        : Math.ceil((tatUs - toleranceUs) / 1000);
    return {
      eventType: 'rate_acquired',
      eventData: {
        ...recorded,
        acquireAt: new Date(
          Math.max(
            earliestMs,
            Math.min(
              Math.floor(decision.acquireAtUs / 1000),
              createdAt.getTime()
            )
          )
        ),
      },
    };
  }
  // Rounded up, so the run never wakes before its slot.
  return {
    eventType: 'rate_created',
    eventData: {
      ...recorded,
      acquireAt: new Date(Math.ceil(decision.acquireAtUs / 1000)),
      ...(request.creatorMessageId !== undefined && {
        creatorMessageId: request.creatorMessageId,
      }),
    },
  };
}

/**
 * Checks a `rate_acquired` against the `rate_created` its `createdSlot`
 * names and returns what to commit: the recorded `acquireAt` within the
 * call's grace, or, woken past it, what reserving the call again decided
 * (see `decideRateWake`). The same checks as world-local's `acquireRate`.
 */
async function acquireRateSlot(
  db: DrizzleLike,
  scope: string,
  runId: string,
  correlationId: string,
  eventData: { createdSlot?: unknown },
  createdAt: Date
): Promise<RateCommit> {
  const createdSlot = eventData.createdSlot;
  if (
    typeof createdSlot !== 'number' ||
    !Number.isSafeInteger(createdSlot) ||
    createdSlot < 1
  ) {
    throw new WorkflowWorldError(
      'rate_acquired requires eventData.createdSlot as a positive integer',
      { status: 400 }
    );
  }
  const createdEventId = slotToEventId(createdSlot);
  const [row] = await db
    .select()
    .from(Schema.events)
    .where(
      and(
        eq(Schema.events.runId, runId),
        eq(Schema.events.eventId, createdEventId)
      )
    )
    .limit(1);
  let created: Event | undefined;
  if (row) created = await parseStoredEvent(db, row);
  if (
    created?.eventType !== 'rate_created' ||
    created.correlationId !== correlationId ||
    created.eventData.acquireAt === undefined
  ) {
    throw new EntityConflictError(
      `Slot ${createdSlot} does not hold the rate_created of ${correlationId}`
    );
  }
  // Settled: acquired, failed, or reserved again past its grace window
  // (anything of the call's after it in the log).
  const [later] = await db
    .select({ eventId: Schema.events.eventId })
    .from(Schema.events)
    .where(
      and(
        eq(Schema.events.runId, runId),
        eq(Schema.events.correlationId, correlationId),
        gt(Schema.events.eventId, createdEventId)
      )
    )
    .limit(1);
  if (later) {
    throw new EntityConflictError(`${correlationId} was already acquired`);
  }
  const acquireAt = new Date(created.eventData.acquireAt);
  const waitMs = acquireAt.getTime() - Date.now();
  if (waitMs > 0) {
    throw new TooEarlyError(
      `Cannot acquire ${correlationId} before ${acquireAt.toISOString()}`,
      { retryAfter: Math.ceil(waitMs / 1000) }
    );
  }
  const lateWakes = created.eventData.lateWakes ?? 0;
  const wake = decideRateWake({
    acquireAt,
    nowMs: Date.now(),
    periodMs: created.eventData.periodMs,
    lateWakes,
    expiresAt: new Date(created.eventData.expiresAt),
  });
  if (wake === 'reserve_again') {
    // Woken past its grace window: reserved again from what the call
    // recorded, with one more late wake.
    return reserveRateSlot(
      db,
      scope,
      created.eventData,
      Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES),
      createdAt
    );
  }
  const {
    creatorMessageId: _creator,
    lateWakes: _lateWakes,
    ...call
  } = created.eventData;
  if (wake === 'fail') {
    // Late past its largest grace and past its own deadline: it fails as a
    // call past its maxWait would, rather than going ahead after it.
    return {
      eventType: 'rate_failed',
      eventData: {
        ...call,
        ...(lateWakes > 0 && { lateWakes }),
        reason: 'max_wait',
        acquireAt,
      },
    };
  }
  return { eventType: 'rate_acquired', eventData: { ...call, createdSlot } };
}

async function markWakePending(db: DrizzleLike, runId: string): Promise<void> {
  await db
    .update(Schema.runs)
    .set({ wakePending: true })
    .where(
      and(eq(Schema.runs.runId, runId), eq(Schema.runs.wakePending, false))
    );
}

/** Puts back the count a fenced attempt advanced before losing its slot. */
async function revertFenceAdvance(
  db: DrizzleLike,
  fence: PendingFence
): Promise<boolean> {
  const rows = await db
    .update(Schema.eventSlots)
    .set({ seqInBand: sql`${Schema.eventSlots.seqInBand} - 1` })
    .where(
      and(
        eq(Schema.eventSlots.runId, fence.runId),
        eq(Schema.eventSlots.seqInBand, fence.expected + 1)
      )
    )
    .returning({ runId: Schema.eventSlots.runId });
  return rows.length > 0;
}

/**
 * Inserts one event row, retrying while the position it computed is taken.
 *
 * The primary-key conflict is absorbed by `ON CONFLICT DO NOTHING` rather than
 * raised, so a lost race costs a retry instead of the enclosing transaction.
 * An error inside a transaction would poison it, and these inserts run in one.
 * Every other unique violation still raises, which is what lets callers
 * translate a dedup conflict on `workflow_events_entity_creation_unique`.
 *
 * Returns `undefined` only for an id that is a plain string (a legacy ULID, or
 * the reserved first slot), where a conflict is the caller's answer rather
 * than something to retry.
 */
async function insertEventRow(
  db: DrizzleLike,
  values: Omit<typeof Schema.events.$inferInsert, 'eventId'> & {
    eventId: string | SQL<string>;
  }
): Promise<{ eventId: string; createdAt: Date } | undefined> {
  const runId = values.runId;
  const allocates = typeof values.eventId !== 'string';
  // The create's own event on a fenced run is the first slot-allocating
  // insert for that run; see the in-band writer fence above.
  const fence = pendingFence.getStore();
  const fenced =
    allocates && fence !== undefined && !fence.consumed && fence.runId === runId
      ? fence
      : undefined;
  for (let attempt = 0; ; attempt++) {
    const [row] = fenced
      ? [
          await fencedInsertAttempt(
            db,
            values as typeof values & { eventId: SQL<string> },
            fenced
          ),
        ]
      : await db
          .insert(Schema.events)
          .values(values as typeof Schema.events.$inferInsert)
          .onConflictDoNothing({
            target: [Schema.events.runId, Schema.events.eventId],
          })
          .returning({
            eventId: Schema.events.eventId,
            createdAt: Schema.events.createdAt,
          });
    if (row) {
      if (fenced) fenced.consumed = true;
      return row;
    }
    if (fenced && !(await revertFenceAdvance(db, fenced))) {
      throw await supersededError(db, fenced.runId, fenced.expected);
    }
    if (!allocates || attempt >= SLOT_INSERT_MAX_ATTEMPTS) {
      if (!allocates) {
        return undefined;
      }
      throw new WorkflowWorldError(
        `Could not allocate an event slot for run "${runId}" after ${SLOT_INSERT_MAX_ATTEMPTS} attempts`,
        { status: 503 }
      );
    }
    if (attempt >= SLOT_INSERT_IMMEDIATE_ATTEMPTS) {
      const delay = Math.min(
        SLOT_INSERT_MAX_DELAY_MS,
        SLOT_INSERT_BASE_DELAY_MS *
          2 ** (attempt - SLOT_INSERT_IMMEDIATE_ATTEMPTS)
      );
      await new Promise((resolve) =>
        setTimeout(resolve, Math.random() * delay)
      );
    }
  }
}

/**
 * Marks a run being created as slot-numbered and returns its first event id.
 *
 * The row records the scheme and nothing else; positions come from the log
 * itself, see {@link nextSlotId}.
 *
 * `DO NOTHING` on conflict because the arbitration that matters is the event
 * insert: two writers racing one run_created both take the first slot, and the
 * composite events primary key rejects the loser.
 */
async function openEventSlots(db: DrizzleLike, runId: string): Promise<string> {
  await db.insert(Schema.eventSlots).values({ runId }).onConflictDoNothing();
  return slotToEventId(FIRST_EVENT_SLOT);
}

/**
 * The report half of bump-and-report: the events sitting on the slots between
 * the one the writer asked for and the one its write actually landed on.
 *
 * Returns `undefined` when there is nothing to report: the write took the slot
 * it asked for, the run is not slot-numbered, or the caller sent a count from a
 * log that is already ahead of this write.
 *
 * The set can be short of the slot span it covers. A position is taken by the
 * INSERT that computes it, and that INSERT commits on its own, so at the moment
 * this reads the span a concurrent writer holding a lower position may not have
 * committed yet. Its row appears shortly after and no position is left behind,
 * because a write that fails never took one. `hasMore` says the report is a
 * lower bound for now rather than a permanent one, and it is advisory either
 * way: the caller's ordinary incremental read still runs.
 */
async function reportSkippedSlots(
  db: DrizzleHandle,
  runId: string,
  committedEventId: string,
  askedFor: number,
  resolveData: EventsResolveData
): Promise<{ events: Event[]; hasMore: boolean } | undefined> {
  const committedSlot = eventIdToSlot(committedEventId);
  if (
    committedSlot === null ||
    askedFor < FIRST_EVENT_SLOT ||
    committedSlot <= askedFor + 1
  ) {
    return undefined;
  }
  const rows = await db
    .select()
    .from(Schema.events)
    .where(
      and(
        eq(Schema.events.runId, runId),
        gt(Schema.events.eventId, slotToEventId(askedFor)),
        lt(Schema.events.eventId, committedEventId)
      )
    )
    .orderBy(Schema.events.eventId);
  const events = (await parseStoredEvents(db, rows)).map((event) =>
    stripEventDataRefs(event, resolveData)
  );
  return {
    events,
    hasMore: events.length < committedSlot - askedFor - 1,
  };
}

function getHookRetentionLimitMs(): number {
  const days = Number(
    process.env.WORKFLOW_POSTGRES_HOOK_RETENTION_LIMIT_DAYS ?? 30
  );
  if (!Number.isFinite(days) || days <= 0) {
    throw new WorkflowWorldError(
      'WORKFLOW_POSTGRES_HOOK_RETENTION_LIMIT_DAYS must be a positive number',
      { status: 400 }
    );
  }
  return days * DAY_MS;
}

/** Persist a hook event and deduplicate retries using its resumeId. */
async function createHookResume(
  drizzle: DrizzleHandle,
  runId: string,
  data: Extract<AnyEventRequest, { eventType: 'hook_received' }>,
  params: CreateEventParams & { resumeId: string }
): Promise<EventResult> {
  if (!data.correlationId)
    throw new WorkflowWorldError('Hook identity is required', { status: 400 });
  const bytes =
    data.eventData.payload instanceof Uint8Array
      ? data.eventData.payload
      : encode(data.eventData.payload);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (params.resumePayloadDigest && params.resumePayloadDigest !== digest) {
    throw new WorkflowWorldError(
      'Hook resume digest does not match its payload',
      { status: 422 }
    );
  }
  const event = await drizzle.transaction(async (tx) => {
    const [run] = await tx
      .select({
        status: Schema.runs.status,
        attributes: Schema.runs.attributes,
        expiredAt: Schema.runs.expiredAt,
      })
      .from(Schema.runs)
      .where(eq(Schema.runs.runId, runId))
      .for('update')
      .limit(1);
    if (!run) throw new WorkflowRunNotFoundError(runId);
    if (invocationDataExpired(run)) throw invocationExpiredError();
    const [prior] = await tx
      .select()
      .from(Schema.events)
      .where(
        and(
          eq(Schema.events.runId, runId),
          eq(Schema.events.resumeId, params.resumeId),
          eq(Schema.events.eventType, 'hook_received')
        )
      )
      .limit(1);
    if (prior) {
      const parsed = await parseStoredEvent(tx, prior);
      if (
        parsed.eventType !== 'hook_received' ||
        prior.correlationId !== data.correlationId ||
        prior.resumePayloadDigest !== digest ||
        parsed.eventData?.token !== data.eventData.token
      ) {
        throw new WorkflowWorldError(
          'Hook resume identity reused with different contents',
          { status: 422 }
        );
      }
      return parsed;
    }
    if (isTerminalWorkflowRunStatus(run.status))
      throw new RunExpiredError('Cannot resume a hook on a terminal run');
    const [hook] = await tx
      .select()
      .from(Schema.hooks)
      .where(
        and(
          eq(Schema.hooks.hookId, data.correlationId),
          eq(Schema.hooks.runId, runId)
        )
      )
      .for('update')
      .limit(1);
    if (
      !hook ||
      (data.eventData.token !== undefined &&
        hook.token !== data.eventData.token)
    ) {
      throw new HookNotFoundError(data.correlationId);
    }
    await markWakePending(tx, runId);
    const created = await insertEventRow(tx, {
      runId,
      eventId: await allocateEventId(tx, runId),
      eventType: 'hook_received',
      correlationId: data.correlationId,
      eventData: data.eventData,
      specVersion: data.specVersion ?? SPEC_VERSION_CURRENT,
      resumeId: params.resumeId,
      resumePayloadDigest: digest,
    });
    if (!created)
      throw new EntityConflictError('Hook resume event could not be created');
    return EventSchema.parse({
      ...data,
      ...created,
      runId,
      resumeId: params.resumeId,
    });
  }, SLOT_INSERT_TRANSACTION);
  const resolveData = params.resolveData ?? 'all';
  const result: EventResult = { event: stripEventDataRefs(event, resolveData) };
  if (typeof params.sinceCursor === 'string') {
    const rows = await drizzle
      .select()
      .from(Schema.events)
      .where(
        and(
          eq(Schema.events.runId, runId),
          gt(Schema.events.eventId, params.sinceCursor)
        )
      )
      .orderBy(Schema.events.eventId)
      .limit(101);
    const events = (await parseStoredEvents(drizzle, rows.slice(0, 100))).map(
      (event) => stripEventDataRefs(event, resolveData)
    );
    return {
      ...result,
      events,
      cursor: events.at(-1)?.eventId ?? null,
      hasMore: rows.length > 100,
    };
  } else if (params.eventCount !== undefined) {
    const skipped = await reportSkippedSlots(
      drizzle,
      runId,
      event.eventId,
      params.eventCount,
      resolveData
    );
    if (skipped)
      return {
        ...result,
        events: skipped.events,
        hasMore: skipped.hasMore,
        cursor: null,
      };
  }
  return result;
}

/**
 * Read helper for the deprecated `error` text column (legacy: JSON-stringified
 * `StructuredError`). In the current event-sourced model, the `error` field on
 * entities is `SerializedData` (Uint8Array) produced by the new error
 * serialization pipeline; legacy text-column records pre-date that pipeline
 * and cannot be hydrated back into the original thrown value.
 *
 * Returns `null` unconditionally so downstream consumers treat legacy errors
 * as absent rather than receiving a shape that `hydrateStepError` /
 * `hydrateRunError` can't process. Callers that need to inspect the raw
 * legacy payload should read the `errorJson` column directly.
 */
function parseErrorJson(_errorJson: string | null): SerializedData | null {
  return null;
}

/**
 * Pass-through helper kept for backwards compatibility with the run read path.
 * In the current event-sourced model, `error` is already `SerializedData`
 * (Uint8Array) on the entity, and any legacy `errorStack` / `errorCode`
 * fields are no longer populated by the current write path.
 */
/**
 * The error for an event on a run the retention sweep deleted. The sweep
 * only deletes terminal runs, so this throws what the same event gets on a
 * terminal run: `RunExpiredError` for `run_started`, a bare `step_started`
 * and `hook_received` (the runtime drops the message instead of retrying
 * it), and `EntityConflictError` for transitions, attributes and anything
 * that creates a step, hook or wait.
 */
function sweptRunError(runId: string, data: AnyEventRequest): Error {
  const message = `Workflow run "${runId}" was deleted by retention`;
  if (
    data.eventType === 'run_started' ||
    data.eventType === 'hook_received' ||
    (data.eventType === 'step_started' && !isChildEntityCreationEvent(data))
  ) {
    return new RunExpiredError(message);
  }
  return new EntityConflictError(message);
}

function deserializeRunError(run: any): WorkflowRun {
  // Drop any stale legacy-only fields we might still encounter on read, and
  // the internal `jobPrefix` / `appPrefix` / `wakePending` columns, which are not part of
  // a run.
  const {
    errorStack: _errorStack,
    jobPrefix: _jobPrefix,
    appPrefix: _appPrefix,
    wakePending: _wakePending,
    ...rest
  } = run;
  return rest as WorkflowRun;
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
 * `runs.list`, optionally narrowed by an extra predicate that callers of the
 * public interface never see.
 *
 * With `skipInvalidRows`, a row that fails `WorkflowRunSchema` is left out of
 * the page and logged, instead of failing the whole listing. The cursor and
 * `hasMore` still come from the rows read, so a page holding only such rows
 * does not end the listing early. `logInvalidRows: false` omits the log.
 */
function createRunsList(
  drizzle: Drizzle,
  scope?: SQL,
  {
    skipInvalidRows = false,
    logInvalidRows = true,
  }: { skipInvalidRows?: boolean; logInvalidRows?: boolean } = {}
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
          scope,
          map(fromCursor, (c) => cursorFn(runs.runId, c)),
          map(params?.workflowName, (wf) => eq(runs.workflowName, wf)),
          map(params?.status, (s) =>
            Array.isArray(s) ? inArray(runs.status, s) : eq(runs.status, s)
          )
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
          ? parseRecoverableRun(deserialized, logInvalidRows)
          : WorkflowRunSchema.parse(deserialized);
        return parsed ? [filterRunData(parsed, resolveData)] : [];
      }),
      hasMore,
      cursor: values.at(-1)?.runId ?? null,
    };
  }) as Storage['runs']['list'];
}

/**
 * The run, or `undefined` when its row fails `WorkflowRunSchema`, after
 * logging why if `log` is set. The log names the failing fields, not the
 * row's input, output or error.
 */
function parseRecoverableRun(
  row: WorkflowRun,
  log: boolean
): WorkflowRun | undefined {
  const result = WorkflowRunSchema.safeParse(row);
  if (result.success) return result.data;
  if (!log) return undefined;
  const reason = result.error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  console.error(
    `[world-postgres] Skipping run ${row.runId} in startup recovery: its row (status ${JSON.stringify(row.status)}) does not match the run schema (${reason}). The run is not re-enqueued until its row is repaired.`
  );
  return undefined;
}

/**
 * A `runs.list` for startup recovery: only the runs a World with this
 * `jobPrefix` created, plus runs with no prefix (created before
 * `workflow_runs.job_prefix` existed, or by storage constructed without a
 * World).
 *
 * Recovery re-enqueues each listed run into this World's own Graphile task,
 * and this World's runner then drives it. Listing every active run in a
 * shared database would hand other apps' runs to this runner on every boot,
 * whatever their `jobPrefix`. The public `runs.list` stays unscoped.
 *
 * It also leaves out a running run that is parked: one with an open hook or
 * a wait that is not yet due, no unfinished step, and no wake stored since
 * its last completed orchestrator delivery (`wake_pending`). Its next wake is
 * a hook delivery or wait timer that writes its own event and queues its own
 * job, so replaying it on every boot only adds load. Every other active run
 * is listed, including a legacy one, which never sets `wake_pending`.
 *
 * A parked run in `inFlightRunIds` is listed too: it has an orchestrator job
 * a worker holds locked, a delivery that may have been cut off. On a spec 8
 * run, whose deliveries are not serialized, another delivery of the run that
 * completed meanwhile cleared `wake_pending` (as does a first delivery that
 * hands the run to a continuation), so the flag alone would skip the run,
 * and a dead worker's lock is otherwise released only after Graphile
 * Worker's 4 hours. `undefined` (the jobs could not be read) skips no run.
 *
 * A run whose row fails `WorkflowRunSchema` is logged and left out, so it
 * cannot fail `start()`.
 */
export function createRecoverableRunsList(
  drizzle: Drizzle,
  jobPrefix: string,
  inFlightRunIds: readonly string[] | undefined
): Storage['runs']['list'] {
  const { runs, steps, waits, hooks } = Schema;
  const rowsOf = (table: typeof steps | typeof waits | typeof hooks) =>
    drizzle.select({ runId: table.runId }).from(table);
  const openWaits = and(
    eq(waits.runId, runs.runId),
    eq(waits.status, 'waiting')
  );
  // `and` is typed `SQL | undefined` only because it accepts undefined
  // arguments; its first argument here is always defined.
  const parked = and(
    eq(runs.status, 'running'),
    inFlightRunIds?.length
      ? notInArray(runs.runId, [...inFlightRunIds])
      : undefined,
    eq(runs.wakePending, false),
    gt(Schema.runSpecVersion, SPEC_VERSION_LEGACY),
    or(
      exists(rowsOf(hooks).where(eq(hooks.runId, runs.runId))),
      exists(rowsOf(waits).where(openWaits))
    ),
    notExists(
      rowsOf(steps).where(
        and(
          eq(steps.runId, runs.runId),
          inArray(steps.status, ['pending', 'running'])
        )
      )
    ),
    notExists(
      rowsOf(waits).where(and(openWaits, lte(waits.resumeAt, sql`now()`)))
    )
  ) as SQL;
  return createRunsList(
    drizzle,
    and(
      or(eq(runs.jobPrefix, jobPrefix), isNull(runs.jobPrefix)),
      inFlightRunIds === undefined
        ? undefined
        : or(isNull(runs.specVersion), not(parked))
    ),
    // One run whose row no longer parses (a running run with a completion
    // time, written by the race #5136 closed) costs that run's recovery, not
    // every boot of the World.
    { skipInvalidRows: true }
  );
}

/**
 * How long a run may be `pending` with no job before it is stranded. Until
 * then its first job may still be on its way: `start({ hook })` retries a
 * failed queue write for over a second. The same as core's
 * `START_HOOK_HOLDER_WAKE_AFTER_MS`, after which a refused duplicate start
 * wakes the run that holds its token.
 */
const STRANDED_AFTER_SECONDS = 60;

/**
 * A `runs.list` of an app's stranded starts, of all its deployments or of
 * one: runs still `pending` after {@link STRANDED_AFTER_SECONDS} whose first
 * message is not in the queue. `appPrefix` is the app's `jobPrefix`, without
 * a deployment.
 *
 * That message's job, waiting, running, in retry backoff or out of attempts,
 * names the run in its key: `startJobKey`'s, or startup recovery's
 * (`startup-recovery:<runId>`). A run's id is otherwise only in the encoded
 * message, and decoding a long queue takes seconds. A start without the first
 * key (an earlier version queued it, or its spec version sends no `runInput`)
 * is listed too, and so delivered once more, as after any boot. A job that
 * invoke mode moved to the executor task has another key, and the first one in
 * its payload. `EXCEPT` reads the jobs once however many runs are pending; a
 * join may read them once per run while the statistics are out of date.
 *
 * It is read every minute, so a row that fails `WorkflowRunSchema` is left
 * out without a log. Startup recovery logs it.
 */
export function createStrandedStartsList(
  drizzle: Drizzle,
  appPrefix: string,
  deploymentId?: string
): Storage['runs']['list'] {
  const { runs } = Schema;
  const jobs = sql.raw(`${graphileSchemaIdentifier()}._private_jobs`);
  const pending = and(
    eq(runs.status, 'pending'),
    eq(runs.appPrefix, appPrefix),
    deploymentId === undefined
      ? undefined
      : eq(runs.deploymentId, deploymentId),
    sql`${runs.createdAt} < now() - make_interval(secs => ${STRANDED_AFTER_SECONDS})`
  );
  return createRunsList(
    drizzle,
    sql`${runs.runId} = ANY (ARRAY(
      SELECT ${runs.runId} FROM ${runs} WHERE ${pending}
      EXCEPT
      SELECT split_part(sent.key, ':', 2)
        FROM ${jobs} AS jobs, LATERAL (
          SELECT CASE WHEN jobs.key LIKE '%:transfer:%'
                 THEN jobs.payload->>'jobKey' ELSE jobs.key END AS key
        ) AS sent
       WHERE split_part(sent.key, ':', 1) IN ('start', 'startup-recovery')
    ))`,
    { skipInvalidRows: true, logInvalidRows: false }
  );
}

export function createRunsStorage(
  drizzle: Drizzle,
  /**
   * Shared `LISTEN` subscription used by `waitForTerminalStatus`. Omit it and
   * the wait still works, purely on its backstop re-read, which is what a
   * direct caller constructing storage without a pool gets.
   */
  runStatusListener?: RunStatusListener,
  options: { preparedStatements?: boolean } = {}
): Storage['runs'] {
  const { runs } = Schema;
  const usePrepared = options.preparedStatements !== false;
  const get = usePrepared
    ? drizzle
        .select()
        .from(runs)
        .where(eq(runs.runId, sql.placeholder('id')))
        .limit(1)
        .prepare('workflow_runs_get')
    : {
        execute: ({ id }: { id: string }) =>
          drizzle.select().from(runs).where(eq(runs.runId, id)).limit(1),
      };

  const getRun = (async (id, params) => {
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
  }) as Storage['runs']['get'];

  return {
    get: getRun,

    /**
     * Long poll for a terminal run status. See
     * `Storage['runs'].waitForTerminalStatus`.
     *
     * Reads the run, and while it is non-terminal parks on the run-terminal
     * `NOTIFY` (bounded by the backstop re-read interval) before reading
     * again. Returns the latest snapshot once `timeoutMs` is up, whatever its
     * status, and propagates `WorkflowRunNotFoundError` exactly as `get` does.
     */
    waitForTerminalStatus: (async (id, params) => {
      const deadline = Date.now() + (params?.timeoutMs ?? 0);
      while (true) {
        const run = await getRun(id, params);
        if (isTerminalWorkflowRunStatus(run.status)) return run;

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || params?.signal?.aborted) return run;

        const waitMs = Math.min(remainingMs, RUN_STATUS_POLL_INTERVAL_MS);
        if (runStatusListener) {
          await runStatusListener.wait(id, waitMs, params?.signal);
        } else {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      }
    }) as NonNullable<Storage['runs']['waitForTerminalStatus']>,
    getMany: (async (ids, params) => {
      const uniqueIds = [...new Set(ids)];
      if (uniqueIds.length === 0) {
        return [];
      }

      const values = await drizzle
        .select()
        .from(runs)
        .where(inArray(runs.runId, uniqueIds));
      const resolveData = params?.resolveData ?? 'all';
      const runsById = new Map(
        values.map((value) => {
          value.output ||= value.outputJson;
          value.input ||= value.inputJson;
          value.executionContext ||= value.executionContextJson;
          value.error ||= parseErrorJson(value.errorJson);
          const parsed = WorkflowRunSchema.parse(
            deserializeRunError(compact(value))
          );
          return [value.runId, filterRunData(parsed, resolveData)] as const;
        })
      );

      return ids.map((id) => runsById.get(id) ?? null);
    }) as NonNullable<Storage['runs']['getMany']>,
    list: createRunsList(drizzle),

    /**
     * Delete the data of many finished runs. See
     * `Storage['runs'].deleteDataMany`.
     *
     * Each finished run is cleared exactly as a zero-retention run is when
     * it finishes, in its own transaction, which also deletes its VM
     * snapshot. Reading the status first is race-free: a terminal run never
     * leaves its terminal state, and a run read as unfinished is left
     * untouched.
     */
    deleteDataMany: (async (request) => {
      const { runIds } = DeleteRunsDataRequestSchema.parse(request);
      const rows = await drizzle
        .select({
          runId: runs.runId,
          status: runs.status,
          expiredAt: runs.expiredAt,
        })
        .from(runs)
        .where(inArray(runs.runId, runIds));
      const rowsById = new Map(rows.map((row) => [row.runId, row]));
      const now = new Date();

      const results = await Promise.all(
        runIds.map(async (runId): Promise<DeleteRunDataResult> => {
          const row = rowsById.get(runId);
          if (!row) return { runId, outcome: 'not_found' };
          if (!isTerminalWorkflowRunStatus(row.status)) {
            return {
              runId,
              outcome: 'skipped',
              reason: 'run_not_terminal',
              status: row.status,
            };
          }
          const alreadyDeleted =
            row.expiredAt !== null && row.expiredAt.getTime() <= now.getTime();
          try {
            // Also for an already deleted run: whatever an earlier pass left
            // behind goes too, and its original `expired_at` is kept.
            await purgeRunUserData(
              drizzle,
              runId,
              alreadyDeleted && row.expiredAt ? row.expiredAt : now
            );
          } catch (cause) {
            console.error(
              `[workflow] failed to delete the data of run "${runId}"`,
              cause
            );
            return {
              runId,
              outcome: 'failed',
              code: 'internal_error',
              retryable: true,
            };
          }
          return {
            runId,
            outcome: alreadyDeleted ? 'already_deleted' : 'deleted',
          };
        })
      );

      const count = (outcome: DeleteRunDataResult['outcome']) =>
        results.filter((result) => result.outcome === outcome).length;
      return {
        summary: {
          requested: runIds.length,
          deleted: count('deleted'),
          alreadyDeleted: count('already_deleted'),
          skipped: count('skipped'),
          notCreated: count('not_created'),
          notFound: count('not_found'),
          failed: count('failed'),
        },
        results,
      };
    }) as NonNullable<Storage['runs']['deleteDataMany']>,

    experimentalSetAttributes: async (
      runId: string,
      changes: AttributeChange[],
      options?: { allowReservedAttributes?: boolean }
    ): Promise<ExperimentalSetAttributesResult> => {
      // Load existing attributes so the SDK-shape validator can produce
      // a precise error message (cap, duplicate keys, reserved prefix,
      // byte length). The authoritative cap enforcement happens inside
      // the UPDATE statement below (see the `WHERE` clause), so the
      // race between this read and the UPDATE cannot push the row past
      // the per-run cap.
      const [existing] = await drizzle
        .select({ attributes: runs.attributes })
        .from(runs)
        .where(eq(runs.runId, runId))
        .limit(1);
      if (!existing) {
        throw new WorkflowRunNotFoundError(runId);
      }

      try {
        validateAttributeChanges(changes, {
          existingKeys: Object.keys(existing.attributes ?? {}),
          allowReservedAttributes: options?.allowReservedAttributes,
        });
      } catch (err) {
        if (err instanceof AttributeValidationError) throw err;
        throw err;
      }

      // Build a single SQL expression that applies all changes
      // atomically. Sets fold into nested `jsonb_set` calls; removes
      // fold into chained `-` (delete) operators.
      let expr = sql`COALESCE(${runs.attributes}, '{}'::jsonb)`;
      for (const { key, value } of changes) {
        if (value === null) {
          expr = sql`${expr} - ${key}`;
        } else {
          expr = sql`jsonb_set(${expr}, ARRAY[${key}]::text[], to_jsonb(${value}::text), true)`;
        }
      }

      // Atomic cap enforcement: only commit the UPDATE if the
      // post-merge key count fits the per-run cap. Computed against
      // the *current* row state, so two concurrent writers adding
      // disjoint keys at the cap boundary cannot both succeed.
      // Drizzle re-renders `expr` twice in the SQL (`SET attributes =
      // ...` + the count check); `jsonb_set` is cheap so the
      // duplication is harmless.
      const [updated] = await drizzle
        .update(runs)
        .set({
          attributes: expr as any,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(runs.runId, runId),
            sql`(SELECT COUNT(*) FROM jsonb_object_keys(${expr})) <= ${ATTRIBUTE_MAX_PER_RUN}`
          )
        )
        .returning({ attributes: runs.attributes });

      if (!updated) {
        // Either the run vanished mid-call, or the cap-check WHERE
        // clause rejected the UPDATE. Re-read to disambiguate.
        const [stillThere] = await drizzle
          .select({ attributes: runs.attributes })
          .from(runs)
          .where(eq(runs.runId, runId))
          .limit(1);
        if (!stillThere) {
          throw new WorkflowRunNotFoundError(runId);
        }
        throw new AttributeValidationError(
          `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN} after concurrent write`
        );
      }

      return { attributes: updated.attributes ?? {} };
    },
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
  drizzle: DrizzleHandle,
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

      // This shortcut is a terminal transition like any other, so a legacy
      // run that carries `$retention: 0` has to be purged here too. In
      // practice it never does — attributes postdate the legacy spec — but
      // the check is a read of an in-memory map, and a terminal path that
      // silently skips retention is exactly the kind of gap that survives.
      await purgeRunUserDataIfZeroRetention(
        drizzle,
        runId,
        updatedRun?.attributes,
        now
      );

      // Wake `runs.waitForTerminalStatus` waiters. This shortcut returns
      // before the notify in `createEventsStorage`, so without this a legacy
      // run's cancellation is only noticed by the backstop re-read.
      await notifyRunTerminal(drizzle, runId);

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
      // - hook_received: hooks exist via the old system; record the event
      //
      // hook_received additionally guards against a concurrent (or already
      // committed) terminal transition, mirroring the current-spec
      // hook_received transaction below: `FOR UPDATE` takes the run row
      // lock, blocking until any in-flight terminal UPDATE (including the
      // legacy run_cancelled path above) commits, then observes the
      // post-commit status.
      const insertLegacyEvent = (tx: Pick<Drizzle, 'insert'>) =>
        tx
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

      const [insertedEvent] =
        data.eventType === 'hook_received'
          ? await drizzle.transaction(async (tx) => {
              const [runRow] = await tx
                .select({ status: Schema.runs.status })
                .from(Schema.runs)
                .where(eq(Schema.runs.runId, runId))
                .for('update')
                .limit(1);
              if (!runRow) {
                throw new WorkflowRunNotFoundError(runId);
              }
              if (isTerminalWorkflowRunStatus(runRow.status)) {
                throw new RunExpiredError(
                  `Workflow run "${runId}" is already in terminal state "${runRow.status}"`
                );
              }
              return insertLegacyEvent(tx);
            }, SLOT_INSERT_TRANSACTION)
          : await insertLegacyEvent(drizzle);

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

/**
 * The events storage, with the in-band writer fence (see
 * `fencedInsertAttempt`) around `create` and the fence snapshot on `list`.
 */
export function createEventsStorage(
  drizzle: Drizzle,
  options: {
    /**
     * Stamped on every run this storage creates, so that startup recovery
     * re-enqueues the run only into the task whose runner claims its jobs.
     * `createWorld` passes its effective `jobPrefix`. Omitted, runs are
     * created without a prefix and every World recovers them.
     */
    jobPrefix?: string;
    /**
     * Stamped on every run this storage creates as its app: the scope of the
     * retention sweep (`retention-sweep.ts`). `createWorld` passes its base
     * `jobPrefix`, without the deployment. Omitted, runs are created without
     * one and the sweep scopes them by `jobPrefix`.
     */
    appPrefix?: string;
    /**
     * The task of the purge backstop a zero-retention run's terminal write
     * adds (see `purgeTask` in retention.ts). `createWorld` passes its
     * `worldPurgeTask`. Omitted, no backstop is added.
     */
    purgeTask?: string;
    /**
     * The live feed behind `events.subscribe`. Omitted, the storage offers
     * no `subscribe`. Writes announce spec 9 runs on it either way.
     */
    runEventsFeed?: RunEventsFeed;
    /**
     * What `experimental_rateLimit()` and `experimental_lock()` keys are
     * shared within: every run created with the same scope shares a key's
     * rate and its lock. `createWorld` passes
     * its base `jobPrefix` (without the deployment), so the deployments of
     * one app share their keys and apps sharing a database do not. Omitted,
     * every run on the database shares them.
     */
    rateLimitScope?: string;
    /**
     * Whether to use named prepared statements for validation queries. Set to
     * `false` behind transaction-mode poolers that disallow prepared statements
     * (e.g. Supabase Supavisor on port 6543). Defaults to `true`.
     */
    preparedStatements?: boolean;
  } = {}
): Storage['events'] {
  const {
    jobPrefix,
    appPrefix,
    purgeTask,
    runEventsFeed,
    rateLimitScope,
    preparedStatements,
  } = options;
  const events = createUnfencedEventsStorage(drizzle, {
    jobPrefix,
    appPrefix,
    purgeTask,
    rateLimitScope,
    preparedStatements,
  });
  const unfencedCreate = events.create as (
    runId: string | null,
    data: AnyEventRequest,
    params?: CreateEventParams
  ) => Promise<EventResult>;
  const create = async (
    runId: string | null,
    data: AnyEventRequest,
    params?: CreateEventParams
  ): Promise<EventResult> => {
    // Rate limit calls (spec >= 10): decided in the fenced write's
    // transaction (see the rate branch of `create` below). Not a request
    // type, but a client can still send one.
    if ((data.eventType as string) === 'rate_failed') {
      throw new WorkflowWorldError('rate_failed is written only by the World', {
        status: 400,
      });
    }
    // Lock calls (spec >= 11): likewise (see the lock branch of `create`).
    if ((data.eventType as string) === 'lock_failed') {
      throw new WorkflowWorldError('lock_failed is written only by the World', {
        status: 400,
      });
    }
    const result = await createFenced(runId, data, params);
    // Wakes the live feed (see run-events.ts), in any process, of every
    // spec 9 run the write committed an event to. Only a spec 9 run has
    // subscribers, and every write to one is stamped 9.
    const announcedRunId = result.event?.runId ?? runId;
    if (
      announcedRunId &&
      result.event &&
      (data.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ) {
      announceRunEvents(drizzle, announcedRunId);
    }
    const victimRunId = forceClaimVictimRunId(result);
    if (victimRunId !== undefined && victimRunId !== announcedRunId) {
      announceRunEvents(drizzle, victimRunId);
    }
    return result;
  };
  const createFenced = async (
    runId: string | null,
    data: AnyEventRequest,
    params?: CreateEventParams
  ): Promise<EventResult> => {
    // `run_created` opens the count and is never fenced itself.
    if (!params?.inBand || !runId || data.eventType === 'run_created') {
      return unfencedCreate(runId, data, params);
    }
    const expected = params.expectedSeqInBand;
    if (
      expected === undefined ||
      !Number.isSafeInteger(expected) ||
      expected < 0
    ) {
      throw new WorkflowWorldError(
        `An in-band write to run ${runId} must carry a nonnegative integer expectedSeqInBand`,
        { status: 400 }
      );
    }
    // Several event types update their entity row (run status,
    // attributes, a step or wait) ahead of the event insert, so the fence
    // check, those updates and the insert that advances the count run in
    // one transaction that holds the run's slots row lock from the start.
    // A stale writer is refused before it touches any row, and of writers
    // holding the same count only the first through the lock writes
    // anything: the others find the count moved. Only in-band writers take
    // this lock, so out-of-band writes never wait on it.
    const terminalRuns: DeferredTerminal[] = [];
    const outcome = await drizzle.transaction(async (tx) => {
      const [row] = await tx
        .select({ seqInBand: Schema.eventSlots.seqInBand })
        .from(Schema.eventSlots)
        .where(eq(Schema.eventSlots.runId, runId))
        .for('update')
        .limit(1);
      // No slots row: a run that predates slot-numbered ids, which the
      // fence does not cover (its inserts allocate no slot).
      if (row && row.seqInBand !== expected) {
        throw new InBandSupersededError(
          `In-band write on run ${runId} expected seqInBand ${expected}, but the run is at ${row.seqInBand}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
          { seqInBand: row.seqInBand }
        );
      }
      const inTransaction = createUnfencedEventsStorage(tx, {
        jobPrefix,
        appPrefix,
        purgeTask,
        rateLimitScope,
        preparedStatements,
        deferTerminal: (terminal) => terminalRuns.push(terminal),
      }).create as (
        runId: string | null,
        data: AnyEventRequest,
        params?: CreateEventParams
      ) => Promise<EventResult>;
      const occurredAt =
        params?.occurredAt !== undefined
          ? new Date(params.occurredAt)
          : undefined;
      const consumedThrough = params?.consumedThrough;
      const fence: PendingFence = {
        runId,
        expected,
        consumed: false,
        ...(occurredAt && !Number.isNaN(+occurredAt) ? { occurredAt } : {}),
        ...(consumedThrough !== undefined &&
        Number.isSafeInteger(consumedThrough) &&
        consumedThrough >= 0
          ? { consumedThrough }
          : {}),
      };
      try {
        const written = await pendingFence.run(fence, () =>
          inTransaction(runId, data, params)
        );
        // The fenced insert stored the mark on the write's own event; the
        // answer carries it as a read of that row would. A write that
        // inserted nothing (it converged on an event that exists) stored
        // none.
        if (
          fence.consumed &&
          fence.consumedThrough !== undefined &&
          written.event
        ) {
          return {
            result: {
              ...written,
              event: {
                ...written.event,
                consumedThrough: fence.consumedThrough,
              },
            } as EventResult,
          };
        }
        return { result: written };
      } catch (error) {
        // A lock_acquired still queued: no event, but the key's state its
        // write decided commits (see `commitsBeforeRefusal` in locks.ts).
        if (commitsBeforeRefusal(error)) return { refusal: error };
        throw error;
      }
    }, SLOT_INSERT_TRANSACTION);
    if ('refusal' in outcome) throw outcome.refusal;
    const { result } = outcome;
    // The terminal write has committed: purge, then announce, on the pool,
    // as an unfenced terminal write does (see `DeferredTerminal`).
    for (const terminal of terminalRuns) {
      await purgeRunUserDataIfZeroRetention(
        drizzle,
        terminal.runId,
        terminal.attributes,
        terminal.purgedAt
      );
      await notifyRunTerminal(drizzle, terminal.runId);
    }
    return result;
  };
  return {
    ...events,
    create,
    ...(runEventsFeed
      ? {
          subscribe: (
            runId: string,
            afterSlot: number,
            onEvent: (event: Event) => void,
            subscribeOptions?: EventsSubscribeOptions
          ) =>
            runEventsFeed.subscribe(
              runId,
              afterSlot,
              onEvent,
              subscribeOptions,
              events.list
            ),
        }
      : {}),
    async list(params: ListEventsParams): Promise<EventListResponse> {
      // Read before listing, in one statement: the count, then the highest
      // slot. Every in-band write the count includes committed with it, so
      // the listing that follows sees its event.
      const snapshot = await readEventLogSnapshot(drizzle, params.runId);
      const page = await events.list(params);
      return snapshot ? { ...page, snapshot } : page;
    },
  } as Storage['events'];
}

/**
 * The spec 9 run a forced `hook_created` took its token from, when the same
 * transaction committed `hook_disposed{forceClaimedBy}` to that run's log:
 * the victim was still running, which is exactly when `claimedFrom` carries
 * its `runSpecVersion` (see the `hook_created` branch). Its live feed is
 * announced too, so the victim sees the takeover at once rather than at its
 * next poll.
 */
function forceClaimVictimRunId(result: EventResult): string | undefined {
  const claimedFrom =
    result.hook?.claimedFrom ??
    (
      result.event?.eventData as
        | { forceClaimedFrom?: Hook['claimedFrom'] }
        | undefined
    )?.forceClaimedFrom;
  return claimedFrom?.runId !== undefined &&
    (claimedFrom.runSpecVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ? claimedFrom.runId
    : undefined;
}

/**
 * The fence snapshot of a slot-numbered run, or `undefined` for one that
 * predates slots (no `workflow_event_slots` row).
 */
async function readEventLogSnapshot(
  drizzle: Drizzle,
  runId: string
): Promise<EventLogSnapshot | undefined> {
  const [row] = await drizzle
    .select({
      seqInBand: Schema.eventSlots.seqInBand,
      topEventId: sql<
        string | null
      >`(select e.id from ${Schema.events} e where e.run_id = ${runId} and e.id like ${`${EVENT_ID_PREFIX}%`} order by e.id desc limit 1)`,
    })
    .from(Schema.eventSlots)
    .where(eq(Schema.eventSlots.runId, runId))
    .limit(1);
  if (!row) return undefined;
  const seq = row.topEventId ? (eventIdToSlot(row.topEventId) ?? 0) : 0;
  return { seq, seqInBand: row.seqInBand };
}

/**
 * A run-terminal transition whose zero-retention purge and `NOTIFY` its
 * write handed off to run after the commit. A fenced create runs in a
 * transaction, and neither belongs inside it:
 * - The purge needs the run's step rows, while the transaction holds the
 *   event slot its terminal event took. A step outcome settling at the same
 *   time (a race's loser) takes its step row and then waits for that slot,
 *   so the two would deadlock, and Postgres would break the deadlock by
 *   failing the purge while the terminal write committed, leaving the data
 *   of a run that asked to keep none. After the commit, the slot is free.
 * - A failed `NOTIFY` (or one that fails at commit) would fail the write
 *   itself.
 * Run in that order, the purge before the announcement, as an unfenced
 * terminal write runs them. Only in memory, the purge would be lost to a
 * process that stops after the commit; the backstop job the terminal
 * transaction adds runs it then (see `purgeTask` in retention.ts).
 */
type DeferredTerminal = {
  runId: string;
  attributes: Record<string, string> | undefined;
  purgedAt: Date;
};

/**
 * The events storage without the fence, on the pool or, for a fenced
 * in-band create, on that create's transaction (nested transactions inside
 * become savepoints).
 */
function createUnfencedEventsStorage(
  drizzle: DrizzleHandle,
  options: {
    /** See `createEventsStorage`. */
    jobPrefix?: string;
    /** See `createEventsStorage`. */
    appPrefix?: string;
    /** See `createEventsStorage`. */
    purgeTask?: string;
    /** See `DeferredTerminal`. */
    deferTerminal?: (terminal: DeferredTerminal) => void;
    /** See `createEventsStorage`. */
    rateLimitScope?: string;
    /** See `createEventsStorage`. */
    preparedStatements?: boolean;
  } = {}
): Storage['events'] {
  const { jobPrefix, appPrefix, purgeTask } = options;
  const usePrepared = options.preparedStatements !== false;
  const rateLimitScope = options.rateLimitScope ?? '';
  const hookRetentionLimitMs = getHookRetentionLimitMs();
  const ulid = monotonicFactory();
  const { events } = Schema;
  const ownerRunIsTerminal = drizzle
    .select({ runId: Schema.runs.runId })
    .from(Schema.runs)
    .where(
      and(
        eq(Schema.runs.runId, Schema.hooks.runId),
        inArray(Schema.runs.status, TERMINAL_WORKFLOW_RUN_STATUSES)
      )
    );
  const hookRetentionEnded = or(
    isNull(Schema.hooks.tokenRetentionUntil),
    lte(Schema.hooks.tokenRetentionUntil, sql`now()`)
  );

  // Validation queries use named prepared statements by default, or plain
  // parameterized queries when `preparedStatements` is `false` (for poolers
  // such as Supabase Supavisor that reject prepared statements in transaction
  // mode).
  const getRunForValidation = usePrepared
    ? drizzle
        .select({
          status: Schema.runs.status,
          specVersion: Schema.runs.specVersion,
        })
        .from(Schema.runs)
        .where(eq(Schema.runs.runId, sql.placeholder('runId')))
        .limit(1)
        .prepare('events_get_run_for_validation')
    : {
        execute: ({ runId }: { runId: string }) =>
          drizzle
            .select({
              status: Schema.runs.status,
              specVersion: Schema.runs.specVersion,
            })
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, runId))
            .limit(1),
      };

  const getStepForValidation = usePrepared
    ? drizzle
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
        .prepare('events_get_step_for_validation')
    : {
        execute: ({ runId, stepId }: { runId: string; stepId: string }) =>
          drizzle
            .select({
              status: Schema.steps.status,
              startedAt: Schema.steps.startedAt,
              retryAfter: Schema.steps.retryAfter,
            })
            .from(Schema.steps)
            .where(
              and(
                eq(Schema.steps.runId, runId),
                eq(Schema.steps.stepId, stepId)
              )
            )
            .limit(1),
      };

  const getHookByToken = usePrepared
    ? drizzle
        .select({
          hookId: Schema.hooks.hookId,
          runId: Schema.hooks.runId,
        })
        .from(Schema.hooks)
        .where(
          and(
            eq(Schema.hooks.token, sql.placeholder('token')),
            or(
              gt(Schema.hooks.tokenRetentionUntil, sql`now()`),
              notExists(ownerRunIsTerminal)
            )
          )
        )
        .limit(1)
        .prepare('events_get_hook_by_token')
    : {
        execute: ({ token }: { token: string }) =>
          drizzle
            .select({
              hookId: Schema.hooks.hookId,
              runId: Schema.hooks.runId,
            })
            .from(Schema.hooks)
            .where(
              and(
                eq(Schema.hooks.token, token),
                or(
                  gt(Schema.hooks.tokenRetentionUntil, sql`now()`),
                  notExists(ownerRunIsTerminal)
                )
              )
            )
            .limit(1),
      };

  // Used to distinguish a real same-hook duplicate from an orphaned
  // hook row left behind by a process / database interruption between
  // the hook INSERT and the events INSERT below (see the recovery
  // logic in the hook_created branch).
  const getHookCreatedEvent = usePrepared
    ? drizzle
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
        .prepare('events_get_hook_created_for_run_correlation')
    : {
        execute: ({
          runId,
          correlationId,
          eventType,
        }: {
          runId: string;
          correlationId: string;
          eventType: Event['eventType'];
        }) =>
          drizzle
            .select({ eventId: events.eventId })
            .from(events)
            .where(
              and(
                eq(events.runId, runId),
                eq(events.correlationId, correlationId),
                eq(events.eventType, eventType)
              )
            )
            .limit(1),
      };

  return {
    async create(
      runId: string | null,
      data: AnyEventRequest,
      params?: CreateEventParams
    ): Promise<EventResult> {
      if (
        data.eventType === 'hook_created' &&
        data.eventData.tokenRetentionUntil !== undefined &&
        data.eventData.tokenRetentionUntil.getTime() >
          Date.now() + hookRetentionLimitMs
      ) {
        throw new WorkflowWorldError(
          `Hook minimum retention cannot exceed ${hookRetentionLimitMs / DAY_MS} days in the Postgres World.`,
          { status: 400 }
        );
      }
      // The start Hook, on either creating write. Validated
      // before anything is written; a refusal is permanent, so it carries
      // the code that stops the queued copy of the candidate retrying.
      const startHook: StartHook | undefined =
        data.eventType === 'run_created' || data.eventType === 'run_started'
          ? data.eventData?.startHook
          : undefined;
      if (
        startHook?.tokenRetentionUntil !== undefined &&
        startHook.tokenRetentionUntil.getTime() >
          Date.now() + hookRetentionLimitMs
      ) {
        throw new WorkflowWorldError(
          `Hook minimum retention cannot exceed ${hookRetentionLimitMs / DAY_MS} days in the Postgres World.`,
          {
            status: 400,
            code: START_HOOK_ADMISSION_REJECTED,
            reason: 'invalid',
          }
        );
      }

      // The id this call's event took, known only once its insert has
      // committed: on a slot-numbered run the position is chosen inside the
      // INSERT, so there is nothing to read before it.
      let eventId: string | undefined;
      let value: { createdAt: Date } | undefined;
      // Lazy, because on a legacy run this mints a ULID and on a slot run it
      // reads which of the two schemes applies. Every caller below awaits it
      // immediately before its insert. A caller that has already fixed the id
      // (run_created, which always takes the first slot) gets that back.
      const getEventId = async (
        db: DrizzleLike = drizzle
      ): Promise<string | SQL<string>> =>
        eventId ?? (await allocateEventId(db, effectiveRunId));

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
          // A start Hook candidate this old can never be created (the orphan
          // bound), so its refusal is permanent for both of its copies.
          throw new WorkflowWorldError(validationError, {
            ...(data.eventData.startHook
              ? {
                  status: 400,
                  code: START_HOOK_ADMISSION_REJECTED,
                  reason: 'expired',
                }
              : {}),
          });
        }
      }

      // specVersion is always sent by the runtime, but we provide a fallback for safety
      const effectiveSpecVersion = data.specVersion ?? SPEC_VERSION_CURRENT;

      // Track entity created/updated for EventResult
      let run: WorkflowRun | undefined;
      let step: Step | undefined;
      let hook: Hook | undefined;
      let wait: Wait | undefined;
      // Lazy step start: set true when this step_started atomically created
      // the step (the caller won the create-claim). Surfaced on EventResult
      // as the runtime's exactly-once ownership signal.
      let stepCreatedLazily = false;
      // Slots this write handed to waiting lock calls (a lock write's, or a
      // terminal write's reclaim): returned, never persisted.
      let lockHandoffs: LockHandoff[] = [];
      const now = new Date();

      // Terminal step statuses for use in SQL WHERE clauses (atomic guard).
      // Must match the Vercel world's conditional expressions:
      //   ne(status, 'completed') AND ne(status, 'failed') AND ne(status, 'cancelled')
      const terminalStepStatuses: (typeof Schema.steps.status.enumValues)[number][] =
        [...TERMINAL_STEP_STATUSES];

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
            attributes?: Record<string, string>;
            allowReservedAttributes?: true;
            encryptionPublicKey?: string;
            dynamicWorkflowCode?: SerializedData;
            dynamicWorkflowCodeRef?: string;
          };
          if (runInputData.dynamicWorkflowCodeRef !== undefined) {
            throw new Error(
              'Postgres World does not support deferred dynamic workflow code refs'
            );
          }
          if (
            runInputData.deploymentId &&
            runInputData.workflowName &&
            runInputData.input !== undefined
          ) {
            validateAttributeChanges(
              Object.entries(runInputData.attributes ?? {}).map(
                ([key, value]) => ({ key, value })
              ),
              {
                allowReservedAttributes:
                  runInputData.allowReservedAttributes === true,
              }
            );
            // Create run + run_created event atomically. The
            // transaction ensures we never have an orphaned run
            // without its run_created event.
            const { deploymentId, workflowName } = runInputData;
            let startHookDecision: StartHookDecision | undefined;
            const createdRun = await drizzle.transaction(async (tx) => {
              // A run the retention sweep deleted is not created again: its
              // queued start may outlive it. Read after the run was found
              // missing, so a sweep that deleted it has committed its
              // tombstone too. The run reads as not found below. (A direct
              // `run_created` does not check: `start()` mints a new run id
              // for it, and checking would add a query to every start.)
              if (await wasSwept(tx, effectiveRunId)) {
                return undefined;
              }
              // The queued copy of an atomic start admits its candidate here
              // when it beats the direct `run_created`; both reach the one
              // decision recorded for the candidate.
              if (startHook) {
                startHookDecision = await decideStartHookAdmission(
                  tx,
                  effectiveRunId,
                  startHook,
                  effectiveSpecVersion
                );
                if (
                  startHookDecision.decision !== 'accepted' ||
                  startHookDecision.replayed
                ) {
                  return undefined;
                }
              }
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
                  attributes: runInputData.attributes,
                  // Must be mirrored here too: this is the path that recreates a
                  // run from the queued message, which is exactly when the key
                  // would otherwise be lost for the rest of the run's life.
                  encryptionPublicKey: runInputData.encryptionPublicKey,
                  dynamicWorkflowCode: runInputData.dynamicWorkflowCode,
                  jobPrefix,
                  appPrefix,
                  startHook:
                    startHook && runStartHook(effectiveRunId, startHook),
                  status: 'pending',
                })
                .onConflictDoNothing()
                .returning();

              if (!inserted) {
                return undefined;
              }
              // This synthetic run_created is the run's first event, so it
              // opens the slot counter the rest of the run allocates from.
              const runCreatedEventId = await openEventSlots(
                tx,
                effectiveRunId
              );
              await tx.insert(events).values({
                runId: effectiveRunId,
                eventId: runCreatedEventId,
                eventType: 'run_created',
                eventData: {
                  deploymentId: runInputData.deploymentId,
                  workflowName: runInputData.workflowName,
                  input: runInputData.input,
                  executionContext: runInputData.executionContext,
                  attributes: runInputData.attributes,
                  allowReservedAttributes: runInputData.allowReservedAttributes,
                  encryptionPublicKey: runInputData.encryptionPublicKey,
                  ...(startHook
                    ? {
                        startHook: admittedStartHook(effectiveRunId, startHook),
                      }
                    : {}),
                },
                specVersion: effectiveSpecVersion,
              });
              return inserted;
            }, SLOT_INSERT_TRANSACTION);
            // Thrown only now: the rejection had to commit to be immutable.
            const decided = startHookDecision as StartHookDecision | undefined;
            if (startHook && decided?.decision === 'rejected') {
              throw startHookConflict(startHook, decided.conflictingRunId);
            }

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

        // A run the retention sweep deleted was terminal, and is refused as
        // a terminal run is: without its row, nothing below would stop a
        // late message from creating a step, hook or wait for it, or a
        // step from starting. Only a missing run pays for the check.
        if (!currentRun && (await wasSwept(drizzle, effectiveRunId))) {
          throw sweptRunError(effectiveRunId, data);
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
            SPEC_VERSION_MAX_SUPPORTED
          );
        }

        // Route to legacy handler for pre-event-sourcing runs. A run this old
        // is ULID-numbered by definition, so the id is minted here rather than
        // read out of a slot marker the run cannot have.
        if (isLegacySpecVersion(currentRun.specVersion)) {
          return handleLegacyEventPostgres(
            drizzle,
            effectiveRunId,
            `wevt_${legacyEventUlid()}`,
            data,
            currentRun,
            params && { resolveData: entityResolveData(params.resolveData) }
          );
        }
      }
      if (
        !currentRun &&
        (data.eventType === 'attr_set' || data.eventType === 'run_started')
      ) {
        throw new WorkflowRunNotFoundError(effectiveRunId);
      }

      // Retry convergence must precede the hook existence/terminal checks.
      // A committed resume stays accepted after disposal or run completion.
      if (data.eventType === 'hook_received' && params?.resumeId) {
        return createHookResume(drizzle, effectiveRunId, data, {
          ...params,
          resumeId: params.resumeId,
        });
      }

      // Lazy step start: a step_started carrying step-creation data
      // (stepName + input) may arrive with no prior step_created. It creates
      // the step on the fly (see the materialization block below). This
      // mirrors the resilient run_started path. Detect it here so the
      // entity-creation terminal-run guard treats it like a creation and the
      // "step must exist" ordering guard below doesn't reject it.
      const createsChildEntity = isChildEntityCreationEvent(data);
      const lazyStepStart =
        createsChildEntity && data.eventType === 'step_started';

      // Run terminal state validation
      if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
        // Idempotent operation: run_cancelled on already cancelled run is allowed
        if (
          data.eventType === 'run_cancelled' &&
          currentRun.status === 'cancelled'
        ) {
          // The event is recorded under the run's row lock, held until it
          // commits: the retention sweep, which deletes a finished run with
          // its events, skips a run whose row is locked, and a cancel that
          // waits for a sweep finds no run once it commits. Without the lock
          // the event could commit after the sweep deleted the run's events.
          const { fullRun, value } = await drizzle.transaction(async (tx) => {
            const [fullRun] = await tx
              .select()
              .from(Schema.runs)
              .where(eq(Schema.runs.runId, effectiveRunId))
              .for('share');
            if (!fullRun) throw sweptRunError(effectiveRunId, data);
            const value = await insertEventRow(tx, {
              runId: effectiveRunId,
              eventId: await getEventId(tx),
              correlationId: data.correlationId,
              eventType: data.eventType,
              eventData: 'eventData' in data ? data.eventData : undefined,
              specVersion: effectiveSpecVersion,
            });
            return { fullRun, value };
          }, SLOT_INSERT_TRANSACTION);

          if (!value) {
            throw new EntityConflictError(
              `run_cancelled for run "${effectiveRunId}" could not be created`
            );
          }
          const result = {
            ...data,
            ...value,
            runId: effectiveRunId,
          };
          const parsed = EventSchema.parse(result);
          const resolveData = params?.resolveData ?? 'all';
          return {
            event: stripEventDataRefs(parsed, resolveData),
            run: deserializeRunError(compact(fullRun)),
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
        if (isTerminalRunEventType(data.eventType)) {
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${currentRun.status}"`
          );
        }

        // Creating new entities on terminal runs is not allowed. A lazy
        // step_started creates a step, so it is rejected here too. A bare
        // (non-lazy) step_started falls through to the step-validation block
        // below, which uses RunExpiredError for terminal runs.
        if (createsChildEntity) {
          throw new EntityConflictError(
            `Cannot create new entities on run in terminal state "${currentRun.status}"`
          );
        }

        if (data.eventType === 'attr_set') {
          throw new EntityConflictError(
            `Cannot set attributes on run in terminal state "${currentRun.status}"`
          );
        }
      }

      // Rate limit calls (spec >= 10): below the in-band fence (a fenced
      // write took the run's slots lock before getting here) and the
      // terminal-run checks above, so a write either refuses reserves
      // nothing. See `rateLimits` on `WorldCapabilities` for the contract.
      if (isRateEventType(data.eventType)) {
        if ((currentRun?.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS) {
          throw new WorkflowWorldError(
            `${data.eventType} can only be written to a run stamped at spec version ${SPEC_VERSION_RATE_LIMITS} or later`,
            { status: 400 }
          );
        }
        if (params?.inBand !== true) {
          throw new WorkflowWorldError(
            `${data.eventType} is written only by the run's orchestrator (in-band)`,
            { status: 400 }
          );
        }
      }
      // Lock calls (spec >= 11): the same refusals, before any key is
      // touched. See `locks` on `WorldCapabilities` for the contract.
      if (isLockEventType(data.eventType)) {
        if ((currentRun?.specVersion ?? 0) < SPEC_VERSION_LOCKS) {
          throw new WorkflowWorldError(
            `${data.eventType} can only be written to a run stamped at spec version ${SPEC_VERSION_LOCKS} or later`,
            { status: 400 }
          );
        }
        if (params?.inBand !== true) {
          throw new WorkflowWorldError(
            `${data.eventType} is written only by the run's orchestrator (in-band)`,
            { status: 400 }
          );
        }
      }

      // A single-orchestrator run's waits are completed only by its
      // orchestrator, which runs ahead of far-off waits on that assumption;
      // an out-of-band completion could land below its speculative writes.
      // Waking the run asks the orchestrator to write it instead.
      if (
        data.eventType === 'wait_completed' &&
        params?.inBand !== true &&
        (currentRun?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
      ) {
        throw new WorkflowWorldError(
          "On a single-orchestrator run, wait_completed is written only by the run's orchestrator. Wake the run instead; its orchestrator completes the wait.",
          { status: 409, code: 'wait-completion-in-band-only' }
        );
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

        // Event ordering: step must exist before these events, except on the
        // lazy-start path, where step_started creates the step itself.
        if (!validatedStep && !lazyStepStart) {
          // Retention deletes a run's steps with it; `step_retrying` skips
          // the run check above, so it learns of the sweep here.
          if (await wasSwept(drizzle, effectiveRunId)) {
            throw sweptRunError(effectiveRunId, data);
          }
          throw new WorkflowWorldError(
            `Step "${data.correlationId}" not found`
          );
        }

        // Lazy start exactly-once gate: a lazy step_started always CREATES the
        // step (the owned-inline path only sends one for a step whose
        // step_created it deferred). If the step already exists, a concurrent
        // handler won the create. This caller is a loser and must not start or
        // run the step. Throw EntityConflictError so the runtime's executeStep
        // maps it to `skipped`. Critical: the start UPDATE below permits
        // re-starting a non-terminal step (retries rely on that), so without
        // this gate a loser would re-start a running step and run the body a
        // second time. (A concurrent create that lands after this read is also
        // caught by the onConflictDoNothing()+returning() claim below.)
        if (lazyStepStart && validatedStep) {
          throw new EntityConflictError(
            `Step "${data.correlationId}" already created`
          );
        }

        // Terminal-state checks only apply when the step already exists.
        // validatedStep is null only on the lazy-start path (no step yet),
        // where there is nothing terminal to guard against.
        if (validatedStep) {
          // Step terminal state validation
          if (isTerminalStepStatus(validatedStep.status)) {
            throw new EntityConflictError(
              `Cannot modify step in terminal state "${validatedStep.status}"`
            );
          }

          // On terminal runs: only allow completing/failing in-progress
          // steps. A step_started is never that — it begins work, and no
          // work should begin on a finished run — so it is rejected even
          // when the step row still reads `running` (a redelivery of a
          // start a previous delivery already claimed). Without this, a
          // redelivered start on a cancelled/completed run passes the
          // claim and executes the step body whose outcome nothing will
          // ever consume.
          if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
            if (
              validatedStep.status !== 'running' ||
              data.eventType === 'step_started'
            ) {
              throw new RunExpiredError(
                `Cannot ${data.eventType === 'step_started' ? 'start' : 'modify non-running'} step on run in terminal state "${currentRun.status}"`
              );
            }
          }
        }
      }

      // Hook-related event validation (existence).
      //
      // An unlocked read outside any transaction, so it settles only the case
      // where the hook was already gone when the request arrived. It is NOT
      // what orders a delivery against a disposal: the disposal can commit in
      // the gap between this read and the append. Both writers take the hook's
      // row lock for that. See the `hook_disposed` and `hook_received`
      // branches below.
      if (isHookEventRequiringExistence(data.eventType) && data.correlationId) {
        const [existingHook] = await drizzle
          .select({ hookId: Schema.hooks.hookId })
          .from(Schema.hooks)
          .where(eq(Schema.hooks.hookId, data.correlationId))
          .limit(1);

        if (!existingHook) {
          // A delivery that resolved a hook before another run took its token
          // over (`experimental_force`) is a redirect, not a drop, whether it
          // arrives after the takeover committed (here) or races it (the
          // locked re-check in the `hook_received` branch below).
          if (data.eventType === 'hook_received') {
            const refusal = await forceClaimRefusal(
              drizzle,
              effectiveRunId,
              data.correlationId,
              data.eventData
            );
            if (refusal) throw refusal;
          }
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
          attributes?: Record<string, string>;
          allowReservedAttributes?: true;
          encryptionPublicKey?: string;
          dynamicWorkflowCode?: SerializedData;
          dynamicWorkflowCodeRef?: string;
        };
        if (eventData.dynamicWorkflowCodeRef !== undefined) {
          throw new Error(
            'Postgres World does not support deferred dynamic workflow code refs'
          );
        }
        validateAttributeChanges(
          Object.entries(eventData.attributes ?? {}).map(([key, value]) => ({
            key,
            value,
          })),
          {
            allowReservedAttributes: eventData.allowReservedAttributes === true,
          }
        );
        // A visible run must already have its slot marker and first event;
        // otherwise a concurrent writer mistakes it for a legacy run.
        let startHookDecision: StartHookDecision | undefined;
        const created = await drizzle.transaction(async (tx) => {
          // Atomic start: decide the candidate in the transaction that
          // creates its run, so the start Hook and the run commit together.
          if (startHook) {
            startHookDecision = await decideStartHookAdmission(
              tx,
              effectiveRunId,
              startHook,
              effectiveSpecVersion
            );
            if (startHookDecision.decision === 'rejected') {
              return undefined;
            }
            if (
              startHookDecision.decision === 'ordinary' ||
              startHookDecision.replayed
            ) {
              // Accepted earlier (by this call's retry or the queued copy):
              // answer with that run rather than EntityConflictError. A run
              // created without a start Hook (by a worker that predates
              // start Hooks) is answered the same way: its `startHook` is
              // absent, which `start()` reports as a start that was not
              // idempotent rather than a refusal.
              const [runValue] = await tx
                .select()
                .from(Schema.runs)
                .where(eq(Schema.runs.runId, effectiveRunId))
                .limit(1);
              const [eventValue] = await tx
                .select({
                  eventId: Schema.events.eventId,
                  createdAt: Schema.events.createdAt,
                })
                .from(Schema.events)
                .where(
                  and(
                    eq(Schema.events.runId, effectiveRunId),
                    eq(Schema.events.eventType, 'run_created')
                  )
                )
                .limit(1);
              if (!runValue || !eventValue) {
                // The run was admitted and has since been deleted.
                throw new WorkflowRunNotFoundError(effectiveRunId);
              }
              return { runValue, eventValue };
            }
          }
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
              attributes: eventData.attributes,
              encryptionPublicKey: eventData.encryptionPublicKey,
              dynamicWorkflowCode: eventData.dynamicWorkflowCode,
              jobPrefix,
              appPrefix,
              startHook: startHook && runStartHook(effectiveRunId, startHook),
              status: 'pending',
            })
            .onConflictDoNothing()
            .returning();
          // No row back means the run already exists: the resilient start path
          // (run_started on a non-existent run) won a TOCTOU race and created
          // it. Surface the conflict rather than returning `{ run: undefined }`.
          // start() already treats EntityConflictError as benign, and falling
          // through would append a duplicate run_created event to the log.
          if (!runValue) {
            throw new EntityConflictError(
              `Workflow run "${effectiveRunId}" already exists`
            );
          }
          // Open the run's slot counter. Doing it here, rather than lazily on
          // first allocation, is what makes "no row" mean "created before slots
          // existed" for the rest of the run's life.
          const firstEventId = await openEventSlots(tx, effectiveRunId);
          const {
            dynamicWorkflowCode: _dynamicWorkflowCode,
            dynamicWorkflowCodeRef: _dynamicWorkflowCodeRef,
            ...runCreatedData
          } = eventData;
          const storedEventData = startHook
            ? {
                ...runCreatedData,
                startHook: admittedStartHook(effectiveRunId, startHook),
              }
            : runCreatedData;
          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: firstEventId,
            correlationId: data.correlationId,
            eventType: 'run_created',
            eventData: storedEventData,
            specVersion: effectiveSpecVersion,
          });
          if (!eventValue) {
            throw new EntityConflictError(
              `Workflow run "${effectiveRunId}" already exists`
            );
          }
          return { runValue, eventValue };
        }, SLOT_INSERT_TRANSACTION);
        const decided = startHookDecision as StartHookDecision | undefined;
        if (!created) {
          // Only a rejected start Hook candidate creates nothing, and the
          // rejection had to commit before it could be answered.
          throw startHookConflict(
            startHook as StartHook,
            decided?.decision === 'rejected' ? decided.conflictingRunId : ''
          );
        }
        eventId = created.eventValue.eventId;
        value = created.eventValue;
        run = deserializeRunError(compact(created.runValue));
      }

      // Strip eventData from run_started. It belongs on run_created only.
      // For step_started on the lazy-start path, strip only the step `input`
      // (it belongs on the synthetic step_created written below); `stepName`
      // is preserved for the client replay consumer's step-name divergence
      // check.
      // A single-orchestrator run (spec >= 9) records an inline step's
      // creation on its `step_started` alone: no synthetic `step_created`,
      // and the start keeps its input.
      const creationOnStart =
        lazyStepStart &&
        (currentRun?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;
      let storedEventData: unknown;
      if (data.eventType === 'run_started') {
        storedEventData = undefined;
      } else if ('eventData' in data && data.eventData) {
        if (
          data.eventType === 'step_started' &&
          !creationOnStart &&
          'input' in (data.eventData as Record<string, unknown>)
        ) {
          const { input: _strippedInput, ...rest } = data.eventData as {
            input?: unknown;
          } & Record<string, unknown>;
          storedEventData = rest;
        } else if (data.eventType === 'run_created' && startHook) {
          storedEventData = {
            ...data.eventData,
            startHook: admittedStartHook(effectiveRunId, startHook),
          };
        } else {
          storedEventData = data.eventData;
        }
      } else {
        storedEventData = undefined;
      }

      // Writes this create's own event on `tx`, as the last statement of the
      // transaction that made the entity change the event records. The entity
      // row and its event then commit together: committed separately, a
      // process that dies between the two leaves an entity in a state its
      // event log does not explain, which replay cannot repair. Allocating the
      // position last, after the change has taken its row locks, also keeps a
      // writer that had to wait from carrying an earlier position into a later
      // insert. Sets `eventId`, so the generic insert below is skipped.
      const insertOwnEvent = async (
        tx: DrizzleLike
      ): Promise<{ createdAt: Date }> => {
        const eventValue = await insertEventRow(tx, {
          runId: effectiveRunId,
          eventId: await getEventId(tx),
          correlationId: data.correlationId,
          eventType: data.eventType,
          eventData: storedEventData,
          specVersion: effectiveSpecVersion,
        });
        if (!eventValue) {
          throw new EntityConflictError(
            `${data.eventType} for run "${effectiveRunId}" could not be created`
          );
        }
        eventId = eventValue.eventId;
        return { createdAt: eventValue.createdAt };
      };

      // Translate unique-violation on the correlated-event partial index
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
        const isDeduplicatedCorrelatedEvent =
          isChildEntityCreationEventType(data.eventType) ||
          (data.eventType === 'attr_set' &&
            data.eventData.writer.type === 'workflow');
        const pgErr = pgErrorOf(err);
        if (
          isDeduplicatedCorrelatedEvent &&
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
        // preloaded events here because this is a rare race-condition path.
        // The runtime falls back to loadWorkflowRunEvents().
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
              wakePending: true,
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
        }, SLOT_INSERT_TRANSACTION);
      }

      // Handle run_completed, run_failed and run_cancelled: move the run to
      // its terminal state, remove its waits and unretained hooks, and write
      // the terminal event, all in ONE transaction. Committed separately, a
      // process that dies after the UPDATE leaves a terminal run with no
      // terminal event, and every redelivery is then refused as terminal.
      // The guarded UPDATE prevents transitioning an already-terminal run.
      // Note: idempotent run_cancelled on already-cancelled runs is handled
      // earlier in the pre-validation block (creates event and returns early).
      if (isTerminalRunEventType(data.eventType)) {
        let terminalSet: Partial<typeof Schema.runs.$inferInsert>;
        if (data.eventType === 'run_completed') {
          terminalSet = {
            status: 'completed',
            output: data.eventData.output as SerializedContent | undefined,
          };
        } else if (data.eventType === 'run_failed') {
          // The error field is SerializedData (Uint8Array) produced by
          // dehydrateRunError. We store it verbatim in the error_cbor column;
          // consumers hydrate via hydrateRunError.
          terminalSet = {
            status: 'failed',
            error: data.eventData.error as SerializedData,
            errorCode: data.eventData.errorCode,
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
                notInArray(Schema.runs.status, TERMINAL_WORKFLOW_RUN_STATUSES)
              )
            )
            .returning();
          if (runValue) {
            run = deserializeRunError(compact(runValue));
            // The purge of a zero-retention run runs after this commits;
            // its backstop commits with it (see `purgeTask`).
            if (
              purgeTask !== undefined &&
              readRunRetention(runValue.attributes ?? undefined).mode === 'none'
            ) {
              await addPurgeBackstop(tx, purgeTask, effectiveRunId);
            }
          } else {
            const [existing] = await tx
              .select({ status: Schema.runs.status })
              .from(Schema.runs)
              .where(eq(Schema.runs.runId, effectiveRunId))
              .limit(1);
            if (!existing) {
              throw new WorkflowRunNotFoundError(effectiveRunId);
            }
            if (isTerminalWorkflowRunStatus(existing.status)) {
              throw new EntityConflictError(
                `Cannot transition run from terminal state "${existing.status}"`
              );
            }
          }

          // Retained Hooks remain visible after the run ends. Other Hooks and
          // all waits are removed immediately. Before the event insert, so
          // every row lock this transaction needs is held before it takes a
          // position: a hook_disposed holding a hook's lock while it inserts
          // must never wait on a position this transaction holds.
          await tx
            .delete(Schema.hooks)
            .where(
              and(eq(Schema.hooks.runId, effectiveRunId), hookRetentionEnded)
            );
          await tx
            .delete(Schema.waits)
            .where(eq(Schema.waits.runId, effectiveRunId));
          // Its lock calls end with it, freeing their slots and queue places
          // for other runs' waiters (key rows, so also before the insert).
          if (runValue) {
            lockHandoffs = await reclaimRunLocks(tx, effectiveRunId);
          }

          return insertOwnEvent(tx);
        }, SLOT_INSERT_TRANSACTION);
      }

      if (data.eventType === 'attr_set') {
        const { changes, allowReservedAttributes } = data.eventData;
        // The attributes update and the attr_set event commit together, so a
        // duplicate that loses the race on the insert below rolls its update
        // back instead of leaving the snapshot ahead of the event log.
        try {
          value = await drizzle.transaction(async (tx) => {
            // Dedup pre-check for correlated workflow writes: if the event is
            // already in the log (a redelivered/replayed duplicate), reject
            // BEFORE materializing onto the run, so a duplicate carrying
            // different changes for the same correlationId is refused with
            // the matching error rather than an attribute validation one.
            // The unique index on the insert below still guards the
            // truly-concurrent race.
            if (
              data.correlationId &&
              data.eventData.writer.type === 'workflow'
            ) {
              const [duplicate] = await tx
                .select({ eventId: events.eventId })
                .from(events)
                .where(
                  and(
                    eq(events.runId, effectiveRunId),
                    eq(events.correlationId, data.correlationId),
                    eq(events.eventType, 'attr_set')
                  )
                )
                .limit(1);
              if (duplicate) {
                throw new EntityConflictError(
                  `attr_set for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`
                );
              }
            }
            const [existing] = await tx
              .select({ attributes: Schema.runs.attributes })
              .from(Schema.runs)
              .where(eq(Schema.runs.runId, effectiveRunId))
              .limit(1);
            if (!existing) {
              throw new WorkflowRunNotFoundError(effectiveRunId);
            }
            validateAttributeChanges(changes, {
              existingKeys: Object.keys(existing.attributes ?? {}),
              allowReservedAttributes: allowReservedAttributes === true,
            });

            let expr = sql`COALESCE(${Schema.runs.attributes}, '{}'::jsonb)`;
            for (const { key, value } of changes) {
              if (value === null) {
                expr = sql`${expr} - ${key}`;
              } else {
                expr = sql`jsonb_set(${expr}, ARRAY[${key}]::text[], to_jsonb(${value}::text), true)`;
              }
            }

            const [runValue] = await tx
              .update(Schema.runs)
              .set({
                attributes: expr as any,
                updatedAt: now,
              })
              .where(
                and(
                  eq(Schema.runs.runId, effectiveRunId),
                  sql`(SELECT COUNT(*) FROM jsonb_object_keys(${expr})) <= ${ATTRIBUTE_MAX_PER_RUN}`
                )
              )
              .returning();
            if (!runValue) {
              // The guarded update matches zero rows either because the cap
              // condition failed or because the run row disappeared between
              // the existence check above and this update. Distinguish the
              // two so the error is not misattributed.
              const [stillExists] = await tx
                .select({ runId: Schema.runs.runId })
                .from(Schema.runs)
                .where(eq(Schema.runs.runId, effectiveRunId))
                .limit(1);
              if (!stillExists) {
                throw new WorkflowRunNotFoundError(effectiveRunId);
              }
              throw new AttributeValidationError(
                `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN}`
              );
            }
            run = deserializeRunError(compact(runValue));
            return insertOwnEvent(tx);
          }, SLOT_INSERT_TRANSACTION);
        } catch (err) {
          throw asCorrelationConflict(err);
        }
      }

      // Handle step_started event: increment attempt and set the step to
      // running, then write the matching event log entry in the same
      // transaction. The guarded UPDATE takes the step row lock; keeping the
      // event INSERT behind that lock prevents a late step_started from being
      // ordered after a concurrent terminal event that already won the row.
      if (data.eventType === 'step_started') {
        value = await drizzle.transaction(async (tx) => {
          // Lazy step start: no prior step_created exists, but this
          // step_started carries the step-creation data. The step INSERT is
          // the ownership claim: only the caller that inserts the row gets to
          // run the step body inline.
          if (lazyStepStart && !validatedStep) {
            const lazyData = data.eventData;
            const [inserted] = await tx
              .insert(Schema.steps)
              .values({
                runId: effectiveRunId,
                stepId: data.correlationId,
                stepName: lazyData.stepName,
                input: lazyData.input as SerializedContent,
                status: 'pending',
                attempt: 0,
                specVersion: effectiveSpecVersion,
              })
              .onConflictDoNothing()
              .returning({ stepId: Schema.steps.stepId });

            if (!inserted) {
              throw new EntityConflictError(
                `Step "${data.correlationId}" already created`
              );
            }

            // Replay still needs to observe step_created before
            // step_started. Because this synthetic event is in the same
            // transaction as the lazy step row and step_started event, we
            // cannot leave behind only one side of that materialization.
            // On spec >= 9 the start itself is the creation.
            if (!creationOnStart)
              try {
                await insertEventRow(tx, {
                  runId: effectiveRunId,
                  eventId: await allocateEventId(tx, effectiveRunId),
                  correlationId: data.correlationId,
                  eventType: 'step_created',
                  eventData: {
                    stepName: lazyData.stepName,
                    input: lazyData.input,
                  },
                  specVersion: effectiveSpecVersion,
                });
              } catch (err) {
                // A concurrent writer already published this run's
                // step_created for the same step. The event exists either way,
                // which is all this synthetic write was for.
                if (
                  pgErrorOf(err).constraint !==
                  'workflow_events_entity_creation_unique'
                ) {
                  throw err;
                }
              }
            stepCreatedLazily = true;
          }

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

          // The UPDATE includes the terminal-state guard in addition to the
          // earlier validation read. That closes the race where another
          // writer completes/fails the step between validation and start.
          const [stepValue] = await tx
            .update(Schema.steps)
            .set({
              status: 'running',
              attempt: sql`${Schema.steps.attempt} + 1`,
              // Preserve the original first-start timestamp across retries or
              // overlapping starts.
              startedAt: sql`COALESCE(${Schema.steps.startedAt}, ${now.toISOString()})`,
              retryAfter: null,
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
            if (isTerminalStepStatus(existing.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${existing.status}"`
              );
            }
          }

          // Allocate the step_started position only after the guarded step
          // UPDATE has acquired and passed the row lock, so a writer blocked
          // on the step row cannot carry an earlier position into a later
          // insert.
          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: await allocateEventId(tx, effectiveRunId),
            correlationId: data.correlationId,
            eventType: data.eventType,
            eventData: storedEventData,
            specVersion: effectiveSpecVersion,
          });

          if (!eventValue) {
            throw new EntityConflictError(
              `Event for step "${data.correlationId}" could not be created`
            );
          }
          eventId = eventValue.eventId;
          return { createdAt: eventValue.createdAt };
        }, SLOT_INSERT_TRANSACTION);
      }

      // Handle step_completed and step_failed events: move the step to its
      // terminal state and write the matching event log entry in ONE
      // transaction, as step_started does. Committed separately, a process
      // that dies between the two leaves a terminal step with no terminal
      // event: the replayed step_started is then refused as terminal and the
      // run never advances past the step. The guarded UPDATE also takes the
      // step row lock, so the event position is allocated behind it.
      if (
        data.eventType === 'step_completed' ||
        data.eventType === 'step_failed'
      ) {
        // step_failed's error field is SerializedData (Uint8Array) produced by
        // dehydrateStepError. We store it verbatim in the error_cbor column;
        // consumers hydrate via hydrateStepError.
        const terminalSet =
          data.eventType === 'step_completed'
            ? {
                status: 'completed' as const,
                output: data.eventData.result as SerializedContent | undefined,
                completedAt: now,
              }
            : {
                status: 'failed' as const,
                error: data.eventData.error as SerializedData,
                completedAt: now,
              };
        let runFinished = false;
        value = await drizzle.transaction(async (tx) => {
          await markWakePending(tx, effectiveRunId);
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
            .returning(stepRowAndRunFinished(effectiveRunId));

          if (stepValue) {
            const { runFinished: finished, ...row } = stepValue;
            runFinished = finished;
            step = deserializeStepError(compact(row));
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
              // Retention deletes a run's steps with it.
              if (await wasSwept(tx, effectiveRunId)) {
                throw sweptRunError(effectiveRunId, data);
              }
              throw new WorkflowWorldError(
                `Step "${data.correlationId}" not found`
              );
            }
            if (isTerminalStepStatus(existing.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${existing.status}"`
              );
            }
          }

          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: await allocateEventId(tx, effectiveRunId),
            correlationId: data.correlationId,
            eventType: data.eventType,
            eventData: storedEventData,
            specVersion: effectiveSpecVersion,
          });

          if (!eventValue) {
            throw new EntityConflictError(
              `Event for step "${data.correlationId}" could not be created`
            );
          }
          eventId = eventValue.eventId;
          return { createdAt: eventValue.createdAt };
        }, SLOT_INSERT_TRANSACTION);
        if (runFinished)
          await scrubStepWriteIfRunPurged(
            drizzle,
            effectiveRunId,
            data.correlationId!,
            data.eventType,
            eventId
          );
      }

      // Handle step_retrying event: sets status back to 'pending', records error
      // Uses conditional UPDATE to prevent retrying an already-terminal step.
      if (data.eventType === 'step_retrying') {
        const eventData = (data as any).eventData as {
          error?: unknown;
          retryAfter?: Date;
        };
        // One transaction with its event, as step_started does: a step put
        // back to pending without its step_retrying would retry with no
        // record of the failed attempt in the log.
        let runFinished = false;
        value = await drizzle.transaction(async (tx) => {
          const [stepValue] = await tx
            .update(Schema.steps)
            .set({
              status: 'pending',
              error: eventData.error as SerializedData,
              retryAfter: eventData.retryAfter,
            })
            .where(
              and(
                eq(Schema.steps.runId, effectiveRunId),
                eq(Schema.steps.stepId, data.correlationId!),
                notInArray(Schema.steps.status, terminalStepStatuses)
              )
            )
            .returning(stepRowAndRunFinished(effectiveRunId));
          if (stepValue) {
            const { runFinished: finished, ...row } = stepValue;
            runFinished = finished;
            step = deserializeStepError(compact(row));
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
              // Retention deletes a run's steps with it.
              if (await wasSwept(tx, effectiveRunId)) {
                throw sweptRunError(effectiveRunId, data);
              }
              throw new WorkflowWorldError(
                `Step "${data.correlationId}" not found`
              );
            }
            if (isTerminalStepStatus(existing.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${existing.status}"`
              );
            }
          }
          return insertOwnEvent(tx);
        }, SLOT_INSERT_TRANSACTION);
        if (runFinished)
          await scrubStepWriteIfRunPurged(
            drizzle,
            effectiveRunId,
            data.correlationId!,
            data.eventType,
            eventId
          );
      }

      // Handle hook_created event: create hook entity
      // Uses prepared statement for token uniqueness check (performance optimization)
      if (data.eventType === 'hook_created') {
        const { eventData } = data;
        // A run's start Hook is created by its admission (`run_created`
        // stands for its creation), never by a `hook_created`.
        if (
          data.correlationId &&
          isStartHookId(effectiveRunId, data.correlationId)
        ) {
          throw new WorkflowWorldError(
            `Hook "${data.correlationId}" is the start Hook of run "${effectiveRunId}", created by its admission`,
            { status: 400 }
          );
        }

        // Check for duplicate token using prepared statement
        const [existingHook] = await getHookByToken.execute({
          token: eventData.token,
        });
        // Set when the create ends in a `hook_conflict`: `null` for the plain
        // conflict of an unforced create, a reason when a forced create was
        // declined on purpose. Left `undefined` when the hook was created.
        let forceRefusedReason: 'victim-spec-version' | null | undefined;
        // The run named on that `hook_conflict`: the owner the read below
        // found, or the one a forced takeover found holding the token when it
        // declined.
        let conflictingRunId: string | undefined = existingHook?.runId;
        // The hook row and its `hook_created` row commit together. A token
        // can be force-claimed by another run the moment its row exists, and
        // that takeover appends OUR `hook_disposed`; a `hook_created` journaled
        // afterwards would land behind it — a non-parkable row no consumer of
        // the replay can claim (world-vercel guards its journal with a
        // condition on the run's own marker for the same reason). One
        // transaction makes the ordering
        // impossible to get wrong: the takeover's row lock waits for this
        // commit, so the disposal always follows the creation.
        // The `hook_created` journals below run before the generic publish's
        // try/catch, so they translate the concurrent-duplicate unique
        // violation themselves (two invocations of the same replay minting
        // the same correlationId), exactly as that catch does for the rows it
        // writes: the runtime's dedup path expects EntityConflictError.
        const journaledHookCreated = async <T>(
          write: () => Promise<T>
        ): Promise<T> => {
          try {
            return await write();
          } catch (err) {
            const pgErr = pgErrorOf(err);
            if (
              pgErr.code === '23505' &&
              pgErr.constraint === 'workflow_events_entity_creation_unique'
            ) {
              throw new EntityConflictError(
                `hook_created for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`
              );
            }
            throw err;
          }
        };
        // Whether this creation claimed the token: false when another Hook
        // claimed it first, in which case nothing was written.
        const insertFreshHook = async (): Promise<boolean> => {
          const created = await journaledHookCreated(() =>
            drizzle.transaction(async (tx) => {
              await tx
                .delete(Schema.hooks)
                .where(
                  and(
                    eq(Schema.hooks.token, eventData.token),
                    exists(ownerRunIsTerminal),
                    hookRetentionEnded
                  )
                );

              const [hookValue] = await tx
                .insert(Schema.hooks)
                .values({
                  runId: effectiveRunId,
                  hookId: data.correlationId!,
                  token: eventData.token,
                  metadata: eventData.metadata as SerializedContent,
                  ownerId: '', // TODO: get from context
                  projectId: '', // TODO: get from context
                  environment: '', // TODO: get from context
                  tokenRetentionUntil: eventData.tokenRetentionUntil,
                  // Propagate specVersion from the event to the hook entity
                  specVersion: effectiveSpecVersion,
                  isWebhook: eventData.isWebhook,
                  isSystem: eventData.isSystem ?? false,
                  // Every Hook claims its token: the claim index, not the
                  // read above, decides between concurrent creations
                  // (another run's Hook, or a `start({ hook })` admission).
                  claimsToken: true,
                })
                // Only a duplicate of this same hook (its id) is skipped;
                // a claim conflict raises, and is answered below.
                .onConflictDoNothing({ target: Schema.hooks.hookId })
                .returning();
              const eventValue = await insertEventRow(tx, {
                runId: effectiveRunId,
                eventId: await getEventId(tx),
                correlationId: data.correlationId,
                eventType: 'hook_created',
                eventData: storedEventData,
                specVersion: effectiveSpecVersion,
              });
              if (!eventValue) {
                throw new EntityConflictError(
                  `hook_created for run "${effectiveRunId}" could not be created`
                );
              }
              return { hookValue, eventValue };
            }, SLOT_INSERT_TRANSACTION)
          ).catch((err: unknown) => {
            const pgErr = pgErrorOf(err);
            if (
              pgErr.code === '23505' &&
              pgErr.constraint === HOOK_TOKEN_CLAIM_UNIQUE
            ) {
              return undefined;
            }
            throw err;
          });
          if (!created) return false;
          if (created.hookValue) {
            created.hookValue.metadata ||= created.hookValue.metadataJson;
            hook = HookSchema.parse(compact(created.hookValue));
          }
          eventId = created.eventValue.eventId;
          value = { createdAt: created.eventValue.createdAt };
          return true;
        };
        // A creation that lost the token's claim to a concurrent one: the
        // winner has committed (the unique insert waited for it), so it is
        // visible now.
        const answerLostClaim = async (): Promise<void> => {
          const [owner] = await getHookByToken.execute({
            token: eventData.token,
          });
          if (!owner) {
            throw new WorkflowWorldError(
              `The hook token of run "${effectiveRunId}" changed owner while being claimed; retry`,
              { status: 503 }
            );
          }
          if (
            owner.runId === effectiveRunId &&
            owner.hookId === data.correlationId
          ) {
            // A concurrent write of this same hook_created committed first:
            // a duplicate, not a conflict (see the same-hook path below).
            throw new EntityConflictError(
              `Hook "${data.correlationId}" already created`
            );
          }
          forceRefusedReason = null;
          conflictingRunId = owner.runId;
        };
        // A forced create goes to the takeover below even when the read found
        // no owner, so that losing the token to a concurrent claim takes it
        // over from the winner instead of answering a plain conflict.
        if (existingHook || eventData.force === true) {
          // Idempotency: if the existing hook is the *same* (runId, hookId)
          // we are trying to create, this is either a duplicate / replayed
          // processing of the same hook_created (not a real conflict), or
          // an orphaned hook row from a prior crashed attempt (the hook
          // INSERT below landed but the events INSERT below didn't;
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
            existingHook?.runId === effectiveRunId &&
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
          } else if (eventData.force !== true) {
            forceRefusedReason = null;
          } else {
            // `createHook({ experimental_force: true })`: take the token over.
            // One transaction, the same order as the world-vercel backend: the
            // victim's `hook_disposed{forceClaimedBy}` row first, then its
            // hook row deleted, then ours inserted with `claimedFrom`. The
            // victim's row lock (`FOR UPDATE`) is what the concurrent
            // `hook_received` below blocks on, so a delivery that resolved the
            // victim either commits before this transaction — ordered before
            // the disposal — or finds the row gone and is redirected. A
            // finished victim holding a retained token gets no row.
            //
            // The owner is re-resolved BY TOKEN inside the transaction, not
            // taken from the read above: two claimers racing for the same
            // token both read owner A, and whichever commits second must find
            // the row the first one inserted (and take the token from THAT
            // run — the chain the model calls `v → c1 → c2`), or find the
            // token free if A released it meanwhile. Locking the hookId read
            // above instead left the second claimer with no row, nothing
            // written, and an `EntityConflictError` the runtime swallows as
            // "already created" — a run suspended forever on a hook that was
            // never registered.
            //
            // Lock order: the victim's RUN row first, then its HOOK row — the
            // same order `createHookResume` takes (run, then hook), so a
            // delivery racing this takeover on the same victim queues behind
            // it instead of deadlocking with it (two resumes plus a takeover
            // made a three-way cycle on CI, 40P01, and one of the resumes was
            // the transaction Postgres killed). The owner is read unlocked to
            // learn which run row to lock; if the hook row, once locked, no
            // longer names that owner, the token changed hands in between and
            // the transaction restarts from the top, bounded.
            const OWNER_CHANGED = Symbol('owner changed before lock');
            const ROW_GONE = Symbol('row gone before lock');
            const takeoverAttempt = () =>
              drizzle.transaction(async (tx) => {
                const [candidate] = await tx
                  .select({
                    runId: Schema.hooks.runId,
                    hookId: Schema.hooks.hookId,
                  })
                  .from(Schema.hooks)
                  .where(eq(Schema.hooks.token, eventData.token))
                  .limit(1);
                if (!candidate) {
                  return { free: true as const };
                }
                const [victimRun] = await tx
                  .select({
                    status: Schema.runs.status,
                    workflowName: Schema.runs.workflowName,
                    deploymentId: Schema.runs.deploymentId,
                    specVersion: Schema.runs.specVersion,
                  })
                  .from(Schema.runs)
                  .where(eq(Schema.runs.runId, candidate.runId))
                  .for('update')
                  .limit(1);
                const [victim] = await tx
                  .select()
                  .from(Schema.hooks)
                  .where(eq(Schema.hooks.token, eventData.token))
                  .for('update')
                  .limit(1);
                if (!victim) {
                  // Not proof the token is free. If this read waited on a
                  // row a concurrent takeover then deleted, Postgres skips
                  // that row, and this statement's snapshot cannot see the row
                  // the takeover inserted in its place. Taken as free, that
                  // run's claim beat ours to the index and we ended in a plain
                  // `hook_conflict`. Restart instead: the next attempt's
                  // unlocked read finds the new owner, or finds no row if the
                  // token really is free.
                  throw ROW_GONE;
                }
                if (
                  victim.runId !== candidate.runId ||
                  victim.hookId !== candidate.hookId
                ) {
                  throw OWNER_CHANGED;
                }
                if (
                  victim.runId === effectiveRunId &&
                  victim.hookId === data.correlationId
                ) {
                  // Our own earlier attempt committed and its response was lost.
                  return { owned: victim };
                }
                const victimRunning =
                  victimRun !== undefined &&
                  !isTerminalWorkflowRunStatus(victimRun.status);
                // Wake-targeting fields only for a victim that is still
                // running: a finished one has no row to read and nothing to
                // wake, and an invoke of a completed run can race its own
                // terminal write. Without them the runtime skips the wake.
                const claimedFrom: NonNullable<Hook['claimedFrom']> = {
                  runId: victim.runId,
                  hookId: victim.hookId,
                  ...(victimRunning && {
                    workflowName: victimRun.workflowName,
                    deploymentId: victimRun.deploymentId,
                    ...(victimRun.specVersion !== null && {
                      runSpecVersion: victimRun.specVersion,
                    }),
                  }),
                };
                // A running victim must be able to READ the disposal about to
                // land in its log. A runtime below
                // SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM takes
                // `hook_disposed{forceClaimedBy}` for its own `dispose()` and
                // leaves `await hook` pending forever, so it is not taken from:
                // the claimer gets the ordinary conflict, marked so its runtime
                // knows the World declined on purpose. Decided from the victim's
                // persisted version, never this request's. Nothing written.
                if (
                  victimRunning &&
                  (victimRun.specVersion ?? SPEC_VERSION_LEGACY) <
                    SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM
                ) {
                  return {
                    refused: 'victim-spec-version' as const,
                    conflictingRunId: victim.runId,
                  };
                }
                if (victimRunning) {
                  await markWakePending(tx, victim.runId);
                  const disposed = await insertEventRow(tx, {
                    runId: victim.runId,
                    eventId: await allocateEventId(tx, victim.runId),
                    correlationId: victim.hookId,
                    eventType: 'hook_disposed',
                    eventData: {
                      token: eventData.token,
                      forceClaimedBy: {
                        runId: effectiveRunId,
                        hookId: data.correlationId,
                      },
                    },
                    specVersion: victimRun.specVersion ?? effectiveSpecVersion,
                  });
                  if (!disposed) {
                    throw new EntityConflictError(
                      `hook_disposed for run "${victim.runId}" could not be created`
                    );
                  }
                }
                await tx
                  .delete(Schema.hooks)
                  .where(eq(Schema.hooks.hookId, victim.hookId));
                const [inserted] = await tx
                  .insert(Schema.hooks)
                  .values({
                    runId: effectiveRunId,
                    hookId: data.correlationId!,
                    token: eventData.token,
                    metadata: eventData.metadata as SerializedContent,
                    ownerId: '',
                    projectId: '',
                    environment: '',
                    tokenRetentionUntil: eventData.tokenRetentionUntil,
                    specVersion: effectiveSpecVersion,
                    isWebhook: eventData.isWebhook,
                    isSystem: eventData.isSystem ?? false,
                    claimsToken: true,
                    claimedFrom,
                  })
                  .returning();
                // Our `hook_created`, in the same transaction as the takeover:
                // a later claimer taking the token from THIS hook appends our
                // `hook_disposed`, and it must come after this row (see
                // `insertFreshHook`). The row carries the wake-targeting fields
                // so a replay can republish the victim's wake from it alone.
                const journaledEventData = {
                  ...(storedEventData as Record<string, unknown>),
                  forceClaimedFrom: claimedFrom,
                };
                const journaled = await insertEventRow(tx, {
                  runId: effectiveRunId,
                  eventId: await getEventId(tx),
                  correlationId: data.correlationId,
                  eventType: 'hook_created',
                  eventData: journaledEventData,
                  specVersion: effectiveSpecVersion,
                });
                if (!journaled) {
                  throw new EntityConflictError(
                    `hook_created for run "${effectiveRunId}" could not be created`
                  );
                }
                return { inserted, claimedFrom, journaled, journaledEventData };
              }, SLOT_INSERT_TRANSACTION);
            // A restart is thrown, not returned, so the attempt rolls back:
            // a fenced write nests it in a savepoint, and only a rollback
            // releases the row locks it took. Kept across the restart, they
            // can deadlock the retry against a concurrent takeover.
            const restartableTakeover = () =>
              takeoverAttempt().catch((err: unknown) => {
                if (err === OWNER_CHANGED) {
                  return { restart: 'owner-changed' as const };
                }
                if (err === ROW_GONE) {
                  return { restart: 'row-gone' as const };
                }
                throw err;
              });
            // Every restart means the token changed hands in between (see
            // `TakeoverRestartReason`); the bound only stops a pathological
            // storm.
            const MAX_TAKEOVER_RESTARTS = 32;
            for (let attempt = 0; ; attempt++) {
              // With no owner read above, try the plain creation first.
              const takeover =
                attempt === 0 && !existingHook
                  ? ({ free: true } as const)
                  : await journaledHookCreated(restartableTakeover);
              let restart: TakeoverRestartReason;
              if ('restart' in takeover && takeover.restart) {
                restart = takeover.restart;
              } else if ('free' in takeover) {
                // No owner: an ordinary creation after all. A concurrent
                // claim that wins the claim index has committed, so take the
                // token from it rather than answer a plain `hook_conflict`,
                // which the runtime reads as a World that cannot force-claim.
                if (await insertFreshHook()) break;
                restart = 'claim-lost';
              } else if ('owned' in takeover && takeover.owned) {
                const owned = takeover.owned;
                owned.metadata ||= owned.metadataJson;
                hook = HookSchema.parse(compact(owned));
                break;
              } else if ('refused' in takeover) {
                forceRefusedReason = takeover.refused;
                conflictingRunId = takeover.conflictingRunId;
                break;
              } else {
                if (takeover.inserted) {
                  takeover.inserted.metadata ||= takeover.inserted.metadataJson;
                  hook = HookSchema.parse(compact(takeover.inserted));
                }
                storedEventData = takeover.journaledEventData;
                eventId = takeover.journaled.eventId;
                value = { createdAt: takeover.journaled.createdAt };
                break;
              }
              if (attempt >= MAX_TAKEOVER_RESTARTS) {
                throw new WorkflowWorldError(
                  `Hook token "${eventData.token}" changed owner ${attempt + 1} times while being force-claimed; retry`,
                  { status: 503 }
                );
              }
              // Names runs, never the token: a token is the caller's
              // idempotency key and may carry user data.
              debugLog(
                '[world-postgres] hook force-claim: restarting takeover',
                {
                  runId: effectiveRunId,
                  hookId: data.correlationId,
                  reason: restart,
                  attempt: attempt + 1,
                }
              );
            }
          }
        } else if (!(await insertFreshHook())) {
          await answerLostClaim();
        }
        if (forceRefusedReason !== undefined) {
          // Cross-hook / cross-run conflict: a different
          // (runId, hookId) holds this token — or a forced creation the
          // takeover above declined. Create a hook_conflict event instead
          // of throwing 409. This lets the workflow continue and fail
          // gracefully when the hook is awaited.
          const conflictEventData = {
            token: eventData.token,
            conflictingRunId,
            ...(forceRefusedReason !== null && { forceRefusedReason }),
          };
          const conflictValue = await insertEventRow(drizzle, {
            runId: effectiveRunId,
            eventId: await getEventId(),
            correlationId: data.correlationId,
            eventType: 'hook_conflict',
            eventData: conflictEventData,
            specVersion: effectiveSpecVersion,
          });

          if (!conflictValue) {
            throw new EntityConflictError(
              `hook_conflict for run "${effectiveRunId}" could not be created`
            );
          }
          const conflictEventId = conflictValue.eventId;
          eventId = conflictEventId;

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
      }

      // Handle hook_disposed event: delete the hook entity and append the
      // disposal in ONE transaction.
      //
      // `DELETE ... RETURNING` ensures only one concurrent caller succeeds. If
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
          await markWakePending(tx, effectiveRunId);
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
          // earlier position into a later insert.
          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: await getEventId(tx),
            correlationId: disposedHookId,
            eventType: data.eventType,
            eventData: storedEventData,
            specVersion: effectiveSpecVersion,
          });
          if (!eventValue) {
            throw new EntityConflictError(
              `Event for hook "${disposedHookId}" could not be created`
            );
          }
          eventId = eventValue.eventId;
          return { createdAt: eventValue.createdAt };
        }, SLOT_INSERT_TRANSACTION);
      }

      // Handle hook_received event: append the event only if the run has
      // not reached a terminal state. hook_received has no branch in the
      // terminal-run guard above (it doesn't transition the run or create
      // an entity), so without this, the generic INSERT further below
      // could append a hook_received event after a concurrent
      // run_completed / run_failed / run_cancelled has already committed.
      // `FOR UPDATE` takes the run row lock inside this transaction: it
      // blocks until any in-flight terminal transition (whose own
      // conditional UPDATE takes the same row lock) commits, then
      // observes the post-commit status. That linearizes this insert
      // against the run's terminal transition the same way step_started's
      // guarded UPDATE linearizes against a concurrent terminal step
      // event.
      if (data.eventType === 'hook_received') {
        value = await drizzle.transaction(async (tx) => {
          const [runRow] = await tx
            .select({ status: Schema.runs.status })
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .for('update')
            .limit(1);
          if (!runRow) {
            throw new WorkflowRunNotFoundError(effectiveRunId);
          }
          if (isTerminalWorkflowRunStatus(runRow.status)) {
            throw new RunExpiredError(
              `Workflow run "${effectiveRunId}" is already in terminal state "${runRow.status}"`
            );
          }

          // Re-check the hook under its own row lock, for the ordering the
          // unlocked read near the top of `create` cannot settle. `FOR UPDATE`
          // blocks on the disposer's `DELETE`, which holds that lock until its
          // `hook_disposed` row is committed, then re-evaluates: either this
          // delivery got the lock first and its `hook_received` is ordered
          // BEFORE the disposal, or the disposer got it and the row is gone and
          // this delivery is refused. The one order that is unreachable is the
          // one that corrupts the run: a `hook_received` journaled behind its
          // hook's `hook_disposed`, which no replay can consume.
          //
          // Under READ COMMITTED (see SLOT_INSERT_TRANSACTION) a locked read of
          // a row deleted by the transaction it waited on returns no row rather
          // than raising, so the refusal needs no serialization-failure
          // handling. Reported as HookNotFoundError, matching the unlocked
          // check and the public resume contract for a hook that can no longer
          // receive.
          if (data.correlationId) {
            const [liveHook] = await tx
              .select({ hookId: Schema.hooks.hookId })
              .from(Schema.hooks)
              .where(eq(Schema.hooks.hookId, data.correlationId))
              .for('update')
              .limit(1);
            if (!liveHook) {
              // Gone. If THIS hook was taken over (`experimental_force`), the
              // delivery is a redirect, not a drop; see `forceClaimRefusal`.
              const refusal = await forceClaimRefusal(
                tx,
                effectiveRunId,
                data.correlationId,
                data.eventData
              );
              if (refusal) throw refusal;
              throw new HookNotFoundError(data.correlationId);
            }
          }
          await markWakePending(tx, effectiveRunId);

          // Allocate the position only after the row locks are acquired,
          // matching step_started's ordering guarantee: a writer blocked
          // on a lock must not carry an earlier position into a later
          // insert.
          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: await allocateEventId(tx, effectiveRunId),
            correlationId: data.correlationId,
            eventType: data.eventType,
            eventData: storedEventData,
            specVersion: effectiveSpecVersion,
          });

          if (!eventValue) {
            throw new EntityConflictError(
              `Event for hook "${data.correlationId}" could not be created`
            );
          }
          eventId = eventValue.eventId;
          return { createdAt: eventValue.createdAt };
        }, SLOT_INSERT_TRANSACTION);
      }

      // Rate limit calls: reserve the call's slot on its key and commit what
      // that decided IN PLACE of the request, in one transaction with the
      // event (the fenced write's, which holds the run's slots lock). A
      // refused or failed write reserves nothing.
      let rateCommittedType: RateCommit['eventType'] | undefined;
      if (
        data.eventType === 'rate_created' ||
        data.eventType === 'rate_acquired'
      ) {
        const correlationId = data.correlationId;
        const rateEventData = (data as { eventData: Record<string, unknown> })
          .eventData;
        const occurredAt =
          params?.occurredAt !== undefined &&
          !Number.isNaN(+new Date(params.occurredAt))
            ? new Date(params.occurredAt)
            : undefined;
        value = await drizzle.transaction(async (tx) => {
          // The run row's lock, as a terminal transition takes it, so a run
          // cancelled out of band in the meantime reserves nothing for a
          // late wake (a `rate_created` on a finished run is already
          // refused as a new entity, above).
          const [runRow] = await tx
            .select({
              status: Schema.runs.status,
              // The transaction's `now()`, the createdAt of an event it
              // inserts without an `occurredAt`.
              dbNow: sql<Date | string>`now()`,
            })
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .for('update')
            .limit(1);
          if (!runRow) throw new WorkflowRunNotFoundError(effectiveRunId);
          // The committed event's createdAt: an in-band write is stored at
          // its `occurredAt` (see `fencedInsertAttempt`), otherwise at the
          // transaction's `now()`.
          const createdAt = occurredAt ?? new Date(runRow.dbNow);
          if (isTerminalWorkflowRunStatus(runRow.status)) {
            throw new EntityConflictError(
              data.eventType === 'rate_acquired'
                ? `Cannot acquire a rate limit slot on run in terminal state "${runRow.status}"`
                : `Cannot create new entities on run in terminal state "${runRow.status}"`
            );
          }
          let committed: RateCommit;
          if (data.eventType === 'rate_created') {
            // One call is one rate_created request: a second for the same
            // id would reserve another slot for a call already decided.
            const [existing] = await tx
              .select({ eventId: events.eventId })
              .from(events)
              .where(
                and(
                  eq(events.runId, effectiveRunId),
                  eq(events.correlationId, correlationId)
                )
              )
              .limit(1);
            if (existing) {
              throw new EntityConflictError(
                `Rate limit call "${correlationId}" already exists`
              );
            }
            // The reserved `$` namespace, checked on the request only: a
            // call reserved again was checked when it was made.
            try {
              assertRateLimitKeyAllowed(
                rateEventData.key as string,
                rateEventData.allowReservedKey as boolean | undefined
              );
            } catch (error) {
              throw new WorkflowWorldError((error as Error).message, {
                status: 400,
              });
            }
            committed = await reserveRateSlot(
              tx,
              rateLimitScope,
              rateEventData as unknown as RateCallRequest,
              0,
              createdAt
            );
          } else {
            committed = await acquireRateSlot(
              tx,
              rateLimitScope,
              effectiveRunId,
              correlationId,
              rateEventData,
              createdAt
            );
          }
          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: await getEventId(tx),
            correlationId,
            eventType: committed.eventType,
            eventData: committed.eventData,
            specVersion: effectiveSpecVersion,
          });
          if (!eventValue) {
            throw new EntityConflictError(
              `${data.eventType} for run "${effectiveRunId}" could not be created`
            );
          }
          eventId = eventValue.eventId;
          storedEventData = committed.eventData;
          rateCommittedType = committed.eventType;
          return { createdAt: eventValue.createdAt };
        }, SLOT_INSERT_TRANSACTION);
      }

      // Lock calls: ask the key's lock for the call and commit what it
      // decided IN PLACE of the request, in one transaction with the event
      // (the fenced write's, which holds the run's slots lock), and under
      // the run row's lock, as the rate branch above. A refused write
      // changes no key, except a lock_acquired still queued, which commits
      // the key's housekeeping and no event (see `commitsBeforeRefusal`).
      let lockCommittedType: LockCommit['eventType'] | undefined;
      if (
        data.eventType === 'lock_created' ||
        data.eventType === 'lock_acquired' ||
        data.eventType === 'lock_released'
      ) {
        const correlationId = data.correlationId;
        const lockEventData = (data as { eventData: Record<string, unknown> })
          .eventData;
        const settled = await drizzle.transaction(async (tx) => {
          const [runRow] = await tx
            .select({
              status: Schema.runs.status,
              deploymentId: Schema.runs.deploymentId,
              workflowName: Schema.runs.workflowName,
            })
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .for('update')
            .limit(1);
          if (!runRow) throw new WorkflowRunNotFoundError(effectiveRunId);
          // A run that ended out of band in the meantime was reclaimed.
          if (isTerminalWorkflowRunStatus(runRow.status)) {
            throw new EntityConflictError(
              data.eventType === 'lock_created'
                ? `Cannot create new entities on run in terminal state "${runRow.status}"`
                : `Cannot write ${data.eventType} on run in terminal state "${runRow.status}"`
            );
          }
          // Where a handoff to this call wakes its run.
          const wake = {
            deploymentId: runRow.deploymentId,
            workflowName: runRow.workflowName,
          };
          let committed: LockCommit;
          try {
            if (data.eventType === 'lock_created') {
              // One call is one lock_created request, as for rate_created.
              const [existing] = await tx
                .select({ eventId: events.eventId })
                .from(events)
                .where(
                  and(
                    eq(events.runId, effectiveRunId),
                    eq(events.correlationId, correlationId)
                  )
                )
                .limit(1);
              if (existing) {
                throw new EntityConflictError(
                  `Lock call "${correlationId}" already exists`
                );
              }
              committed = await createLockCall(
                tx,
                rateLimitScope,
                effectiveRunId,
                correlationId,
                lockEventData,
                wake
              );
            } else if (data.eventType === 'lock_acquired') {
              committed = await acquireLockCall(
                tx,
                effectiveRunId,
                correlationId,
                lockEventData,
                wake
              );
            } else {
              committed = await releaseLockCall(
                tx,
                effectiveRunId,
                correlationId,
                lockEventData
              );
            }
          } catch (error) {
            // Returned, so this savepoint keeps the key's state; thrown
            // below (and again past the fence's transaction, which commits).
            if (commitsBeforeRefusal(error)) return { refusal: error };
            throw error;
          }
          const eventValue = await insertEventRow(tx, {
            runId: effectiveRunId,
            eventId: await getEventId(tx),
            correlationId,
            eventType: committed.eventType,
            eventData: committed.eventData,
            specVersion: effectiveSpecVersion,
          });
          if (!eventValue) {
            throw new EntityConflictError(
              `${data.eventType} for run "${effectiveRunId}" could not be created`
            );
          }
          eventId = eventValue.eventId;
          storedEventData = committed.eventData;
          lockCommittedType = committed.eventType;
          lockHandoffs = committed.handoffs;
          return { createdAt: eventValue.createdAt };
        }, SLOT_INSERT_TRANSACTION);
        if ('refusal' in settled) throw settled.refusal;
        value = settled;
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
          }, SLOT_INSERT_TRANSACTION);
        } catch (err) {
          throw asCorrelationConflict(err);
        }
      }

      // Handle wait_completed event: transition the wait to 'completed' and
      // write its event in ONE transaction. Committed separately, a process
      // that dies between the two leaves a completed wait with no
      // wait_completed: every later completion is refused as a duplicate,
      // while replay still sees an elapsed, uncompleted wait and schedules
      // another attempt, forever (#4210). The conditional UPDATE rejects
      // duplicate completions (same pattern as step_completed).
      if (data.eventType === 'wait_completed') {
        const waitId = `${effectiveRunId}-${data.correlationId}`;
        value = await drizzle.transaction(async (tx) => {
          await markWakePending(tx, effectiveRunId);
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
        }, SLOT_INSERT_TRANSACTION);
      }

      try {
        if (!value) {
          let inserted: Awaited<ReturnType<typeof insertEventRow>>;
          if (data.eventType === 'step_created') {
            const eventData = data.eventData;
            const created = await drizzle.transaction(async (tx) => {
              let [stepValue] = await tx
                .insert(Schema.steps)
                .values({
                  runId: effectiveRunId,
                  stepId: data.correlationId,
                  stepName: eventData.stepName,
                  input: eventData.input as SerializedContent,
                  status: 'pending',
                  attempt: 0,
                  specVersion: effectiveSpecVersion,
                })
                .onConflictDoNothing()
                .returning();
              if (!stepValue) {
                const [existingEvent] = await tx
                  .select({ eventId: Schema.events.eventId })
                  .from(Schema.events)
                  .where(
                    and(
                      eq(Schema.events.runId, effectiveRunId),
                      eq(Schema.events.correlationId, data.correlationId),
                      eq(Schema.events.eventType, 'step_created')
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
                      eq(Schema.steps.stepId, data.correlationId)
                    )
                  )
                  .limit(1);
                if (!stepValue) {
                  throw new EntityConflictError(
                    `step_created for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`
                  );
                }
              }

              const eventValue = await insertEventRow(tx, {
                runId: effectiveRunId,
                eventId: await getEventId(tx),
                correlationId: data.correlationId,
                eventType: data.eventType,
                eventData: storedEventData,
                specVersion: effectiveSpecVersion,
              });
              if (!eventValue) {
                throw new EntityConflictError(
                  `step_created for run "${effectiveRunId}" could not be created`
                );
              }
              return { eventValue, stepValue };
            }, SLOT_INSERT_TRANSACTION);

            step = deserializeStepError(compact(created.stepValue));
            inserted = created.eventValue;
          } else {
            inserted = await insertEventRow(drizzle, {
              runId: effectiveRunId,
              eventId: await getEventId(),
              correlationId: data.correlationId,
              eventType: data.eventType,
              eventData: storedEventData,
              specVersion: effectiveSpecVersion,
            });
          }
          if (inserted) {
            eventId = inserted.eventId;
            value = { createdAt: inserted.createdAt };
          }
        }
      } catch (err) {
        throw asCorrelationConflict(err);
      }
      if (!value || !eventId) {
        throw new EntityConflictError(
          `${data.eventType} for run "${effectiveRunId}" could not be created`
        );
      }
      const result = {
        ...data,
        ...value,
        runId: effectiveRunId,
        eventId,
        ...(storedEventData !== undefined
          ? { eventData: storedEventData }
          : {}),
        // What a rate write committed in place of the request.
        ...(rateCommittedType !== undefined
          ? { eventType: rateCommittedType }
          : {}),
        // What a lock write committed in place of the request.
        ...(lockCommittedType !== undefined
          ? { eventType: lockCommittedType }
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
      let eventPage: PaginatedResponse<Event> | undefined;
      // The skipped-slot report and the inline delta below share
      // `events`/`cursor`/`hasMore`, and the runtime sends both on the same
      // write. The delta wins: the skipped slots all sit above the cursor, so
      // it is a strict superset, and it is the only one of the two that
      // advances `cursor`. Running the report anyway would cost a query whose
      // result the delta overwrites.
      if (
        params?.eventCount !== undefined &&
        typeof params.sinceCursor !== 'string'
      ) {
        const report = await reportSkippedSlots(
          drizzle,
          effectiveRunId,
          parsed.eventId,
          params.eventCount,
          resolveData
        );
        if (report) {
          // Deliberately no cursor: the report is a lower bound on what this
          // write skipped over, not a page the caller has now read to the end
          // of, so it must not advance the caller's read position.
          eventPage = {
            data: report.events,
            cursor: null,
            hasMore: report.hasMore,
          };
        }
      }
      if (data.eventType === 'run_started' && run && !params?.skipPreload) {
        const eventRows = await drizzle
          .select()
          .from(Schema.events)
          .where(eq(Schema.events.runId, effectiveRunId))
          .orderBy(Schema.events.eventId);
        const data = (await parseStoredEvents(drizzle, eventRows)).map(
          (event) => stripEventDataRefs(event, resolveData)
        );
        eventPage = {
          data,
          cursor: data.at(-1)?.eventId ?? null,
          hasMore: false,
        };
      }

      // Inline delta: the caller told us the cursor of the log it holds, so
      // return the page `events.list({ cursor: sinceCursor, sortOrder: 'asc' })`
      // would return right now and save it the round-trip. Same query, same
      // page size, same cursor semantics as `list` below. Deliberately not
      // paginated to exhaustion, since the contract is
      // single-page-or-fall-back and the caller ignores a delta with
      // `hasMore: true`.
      if (typeof params?.sinceCursor === 'string') {
        const limit = 100;
        const deltaRows = await drizzle
          .select()
          .from(Schema.events)
          .where(
            and(
              eq(Schema.events.runId, effectiveRunId),
              gt(Schema.events.eventId, params.sinceCursor)
            )
          )
          .orderBy(Schema.events.eventId)
          .limit(limit + 1);
        const page = deltaRows.slice(0, limit);
        const data = (await parseStoredEvents(drizzle, page)).map((event) =>
          stripEventDataRefs(event, resolveData)
        );
        eventPage = {
          data,
          cursor: data.at(-1)?.eventId ?? null,
          hasMore: deltaRows.length > limit,
        };
      }

      // Wake `runs.waitForTerminalStatus` waiters. Every current-spec
      // run-terminal transition passes through here (run_completed /
      // run_failed / run_cancelled all update the row above), and the update
      // has committed by now, so a woken waiter re-reads a terminal run. The
      // early-return paths above are the idempotent ones: a run that was
      // *already* terminal, whose original transition announced itself. The
      // one terminal write that does NOT reach here is the legacy
      // (specVersion < 2) `run_cancelled` shortcut, which returns from
      // `handleLegacyEventPostgres` and notifies for itself.
      if (run && isTerminalWorkflowRunStatus(run.status)) {
        // Honor `$retention: 0` before the announcement, not after. The
        // terminal event row committed above is itself payload-bearing
        // (`run_completed` carries the output), so this is the first point
        // where a purge can cover the whole run; and going before the notify
        // means a waiter woken by it re-reads an already-expired run instead
        // of catching the output on its way out. `run` is only set on the
        // writer that won the conditional terminal UPDATE, so this fires once
        // per run rather than on every idempotent retry.
        //
        // A fenced write is still inside its transaction here, so it hands
        // both to its caller, which runs them after the commit (see
        // `DeferredTerminal`).
        if (options.deferTerminal) {
          options.deferTerminal({
            runId: effectiveRunId,
            attributes: run.attributes,
            purgedAt: now,
          });
        } else {
          await purgeRunUserDataIfZeroRetention(
            drizzle,
            effectiveRunId,
            run.attributes,
            now
          );
          await notifyRunTerminal(drizzle, effectiveRunId);
        }
      }

      const eventResult: EventResult = {
        event: stripEventDataRefs(parsed, resolveData),
        run,
        step,
        hook,
        wait,
        ...(stepCreatedLazily ? { stepCreated: true } : {}),
        ...(lockHandoffs.length > 0 ? { lockHandoffs } : {}),
      };

      if (!eventPage) return eventResult;

      return {
        ...eventResult,
        events: eventPage.data,
        cursor: eventPage.cursor,
        hasMore: eventPage.hasMore,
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

      const resolveData = params?.resolveData ?? 'all';
      return stripEventDataRefs(
        await parseStoredEvent(drizzle, value),
        resolveData
      );
    },
    async list(params: ListEventsParams): Promise<EventListResponse> {
      const limit = params.pagination?.limit ?? getMaxEventsPerRun();
      const sortOrder = params.pagination?.sortOrder ?? 'asc';
      const order =
        sortOrder === 'desc'
          ? { by: desc(events.eventId), compare: lt }
          : { by: events.eventId, compare: gt };
      const resolveData = params.resolveData ?? 'all';
      const data: Event[] = [];
      let cursor = params.pagination?.cursor;
      let hasMore = false;

      do {
        const pageLimit =
          params.pagination?.limit === undefined
            ? Math.min(500, limit - data.length)
            : limit;
        const rows = await drizzle
          .select()
          .from(events)
          .where(
            and(
              eq(events.runId, params.runId),
              map(cursor, (value) => order.compare(events.eventId, value))
            )
          )
          .orderBy(order.by)
          .limit(pageLimit + 1);
        const page = rows.slice(0, pageLimit);

        for (const event of await parseStoredEvents(drizzle, page)) {
          data.push(stripEventDataRefs(event, resolveData));
        }

        cursor = page.at(-1)?.eventId;
        hasMore = rows.length > pageLimit;
      } while (
        params.pagination?.limit === undefined &&
        hasMore &&
        data.length < limit
      );

      return {
        data,
        cursor: data.at(-1)?.eventId ?? null,
        hasMore,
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
            // A correlation id names a step or wait within its run, so an
            // unscoped query matches one event per run that allocated the same
            // id, and the cursor, an event id, cannot tell two such rows
            // apart. Scoped, `(run_id, id)` is the primary key, so it can.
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
        data: (await parseStoredEvents(drizzle, values)).map((event) =>
          stripEventDataRefs(event, resolveData)
        ),
        cursor: values.at(-1)?.eventId ?? null,
        hasMore: all.length > limit,
      };
    },
  };
}

export function createHooksStorage(
  drizzle: Drizzle,
  options: { preparedStatements?: boolean } = {}
): Storage['hooks'] {
  const { hooks, runs } = Schema;
  const usePrepared = options.preparedStatements !== false;
  const ownerRunIsTerminal = drizzle
    .select({ runId: runs.runId })
    .from(runs)
    .where(
      and(
        eq(runs.runId, hooks.runId),
        inArray(runs.status, TERMINAL_WORKFLOW_RUN_STATUSES)
      )
    );
  const available = or(
    gt(hooks.tokenRetentionUntil, sql`now()`),
    notExists(ownerRunIsTerminal)
  );
  const getByToken = usePrepared
    ? drizzle
        .select()
        .from(hooks)
        .where(and(eq(hooks.token, sql.placeholder('token')), available))
        .limit(1)
        .prepare('workflow_hooks_get_by_token')
    : {
        execute: ({ token }: { token: string }) =>
          drizzle
            .select()
            .from(hooks)
            .where(and(eq(hooks.token, token), available))
            .limit(1),
      };

  return {
    async get(hookId, params) {
      const [value] = await drizzle
        .select()
        .from(hooks)
        .where(and(eq(hooks.hookId, hookId), available))
        .limit(1);
      if (!value) {
        throw new HookNotFoundError(hookId);
      }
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
            available,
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
      const [value] = await drizzle
        .select()
        .from(steps)
        .where(and(eq(steps.runId, runId), eq(steps.stepId, stepId)))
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
    const {
      input: _,
      output: __,
      dynamicWorkflowCode: _dynamicWorkflowCode,
      ...rest
    } = run;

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
