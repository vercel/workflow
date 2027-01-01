-- An in-band write's `consumedThrough`: how far the orchestrator's log reached
-- when the workflow consumed the event ahead of its commit. A replay orders
-- the log by it. NULL on every event written without one, which is every
-- event that exists before this migration. Adding a nullable column without a
-- default does not rewrite the table. `IF NOT EXISTS` because two `bootstrap`
-- processes started together can both apply a migration.
--
-- The column addition still takes a lock that queues every other query on
-- workflow_events behind it, and a transaction that has only read the table
-- holds it off. So give up after 10 seconds (unless the session set its own
-- `lock_timeout`) and leave the migration unapplied and retryable rather than
-- stall the World. The setting lasts for the migrator's transaction.
DO $$
BEGIN
  IF current_setting('lock_timeout') = '0' THEN
    PERFORM set_config('lock_timeout', '10s', true);
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "workflow"."workflow_events" ADD COLUMN IF NOT EXISTS "consumed_through" integer;
