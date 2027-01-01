import type { RawDatabase } from './driver.js';

/**
 * The schema, as an ordered list of migrations. `PRAGMA user_version` records
 * how many have run. Append; never edit a shipped migration.
 *
 * Conventions:
 * - Times are epoch milliseconds (INTEGER), except `rate_limits.tat_us`.
 * - `doc` columns hold the entity or event as written by `codec.encode`; the
 *   other columns are what the rows are looked up and ordered by.
 * - `tag` is the World's `tag` option (test isolation), NULL when untagged.
 *   Steps, waits and events belong to their run's tag.
 */
// `run_usage_purged` is not here: it is created on first use, outside the
// migrations (see storage/purged-usage.ts), so `user_version` does not change
// and an older world-local still opens the database. A future migration must
// not create or drop it blindly.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY,
    tag TEXT,
    workflow_name TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    -- The highest event position in the run's log.
    seq INTEGER NOT NULL DEFAULT 0,
    -- The in-band writer fence (spec 9): positions accepted from in-band
    -- writes, run_created included.
    seq_in_band INTEGER NOT NULL DEFAULT 1,
    doc TEXT NOT NULL
  );
  CREATE INDEX runs_by_created ON runs (created_at, run_id);
  CREATE INDEX runs_by_status ON runs (status, created_at);

  CREATE TABLE events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    correlation_id TEXT,
    doc TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  ) WITHOUT ROWID;
  -- Named by INDEXED BY in storage/store.ts: dropping or renaming it breaks correlation lookups.
  CREATE INDEX events_by_correlation ON events (run_id, correlation_id, seq);

  CREATE TABLE steps (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    doc TEXT NOT NULL,
    PRIMARY KEY (run_id, step_id)
  ) WITHOUT ROWID;

  CREATE TABLE waits (
    run_id TEXT NOT NULL,
    wait_id TEXT NOT NULL,
    doc TEXT NOT NULL,
    PRIMARY KEY (run_id, wait_id)
  ) WITHOUT ROWID;

  -- Live hooks, and hooks kept past their run's end by token retention.
  CREATE TABLE hooks (
    hook_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    token TEXT NOT NULL,
    tag TEXT,
    created_at INTEGER NOT NULL,
    doc TEXT NOT NULL
  );
  CREATE INDEX hooks_by_run ON hooks (run_id);
  CREATE INDEX hooks_by_token ON hooks (token);
  CREATE INDEX hooks_by_created ON hooks (created_at, hook_id);

  -- Hooks whose disposal committed: disposal is permanent. A forced claim
  -- names the hook that took the token.
  CREATE TABLE hook_disposals (
    hook_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    force_claimed_by TEXT
  );
  CREATE INDEX hook_disposals_by_run ON hook_disposals (run_id);

  -- Token ownership, unique across runs. A row outlives its hook's run while
  -- the hook's token retention lasts.
  CREATE TABLE hook_tokens (
    token TEXT PRIMARY KEY,
    hook_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    retention_until INTEGER
  );
  CREATE INDEX hook_tokens_by_run ON hook_tokens (run_id);

  -- hook_received deduplication on (runId, resumeId).
  CREATE TABLE hook_resumes (
    run_id TEXT NOT NULL,
    resume_id TEXT NOT NULL,
    hook_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload_digest TEXT,
    PRIMARY KEY (run_id, resume_id)
  ) WITHOUT ROWID;

  -- A refused start({ hook }) candidate: its decision is permanent.
  CREATE TABLE start_hook_rejections (
    run_id TEXT PRIMARY KEY,
    tag TEXT,
    token TEXT NOT NULL,
    conflicting_run_id TEXT NOT NULL
  );

  CREATE TABLE stream_chunks (
    name TEXT NOT NULL,
    idx INTEGER NOT NULL,
    run_id TEXT,
    tag TEXT,
    data BLOB,
    eof INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (name, idx)
  ) WITHOUT ROWID;
  CREATE INDEX stream_chunks_by_run ON stream_chunks (run_id);

  CREATE TABLE snapshots (
    run_id TEXT PRIMARY KEY,
    envelope BLOB NOT NULL
  );
  `,
  `
  -- experimental_rateLimit(): each key's next free slot (GCRA's tat), in
  -- epoch microseconds. Keys are scoped to the World's tag ('' untagged),
  -- like everything else a tagged World sees.
  CREATE TABLE rate_limits (
    tag TEXT NOT NULL,
    key TEXT NOT NULL,
    tat_us INTEGER NOT NULL,
    PRIMARY KEY (tag, key)
  ) WITHOUT ROWID;
  `,
  `
  -- experimental_lock(): each key's state (its open calls and its counters,
  -- a LockKeyState as codec.encode writes it). Keys are scoped
  -- to the World's tag ('' untagged), as rate_limits keys are. A row is
  -- never deleted, even once the key has no open calls: its lastToken keeps
  -- the key's fencing tokens increasing.
  CREATE TABLE locks (
    tag TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (tag, key)
  ) WITHOUT ROWID;

  -- Every lock call a run made: the key it is on, so a run that ends finds
  -- the calls to reclaim, what it asked for, and how it ended once it did
  -- (closed_reason, the fencing_token it got, closed_at_ms). Kept with its
  -- run rather than in its key's state, so a key's state holds only its open
  -- calls and a retry, a replay or a late release still finds its answer.
  CREATE TABLE lock_calls (
    run_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    key TEXT NOT NULL,
    concurrency INTEGER NOT NULL,
    lease_ttl_ms INTEGER NOT NULL,
    closed_reason TEXT,
    fencing_token INTEGER,
    closed_at_ms INTEGER,
    PRIMARY KEY (run_id, correlation_id)
  ) WITHOUT ROWID;
  `,
  `
  -- experimental_lock() priority: the call's head start in its key's queue,
  -- in whole seconds, part of what it asked for. NULL is 0, so a call
  -- recorded before priorities reads as one without.
  ALTER TABLE lock_calls ADD COLUMN priority INTEGER;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * The database was migrated by a newer release of world-local, whose schema
 * this release does not know: refuse rather than read or write it.
 */
export class NewerSchemaError extends Error {
  readonly schemaVersion: number;
  constructor(schemaVersion: number) {
    super(
      `[world-local] The workflow database was written by a newer version of @workflow/world-local (schema ${schemaVersion}; this version knows schema ${MIGRATIONS.length}). Upgrade @workflow/world-local, or delete the data directory to start over.`
    );
    this.name = 'NewerSchemaError';
    this.schemaVersion = schemaVersion;
  }
}

export function migrate(db: RawDatabase): void {
  const current = Number(
    (db.prepare('PRAGMA user_version').get() as { user_version?: number })
      ?.user_version ?? 0
  );
  if (current > MIGRATIONS.length) throw new NewerSchemaError(current);
  if (current === MIGRATIONS.length) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Re-read under the write lock: another process may have migrated.
    const locked = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version?: number })
        ?.user_version ?? 0
    );
    if (locked > MIGRATIONS.length) throw new NewerSchemaError(locked);
    for (let i = locked; i < MIGRATIONS.length; i++) {
      db.exec(MIGRATIONS[i]);
    }
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
}
