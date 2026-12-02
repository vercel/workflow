/**
 * `experimental_lock()`: what a call may ask for, and the decisions a World
 * makes for it.
 *
 * A lock key admits at most N calls at once, shared by every run of the
 * project and environment. Each call asks for its own N (`concurrency`) and is
 * admitted against it. A call that cannot hold a slot at once waits in the
 * key's queue, first come first served, until a slot is handed to it.
 *
 * A World that declares `WorldCapabilities.locks` keeps each key's holders
 * and queue, and commits what it decided for a call in place of the request
 * (see the lock events in `events.ts`). The Vercel World's backend does this
 * on a sharded store of its own; this module is the same decisions on one
 * key's whole state, for Worlds that keep their own, such as `world-local` and
 * `world-postgres`. Each function takes the key's state, returns the new
 * state, and never mutates its argument; a World persists the result
 * atomically (one transaction, or one lock on the key).
 *
 * Every write on a key first does its housekeeping:
 *
 * 1. close holders whose lease ran out;
 * 2. send a grant nobody claimed back to the end of the queue, once the
 *    grace ({@link LOCK_GRANT_GRACE_MS}) has run out and its waiter has also
 *    missed the retry time it was given, so a waiter whose wake was lost
 *    still finds its slot at its backstop;
 * 3. hand free slots to the queue's heads, in order, while the head fits
 *    under its own `concurrency`.
 *
 * Every slot handed to a waiter is a handoff ({@link LockHandoff}): the
 * World returns them with the write that made them, and the runtime wakes the
 * waiters' runs.
 */

/** The longest key a call may use, in UTF-8 bytes. */
export const MAX_LOCK_KEY_BYTES = 512;

/**
 * The most calls a key may admit at once, as the Vercel World's backend
 * allows: 16 of its 64-slot shards. It may be raised later.
 */
export const MAX_LOCK_CONCURRENCY = 1_024;

/** Lease bounds and default. */
export const MIN_LOCK_LEASE_MS = 60_000;
export const MAX_LOCK_LEASE_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_LOCK_LEASE_MS = 60 * 60_000;

/** The most calls that may wait on one key at once. */
export const MAX_LOCK_WAITERS = 100_000;

/** How long a waiter handed a slot has to claim it before it moves on. */
export const LOCK_GRANT_GRACE_MS = 60_000;

/**
 * The backstop of a waiter near the head of the queue: a little over the
 * grace, so a waiter whose wake was lost comes for its grant before the grace
 * can send it back.
 */
export const LOCK_NEAR_HEAD_BACKSTOP_MS = 65_000;

/** How long past its retry time a waiter's grant is still kept for it. */
export const LOCK_RETRY_SLACK_MS = 5_000;

/**
 * The backstop of a waiter further back: 5 minutes, plus 5 minutes for every
 * {@link LOCK_BACKSTOP_SPREAD} places from the head, up to an hour. A waiter
 * far back cannot be served before the ones ahead of it.
 */
export const LOCK_BACKSTOP_MS = 5 * 60_000;
export const LOCK_BACKSTOP_SPREAD = 1_000;
export const LOCK_MAX_BACKSTOP_MS = 60 * 60_000;

/** How long a closed entry is kept, so a retry of its call finds it. */
export const LOCK_CLOSED_ENTRY_KEEP_MS = 7 * 24 * 60 * 60_000;

/** Throws a `RangeError` unless the call is one a World accepts. */
export function validateLockCall(call: {
  key: string;
  concurrency: number;
  leaseTtlMs: number;
}): void {
  if (typeof call.key !== 'string' || call.key.length === 0) {
    throw new RangeError('lock key must be a non-empty string');
  }
  const keyBytes = new TextEncoder().encode(call.key).length;
  if (keyBytes > MAX_LOCK_KEY_BYTES) {
    throw new RangeError(
      `lock key is ${keyBytes} bytes, over the limit of ${MAX_LOCK_KEY_BYTES}`
    );
  }
  if (
    !Number.isSafeInteger(call.concurrency) ||
    call.concurrency < 1 ||
    call.concurrency > MAX_LOCK_CONCURRENCY
  ) {
    throw new RangeError(
      `lock concurrency must be a whole number from 1 to ${MAX_LOCK_CONCURRENCY}, got ${JSON.stringify(call.concurrency)}`
    );
  }
  if (
    !Number.isSafeInteger(call.leaseTtlMs) ||
    call.leaseTtlMs < MIN_LOCK_LEASE_MS ||
    call.leaseTtlMs > MAX_LOCK_LEASE_MS
  ) {
    throw new RangeError(
      `lock lease must be from 1 minute to 7 days, got ${JSON.stringify(call.leaseTtlMs)} ms`
    );
  }
}

