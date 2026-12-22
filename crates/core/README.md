# workflow-sdk-core

An experimental synchronous decision engine for one workflow run. The crate
has its own version and can be packaged independently of the language SDKs.
The turn protocol is generic over payloads. Native callers can use a typed
value (the benchmark default is `i32`); language bridges use reference-counted
Rust values or opaque `u32` frame handles. The engine needs only cloning and equality to process payloads.
It has no dependencies by default. The optional `serde` feature derives
control-message encoders and decoders for consumers such as the bridge.

`Engine::advance` exchanges typed messages with the host:

1. Send `Input::Deliver` with one live turn. On a fresh session include the
   entire committed prefix; on a retained session pass an empty history.
2. For each `Action::Activate`, apply all resolutions in order at the supplied
   logical time, then run the guest until blocked or complete. Each resolution
   has an ID and an optional payload. The guest sees neither attempt
   numbers nor retry wakes. Return `Input::Reply`. The first new call receives
   `first_id` and later calls take consecutive IDs in issue order.
3. During recovery the engine compares the guest's effects with each record.
   It never emits a commit for a replayed turn. Persist the new `Action::Commit`
   record, even if it has no effects, before dispatching work. If persistence
   fails, discard the session and recover from committed state.

The engine releases the replay buffer when it reaches the live turn. Keep
the engine and guest together between successful commits, as in the
[incremental SQLite adapter](../world-local/README.md#incremental-delivery).
After a commit, `Engine::retained_inputs` lists values the engine can emit
again for retries. A host using [handles](../payload/README.md) retains
only these values, rebuilding the table from history on cold replay.

The host supplies ordered turns and handles storage, step execution, and timer
delivery. A duplicate, wrong-kind, or early resolution, a backwards clock, or
a divergent replay closes the session. Successful completion requires all
operations to settle. A record with a `terminal` outcome closes the run without
returning a guest value. The host must release outstanding work on commit.

## Optional cold recovery

A runtime that can save a continuation separately from its engine can use
`Engine::checkpoint()` at a blocked decision. The versioned state contains
the turn count, clock, next operation ID and outstanding operations, including
retry inputs. It contains no guest code or history. Publish it together with
the guest state only after confirming the matching commit. Numeric payload
handles require the owning arena to survive too.

On a verified cache hit, `Checkpoint::restore()` reconstructs the scheduler.
A whole-runtime image can instead restore the engine in place. Both use
`Input::Resume { after, history, turn }`: `after` must equal the number of
committed **turns** captured, `history` is the subsequent committed suffix,
and `turn` is live. The engine checks the suffix against replayed decisions.
The host must verify run, build, ordering and prefix identity separately.
Ordinary retained `Deliver` still rejects a nonempty history. See the
[adapter contract](../bench/README.md#optional-cold-recovery).

## Host checkpoint policy

The optional [cost model](src/policy.rs) is a pure host helper. It has no
clock or I/O. `Engine` neither consults the model nor retains its samples.
Keep a `policy::Profile` per workload, provider build and storage tier.
Call `observe` with full delivery timings at two distinct prefix lengths,
exact restore timings and capture-through-storage timings with the packed
byte count. Use a separate calibration workload if those observations
aren't available yet. The model doesn't initiate exploratory captures.

For an eligible blocked turn, `advise` compares the cost of a new checkpoint
with the work the next cold hit could avoid. `Forecast.turns` includes the
decision about to commit. `after` counts turns already covered by a verified
checkpoint, or zero. `hit_bps` estimates the chance of a usable cold hit in
basis points, so a live session that will handle the next delivery can pass
zero. The host supplies the byte budget and timing margin. See the
[policy check and evaluation](../bench/README.md#adaptive-checkpoint-capture).

The host must decide independently that the provider preserves workflow
semantics. A successful restore can still change observable identity or
private state. No cost measurement can detect that class of error.

## Read-only production replay

[`spec9::Replay`](src/spec9.rs) consumes steps, waits, hooks, attributes and
version-gated reservations from spec 9–11 logs. Unlike the prototype turn format, these
events have no explicit activation boundaries. Supply a complete physical
prefix as `History<P>` with its sequence, the run's initial clock and the
first ULID from the SDK's seeded generator. Payloads are already hydrated.

[`spec9::first_ulid`](src/spec9/identity.rs) reproduces the first SDK
draw from the run ID, workflow name, deployment and epoch. The host can
therefore verify a prefix before any correlation is recorded. This assumes
no other guest draw precedes the initial ULID.

By default replay checks the proposed deadline against `wait_created`.
Use `with_recorded_waits()` for real host-time sleeps: once created,
the recorded deadline binds the wait. A different deadline on the
completion still rejects replay.

Call `advance(None)` to begin. For `Progress::Activate`, settle the indicated
operation and return `advance(Some(reply))` after draining the guest. A
`rejected` activation delivers a step exception, which the guest may catch.
An unavailable-input placeholder can fail at attempt one without a start.
After an interrupted start, a refusal at the retry limit names the next
attempt without incrementing the start count.
Rust dispatches these failures after valid step and timer creations without
spending an inline slot. Ordinary steps still require a recorded start.
Intermediate retries and execution attempts never wake the workflow. Shadow
replay shares call scheduling and resolution with ordinary turns. A race
can finish with a recorded loser still pending. The ordinary turn protocol
still requires all operations to settle. `Progress::Verified` separates issued calls awaiting
creation from pending work already in the log. Neither is a write command.

For a rejected workflow, call `advance_guest(Some(GuestReply::Failed(error)), None)`.
The verifier checks the error against `RunFailed` and validates any remaining
sibling events without waking the settled guest. A live host submits
`Input::Failed` and receives `Decision::Fail`. A host error aborts delivery
outside these channels. The engine never inspects exception contents.

For reusable hooks use `advance_with_hooks` and send the guest's current
[`HookInterest`](src/spec9/hooks.rs) on every reply. Registration and
payload waits are independent. An acknowledgment has no value; a received
null is a real payload. Rust buffers receipts until claimed and chooses
among ready subscriptions by consumption order. An unclaimed payload does
not advance the delivery clock. `advance` retains one-shot behavior.

For a receipt, `Progress::Activate::hook_slot` names the original physical
slot. A runtime can register source strings when it delivers the payload,
even if an earlier pass parked it. State records remain opaque to replay.

A public webhook and a private hook are different registrations even if
their tokens match. Replay checks the persisted webhook flag, and live
decisions carry it with the creation metadata. The host handles HTTP I/O.

`History::start_hook` represents a hook created at admission. The first
matching call consumes a normal ID draw but opens the admission ID. Rust
parks receipts and takeovers for that ID even before `run_started`, and
binds them in consumption order if the guest ever opens it. Subsequent
claims for the token are ordinary registrations.

`Progress::Activate::hook_end` carries conflict or takeover details outside
the payload. A conflict names the owner for registration and rejects payload
waits. A takeover follows all earlier receipts, leaves registration successful
and does not advance the delivery clock. The guest retains the rejection for
later awaits. The writer accepts `hook_conflict` as the receipt of a
`hook_created` only for the same correlation.

An abort controller consumes two draws: one for the shared stream and
token identity, then the hook correlation. The guest changes the signal
synchronously on local abort and includes the reason in `HookInterest`.
Rust keeps the request in the suspension or terminal drain until a
`hook_received` retires the system hook. A receipt from a step wakes the
guest even without an explicit payload await.

[`Resource`](src/spec9/resources.rs) requests a rate slot (spec 10+) or
lock (spec 11). The World decides admission, queuing and refusal. Replay
validates keys and wakes the guest only on a decision. Releasing a held
slot consumes a promise ID but no new correlation draw. Rust supplies the
key, fencing token and physical acquisition slot, and rejects a different
token in the receipt. A terminal drain never submits a reservation or
release: the World reclaims the run's slots. The turn-based Local World
does not implement these production operations.

A live request below the resource's minimum spec returns
`Decision::RequiresSpec` and closes the session. The host reports the
version requirement without submitting an unsupported write.

Workflow attribute writes consume an operation ID. Replay compares the
ordered changes and reserved-key flag, then acknowledges the write without
advancing the delivery clock. An optimistic step can commit `attr_set`
before `step_started`. Replay checks the owning step and attempt but never
resolves a workflow call or counts a start for an attribute. Only a recorded
start can authorize a result. Attribute persistence is not implemented by
the experimental Rust SQLite writer.

[`consumption_order`](src/spec9/order.rs) checks dense physical slots and
merges marked and unmarked events in linear time. Order the entire snapshot,
not each page. The helper also accepts the slot below a contiguous tail:
a mark reaching below that position requires a fresh full load. The replay
driver itself starts from slot one.

See [production-log checks](../bench/README.md#production-log-shadow-replay)
for the supported profile, bridge framing and comparison with the SDK.

## First delivery

[`spec9::startup`](src/spec9/startup.rs) decides how to start a spec 9–11
delivery. `plan` takes queue facts, the host's ability to project a start
and optional overrides. It has no language or provider input. A fresh
creation can overlap the required `run_started` write with deterministic
activation. A start-hook candidate must win admission first. Recovery,
stale messages, retries and other wakes use the loaded history. When
`projected_start_slot` is missing, join the required start and fold its
receipt before checking for gaps. A projection is never a receipt.

`inline` decides separately whether inline bodies must wait for their claims.
It takes the registered replay-safety facts and available batch capacity.
A hook or wait ends turbo optimism. Independent bounded run-ahead can
still apply at an inert boundary.

The native handoff calls the planner directly. The JS delivery adapter uses
the same functions over `LQ` for WASM and napi-rs. Hosts own the actual
promise or thread, the lease and the I/O. The required write must confirm
before any dependent mutation or settlement. A changed projected clock
discards speculative work and requires a fresh snapshot.

## Live simulator decisions

[`spec9::live::Session`](src/spec9/live.rs) drives an admitted run in the
delivery-clock profile. Send `Input::Start`, then `Input::Reply` with the
current hook subscriptions after every guest activation. A turbo delivery
can start from `run_created` alone. Its next suffix must confirm `run_started`
without starting the guest twice.

Use `Session::one_shot` with an empty `HookInterest` for a guest that
resolves one future per hook, such as the [Python handoff](../python/README.md#continue-a-typescript-run).
The first receipt retires the operation. Returning while another operation
is pending fails the decision. A Local World restart can release an orphan
with a `step_retrying` event that omits the attempt number. Replay requires
a running attempt and matches the number whenever supplied.

`Decision::Suspend` lists active calls in guest issue order. A creation in
the log sets `has_created_event`; it is still pending but must not be
created again. `Decision::Complete` carries the result and any unrecorded
calls for the terminal drain, plus disposals that may release a retained
token or precede a new claim. The host records these without dispatching
bodies. A completed race leaves its recorded losers alone.

The guest can attach a portable metadata snapshot to a hook by operation
ID in `HookInterest`. The live decision returns it only for an uncommitted
creation. A later owner of the same token has a different ID. Registration,
payload waiting and disposal remain separate from the metadata.

Resume a suspension with `Input::Append` and the previous **physical** slot
count. Only the new slots cross the bridge. The host must check that the
prior view still matches, use `Input::Repair` for a displaced write, and
discard the pair on supersession. Crossing marks in an append, gaps, a different
run, termination, unexpected input and divergence close the session.
These [simulator decisions](../bench/README.md#rust-driven-simulator) are
requests to the SDK delivery host, never permission to run a body directly.

## In-band write planning

[`spec9::writer::Writer`](src/spec9/writer.rs) serves one delivery of one
run. Keep it across guest restarts in the same delivery. Start a new writer
on redelivery. It accepts no payloads and performs no I/O.

1. `Load` adopts a physical position and an independent in-band count from
   the World's snapshot. Keep the old fence if speculative work is outstanding.
   `Observe` raises the highest known slot without moving the fence. An echo
   of the current write counts once when predicting the next slot.
2. `Queue` retains the intent and returns a ticket. Keep the serialized event
   with that ticket. `Begin` admits only the head of the queue, with one
   outstanding send. `Write` supplies the fence and the cursor for skipped
   events. The guest's consumption mark stays independent of that cursor.
3. `Accepted` checks the ticket and event identity. Only allocated positions
   advance the fence. A truncated report does not advance the complete cursor.
   Run host verification before beginning another ticket. `Halt` on failure.
4. `Failed` distinguishes a definite refusal, supersession and unknown
   outcomes. `RetryAt` keeps the ticket and its exact plan in flight. After
   waiting, send `Retry` with the current time so a missed deadline can
   prevent the resend. `Superseded` and `Redeliver` abandon the queue; the
   host handles outstanding obligations from previously accepted writes.

`Restrict` stops new decisions following a speculative hazard. Only a step
outcome whose start the host confirms as committed can still be sent.

For independent step and wait creations, [batch planning](src/spec9/writer/batch.rs)
splits the prepared payload sizes into consecutive chunks. `QueueBatch`
requires a distinct correlation per item. The batch takes one ticket, but
reserves one predicted position per item. `BatchAccepted` verifies the
entire receipt vector before releasing the ticket. A refused item may still
allocate a sealed position. Use the World's `allocated` count when present;
otherwise count all items except previously known slots. Only successful
items feed the host's dispatch obligations. The adapter awaits each chunk.

## Run-ahead and repair

[`spec9::ahead`](src/spec9/ahead.rs) classifies an inline boundary using
hook observation, steps running elsewhere and the near-due wait window.
With no recorded consumption order, a potentially path-changing event
requires a drain. With marks, replay can place that event after an outcome
already consumed by the live workflow. A feed echo does not consume a
second position. A collision stops the read at the displaced slot and
leaves its cursor behind the events it could not fold.

Configure `Writer::with_speculation` with the delivery's depth and the
World's outcome-barrier capability. `QueueAhead` accepts one outcome or
one set of inline starts. Only a World guaranteeing that no item commits
behind a refused outcome can combine consecutive requests on an unsent
ticket. `View.collect` identifies a serial ticket that can still grow. At
the head of the queue, ask `Input::Collect` once, passing the previous
successful request's elapsed milliseconds. Only a fresh, confirmed
`run_started` can open a timed window, bounded by the start round trip
and 48 ms. Only the idle timeout (at most 10 ms) restarts on progress.
After that first batch, send groups promptly to overlap execution with
persistence. A lone event can still yield one scheduler turn. Flush on
a read, drain, restriction or depth limit and still use `Begin` before sending.

Enable `with_resolved_batch_reports` only if a metadata-only receipt
request still yields complete intervening events or an incomplete-report
signal. A multi-event speculative `Plan` may then set `omit_payload_echo`.
Retain the sent bytes until the response has been validated. An old slot
in that response stops the writer: reload rather than assuming its bytes.
[Speculative groups](src/spec9/writer/speculative.rs) normally stop at
16 events. A sequential chain can fit its full depth of alternating
claims and outcomes plus the next claim. The same byte budget applies;
a single oversized item goes alone.
Each item keeps the time and consumption mark the guest used. The first
refusal or changed stamp stops dependent work. A hazard can restrict an
unsent group to outcomes with committed starts.

On displacement, `Input::Repair` supplies the old and corrected physical
suffixes, a common verified prefix length, simultaneous slot aliases and
positions admitted by the boundary. The host must supply its original
immutable view. Rust validates the mapped events and their relative
consumption order, reindexes buffered receipts and feeds only fresh slots.
An inert receipt or sealed position may precede a retained event. A
downward move, alias collision, changed payload, clock or mark, or unsafe
insertion returns `Decision::Replay`: drop the pair and load from cold.

## Queue decisions

[`spec9::dispatch`](src/spec9/dispatch.rs) accepts metadata rather than
step payloads. The host supplies the available inline slots, serialized
input length, retry budget, delivery count and clock. Rust assigns the new
steps to inline starts or queued creations before placing the waits.
An inline retry hands ownership to the queue permanently.

`initial` allows only an unmarked first delivery to skip the log. Otherwise
`delivery` derives the next attempt, early retry delay, exhaustion or
acknowledgment from the log. `resends` distinguishes a possible missed send
from a restart that lost the whole queue. The former respects the dedupe
window and never duplicates an active step owner. The latter also replaces
started background work with no terminal result.

`StepIndex::update` projects open steps for repeated scheduling passes.
The host checks the physical event prefix and supplies only new metadata.
The cursor counts projected rows, not event slots. A changed or shortened
view needs a replacement (`after: None`), even if its last slot ID matches.
The index keeps completion IDs to reject late duplicate starts, drops
finished step state, and returns open steps in creation order. Resend
decisions still check the supplied log independently.

[Sleep chains](src/spec9/dispatch/timers.rs) belong to their creating
message, the delivery completing a member, and a redelivered timer of that
chain. A delivery arms one earliest wait per owned chain and advances the
chain before recording a completion. Queue delay limits split long sleeps
into hops anchored on the final deadline. Each delivery holds its own
claims; a failed send releases its claim.

Rate and lock waits each own a chain that any delivery can arm. A rate
timer can wake inside the host's in-process wait window. Timed lock waits
keep a stable grid key across re-arms; untimed locks rely on World wakes.
The retry decision refuses work under an expired slot held continuously
since the step was scheduled, without blocking an already scheduled first
attempt or work after release.

`live::Session::advance_at` supplies the Node host's origin for **new**
relative sleeps, independent of guest `Date.now()`. An uncommitted wait
can move on redelivery. A committed wait uses its logged deadline, and
its completion must match. Ordinary turns and strict shadow replay keep
using the deterministic activation clock.

## Control turns

The [shared control traces](../sdk/fixtures/control.json) exercise three
decisions that belong to the engine. They use a prototype log, not spec 9.

- `Hook` requests a one-shot `Listen`. The World owns token registration
  and routing. It delivers a payload to the matching call ID once.
- `RetryingStep` dispatches attempt 1. The recorded effect includes its name,
  input, fixed delay and number of additional attempts. A retryable failure
  with budget left emits `RetryAt` for the next attempt on the same call ID.
  Only a matching `RetryDue` at or after the deadline dispatches it. Plain
  steps have no retries. Fatal failures and exhaustion terminate the run.
- `Cancel` ends the run without dispatching new work. It cannot undo an
  external side effect. The host must stop or discard pending deliveries.

Failure, retry wake and cancellation each occupy a turn of their own. Rust
handles them without polling user code. During replay it recomputes and
checks each control decision without reissuing the effect. A late delivery
cannot reopen a terminal session.
