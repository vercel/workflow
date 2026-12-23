/**
 * `experimental_lock()` on the Postgres World: each key's `LockKeyState` (its
 * open calls and counters) is a row of `workflow_lock_keys`, decided under that row's lock in the lock
 * write's transaction (the fenced write's, which holds the run's slots lock
 * and then its run row lock), and persisted before that transaction commits
 * with the event it decided. The decisions are `@workflow/world`'s
 * (`decideLockAcquire`, `decideLockRelease`, `decideLockClose`), the same as
 * world-local's. A call that ends leaves the key's row: how it ended is kept
 * on the call's own `workflow_lock_calls` row, so the key's row stays the
 * size of its holders and queue, not of its history.
 *
 * Locks are taken in one order everywhere: the run's own rows first, then key
 * rows, several of them (a reclaim) in key order. Two writes on one key
 * serialize on its row, and no two writes can wait on each other's keys.
 */

import {
  EntityConflictError,
  LOCK_REFUSAL_CODES,
  TooEarlyError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  decideLockAcquire,
  decideLockClose,
  decideLockRelease,
  type Event,
  emptyLockKeyState,
  type LockCallState,
  type LockClosedCall,
  type LockDecision,
  type LockHandoff,
  type LockKeyState,
  type LockWake,
  lockEntryId,
  lockPriorityField,
  lockStateEventData,
  slotToEventId,
  validateLockCall,
} from '@workflow/world';
import { and, asc, eq, gt } from 'drizzle-orm';
import { type DrizzleHandle, Schema } from './drizzle/index.js';
import { parseStoredEvent } from './stored-event.js';

/** What every lock event repeats from its call. */
interface LockCall {
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  /** The call's head start in its key's queue, in seconds. Absent is 0. */
  priority?: number;
}

/** The event committed in place of a lock write, and the slots it handed on. */
export interface LockCommit {
  eventType: 'lock_created' | 'lock_acquired' | 'lock_released' | 'lock_failed';
  eventData: Record<string, unknown>;
  handoffs: LockHandoff[];
}

/**
 * A refusal whose write still has key state to commit: a `lock_acquired`
 * still queued commits no event, but its housekeeping (a lease run out, a
 * slot handed to the next waiter) and its new `retryAt` are kept. The caller
 * commits its transaction and only then throws it (see `createFenced` in
 * storage.ts). A marker on the error, not a module-level set: a bundled
 * process can hold several copies of this module.
 */
const COMMITS_BEFORE_REFUSAL = Symbol.for(
  '@workflow/world-postgres/commits-before-refusal'
);

/** Whether `error` is a refusal whose transaction must commit first. */
export function commitsBeforeRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as Record<symbol, unknown>)[COMMITS_BEFORE_REFUSAL] === true
  );
}

function lockRefusal(message: string, code: string): WorkflowWorldError {
  return new WorkflowWorldError(message, { status: 422, code });
}

/**
 * The key's state, under its row's lock. The row is inserted (empty) if
 * missing, then locked `FOR UPDATE` before it is read: two transactions
 * inserting a new key serialize on its primary key, and every write of a key
 * reads, under the lock, the state the last one committed.
 */
async function lockKeyRow(
  db: DrizzleHandle,
  scope: string,
  key: string
): Promise<LockKeyState> {
  await db
    .insert(Schema.lockKeys)
    .values({ scope, key, state: emptyLockKeyState() })
    .onConflictDoNothing();
  const [row] = await db
    .select({ state: Schema.lockKeys.state })
    .from(Schema.lockKeys)
    .where(and(eq(Schema.lockKeys.scope, scope), eq(Schema.lockKeys.key, key)))
    .for('update')
    .limit(1);
  return row?.state ?? emptyLockKeyState();
}

/**
 * Persists a decision on a key, under the key row's lock: its state, and how
 * each call it ended did, on that call's row. Every call row this writes is
 * on this key, so its writers all hold the key's row lock first and never
 * wait on each other's call rows. `skipRunId`: a run whose call rows are
 * about to go (its reclaim).
 */
async function saveDecision(
  db: DrizzleHandle,
  scope: string,
  key: string,
  decision: LockDecision<unknown>,
  skipRunId?: string
): Promise<void> {
  await db
    .update(Schema.lockKeys)
    .set({ state: decision.state })
    .where(and(eq(Schema.lockKeys.scope, scope), eq(Schema.lockKeys.key, key)));
  for (const closed of decision.closed) {
    if (closed.runId === skipRunId) continue;
    await db
      .update(Schema.lockCalls)
      .set({
        closedReason: closed.reason,
        fencingToken: closed.fencingToken ?? null,
        closedAtMs: closed.closedAtMs,
      })
      .where(
        and(
          eq(Schema.lockCalls.runId, closed.runId),
          eq(Schema.lockCalls.correlationId, closed.correlationId)
        )
      );
  }
}

