/**
 * Row access shared by world-local's storage: the event log and the
 * entities materialized from it, read and written inside the transaction
 * that `events.create` runs in (see `events-storage.ts`).
 *
 * Every function here is synchronous and is only correct inside
 * `Database.transact` (writes) or as a single read statement.
 */

import type {
  Event,
  Hook,
  LockClosedCall,
  LockClosedReason,
  LockKeyState,
  PaginatedResponse,
  Step,
  Wait,
  WorkflowRun,
} from '@workflow/world';
import {
  emptyLockKeyState,
  eventIdToSlot,
  slotToEventId,
} from '@workflow/world';
import { decode, encode } from '../db/codec.js';
import type { Database } from '../db/index.js';

/** Rows one batch of a capped `listEvents` page reads (see `maxBytes`). */
const EVENT_READ_BATCH = 64;

/** Pins correlation lookups to `events_by_correlation`: world-local collects no planner stats, so SQLite would scan the run by primary key. */
export const EVENTS_BY_CORRELATION = 'events INDEXED BY events_by_correlation';

export interface RunRow {
  run: WorkflowRun;
  tag: string | null;
  seq: number;
  seqInBand: number;
}

/**
 * Tag visibility: a tagged World sees its own rows and untagged ones; an
 * untagged World sees only untagged rows. Same rule as earlier releases,
 * where a tagged file was `<id>.<tag>.json` and the untagged fallback
 * `<id>.json`.
 */
export function tagClause(column: string, tag: string | undefined): string {
  return tag === undefined
    ? `${column} IS NULL`
    : `(${column} IS NULL OR ${column} = ?)`;
}

export function tagParams(tag: string | undefined): string[] {
  return tag === undefined ? [] : [tag];
}

interface LockCallRow {
  correlation_id: string;
  key: string;
  tag: string;
  concurrency: number;
  lease_ttl_ms: number;
  priority: number | null;
  closed_reason: string | null;
  fencing_token: number | null;
  closed_at_ms: number | null;
}

/** A run's lock call as `lock_calls` keeps it. */
export interface StoredLockCall {
  correlationId: string;
  key: string;
  tag: string;
  /** What the call asked for. */
  concurrency: number;
  leaseTtlMs: number;
  /** Absent is 0. */
  priority?: number;
  /** How the call ended, once it did. */
  closed?: LockClosedCall;
}

function storedLockCall(runId: string, row: LockCallRow): StoredLockCall {
  return {
    correlationId: row.correlation_id,
    key: row.key,
    tag: row.tag,
    concurrency: row.concurrency,
    leaseTtlMs: row.lease_ttl_ms,
    ...(row.priority !== null &&
      row.priority !== 0 && {
        priority: row.priority,
      }),
    ...(row.closed_reason !== null && {
      closed: {
        runId,
        correlationId: row.correlation_id,
        reason: row.closed_reason as LockClosedReason,
        ...(row.fencing_token !== null && { fencingToken: row.fencing_token }),
        closedAtMs: row.closed_at_ms ?? 0,
      },
    }),
  };
}

export class Store {
  readonly db: Database;
  readonly tag: string | undefined;

  constructor(db: Database, tag: string | undefined) {
    this.db = db;
    this.tag = tag;
  }

  // ---------------------------------------------------------------- runs

  getRun(runId: string): RunRow | null {
    const row = this.db.get<{
      doc: string;
      tag: string | null;
      seq: number;
      seq_in_band: number;
    }>(
      `SELECT doc, tag, seq, seq_in_band FROM runs WHERE run_id = ? AND ${tagClause('tag', this.tag)}`,
      runId,
      ...tagParams(this.tag)
    );
    if (!row) return null;
    return {
      run: decode<WorkflowRun>(row.doc),
      tag: row.tag,
      seq: Number(row.seq),
      seqInBand: Number(row.seq_in_band),
    };
  }

  /** A run's status alone, without decoding its document. */
  getRunStatus(runId: string): WorkflowRun['status'] | null {
    const row = this.db.get<{ status: WorkflowRun['status'] }>(
      `SELECT status FROM runs WHERE run_id = ? AND ${tagClause('tag', this.tag)}`,
      runId,
      ...tagParams(this.tag)
    );
    return row?.status ?? null;
  }

  /** A run regardless of tag: the owner of a hook token can be any run. */
  getRunAnyTag(runId: string): RunRow | null {
    const row = this.db.get<{
      doc: string;
      tag: string | null;
      seq: number;
      seq_in_band: number;
    }>('SELECT doc, tag, seq, seq_in_band FROM runs WHERE run_id = ?', runId);
    if (!row) return null;
    return {
      run: decode<WorkflowRun>(row.doc),
      tag: row.tag,
      seq: Number(row.seq),
      seqInBand: Number(row.seq_in_band),
    };
  }

