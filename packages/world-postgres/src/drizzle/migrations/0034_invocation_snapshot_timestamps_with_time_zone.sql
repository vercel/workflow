-- Store the invocation and snapshot timestamps as `timestamp with time zone`
-- on databases whose 0027 predates those tables.
--
-- The 4.4 release line shipped an 0027 that converts every table it had, which
-- did not include `workflow_invocations` (0020) or `workflow_snapshots` (0025).
-- A database set up by 4.4 records 0027 as applied, so upgrading it applies
-- 0020 and 0025 afterwards and leaves their columns `timestamp without time
-- zone`, while every other database got them converted by this release line's
-- 0027. This finishes the conversion the same way 0027 does: convert with the
-- session in UTC, then move each value that came from `now()` from the zone the
-- defaults were written in to the instant it recorded. See 0027 for how that
-- zone is chosen. `expired_at` is left as it is, as in 0027.
--
-- Where the columns are already converted (every database whose 0027 covered
-- these tables) this does nothing and takes no lock.
DO $$
DECLARE
  session_zone text := current_setting('TimeZone');
  legacy_zone text := coalesce(
    nullif(current_setting('workflow.legacy_timezone', true), ''),
    current_setting('TimeZone')
  );
BEGIN
  IF current_setting('lock_timeout') = '0' THEN
    PERFORM set_config('lock_timeout', '10s', true);
  END IF;

  IF (
    SELECT atttypid FROM pg_attribute
    WHERE attrelid = '"workflow"."workflow_invocations"'::regclass
      AND attname = 'created_at'
  ) <> 'timestamptz'::regtype THEN
    PERFORM set_config('TimeZone', 'UTC', true);
    ALTER TABLE "workflow"."workflow_invocations"
      ALTER COLUMN "created_at" TYPE timestamp with time zone,
      ALTER COLUMN "responded_at" TYPE timestamp with time zone,
      ALTER COLUMN "expired_at" TYPE timestamp with time zone;
    IF legacy_zone <> 'UTC' THEN
      UPDATE "workflow"."workflow_invocations" SET
        "created_at" = timezone(legacy_zone, timezone('UTC', "created_at")),
        "responded_at" = timezone(legacy_zone, timezone('UTC', "responded_at"))
      WHERE timezone(legacy_zone, timezone('UTC', "created_at")) <> "created_at"
        OR timezone(legacy_zone, timezone('UTC', "responded_at")) <> "responded_at";
    END IF;
  END IF;

  IF (
    SELECT atttypid FROM pg_attribute
    WHERE attrelid = '"workflow"."workflow_snapshots"'::regclass
      AND attname = 'created_at'
  ) <> 'timestamptz'::regtype THEN
    PERFORM set_config('TimeZone', 'UTC', true);
    ALTER TABLE "workflow"."workflow_snapshots"
      ALTER COLUMN "created_at" TYPE timestamp with time zone;
  END IF;

  PERFORM set_config('TimeZone', session_zone, true);
END $$;