/** Where to wake a waiter's run: its deployment and workflow. */
export interface LockWake {
  deploymentId?: string;
  workflowName?: string;
}

/**
 * A slot a write handed to another call. The World returns these with the
 * write (`EventResult.lockHandoffs`), and the runtime wakes each one's run so
 * it claims the slot at once rather than at its backstop.
 */
export interface LockHandoff extends LockWake {
  runId: string;
  correlationId: string;
  /** The grant's token: the one the waiter's claim then holds. */
  fencingToken: number;
}

export type LockEntryStatus = 'queued' | 'granted' | 'held' | 'closed';
export type LockClosedReason =
  | 'released'
  | 'expired'
  | 'reclaimed'
  | 'withdrawn';

/** One call on a key. */
export interface LockEntry {
  runId: string;
  correlationId: string;
  status: LockEntryStatus;
  concurrency: number;
  leaseTtlMs: number;
  wake: LockWake;
  /** Place in the queue while queued: lower goes first. */
  seq?: number;
  fencingToken?: number;
  grantedAtMs?: number;
  heldAtMs?: number;
  leaseExpiresAtMs?: number;
  /** When a waiting call was last told to come back. */
  retryAtMs?: number;
  closedReason?: LockClosedReason;
  closedAtMs?: number;
}

/** A key's whole state, as a World stores it. */
export interface LockKeyState {
  /** The last fencing token handed out on the key. */
  lastToken: number;
  /** The last place handed out in the queue. */
  lastSeq: number;
  /** Every call on the key, by {@link lockEntryId}. */
  entries: Record<string, LockEntry>;
}

export function emptyLockKeyState(): LockKeyState {
  return { lastToken: 0, lastSeq: 0, entries: {} };
}

export function lockEntryId(runId: string, correlationId: string): string {
  return `${runId}#${correlationId}`;
}

/** What a call learns about itself from a write. */
export type LockCallState =
  | {
      status: 'held';
      fencingToken: number;
      heldAtMs: number;
      leaseExpiresAtMs: number;
    }
  | { status: 'queued'; retryAtMs: number }
  | { status: 'waitlist_full' }
  | { status: 'closed'; reason: LockClosedReason };

export interface LockDecision<R> {
  state: LockKeyState;
  result: R;
  handoffs: LockHandoff[];
}

/** The working copy one write decides on. */
class Draft {
  readonly state: LockKeyState;
  readonly handoffs: LockHandoff[] = [];

  constructor(
    state: LockKeyState,
    readonly nowMs: number
  ) {
    this.state = {
      lastToken: state.lastToken,
      lastSeq: state.lastSeq,
      entries: Object.fromEntries(
        Object.entries(state.entries).map(([id, e]) => [
          id,
          { ...e, wake: { ...e.wake } },
        ])
      ),
    };
  }

  get entries(): LockEntry[] {
    return Object.values(this.state.entries);
  }

  get used(): number {
    return this.entries.filter(
      (e) => e.status === 'held' || e.status === 'granted'
    ).length;
  }

  /** The waiters, first first. */
  get queue(): LockEntry[] {
    return this.entries
      .filter((e) => e.status === 'queued')
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }

  close(entry: LockEntry, reason: LockClosedReason): void {
    entry.status = 'closed';
    entry.closedReason = reason;
    entry.closedAtMs = this.nowMs;
    delete entry.seq;
  }

  grant(entry: LockEntry): void {
    this.state.lastToken += 1;
    entry.status = 'granted';
    entry.fencingToken = this.state.lastToken;
    entry.grantedAtMs = this.nowMs;
    delete entry.seq;
    this.handoffs.push({
      runId: entry.runId,
      correlationId: entry.correlationId,
      fencingToken: entry.fencingToken,
      ...entry.wake,
    });
  }

  hold(entry: LockEntry): void {
    entry.status = 'held';
    entry.heldAtMs = this.nowMs;
    entry.leaseExpiresAtMs = this.nowMs + entry.leaseTtlMs;
    delete entry.grantedAtMs;
    delete entry.retryAtMs;
    // Claiming its own grant is not a handoff to anyone.
    const i = this.handoffs.findIndex(
      (h) =>
        lockEntryId(h.runId, h.correlationId) ===
        lockEntryId(entry.runId, entry.correlationId)
    );
    if (i !== -1) this.handoffs.splice(i, 1);
  }

  enqueue(entry: LockEntry): void {
    this.state.lastSeq += 1;
    entry.status = 'queued';
    entry.seq = this.state.lastSeq;
    delete entry.fencingToken;
    delete entry.grantedAtMs;
  }
}

