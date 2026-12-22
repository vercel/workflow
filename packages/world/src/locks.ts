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
 * (see the lock events in `events.ts`). This module is those decisions on one
 * key's whole state, for Worlds that keep their own, such as `world-local` and
 * `world-postgres`. Each function takes the key's state, returns the new
 * state, and never mutates its argument; a World persists the result
 * atomically (one transaction, or one lock on the key).
 *
 * A key's state holds only its open calls (holders, grants and waiters) and
 * its counters, so a write costs the same however many calls the key has
 * seen. A call that ends leaves the key's state: the decision returns it
 * (`LockDecision.closed`), and the World keeps it with the call, for as long
 * as the call's run lives, and passes it back as `closed` on a later write
 * of that call. That is how a retry, a replay or a late release still learns
 * how its call ended.
 *
 * Every write on a key first does its housekeeping:
 *
 * 1. close holders whose lease ran out;
 * 2. send a grant nobody claimed back to the end of the queue, once the
 *    grace ({@link LOCK_GRANT_GRACE_MS}) has run out and its waiter has also
 *    missed the retry time it was given, or has not come within a near-head
 *    backstop of the grant, whichever is sooner ({@link lockGraceRanOut});
 * 3. hand free slots to the queue's heads, in order, while the head fits
 *    under its own `concurrency`.
 *
 * Every slot handed to a waiter is a handoff ({@link LockHandoff}): the
 * World returns them with the write that made them, and the runtime wakes the
 * waiters' runs.
 */

import { RESERVED_RATE_LIMIT_KEY_PREFIX } from './rate-limits.js';
import { describeRefusedValue } from './refused-value.js';
import { hasLoneSurrogate } from './well-formed.js';

/** The longest key a call may use, in UTF-8 bytes. */
export const MAX_LOCK_KEY_BYTES = 512;

/**
 * Keys that start with this are reserved for the Workflow SDK's own utilities
 * and libraries: the same namespace as rate limit keys
 * ({@link RESERVED_RATE_LIMIT_KEY_PREFIX}). A call may use one only with
 * `allowReservedKey: true` ({@link validateLockCall}).
 */
export const RESERVED_LOCK_KEY_PREFIX = RESERVED_RATE_LIMIT_KEY_PREFIX;

/** Lease bounds and default. */
export const MIN_LOCK_LEASE_MS = 60_000;
export const MAX_LOCK_LEASE_MS = 24 * 60 * 60_000;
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

/**
 * Throws a `RangeError` unless the call is one a World accepts. Checked on the
 * call's `lock_created` request, by the runtime and by the World. A key in the
 * reserved namespace ({@link RESERVED_LOCK_KEY_PREFIX}) is refused unless the
 * request sets `allowReservedKey: true`; a call asking again for its slot was
 * checked when it was made.
 */
