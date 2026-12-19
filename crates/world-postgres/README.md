# Postgres World for Workflow Core

`workflow-sdk-world-postgres` is a native, synchronous Rust adapter for the
[Postgres World](../../packages/world-postgres/). It starts static workflows,
consumes ordinary Graphile flow jobs, verifies histories and implements the
[serial handoff contract](../world/) without linking SQLite or a language
runtime. Apply the shipping World and Graphile migrations before connecting.

Use `PostgresWorld::connect(url, base_job_prefix, deployment_id)` or supply
a connected `postgres::Client` to `PostgresWorld::new`. The URL constructor
uses system TLS with certificate verification unless the URL explicitly
sets `sslmode=disable`. Use `None` for an unpinned deployment. Import
`Reader` to call `world.replay(run_id, through, key)`. Implement
`handoff::Host` to execute workflows and claimed steps.

## Native queue

`world.start(Start { workflow, arguments, runtime, spec_version, namespace }, resolve_key)`
commits the run, slot counter, input event and first Graphile job atomically.
Supply a positional array and a resolver from run ID to an optional 32-byte
key. `runtime` selects the compatible TypeScript VM (`node` or `quickjs`).
`world.work_once(&names, namespace, max_steps, resolve_key, &mut host)`
claims one eligible message for a registered workflow or returns `None`.
The [Python worker guide](../../docs/content/core/postgres-worker.mdx)
walks through a complete delivery.

The queue adapter targets Graphile Worker 0.16's default schema. It locks
the job and claims the SDK delivery lease in one transaction. Writes,
acknowledgement and retry check the job's lock holder. Renewal runs every
10 seconds. A Rust job abandoned for five minutes is eligible for redelivery.
Lease release requeues any messages left by a TypeScript runner. A callback
error fails the delivery with backoff and propagates to the caller.

Register workflows with inline steps, joins of steps, sleeps and one-shot
hooks, and terminal success or failure. The worker can consume first attempts
that TypeScript dispatched as separate Graphile jobs. Use the original
worker for forced wakes, named queues and invoke mode.

For a one-shot hook, call `world.prepare_resume(token, value, namespace)`
and check `prepared.run_id()` before `world.send_resume(&prepared)`.
The sender needs only the published recipient for encrypted runs. It
rechecks ownership under the run lock and commits the out-of-band event
and a fresh Graphile wake together. Retry with the same handle and a
connection to the same deployment. An exact match returns the original
slot even after hook cleanup. A conflicting submission fails.

A native sender or TypeScript `resumeHook` can commit while a sibling step is running.
The writer locks the job and run, checks the in-band counter, and reads
only the new physical slots. It commits the outcome after matching hook
receipts. Any other displacement rolls the transaction back.

The [application failure channel](../world/README.md#application-failures)
records `step_failed` at the claimed attempt. An uncaught workflow error
commits `run_failed` with `USER_ERROR`, releases hooks and waits, and
returns `Action::Failed`. The worker acknowledges the job. Redelivery after
the step rejection replays that rejection without re-executing the body.

## Background steps and retries

For a `step_created` dispatched by TypeScript, the worker matches the job
key and recorded creation before claiming the pending, attempt-zero row.
It sets `started_at` once. The background start and result advance only
the physical cursor. On a workflow wake, `Action::Dispatched` means
the remaining step bodies belong to their queue jobs.

An inline `step_retrying` commits its pending entity, error, absolute
deadline and first Graphile job together. The SDK's step ID and hashed
name form the job key. The worker accepts a registered retry message with
`stepAttempt > 1` under that key. The committed history determines the
actual attempt and input. A later orchestration wake repairs missing sends
without replacing delayed or in-flight jobs.

The worker holds a job lock and a run lease during the retry. An early
delivery or further retry moves `run_at` on the same job, preserving
message identity and delivery count. A terminal step queues a separate
workflow delivery. If the final attempt crashed, `step_failed` names the
refused next attempt. The row still counts only actual starts. See the
[retry example](../../docs/content/core/postgres-worker.mdx#retry-a-step).

## Bounded parallel execution

Implement the shared [concurrent host contract](../world/README.md#parallel-steps)
to overlap independent steps. Each group fits both the executor width and
the remaining `max_steps` budget. The delivery writes each outcome as it
arrives under the same job, run and cursor checks. A continuation keeps
the logical message ID under a new Graphile job key, so even a smaller
worker can recover several open claims across deliveries.

## Durable sleeps

`wait_created`, its `workflow_waits` row and a delayed Graphile job commit
together. `Action::Sleeping` carries the absolute deadline in milliseconds.
The queue's `run_at` is the current hop's instant. Long waits use the SDK's
deadline grid (23 hours by default, configured with
`WORKFLOW_WAIT_CONTINUATION_MAX_DELAY_SECONDS`).

An intermediate hop returns `JobResult::forwarded_until` without taking
the run lease, resolving a key or entering the guest. A final hop takes
the lease and replays the log. If early, it schedules a new attempt in
the acknowledgement transaction. If due, it commits `wait_completed`
before waking the coroutine. Both Postgres workers read each other's
timer messages and CBOR dates.

Each new sleep in a group gets a durable job even when the delivery
yields after one step. On a wake from a TypeScript timer chain the
adapter checks for a live job for the next wait and its deadline. It
creates a missing successor in the completion transaction and preserves
any intermediate hop or early re-arm already in the queue.

## Manual delivery

Pause the deployment's workers for `handoff::deliver`. This path rejects
existing delivery leases. The reader requires the current `workflow` schema,
slot IDs, CBOR frames, and matching app, job and deployment stamps. The
writer requires the standard `graphile_worker` schema. It checks both
cursors, materializes the step or terminal state and updates a recovery
job in one transaction. No transaction spans a guest or step callback.
An interrupted inline claim can run again on the stock worker.

See the [manual Python walkthrough](../../docs/content/core/postgres.mdx).

## Integration checks
To exercise the full integration fixture, use a fresh **test** database
in `WORKFLOW_TEST_POSTGRES_URL` and an installed build of the workspace:

```sh
pnpm exec turbo run build --filter=workflow --filter=@workflow/world-sim --filter=@workflow/world-postgres
uv build --wheel --python 3.12 --out-dir target/python-wheels crates/python
export WORKFLOW_VM=node WORKFLOW_SPEC_VERSION=9
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_postgres_worker.py target/pg-worker
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_postgres_parallel.py target/pg-parallel
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_postgres_failures.py target/pg-failures
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_postgres_retries.py target/pg-retries
node crates/bench/postgres-handoff.mjs start target/pg-check --check
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_handoff.py target/pg-check --postgres
node crates/bench/postgres-handoff.mjs finish target/pg-check --check
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl --with 'psycopg[binary]==3.3.10' python -I crates/python/check_handoff.py target/pg-check --postgres --verify
```

The fixture applies the shipping migrations. `psycopg` independently
inspects the database and injects contention; the SDK does not require it.
