-- runs.list({ attributes }) matches with `attributes @> $1::jsonb`, which a
-- jsonb_path_ops GIN index serves. `IF NOT EXISTS` because two `bootstrap`
-- processes started together can both apply a migration.
CREATE INDEX IF NOT EXISTS "workflow_runs_attributes_index" ON "workflow"."workflow_runs" USING gin ("attributes" jsonb_path_ops);
