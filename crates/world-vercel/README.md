# Vercel World for Workflow Core

`workflow-sdk-world-vercel` implements the native [Reader](../world/) for the
Vercel World. The crate depends on neither a database driver nor a language
runtime. Its HTTP client uses the platform TLS verifier and a reusable
connection pool.

```rust
use workflow_sdk_world_vercel::{VercelWorld, Config, Reader};

fn load(run_id: &str, config: Config) -> anyhow::Result<()> {
    let mut world = VercelWorld::new(config)?;
    let replay = world.replay(run_id, None, None)?;
    // Supply replay.arguments to the registered guest, then drive replay.engine.
    println!("{}: {} slots", replay.workflow_name, replay.seq);
    Ok(())
}
```

Set `project_id`, `team_id`, `environment`, `token`, `api_url` and
`trace_context` in `Config`. With `api_url: None`, use an API token for
`https://api.vercel.com`. An explicit authenticating REST proxy can omit
the token. The client forwards only explicitly configured W3C trace fields.
No credentials are read from the environment. The client follows no redirects.

## Run in a Vercel Function

Pass the Function's project ID, target environment, deployment ID, request
OIDC token and optional base64 deployment key to `VercelWorld::for_function`.
It shares connections, not credentials, across requests. It talks directly
to the Workflow service and regional Vercel Queues. Same-deployment runs
use local key derivation when a deployment key is available.
For static Linux executables use `default-features = false` with `features = ["rustls"]`.

Configure a `queue/v2beta` trigger for `__wkf_workflow_*` and pass its
binary CloudEvent headers and body to `handle_queue`, with a registered
workflow name, `WorkerOptions` and a `handoff::Host`. The worker verifies
the receipt with the queue before loading the deployment-bound run. It
shares the pull worker's lease renewal, replay, retry and settlement path.
`completed_output` reads a completed run's authenticated result from the
World, independent of which Function instance executed it.

### First-delivery optimizations

`start_held(start, consumer_group)` overlaps creation with a VQS send-and-hold
for the configured trigger's consumer. Both must succeed before the caller
can use the snapshot. If the returned handle is `Some`, call
`held.deliver(&mut host, max_steps)` in the request's background work.
It consumes the confirmed creation and original sealed input without a second
receive or history read. A declined hold uses normal push delivery. Dropping
a held handle leaves a durable message that VQS redelivers on expiry.

`held.admission_timings()` separates input preparation from concurrent
creation and enqueue. The latter two intervals overlap. Holds avoid a
second receive; they do not choose the replay policy.

For held, pushed and polled deliveries, the [Core startup planner](../core/src/spec9/startup.rs)
allows deterministic activation during `run_started` on a fresh first
creation message (at most 15 seconds old). Push and poll verify the lease
and load a snapshot first. A redelivery or recovery cannot use the fast
path. `world.with_turbo(false)` requests an awaited start for the worker;
`held.with_turbo(false)` applies the same override to one receipt.
The writer waits for the start receipt before flushing the first batch,
executing another kind of step or settling the lease. A refused start or
changed clock discards the projection and requires a fresh read.

`with_run_ahead(step_name, depth)` is **only for replay-safe bodies**. The
named step may run before its start is durable, run twice, or run without a
record if a lease or fence is lost. The default is off. On the first delivery,
the worker can project up to 16 sequential outcomes. With turbo disabled
the run start must already be confirmed before a batch begins.
Every start and result remains an individual event. It checks the whole
fenced batch before a terminal write, another kind of operation or queue
settlement. Recovery always uses the committed log and awaited writes.

## Reading histories

`event_log(run_id)` returns `(events, cursor)` for a host that consumes
SDK frames itself. It checks the physical prefix and snapshot counters
without decrypting the bodies. A host with a fenced writer can call
`append_inline_steps` for individual or grouped first-attempt inline
starts and completions. It must retain the submitted bytes until the
whole receipt vector is verified. Reload after any error; a failed batch
can have a committed prefix. This interface deliberately does not handle
intervening events in place.

The native Node archive exposes these two operations through
`VercelEvents.history()` and `VercelEvents.append()`. Construct a client
per Function request with the project, environment, deployment and
request OIDC token. To compare on a trusted server preview pass its
nine-character suffix as the optional fifth argument. This changes
only the Workflow service origin, not the queue or key endpoints.

### WebSocket delivery

With the `websocket` feature, call `with_websocket(run_id)` on a fresh
Function client after configuring the service. The first event write
opens a verified TLS connection to the run's v1 endpoint. Clones share
the channel for this delivery only. The in-band writer still orders the
events. Reads, key lookups, resolved hook resumes and queue I/O use HTTP.
Call `close_websocket()` when the delivery ends.

