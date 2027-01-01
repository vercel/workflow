-- experimental_lock() priority: each lock call's head start in its key's
-- queue, in whole seconds from -600 to 600, part of what the call asked for
-- (a repeat of the call with another priority is refused). NULL is 0, so a
-- call recorded before priorities reads as one without, and a call with
-- priority 0 is recorded exactly as before. A nullable column with no default
-- is a catalog-only change: no table rewrite. `IF NOT EXISTS` because two
-- `bootstrap` processes started together can both apply a migration.
ALTER TABLE "workflow"."workflow_lock_calls" ADD COLUMN IF NOT EXISTS "priority" integer;
