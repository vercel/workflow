# How PostgreSQL World Works

This document explains the architecture and components of the PostgreSQL world implementation for workflow management.

This implementation is using [Drizzle Schema](./src/drizzle/schema.ts) that can be pushed or migrated into your PostgreSQL schema and backed by [node-postgres](https://node-postgres.com/) (`pg`). `createWorld` uses a single `pg.Pool` for Drizzle and graphile-worker (via `pgPool`), and a dedicated `pg.Client` for LISTEN/NOTIFY derived from the same connection options. You may pass your own pool to share query connections with application code.

If you want to use any other ORM, query builder or underlying database client, you should be able to fork this implementation and replace the Drizzle parts with your own.

## Job Queue System

```mermaid
graph LR
    Client --> PG[graphile-worker queue]
    PG --> Worker[Embedded Worker]
    Worker --> HTTP[Combined flow HTTP route]
    HTTP --> Handler[Workflow Handler]

    PG -.-> F["${prefix}flows<br/>(orchestration and steps)"]
```

Jobs include retry logic (3 attempts), idempotency keys, durable delayed rescheduling, and configurable worker concurrency (default: 10).

## Streaming

Real-time data streaming via **PostgreSQL LISTEN/NOTIFY**:

- Stream chunks stored in `workflow_stream_chunks` table
- `pg_notify` triggers sent on writes to `workflow_event_chunk` topic
- Subscribers receive notifications and fetch chunk data
- ULID-based ordering ensures correct sequence
- One long-lived dedicated `LISTEN` client, with an in-process EventEmitter for distributing events to multiple subscribers

## Spec 9 runs

### Live event feed

`events.subscribe` (`src/run-events.ts`) is the live feed a spec 9 orchestrator listens on while it runs inline steps or lingers:

- After a spec 9 event write commits, the writer sends `pg_notify('workflow_run_events', runId)` for every spec 9 run it committed an event to, outside the write's transaction and without awaiting it, like the run-terminal `NOTIFY`. A `NOTIFY` inside the transaction could fail the write itself. A forced `hook_created` also announces the run it took the token from, whose log got `hook_disposed{forceClaimedBy}` in the same transaction.
- A subscription listens on one shared `LISTEN` connection per process. For each announcement of its run it reads the log after the last slot it delivered (`events.list` with `resolveData: 'all'`) and delivers what continues the slot sequence, each slot once. It stops at a hole (a position not committed yet) until a later announcement fills it. The notification is a signal only, so a duplicated or merged `NOTIFY` changes nothing.
- A dropped `LISTEN` connection ends every live subscription through `onError`, and so does a failed read; the runtime falls back to its log-tail poll. The connection reconnects for later subscriptions.
- A subscription ends (`onError`) at a hook resume another writer made with `resumeHook()` (a `hook_received` with a `resumeId`) instead of delivering it. The resume's wake carries its producer's timing (`hookResumeTiming`), where the runtime starts its hook-resume latency measurement; a delivery that picked the resume up from the feed would consume it without that timing. With the feed ended, a delivery that is only waiting stops lingering and acknowledges, and the wake (delivered, or coalesced into that delivery's re-run) consumes the resume and measures it. The workflow's own `hook_received` (an `AbortController` abort) carries no `resumeId` and is delivered.
- A subscription past half of the process's `queueConcurrency` (rounded down, so none at `queueConcurrency: 1`) is refused through `onError`. While its feed is live, an orchestrator with nothing left to run lingers on it, holding its worker slot, so the cap keeps lingering deliveries from taking every slot while their own background steps wait for one.

### Serializing a run's deliveries: run leases

A spec 9 run's orchestrator deliveries, and invoke mode's executor deliveries, never overlap across workers and processes: each takes the run's delivery lease before it calls the handler (`src/run-lease.ts`). The in-band fence in storage is the other half of the single-writer guarantee. Step messages, health checks and the messages of earlier runs take no lease.

The lease is a row in `workflow.workflow_run_delivery_leases` (migration 0031) that exists only while a delivery drives the run. It names the Graphile job that owns it, and is live while that job exists and can still run: locked, or unlocked with attempts left. So a crashed holder's redelivery, the same job, takes its lease back, and the lease needs no expiry or renewal of its own. A job that completed without releasing, or used its last attempt, no longer owns it, and the next delivery takes it over.

A delivery that finds the lease live leaves its message on the row and completes without calling the handler:

- **Wake.** An orchestrator message a later delivery covers, because every producer commits what it is for (a step outcome, a `hook_received`, a cancellation) before it sends it, and a delivery reads the log. The row keeps one. A wake carrying a hook resume's timing (`hookResumeTiming`) replaces one without; later wakes are dropped.
- **Deferred.** A message no later delivery covers: a start message carrying `runInput` (its `run_created` may not be committed yet), or a legacy resume carrying `hookInput`. The row keeps them in order, up to 100. A delivery that finds the list full leaves nothing: it re-adds its own message as a job, delayed by half its age (1 to 60 seconds), so a burst for one run neither grows its row without bound nor makes the owner's release re-add an unbounded backlog.

An invoke executor wake (one per `invoke()` submission) is a wake: the invocations are in `workflow_invocations`, and any later executor delivery reads them all, so the row keeps one however many arrive. It takes the slot over from an ordinary wake, since only an executor delivery drives the mailbox, and is re-added on release rather than re-run in place. The delivery that wake starts can therefore be the only wake several invocations have, so an executor delivery does not end while an invocation it read is still to be delivered: one that is being delivered is waited for, however long it takes, and the delivery then goes on to the next (`src/executor.ts`). Once it has stopped reading the mailbox, it looks once more, and leaves a new wake if an invocation is still there.

When the owner's delivery acknowledges, it takes the wake left on the row, if any, and calls the handler again with the next `deliveryCount`, the same `attempt` and the same `invocationStartedAt`. It repeats while it finds one, up to `MAX_COALESCED_RERUNS` (32). A re-run's body is the delivery's own message with the `hookResumeTiming` (and trace context) of the wake it took, and never its own timing again, so a coalesced resume's latency is measured once, by the re-run that consumes it (`rerunBody`). Coalescing is not used on invoke mode's executor lane, whose deliveries also drive the run's invocation mailbox. `takeWake` is fenced on the worker holding the job lock. It clears the wake in the statement that returns it, so it is retried only when the statement was never sent: connecting failed (whatever the socket error, `EHOSTUNREACH` included), or the error only arises before sending (`ECONNREFUSED`, `57P03`, a connect timeout). The same socket error on an open connection may follow a commit that cleared the wake, so that one, like `57P01` or "Connection terminated unexpectedly", falls through to the lease release and fails the job, whose redelivery covers a wake that was cleared.

Releasing deletes the row and re-adds as jobs whatever is still left on it (the deferred messages, and a wake past the re-run cap), in one transaction, so nothing left for the owner is lost between the two. A release that loses its database connection (a failover, a restart) is retried, 100 ms doubling to 5 s apart (with jitter), for up to the stale window (300 seconds when renewal is off), while the delivery's lock is still renewed. Otherwise a delivery whose release fails would fail its job, and if Graphile Worker could not record that failure either, the job would stay locked and the run's messages would wait on its lease until the stale-lock sweep. A retry is safe: the release is fenced on both `owner_job_id` and the worker holding the job's lock (`locked_by`), so neither a retry after a commit whose reply was lost nor a late retry after the job was swept and redelivered to another worker can touch a successor's lease. A delivery that reschedules (`{ timeoutSeconds: n > 0 }`) or fails releases too. A handoff (`{ timeoutSeconds: 0 }`) instead passes the lease, with what is left on it, to its continuation's job, so the run's other deliveries keep waiting for the continuation rather than starting between the two. The continuation is added and handed the lease in one transaction (`RunLeases.handoff`), so no worker sees it before it owns the lease: one that took it in between would find the lease held, leave its message and complete, and the lease would pass to a job that no longer exists. The transfer is fenced on `locked_by` like the release, so a delivery whose job was swept and redelivered under the same job id cannot hand its successor's lease away; its continuation is still added, and leaves its message on the successor's lease like any other delivery. The continuation's job also gets priority `-1` (Graphile takes the lowest priority first, then the earliest `run_at`).

A delivery that leaves its message on a lease acknowledges its own job, so the lease row is the message's only copy until the owner releases it. An owner that can no longer run (its job completed without releasing, or it was killed on its last attempt, so the stale-lock sweep unlocked a job Graphile will not run again) would strand it until the run's next message took the lease over. Every process with a runner therefore recovers such leases about once a minute, across every deployment sharing the database, since a pinned deployment whose workers scaled to zero runs no process of its own: it deletes each row and re-adds what was left on it as jobs, in one transaction (`RunLeases.recoverOrphans`).

Each lease operation is one primary-key row statement, and a release with nothing left on it is a single `DELETE`. Graphile named queues, which earlier versions used for this, cost more as runs accumulated: Graphile never deletes a named queue's row, and its `get_job` locks every available queue row on each poll.

The rows those versions left behind (`<task>:<runId>` and `<task>:<runId>:executor`, one per run) are removed by the same once-a-minute pass that recovers orphaned leases (`src/legacy-job-queues.ts`), up to 20,000 a pass in batches of 1,000. A row is removed only while it is unlocked and no job is in its queue, and rows another session has locked are skipped, so the removal never waits on Graphile Worker; only an `add_job` for one of the queues being removed waits, for that one batch. A process on an earlier version still adding jobs to per-run queues during a rolling upgrade recreates the row when it adds one. One interleaving cannot be fenced without locking the whole table: Graphile's `add_job` makes sure the queue row exists, without locking it, then inserts the job with that row's id, with no foreign key between them, so a removal that does not see that job yet (it commits after the removal read the queue as empty) leaves a job naming a queue that no longer exists, which `get_job` never picks up. The pass therefore also moves this World's jobs whose queue no longer exists out of it, on a process's first pass and on the five after any pass that removed a row. Such a job then runs outside a named queue, as this version's jobs all do; a process on an earlier version that picks up an executor job outside its run's queue transfers it back there.

A wake is coalesced only once a worker has picked its job up and found the lease held. A wake still waiting for a worker when the owner releases is delivered on its own, which is equally correct.

If the table is missing (migration 0031 not applied), the lease is skipped with one warning, and a run's deliveries are not serialized; the in-band fence still refuses an overlapping delivery's writes. Invoke mode's executor admission requires the table.

### Unstamped orchestrator messages

An orchestrator message without a spec stamp (`runInput.specVersion`, `runContext.specVersion` or `runSpecVersion`) does not say it needs the run's lease. When a worker takes one, it reads the run's `spec_version`; for a spec 9 run it re-adds the message stamped with that version, carrying its attempt and delivery counts, and completes the original job without delivering it. The stamped job takes the run's lease when it runs.

## Setup

Call `world.start()` to initialize graphile-worker workers. When `.start()` is called, workers begin listening to graphile-worker queues. When a job arrives, the worker executes the queue message over the workflow HTTP routes and awaits completion before acknowledging the Graphile job.

When the runtime returns `{ timeoutSeconds }`, the worker schedules a new Graphile job with a future `runAt` time before finishing the current task.

The worker sends workflow orchestration and queued step messages to the combined `.well-known/workflow/v1/flow` endpoint.

That endpoint is not authenticated: the queue HTTP handler is inherited from `@workflow/world-local` and checks the `x-vqs-*` header shape and the queue-name prefix, but never the caller, so restricting the route is left to the deployment. The payload is validated later, by the runtime that consumes the message. See [Security](./README.md#security).

In **Next.js**, the `world.start()` call needs to be added to `instrumentation.ts|js` to ensure workers start before request handling. Use `workflow/runtime` for `getWorld` (same as the testing server and other framework plugins):

```ts
// instrumentation.ts

if (process.env.NEXT_RUNTIME !== "edge") {
  import("workflow/runtime").then(async ({ getWorld }) => {
    // start listening to the jobs.
    const world = await getWorld();
    await world.start?.();
  });
}
```

## Retention sweep

`dataRetentionDays` and `metadataRetentionDays` (`WORKFLOW_POSTGRES_DATA_RETENTION_DAYS`, `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS`) are enforced by a sweep (`src/retention-sweep.ts`), a Graphile task named by the base job prefix (`${jobPrefix}retention_sweep`, without the deployment) that Graphile Worker's cron adds every 5 minutes. The cron records each tick in `_private_known_crontabs`, so one job is added per tick however many runners share the database, and any runner of the app with retention set claims it. Nothing is registered when both are unset.

A finished run's age is `now() - completed_at` on the database clock. The sweep first deletes the runs past the metadata retention, oldest first, in transactions of 100: it locks the run rows (`FOR UPDATE SKIP LOCKED`), deletes every row keyed by them, then the runs. Locking the run first is what the late-write guards rely on, as for the zero-retention purge: they take the run's row lock, so they wait for the deletion and then find no run. A step still running when its run finished does not take that lock: it updates its step row, then inserts its event, in one transaction. The sweep therefore deletes steps, hooks and waits before events, at READ COMMITTED: a write that holds its row makes the step deletion wait, and the events deletion, a later statement, sees its event; a write that comes after finds its row gone and is refused. A repeated `run_cancelled`, which inserts an event on a finished run, does it under the run's share lock, which the sweep's `SKIP LOCKED` passes over. A run with a hook whose `token_retention_until` has not passed is skipped: a hook whose run row is gone reads as owned by a live run and would hold its token forever. Then it deletes the data of runs past the data retention with `purgeRunUserData`, the zero-retention purge, which leaves the rows and stamps `expired_at`. The data pass runs whatever the two retentions: with a data retention at or above the metadata retention, it reaches only the runs kept for a retained hook token, whose data is still deleted on time.

Each sweep stops starting batches after a minute and leaves the rest to the next tick. Two sweeps running at once (a tick that outlasts the next one) split the work: the deletion skips locked runs and the data deletion is idempotent. A deadlock with a late write skips the batch until the next tick; a data batch that a deadlock left short ends the sweep rather than selecting the same runs again.

Each deleted run leaves a tombstone in `workflow_swept_runs`, written in the deleting transaction. With the run row gone, nothing else records that the run finished, and two things can still arrive for it: a queued start that carries the run's input (a kickoff in retry backoff, say), whose `run_started` would take the resilient start path and create the run again, and stream chunks from a producer still open. The resilient start checks the tombstone after finding the run missing, so a sweep that deleted it has committed its tombstone too. Any event whose run is missing then checks for a tombstone and, finding one, is refused as it would be on a terminal run: `RunExpiredError` for `run_started`, a bare `step_started` and `hook_received`, `EntityConflictError` for transitions and for creating a step, hook or wait. `step_completed` and `step_retrying` skip the run read, so they check when their step is missing. Without the check, a late message would create rows under a run that no longer exists, rows the sweep would never reach again. Only an event that finds its run or step missing pays for it. A direct `run_created` does not check: `start()` mints a new run ID for it, and the check would add a query to every start. A stream write that finds the run missing, `close()` included, checks the tombstone in its own transaction after the insert and rolls back if there is one: the insert's `FOR SHARE` read of the run waits for the deleting transaction, then sees no row, while its snapshot predates the tombstone. Reads blank the chunks of a swept run as they do an expired one's. Tombstones are never deleted: a kickoff in retry backoff can wait about 16 days, and a pinned deployment's jobs wait, attempts untouched, for as long as its workers are down, so no age bounds what can still arrive. Each is a run ID and a timestamp (`swept_at`, for an operator who knows no queued job of the run can remain). Versions before these checks recreate a swept run from its queued start and write to its streams, so metadata retention is safe only once no process of an earlier version holds the app's jobs.

The scope is the runs the app created: those whose `app_prefix` (stamped at creation, migration 0035) is the base prefix. A run created before that column existed is scoped by `job_prefix`: the base prefix, or the base prefix and the run's own deployment ID (a pinned deployment's effective prefix) unless that ID is the unpinned `postgres` (an unpinned app with the prefix `${base}postgres_` would match otherwise), plus runs with neither stamp. Two partial indexes on `completed_at` (migration 0035) serve the two scans: one over finished runs, one over finished runs whose data is still there, so neither scan grows with the runs already handled.

## Crash recovery

graphile-worker 0.16 sets a job's `locked_at` once, when a worker claims it, and only resets locks older than a fixed 4 hours. On its own, a worker that dies mid-delivery would keep its job locked for 4 hours, and a healthy delivery that runs longer than that would be reset and delivered twice.

Unless `jobLockStaleSeconds` is `0`, the queue renews the lock of every delivery it is running (`src/job-lease.ts`): one batched `UPDATE` of `graphile_worker._private_jobs.locked_at`, and of the job's named queue in `_private_job_queues` (for a job an earlier version put in a per-run named queue), fenced on the worker that claimed it, every quarter of `jobLockStaleSeconds` and at least every 10 seconds. Every process with a running Graphile runner also runs Graphile Worker's own stale-lock reset with that window, scoped to this World's task identifiers so that other applications sharing the `graphile_worker` schema keep their locks. Both statements use the database clock.

What the reset covers depends on the policy (`resolveJobLeasePolicy`):

- `jobLockStaleSeconds` unset (the default): a 300 second window, and only jobs of this World's tasks that own a run's delivery lease (a spec 9 run's orchestrator deliveries and invoke mode's executor lane; see [Serializing a run's deliveries](#serializing-a-runs-deliveries-run-leases)) whose `locked_by` is in `workflow.workflow_job_lock_holders`. A worker registers there before its first delivery, again every hour, and on a renewal tick if that failed. A process on an earlier version (5.1.0 renews only with the window set) never registers, so its long deliveries are not released under it and its unfenced acknowledgement cannot delete a redelivery's row. Rows of workers that hold no job and have not registered for a day are deleted by the sweep, at most once an hour. A missing table (migration 0030 or 0031 not applied) is logged once; deliveries and renewal do not depend on it.
- `jobLockStaleSeconds` above `0`: that window, and every job of this World's tasks, whoever holds it.
- `0`: no renewal and no reset.

A renewal that no longer finds its job means the job was released for redelivery, and the delivery then fails instead of completing when it finishes. Graphile Worker completes a job with a delete that is not fenced on the lock holder, so completing could delete a successor's row, whereas failing is fenced and changes nothing. A delivery therefore acknowledges itself before Graphile Worker does: it deletes its job only while its worker still holds the lock, and unlocks the job's named queue if an earlier version put it in one, as Graphile Worker's completion does. Graphile Worker's completion then finds no row. If the statement finds the job no longer held, the delivery fails instead. A statement that fails in flight (a dropped connection) is retried up to three times, as Graphile Worker retries its own completion; a retry that finds the job gone altogether counts as acknowledged, since the earlier attempt may have committed without its answer arriving. This holds whatever window the releasing process uses, which matters while `jobLockStaleSeconds` is being changed across processes: one with a shorter window can release a stalled delivery's job sooner than the holder's own renewals would notice (https://github.com/vercel/workflow/issues/5272). It replaces Graphile Worker's delete rather than adding a write; the cost is one more round trip per delivery. With `jobLockStaleSeconds` at `0`, deliveries are acknowledged by Graphile Worker alone. Such a process never registers as renewing, so the default policy never releases its jobs, but a process with a window set releases them like any other. After a failed renewal or release (a database outage), a process's next release only checks that the database is back, so that holders can renew before their jobs are released.

Graphile Worker 0.16 gives up a worker whose `completeJob` or `failJob` fails with an error it does not retry (`57P01`, a refused or reset connection, "Connection terminated unexpectedly", or contention past its 100 retries), and leaves the worker's job locked until its own 4 hour reset. The queue listens for that (`worker:fatalError`) and, when the failure is a lost connection or exhausted contention, unlocks the job with `force_unlock_workers`, by that worker's id, retrying while the connection is lost. Permanent statement errors (such as invalid UTF-8 in a job's error message) are not unlocked immediately, so a poisoned job cannot drain the remaining workers in a tight loop. When unlocked, the worker has exited so nothing runs the job any more, and no other worker's job is touched. The job is claimed again within a poll interval: a job that owns a run's lease takes it back and runs for what was left on it, and a job whose delivery had completed is delivered again, as at-least-once delivery allows. The lost worker itself is not replaced. A delivery whose lock is renewed (any `jobLockStaleSeconds` but `0`) deletes its own job before `completeJob` runs, retrying that statement through a lost connection, so `completeJob` then has no row left to delete, and the unlock matters for `failJob`, and for `completeJob` only with renewal off.

Releasing every job is opt-in because of rolling upgrades: a process on an earlier version neither renews its locks nor fences its acknowledgement, so releasing its jobs while it shares the database could delete the redelivered job of one of its long deliveries. The default's holder registration exists for that reason. The README's [Crash recovery](./README.md#crash-recovery) section covers setting it.

## Shutdown

`world.close()` first stops Graphile Worker from claiming new jobs, then waits for active jobs before closing the streamer and any internally owned pool.

Graphile Worker gives active tasks a grace period, then aborts their task signal. The Postgres world forwards that signal to both the workflow HTTP request and its response body. If the request aborts, Graphile Worker unlocks the same Postgres job row through its normal failure handling. The already-claimed delivery consumes an attempt and is retried only if its Graphile attempt budget remains; the shutdown handler does not insert a successor row.

Applications that manage a broader shutdown sequence should set `WORKFLOW_POSTGRES_APPLICATION_MANAGED_SHUTDOWN=1` for the standard package target or `applicationManagedShutdown: true` for a programmatic World, await `world.close()`, and only then close the workflow HTTP routes and any caller-owned pool. This prevents Graphile Worker's default handler from terminating the process as soon as its queue stops. Because aborting a client request does not prove that its server handler stopped, workflow and step handlers still need to tolerate at-least-once execution.