  runExistsAnyTag(runId: string): boolean {
    return (
      this.db.get('SELECT 1 AS one FROM runs WHERE run_id = ?', runId) !==
      undefined
    );
  }

  insertRun(run: WorkflowRun): void {
    this.db.run(
      `INSERT INTO runs (run_id, tag, workflow_name, status, created_at, seq, seq_in_band, doc)
       VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
      run.runId,
      this.tag ?? null,
      run.workflowName,
      run.status,
      run.createdAt.getTime(),
      encode(run)
    );
  }

  updateRun(run: WorkflowRun): void {
    this.db.run(
      'UPDATE runs SET status = ?, doc = ? WHERE run_id = ?',
      run.status,
      encode(run),
      run.runId
    );
  }

  advanceInBand(runId: string): void {
    this.db.run(
      'UPDATE runs SET seq_in_band = seq_in_band + 1 WHERE run_id = ?',
      runId
    );
  }

  // -------------------------------------------------------------- events

  /** The highest position in `runId`'s log, 0 when it has none. */
  topSeq(runId: string): number {
    const row = this.db.get<{ seq: number | null }>(
      'SELECT MAX(seq) AS seq FROM events WHERE run_id = ?',
      runId
    );
    return Number(row?.seq ?? 0);
  }

  /**
   * Appends `event` at the next position of its run's log and returns it with
   * its `eventId`. Positions are dense: nothing else writes this run's log
   * until the transaction commits.
   */
  appendEvent(event: Omit<Event, 'eventId'> & { eventId?: string }): Event {
    const seq = this.topSeq(event.runId) + 1;
    const stored = { ...event, eventId: slotToEventId(seq) } as Event;
    this.db.run(
      `INSERT INTO events (run_id, seq, event_type, correlation_id, doc)
       VALUES (?, ?, ?, ?, ?)`,
      stored.runId,
      seq,
      stored.eventType,
      (stored as { correlationId?: string }).correlationId ?? null,
      encode(stored)
    );
    this.db.run('UPDATE runs SET seq = ? WHERE run_id = ?', seq, stored.runId);
    return stored;
  }

  getEvent(runId: string, eventId: string): Event | null {
    const seq = eventIdToSlot(eventId);
    if (seq === null) return null;
    const row = this.db.get<{ doc: string }>(
      'SELECT doc FROM events WHERE run_id = ? AND seq = ?',
      runId,
      seq
    );
    return row ? decode<Event>(row.doc) : null;
  }

  getEventAt(runId: string, seq: number): Event | null {
    const row = this.db.get<{ doc: string }>(
      'SELECT doc FROM events WHERE run_id = ? AND seq = ?',
      runId,
      seq
    );
    return row ? decode<Event>(row.doc) : null;
  }

  findEvent(
    runId: string,
    correlationId: string,
    eventType: string
  ): Event | null {
    const row = this.db.get<{ doc: string }>(
      `SELECT doc FROM ${EVENTS_BY_CORRELATION}
       WHERE run_id = ? AND correlation_id = ? AND event_type = ?
       ORDER BY seq LIMIT 1`,
      runId,
      correlationId,
      eventType
    );
    return row ? decode<Event>(row.doc) : null;
  }

  /**
   * A page of `runId`'s log in position order. The cursor is
   * `key:<eventId>` (exclusive), the format earlier releases used for
   * slot-numbered runs, so cursors a runtime holds stay valid.
   */
  listEvents(
    runId: string,
    options: {
      cursor?: string;
      limit?: number;
      sortOrder?: 'asc' | 'desc';
      correlationId?: string;
      /**
       * Ends the page early, with `hasMore`, once the events in it hold this
       * many bytes as stored (at least one event is always returned). Decoding
       * a page is synchronous, so this bounds how long one call holds the
       * thread when payloads are large; callers follow the cursor.
       */
      maxBytes?: number;
    }
  ): PaginatedResponse<Event> {
    const sortOrder = options.sortOrder ?? 'asc';
    const limit = Math.max(1, options.limit ?? 20);
    const after = parseEventCursor(options.cursor);
    const source =
      options.correlationId === undefined ? 'events' : EVENTS_BY_CORRELATION;
    const query = (from: number | null, take: number) => {
      const clauses = ['run_id = ?'];
      const params: unknown[] = [runId];
      if (options.correlationId !== undefined) {
        clauses.push('correlation_id = ?');
        params.push(options.correlationId);
      }
      if (from !== null) {
        clauses.push(sortOrder === 'asc' ? 'seq > ?' : 'seq < ?');
        params.push(from);
      }
      return this.db.all<{ seq: number; doc: string }>(
        `SELECT seq, doc FROM ${source} WHERE ${clauses.join(' AND ')}
         ORDER BY seq ${sortOrder === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
        ...params,
        take
      );
    };
    const page = (data: Event[], hasMore: boolean) => {
      const last = data.at(-1);
      return {
        data,
        cursor: last ? eventCursor(last.eventId) : null,
        hasMore,
      };
    };

    const { maxBytes } = options;
    if (maxBytes === undefined) {
      const rows = query(after, limit + 1);
      const hasMore = rows.length > limit;
      return page(
        (hasMore ? rows.slice(0, limit) : rows).map((row) =>
          decode<Event>(row.doc)
        ),
        hasMore
      );
    }

    // Capped: read in small batches, so a page that the cap ends early never
    // reads (let alone decodes) the rows after it, however large `limit` is.
    // One read snapshot across the batches, so the page is consistent.
    return this.db.snapshot(() => {
      const data: Event[] = [];
      let bytes = 0;
      let from = after;
      for (;;) {
        const take = Math.min(EVENT_READ_BATCH, limit - data.length + 1);
        const rows = query(from, take);
        for (const row of rows) {
          if (data.length === limit) return page(data, true);
          if (data.length > 0 && bytes + row.doc.length > maxBytes) {
            return page(data, true);
          }
          bytes += row.doc.length;
          data.push(decode<Event>(row.doc));
          from = Number(row.seq);
        }
        if (rows.length < take) return page(data, false);
      }
    });
  }

