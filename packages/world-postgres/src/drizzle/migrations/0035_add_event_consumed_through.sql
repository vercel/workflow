-- An in-band write's `consumedThrough`: how far the orchestrator's log reached
-- when the workflow consumed the event ahead of its commit. A replay orders
-- the log by it. NULL on every event written without one, which is every
-- event that exists before this migration. Adding a nullable column without a
-- default does not rewrite the table. `IF NOT EXISTS` because two `bootstrap`
-- processes started together can both apply a migration.
ALTER TABLE "workflow"."workflow_events" ADD COLUMN IF NOT EXISTS "consumed_through" integer;