/** Whether an unclaimed grant may go back to the queue. */
export function lockGraceRanOut(entry: LockEntry, nowMs: number): boolean {
  const grantedAt = entry.grantedAtMs ?? nowMs;
  if (grantedAt + LOCK_GRANT_GRACE_MS > nowMs) return false;
  const comesBy = Math.min(
    entry.retryAtMs ?? Number.POSITIVE_INFINITY,
    grantedAt + LOCK_NEAR_HEAD_BACKSTOP_MS
  );
  return comesBy + LOCK_RETRY_SLACK_MS <= nowMs;
}

function housekeep(draft: Draft, claimingId?: string): void {
  for (const entry of draft.entries) {
    if (
      entry.status === 'held' &&
      (entry.leaseExpiresAtMs ?? Number.POSITIVE_INFINITY) <= draft.nowMs
    ) {
      draft.close(entry, 'expired');
    }
    // Closed entries are kept only as long as a retry of their call needs.
    if (
      entry.status === 'closed' &&
      (entry.closedAtMs ?? draft.nowMs) + LOCK_CLOSED_ENTRY_KEEP_MS <=
        draft.nowMs
    ) {
      delete draft.state.entries[lockEntryId(entry.runId, entry.correlationId)];
    }
  }
  if (draft.queue.length > 0) {
    for (const entry of draft.entries) {
      if (
        entry.status === 'granted' &&
        lockEntryId(entry.runId, entry.correlationId) !== claimingId &&
        lockGraceRanOut(entry, draft.nowMs)
      ) {
        draft.enqueue(entry);
      }
    }
  }
  // Hand free slots to the heads in order; the first head that does not fit
  // under its own limit stops the line.
  for (const head of draft.queue) {
    if (draft.used >= head.concurrency) break;
    draft.grant(head);
  }
}

/** The backstop of a waiter `position` places behind the head. */
export function lockBackstopMs(position: number, concurrency: number): number {
  if (position < 2 * Math.max(1, concurrency))
    return LOCK_NEAR_HEAD_BACKSTOP_MS;
  return Math.min(
    LOCK_MAX_BACKSTOP_MS,
    LOCK_BACKSTOP_MS *
      (1 + Math.floor(Math.max(0, position) / LOCK_BACKSTOP_SPREAD))
  );
}

function retryAt(draft: Draft, entry: LockEntry): number {
  const position = draft.queue.findIndex(
    (e) => e.correlationId === entry.correlationId && e.runId === entry.runId
  );
  const backstop =
    draft.nowMs + lockBackstopMs(Math.max(0, position), entry.concurrency);
  // Near the front, a lease that runs out sooner could free a slot for it.
  if (position >= 0 && position < entry.concurrency) {
    const nextExpiry = Math.min(
      ...draft.entries
        .filter((e) => e.status === 'held')
        .map((e) => e.leaseExpiresAtMs ?? Number.POSITIVE_INFINITY)
    );
    if (Number.isFinite(nextExpiry)) {
      return Math.min(backstop, Math.max(draft.nowMs, nextExpiry) + 1_000);
    }
  }
  return backstop;
}

function stateOf(draft: Draft, entry: LockEntry): LockCallState {
  switch (entry.status) {
    case 'held':
      return {
        status: 'held',
        fencingToken: entry.fencingToken!,
        heldAtMs: entry.heldAtMs!,
        leaseExpiresAtMs: entry.leaseExpiresAtMs!,
      };
    case 'queued': {
      const at = retryAt(draft, entry);
      entry.retryAtMs = at;
      return { status: 'queued', retryAtMs: at };
    }
    case 'closed':
      return { status: 'closed', reason: entry.closedReason ?? 'released' };
    case 'granted':
      throw new Error('unreachable: a granted entry is claimed first');
  }
}

/**
 * A call asking for a slot: a new call (its `lock_created`) or one asking
 * again after a wake (its `lock_acquired`). A call that already has an entry
 * claims its grant, keeps waiting, or learns how it ended; a new one holds a
 * slot at once, waits, or is refused with a full waitlist.
 */
