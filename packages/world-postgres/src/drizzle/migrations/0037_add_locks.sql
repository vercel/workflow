-- experimental_lock(): each key's `LockKeyState` (its open calls, its queue
-- place counter and its last fencing token), per app (`scope`, the World's
-- base `jobPrefix`, as for rate limits). A write on a key inserts the row
-- (empty) if missing, then locks it `FOR UPDATE` before it reads the state.
-- Never deleted, so a key's fencing tokens only ever go up. `IF NOT EXISTS` because
-- two `bootstrap` processes started together can both apply a migration.
CREATE TABLE IF NOT EXISTS "workflow"."workflow_lock_keys" (
	"scope" varchar NOT NULL,
	"key" varchar NOT NULL,
	"state" jsonb NOT NULL,
	CONSTRAINT "workflow_lock_keys_scope_key_pk" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
-- Each lock call of a run: which key it is on, so the run's end can close
-- them all (reclaim) without scanning every key; what it asked for
-- (`concurrency`, `lease_ttl_ms`, both `bigint` so any safe integer fits);
-- and, once it ended, how (`closed_reason`, the `fencing_token` it got,
-- `closed_at_ms`), for as long as its run lives, instead of in its key's
-- state. A key's row then holds only its open calls
-- and its last fencing token, so a write on a busy key costs the same however
-- many calls the key has seen, and a retry, a replay or a late release of a
-- call still finds its answer.
CREATE TABLE IF NOT EXISTS "workflow"."workflow_lock_calls" (
	"run_id" varchar NOT NULL,
	"correlation_id" varchar NOT NULL,
	"scope" varchar NOT NULL,
	"key" varchar NOT NULL,
	"concurrency" bigint NOT NULL,
	"lease_ttl_ms" bigint NOT NULL,
	"closed_reason" varchar,
	"fencing_token" bigint,
	"closed_at_ms" bigint,
	CONSTRAINT "workflow_lock_calls_run_id_correlation_id_pk" PRIMARY KEY("run_id","correlation_id")
);