export function validateLockCall(call: {
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  allowReservedKey?: boolean;
}): void {
  if (typeof call.key !== 'string' || call.key.length === 0) {
    throw new RangeError('lock key must be a non-empty string');
  }
  if (hasLoneSurrogate(call.key)) {
    throw new RangeError(
      'lock key must be well-formed UTF-16 (it contains a lone surrogate)'
    );
  }
  const keyBytes = new TextEncoder().encode(call.key).length;
  if (keyBytes > MAX_LOCK_KEY_BYTES) {
    throw new RangeError(
      `lock key is ${keyBytes} bytes, over the limit of ${MAX_LOCK_KEY_BYTES}`
    );
  }
  if (
    call.allowReservedKey !== true &&
    call.key.startsWith(RESERVED_LOCK_KEY_PREFIX)
  ) {
    throw new RangeError(
      `lock key ${JSON.stringify(call.key.slice(0, 64))} starts with the reserved prefix "${RESERVED_LOCK_KEY_PREFIX}": that namespace is reserved for Workflow SDK libraries. Set { allowReservedKey: true } only if your caller is one.`
    );
  }
  // No upper bound here: a World that has a maximum refuses a call
  // above it in band, with a `lock_failed` of reason `concurrency_too_high`.
  if (!Number.isSafeInteger(call.concurrency) || call.concurrency < 1) {
    throw new RangeError(
      `lock concurrency must be a whole number of at least 1, got ${describeRefusedValue(call.concurrency)}`
    );
  }
  if (
    !Number.isSafeInteger(call.leaseTtlMs) ||
    call.leaseTtlMs < MIN_LOCK_LEASE_MS ||
    call.leaseTtlMs > MAX_LOCK_LEASE_MS
  ) {
    throw new RangeError(
      `lock lease must be from 1 minute to 1 day, got ${typeof call.leaseTtlMs === 'number' ? `${call.leaseTtlMs} ms` : describeRefusedValue(call.leaseTtlMs)}`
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

/** An open call's status. */
export type LockEntryStatus = 'queued' | 'granted' | 'held';
export type LockClosedReason =
  | 'released'
  | 'expired'
  | 'reclaimed'
  | 'withdrawn';

/** One open call on a key. */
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
}

/**
 * A key's state, as a World stores it: its open calls and its counters. Its
 * size is bounded by the key's holders and waiters, never by its history.
 */
export interface LockKeyState {
  /**
   * The last fencing token handed out on the key: its high-water mark, kept
   * after every call that held a token has ended, so tokens only go up.
   */
  lastToken: number;
  /** The last place handed out in the queue. */
  lastSeq: number;
  /** The key's open calls, by {@link lockEntryId}. */
  entries: Record<string, LockEntry>;
}

/**
 * How one call ended, kept by the World with the call (per run), outside the
 * key's state, for as long as the call's run lives.
 */
export interface LockClosedCall {
  runId: string;
  correlationId: string;
  reason: LockClosedReason;
  /** The token the call held or was granted, if it got one. */
  fencingToken?: number;
  closedAtMs: number;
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
  /**
   * A `noWait` call that could not hold a slot at once: it took no slot and
   * no place in the queue. Committed as `lock_failed` with reason `held`.
   */
  | { status: 'not_free' }
  | { status: 'closed'; reason: LockClosedReason };

export interface LockDecision<R> {
  state: LockKeyState;
  result: R;
  handoffs: LockHandoff[];
  /**
   * Calls this write ended, its own or others' (a lease run out). They have
   * left `state`; the World keeps each with its call (see
   * {@link LockClosedCall}) in the same transaction as `state`.
   */
  closed: LockClosedCall[];
}

/** The working copy one write decides on. */
class Draft {
  readonly state: LockKeyState;
  readonly handoffs: LockHandoff[] = [];
  readonly closed: LockClosedCall[] = [];

  constructor(
    state: LockKeyState,
    readonly nowMs: number
  ) {
    this.state = {
      lastToken: state.lastToken,
      lastSeq: state.lastSeq,
      entries: {},
    };
    for (const [id, e] of Object.entries(state.entries)) {
      this.state.entries[id] = { ...e, wake: { ...e.wake } };
    }
  }

  /** How a call ended, if this write ended it. */
  closedOf(id: string): LockClosedCall | undefined {
    return this.closed.find(
      (c) => lockEntryId(c.runId, c.correlationId) === id
    );
  }

  decision<R>(result: R): LockDecision<R> {
    return {
      state: this.state,
      result,
      handoffs: this.handoffs,
      closed: this.closed,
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

  /** Ends an open call: it leaves the key's state for {@link closed}. */
  close(entry: LockEntry, reason: LockClosedReason): void {
    delete this.state.entries[lockEntryId(entry.runId, entry.correlationId)];
    this.closed.push(closedCallOf(entry, reason, this.nowMs));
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

function closedCallOf(
  entry: LockEntry,
  reason: LockClosedReason,
  closedAtMs: number
): LockClosedCall {
  return {
    runId: entry.runId,
    correlationId: entry.correlationId,
    reason,
    ...(entry.fencingToken !== undefined && {
      fencingToken: entry.fencingToken,
    }),
    closedAtMs,
  };
}

/**
 * Whether an unclaimed grant may go back to the end of the queue: once the
 * grace has run out and the earlier of two deadlines has passed: the retry
 * time its waiter was last given, or a near-head backstop from the grant,
 * each plus {@link LOCK_RETRY_SLACK_MS}.
 *
 * A waiter that last asked within twice its concurrency of the head was given
 * a retry time no later than a near-head backstop after that ask, so it keeps
 * its grant until a little past that retry time, and finds it there even when
 * its wake was lost. A waiter that last asked from further back was given a
 * later retry time (up to an hour); its grant is kept for only a little over
 * a near-head backstop, so a lost wake does not leave a slot idle that long.
 * If that waiter has not come by then, the grant goes to the next waiter and
 * the late one queues again at the end.
 */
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
    case 'granted':
      throw new Error(`unreachable: a granted entry is claimed first`);
  }
}

/**
 * A call asking for a slot: a new call (its `lock_created`) or one asking
 * again after a wake (its `lock_acquired`). A call that is still open claims
 * its grant or keeps waiting; one that ended (`closed`, as the World kept it,
 * or ended by this write) learns how; a new one holds a slot at once, waits,
 * or is refused with a full waitlist.
 *
 * A new call with `noWait` (`experimental_lock(key, { wait: false })`) holds
 * a slot at once by the same rule (a slot is free and nobody is queued), and
 * otherwise is answered `not_free` (`lock_failed` with reason `held`): it is
 * never added to the queue, and the decision makes no handoff for it.
 */
export function decideLockAcquire(
  state: LockKeyState,
  request: {
    runId: string;
    correlationId: string;
    concurrency: number;
    leaseTtlMs: number;
    wake: LockWake;
    /** How the call ended, if the World kept that for it. */
    closed?: LockClosedCall;
    /**
     * The call takes a slot only if one is free now (`wait: false` on its
     * `lock_created`): never queued.
     */
    noWait?: boolean;
  },
  nowMs: number,
  /**
   * The most calls that may wait on the key, {@link MAX_LOCK_WAITERS} unless
   * a test sets a smaller one to fill the waitlist quickly.
   */
  maxWaiters: number = MAX_LOCK_WAITERS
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
  const ended = draft.closedOf(id) ?? request.closed;
  if (draft.state.entries[id]) {
    const open = draft.state.entries[id];
    if (open.status === 'granted') draft.hold(open);
    return draft.decision(stateOf(draft, open));
  }
  if (ended) {
    return draft.decision({ status: 'closed', reason: ended.reason });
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
    return draft.decision(stateOf(draft, entry));
  }
  if (request.noWait === true) {
    return draft.decision({ status: 'not_free' });
  }
  if (draft.queue.length >= maxWaiters) {
    return draft.decision({ status: 'waitlist_full' });
  }
  draft.state.entries[id] = entry;
  draft.enqueue(entry);
  return draft.decision(stateOf(draft, entry));
}

/**
 * A holder giving its slot back by fencing token. `released` is whether the
 * slot was still held; a token whose lease ran out (or was released already)
 * releases nothing and says so, however long ago that was, as long as the
 * World passes the call's `closed` result back. A token the call never held
 * is refused: `notHeld`.
 */
export function decideLockRelease(
  state: LockKeyState,
  call: {
    runId: string;
    correlationId: string;
    /** How the call ended, if the World kept that for it. */
    closed?: LockClosedCall;
  },
  fencingToken: number,
  nowMs: number
): LockDecision<
  { released: boolean; leaseExpired: boolean } | { notHeld: true }
> {
  const draft = new Draft(state, nowMs);
  const id = lockEntryId(call.runId, call.correlationId);
  const own = draft.state.entries[id];
  const ended = draft.closedOf(id) ?? call.closed;
  let result: { released: boolean; leaseExpired: boolean } | { notHeld: true };
  if (own) {
    if (own.status === 'held' && own.fencingToken === fencingToken) {
      const ranOut =
        (own.leaseExpiresAtMs ?? Number.POSITIVE_INFINITY) <= nowMs;
      draft.close(own, ranOut ? 'expired' : 'released');
      result = { released: !ranOut, leaseExpired: ranOut };
    } else {
      result = { notHeld: true };
    }
  } else if (
    ended?.fencingToken === fencingToken &&
    (ended.reason === 'released' || ended.reason === 'expired')
  ) {
    // A release already made under this token (its retry), or a lease that
    // ran out and was closed by another write since.
    result = {
      released: ended.reason === 'released',
      leaseExpired: ended.reason === 'expired',
    };
  } else {
    result = { notHeld: true };
  }
  housekeep(draft);
  return draft.decision(result);
}

/**
 * End a call in any state (`reclaimed` when its run ended). A call with no
 * entry yet gets a closed one, so an acquire that lands after it takes no
 * slot.
 */
export function decideLockClose(
  state: LockKeyState,
  call: {
    runId: string;
    correlationId: string;
    /** How the call ended, if the World kept that for it. */
    closed?: LockClosedCall;
  },
  reason: 'reclaimed' | 'withdrawn',
  nowMs: number
): LockDecision<undefined> {
  const draft = new Draft(state, nowMs);
  const id = lockEntryId(call.runId, call.correlationId);
  const own = draft.state.entries[id];
  if (own) {
    draft.close(own, reason);
  } else if (!draft.closedOf(id) && !call.closed) {
    // No entry yet: a closed result, so an acquire landing after it (which
    // the World passes it to) takes no slot.
    draft.closed.push({
      runId: call.runId,
      correlationId: call.correlationId,
      reason,
      closedAtMs: nowMs,
    });
  }
  housekeep(draft);
  return draft.decision(undefined);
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
        eventData: { ...call, reason: 'waitlist_full' },
      };
    case 'not_free':
      return {
        eventType: 'lock_failed',
        eventData: { ...call, reason: 'held' },
      };
    case 'closed':
      return {
        eventType: 'lock_failed',
        eventData: { ...call, reason: state.reason },
      };
  }
}