export function decideLockAcquire(
  state: LockKeyState,
  request: {
    runId: string;
    correlationId: string;
    concurrency: number;
    leaseTtlMs: number;
    wake: LockWake;
  },
  nowMs: number
): LockDecision<LockCallState> {
  const draft = new Draft(state, nowMs);
  const id = lockEntryId(request.runId, request.correlationId);
  const own = draft.state.entries[id];
  // Never answer held on its own lease that ran out.
  if (
    own?.status === 'held' &&
    (own.leaseExpiresAtMs ?? Number.POSITIVE_INFINITY) <= nowMs
  ) {
    draft.close(own, 'expired');
  }
  housekeep(draft, id);
  if (own) {
    if (own.status === 'granted') draft.hold(own);
    return {
      state: draft.state,
      result: stateOf(draft, own),
      handoffs: draft.handoffs,
    };
  }
  const entry: LockEntry = {
    runId: request.runId,
    correlationId: request.correlationId,
    status: 'queued',
    concurrency: request.concurrency,
    leaseTtlMs: request.leaseTtlMs,
    wake: { ...request.wake },
  };
  if (draft.queue.length === 0 && draft.used < entry.concurrency) {
    draft.state.entries[id] = entry;
    draft.state.lastToken += 1;
    entry.fencingToken = draft.state.lastToken;
    draft.hold(entry);
    return {
      state: draft.state,
      result: stateOf(draft, entry),
      handoffs: draft.handoffs,
    };
  }
  if (draft.queue.length >= MAX_LOCK_WAITERS) {
    return {
      state: draft.state,
      result: { status: 'waitlist_full' },
      handoffs: draft.handoffs,
    };
  }
  draft.state.entries[id] = entry;
  draft.enqueue(entry);
  return {
    state: draft.state,
    result: stateOf(draft, entry),
    handoffs: draft.handoffs,
  };
}

/**
 * A holder giving its slot back by fencing token. `released` is whether the
 * slot was still held; a token whose lease ran out (or was released already)
 * releases nothing and says so. A token the call never held is refused:
 * `notHeld`.
 */
export function decideLockRelease(
  state: LockKeyState,
  call: { runId: string; correlationId: string },
  fencingToken: number,
  nowMs: number
): LockDecision<
  { released: boolean; leaseExpired: boolean } | { notHeld: true }
> {
  const draft = new Draft(state, nowMs);
  const own = draft.state.entries[lockEntryId(call.runId, call.correlationId)];
  let result: { released: boolean; leaseExpired: boolean } | { notHeld: true };
  if (!own || own.fencingToken !== fencingToken) {
    result = { notHeld: true };
  } else if (own.status === 'held') {
    const ranOut = (own.leaseExpiresAtMs ?? Number.POSITIVE_INFINITY) <= nowMs;
    draft.close(own, ranOut ? 'expired' : 'released');
    result = { released: !ranOut, leaseExpired: ranOut };
  } else if (
    own.status === 'closed' &&
    (own.closedReason === 'released' || own.closedReason === 'expired')
  ) {
    // A release already made under this token: its retry.
    result = {
      released: own.closedReason === 'released',
      leaseExpired: own.closedReason === 'expired',
    };
  } else {
    result = { notHeld: true };
  }
  housekeep(draft);
  return { state: draft.state, result, handoffs: draft.handoffs };
}

/**
 * End a call in any state (`reclaimed` when its run ended). A call with no
 * entry yet gets a closed one, so an acquire that lands after it takes no
 * slot.
 */
export function decideLockClose(
  state: LockKeyState,
  call: { runId: string; correlationId: string },
  reason: 'reclaimed' | 'withdrawn',
  nowMs: number
): LockDecision<undefined> {
  const draft = new Draft(state, nowMs);
  const id = lockEntryId(call.runId, call.correlationId);
  const own = draft.state.entries[id];
  if (own) {
    if (own.status !== 'closed') draft.close(own, reason);
  } else {
    const tombstone: LockEntry = {
      runId: call.runId,
      correlationId: call.correlationId,
      status: 'queued',
      concurrency: 1,
      leaseTtlMs: MIN_LOCK_LEASE_MS,
      wake: {},
    };
    draft.state.entries[id] = tombstone;
    draft.close(tombstone, reason);
  }
  housekeep(draft);
  return { state: draft.state, result: undefined, handoffs: draft.handoffs };
}

/** The committed event's data for a call's state (as `lock-created.ts` does). */
export function lockStateEventData(
  call: { key: string; concurrency: number; leaseTtlMs: number },
  state: LockCallState
):
  | { eventType: 'lock_acquired'; eventData: Record<string, unknown> }
  | { eventType: 'lock_created'; eventData: Record<string, unknown> }
  | { eventType: 'lock_failed'; eventData: Record<string, unknown> } {
  switch (state.status) {
    case 'held':
      return {
        eventType: 'lock_acquired',
        eventData: {
          ...call,
          fencingToken: state.fencingToken,
          heldAt: new Date(state.heldAtMs),
          leaseExpiresAt: new Date(state.leaseExpiresAtMs),
        },
      };
    case 'queued':
      return {
        eventType: 'lock_created',
        eventData: { ...call, retryAt: new Date(state.retryAtMs) },
      };
    case 'waitlist_full':
      return {
        eventType: 'lock_failed',
        eventData: { ...call, reason: 'waitlist-full' },
      };
    case 'closed':
      return {
        eventType: 'lock_failed',
        eventData: { ...call, reason: state.reason },
      };
  }
}