  /** Events strictly between two positions, in order. */
  eventsBetween(runId: string, afterSeq: number, beforeSeq: number): Event[] {
    return this.db
      .all<{ doc: string }>(
        'SELECT doc FROM events WHERE run_id = ? AND seq > ? AND seq < ? ORDER BY seq',
        runId,
        afterSeq,
        beforeSeq
      )
      .map((row) => decode<Event>(row.doc));
  }

  // A caller that rewrites a live run's events makes the usage cache stale (see usage-storage.ts).
  rewriteEvent(event: Event): void {
    const seq = eventIdToSlot(event.eventId);
    if (seq === null) return;
    this.db.run(
      'UPDATE events SET doc = ? WHERE run_id = ? AND seq = ?',
      encode(event),
      event.runId,
      seq
    );
  }

  // --------------------------------------------------------------- steps

  getStep(runId: string, stepId: string): Step | null {
    const row = this.db.get<{ doc: string }>(
      'SELECT doc FROM steps WHERE run_id = ? AND step_id = ?',
      runId,
      stepId
    );
    return row ? decode<Step>(row.doc) : null;
  }

  insertStep(step: Step): void {
    this.db.run(
      'INSERT INTO steps (run_id, step_id, created_at, doc) VALUES (?, ?, ?, ?)',
      step.runId,
      step.stepId,
      step.createdAt.getTime(),
      encode(step)
    );
  }

  updateStep(step: Step): void {
    this.db.run(
      'UPDATE steps SET doc = ? WHERE run_id = ? AND step_id = ?',
      encode(step),
      step.runId,
      step.stepId
    );
  }

  // --------------------------------------------------------------- waits

  getWait(runId: string, correlationId: string): Wait | null {
    const row = this.db.get<{ doc: string }>(
      'SELECT doc FROM waits WHERE run_id = ? AND wait_id = ?',
      runId,
      correlationId
    );
    return row ? decode<Wait>(row.doc) : null;
  }

  insertWait(correlationId: string, wait: Wait): void {
    this.db.run(
      'INSERT INTO waits (run_id, wait_id, doc) VALUES (?, ?, ?)',
      wait.runId,
      correlationId,
      encode(wait)
    );
  }

  updateWait(correlationId: string, wait: Wait): void {
    this.db.run(
      'UPDATE waits SET doc = ? WHERE run_id = ? AND wait_id = ?',
      encode(wait),
      wait.runId,
      correlationId
    );
  }

  // --------------------------------------------------------- rate limits

  /** Whether `correlationId` has an event in `runId`'s log after `seq`. */
  hasCorrelationEventAfter(
    runId: string,
    correlationId: string,
    seq: number
  ): boolean {
    return (
      this.db.get<{ seq: number }>(
        `SELECT seq FROM ${EVENTS_BY_CORRELATION}
         WHERE run_id = ? AND correlation_id = ? AND seq > ?
         LIMIT 1`,
        runId,
        correlationId,
        seq
      ) !== undefined
    );
  }

