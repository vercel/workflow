-- The retention sweep (`retention-sweep.ts`):
--
-- - `workflow_runs.app_prefix`: the base job prefix of the World that created
--   the run, the app whose sweep may delete it. Null on existing runs, which
--   the sweep scopes by `job_prefix`. Adding a nullable column without a
--   default rewrites nothing.
-- - `workflow_swept_runs`: a tombstone for each run the sweep deleted, which
--   refuses a queued start that would create the run again and stream
--   chunks written after it. The sweep deletes tombstones once nothing can
--   arrive for their runs.
--
-- And two indexes, with which the sweep finds the finished runs whose data or
-- rows are past their retention, oldest first. Both hold finished runs only,
-- so neither grows with the active ones:
--
-- - `workflow_runs_retention_idx`: every finished run, for the deletion of a
--   run and its rows.
-- - `workflow_runs_data_retention_idx`: finished runs whose data is still
--   there (`expired_at` unset), for the deletion of their data. A run leaves
--   it once its data is deleted, so that scan does not grow with the runs
--   already handled.
--
-- LOCKING. Adding the column takes an ACCESS EXCLUSIVE lock on
-- `workflow.workflow_runs` for an instant. Building an index takes a SHARE lock on `workflow.workflow_runs`,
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
-- The wait for either lock is bounded at ten seconds unless the session set a
-- timeout of its own: a pending SHARE lock queues every write that arrives
-- after it (and a pending ACCESS EXCLUSIVE lock every read too), so waiting
-- on one long transaction would stall them all. Failing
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
CREATE INDEX IF NOT EXISTS "workflow_runs_data_retention_idx" ON "workflow"."workflow_runs" ("completed_at") WHERE "completed_at" IS NOT NULL AND "expired_at" IS NULL;--> statement-breakpoint
ALTER TABLE "workflow"."workflow_runs" ADD COLUMN IF NOT EXISTS "app_prefix" varchar;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow"."workflow_swept_runs" (
	"run_id" varchar PRIMARY KEY NOT NULL,
	"swept_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_swept_runs_swept_at_idx" ON "workflow"."workflow_swept_runs" ("swept_at");
