-- Before 5.1.0, a `run_started` that raced the run's end could move an ended
-- run back to `running`: its UPDATE set only `status`, `started_at` and
-- `updated_at`, after the terminal write had committed. The row kept its
-- completion time, output or error, and the terminal event, so it fails the
-- run schema (a pending or running run has no completion time) on every read,
-- and nothing but SQL can change it.
--
-- This puts each such run back in the status of its latest terminal event.
-- Everything else the terminal write did (its event, its hooks and locks) had
-- committed before the race, so the status is the only thing to restore. A
-- run with a completion time but no terminal event is left alone: startup
-- recovery logs and skips it.
--
-- LOCKING. Only the rows repaired are locked, and an active run is rarely one
-- of them, so the statement queues no other query on the table. The wait for
-- a row lock is still bounded at ten seconds unless the session set a timeout
-- of its own; failing leaves the migration unapplied and retryable.
DO $$
BEGIN
  IF current_setting('lock_timeout') = '0' THEN
    PERFORM set_config('lock_timeout', '10s', true);
  END IF;
END $$;
--> statement-breakpoint
UPDATE "workflow"."workflow_runs" AS "run"
SET
  "status" = (CASE "ended"."type"
    WHEN 'run_completed' THEN 'completed'
    WHEN 'run_failed' THEN 'failed'
    ELSE 'cancelled'
  END)::"workflow"."status",
  "updated_at" = now()
FROM (
  SELECT DISTINCT ON ("event"."run_id") "event"."run_id", "event"."type"
  FROM "workflow"."workflow_events" AS "event"
  JOIN "workflow"."workflow_runs" AS "active" ON "active"."id" = "event"."run_id"
  WHERE "active"."status" IN ('pending', 'running')
    AND "active"."completed_at" IS NOT NULL
    AND "event"."type" IN ('run_completed', 'run_failed', 'run_cancelled')
  ORDER BY "event"."run_id", "event"."created_at" DESC, "event"."id" DESC
) AS "ended"
WHERE "run"."id" = "ended"."run_id"
  AND "run"."status" IN ('pending', 'running')
  AND "run"."completed_at" IS NOT NULL;
