-- experimental_lock(): each key's whole `LockKeyState` (its holders, its
-- queue and its last fencing token), per app (`scope`, the World's base
-- `jobPrefix`, as for rate limits). A write on a key inserts the row (empty)
-- if missing, then locks it `FOR UPDATE` before it reads the state. Never
-- deleted, so a key's fencing tokens only ever go up. `IF NOT EXISTS` because
-- two `bootstrap` processes started together can both apply a migration.
CREATE TABLE IF NOT EXISTS "workflow"."workflow_lock_keys" (
	"scope" varchar NOT NULL,
	"key" varchar NOT NULL,
	"state" jsonb NOT NULL,
	CONSTRAINT "workflow_lock_keys_scope_key_pk" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
-- Which key each lock call of a run is on, so the run's end can close them
-- all (reclaim) without scanning every key.
CREATE TABLE IF NOT EXISTS "workflow"."workflow_lock_calls" (
	"run_id" varchar NOT NULL,
	"correlation_id" varchar NOT NULL,
	"scope" varchar NOT NULL,
	"key" varchar NOT NULL,
	CONSTRAINT "workflow_lock_calls_run_id_correlation_id_pk" PRIMARY KEY("run_id","correlation_id")
);
