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

To deploy it, follow the quickstart and the production walkthrough in the
[Postgres World docs](https://workflow-sdk.dev/worlds/postgres-production).
They cover topology, database requirements, migrations, run pinning, route
restrictions, crash recovery, retention, encryption and observability, in that
order. This README is the package reference.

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

Without encryption keys, workflow and step inputs and return values, hook
payloads and metadata, and stream chunks are stored in your database in
readable form, so protect the database, its credentials, and its backups
accordingly.

To store them encrypted with Workflow's
[end-to-end encryption](https://workflow-sdk.dev/docs/how-it-works/encryption),
set `WORKFLOW_POSTGRES_ENCRYPTION_KEYS` (or the `encryptionKeys` option) to a
JSON list of root keys, each with the run creation time from which it applies
(an ISO 8601 time with `Z` or a UTC offset):

```bash
# Generate a root key with: openssl rand -base64 32
export WORKFLOW_POSTGRES_ENCRYPTION_KEYS='[{ "id": "k1", "from": "2027-01-15T00:00:00Z", "key": "<base64 root key>" }]'
```

- **Per-run keys.** Each run derives its own AES-256 key from the root key with
  HKDF-SHA256 and the run ID, so every process derives the same key without I/O.
- **Cutoffs.** A run uses the newest entry whose `from` is at or before the
  creation time in its run ID. Runs created before the oldest entry stay
  unencrypted, and an entry with `"key": null` stores the runs in its window
  unencrypted. Rotate by adding an entry; remove an entry only when you no
  longer need to read the runs created in its window.
- **Rollout.** A process without the list still starts, and fails any
  encrypted run it picks up, so set each new entry's `from` to a time after
  every process sharing the database has loaded it, such as a day after the
  deploy.
- **Moving off a wrapper module.** A World module that adds
  `getEncryptionKeyForRun()` with the same HKDF derivation can be replaced by
  this list without losing access to existing runs. Rename its variable to
  `WORKFLOW_POSTGRES_ENCRYPTION_KEYS`, and give every `from` a `Z` or UTC
  offset: a time without one stops the World from starting.
- **Every process needs the list,** including the
  [CLI](https://workflow-sdk.dev/docs/observability) and the web UI when they
  should decrypt. `createWorld()` throws on a malformed list.

For another key scheme, such as a root key unwrapped through a KMS, pass a
`getEncryptionKeyForRun(runId, context)` function to `createWorld()` instead.
It returns a run's 32-byte key, or `undefined` to store the run unencrypted.

### The web UI

The observability UI (`@workflow/web`) reads every run in the database, and can
cancel, recreate and wake runs and resume hooks. Self-hosted, it serves only
loopback clients (a browser on the same machine, `kubectl port-forward`) until
you set `WORKFLOW_WEB_AUTH`:

- `jwt`: verify a token on every request against your JWKS, issuer and
  audience, for a reverse proxy or another application's server that attaches
  its own signed token (for example an OIDC token from your hosting or CI
  platform);
- `oidc`: sign people in with your OpenID Connect provider;
- `none`: no authentication, behind access control of your own.

`WORKFLOW_WEB_READ_ONLY=1` refuses every change. See
[Self-hosting the web UI with the Postgres World](https://workflow-sdk.dev/worlds/self-hosted-web-ui#postgres-world-and-kubernetes)
for running it against this World, with a Kubernetes example; the same page
lists every variable and the reverse-proxy setup. The Helm chart runs it with its `web` values (see
[Kubernetes](#kubernetes)).

## Installation

```bash
npm install @workflow/world-postgres
# or
pnpm add @workflow/world-postgres
# or
yarn add @workflow/world-postgres
```

## Usage

### Basic setup

The PostgreSQL World can be configured by setting the `WORKFLOW_TARGET_WORLD` environment variable to the package name:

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

# Optional: Pin each run to the deployment that started it (an image tag or commit SHA)
export WORKFLOW_POSTGRES_DEPLOYMENT_ID="v1.2.3"

# Optional: Worker concurrency (default: 50)
export WORKFLOW_POSTGRES_WORKER_CONCURRENCY="50"

# Optional: Internal pg.Pool max size (default: 10)
export WORKFLOW_POSTGRES_MAX_POOL_SIZE="10"

# Optional: Let the application coordinate shutdown (default: false)
export WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN="1"

# Optional: How long world.close() lets running deliveries finish (default: 5000)
export WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS="60000"

# Optional: Maximum Hook minimum retention in days (default: 30)
export WORKFLOW_POSTGRES_HOOK_RETENTION_LIMIT_DAYS="30"

# Optional: Root keys for end-to-end encryption of workflow payloads
# (default: unset, payloads are stored unencrypted; see "Data at rest")
export WORKFLOW_POSTGRES_ENCRYPTION_KEYS='[{ "id": "k1", "from": "2027-01-15T00:00:00Z", "key": "<base64 root key>" }]'

# Optional: Seconds a running delivery's job lock may go unrenewed before
# another process redelivers the job (default: unset, which releases only
# spec 9 run-lease jobs of renewing holders after 300s; 30 is a good value
# when more than one process shares the database, see "Crash recovery")
export WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS="30"
```

### Programmatic usage

You can also create a PostgreSQL world directly in your code:

<!-- @skip-typecheck: incomplete code sample -->
```typescript
import { createWorld } from "@workflow/world-postgres";

const world = createWorld({
  connectionString: "postgres://username:password@localhost:5432/database",
  jobPrefix: "myapp", // optional
  queueConcurrency: 50, // optional
  maxPoolSize: 10, // optional, overrides WORKFLOW_POSTGRES_MAX_POOL_SIZE when `pool` is omitted
});

// Or pass an existing pg.Pool (shared with your app Drizzle, etc.); `world.close()` will not end it.
import { handleConnectionErrors } from "@workflow/world-postgres";
import { Pool } from "pg";
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// The World leaves a pool you pass to you: without these listeners, a
// connection the server ends (a restart, a failover, an idle timeout) ends
// the process.
handleConnectionErrors(pool);
const worldFromPool = createWorld({ pool });
```

A connection the server ends emits an `'error'` event, and an `'error'` event with no listener ends the process. When `createWorld()` creates the pool, it listens on the pool and on every client it connects, and logs one `[world-postgres] Pooled PostgreSQL connection lost` line per lost connection. It doesn't add listeners to a pool you pass, so call `handleConnectionErrors(pool)` on it, as above, before its first query. It adds the same listeners and logs the same line, and stays quiet once `pool.end()` is called; pass `{ isClosing }` to silence it from an earlier point in your shutdown.

### Application-managed shutdown

By default, Graphile Worker responds automatically when the application is asked to shut down. If your application already coordinates shutdown, set `WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN=1` when selecting the package with `WORKFLOW_TARGET_WORLD`, or set `applicationManagedShutdown: true` when calling `createWorld()` directly. Await `world.close()` from your shutdown path so Graphile Worker cannot terminate the process as soon as its queue stops, before your application finishes closing dependent resources:

```typescript
import { createWorld } from '@workflow/world-postgres';

const world = createWorld({
  connectionString: process.env.DATABASE_URL!,
  applicationManagedShutdown: true,
});

await world.start();
```

Use this option only when your application or framework has its own shutdown hook. Handle cleanup errors there and await `world.close()` first, then close the workflow HTTP server and any caller-owned `pg.Pool`.

Closing the world stops the queue from accepting new jobs and waits for active jobs. After `shutdownGraceMs` (`WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS`, 5000 by default), it aborts any workflow HTTP request that is still pending. Set it a little below the time your platform gives a stopping process, such as a Kubernetes pod's `terminationGracePeriodSeconds`, less what your shutdown hook needs around `world.close()`: a step running past it is aborted and runs again on another process. Graphile Worker then unlocks the same row through its normal failure handling. Graphile counts a delivery attempt when it claims the row, so the aborted delivery consumes that attempt and is retried only if its Graphile attempt budget remains. A one-attempt or final-attempt job is unlocked but not retried. The shutdown handler does not create a replacement row.

An aborted HTTP request does not guarantee that its server-side handler stopped, so workflow and step handlers must continue to tolerate at-least-once execution. Keep the workflow HTTP routes and any caller-owned pool available until `world.close()` resolves.

## Configuration options

| Option             | Type      | Default                                                                                | Description                                                                                          |
| ------------------ | --------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `connectionString` | `string`  | `WORKFLOW_POSTGRES_URL`, `DATABASE_URL`, `POSTGRES_URL`, or `'postgres://world:world@localhost:5432/world'` | Used only when `pool` is omitted, to construct an internal pool                                      |
| `directConnectionString` | `string` | `WORKFLOW_POSTGRES_DIRECT_URL`, then `DATABASE_URL_UNPOOLED` or `POSTGRES_URL_NON_POOLING` (when using `DATABASE_URL` / `POSTGRES_URL`) | Optional direct or session-mode connection string for the World's shared `LISTEN`/`NOTIFY` client (Supabase, Neon, PlanetScale Postgres) |
| `preparedStatements` | `boolean` | `WORKFLOW_POSTGRES_PREPARED_STATEMENTS` (`0`/`false` disables), otherwise `true` | Set to `false` behind transaction-mode poolers that disallow prepared statements (such as Supabase's shared Supavisor pooler on port 6543) |
| `maxPoolSize`      | `number`  | `process.env.WORKFLOW_POSTGRES_MAX_POOL_SIZE` or `pg.Pool` default (`10`)              | Optional. Sets the internal `pg.Pool` max size when `createWorld()` creates the pool                |
| `pool`             | `pg.Pool` | Not applicable                                                                         | Optional. When set, used for Drizzle, Graphile Worker, and stream writes. `world.close()` does not end it, and the World adds no `'error'` listeners to it (see above). |
| `jobPrefix`        | `string`  | `process.env.WORKFLOW_POSTGRES_JOB_PREFIX` or `'workflow_'`                            | Optional prefix for queue job names. Use a distinct prefix per application sharing a database. |
| `deploymentId`     | `string`  | `process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID`                                           | Pins each run to the deployment that started it: each deployment claims and recovers only its own runs, and messages for another deployment's runs are routed to it. |
| `queueConcurrency` | `number`  | `process.env.WORKFLOW_POSTGRES_WORKER_CONCURRENCY` or `50`                             | Number of concurrent active step executions per process. A parent workflow awaiting `returnValue` of a child it started suspends on a system hook and holds no slot, but a `returnValue` polled inside a step holds one until the child run terminates, so cover the peak number of those in flight. |
| `pollInterval`     | `number`  | `process.env.WORKFLOW_POSTGRES_POLL_INTERVAL_MS` or `500`                              | Milliseconds between idle job fetches per worker. |
| `applicationManagedShutdown` | `boolean` | `WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN=1`, otherwise `false` | Whether the application coordinates shutdown and awaits `world.close()` instead of Graphile Worker responding automatically. |
| `shutdownGraceMs` | `number` | `process.env.WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS` or `5000` | Milliseconds `world.close()`, or Graphile Worker's own signal handler, lets running deliveries finish before it aborts them. See [Application-managed shutdown](#application-managed-shutdown). |
| `skipWorkers` | `boolean` | `WORKFLOW_POSTGRES_SKIP_WORKERS=1`, otherwise `false` | Run no workers in this process: it can start, resume, cancel and read runs, but claims no jobs and doesn't recover interrupted runs at startup. Its runs execute on processes with workers on the same database, `jobPrefix` and `deploymentId` (when one is set); a run this process created but didn't enqueue is queued by a running one after one to two minutes, or when one of them starts. |
| `encryptionKeys` | `{ id: string; from: string \| Date \| number; key: string \| Uint8Array \| null }[]` | `process.env.WORKFLOW_POSTGRES_ENCRYPTION_KEYS`, or unset: no encryption | Root keys for end-to-end encryption. Each run uses the newest entry whose `from` is at or before its creation time and derives its own key with HKDF; runs created before the oldest entry, or under a `null` key, are stored unencrypted. See [Data at rest](#data-at-rest). |
| `getEncryptionKeyForRun` | `(runId: string, context?: { deploymentId?: string }) => Promise<Uint8Array \| undefined>` | Not applicable | Resolves a run's 32-byte key for key schemes `encryptionKeys` doesn't cover. Every process must return the same key for a run. Can't be combined with `encryptionKeys` or `WORKFLOW_POSTGRES_ENCRYPTION_KEYS`. |
| `jobLockStaleSeconds` | `number` | `process.env.WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS`, or unset: renew every delivery and release only spec 9 run-lease jobs of renewing holders after 300 s | Seconds a running delivery's job lock may go unrenewed before another process redelivers any of this World's jobs. `0` turns renewal and the release of stale locks off. `30` is a good value when more than one process shares the database. See [Crash recovery](#crash-recovery). |
| `dataRetentionDays` | `number` | `process.env.WORKFLOW_POSTGRES_DATA_RETENTION_DAYS`, or unset: kept | Days after a run finishes until its data is deleted. See [Data retention](#data-retention). |
| `metadataRetentionDays` | `number` | `process.env.WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS`, or unset: kept | Days after a run finishes until the run and all its rows are deleted. See [Data retention](#data-retention). |

## Environment variables

| Variable                               | Description                                                  | Default                                         |
| -------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------- |
| `WORKFLOW_TARGET_WORLD`                | Set to `"@workflow/world-postgres"` to use this world | -                                               |
| `WORKFLOW_POSTGRES_URL`                | PostgreSQL connection string (pooled or direct)              | `DATABASE_URL`, `POSTGRES_URL`, or `'postgres://world:world@localhost:5432/world'` |
| `WORKFLOW_POSTGRES_DIRECT_URL`         | Direct/session connection string for shared `LISTEN` and `bootstrap` | `DATABASE_URL_UNPOOLED` or `POSTGRES_URL_NON_POOLING` (when using `DATABASE_URL`/`POSTGRES_URL`) |
| `WORKFLOW_POSTGRES_PREPARED_STATEMENTS` | Set to `0` or `false` to disable named prepared statements in storage and Graphile Worker | `true` (`1`) |
| `WORKFLOW_POSTGRES_JOB_PREFIX`         | Prefix for queue job names, and the scope of startup recovery | `workflow_`                                     |
| `WORKFLOW_POSTGRES_DEPLOYMENT_ID`      | Pins each run to the deployment that started it | unset |
| `WORKFLOW_POSTGRES_WORKER_CONCURRENCY` | Number of concurrent workers                                 | `50`                                            |
| `WORKFLOW_POSTGRES_POLL_INTERVAL_MS`   | Milliseconds between idle job fetches per worker             | `500`                                           |
| `WORKFLOW_POSTGRES_MAX_POOL_SIZE`      | Internal `pg.Pool` max size                                  | `10`                                            |
| `WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN` | Set to `1` when the application coordinates shutdown and awaits `world.close()` | unset (`false`) |
| `WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS` | Milliseconds `world.close()` lets running deliveries finish before it aborts them | `5000` |
| `WORKFLOW_POSTGRES_SKIP_WORKERS` | Set to `1` to run no workers in this process: it sends work, which processes with workers on the same database, job prefix and deployment ID execute | unset (`false`) |
| `WORKFLOW_POSTGRES_HOOK_RETENTION_LIMIT_DAYS` | Maximum Hook minimum retention in days | `30` |
| `WORKFLOW_POSTGRES_ENCRYPTION_KEYS` | JSON list of `{ "id", "from", "key" }` root keys (base64, 32 bytes) for end-to-end encryption; see [Data at rest](#data-at-rest) | unset (no encryption) |
| `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS` | Seconds a running delivery's job lock may go unrenewed before another process redelivers the job; `0` disables | unset: 300 s, spec 9 run-lease jobs only |
| `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` | Days after a run finishes until its data is deleted; the run is kept and reads back as expired | unset (kept) |
| `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS` | Days after a run finishes until the run and all its rows are deleted | unset (kept) |

Every option you leave out of `createWorld()` falls back to its environment variable, and an option you pass wins over it, so a module that passes only `getEncryptionKeyForRun` keeps the deployment's job prefix, deployment ID and `WORKFLOW_POSTGRES_SKIP_WORKERS`. When `pool` is omitted, `maxPoolSize` precedence is: `createWorld({ maxPoolSize })`, then `WORKFLOW_POSTGRES_MAX_POOL_SIZE`, then the `pg.Pool` default.

For higher worker concurrency, Graphile Worker recommends setting `maxPoolSize` to `10` or `queueConcurrency + 2`, whichever is larger.

## Database setup

This package uses PostgreSQL with the following components:

- **Graphile Worker**: For queue processing and job management
- **Drizzle ORM**: For database operations and schema management
- **pg** (node-postgres): For PostgreSQL client connections. Drizzle and Graphile Worker share a `pg.Pool`, while LISTEN uses a dedicated `pg.Client` created from the same connection options.

### Quick setup with CLI

Set up your database with the included CLI tool:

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

The runtime World loads the pooled query connection string from:
1. `WORKFLOW_POSTGRES_URL` environment variable
2. `DATABASE_URL` environment variable
3. `POSTGRES_URL` environment variable
4. `WORKFLOW_POSTGRES_DIRECT_URL` environment variable
5. Default: `postgres://world:world@localhost:5432/world`

When available, `bootstrap` and the World's shared `LISTEN`/`NOTIFY` client use `WORKFLOW_POSTGRES_DIRECT_URL` (or `DATABASE_URL_UNPOOLED` / `POSTGRES_URL_NON_POOLING` when paired with `DATABASE_URL` / `POSTGRES_URL`).

### Migrating from code

`migrateDatabase` runs the same migrations as `bootstrap` from your own code,
for example on server startup or over a `pg.Pool` with custom authentication:

```typescript
import { migrateDatabase } from '@workflow/world-postgres';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migrateDatabase(pool); // or a connection string
```

Processes that call it at the same time take turns, so every replica can call
it before `start()`. Given a pool, it leaves the pool open and takes its lock
on one extra connection made with the pool's settings and client class. If
your build bundles `@workflow/world-postgres`, copy the package's
`src/drizzle/migrations` folder into the build output and pass its path as
`migrationsFolder`.

### Database schema

The setup creates two schemas:

- `workflow`: the World's tables. Runs, events, steps, hooks, waits and stream
  chunks hold run state; the rest are bookkeeping for delivery leases, job
  locks, rate limits, start hooks, invocations, VM snapshots and retention
  tombstones.
- `graphile_worker`: Graphile Worker's job queue.

You can also access the schema programmatically:

```typescript
import { runs, events, steps, hooks, streams } from '@workflow/world-postgres';
// or
import * as schema from '@workflow/world-postgres/schema';
```

`workflow.workflow_runs.spec_version` is `varchar` (the other tables'
`spec_version` columns are `integer`), so Postgres compares it as text, where
`'10' < '9'`. Cast it when you query it in SQL: `spec_version::integer`.

Make sure your PostgreSQL database (12 or later) is accessible and the user has sufficient permissions to create tables and manage jobs. `start()` also applies Graphile Worker's migrations, so the app's role needs the same access to `graphile_worker` as `bootstrap`.

Connect directly, through a session-mode pooler, or with a split pooled + direct configuration. On platforms that expose both a transaction-mode pooler and a direct/session endpoint (Supabase `:6543`/`:5432`, Neon `-pooler`/unpooled, PlanetScale Postgres `:6432`/`:5432`), set `WORKFLOW_POSTGRES_DIRECT_URL` (or `directConnectionString`, or rely on auto-discovered `DATABASE_URL_UNPOOLED` / `POSTGRES_URL_NON_POOLING`) so all of the World's `LISTEN` channels share one persistent connection on the direct endpoint and `bootstrap` migrates over it. Behind a transaction pooler that disallows prepared statements (such as Supabase's shared Supavisor pooler on port `6543` or PgBouncer with `max_prepared_statements = 0`), set `WORKFLOW_POSTGRES_PREPARED_STATEMENTS=0` (or `preparedStatements: false`). `bootstrap` and `migrateDatabase` work through either mode.

### Timestamps and time zones

Every timestamp column is `timestamp with time zone`, so values are correct
whatever time zone the server or session runs in. Earlier versions used
`timestamp without time zone`: on a server outside UTC, `createdAt` came back
off by the server's UTC offset (for example 7 hours early on
`America/Los_Angeles`).

Migration 0027 converts the columns. On a server in UTC it only changes the
catalog and rebuilds one small partial index, `workflow_invocations_pending`;
no table is rewritten. On a server in another time zone it also moves the
values that came from `now()` (every `created_at`, `updated_at` on rows never
updated, and `workflow_invocations.responded_at`) from the server's local time
to the instant they recorded. That costs about one rewrite of each table (new
row versions, WAL, and bloat until vacuum), with the tables' locks held until
it finishes, so plan a maintenance window for a large database.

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

### Data retention

Finished runs are kept until you turn retention on. Each of these is off by
default and counts from when the run finished:

- `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` (`dataRetentionDays`): deletes the
  run's data the way `experimental_retention: 0` does at finish. Payloads are
  cleared, the VM snapshot is deleted and `expired_at` is set; the rows stay.
- `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS` (`metadataRetentionDays`):
  deletes the run and every row of it. A run with a hook whose token is still
  retained is kept until that retention ends.

A sweep (`src/retention-sweep.ts`) enforces them every 5 minutes on Graphile
Worker's cron, which adds one job per tick for every process sharing the
database. Any process of the app with workers and retention set claims it, so
set the same values on all of them. Each app sweeps only the runs stamped with
its job prefix, and runs with no prefix. A deleted run leaves a tombstone in
`workflow_swept_runs`, so that a start still queued for it cannot create it
again and a stream producer still open cannot write to it. Tombstones are
kept: a pinned deployment's queued jobs can arrive whenever its workers come
back. Each is the run's ID and a timestamp. Earlier versions don't check
tombstones, so turn metadata retention on only once every process of the app
runs this version, including the workers kept for older pinned deployments.
Migration 0035 adds the app stamp, the tombstone
table and the two partial indexes on `workflow_runs.completed_at` the sweep
scans; on a large table, build the indexes with `CREATE INDEX CONCURRENTLY`
first, as the migration describes.

After a retained Hook's run ends and its deadline passes, reads treat the Hook
as absent and its token can be reused. Without metadata retention, the expired
`workflow_hooks` row remains until the token is reused.

## Kubernetes

The package includes an optional Helm chart for Kubernetes in its `chart` directory. It pins each run to its image tag and keeps older releases' worker pods until their runs finish, scales each version's workers to zero, and prunes them. See [`chart/README.md`](./chart/README.md), including the optional web UI Deployment.

## Features

- **Durable storage**: Stores workflow runs, events, steps, hooks, and webhooks in PostgreSQL
- **Queue processing**: Uses Graphile Worker as the durable queue and executes jobs over the workflow HTTP routes
- **Durable delays**: Reschedules waits and retries in PostgreSQL
- **Streaming**: Real-time event streaming capabilities
- **Health checks**: Built-in connection health monitoring
- **Configurable concurrency**: Adjustable worker concurrency for queue processing

## Queue behavior

- Graphile jobs are acknowledged only after execution finishes, or after the worker durably schedules a delayed follow-up job
- Backlog stays in PostgreSQL when all execution slots are busy
- Retry and sleep-style delays use Graphile `runAt` scheduling
- Workflow orchestration and queued step execution are both sent through `/.well-known/workflow/v1/flow`
- A running delivery renews its job lock, and a job whose process died is redelivered by another process: a spec 9 run's orchestrator job after 300 seconds by default, any job after `jobLockStaleSeconds` when it is set (see below)

### Crash recovery

Graphile Worker on its own keeps a dead worker's job locked for 4 hours. A running delivery therefore renews its Graphile job lock every quarter of the stale window, and at least every 10 seconds, and every process that runs workers releases jobs whose locks have gone unrenewed for that window.

By default (`jobLockStaleSeconds` unset), the window is 300 seconds and the release covers only the jobs that own a spec 9 run's delivery lease (its orchestrator deliveries, and invoke mode's executor lane) whose holder registered as renewing. A worker registers in `workflow.workflow_job_lock_holders` (migration 0030, applied by `bootstrap`) before its delivery runs. A spec 9 run whose worker was killed mid-delivery thus continues within about 8 minutes (one and a half windows). A job held by a process on an earlier version is never released this way, so the default is safe during a rolling upgrade, and other jobs are recovered by the next `start()`, which re-enqueues active runs other than ones parked on a hook or a wait, or after Graphile Worker's 4 hours. A run that looks parked is still re-enqueued while a worker holds one of its orchestrator jobs locked: on a spec 8 run, whose deliveries are not serialized, a delivery that completes clears the run's owed wake even while a newer delivery of the run is still running, so the locked job is what shows that delivery may have been cut off. Without migrations 0030 and 0031, deliveries still run and renew, but nothing is released; a warning names the migration.

Startup recovery skips a run whose row doesn't match the run schema, logs `Skipping run <runId> in startup recovery` with the fields that failed, and recovers the other runs. Before 5.1.0, a `run_started` that raced the run's end could leave such a row: an ended run back in `running`, with its completion time still set. Migration 0038 puts each of those back in the status of its terminal event.

`start()` creates a run and queues its first job in separate writes. If only the queue write fails, `start()` throws, but the run exists, `pending` with no job. Every process that runs workers looks for such runs about once a minute, across all deployments of the app, and queues those `pending` for over 60 seconds. A `start()` that reported a queue failure can therefore still run its workflow one to two minutes later, so a caller that retries a plain `start()` can get two runs. To avoid that, call `start({ hook })` with the same token on every attempt: while the first run holds the token, a retry throws `HookConflictError` naming that run. On a spec 8 run, a queue write that succeeds only after the run was recovered (over a minute late) delivers the start a second time, and the run's first inline steps can run twice.

There is no age limit: a run stranded long ago is queued too, so cancel it first if it should not run. A run created before 5.6.0 is left out, and is queued when a worker of its own deployment starts.

Set `jobLockStaleSeconds` (or `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS`) to release every job of this World, whoever holds it, after that many seconds. When a process dies mid-delivery, another process redelivers its jobs within about one and a half windows: about 45 seconds at 30. `30` is a good value when more than one process shares the database. The redelivery counts the attempt the dead process used. In invoke mode, the release covers the run's executor jobs too.

Use the same value on every process that shares the database. Keep it well above the longest a process can go without running its timers (synchronous work that blocks the event loop) or getting a connection from its pool. A delivery whose renewals stall past the window is redelivered while it still runs, and the original delivery is not acknowledged when it finishes, even when the process that released it uses a shorter window than the delivery's own (as while the value is being changed across processes). Workflow and step handlers already tolerate that at-least-once delivery.

Setting it is a choice to make after a rolling upgrade. Processes on an earlier version don't renew their locks, so an upgraded process would redeliver any of their deliveries that run longer than the window, and when the earlier-version process finishes such a delivery, its acknowledgement isn't fenced on the lock holder and can delete the redelivered job's row. So set it only once every process that shares the database runs a version that includes `jobLockStaleSeconds`, and set the same value on all of them. `0` turns renewal and release off entirely.

A database outage (a failover, a restart, a server moving to another host) doesn't leave a run waiting for the stale window. A delivery that loses its connection while it checks for a coalesced wake (when the error proves no wake was cleared) or releases its run's delivery lease retries until the database is back, fenced on the worker holding the job lock. When Graphile Worker gives up a worker because a transient database failure kept it from recording the outcome of the worker's job, the queue unlocks that job, so it's redelivered within a poll interval rather than after Graphile Worker's 4 hours. A worker whose job claim loses its connection may have locked a job it never hears about: the queue unlocks every job still locked under that worker's id, holding the workers' next claims until the unlock lands, so the job is delivered once the database answers again.

### Experimental synchronous invocation

Enable synchronous hook-input delivery with `WORKFLOW_POSTGRES_INVOKE=1` when
using `WORKFLOW_TARGET_WORLD`, or pass `enableInvoke: true` to `createWorld()`.
Invocation is off by default.

Apply the database migrations before running the upgraded World, including when
invocation is disabled, because hook deduplication and data purging use new
columns. Upgrade producers and workers together, using matching versions and the
same job prefix and namespace. Migration 0022 versions stored responses so values
from earlier previews keep their original meaning.

With invocation enabled, the World advertises `capabilities.invoke`.
`resumeHook()` sends the hook input to the run's executor, which validates the
input, writes the hook event, and responds. The response confirms that processing
has finished; workflow user code may consume the event later.

The World calls the SDK handler with `{ runId, invoke: true, requestId, input }`
and stores its response as an `InvocationOutcome`. `invoke()` returns the value
or throws the restored Workflow error with its diagnostic fields. Invocation
results are response data, including any `timeoutSeconds` property.

A terminal error, such as a missing hook or an input-identity conflict, is stored
as the request's outcome. Retrying that identity returns the stored error while
the result is retained. Transient or unrecognized failures leave the input pending
and cause Graphile to retry the workflow execution job. Failure to store or read
a response leaves the caller's outcome unknown. Earlier event writes may have
committed in either case.

Postgres stores inputs and responses in `workflow.workflow_invocations`. The
input is inserted into `workflow_invocations` and a request is enqueued in
Graphile in the same transaction. Retrying a retained input also enqueues a
workflow execution request, even when its response is already stored. This lets
the runner check committed events if a previous runner stopped after responding
but before replaying them.

Reuse an `idempotencyKey` with the same payload when retrying an invocation.
Without a key, each call creates a new input.

With invocation disabled (the default), deliveries for the same run may execute
concurrently. A workflow request can execute a step inline and wait for a hook
wake to abort that step, so the queue cannot hold a per-run lock for the entire
request. Each queue instance coalesces in-flight and recently completed deliveries
with the same idempotency key: a job whose key another delivery in the process is
running waits for it, and is acknowledged without delivery only if that delivery
completed. Handlers must still tolerate at-least-once delivery
across worker processes, restarts, or completed-message cache eviction.

With invocation enabled, each Graphile worker pool registers two task
identifiers. A task identifier selects a handler. A run's delivery lease
(`workflow.workflow_run_delivery_leases`, see [HOW_IT_WORKS.md](./HOW_IT_WORKS.md#serializing-a-runs-deliveries-run-leases))
controls which jobs can execute concurrently. The default job prefix produces
these names:

| Task identifier | Work | Run lease |
| --- | --- | --- |
| `workflow_flows_executor` | Start or resume workflow execution | Takes the run's lease |
| `workflow_flows` | Step execution and health checks | None |

One job holds a run's lease at a time across worker processes; a delivery that
finds it held leaves its message for the holder, which re-adds it when it
releases. Different runs, step jobs, and health checks can execute concurrently.
`queueConcurrency` limits the total active Graphile jobs per worker process
across both task identifiers and defaults to **50**.

While a workflow execution job is active, the World passes pending invocation
inputs to the SDK handler, including while inline steps wait. After an execution
returns, the World checks for idle time or an expired 120s input-intake budget.
Before acknowledging the job, the World stops reading new inputs, finishes any
input already being processed, and replays events committed since the previous
replay began. A later job can resume the run in another process.

A workflow execution request is the HTTP request sent by a Graphile
`workflow_flows_executor` job to start or resume a run. An invocation is an input
submitted through `world.invoke()` and stored in `workflow_invocations`. One
workflow execution request can process several invocations.

Before processing pending inputs, the HTTP receiver verifies the execution
request against Graphile's `jobs` view. The worker supplies the job ID, worker ID,
and attempt through private HTTP headers. The receiver requires a locked job
with matching metadata and the executor task identifier, that owns the run's lease.
Application-supplied headers cannot replace this metadata. Step jobs and health
checks process their own work without reading pending invocation rows.

Updated workers move legacy orchestration jobs to the executor task before
acknowledging them, preserving message identity and the remaining attempt budget.
Updated HTTP receivers also reroute unmarked legacy requests. Older workers
cannot enforce these checks, so upgrade participating workers together.

Verification happens when the request enters the receiver. A handler that keeps
running after Graphile reclaims its job can still write events; this
implementation does not fence those writes.

The Postgres World reads pending inputs in pages of 32. One dedicated
`LISTEN/NOTIFY` connection per World instance signals new inputs and responses.
The connection opens when needed. Notifications contain hashed identifiers;
readers fetch payloads and results from the table.

Notifications commit with their associated writes. Readers track changes across
each query and reread after subscribing or reconnecting, covering writes that
arrived before the subscription became active.

Use a database connection that supports sessions for `LISTEN`. Transaction
pooling alone cannot maintain that subscription. When notifications are
unavailable, readers poll at 1s intervals and connection retries use a 1s backoff.
The World logs notification failure and recovery once per transition, excluding
payloads and connection details.

| Setting or limit | Value |
| --- | --- |
| Default response-wait timeout | 30s, configurable with `timeoutMs` |
| Maximum encoded input size | 1 MiB |
| Maximum encoded outcome size | 1 MiB |
| Pending-input page size | 32 rows |

A timeout ends the caller's wait without canceling processing or establishing
its outcome. Closing the World aborts local response waits and closes input
readers and the notification connection.

Postgres implements `hookResumeDedup` with a durable resume ID and payload digest.
Retrying the same identity reuses the committed hook event, including after hook
disposal or run completion. Reusing the identity with a different payload is
rejected.

The hook event and response are written in separate operations. If storing the
response fails, deduplication lets a retry recover the event's result. Step code
remains responsible for making its external side effects safe to retry.

`$retention: 0` purges invocation inputs, results, and fingerprints with the run's
other user data. An expiry marker lets waiting callers and retries receive a 410
error with code `INVOCATION_DATA_EXPIRED`. Writers lock and recheck the run so
late writes cannot restore purged data. A caller can receive this expiry error
after its hook event committed if the result expires before the caller reads it.
The migration also clears invocation data for runs that already expired or ended
with zero retention.

The experimental implementation has these remaining limitations:

- Results outside zero-retention purging have no automatic cleanup.
- A handler can continue writing after Graphile aborts or reclaims its job.
- Requests are not routed to a compatible deployment when workers run different code versions.

The database integration tests use the built core runtime. Build core before
running `pnpm exec vitest run test/invoke.test.ts` from `packages/world-postgres`.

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

# Generate a migration after changing src/drizzle/schema.ts
pnpm drizzle-kit generate

# Apply the migrations the way `bootstrap` does
pnpm build && pnpm db:push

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

## World selection

To use the PostgreSQL world, set the `WORKFLOW_TARGET_WORLD` environment variable to the package name:

```bash
export WORKFLOW_TARGET_WORLD="@workflow/world-postgres"
```

## Spec 9

Spec 9 and 10 runs (spec 10 is the default for new runs, and is spec 9 with rate limits; `WORKFLOW_SPEC_VERSION=8` opts out) run their orchestrator deliveries one at a time under the run's delivery lease (`workflow.workflow_run_delivery_leases`, migration 0031), with or without invocation, and publish their keyed messages with the `unsafe_dedupe` job key mode. A worker killed mid-job keeps the lease, through its locked job, until another process releases the job, by default after 300 seconds unrenewed (see [Crash recovery](#crash-recovery)); the job's redelivery takes the lease back. Earlier versions used a Graphile named queue per run, whose rows Graphile never deletes and locks on every poll, so throughput fell as runs accumulated. Every process with workers removes the empty per-run queues those versions left, about once a minute, up to 20,000 at a time. See [world-postgres on spec 9 runs](https://github.com/vercel/workflow/blob/main/packages/core/src/runtime/spec9/README.md#first-party-worlds).

- **Live event feed.** Every committed event write of a spec 9 run sends a `NOTIFY` on `workflow_run_events` after its transaction commits, and `events.subscribe` delivers the run's new events to a running orchestrator from one shared `LISTEN` connection per process, read from the table in slot order. A delivery with nothing left to run then lingers on the feed while it waits on a background step (`WORKFLOW_ORCHESTRATOR_LINGER_MS`) or an open hook (`WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS`), 5 seconds each by default, or until a sleep due within that window (`WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS`) ends, so a burst of step outcomes or hook resumes, or a loop of short sleeps, is handled by one warm delivery. The feed does not deliver a `resumeHook()` resume (a `hook_received` with a `resumeId`): it ends there, so a delivery that is only waiting stops lingering, and the resume's wake, which carries its timing, consumes and measures it. A lingering delivery holds a worker slot, so at most half of a process's `queueConcurrency` slots keep a live feed at once (none at `queueConcurrency: 1`); past that, a delivery polls the log instead of lingering. The `LISTEN` connection needs a database connection that supports sessions, as for streams.
- **Coalescing.** An orchestrator delivery that finds the run's lease held leaves its message on the lease and completes. When the holder finishes, it runs the handler again in the same worker for a wake left there (neither a start message nor a legacy `hookInput` resume, which are re-added as jobs instead), up to 32 times, instead of delivering each one. A re-run reports the next `deliveryCount`, the same `attempt` and the same `invocationStartedAt`, and carries the `hookResumeTiming` of a hook wake it absorbed, so the resume it consumes is measured (`workflow.resume.total_ms`). A handoff (`{ timeoutSeconds: 0 }`) passes the lease to its continuation, in the same transaction that adds it.
- **Delivery cap.** A spec 9 orchestrator's `{ timeoutSeconds: n > 0 }` (a redelivery after the in-band fence refused its write) carries `attempt` over, so a run refused on every pass fails with `MAX_DELIVERIES_EXCEEDED` instead of looping. A step's retry in place still starts `attempt` over.
- **Unstamped messages.** An orchestrator message without a spec stamp (an older SDK's `resumeHook()` or `cancel()` during a rolling upgrade) is checked against the run's stored `spec_version` when a worker takes it. For a spec 9 run, it is stamped with that version and re-added, so it takes the run's lease and waits for the run's live delivery instead of running beside it.

Every run's keyed step messages, spec 8 included, use `unsafe_dedupe`: a step message sent again while its job is locked or in retry backoff adds no second job. With `preserve_run_at`, a spec 8 step message sent again while its job was being delivered (spec 8 republishes a delivery's step messages after a failed send) added a second job, and another worker ran the step body a second time.