/** A call of the run, as its `lock_created` recorded it. */
interface LockCallRecord {
  scope: string;
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  /** Absent is 0. */
  priority?: number;
  /** How the call ended, once it did. */
  closed?: LockClosedCall;
}

/**
 * How a call ended, read under its key's lock (after `lockKeyRow`). A write
 * that held the lock may have closed the call (a lease running out in its
 * housekeeping, say) while this one waited for it, and committed that to the
 * call's row: read before the lock, the call would be in neither the key's
 * state nor its own row, and a release of it would be refused. Each
 * statement of a read committed transaction sees what committed before it.
 */
async function closedUnderKeyLock(
  db: DrizzleHandle,
  runId: string,
  correlationId: string
): Promise<LockClosedCall | undefined> {
  return (await lockCallRow(db, runId, correlationId))?.closed;
}

/** The call of the run, as its `lock_created` recorded it. */
async function lockCallRow(
  db: DrizzleHandle,
  runId: string,
  correlationId: string
): Promise<LockCallRecord | undefined> {
  const [row] = await db
    .select()
    .from(Schema.lockCalls)
    .where(
      and(
        eq(Schema.lockCalls.runId, runId),
        eq(Schema.lockCalls.correlationId, correlationId)
      )
    )
    .limit(1);
  if (!row) return undefined;
  return {
    scope: row.scope,
    key: row.key,
    concurrency: row.concurrency,
    leaseTtlMs: row.leaseTtlMs,
    ...lockPriorityField(row.priority ?? undefined),
    ...(row.closedReason !== null && {
      closed: {
        runId,
        correlationId,
        reason: row.closedReason,
        ...(row.fencingToken !== null && { fencingToken: row.fencingToken }),
        closedAtMs: row.closedAtMs ?? 0,
      },
    }),
  };
}

function toLockCall(data: Record<string, unknown>): LockCall {
  const call = {
    key: data.key as string,
    concurrency: data.concurrency as number,
    leaseTtlMs: data.leaseTtlMs as number,
  };
  try {
    // The reserved-key opt-in is checked on the request only: it is not part
    // of the call, so it never reaches the committed event.
    validateLockCall({
      ...call,
      allowReservedKey: data.allowReservedKey === true,
      priority: data.priority,
    });
  } catch (error) {
    throw new WorkflowWorldError((error as Error).message, { status: 400 });
  }
  // Absent is 0, and 0 is never kept or echoed.
  return { ...call, ...lockPriorityField(data.priority as number | undefined) };
}

/**
 * Decides a new call (its `lock_created`) and returns what to commit in its
 * place: `lock_acquired` (held now), `lock_created` with `retryAt` (queued)
 * or `lock_failed` (the waitlist is full, or the call already ended). Records
 * which key the call is on, so the run's end reclaims it. The caller has
 * refused a second `lock_created` of the call already.
 */
export async function createLockCall(
  db: DrizzleHandle,
  scope: string,
  runId: string,
  correlationId: string,
  eventData: Record<string, unknown>,
  wake: LockWake
): Promise<LockCommit> {
  const call = toLockCall(eventData);
  // Before the key's lock, like every other row of the run.
  const recorded = await lockCallRow(db, runId, correlationId);
  if (recorded && (recorded.key !== call.key || recorded.scope !== scope)) {
    throw lockRefusal(
      `Lock call "${correlationId}" was made on another key`,
      LOCK_REFUSAL_CODES.REQUEST_MISMATCH
    );
  }
  // A repeat must ask for what the call asked for.
  for (const field of ['concurrency', 'leaseTtlMs'] as const) {
    if (recorded && recorded[field] !== call[field]) {
      throw lockRefusal(
        `Lock call "${correlationId}" was made with another ${field}`,
        LOCK_REFUSAL_CODES.REQUEST_MISMATCH
      );
    }
  }
  if (recorded && (recorded.priority ?? 0) !== (call.priority ?? 0)) {
    throw lockRefusal(
      `Lock call "${correlationId}" was made with another priority`,
      LOCK_REFUSAL_CODES.REQUEST_MISMATCH
    );
  }
  if (!recorded) {
    await db
      .insert(Schema.lockCalls)
      .values({
        runId,
        correlationId,
        scope,
        key: call.key,
        concurrency: call.concurrency,
        leaseTtlMs: call.leaseTtlMs,
        // NULL for 0: recorded exactly as a call before priorities.
        priority: call.priority ?? null,
      })
      .onConflictDoNothing();
  }
  const state = await lockKeyRow(db, scope, call.key);
  const closed = recorded
    ? await closedUnderKeyLock(db, runId, correlationId)
    : undefined;
  const decision = decideLockAcquire(
    state,
    {
      runId,
      correlationId,
      ...call,
      wake,
      ...(closed && { closed }),
    },
    // The World's clock, read under the lock.
    Date.now()
  );
  await saveDecision(db, scope, call.key, decision);
  const { eventType, eventData: committed } = lockStateEventData(
    call,
    decision.result
  );
  return {
    eventType,
    eventData: {
      ...committed,
      ...(eventType === 'lock_created' &&
        typeof eventData.creatorMessageId === 'string' && {
          creatorMessageId: eventData.creatorMessageId,
        }),
    },
    handoffs: decision.handoffs,
  };
}

