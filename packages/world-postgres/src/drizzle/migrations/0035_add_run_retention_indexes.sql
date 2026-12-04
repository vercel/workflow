-- Indexes for the retention sweep (`retention-sweep.ts`), which finds the
-- finished runs whose data or rows are past their retention, oldest first.
-- Both hold finished runs only, so neither grows with the active ones:
--
-- - `workflow_runs_retention_idx`: every finished run, for the deletion of a
--   run and its rows.
-- - `workflow_runs_data_retention_idx`: finished runs whose data is still
--   there (`expired_at` unset), for the deletion of their data. A run leaves
--   it once its data is deleted, so that scan does not grow with the runs
--   already handled.
--
-- LOCKING. Building an index takes a SHARE lock on `workflow.workflow_runs`,
-- which blocks writes (not reads) until the build finishes, and the migrator
-- runs every pending migration in one transaction. On a modest table this is
-- instantaneous. On a large one, build both first, outside the migrator, and
-- this migration keeps them:
--
--   CREATE INDEX CONCURRENTLY "workflow_runs_retention_idx"
--     ON "workflow"."workflow_runs" ("completed_at")
--     WHERE "completed_at" IS NOT NULL;
--   CREATE INDEX CONCURRENTLY "workflow_runs_data_retention_idx"
--     ON "workflow"."workflow_runs" ("completed_at")
--     WHERE "completed_at" IS NOT NULL AND "expired_at" IS NULL;
--
-- `CONCURRENTLY` cannot appear in this file: Postgres rejects it inside a
-- transaction block. A concurrent build that failed leaves its index behind
-- marked invalid, which `IF NOT EXISTS` would keep, so an invalid one is
-- dropped and built again here.
--
-- The wait for the lock is bounded at ten seconds unless the session set a
-- timeout of its own: a pending SHARE lock queues every write that arrives
-- after it, so waiting on one long transaction would stall them all. Failing
-- leaves the migration unapplied and retryable.
DO $$
DECLARE
  name text;
BEGIN
  IF current_setting('lock_timeout') = '0' THEN
    PERFORM set_config('lock_timeout', '10s', true);
  END IF;
  FOREACH name IN ARRAY ARRAY['workflow_runs_retention_idx', 'workflow_runs_data_retention_idx'] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
      WHERE n.nspname = 'workflow' AND c.relname = name AND NOT i.indisvalid
    ) THEN
      EXECUTE format('DROP INDEX "workflow".%I', name);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_retention_idx" ON "workflow"."workflow_runs" ("completed_at") WHERE "completed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_data_retention_idx" ON "workflow"."workflow_runs" ("completed_at") WHERE "completed_at" IS NOT NULL AND "expired_at" IS NULL;
