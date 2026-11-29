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

-- A refused start({ experimental_hook }) candidate: its decision is permanent.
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