/**
 * Checks a `lock_acquired` against the `lock_created` its `createdSlot`
 * names, asks the key again for the call, and returns what to commit:
 * `lock_acquired` once it holds, `lock_failed` if its entry ended. Still
 * queued, it persists the key's state and throws a `TooEarlyError` its
 * caller throws only once the transaction committed (see
 * {@link commitsBeforeRefusal}).
 */
export async function acquireLockCall(
  db: DrizzleHandle,
  runId: string,
  correlationId: string,
  eventData: Record<string, unknown>,
  wake: LockWake
): Promise<LockCommit> {
  const recorded = await lockCallRow(db, runId, correlationId);
  if (!recorded) {
    throw lockRefusal(
      `Lock call "${correlationId}" has no lock_created in run "${runId}"`,
      LOCK_REFUSAL_CODES.CALL_UNKNOWN
    );
  }
  const createdSlot = eventData.createdSlot;
  let created: Event | undefined;
  if (
    typeof createdSlot === 'number' &&
    Number.isSafeInteger(createdSlot) &&
    createdSlot >= 1
  ) {
    const [row] = await db
      .select()
      .from(Schema.events)
      .where(
        and(
          eq(Schema.events.runId, runId),
          eq(Schema.events.eventId, slotToEventId(createdSlot))
        )
      )
      .limit(1);
    if (row) created = await parseStoredEvent(db, row);
  }
  if (
    created?.eventType !== 'lock_created' ||
    created.correlationId !== correlationId
  ) {
    throw lockRefusal(
      `Slot ${String(createdSlot)} does not hold the lock_created of ${correlationId}`,
      LOCK_REFUSAL_CODES.ACQUIRED_WITHOUT_CREATED
    );
  }
  const createdEventId = slotToEventId(createdSlot as number);
  // Settled: anything of the call's after its lock_created in the log.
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
    throw new EntityConflictError(`${correlationId} was already acquired`, {
      code: 'lock-already-acquired',
    });
  }
  const call: LockCall = {
    key: created.eventData.key,
    concurrency: created.eventData.concurrency,
    leaseTtlMs: created.eventData.leaseTtlMs,
    ...lockPriorityField(created.eventData.priority),
  };
  // The request may repeat the call; it must be the call it names.
  for (const field of ['key', 'concurrency', 'leaseTtlMs'] as const) {
    if (eventData[field] !== undefined && eventData[field] !== call[field]) {
      throw lockRefusal(
        `lock_acquired of ${correlationId} asks for another ${field} than its lock_created`,
        LOCK_REFUSAL_CODES.REQUEST_MISMATCH
      );
    }
  }
  if (
    eventData.priority !== undefined &&
    eventData.priority !== (call.priority ?? 0)
  ) {
    throw lockRefusal(
      `lock_acquired of ${correlationId} asks for another priority than its lock_created`,
      LOCK_REFUSAL_CODES.REQUEST_MISMATCH
    );
  }
  const state = await lockKeyRow(db, recorded.scope, call.key);
  const closed = await closedUnderKeyLock(db, runId, correlationId);
  const nowMs = Date.now();
  const decision = decideLockAcquire(
    state,
    {
      runId,
      correlationId,
      ...call,
      wake,
      ...(closed && { closed }),
    },
    nowMs
  );
  await saveDecision(db, recorded.scope, call.key, decision);
  const result: LockCallState = decision.result;
  if (result.status === 'queued') {
    const error = new TooEarlyError(
      `Lock call ${correlationId} is still waiting for a slot on its key`,
      {
        retryAfter: Math.max(1, Math.ceil((result.retryAtMs - nowMs) / 1000)),
        retryAt: new Date(result.retryAtMs),
        lockHandoffs: decision.handoffs,
      }
    );
    Object.defineProperty(error, COMMITS_BEFORE_REFUSAL, { value: true });
    throw error;
  }
  const { eventType, eventData: committed } = lockStateEventData(call, result);
  return {
    eventType,
    eventData: { createdSlot, ...committed },
    handoffs: decision.handoffs,
  };
}

