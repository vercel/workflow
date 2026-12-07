-- experimental_lock(): each call keeps what it asked for (`concurrency`,
-- `lease_ttl_ms`) and, once it ended, how (`closed_reason`, the
-- `fencing_token` it got, `closed_at_ms`) on its own row, for as long as its
-- run lives, instead of in its key's state. A key's row then holds only its
-- open calls and its last fencing token, so a write on a busy key costs the
-- same however many calls the key has seen, and a retry, a replay or a late
-- release of a call still finds its answer. `IF NOT EXISTS` because two
-- `bootstrap` processes started together can both apply a migration.
ALTER TABLE "workflow"."workflow_lock_calls" ADD COLUMN IF NOT EXISTS "concurrency" integer;
--> statement-breakpoint
ALTER TABLE "workflow"."workflow_lock_calls" ADD COLUMN IF NOT EXISTS "lease_ttl_ms" bigint;
--> statement-breakpoint
ALTER TABLE "workflow"."workflow_lock_calls" ADD COLUMN IF NOT EXISTS "closed_reason" varchar;
--> statement-breakpoint
ALTER TABLE "workflow"."workflow_lock_calls" ADD COLUMN IF NOT EXISTS "fencing_token" bigint;
--> statement-breakpoint
ALTER TABLE "workflow"."workflow_lock_calls" ADD COLUMN IF NOT EXISTS "closed_at_ms" bigint;
