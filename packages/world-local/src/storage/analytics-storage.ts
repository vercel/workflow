/**
 * `world.analytics` for the Local World: metadata-only reads of runs,
 * attribute keys, steps, events, hooks and waits, plus run usage, served
 * from the same SQLite database as storage.
 *
 * Every row is projected in SQL (`json_extract`) from the stored documents,
 * so payloads (inputs, outputs, errors, hook metadata) and hook tokens are
 * never decoded, let alone returned.
 *
 * Tag scoping follows storage: `runs.get` (and `usage.getRun`) see only this
 * World's tag and untagged runs, while `runs.list` and the run-scoped
 * listings read every tag, as `runs.list`, `steps`, `events` and `hooks` do
 * (so does the run-less `hooks.list`, which pages what storage lists).
 * There is no plan window, so no listing returns `pageInfo` or fails with
 * `observability-upgrade-required`; without `startTime`/`endTime` a listing
 * covers the whole data directory.
 */

import {
  HookNotFoundError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  Analytics,
  AnalyticsAttributeKey,
  AnalyticsEvent,
  AnalyticsHook,
  AnalyticsRun,
  AnalyticsStep,
  AnalyticsWait,
  PaginatedResponse,
  PaginationOptions,
} from '@workflow/world';
import {
  ANALYTICS_EVENTS_GET_MANY_LIMIT,
  ANALYTICS_MAX_ATTRIBUTE_FILTERS,
  ANALYTICS_PAGE_LIMIT,
  ANALYTICS_RUN_SCOPED_PAGE_LIMIT,
  ATTRIBUTE_KEY_MAX_LENGTH,
  ATTRIBUTE_VALUE_MAX_BYTES,
  AttributeKeySchema,
  AttributeValueSchema,
  eventIdToSlot,
  slotToEventId,
  startHookId,
} from '@workflow/world';
import type { Database } from '../db/index.js';
import { assertSafeEntityId } from '../ids.js';
import { createHooksStorage } from './hooks-storage.js';
import {
  EVENTS_BY_CORRELATION,
  entityCursor,
  entityCursorClause,
  eventCursor,
  parseEntityCursor,
  parseEventCursor,
  tagClause,
  tagParams,
} from './store.js';
import type { UsageStorage } from './usage-storage.js';

/** `pagination.limit` when the caller gives none, as on the Vercel World. */
export const ANALYTICS_DEFAULT_PAGE_LIMIT = 40;

/** Never retryable: the call itself is wrong. Same code as world-vercel. */
const INVALID_ARGUMENT = 'INVALID_ARGUMENT';

function invalidArgument(
  method: string,
  field: string,
  detail: string
): WorkflowWorldError {
  return new WorkflowWorldError(`${method}: ${field} ${detail}`, {
    code: INVALID_ARGUMENT,
    field,
  });
}

function notFound(message: string): WorkflowWorldError {
  return new WorkflowWorldError(message, { status: 404 });
}

function pageLimit(
  method: string,
  pagination: PaginationOptions | undefined,
  maxLimit: number
): number {
  const limit = pagination?.limit;
  if (limit === undefined) return ANALYTICS_DEFAULT_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw invalidArgument(
      method,
      'pagination.limit',
      `must be an integer between 1 and ${maxLimit} (received ${limit})`
    );
  }
  return limit;
}

/** The `startTime`/`endTime` window as epoch ms, both or neither. */
function dateWindow(
  method: string,
  startTime: string | undefined,
  endTime: string | undefined
): { start: number; end: number } | undefined {
  if (startTime === undefined && endTime === undefined) return undefined;
  if (startTime === undefined || endTime === undefined) {
    const given = startTime === undefined ? 'endTime' : 'startTime';
    const missing = startTime === undefined ? 'startTime' : 'endTime';
    throw invalidArgument(
      method,
      missing,
      `is required when ${given} is provided; supply both or neither`
    );
  }
  const start = new Date(startTime).getTime();
  const end = new Date(endTime).getTime();
  if (!Number.isFinite(start)) {
    throw invalidArgument(
      method,
      'startTime',
      `must be a parseable datetime, received ${JSON.stringify(startTime)}`
    );
  }
  if (!Number.isFinite(end)) {
    throw invalidArgument(
      method,
      'endTime',
      `must be a parseable datetime, received ${JSON.stringify(endTime)}`
    );
  }
  if (start > end) {
    throw invalidArgument(
      method,
      'startTime',
      `must be before or equal to endTime (received startTime=${JSON.stringify(startTime)}, endTime=${JSON.stringify(endTime)})`
    );
  }
  return { start, end };
}

function assertAttributeFilters(
  method: string,
  attributes: Record<string, string>
): void {
  const entries = Object.entries(attributes);
  if (entries.length > ANALYTICS_MAX_ATTRIBUTE_FILTERS) {
    throw invalidArgument(
      method,
      'attributes',
      `may filter by at most ${ANALYTICS_MAX_ATTRIBUTE_FILTERS} pairs (received ${entries.length})`
    );
  }
  for (const [key, value] of entries) {
    if (!AttributeKeySchema.safeParse(key).success) {
      throw invalidArgument(
        method,
        'attributes',
        `key must be 1 to ${ATTRIBUTE_KEY_MAX_LENGTH} characters, received ${key.length} in ${JSON.stringify(key)}`
      );
    }
    if (!AttributeValueSchema.safeParse(value).success) {
      throw invalidArgument(
        method,
        'attributes',
        `value for ${JSON.stringify(key)} must be at most ${ATTRIBUTE_VALUE_MAX_BYTES} UTF-8 bytes`
      );
    }
  }
}