/**
 * Gives a held slot back by fencing token and returns the `lock_released`
 * to commit (`released`, `leaseExpired`). A token the call never held is
 * refused, committing nothing.
 */
export async function releaseLockCall(
  db: DrizzleHandle,
  runId: string,
  correlationId: string,
  eventData: Record<string, unknown>
): Promise<LockCommit> {
  const fencingToken = eventData.fencingToken;
  if (
    typeof fencingToken !== 'number' ||
    !Number.isSafeInteger(fencingToken) ||
    fencingToken < 1
  ) {
    throw new WorkflowWorldError(
      'lock_released requires eventData.fencingToken as a positive integer',
      { status: 400 }
    );
  }
  const recorded = await lockCallRow(db, runId, correlationId);
  if (!recorded) {
    throw lockRefusal(
      `Lock call "${correlationId}" has no lock_created in run "${runId}"`,
      LOCK_REFUSAL_CODES.CALL_UNKNOWN
    );
  }
  const state = await lockKeyRow(db, recorded.scope, recorded.key);
  const closed = await closedUnderKeyLock(db, runId, correlationId);
  const decision = decideLockRelease(
    state,
    {
      runId,
      correlationId,
      ...(closed && { closed }),
    },
    fencingToken,
    Date.now()
  );
  if ('notHeld' in decision.result) {
    throw lockRefusal(
      `Lock call ${correlationId} does not hold fencing token ${fencingToken}`,
      LOCK_REFUSAL_CODES.NOT_HELD
    );
  }
  await saveDecision(db, recorded.scope, recorded.key, decision);
  return {
    eventType: 'lock_released',
    eventData: {
      fencingToken,
      released: decision.result.released,
      leaseExpired: decision.result.leaseExpired,
    },
    handoffs: decision.handoffs,
  };
}

/**
 * Closes every lock call of a run that ended (`reclaimed`), freeing its
 * slots and its places in queues, and forgets which keys they were on.
 * Called in the run's terminal transaction, after its run row is locked, and
 * by a purge. Returns the slots handed to other runs' waiters.
 */
export async function reclaimRunLocks(
  db: DrizzleHandle,
  runId: string
): Promise<LockHandoff[]> {
  const calls = await db
    .select({
      correlationId: Schema.lockCalls.correlationId,
      scope: Schema.lockCalls.scope,
      key: Schema.lockCalls.key,
      closedReason: Schema.lockCalls.closedReason,
    })
    .from(Schema.lockCalls)
    .where(eq(Schema.lockCalls.runId, runId))
    // Key order, so two reclaims never wait on each other's keys.
    .orderBy(
      asc(Schema.lockCalls.scope),
      asc(Schema.lockCalls.key),
      asc(Schema.lockCalls.correlationId)
    );
  if (calls.length === 0) return [];
  // Grouped by key, in key order (a Map keeps insertion order).
  const byKey = new Map<string, typeof calls>();
  for (const call of calls) {
    const id = JSON.stringify([call.scope, call.key]);
    byKey.set(id, [...(byKey.get(id) ?? []), call]);
  }
  const handoffs: LockHandoff[] = [];
  for (const keyCalls of byKey.values()) {
    const { scope, key } = keyCalls[0] as (typeof calls)[number];
    let state = await lockKeyRow(db, scope, key);
    const nowMs = Date.now();
    const made: LockHandoff[] = [];
    const closed: LockClosedCall[] = [];
    for (const { correlationId, closedReason } of keyCalls) {
      const decision = decideLockClose(
        state,
        {
          runId,
          correlationId,
          // Ended already: only that it did matters here.
          ...(closedReason !== null && {
            closed: {
              runId,
              correlationId,
              reason: closedReason,
              closedAtMs: 0,
            },
          }),
        },
        'reclaimed',
        nowMs
      );
      state = decision.state;
      made.push(...decision.handoffs);
      closed.push(...decision.closed);
    }
    // This run's call rows go below; other runs' calls the housekeeping
    // ended are kept on theirs.
    await saveDecision(
      db,
      scope,
      key,
      { state, result: undefined, handoffs: made, closed },
      runId
    );
    // Only the grants still standing: closing one call of the run can hand
    // a slot to another of its calls that the next close then ends.
    handoffs.push(
      ...made.filter((handoff) => {
        const entry =
          state.entries[lockEntryId(handoff.runId, handoff.correlationId)];
        return (
          entry?.status === 'granted' &&
          entry.fencingToken === handoff.fencingToken
        );
      })
    );
  }
  await db.delete(Schema.lockCalls).where(eq(Schema.lockCalls.runId, runId));
  return handoffs;
}