  /** A rate limit key's next free slot (epoch µs), or undefined if idle. */
  getRateTat(key: string): number | undefined {
    const row = this.db.get<{ tat_us: number }>(
      'SELECT tat_us FROM rate_limits WHERE tag = ? AND key = ?',
      this.tag ?? '',
      key
    );
    return row?.tat_us;
  }

  setRateTat(key: string, tatUs: number): void {
    this.db.run(
      `INSERT INTO rate_limits (tag, key, tat_us) VALUES (?, ?, ?)
       ON CONFLICT (tag, key) DO UPDATE SET tat_us = excluded.tat_us`,
      this.tag ?? '',
      key,
      tatUs
    );
  }

  // --------------------------------------------------------------- locks

  /** A lock key's whole state, empty if no call has used it. */
  getLockState(key: string, tag: string = this.tag ?? ''): LockKeyState {
    const row = this.db.get<{ state: string }>(
      'SELECT state FROM locks WHERE tag = ? AND key = ?',
      tag,
      key
    );
    return row ? decode<LockKeyState>(row.state) : emptyLockKeyState();
  }

  setLockState(
    key: string,
    state: LockKeyState,
    tag: string = this.tag ?? ''
  ): void {
    this.db.run(
      `INSERT INTO locks (tag, key, state) VALUES (?, ?, ?)
       ON CONFLICT (tag, key) DO UPDATE SET state = excluded.state`,
      tag,
      key,
      encode(state)
    );
  }

  /**
   * Records that a run's lock call is on `key`, with what it asked for (once:
   * a call has one key).
   */
  recordLockCall(
    runId: string,
    correlationId: string,
    call: {
      key: string;
      concurrency: number;
      leaseTtlMs: number;
      priority?: number;
    }
  ): void {
    this.db.run(
      `INSERT INTO lock_calls (run_id, correlation_id, tag, key, concurrency, lease_ttl_ms, priority)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run_id, correlation_id) DO NOTHING`,
      runId,
      correlationId,
      this.tag ?? '',
      call.key,
      call.concurrency,
      call.leaseTtlMs,
      // NULL for 0: recorded exactly as a call before priorities.
      call.priority ? call.priority : null
    );
  }

  /**
   * A run's lock call: the key it is on, the tag it is scoped to, what it
   * asked for, and how it ended if it did.
   */
  getLockCall(
    runId: string,
    correlationId: string
  ): StoredLockCall | undefined {
    const row = this.db.get<LockCallRow>(
      `SELECT correlation_id, key, tag, concurrency, lease_ttl_ms, priority,
              closed_reason, fencing_token, closed_at_ms
       FROM lock_calls WHERE run_id = ? AND correlation_id = ?`,
      runId,
      correlationId
    );
    return row ? storedLockCall(runId, row) : undefined;
  }

  /** Every lock call a run made. */
  listLockCalls(runId: string): StoredLockCall[] {
    return this.db
      .all<LockCallRow>(
        `SELECT correlation_id, key, tag, concurrency, lease_ttl_ms, priority,
                closed_reason, fencing_token, closed_at_ms
         FROM lock_calls WHERE run_id = ? ORDER BY correlation_id`,
        runId
      )
      .map((row) => storedLockCall(runId, row));
  }

  /**
   * Keeps how lock calls ended, each with its run. A call whose run is gone
   * (purged) has no row, and is skipped.
   */
  closeLockCalls(closed: readonly LockClosedCall[]): void {
    for (const call of closed) {
      this.db.run(
        `UPDATE lock_calls SET closed_reason = ?, fencing_token = ?, closed_at_ms = ?
         WHERE run_id = ? AND correlation_id = ?`,
        call.reason,
        call.fencingToken ?? null,
        call.closedAtMs,
        call.runId,
        call.correlationId
      );
    }
  }

  // --------------------------------------------------------------- hooks

  getHook(hookId: string): Hook | null {
    const row = this.db.get<{ doc: string }>(
      'SELECT doc FROM hooks WHERE hook_id = ?',
      hookId
    );
    return row ? decode<Hook>(row.doc) : null;
  }

  upsertHook(hook: Hook): void {
    this.db.run(
      `INSERT INTO hooks (hook_id, run_id, token, tag, created_at, doc) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (hook_id) DO UPDATE SET run_id = excluded.run_id, token = excluded.token,
         tag = excluded.tag, created_at = excluded.created_at, doc = excluded.doc`,
      hook.hookId,
      hook.runId,
      hook.token,
      this.tag ?? null,
      hook.createdAt.getTime(),
      encode(hook)
    );
  }

