# @workflow/world-postgres

An embedded worker and workflow system backed by PostgreSQL for multi-host self-hosted solutions.

> **This is a reference implementation.** It shows how to implement the World
> interface on top of a database and a queue, and it is a reasonable starting
> point for self-hosting. It is not a managed backend: it ships **without
> authentication**, and it is not tuned for the performance or scale properties
> of one. A production deployment typically runs workers in separate processes
> with a more robust queuing system, and **must** put its own authentication in
> front of the workflow HTTP routes. Read [Security](#security) before you
> deploy it.
>
> While some customers have been successful in deploying the Postgres World as
> is, for production use-cases, we highly recommend cloning this reference
> implementation and adapting it to your persistence, network stack, scale and
> security requirements.

## Security

The Postgres World does **not** automatically authenticate the requests that
drive workflow execution. Adding that is your responsibility, and it should be
in place before an app using this World is reachable by untrusted clients.

### Protect the queue route

`POST /.well-known/workflow/v1/flow` is where the worker delivers workflow
orchestration and queued step invocations. It is mounted in your application
like any other route, so it is publicly reachable by default, and the queue
handler, inherited from
[`@workflow/world-local`](https://github.com/vercel/workflow/tree/main/packages/world-local),
accepts any request whose `x-vqs-*` headers and queue-name prefix are
well-formed, leaving the payload itself to be validated later by the runtime
that consumes the message. There is no signature, shared secret, or caller check,
so anyone who can reach the route can forge or replay a workflow or step
invocation, including steps your application would only reach after its own
gating. Restrict it before you expose the app.

The other routes under `/.well-known/workflow/v1/` differ:

- `webhook/:token`, created by
  [`createWebhook()`](https://workflow-sdk.dev/docs/api-reference/workflow/create-webhook),
  is authorized by the token in the URL and nothing else. Use
  [`createHook()`](https://workflow-sdk.dev/docs/api-reference/workflow/create-hook)
  behind your own authenticated route and
  [`resumeHook()`](https://workflow-sdk.dev/docs/api-reference/workflow-api/resume-hook)
  when you need more than that.
- `manifest.json` responds with `404` unless the app was built with
  `WORKFLOW_PUBLIC_MANIFEST=1`. That variable is read at build time, so
  unsetting it in the runtime environment of an already-built deployment does
  not withdraw the manifest. Leave it unset outside of testing, because the
  manifest lists your workflow and step names.

### Bringing your own auth

Workflow does not prescribe an auth mechanism, so gate the flow route at the
network edge rather than inside the application:

- **Keep the flow route unreachable from outside.** By default the worker
  delivers to a loopback address (`http://localhost:{PORT}`, or
  `WORKFLOW_LOCAL_BASE_URL` when set), so in the common single-process topology
  nothing outside the container needs to reach it. Blocking external requests to
  `/.well-known/workflow/v1/flow` at your ingress, reverse proxy, or firewall
  costs you nothing, because loopback delivery never traverses that layer. Do
  not block the whole `/.well-known/workflow/` prefix if you use
  `createWebhook()`: its `webhook/:token` route sits under the same prefix and
  has to stay reachable by whoever calls it.
- **Authenticate at the proxy when the routes must cross hosts.** If your web
  tier and workers are separate deployments, require mTLS or a shared-secret
  header at the proxy in front of the application, and strip any client-supplied
  copy of that header at the edge.
- **Do not gate these paths in framework middleware.** The setup guides tell you
  to exclude `/.well-known/workflow/*` from your Next.js proxy matcher, because a
  handler that consumes the internal request body breaks execution. Adding the
  paths back in order to gate them reintroduces that failure mode.
- **Do not expect the World to present a credential.** It does not sign its
  delivery requests or attach a secret to them, so an in-application check that
  requires one will reject the World's own deliveries.

### Data at rest

This World does not currently implement `getEncryptionKeyForRun()`, so it does
not participate in Workflow's
[end-to-end encryption](https://workflow-sdk.dev/docs/how-it-works/encryption):
workflow and step inputs and return values, hook payloads and metadata, and
stream chunks are all stored in your database in readable form. A World derived
from this one can opt in by implementing that single method (see
[Custom World implementations](https://workflow-sdk.dev/docs/how-it-works/encryption#custom-world-implementations)),
which is the recommended route if your workflows carry sensitive data. Until
then, protect the database, its credentials, and its backups accordingly.

## Installation

```bash
npm install @workflow/world-postgres
# or
pnpm add @workflow/world-postgres
# or
yarn add @workflow/world-postgres
```

## Usage

### Basic Setup

The postgres world can be configured by setting the `WORKFLOW_TARGET_WORLD` environment variable to the package name:

```bash
export WORKFLOW_TARGET_WORLD="@workflow/world-postgres"
```

### Configuration

Configure the PostgreSQL world using environment variables:

```bash
# Required: PostgreSQL connection string
export WORKFLOW_POSTGRES_URL="postgres://username:password@localhost:5432/database"

# Optional: Job prefix for queue operations
export WORKFLOW_POSTGRES_JOB_PREFIX="myapp"

# Optional: Worker concurrency (default: 10)
export WORKFLOW_POSTGRES_WORKER_CONCURRENCY="10"

# Optional: Internal pg.Pool max size (default: 10)
export WORKFLOW_POSTGRES_MAX_POOL_SIZE="10"

# Optional: Seconds a running delivery's job lock may go unrenewed before
# another process redelivers the job (default: 0, off; 30 is a good value
# when more than one process shares the database, see "Crash recovery")
export WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS="30"
```

### Programmatic Usage

You can also create a PostgreSQL world directly in your code:

<!-- @skip-typecheck: incomplete code sample -->
```typescript
import { createWorld } from "@workflow/world-postgres";

const world = createWorld({
  connectionString: "postgres://username:password@localhost:5432/database",
  jobPrefix: "myapp", // optional
  queueConcurrency: 10, // optional
  maxPoolSize: 10, // optional, overrides WORKFLOW_POSTGRES_MAX_POOL_SIZE when `pool` is omitted
});

// Or pass an existing pg.Pool (shared with your app Drizzle, etc.); `world.close()` will not end it.
import { Pool } from "pg";
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// The World leaves a pool you pass to you: listen for errors, or a connection
// the server ends (a restart, a failover, an idle timeout) ends the process.
pool.on("connect", (client) =>
  client.on("error", (error) => console.error(error.message))
);
pool.on("error", () => {}); // An idle client's error, logged just above
const worldFromPool = createWorld({ pool });
```

A connection the server ends emits an `'error'` event, and an `'error'` event with no listener ends the process. When `createWorld()` creates the pool, it listens on the pool and on every client it connects, and logs one `[world-postgres] Pooled PostgreSQL connection lost` line per lost connection. It doesn't add listeners to a pool you pass, so add both yourself, as above: pg-pool listens only on idle clients, and the World holds a checked-out client across a transaction's statements.

## Configuration Options

| Option             | Type      | Default                                                                                | Description                                                                                          |
| ------------------ | --------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `connectionString` | `string`  | `process.env.WORKFLOW_POSTGRES_URL` or `'postgres://world:world@localhost:5432/world'` | Used only when `pool` is omitted, to construct an internal pool                                      |
| `maxPoolSize`      | `number`  | `process.env.WORKFLOW_POSTGRES_MAX_POOL_SIZE` or `pg.Pool` default (`10`)              | Optional. Sets the internal `pg.Pool` max size when `createWorld()` creates the pool                |
| `pool`             | `pg.Pool` | —                                                                                      | Optional. When set, used for Drizzle, Graphile Worker, and stream writes. `world.close()` does not end it, and the World adds no `'error'` listeners to it (see above). |
| `jobPrefix`        | `string`  | `process.env.WORKFLOW_POSTGRES_JOB_PREFIX`                                             | Optional prefix for queue job names                                                                  |
| `queueConcurrency` | `number`  | `10`                                                                                   | Number of concurrent active step executions per process                                              |
| `jobLockStaleSeconds` | `number` | `process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS` or `0` (off) | Seconds a running delivery's job lock may go unrenewed before another process redelivers the job. `0` turns renewal and the release of stale locks off. `30` is a good value when more than one process shares the database. See [Crash recovery](#crash-recovery). |

## Environment Variables

| Variable                               | Description                                                  | Default                                         |
| -------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------- |
| `WORKFLOW_TARGET_WORLD`                | Set to `"@workflow/world-postgres"` to use this world | -                                               |
| `WORKFLOW_POSTGRES_URL`                | PostgreSQL connection string                                 | `'postgres://world:world@localhost:5432/world'` |
| `WORKFLOW_POSTGRES_JOB_PREFIX`         | Prefix for queue job names                                   | -                                               |
| `WORKFLOW_POSTGRES_WORKER_CONCURRENCY` | Number of concurrent workers                                 | `10`                                            |
| `WORKFLOW_POSTGRES_MAX_POOL_SIZE`      | Internal `pg.Pool` max size                                  | `10`                                            |
| `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS` | Seconds a running delivery's job lock may go unrenewed before another process redelivers the job; `0` disables | `0` (off) |

When `pool` is omitted, `maxPoolSize` precedence is: `createWorld({ maxPoolSize })`, then `WORKFLOW_POSTGRES_MAX_POOL_SIZE`, then the `pg.Pool` default.

For higher worker concurrency, Graphile Worker recommends setting `maxPoolSize` to `10` or `queueConcurrency + 2`, whichever is larger.

## Database Setup

This package uses PostgreSQL with the following components:

- **graphile-worker**: For queue processing and job management
- **Drizzle ORM**: For database operations and schema management
- **pg** (node-postgres): For PostgreSQL client connections. Drizzle and Graphile Worker share a `pg.Pool`, while LISTEN uses a dedicated `pg.Client` created from the same connection options.

### Quick Setup with CLI

The easiest way to set up your database is using the included CLI tool:

```bash
# npm
npx --package=@workflow/world-postgres bootstrap

# pnpm
pnpm dlx --package @workflow/world-postgres bootstrap

# Yarn
yarn dlx --package @workflow/world-postgres bootstrap

# Bun
bunx --package @workflow/world-postgres bootstrap
```

The CLI automatically loads `.env` files and will use the connection string from:
1. `WORKFLOW_POSTGRES_URL` environment variable
2. `DATABASE_URL` environment variable
3. Default: `postgres://world:world@localhost:5432/world`

### Database Schema

The setup creates the following tables:

- `workflow_runs` - Stores workflow execution runs
- `workflow_events` - Stores workflow events
- `workflow_steps` - Stores individual workflow steps
- `workflow_hooks` - Stores webhook hooks
- `workflow_stream_chunks` - Stores streaming data chunks

You can also access the schema programmatically:

```typescript
import { runs, events, steps, hooks, streams } from '@workflow/world-postgres';
// or
import * as schema from '@workflow/world-postgres/schema';
```

Make sure your PostgreSQL database is accessible and the user has sufficient permissions to create tables and manage jobs.

### Timestamps and time zones

Every timestamp column is `timestamp with time zone`, so values are correct
whatever time zone the server or session runs in. Earlier versions used
`timestamp without time zone`: on a server outside UTC, `createdAt` came back
off by the server's UTC offset (for example 7 hours early on
`America/Los_Angeles`).

Migration 0027 converts the columns. On a server in UTC it only changes the
catalog; no table is rewritten. On a server in another time zone it also moves
the values that came from `now()` (every `created_at`, and `updated_at` on rows
never updated) from the server's local time to the instant they recorded. That
costs about one rewrite of each table (new row versions, WAL, and bloat until
vacuum), with the tables' locks held until it finishes, so plan a maintenance
window for a large database.

The migration waits at most 10 seconds for its locks (unless the session sets
its own `lock_timeout`), so a long-running transaction makes `bootstrap` fail
instead of queueing every query behind it. Run `bootstrap` again once that
transaction ends.

It assumes the `now()` values were written in the time zone of the session
that runs the migration. If your application's pool set a different session
time zone, set `workflow.legacy_timezone` to that zone for the migration. Use
`?options=-c%20workflow.legacy_timezone%3DEurope%2FBerlin` in the connection
string, or, where a pooler drops startup `options` (PgBouncer and several
hosted poolers), `ALTER DATABASE mydb SET workflow.legacy_timezone =
'Europe/Berlin'` or `ALTER ROLE myuser SET ...` before running `bootstrap`.

On a server in UTC the upgrade order does not matter: the upgraded World reads
unconverted columns correctly in any Node.js time zone, and older versions read
converted ones correctly. On a server outside UTC, stop the previous version's
workers, run the migration, then start the upgraded app. Older versions read
the converted columns shifted by the server's UTC offset, which can skip or
stretch step retry backoffs. For the same reason there is no rolling back past
0027 on such a server: the migration has no down step, and an older version
would read every converted value shifted.

## Features

- **Durable Storage**: Stores workflow runs, events, steps, hooks, and webhooks in PostgreSQL
- **Queue Processing**: Uses graphile-worker as the durable queue and executes jobs over the workflow HTTP routes
- **Durable Delays**: Re-schedules waits and retries in PostgreSQL
- **Streaming**: Real-time event streaming capabilities
- **Health Checks**: Built-in connection health monitoring
- **Configurable Concurrency**: Adjustable worker concurrency for queue processing

## Queue Behavior


- Graphile jobs are acknowledged only after the workflow or step execution finishes, or after the worker durably schedules a delayed follow-up job
- Backlog stays in PostgreSQL when all execution slots are busy
- Retry and sleep-style delays use Graphile `runAt` scheduling
- Workflow and step execution is sent through `/.well-known/workflow/v1/flow` and `/.well-known/workflow/v1/step`
- With `jobLockStaleSeconds` set, a running delivery renews its job lock, and a job whose process died is redelivered by another process after `jobLockStaleSeconds` (see below)

Deliveries for the same run may execute concurrently. A workflow request can
execute a step inline and wait for a hook wake to abort that step, so the queue
cannot hold a per-run lock for the entire request. Each queue instance coalesces
in-flight and recently completed deliveries with the same idempotency key.
Handlers must still tolerate at-least-once delivery across worker processes,
restarts, or completed-message cache eviction.

### Crash recovery

Graphile Worker on its own keeps a dead worker's job locked for 4 hours. By default (`jobLockStaleSeconds: 0`), a delivery whose process died mid-delivery is therefore recovered only by the next `start()`, which re-enqueues active runs, or after those 4 hours.

Set `jobLockStaleSeconds` (or `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS`) to turn on lock renewal. A running delivery then renews its Graphile job lock every quarter of `jobLockStaleSeconds`, and at least every 10 seconds, and every process that runs workers releases this World's flow and step jobs whose locks have gone unrenewed for `jobLockStaleSeconds`. When a process dies mid-delivery, another process redelivers its jobs within about one and a half windows: about 45 seconds at 30. `30` is a good value when more than one process shares the database. The redelivery counts the attempt the dead process used.

Use the same value on every process that shares the database. Keep it well above the longest a process can go without running its timers (synchronous work that blocks the event loop) or getting a connection from its pool. A delivery whose renewals stall past the window is redelivered while it still runs, and the original delivery is not acknowledged when it finishes. Workflow and step handlers already tolerate that at-least-once delivery.

It's off by default because of rolling upgrades. Processes on an earlier version don't renew their locks, so an upgraded process would redeliver any of their deliveries that run longer than the window, and when the earlier-version process finishes such a delivery, its acknowledgement isn't fenced on the lock holder and can delete the redelivered job's row. So turn it on only once every process that shares the database runs a version that includes `jobLockStaleSeconds`, and set the same value on all of them.

Startup recovery skips a run whose row doesn't match the run schema, logs `Skipping run <runId> in startup recovery` with the fields that failed, and recovers the other runs. A `run_started` that raced the run's end could leave such a row: an ended run back in `running`, with its completion time still set. Migration 0038 puts each of those back in the status of its terminal event.

## Troubleshooting

### A run stays `running` after a crash

Earlier versions wrote a step's `step_completed` or `step_failed` event
separately from the step row. A process that died between the two left the step
finished with no matching event, and the run never advanced. This query lists
those steps for runs still `running`:

```sql
select s.run_id, s.step_id, s.step_name, s.status
from workflow.workflow_steps s
join workflow.workflow_runs r on r.id = s.run_id
where r.status = 'running'
  and s.status in ('completed', 'failed')
  and not exists (
    select 1 from workflow.workflow_events e
    where e.run_id = s.run_id
      and e.correlation_id = s.step_id
      and e.type = 'step_' || s.status
  );
```

Upgrading does not recover these runs. Cancel each one with
`workflow cancel <run-id>`.

## Development

For local development, you can use the included Docker Compose configuration:

```bash
# Start PostgreSQL database
docker-compose up -d

# Create and run migrations
pnpm drizzle-kit generate
pnpm drizzle-kit migrate

# Set environment variables for local development
export WORKFLOW_POSTGRES_URL="postgres://world:world@localhost:5432/world"
export WORKFLOW_TARGET_WORLD="@workflow/world-postgres"
```

## Testing

Integration tests use [Testcontainers](https://testcontainers.com/) to start a PostgreSQL container. **Docker must be installed and running** before you run tests.

- **Linux/macOS**: Start the Docker daemon (e.g. `sudo systemctl start docker` or Docker Desktop).
- **WSL2**: Use Docker Desktop with WSL2 integration, or run the Docker engine inside WSL and ensure the daemon is started. Verify with `docker info`.

Then from the package directory:

```bash
pnpm build
pnpm test
```

## World Selection

To use the PostgreSQL world, set the `WORKFLOW_TARGET_WORLD` environment variable to the package name:

```bash
export WORKFLOW_TARGET_WORLD="@workflow/world-postgres"
```
