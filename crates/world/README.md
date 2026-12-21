# Native SDK World contract

`workflow-sdk-world` shares production history validation and handoff
between [SQLite](../world-local/), [Postgres](../world-postgres/) and
the [Vercel World](../world-vercel/).
It has no database dependency. The [execution engine](../core/) has no
knowledge of storage formats, keys, SQL or queues.

Implement `Reader::snapshot` over one consistent prefix. Supply `Snapshot::project`
with the run identity, both cursors and events in physical order. Normalize
dates to milliseconds and detach the raw frame named by `payload_field`.
`Reader::replay` creates a read-only verifier. Only a full prefix can be
compared to the current run status.

For serial handoff, implement `handoff::World::append`. Check the run,
deployment, eligibility and both positions of `Fence` under the backend's
write lock. Commit `Write` with its entity changes and durable wake. An
external receipt advances only the physical cursor. Reject any displacement
without retrying a single statement out of context.

`handoff::deliver` takes the World and a language `Host`. Each invocation
loads a fresh snapshot and returns a committed receipt, waiting token,
completed step ID or terminal result. The host's `execute` callback runs
between the claim and result transactions. Its correlation ID is the stable
idempotency key. On failure discard the guest and reload. A committed open
claim belongs to the original worker's recovery protocol.

`World::load_for_write` must return the same codec that authenticated
the snapshot. Override `World::append_at` if the store can assign a
different timestamp: replay must observe the committed event time.
A World that opts into `World::manual_begin` can also
start an already admitted pending run. On `Action::Started` reload
before activating the guest so it sees the committed clock.

For queue-driven execution implement `handoff::Delivery` on a World that
owns a message and checks its lease on every append. `handoff::deliver_job`
also confirms pending starts and drives joins of steps, sleeps and
one-shot hooks. It keeps one live guest through groups of steps. Worlds that
support speculation provide `start_facts`. The shared handoff asks
[`spec9::startup`](../core/src/spec9/startup.rs) for the plan before a queued
start and passes it to `append_start`. `Host::observe_start` can record it.
The default World awaits confirmation. A projecting World joins the
required start in `confirm_start` even if guest activation failed.
`Action::Started` means discard pending work and reload from storage.
A redelivery can retry open inline claims stamped with its own message ID.
On `Action::Yielded`, arrange a durable continuation. Keep the same
message identity while any open claims depend on it.

## Hook joins

External senders use `HookTarget::prepare` with the resolved hook identity,
run context, public key, namespace and portable value. Require an explicit
encryption flag. For a one-shot hook, the correlation's ULID is the native
sender's run-scoped resume ID. Keep the opaque `HookResume` alive across
attempts: its digest covers the exact frame, including any randomized seal.
Never re-resolve a token on retry or put its value in a wake. Independent
TypeScript senders can choose other resume IDs, so assign a single sender
to each decision.

The queue driver requires distinct one-shot tokens and commits registrations
before sibling step starts. Expose `Outcome::pending_hooks` in issue order,
even on a yield or a pending deadline. `Action::Waiting` names the first
remaining token when only hook receipts can advance the group.

Override `World::append_result` to handle a receipt that arrives during a
claimed inline body. Supply every intervening record to `Receipts::push`
under the same in-band fence. The driver authenticates the payload with
the run codec and checks its slot, correlation and token before advancing
the retained guest. Remote stores that discover the gap after committing
must also call `Receipts::verify_result` on the resolved result. A different
event, repeated receipt or changed fence requires a reload.

## Application failures

Return `Ok(StepOutcome::Failed(error))` from a body to commit `Change::Reject`.
In `Host::activate`, reject the indicated awaitable when `rejected` is true.
Drain the guest as usual. Only an uncaught workflow exception produces
`Ok(GuestReply::Failed(error))` and `Change::Fail`. Both writes require the
same fences as success. Return `Err` for delivery or binding failures.

Supply a payload object with string `name`, string `message` and an optional
nested error in `cause`. `SdkCodec::encode_failure` uses SDK Error reducers
and the run's compression and key. `decode_failure` strips host stacks
before replay. Keep the stored frame identical in the event and entity.

## Background steps

Use `handoff::StepMessage::parse` on the queue envelope's payload. Return
the parsed identity from `Delivery::step_message` for both first attempts
and retries. Verify the queue key when the transport exposes one. The
driver requires a matching `step_created` or a committed transfer from
an inline owner. It checks `stepCreatedEventId` when present, reads the
arguments from the log and calls `Host::execute` without initializing
the workflow. The first `Change::BackgroundStart` claims an existing
creation. It must not create a new step or advance the in-band cursor.

An orchestrator that reaches a group with only queued steps left returns
`Action::Dispatched`, or `Action::Retrying` when it observes a retry
deadline. Its pending list is for queue repair. Do not start these bodies
inline or resend active attempts. A settled step wakes the workflow.

## Step retries

For queue deliveries, implement `Host::retry_policy` with the step's
additional attempts and delay in milliseconds. Return `StepOutcome::Retry`
with a `RetryableError` payload. The driver stamps `retryAfter`, or wraps
the error in a terminal `FatalError` when the budget is spent or the
deadline would exceed the safe lifetime supplied by `World::retry_expiry`.

The first `Change::Retry` is in-band. Publish the step's keyed retry
message with that write. On receipt supply `Delivery::step_message`.
The driver verifies the inline creation, identity and committed attempts
before entering one body. `Write::in_band` is false for the background
attempt and its outcome. Fence both cursors, but only advance the physical
cursor. Keep the same message until the step settles. Queue an orchestrator
wake before acknowledgement or in the same transaction. A redelivered
settled step can repair a missing wake without repeating its body.

## Parallel steps

A queue host can expose a thread-safe `handoff::ConcurrentSteps` through
`Host::concurrent_steps`. The delivery thread keeps the guest and database
connection. It checks ownership across the whole suspension, chooses up
to `max_concurrency` steps within the remaining delivery budget, and commits
the selected claims in issue order before dispatch. Without a concurrent
executor the driver handles the same joins one step at a time.

Each scoped thread executes a body and encodes its result. The delivery
thread commits results in arrival order and sends the committed suffix
to replay. A body error still lets sibling successes and rejections commit. A write
error stops publishing immediately. All threads finish before release.

## Timers

Commit `Change::Arm` and arrange a durable timer at the supplied deadline.
`Continuation::parse` and `Continuation::next` share the timer wire
contract, hop grid and early re-arm keys between JSON and CBOR queues. A
queue message only requests a delivery. `Action::Sleeping` reports the
recorded deadline even after a restart. Re-arm an early timer before
acknowledging it. `Change::Elapsed` is an in-band transition: check the
wait identity and deadline before returning success to the driver.

In a mixed join the driver validates ownership and event capacity, commits
the selected step starts, then records all new waits before entering a
body. Sleeps use no body slots. On later deliveries every due wait can
complete. If `Change::Elapsed::successor` is present, cover its timer
before the completion becomes visible. An earlier SDK delivery may have
sent only the first timer for the whole chain.

`Outcome::waits` contains every open wait at suspension or yield, including
when the reported action is `Retrying`. Service pending step sends even if
the action is `Sleeping`. The earliest known deadline determines which
action reaches the binding.