  deleteHook(hookId: string): void {
    this.db.run('DELETE FROM hooks WHERE hook_id = ?', hookId);
  }

  getDisposal(hookId: string): {
    runId: string;
    forceClaimedBy?: { runId: string; hookId: string };
  } | null {
    const row = this.db.get<{
      run_id: string;
      force_claimed_by: string | null;
    }>(
      'SELECT run_id, force_claimed_by FROM hook_disposals WHERE hook_id = ?',
      hookId
    );
    if (!row) return null;
    return {
      runId: row.run_id,
      ...(row.force_claimed_by
        ? { forceClaimedBy: decode(row.force_claimed_by) }
        : {}),
    };
  }

  insertDisposal(
    hookId: string,
    runId: string,
    forceClaimedBy?: { runId: string; hookId: string }
  ): boolean {
    return (
      this.db.run(
        `INSERT INTO hook_disposals (hook_id, run_id, force_claimed_by) VALUES (?, ?, ?)
         ON CONFLICT (hook_id) DO NOTHING`,
        hookId,
        runId,
        forceClaimedBy ? encode(forceClaimedBy) : null
      ) > 0
    );
  }

  getTokenOwner(
    token: string
  ): { hookId: string; runId: string; retentionUntil: number | null } | null {
    const row = this.db.get<{
      hook_id: string;
      run_id: string;
      retention_until: number | null;
    }>(
      'SELECT hook_id, run_id, retention_until FROM hook_tokens WHERE token = ?',
      token
    );
    if (!row) return null;
    return {
      hookId: row.hook_id,
      runId: row.run_id,
      retentionUntil:
        row.retention_until === null ? null : Number(row.retention_until),
    };
  }

  setTokenOwner(
    token: string,
    hookId: string,
    runId: string,
    retentionUntil: Date | undefined
  ): void {
    this.db.run(
      `INSERT INTO hook_tokens (token, hook_id, run_id, retention_until) VALUES (?, ?, ?, ?)
       ON CONFLICT (token) DO UPDATE SET hook_id = excluded.hook_id, run_id = excluded.run_id,
         retention_until = excluded.retention_until`,
      token,
      hookId,
      runId,
      retentionUntil ? retentionUntil.getTime() : null
    );
  }

  /** Releases `token` only if `hookId` still holds it. */
  releaseToken(token: string, hookId: string): void {
    this.db.run(
      'DELETE FROM hook_tokens WHERE token = ? AND hook_id = ?',
      token,
      hookId
    );
  }
}

const EVENT_CURSOR_PREFIX = 'key:';

export function eventCursor(eventId: string): string {
  return `${EVENT_CURSOR_PREFIX}${eventId}`;
}

/**
 * The position an events cursor stands for. Accepts `key:<eventId>`, a bare
 * event id, and the `<iso>|<eventId>` form, whose id is used.
 */
export function parseEventCursor(cursor: string | undefined): number | null {
  if (!cursor) return null;
  let id = cursor;
  if (id.startsWith(EVENT_CURSOR_PREFIX))
    id = id.slice(EVENT_CURSOR_PREFIX.length);
  else if (id.includes('|')) id = id.slice(id.indexOf('|') + 1);
  return eventIdToSlot(id);
}

/**
 * `(createdAt, id)` cursors, the format runs, steps and hooks have always
 * paged with: `<ISO time>|<id>`.
 */
export function entityCursor(createdAt: Date, id: string): string {
  return `${createdAt.toISOString()}|${id}`;
}

export function parseEntityCursor(
  cursor: string | undefined
): { timeMs: number; id: string | null } | null {
  if (!cursor) return null;
  const [time, id] = cursor.split('|');
  const timeMs = new Date(time).getTime();
  if (!Number.isFinite(timeMs)) return null;
  return { timeMs, id: id || null };
}

/** The `WHERE` fragment and params a `(created_at, id)` cursor adds. */
export function entityCursorClause(
  cursor: string | undefined,
  sortOrder: 'asc' | 'desc',
  timeColumn: string,
  idColumn: string
): { sql: string; params: unknown[] } | null {
  const parsed = parseEntityCursor(cursor);
  if (!parsed) return null;
  const op = sortOrder === 'asc' ? '>' : '<';
  if (parsed.id === null) {
    return { sql: `${timeColumn} ${op} ?`, params: [parsed.timeMs] };
  }
  return {
    sql: `(${timeColumn} ${op} ? OR (${timeColumn} = ? AND ${idColumn} ${op} ?))`,
    params: [parsed.timeMs, parsed.timeMs, parsed.id],
  };
}