To overlap the upgrade with setup, run `open_websocket()` on a worker
using a clone of the bound client. In Node, start the optional `open()`
promise before entering the delivery, handle its rejection immediately
and settle it before closing. If the first `run_started` reaches a
pending upgrade, Rust sends that request once over HTTP instead of
waiting. If the socket is ready, it uses the socket. All subsequent
event writes use that same upgrade. A failed upgrade ends the channel;
there is no second connection attempt or transport retry.

The Node client accepts the socket's run ID as its optional sixth
constructor argument. `lifecycle(runId, metadataJson, body)` writes a
static `run_created`, `run_started`, `run_completed` or `run_failed`
event. Use a separate HTTP client for admission and pass the original
sealed input to the delivery, just as on the queue. Await `close()` in
the delivery's `finally` block. The caller retains the original payloads;
the returned receipt includes the authoritative event, run identity,
status and clocks. It is not a full run read.

This transport supports one outstanding event or batch and unsplit
messages up to 12 MiB. It does not request split replies or subscribe
to a live feed. A drain lets the pending acknowledgement finish and
retires the socket. An unanswered or malformed reply is an unknown
outcome: reload before deciding what to do next. No write is silently
repeated over HTTP.

For per-request diagnostics, `measure_inline_steps()` returns the same
verified results plus `StepWriteTimings`. Node's `append(request, bodies,
true)` returns JSON with `results`, `requestBytes`, `responseBytes`,
`encodeUs`, `transportUs` and `verifyUs`. Sizes exclude the transport
envelope. Transport time includes waiting for a socket and reading the
reply; the worker timings exclude JavaScript and queueing on the host.
Omitting the third argument returns the usual JSON array of receipts.

Use `with_compact_step_receipts(true)` to ask a v5 server to omit the
payload echo on fresh inline batches. In Node, set `omitStepPayloadEcho:
true` on the request. The client accepts either response shape. The
writer retains the submitted frames and verifies the entire receipt
vector before reusing them. This does not change reads or single writes.

`get_run` is a lazy v2 metadata read. Replay uses the v5 event route, whose
v4 frames carry CBOR metadata and raw SDK payloads. The first complete
page pins the physical and in-band positions. Later appends cannot extend
the replay. Each request has a 60-second deadline and at most two retries
for transient failures. An incomplete page is discarded before retrying.
The reader accepts up to 128 frames per page, 1 MiB of metadata per frame,
100,000 slots and 256 MiB of wire data per history.

An encrypted creation triggers a scoped run-key lookup unless a key was
supplied explicitly. The [payload codec](../payload/) decrypts outside
the guest. See the [Python example](../../docs/content/core/vercel.mdx).

## Admission and handoff

`VercelWorld::new(config)?.with_deployment(id)?` enables writes for one
deployment. Call `start(Start { workflow, arguments, spec_version, runtime,
region, namespace })` with a portable positional array. The adapter mints a
region-tagged run ID, resolves the deployment's run key and confirms
`run_created` before sending the initial CBOR message through the queue
proxy. Only an explicit null key permits plaintext.

Event creation and queue submission are independent requests. No POST is
automatically repeated. Downcast a failed write to `WriteError` for its
run ID, operation and code. Check the run first and use `wake_pending`
to send a wake for that same pending record without replaying admission.

For a paused run use `handoff::deliver` with its last observed physical
slot. A pending run returns `Action::Started` after committing `run_started`;
reload its authoritative start time before driving the guest. The adapter
supports existing ordinary hook receipts, new serial inline steps and
terminal outcomes. In-band writes send the physical `maxSlot` and
`expectedSeqInBand` from the loaded snapshot. A refused, displaced or
unconfirmed claim never authorizes a step. Reload after any write failure.

## Send a one-shot hook

Call `world.prepare_resume(token, value, namespace)` on the deployment-bound
client. The scoped token lookup must attest resume deduplication. Rust
checks the owning run's deployment, namespace and encryption metadata
without requesting a private key. Check `prepared.run_id()` before calling
`prepared.send()` on the mutable handle.

Only the resolved v5 endpoint can confirm a duplicate hook write. After
an uncertain response, retry with the same handle, which retains the
original sealed frame. Once the receipt is confirmed, only a wake carrying
its event ID remains. A successful call returns that ID. Repeating a
successful call performs no I/O.

## Poll a deployment

Use `world.work_once(&names, WorkerOptions::default(), &mut host)` with a
`handoff::Host` and the registered workflow names. Reuse the deployment-bound
client across calls. The default region is `iad1`, the consumer group is
`default` and the visibility timeout is 300 seconds (30–3600). Match the
producer's region and namespace. The client polls each distinct topic at
most once until it gets a receipt. `None` means idle.

Rust renews the receipt on a scoped thread, checks ownership before writes
and stops renewal before settlement. The message ID owns inline attempts;
the receipt identifies this delivery only. A coalesced wake reloads the log
and reinitializes the host, sharing the original 32-step budget by default.
At the limit the worker hands the message back. Near expiry it can instead
publish a delayed continuation if no open claims require the original ID.

The [shared driver](../world/) joins steps, sleeps and ordinary one-shot
hooks and handles separately dispatched first attempts and promoted retries.
For a step message, the log supplies the input and the number of starts.
A timer, keyed retry or workflow wake
must be confirmed before its owner is acknowledged. Redelivery can repair
a missing send from committed history. A step retry keeps its own message
and must fit before expiry with a 30-minute margin. Child runs,
dynamic code, forced wakes and resource calls
are outside this worker's contract.

If a step outcome commits after one or more sibling hook receipts, the
worker reads the resolved event range from its previous cursor through
the outcome. It verifies the in-band counter, the receipts and the
committed result before advancing the guest. The original POST runs once.

## Interoperability check

From the checkout root with workspace dependencies installed, use a new
recording directory. The loopback fixture runs the shipping reader,
queue client and installed wheel against the same events and test key.
It does not use live Vercel infrastructure.

```sh
pnpm exec turbo run build --filter=workflow --filter=@workflow/world-sim --filter=@workflow/world-vercel
uv build --wheel --python 3.12 --out-dir target/python-wheels crates/python
WORKFLOW_VM=quickjs WORKFLOW_SPEC_VERSION=10 node crates/bench/record-typescript.mjs target/vercel-recording --encrypted
node crates/bench/vercel-replay.mjs target/vercel-recording uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl python -I crates/python/check_vercel.py
WORKFLOW_VM=quickjs WORKFLOW_SPEC_VERSION=10 node crates/bench/vercel-write.mjs target/vercel-writes uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl python -I crates/python/check_vercel_write.py
WORKFLOW_VM=node WORKFLOW_SPEC_VERSION=9 node crates/bench/vercel-write.mjs target/vercel-worker --worker uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl python -I crates/python/check_vercel_worker.py
```

## Live preview check

Use a preview deployment and the installed wheel. Set `WORKFLOW_VERCEL_ENV=preview`,
`WORKFLOW_VERCEL_PROJECT` (project ID), `WORKFLOW_VERCEL_TEAM` (team ID),
`VERCEL_DEPLOYMENT_ID` and `WORKFLOW_VERCEL_AUTH_TOKEN` for that deployment.
Each command creates one run under a fresh namespace outside the default
push subscription. These checks are opt-in and use the live API.

```sh
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl python -I crates/python/check_vercel_live.py --region fra1
node crates/bench/vercel-live.mjs target/python-wheels/*.whl iad1
node crates/bench/vercel-live.mjs target/python-wheels/*.whl iad1 --background
node crates/bench/vercel-live.mjs target/python-wheels/*.whl iad1 --mixed
node crates/bench/vercel-live.mjs target/python-wheels/*.whl iad1 --hooks
```

The first command starts, polls and replays a Python run. The second uses
the built TypeScript SDK to start an encrypted run and verify Python's
result. One step lasts 32 seconds to exercise renewal of a 30-second lease.
Both test parallel steps, handoff, a background retry and a durable sleep.
Expect 13 events and output `42`.

The `--background` check runs the first TypeScript orchestration in the
test process with `WORKFLOW_MAX_INLINE_STEPS=0`. The Vercel World stores
the events and queues two independent first attempts. Python consumes
them and completes the join. TypeScript verifies `[1, 2]`, nine events
and an in-band count of five.

The `--mixed` check starts an encrypted join from TypeScript. Python
yields after the first of two steps with both deadlines already recorded.
TypeScript checks output `[2, 3]`, the two start attempts, both timer
completions and all 11 event slots. A future `expiredAt` on a terminal
run permits cold replay and acknowledgement of duplicate wakes.

The `--hooks` check blocks a Python step while TypeScript and a separate
Python sender resume two hooks in reverse order. It verifies the encrypted output
`[1, 21, 2]`, both receipts before the sole result, and counters of
nine physical and seven in-band events.

To continue an interrupted run, append `--resume NAMESPACE RUN_ID` to the
Python command with the printed values, original region and matching
`--mixed` or `--background` flag when applicable. Add
`--wake-pending` only to recover a pending run after an interrupted start.