/**
 * A date field of a stored document. `codec.encode` tags a `Date` as
 * `{ "__type": "Date", "value": "<ISO>" }`; a value written as a plain string
 * is read as is.
 */
function dateSql(doc: string, path: string): string {
  return `COALESCE(json_extract(${doc}, '${path}.value'), json_extract(${doc}, '${path}'))`;
}

/** A hook creation event's time, as `events_hook_creations` indexes it. */
const HOOK_CREATED_AT = dateSql('doc', '$.createdAt');

/**
 * Hook creation events (`hook_created`, `hook_conflict`) by run and creation
 * time, so a page of a run's hooks reads only its own rows. Partial: only
 * those two event types are in it, so other event writes don't maintain it.
 * Created on first use rather than by a migration, so `user_version` does not
 * change and an older world-local still opens the database (as with
 * `run_usage_purged`).
 */
export const HOOK_CREATIONS_INDEX = 'events_hook_creations';
const CREATE_HOOK_CREATIONS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS ${HOOK_CREATIONS_INDEX}
  ON events (run_id, ${HOOK_CREATED_AT}, correlation_id)
  WHERE event_type IN ('hook_created', 'hook_conflict')
`;

function toDate(value: unknown): Date | undefined {
  if (value === null || value === undefined) return undefined;
  const date = new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function toStr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toNum(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return undefined;
}

/** A JSON boolean as `json_extract` returns it (1 or 0). */
function toBool(value: unknown): boolean | undefined {
  if (value === 1 || value === 1n || value === true) return true;
  if (value === 0 || value === 0n || value === false) return false;
  return undefined;
}

/** An ISO time for comparing with stored `toISOString()` values. */
function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function page<T>(
  rows: T[],
  limit: number,
  cursorOf: (last: T) => string
): PaginatedResponse<T> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const last = data.at(-1);
  return { data, cursor: last ? cursorOf(last) : null, hasMore };
}

/**
 * A page of rows rebuilt in memory (a run's hooks or waits), ordered by
 * `(createdAt, id)` and paged with the same `<ISO time>|<id>` cursors as
 * storage. Default order is ascending, as storage's hook listing.
 */
function pageInMemory<T extends { createdAt: Date }>(
  rows: T[],
  idOf: (row: T) => string,
  pagination: PaginationOptions | undefined,
  limit: number
): PaginatedResponse<T> {
  const sign = (pagination?.sortOrder ?? 'asc') === 'asc' ? 1 : -1;
  const compare = (timeA: number, idA: string, timeB: number, idB: string) =>
    sign * (timeA - timeB || (idA < idB ? -1 : idA > idB ? 1 : 0));
  let sorted = [...rows].sort((a, b) =>
    compare(a.createdAt.getTime(), idOf(a), b.createdAt.getTime(), idOf(b))
  );
  const cursor = parseEntityCursor(pagination?.cursor);
  if (cursor) {
    sorted = sorted.filter((row) => {
      const byTime = sign * (row.createdAt.getTime() - cursor.timeMs);
      if (cursor.id === null) return byTime > 0;
      return (
        compare(row.createdAt.getTime(), idOf(row), cursor.timeMs, cursor.id) >
        0
      );
    });
  }
  return page(sorted.slice(0, limit + 1), limit, (last) =>
    entityCursor(last.createdAt, idOf(last))
  );
}

// ------------------------------------------------------------------ runs

const RUN_COLUMNS = `run_id, status, workflow_name, created_at,
  json_extract(doc, '$.deploymentId') AS deployment_id,
  json_extract(doc, '$.specVersion') AS spec_version,
  json_extract(doc, '$.attributes') AS attributes,
  ${dateSql('doc', '$.updatedAt')} AS updated_at,
  ${dateSql('doc', '$.startedAt')} AS started_at,
  ${dateSql('doc', '$.completedAt')} AS completed_at,
  json_extract(doc, '$.errorCode') AS error_code,
  json_extract(doc, '$.executionContext.workflowCoreVersion') AS core_version`;

interface RunRow {
  run_id: string;
  status: AnalyticsRun['status'];
  workflow_name: string;
  created_at: number;
  deployment_id: unknown;
  spec_version: unknown;
  attributes: unknown;
  updated_at: unknown;
  started_at: unknown;
  completed_at: unknown;
  error_code: unknown;
  core_version: unknown;
}

function toAnalyticsRun(row: RunRow): AnalyticsRun {
  const createdAt = new Date(Number(row.created_at));
  let attributes: Record<string, string> = {};
  if (typeof row.attributes === 'string') {
    try {
      attributes = JSON.parse(row.attributes) ?? {};
    } catch {}
  }
  return {
    runId: row.run_id,
    status: row.status,
    deploymentId: toStr(row.deployment_id) ?? '',
    workflowName: row.workflow_name,
    specVersion: toNum(row.spec_version),
    attributes,
    createdAt,
    updatedAt: toDate(row.updated_at) ?? createdAt,
    startedAt: toDate(row.started_at),
    completedAt: toDate(row.completed_at),
    errorCode: toStr(row.error_code),
    workflowCoreVersion: toStr(row.core_version),
  };
}

// ----------------------------------------------------------------- steps

const STEP_COLUMNS = `run_id, step_id, created_at,
  json_extract(doc, '$.stepName') AS step_name,
  json_extract(doc, '$.status') AS status,
  json_extract(doc, '$.attempt') AS attempt,
  ${dateSql('doc', '$.updatedAt')} AS updated_at,
  ${dateSql('doc', '$.startedAt')} AS started_at,
  ${dateSql('doc', '$.completedAt')} AS completed_at,
  ${dateSql('doc', '$.retryAfter')} AS retry_after`;

interface StepRow {
  run_id: string;
  step_id: string;
  created_at: number;
  step_name: unknown;
  status: AnalyticsStep['status'];
  attempt: unknown;
  updated_at: unknown;
  started_at: unknown;
  completed_at: unknown;
  retry_after: unknown;
}

function toAnalyticsStep(row: StepRow): AnalyticsStep {
  const createdAt = new Date(Number(row.created_at));
  return {
    runId: row.run_id,
    stepId: row.step_id,
    stepName: toStr(row.step_name),
    status: row.status,
    attempt: toNum(row.attempt),
    createdAt,
    updatedAt: toDate(row.updated_at) ?? createdAt,
    startedAt: toDate(row.started_at),
    completedAt: toDate(row.completed_at),
    retryAfter: toDate(row.retry_after),
  };
}

// ---------------------------------------------------------------- events

const EVENT_COLUMNS = (source: string) => `${source}.seq AS seq,
  ${source}.event_type AS event_type,
  ${source}.correlation_id AS correlation_id,
  json_extract(${source}.doc, '$.eventId') AS event_id,
  json_extract(${source}.doc, '$.specVersion') AS spec_version,
  ${dateSql(`${source}.doc`, '$.createdAt')} AS created_at,
  ${dateSql(`${source}.doc`, '$.eventData.resumeAt')} AS resume_at,
  ${dateSql(`${source}.doc`, '$.eventData.retryAfter')} AS retry_after,
  json_extract(${source}.doc, '$.eventData.errorCode') AS error_code,
  json_extract(${source}.doc, '$.eventData.stepName') AS step_name,
  json_extract(${source}.doc, '$.eventData.isWebhook') AS is_webhook,
  json_extract(${source}.doc, '$.eventData.isSystem') AS is_system,
  json_extract(${source}.doc, '$.eventData.startHook.token') IS NOT NULL AS has_start_hook`;

interface EventRow {
  seq: number;
  event_type: AnalyticsEvent['eventType'];
  correlation_id: string | null;
  event_id: unknown;
  spec_version: unknown;
  created_at: unknown;
  resume_at: unknown;
  retry_after: unknown;
  error_code: unknown;
  step_name: unknown;
  is_webhook: unknown;
  is_system: unknown;
  has_start_hook: unknown;
}

/** The start Hook's id, when `row` is a `run_created` that admitted one. */
function startHookOf(runId: string, row: EventRow): string | null {
  if (row.event_type !== 'run_created' || !toBool(row.has_start_hook)) {
    return null;
  }
  try {
    return startHookId(runId);
  } catch {
    return null;
  }
}

/** Applies one `hook_*` (or start Hook `run_created`) event to `hooks`. */
function foldHookEvent(
  hooks: Map<string, AnalyticsHook>,
  runId: string,
  row: EventRow
): void {
  const at = toDate(row.created_at);
  if (!at) return;
  // The start Hook: nothing writes a `hook_created` for it.
  const startHook = startHookOf(runId, row);
  const created =
    startHook ??
    (row.event_type === 'hook_created' || row.event_type === 'hook_conflict'
      ? row.correlation_id
      : null);
  if (created !== null) {
    if (hooks.has(created)) return;
    hooks.set(created, {
      runId,
      hookId: created,
      status: row.event_type === 'hook_conflict' ? 'conflict' : 'created',
      createdAt: at,
      updatedAt: at,
      // As the hook row is written (`createHook` in events-storage); a
      // start Hook is never a webhook.
      isWebhook: startHook ? false : (toBool(row.is_webhook) ?? false),
      isSystem: startHook ? false : (toBool(row.is_system) ?? false),
    });
    return;
  }
  const hook = row.correlation_id ? hooks.get(row.correlation_id) : undefined;
  if (!hook) return;
  if (row.event_type === 'hook_received') {
    if (hook.status !== 'disposed') hook.status = 'received';
    hook.receivedAt = at;
    hook.updatedAt = at;
  } else if (row.event_type === 'hook_disposed') {
    hook.status = 'disposed';
    hook.disposedAt = at;
    hook.updatedAt = at;
  }
}

interface RunContext {
  runId: string;
  workflowName: string;
  deploymentId: string;
  createdAt: Date;
}

export function createAnalyticsStorage(
  db: Database,
  tag: string | undefined,
  usage: UsageStorage
): Analytics {
  // The run-less hook listing pages the hooks storage lists.
  const projectHooks = createHooksStorage(db, tag);
  const runContext = (runId: string): RunContext | null => {
    // Any tag, as storage's event listing reads the run.
    const row = db.get<{
      workflow_name: string;
      created_at: number;
      deployment_id: unknown;
    }>(
      `SELECT workflow_name, created_at, json_extract(doc, '$.deploymentId') AS deployment_id
       FROM runs WHERE run_id = ?`,
      runId
    );
    if (!row) return null;
    return {
      runId,
      workflowName: row.workflow_name,
      deploymentId: toStr(row.deployment_id) ?? '',
      createdAt: new Date(Number(row.created_at)),
    };
  };

  /** Step names by step id, for the step events of one page. */
  const stepNames = (runId: string, rows: EventRow[]): Map<string, string> => {
    const ids = [
      ...new Set(
        rows
          .filter((row) => row.event_type.startsWith('step_'))
          .map((row) => row.correlation_id)
          .filter((id): id is string => id !== null)
      ),
    ];
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    for (const row of db.all<{ step_id: string; step_name: unknown }>(
      `SELECT step_id, json_extract(doc, '$.stepName') AS step_name FROM steps
       WHERE run_id = ? AND step_id IN (${ids.map(() => '?').join(', ')})`,
      runId,
      ...ids
    )) {
      const name = toStr(row.step_name);
      if (name !== undefined) names.set(row.step_id, name);
    }
    return names;
  };

  const toAnalyticsEvents = (
    run: RunContext,
    rows: EventRow[]
  ): AnalyticsEvent[] => {
    const names = stepNames(run.runId, rows);
    return rows.map((row) => {
      return {
        runId: run.runId,
        eventId: toStr(row.event_id) ?? slotToEventId(Number(row.seq)),
        eventType: row.event_type,
        correlationId: row.correlation_id ?? undefined,
        stepName:
          (row.correlation_id !== null && names.get(row.correlation_id)) ||
          toStr(row.step_name),
        workflowName: run.workflowName,
        deploymentId: run.deploymentId,
        specVersion: toNum(row.spec_version),
        runCreatedAt: run.createdAt,
        createdAt: toDate(row.created_at) ?? run.createdAt,
        resumeAt: toDate(row.resume_at),
        retryAfter: toDate(row.retry_after),
        errorCode: toStr(row.error_code),
        // Only a hook's creation says what kind of hook it is.
        ...(row.event_type === 'hook_created'
          ? {
              isWebhook: toBool(row.is_webhook) ?? false,
              isSystem: toBool(row.is_system) ?? false,
            }
          : {}),
      };
    });
  };

  const readEvents = (
    runId: string,
    options: {
      correlationId?: string;
      eventType?: string;
      cursor?: string;
      sortOrder: 'asc' | 'desc';
      limit: number;
    }
  ): PaginatedResponse<AnalyticsEvent> =>
    db.snapshot(() => {
      const run = runContext(runId);
      if (!run) return { data: [], cursor: null, hasMore: false };
      const source =
        options.correlationId === undefined ? 'events' : EVENTS_BY_CORRELATION;
      const clauses = ['run_id = ?'];
      const params: unknown[] = [runId];
      if (options.correlationId !== undefined) {
        clauses.push('correlation_id = ?');
        params.push(options.correlationId);
      }
      if (options.eventType !== undefined) {
        clauses.push('event_type = ?');
        params.push(options.eventType);
      }
      const after = parseEventCursor(options.cursor);
      if (after !== null) {
        clauses.push(options.sortOrder === 'asc' ? 'seq > ?' : 'seq < ?');
        params.push(after);
      }
      const rows = db.all<EventRow>(
        `SELECT ${EVENT_COLUMNS('events')} FROM ${source}
         WHERE ${clauses.join(' AND ')}
         ORDER BY seq ${options.sortOrder === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`,
        ...params,
        options.limit + 1
      );
      const result = page(rows, options.limit, () => '');
      const data = toAnalyticsEvents(run, result.data);
      const last = data.at(-1);
      return {
        data,
        cursor: last ? eventCursor(last.eventId) : null,
        hasMore: result.hasMore,
      };
    });

  // ----------------------------------------------------------------- hooks

  /** A hook's newest event of `types`, read back from its last event. */
  const latestHookEvent = (
    runId: string,
    hookId: string,
    types: readonly string[]
  ) =>
    db.get<{ event_type: string; created_at: unknown }>(
      `SELECT event_type, ${dateSql('doc', '$.createdAt')} AS created_at
       FROM ${EVENTS_BY_CORRELATION}
       WHERE run_id = ? AND correlation_id = ?
         AND event_type IN (${types.map(() => '?').join(', ')})
       ORDER BY seq DESC LIMIT 1`,
      runId,
      hookId,
      ...types
    );

  /**
   * A created hook brought up to date from its newest delivery or disposal,
   * as folding every one of its events would. A disposed hook takes no more
   * deliveries (`refuseDisposedHookDelivery` in events-storage), so the newest
   * of the two decides its status, and each lookup reads back from the
   * hook's last event instead of replaying its history.
   */
  const withLatestHookEvent = (hook: AnalyticsHook): AnalyticsHook => {
    const last = latestHookEvent(hook.runId, hook.hookId, [
      'hook_received',
      'hook_disposed',
    ]);
    const at = last ? toDate(last.created_at) : null;
    if (!last || !at) return hook;
    if (last.event_type === 'hook_disposed') {
      const received = latestHookEvent(hook.runId, hook.hookId, [
        'hook_received',
      ]);
      const receivedAt = received ? toDate(received.created_at) : null;
      return {
        ...hook,
        status: 'disposed',
        disposedAt: at,
        updatedAt: at,
        ...(receivedAt ? { receivedAt } : {}),
      };
    }
    return { ...hook, status: 'received', receivedAt: at, updatedAt: at };
  };

  // Per World, not module state: set once this World has created (or found)
  // `events_hook_creations`.
  let hookCreationsIndexReady = false;

  /**
   * Creates `events_hook_creations` once. False when it can't be created (a
   * read-only data directory, say), so the caller falls back to a scan.
   */
  const ensureHookCreationsIndex = (): boolean => {
    if (hookCreationsIndexReady) return true;
    try {
      db.run(CREATE_HOOK_CREATIONS_INDEX_SQL);
      hookCreationsIndexReady = true;
    } catch {
      return false;
    }
    return true;
  };

  /**
   * The run's live hooks (the `hooks` table by run), as created: what the
   * listing falls back to without `events_hook_creations`. Costs one lookup
   * per live hook, however long the run's history.
   */
  const liveHookCreations = (runId: string): AnalyticsHook[] => {
    const hooks: AnalyticsHook[] = [];
    for (const row of db.all<{ hook_id: string }>(
      'SELECT hook_id FROM hooks WHERE run_id = ?',
      runId
    )) {
      const hook = hookCreation(runId, row.hook_id);
      if (hook) hooks.push(hook);
    }
    return hooks;
  };

  /** One hook row from its creation event, or null. */
  const foldOne = (runId: string, row: EventRow | undefined) => {
    if (!row) return null;
    const hooks = new Map<string, AnalyticsHook>();
    foldHookEvent(hooks, runId, row);
    return hooks.values().next().value ?? null;
  };

  /**
   * The run's start Hook, created by its `run_created` (the run's first
   * event), or null when the run has none.
   */
  const startHookCreation = (runId: string): AnalyticsHook | null =>
    foldOne(
      runId,
      db.get<EventRow>(
        `SELECT ${EVENT_COLUMNS('events')} FROM events
         WHERE run_id = ? ORDER BY seq LIMIT 1`,
        runId
      ) ?? undefined
    );

  /** A hook as created, looked up by id through `events_by_correlation`. */
  const hookCreation = (
    runId: string,
    hookId: string
  ): AnalyticsHook | null => {
    const start = startHookCreation(runId);
    if (start?.hookId === hookId) return start;
    return foldOne(
      runId,
      db.get<EventRow>(
        `SELECT ${EVENT_COLUMNS('events')} FROM ${EVENTS_BY_CORRELATION}
         WHERE run_id = ? AND correlation_id = ?
           AND event_type IN ('hook_created', 'hook_conflict')
         ORDER BY seq LIMIT 1`,
        runId,
        hookId
      ) ?? undefined
    );
  };

  /**
   * Up to `count` of the run's hooks as created, after `cursor`, in
   * `(createdAt, hookId)` order: the index's rows, plus the start Hook (which
   * has no `hook_created`) where it falls.
   */
  const hookCreationsPage = (
    runId: string,
    sortOrder: 'asc' | 'desc',
    cursor: string | undefined,
    count: number
  ): AnalyticsHook[] => {
    const dir = sortOrder === 'asc' ? 'ASC' : 'DESC';
    const op = sortOrder === 'asc' ? '>' : '<';
    const parsed = parseEntityCursor(cursor);
    let clause = '';
    const params: unknown[] = [];
    if (parsed) {
      if (parsed.id === null) {
        clause = `AND ${HOOK_CREATED_AT} ${op} ?`;
        params.push(iso(parsed.timeMs));
      } else {
        clause = `AND (${HOOK_CREATED_AT} ${op} ? OR (${HOOK_CREATED_AT} = ? AND correlation_id ${op} ?))`;
        params.push(iso(parsed.timeMs), iso(parsed.timeMs), parsed.id);
      }
    }
    // One row per hook, its first creation (a conflicting create that was
    // retried writes a hook_conflict each time), kept before LIMIT so a page
    // counts distinct hooks.
    const rows = db.all<EventRow>(
      `SELECT ${EVENT_COLUMNS('e')} FROM events AS e INDEXED BY ${HOOK_CREATIONS_INDEX}
       WHERE e.run_id = ? AND e.event_type IN ('hook_created', 'hook_conflict')
         AND e.seq = (
           SELECT MIN(f.seq) FROM events AS f INDEXED BY events_by_correlation
           WHERE f.run_id = e.run_id AND f.correlation_id = e.correlation_id
             AND f.event_type IN ('hook_created', 'hook_conflict')
         ) ${clause}
       ORDER BY ${HOOK_CREATED_AT} ${dir}, correlation_id ${dir} LIMIT ?`,
      runId,
      ...params,
      count
    );
    const hooks = new Map<string, AnalyticsHook>();
    for (const row of rows) foldHookEvent(hooks, runId, row);
    const list = [...hooks.values()];
    const sign = sortOrder === 'asc' ? 1 : -1;
    const compare = (a: AnalyticsHook, b: AnalyticsHook) =>
      sign *
      (a.createdAt.getTime() - b.createdAt.getTime() ||
        (a.hookId < b.hookId ? -1 : a.hookId > b.hookId ? 1 : 0));
    const start = startHookCreation(runId);
    if (start && !hooks.has(start.hookId)) {
      const afterCursor =
        !parsed ||
        sign * (start.createdAt.getTime() - parsed.timeMs) > 0 ||
        (parsed.id !== null &&
          start.createdAt.getTime() === parsed.timeMs &&
          sign *
            (start.hookId < parsed.id ? -1 : start.hookId > parsed.id ? 1 : 0) >
            0);
      if (afterCursor) {
        list.push(start);
        list.sort(compare);
      }
    }
    return list.slice(0, count);
  };

  /**
   * A page of the project's hooks, without a run id: the hooks storage lists
   * (live hooks, and a finished run's hooks while their token is retained),
   * across every run and tag, each brought up to date as the run-scoped
   * listing does. Paged and ordered as the storage listing, by
   * `(createdAt, hookId)`, so its cursors carry over. There is no plan
   * window, so no `pageInfo`.
   */
  const projectHooksPage = async (
    pagination: PaginationOptions | undefined,
    limit: number
  ): Promise<PaginatedResponse<AnalyticsHook>> => {
    const result = await projectHooks.list({
      pagination: { ...pagination, limit },
      resolveData: 'none',
    });
    const data = db.snapshot(() =>
      result.data.map((hook): AnalyticsHook => {
        const created = hookCreation(hook.runId, hook.hookId);
        if (created) return withLatestHookEvent(created);
        const createdAt = new Date(hook.createdAt);
        return {
          runId: hook.runId,
          hookId: hook.hookId,
          status: 'created',
          createdAt,
          updatedAt: createdAt,
          isWebhook: hook.isWebhook ?? false,
          isSystem: hook.isSystem ?? false,
        };
      })
    );
    return { data, cursor: result.cursor, hasMore: result.hasMore };
  };

  /** The run a hook belongs to, found without its run id. */
  const runOfHook = (hookId: string): string | null => {
    const live = db.get<{ run_id: string }>(
      'SELECT run_id FROM hooks WHERE hook_id = ?',
      hookId
    );
    if (live) return live.run_id;
    const disposed = db.get<{ run_id: string }>(
      'SELECT run_id FROM hook_disposals WHERE hook_id = ?',
      hookId
    );
    if (disposed) return disposed.run_id;
    if (hookId.startsWith('hook_')) {
      const startRun = `wrun_${hookId.slice('hook_'.length)}`;
      if (
        db.get(
          `SELECT 1 AS one FROM runs WHERE run_id = ? AND json_extract(doc, '$.startHook.token') IS NOT NULL`,
          startRun
        )
      ) {
        return startRun;
      }
    }
    // A hook whose rows are gone (its token retention ended): only its
    // events are left, and nothing indexes them by hook id alone.
    const created = db.get<{ run_id: string }>(
      `SELECT run_id FROM events WHERE correlation_id = ? AND event_type IN ('hook_created', 'hook_conflict') LIMIT 1`,
      hookId
    );
    return created?.run_id ?? null;
  };

  // ----------------------------------------------------------------- waits

  /**
   * Every wait of one run, rebuilt from its `wait_*` events: the `waits`
   * table drops a run's rows when it finishes.
   */
  const runWaits = (runId: string): AnalyticsWait[] => {
    const rows = db.all<EventRow>(
      `SELECT ${EVENT_COLUMNS('events')} FROM events
       WHERE run_id = ? AND event_type IN ('wait_created', 'wait_completed')
       ORDER BY seq`,
      runId
    );
    const waits = new Map<string, AnalyticsWait>();
    for (const row of rows) {
      const at = toDate(row.created_at);
      const waitId = row.correlation_id;
      if (!at || waitId === null) continue;
      const wait = waits.get(waitId);
      if (row.event_type === 'wait_created') {
        if (wait) continue;
        waits.set(waitId, {
          runId,
          // The wait's correlation id, as its events and the Vercel World
          // name it.
          waitId,
          status: 'waiting',
          resumeAt: toDate(row.resume_at),
          createdAt: at,
          updatedAt: at,
        });
      } else if (wait && wait.status === 'waiting') {
        wait.status = 'completed';
        wait.completedAt = at;
        wait.updatedAt = at;
      }
    }
    return [...waits.values()];
  };

  return {
    runs: {
      async get(runId) {
        assertSafeEntityId('runId', runId);
        const row = db.get<RunRow>(
          `SELECT ${RUN_COLUMNS} FROM runs WHERE run_id = ? AND ${tagClause('tag', tag)}`,
          runId,
          ...tagParams(tag)
        );
        if (!row) throw new WorkflowRunNotFoundError(runId);
        return toAnalyticsRun(row);
      },

      async list(params = {}) {
        const method = 'analytics.runs.list';
        const window = dateWindow(method, params.startTime, params.endTime);
        const limit = pageLimit(
          method,
          params.pagination,
          ANALYTICS_PAGE_LIMIT
        );
        const sortOrder = params.pagination?.sortOrder ?? 'desc';
        const clauses: string[] = [];
        const values: unknown[] = [];
        if (params.workflowName !== undefined) {
          clauses.push('workflow_name = ?');
          values.push(params.workflowName);
        }
        if (params.status !== undefined) {
          clauses.push('status = ?');
          values.push(params.status);
        }
        if (window) {
          // Active in the window: created by its end, and not finished
          // before its start.
          const completed = dateSql('doc', '$.completedAt');
          clauses.push(
            `created_at <= ? AND (${completed} IS NULL OR ${completed} >= ?)`
          );
          values.push(window.end, iso(window.start));
        }
        if (params.attributes && Object.keys(params.attributes).length > 0) {
          assertAttributeFilters(method, params.attributes);
          // The latest attribute snapshot, which is what the run record
          // holds: latest-write-wins.
          for (const [key, value] of Object.entries(params.attributes)) {
            clauses.push(
              `EXISTS (SELECT 1 FROM json_each(runs.doc, '$.attributes') AS attr
                WHERE attr.key = ? AND attr.type = 'text' AND attr.value = ?)`
            );
            values.push(key, value);
          }
        }
        const cursor = entityCursorClause(
          params.pagination?.cursor,
          sortOrder,
          'created_at',
          'run_id'
        );
        if (cursor) {
          clauses.push(cursor.sql);
          values.push(...cursor.params);
        }
        const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
        // The page's ids first, so only its rows' documents are read for
        // the projection, not every run the sort passes over.
        const order = `ORDER BY created_at ${direction}, run_id ${direction}`;
        const rows = db.all<RunRow>(
          `SELECT ${RUN_COLUMNS} FROM runs WHERE run_id IN (
             SELECT run_id FROM runs ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
             ${order} LIMIT ?)
           ${order}`,
          ...values,
          limit + 1
        );
        return page(rows.map(toAnalyticsRun), limit, (run) =>
          entityCursor(run.createdAt, run.runId)
        );
      },
    },

    attributes: {
      /**
       * Keys of the runs' current attributes (the run record keeps only the
       * latest snapshot, so a key every run has since deleted is not
       * listed). `runCount` counts the runs carrying the key; `firstSeenAt`
       * is the earliest of their creation times and `lastSeenAt` the latest
       * of their update times. The window keeps runs active in it, as
       * `runs.list` does.
       */
      async list(params = {}) {
        const method = 'analytics.attributes.list';
        const window = dateWindow(method, params.startTime, params.endTime);
        const limit = pageLimit(
          method,
          params.pagination,
          ANALYTICS_PAGE_LIMIT
        );
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        const updated = dateSql('r.doc', '$.updatedAt');
        // Text values only, as runs.list's attribute filter matches them.
        const clauses: string[] = ["attr.type = 'text'"];
        const values: unknown[] = [];
        if (params.workflowName !== undefined) {
          clauses.push('r.workflow_name = ?');
          values.push(params.workflowName);
        }
        if (window) {
          const completed = dateSql('r.doc', '$.completedAt');
          clauses.push(
            `r.created_at <= ? AND (${completed} IS NULL OR ${completed} >= ?)`
          );
          values.push(window.end, iso(window.start));
        }
        if (params.pagination?.cursor) {
          clauses.push(sortOrder === 'asc' ? 'attr.key > ?' : 'attr.key < ?');
          values.push(params.pagination.cursor);
        }
        const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
        const rows = db.all<{
          key: string;
          run_count: number;
          first_seen: number;
          last_seen: unknown;
        }>(
          `SELECT attr.key AS key, COUNT(*) AS run_count,
             MIN(r.created_at) AS first_seen, MAX(${updated}) AS last_seen
           FROM runs AS r, json_each(r.doc, '$.attributes') AS attr
           ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
           GROUP BY attr.key ORDER BY attr.key ${direction} LIMIT ?`,
          ...values,
          limit + 1
        );
        const keys: AnalyticsAttributeKey[] = rows.map((row) => {
          const firstSeenAt = new Date(Number(row.first_seen));
          return {
            key: row.key,
            runCount: Number(row.run_count),
            firstSeenAt,
            lastSeenAt: toDate(row.last_seen) ?? firstSeenAt,
          };
        });
        return page(keys, limit, (last) => last.key);
      },
    },

    steps: {
      async get(runId, stepId) {
        assertSafeEntityId('runId', runId);
        assertSafeEntityId('stepId', stepId);
        const row = db.get<StepRow>(
          `SELECT ${STEP_COLUMNS} FROM steps WHERE run_id = ? AND step_id = ?`,
          runId,
          stepId
        );
        if (!row) throw notFound(`Step ${stepId} in run ${runId} not found`);
        return toAnalyticsStep(row);
      },

      async list(params) {
        const method = 'analytics.steps.list';
        assertSafeEntityId('runId', params.runId);
        const limit = pageLimit(
          method,
          params.pagination,
          ANALYTICS_RUN_SCOPED_PAGE_LIMIT
        );
        const sortOrder = params.pagination?.sortOrder ?? 'desc';
        const clauses = ['run_id = ?'];
        const values: unknown[] = [params.runId];
        const cursor = entityCursorClause(
          params.pagination?.cursor,
          sortOrder,
          'created_at',
          'step_id'
        );
        if (cursor) {
          clauses.push(cursor.sql);
          values.push(...cursor.params);
        }
        const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
        // The page's ids first, as in `runs.list`.
        const order = `ORDER BY created_at ${direction}, step_id ${direction}`;
        const rows = db.all<StepRow>(
          `SELECT ${STEP_COLUMNS} FROM steps WHERE run_id = ? AND step_id IN (
             SELECT step_id FROM steps WHERE ${clauses.join(' AND ')}
             ${order} LIMIT ?)
           ${order}`,
          params.runId,
          ...values,
          limit + 1
        );
        return page(rows.map(toAnalyticsStep), limit, (step) =>
          entityCursor(step.createdAt, step.stepId)
        );
      },
    },

    events: {
      async get(runId, eventId) {
        assertSafeEntityId('runId', runId);
        assertSafeEntityId('eventId', eventId);
        const seq = eventIdToSlot(eventId);
        const found = db.snapshot(() => {
          const run = runContext(runId);
          if (!run || seq === null) return null;
          const rows = db.all<EventRow>(
            `SELECT ${EVENT_COLUMNS('events')} FROM events WHERE run_id = ? AND seq = ?`,
            runId,
            seq
          );
          return toAnalyticsEvents(run, rows)[0] ?? null;
        });
        if (!found) {
          throw notFound(`Event ${eventId} in run ${runId} not found`);
        }
        return found;
      },

      async getMany(runId, eventIds) {
        const method = 'analytics.events.getMany';
        assertSafeEntityId('runId', runId);
        const unique = [...new Set(eventIds)];
        if (unique.length === 0) {
          throw invalidArgument(
            method,
            'eventIds',
            'must contain at least one id'
          );
        }
        if (unique.length > ANALYTICS_EVENTS_GET_MANY_LIMIT) {
          throw invalidArgument(
            method,
            'eventIds',
            `must contain at most ${ANALYTICS_EVENTS_GET_MANY_LIMIT} unique ids (received ${unique.length})`
          );
        }
        for (const eventId of unique) assertSafeEntityId('eventId', eventId);
        // An id that names no position names no event: omitted, like a
        // missing one.
        const seqs = unique
          .map((eventId) => eventIdToSlot(eventId))
          .filter((seq): seq is number => seq !== null);
        if (seqs.length === 0) return [];
        return db.snapshot(() => {
          const run = runContext(runId);
          if (!run) return [];
          const rows = db.all<EventRow>(
            `SELECT ${EVENT_COLUMNS('events')} FROM events
             WHERE run_id = ? AND seq IN (${seqs.map(() => '?').join(', ')})
             ORDER BY seq`,
            runId,
            ...seqs
          );
          return toAnalyticsEvents(run, rows);
        });
      },

      async list(params) {
        const method = 'analytics.events.list';
        assertSafeEntityId('runId', params.runId);
        if (params.correlationId !== undefined) {
          assertSafeEntityId('correlationId', params.correlationId);
        }
        return readEvents(params.runId, {
          correlationId: params.correlationId,
          eventType: params.eventType,
          cursor: params.pagination?.cursor,
          sortOrder: params.pagination?.sortOrder ?? 'asc',
          limit: pageLimit(
            method,
            params.pagination,
            ANALYTICS_RUN_SCOPED_PAGE_LIMIT
          ),
        });
      },

      /** @deprecated See `Analytics['events']['listByCorrelationId']`. */
      async listByCorrelationId(params) {
        const method = 'analytics.events.listByCorrelationId';
        assertSafeEntityId('runId', params.runId);
        assertSafeEntityId('correlationId', params.correlationId);
        return readEvents(params.runId, {
          correlationId: params.correlationId,
          cursor: params.pagination?.cursor,
          sortOrder: params.pagination?.sortOrder ?? 'asc',
          limit: pageLimit(
            method,
            params.pagination,
            ANALYTICS_RUN_SCOPED_PAGE_LIMIT
          ),
        });
      },
    },

    hooks: {
      async get(hookId, params) {
        assertSafeEntityId('hookId', hookId);
        if (params?.runId !== undefined) {
          assertSafeEntityId('runId', params.runId);
        }
        const hook = db.snapshot(() => {
          const runId = params?.runId ?? runOfHook(hookId);
          if (runId === null) return null;
          const created = hookCreation(runId, hookId);
          return created ? withLatestHookEvent(created) : null;
        });
        if (!hook) throw new HookNotFoundError(hookId);
        return hook;
      },

      async list(params = {}) {
        const method = 'analytics.hooks.list';
        const limit = pageLimit(
          method,
          params.pagination,
          ANALYTICS_PAGE_LIMIT
        );
        const { runId } = params;
        if (runId === undefined) {
          return projectHooksPage(params.pagination, limit);
        }
        assertSafeEntityId('runId', runId);
        const sortOrder = params.pagination?.sortOrder ?? 'asc';
        if (!ensureHookCreationsIndex()) {
          // No index (a read-only data directory, say): list the run's live
          // hooks, as storage does, rather than scan its history. Disposed
          // hooks, conflicts and a finished run's hooks are left out.
          return db.snapshot(() => {
            const page = pageInMemory(
              liveHookCreations(runId),
              (hook) => hook.hookId,
              params.pagination,
              limit
            );
            return { ...page, data: page.data.map(withLatestHookEvent) };
          });
        }
        // Read only this page's hooks through the index, then bring each up
        // to date from its newest delivery or disposal, so a page costs the
        // same however long the run's history is.
        return db.snapshot(() => {
          const hooks = hookCreationsPage(
            runId,
            sortOrder,
            params.pagination?.cursor,
            limit + 1
          );
          const result = page(hooks, limit, (last) =>
            entityCursor(last.createdAt, last.hookId)
          );
          return { ...result, data: result.data.map(withLatestHookEvent) };
        });
      },
    },

    waits: {
      async get(runId, waitId) {
        assertSafeEntityId('runId', runId);
        assertSafeEntityId('waitId', waitId);
        const wait = db
          .snapshot(() => runWaits(runId))
          .find((w) => w.waitId === waitId);
        if (!wait) throw notFound(`Wait ${waitId} in run ${runId} not found`);
        return wait;
      },

      async list(params) {
        const method = 'analytics.waits.list';
        assertSafeEntityId('runId', params.runId);
        const limit = pageLimit(
          method,
          params.pagination,
          ANALYTICS_RUN_SCOPED_PAGE_LIMIT
        );
        let waits = db.snapshot(() => runWaits(params.runId));
        if (params.status !== undefined) {
          waits = waits.filter((wait) => wait.status === params.status);
        }
        return pageInMemory(
          waits,
          (wait) => wait.waitId,
          params.pagination,
          limit
        );
      },
    },

    usage,
  };
}
