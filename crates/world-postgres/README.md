# Postgres World for Workflow Core

`workflow-sdk-world-postgres` is a native, synchronous Rust adapter for
**existing** runs in the [TypeScript Postgres World](../../packages/world-postgres/).
It supports read-only replay and the [serial handoff contract](../world/)
without linking SQLite or a language runtime. The TypeScript SDK still owns
migrations, run admission, workers and recovery.

Use `PostgresWorld::connect(url, base_job_prefix, deployment_id)` or supply
a connected `postgres::Client` to `PostgresWorld::new`. The URL constructor
uses system TLS with certificate verification unless the URL explicitly
sets `sslmode=disable`. Use `None` for an unpinned deployment. Import
`Reader` to call `world.replay(run_id, through, key)`. Implement
`handoff::Host` and pass `&mut world` to `handoff::deliver` for writes.

Pause the deployment's workers for handoff. Rust rejects a delivery lease
but does not own one. The reader requires the current `workflow` schema,
slot IDs, CBOR frames, and matching app, job and deployment stamps. The
writer requires the standard `graphile_worker` schema. It checks both
cursors, materializes the step or terminal state and updates a recovery
job in one transaction. No transaction spans a guest or step callback.
An interrupted inline claim can run again on the stock worker.

See the [Python walkthrough](../../docs/content/core/postgres.mdx).
To exercise the full integration fixture, use a fresh **test** database
in `WORKFLOW_TEST_POSTGRES_URL` and an installed build of the workspace:

```sh
pnpm exec turbo run build --filter=workflow --filter=@workflow/world-sim --filter=@workflow/world-postgres
uv build --wheel --python 3.12 --out-dir target/python-wheels crates/python
export WORKFLOW_VM=node WORKFLOW_SPEC_VERSION=9
node crates/bench/postgres-handoff.mjs start target/pg-check --check
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_handoff.py target/pg-check --postgres
node crates/bench/postgres-handoff.mjs finish target/pg-check --check
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_handoff.py target/pg-check --postgres --verify
```

The fixture applies the shipping migrations. `psycopg` independently
inspects the database and injects contention; the SDK does not require it.
