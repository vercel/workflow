# Architecture

Workflow SDK is a durable functions framework for JavaScript/TypeScript that enables writing long-running, stateful application logic on top of stateless compute.

The runtime persists progress as an event log and deterministically replays code to reconstruct state after cold starts, failures, or scale events.

This repository contains the client-side SDK code for workflows, along with example apps that showcase Workflow SDK in action.

## Core components

These packages provide the runtime, integrations, backends and example applications.

- **packages/core**: Core workflow runtime and primitives (`@workflow/core`)
- **packages/next**: Next.js integration (`@workflow/next`)
- **packages/cli**: Command-line interface (`@workflow/cli`)
- **packages/world**: Core interfaces and types for workflow storage backends (`@workflow/world`)
- **packages/world-local**: Filesystem-based workflow backend for local development and testing (`@workflow/world-local`)
- **packages/world-vercel**: Production workflow backend for Vercel platform deployments (`@workflow/world-vercel`)
- **packages/swc-plugin-workflow**: SWC compiler plugin for workflow transformations
- **workbench/example**: Basic workflow examples using the CLI (aka "standalone mode")
- **workbench/nextjs-turbopack**: Workflow examples using the Next.js integration

## Experimental Rust execution core

[[crates/core/src/lib.rs#Engine]] drives one run without I/O. The experimental log records logical turns, including turns with no effects. It is separate from the production event log.

Replay validates each turn's decisions and exposes only the live commit to the host. [[crates/sdk/src/lib.rs#Session]] drives a native Rust future. [[crates/bridge/src/lib.rs#exchange]] serves the same protocol over WASM, napi-rs, PyO3 and the C ABI for the [[testing#Testing#Rust execution benchmark|cross-runtime benchmark]].

The core has no default dependencies. Optional Serde derives let the bridge accept typed control messages. [[crates/bench/bridge.mjs]] relays CBOR between Rust and [[crates/bench/guest.mjs]] as byte arrays. QuickJS caches compiled bytecode, never a guest realm. The integer benchmarks retain a JSON control path. Control encoding is independent of durable payload encoding.

[[crates/python/workflow_sdk/runtime.py#Session#deliver]] drives a private asyncio loop through Wasmtime or PyO3. [[crates/python/workflow_sdk/runtime.py#Workflow#_activate]] sets the logical time and resolves every job before draining ready callbacks. Only the Rust core decides which turns to replay.

The Go host in [[crates/go/session.go#Session#Deliver]] resumes a cooperative coroutine after resolving the entire activation. It uses [[crates/go/bridge.go#wasmSession#Advance|wazero]] or the native [[crates/bridge/src/ffi.rs#workflow_advance|C ABI]]. Each run owns its session and borrows one response frame at a time.

Each [[crates/core/src/lib.rs#Activation]] maps one-shot hook receipts, successful attempts and timers to guest futures by ID. The engine handles failure, delayed retries and cancellation without polling the guest. The host releases pending work after committing a [[crates/core/src/lib.rs#Terminal|terminal result]].

### Production history shadow replay

[[crates/core/src/spec9.rs#Replay]] checks steps, waits, hooks, attributes and version-gated reservations in spec 9–11 histories against a guest. The opt-in [[crates/bridge/src/lib.rs#Engine#shadow|bridge]] exposes activations and a read-only report.

The [[crates/bench/production.mjs|host adapter]] hydrates payloads with the SDK and supplies the seeded first ULID. [[crates/core/src/spec9/order.rs#consumption_order]] validates dense slots and merges speculative writes in consumption order. A mark crossing a supplied tail boundary requires a full load.

[[crates/world/src/history.rs#Snapshot#project]] checks the physical prefix supplied by a native World. Each adapter extracts binary frames separately from metadata. [[crates/core/src/spec9/identity.rs#first_ulid]] reproduces the initial correlation without looking ahead. [[crates/world/src/history.rs#clock]] uses the stamped VM or the handler's default. Replay binds host-clock sleeps to committed deadlines.

[[crates/payload/src/storage/sdk.rs#SdkCodec#decode_hook]] accepts same-run frames and the SDK's sealed Local World receipts. The host authenticates and decompresses them before deserialization. The [[crates/bridge/src/python/replay.rs#replay_local|PyO3 replay adapter]] releases SQLite before the first callback and keeps the recorded result out of the guest.

[[crates/python/workflow_sdk/app.py#WorkflowApp#replay]] uses the registered Python coroutine with positional SDK arguments. Step bodies never run. Retry attempts belong to the production step owner. [[crates/python/workflow_sdk/app.py#ReplayReport]] distinguishes recorded lifecycle from computed output and proposed calls from pending operations.

The guest issues calls before the adapter matches them to production correlations. Inline starts carry creation data; background attempts follow a separate creation. Retries do not wake the guest. A terminal step failure rejects its promise. [[crates/core/src/spec9.rs#Report]] separates unrecorded calls from pending operations and records the slots of guest activations.

The [[crates/bench/shadow-guest.mjs|guest]] reports [[crates/core/src/spec9/hooks.rs#HookInterest]] after each drain. [[crates/core/src/spec9/hooks.rs#Inbox]] holds registration outcomes separately from payloads until claimed. A race can leave a recorded loser outstanding when the guest finishes. Ordinary turn execution still requires complete settlement.

[[crates/core/src/spec9/hooks.rs#StartHook]] identifies an admission-time registration. [[crates/core/src/spec9.rs#Replay]] consumes a normal draw for its first matching call but binds the admission ID, including parked pre-start receipts. Later calls use fresh IDs. The SDK handles admission and victim wakes.

[[crates/core/src/spec9/hooks.rs#HookEnd]] carries a conflict or forced takeover separately from user data. A conflict settles registration with the owner when the guest can construct it. A takeover leaves earlier payloads deliverable and never advances delivery time. The guest reuses the same rejection across later awaits.

The [[crates/bench/shadow-guest.mjs|guest controller]] changes its signal synchronously on abort. Rust checks the controller's extra identity draw, observes the system hook without a promise waiter and retires it on receipt. [[crates/core/src/spec9/live.rs#decide]] keeps uncommitted abort requests through the terminal drain. [[packages/core/src/serialization.ts#getStepRevivers]] attaches native step readers to the stream and local notifications identified by the Rust-decoded descriptors.

[[crates/core/src/spec9/resources.rs#Resource]] models rate reservations on spec 10 and later, and locks on spec 11. The World owns admission and handoffs. Replay matches each decision by correlation and key. Release uses the original acquisition slot and fencing token without drawing another correlation. The [[crates/bench/resource-guest.mjs|guest]] rejects protected work under expired leases, but permits release and reconciliation.

[[crates/core/src/spec9.rs#AttributeWriter]] distinguishes workflow changes, which must match the guest call and resume it without advancing delivery time, from step writes, which identify a step attempt and consume no workflow ID.

### Production World handoff

[[crates/python/workflow_sdk/app.py#WorkflowApp#continue_run]] takes over a paused Local, Postgres or Vercel World run. Each action uses a fresh [[crates/core/src/spec9/live.rs#Session|live session]] with one-shot hooks and a complete snapshot. The read-only replay report cannot dispatch work.

[[crates/world/src/handoff.rs#deliver]] handles one existing ordinary hook, one new serial inline step or terminal success or failure. [[crates/world/src/handoff.rs#World]] checks both cursors inside each write transaction and commits event and entity changes together. Only the physical cursor advances for a receipt. A displaced decision requires a reload.

The claim commits before the [[crates/world/src/handoff.rs#Host|host]] runs its body. The SDK correlation ID is the step's idempotency key. [[crates/world-local/src/sdk/handoff.rs#deliver]] leaves interrupted SQLite claims for [[packages/world-local/src/orphaned-steps.ts#releaseOrphanedSteps|TypeScript startup recovery]]. Its retry event can omit the attempt number. The guest never adopts an existing claim.

[[crates/world/src/handoff.rs#compression]] selects a codec for the original deployment. [[crates/payload/src/storage/sdk.rs#SdkCodec#encode]] marks positional step inputs and wraps same-run payloads with compression before encryption. Each adapter claims the resume ID and digest of the [[crates/world/src/handoff.rs#Write|stored bytes]] atomically with the receipt.

### Native Vercel World

[[crates/world-vercel/src/lib.rs#VercelWorld]] implements [[crates/world/src/lib.rs#Reader]] for static Vercel World runs at specs 9–11. Reads are project-scoped. [[crates/world-vercel/src/lib.rs#VercelWorld#with_deployment]] binds writes to one deployment.

[[crates/world-vercel/src/http.rs#Client#request_headers]] supplies explicit scope, bearer and W3C trace headers to a reusable TLS client. An authenticating REST API proxy can omit the token. The client never follows redirects or picks up ambient credentials. [[crates/world-vercel/src/http.rs#Client#get]] retries an interrupted page from the same cursor. [[crates/world-vercel/src/http.rs#Client#post]] never automatically repeats a mutation.

[[crates/world-vercel/src/lib.rs#VercelWorld#get_run]] checks the lazy v2 identity and status. [[crates/world-vercel/src/lib.rs#VercelWorld#metadata]] treats a future expiration timestamp as a retention deadline, allowing replay and duplicate acknowledgement until it passes. [[crates/world-vercel/src/frames.rs#parse]] splits the v5 list stream into CBOR metadata and opaque SDK bodies. [[crates/world/src/cbor.rs#value]] normalizes CBOR dates in both hosted and Postgres metadata. [[crates/world-vercel/src/frames.rs#document]] lifts stored consumption marks before replay.

The first complete page pins both counters. Later appends do not extend the requested prefix. [[crates/world-vercel/src/lib.rs#VercelWorld#run_codec]] resolves an encrypted run's key for the recorded deployment unless the host supplied it. [[crates/world/src/history.rs#Snapshot#project]] verifies the prefix before the [[crates/bridge/src/python/replay.rs#replay_local|Python replay bridge]] starts the guest.

For hosts with their own in-band writer, [[crates/world-vercel/src/lib.rs#VercelWorld#event_log]] returns the verified log and counters before payload decoding. [[crates/world-vercel/src/steps.rs#VercelWorld#append_inline_steps]] sends a fenced group of opaque step frames once. It only accepts adjacent receipts with matching identities, clocks and consumption marks. An incomplete or displaced result requires a reload. The [[crates/bridge/src/node_vercel.rs#VercelEvents|Node binding]] schedules blocking I/O on N-API workers, keeping the connection pool process-wide and the credentials request-local.

### Native Vercel admission and writes

[[crates/world-vercel/src/write.rs#VercelWorld#append_lifecycle]] checks static admission, start and terminal receipts against the run, deployment and slot. [[crates/bridge/src/node_vercel.rs#VercelEvents]] exposes these writes and explicit close on N-API workers.

[[crates/bridge/src/node_vercel.rs#resolve_write]] preserves [[crates/world-vercel/src/write.rs#WriteError]] as a JS `VercelWriteError` with `runId`, `operation`, `code`, and optional `status` and `retryAfter` in seconds. An SDK adapter can surface a `run_created` conflict to the caller that also holds the queue acknowledgement. The binding itself neither assumes admission succeeded nor resends the write.

[[crates/world-vercel/src/lib.rs#VercelWorld#with_websocket]] scopes the optional events socket to one Function delivery and run. [[crates/world-vercel/src/websocket.rs#Channel#send]] sends single event or batch frames in order, matches request IDs and exposes the handler status to the same receipt checks as HTTP. Drain finishes an outstanding acknowledgement; an ambiguous response retires the shared channel without retrying the write.

[[crates/world-vercel/src/lib.rs#VercelWorld#open_websocket]] can run on a host worker during delivery setup. Only the first `run_started` may choose HTTP while the upgrade is pending, before either transport sends the mutation. The opener hands its socket to the serialized writer without needing the writer lock. A failed upgrade, lost start response or explicit close cannot authorize a second attempt. The default without an opener is still a lazy upgrade on the first write.

[[crates/world-vercel/src/start.rs#VercelWorld#start]] resolves the run key after [[crates/world-vercel/src/start.rs#mint|minting a region-tagged ID]]. Only an explicit null key selects plaintext. Admission and queue submission have independent acknowledgements.

The first message carries the same input bytes as the confirmed creation, plus the creator environment. [[crates/world-vercel/src/start.rs#VercelWorld#publish]] routes the CBOR envelope through the regional queue proxy with the run as its concurrency key. After an uncertain response, [[crates/python/workflow_sdk/app.py#VercelWriteError]] exposes the run ID. [[crates/world-vercel/src/start.rs#VercelWorld#wake_pending]] rechecks deployment and status before publishing a wake without creation data.

[[crates/world-vercel/src/lib.rs#VercelWorld#load]] requires stable positions for writes and retains the authenticated codec. [[crates/world/src/handoff.rs#drive]] reloads a manually started run before activation. The [[crates/world-vercel/src/write.rs|v5 writer]] sends the observed physical position and expected in-band count. [[crates/world-vercel/src/write.rs#confirmed]] accepts the run ID as the implicit correlation only for lifecycle writes. Displaced, replayed, incomplete or mismatched receipts cannot authorize a body. An external hook receipt advances only the physical cursor.

### Native Vercel queue delivery

[[crates/world-vercel/src/lib.rs#VercelWorld#for_function]] uses request OIDC, direct Workflow and regional queue endpoints, and a shared connection pool. A supplied deployment key derives only its own run keys. [[crates/world-vercel/src/lib.rs#VercelWorld#completed_output]] resolves the stored terminal frame.

[[crates/world-vercel/src/queue.rs#VercelWorld#handle_queue]] accepts a binary queue/v2beta CloudEvent for a registered name. [[crates/world-vercel/src/queue/lease.rs#Lease]] verifies the receipt with a renewal before entering the common worker. Native Rust, Go and Python guests use the delivery clock.

[[crates/world-vercel/src/start.rs#VercelWorld#start_held]] overlaps a static run's creation and VQS send-and-hold. Only two confirmed replies allow [[crates/world-vercel/src/queue.rs#HeldStart#deliver]] to use the creation snapshot and original receipt. A declined hold goes through the normal trigger. Redelivery reloads the log.

[[crates/world-vercel/src/lib.rs#VercelWorld#with_run_ahead]] opts one replay-safe inline step into first-delivery speculation. [[crates/world-vercel/src/ahead.rs#Batch]] projects at most 16 start/outcome pairs and verifies their positions, identities and clocks before any terminal write or settlement. The ordinary worker still commits claims before bodies.

[[crates/world-vercel/src/lib.rs#VercelWorld#with_turbo]] overrides Core's activation preference for push, poll and held deliveries. [[crates/world-vercel/src/queue.rs#HeldStart#with_turbo]] scopes that override to one receipt. Python's [[crates/python/workflow_sdk/app.py#VercelWorld]] passes activation and replay-safe step options through PyO3. [[crates/world-vercel/src/queue.rs#HeldStart#admission_timings]] exposes preparation, creation and enqueue intervals separately.

[[crates/world-vercel/src/queue.rs#VercelWorld#work_once]] polls registered topics in rotation. The stable, opaque VQS message ID owns inline claims across handoffs. Only the current receipt can renew, release or acknowledge the delivery.

[[crates/world-vercel/src/queue/message.rs#Envelope#parse]] accepts one bounded multipart message. [[crates/world-vercel/src/queue.rs#Leased]] checks the route against the run, ignores terminal duplicates and forwards intermediate timer hops before resolving keys. The committed log supplies inputs. The [[crates/world/src/handoff.rs#World|writer contract]] returns the stored event time. A changed start time discards any projection and requires reloading.

[[crates/world-vercel/src/queue/lease.rs#Lease]] joins the renewal thread before settlement. A failed renewal stops new writes. If the [[crates/world-vercel/src/queue/lease.rs#Ack|acknowledgement]] reports coalesced wakes, [[crates/world-vercel/src/queue.rs#VercelWorld#consume]] reloads under the same receipt and spends the remaining step budget. [[crates/python/workflow_sdk/app.py#WorkflowApp#_sdk_guest]] replaces the coroutine and scheduler together.

[[crates/world-vercel/src/queue/send.rs#Message#send_step]] publishes a promoted retry before acknowledgement. On redelivery, [[crates/world/src/handoff/retry.rs#PendingStep#can_resend]] limits repair to unstarted background creations and stamped promotions inside the deduplication window. [[crates/world/src/handoff/retry.rs#RetryExpiry]] bounds retry deadlines by the queue lifetime. A settled step sends an orchestrator wake, even on redelivery after a lost wake.

### Rust Postgres World

[[crates/world-postgres/src/lib.rs#PostgresWorld]] implements the native production history contract for slot-numbered runs. The app, effective queue prefix and deployment must match the stored stamps. It uses the [[architecture#Architecture#Architecture notes#Postgres World migrations|shipping migrations]].

The read-only repeatable-read snapshot pins the last event ID and the independent in-band counter. [[crates/world-postgres/src/cbor.rs#decode]] separates CBOR metadata from the typed byte frame. [[crates/bridge/src/python/postgres.rs#PostgresConnection]] lends a single connection across a Python call's actions without holding its mutex during callbacks.

[[crates/world-postgres/src/write.rs#check]] advances the in-band counter conditionally before locking the run, then checks the physical tail in a fresh statement. Manual handoff refuses existing leases. [[crates/world-postgres/src/write.rs#materialize]] and [[crates/world-postgres/src/write.rs#wake]] update the entity and replace a Graphile job in the manual event transaction. Live-feed notifications follow commit.

### Native Postgres job execution

[[crates/world-postgres/src/start.rs#PostgresWorld#start]] commits a pending run, its first event, the in-band counter and a Graphile job atomically. The queue can rely on the stored input. Only the [[crates/payload/src/storage/sdk.rs#SdkCodec#hook_public_key|public hook recipient]] is persisted for encrypted runs.

[[crates/world-postgres/src/queue.rs#PostgresWorld#work_once]] selects a due flow for the registered names and namespace. [[crates/world-postgres/src/queue.rs#PostgresWorld#try_claim]] commits the Graphile lock and run delivery lease together. The lock holder changes even on redelivery of the same job ID. [[crates/world-postgres/src/queue.rs#Claim#verify]] fences each write and acknowledgement while [[crates/world-postgres/src/queue.rs#Claim#renew]] keeps the job live during callbacks.

[[crates/world/src/handoff.rs#deliver_job]] confirms a pending start before guest activation, registers one-shot hooks and retains the guest across step groups. It feeds committed event suffixes to the live session. [[crates/world-postgres/src/queue.rs#PostgresWorld#release]] restores messages left on the lease, queues a continuation at the body limit and acknowledges or reschedules the job in one transaction.

[[crates/python/workflow_sdk/app.py#WorkflowApp#start]] and [[crates/python/workflow_sdk/app.py#WorkflowApp#work_once]] resolve optional per-run keys outside the guest. The worker reports an idle queue separately from an acknowledged terminal duplicate.

### Native SDK failures

[[crates/world/src/handoff.rs#StepOutcome]] separates a durable rejection from a callback error. In the production event protocol, [[crates/python/workflow_sdk/app.py#FatalError]] rejects a step immediately. Other body exceptions abort delivery.

[[crates/python/workflow_sdk/runtime.py#Workflow#_activate]] rejects the matching future before draining the loop. Only an uncaught workflow exception becomes a failed [[crates/core/src/spec9.rs#GuestReply]]. The engine validates later sibling events without waking the settled task. After a caught rejection, the [[crates/core/src/spec9/live.rs#Session|live session]] checks for unfinished work at the end of the committed suffix. A prefix can have a computed error while the recorded status is still running.

[[crates/payload/src/storage/sdk/failure.rs#SdkCodec#decode_failure]] projects SDK Error reducers onto names, messages and explicit causes. Replay compares those values independently of stacks and ciphertext. [[crates/payload/src/storage/sdk/failure.rs#SdkCodec#encode_failure]] wraps the reducer with the same compression and encryption as a result. The World stores the same frame in the event and entity. A committed user failure ends the job; a delivery error remains eligible for retry.

### Native parallel step delivery

[[crates/world/src/handoff/steps.rs#prepare]] validates all pending step owners and bounds a group by the delivery budget and the host's [[crates/world/src/handoff/steps.rs#ConcurrentSteps|concurrency limit]]. Hosts without a concurrent executor can join steps serially.

The driver claims the group in issue order before entering any body. [[crates/world/src/handoff/steps.rs#run_batch]] runs bodies and encodes results on scoped threads. One writer commits successes and rejections as they arrive, even if a sibling raises. A refused write stops publication, and all threads join before lease release. [[crates/python/workflow_sdk/app.py#WorkflowApp#work_once]] copies the host context for each body and keeps workflow scheduling on the guest loop.

[[crates/world/src/history.rs#Snapshot#project]] tracks open inline attempts per correlation. A completed sibling or an unrelated event cannot erase an open claim. Only a matching message can restart it. A yield retains the owner message under a fresh Graphile job key so a redelivery with a smaller budget can finish the group.

### Native hook joins

[[crates/world/src/handoff/waits.rs#Group#prepare]] validates distinct one-shot tokens. [[crates/world/src/handoff/hooks.rs#Group#register]] commits the registrations before any sibling step starts. [[crates/python/workflow_sdk/app.py#JobResult]] reports unresolved tokens in issue order, including alongside deadlines and yields.

Only the outcome of a leased inline step can cross a gap of sibling hook receipts. [[crates/world/src/handoff/hooks.rs#Receipts]] authenticates each receipt and checks its slot, run, version, correlation and token. The retained session sees the receipts in physical order before the result. They advance only the physical cursor.

[[crates/world-postgres/src/write.rs#check]] reads the gap under the job and run locks before materializing the outcome. [[crates/world-vercel/src/lib.rs#VercelWorld#read_range]] fetches only the intervening slots and the confirmed outcome. [[crates/world-vercel/src/write.rs#VercelWorld#write_event]] requires the stored outcome and logical value to match. A changed in-band counter or invalid range stops the delivery.

### Native one-shot hook senders

[[crates/python/workflow_sdk/app.py#WorkflowApp#prepare_resume]] resolves the owner outside the guest. [[crates/world/src/resume.rs#HookTarget#prepare]] checks namespace and encryption metadata. A prepared send pins the target and stored bytes until the caller drops it.

[[crates/payload/src/storage/sdk.rs#SdkCodec#seal_hook]] compresses for the target and seals to its published recipient without fetching the run key. [[crates/world/src/resume.rs#HookResume#resume_id]] uses the hook ULID for native one-shot submissions. The digest covers the exact frame. Re-encoding can change it. Independent TypeScript senders choose their own IDs.

[[crates/world-postgres/src/resume.rs#PostgresWorld#send_resume]] checks for a prior receipt under the run lock, rechecks ownership and commits the event and Graphile job together. [[crates/world-vercel/src/resume.rs#VercelWorld#prepare_resume]] requires backend deduplication. [[crates/world-vercel/src/resume.rs#PreparedResume#send]] retries a resolved write only on explicit request. Once confirmed, only the payload-free wake can be retried.

### Native background steps

[[crates/world/src/handoff/retry.rs#StepMessage#parse]] reads dispatch identity from Graphile JSON and Vercel CBOR. A separate creation or a retry that transferred inline ownership must be in the committed log before the worker executes a body.

The [[crates/world/src/handoff/retry.rs|step driver]] matches the name, correlation and optional creation event ID. It uses the recorded arguments and counts committed starts, ignoring queued input copies. It bypasses workflow initialization. Background writes advance only the physical cursor. [[crates/world-postgres/src/write.rs#materialize]] claims a pending step at attempt zero and preserves the first start time across retries.

[[crates/world/src/history.rs#Snapshot#project]] distinguishes queued steps from open inline claims. On a workflow wake, [[crates/world/src/handoff/steps.rs#prepare]] leaves those steps with their messages. [[crates/world/src/handoff.rs#Action]] reports pending dispatches separately from a known retry deadline. [[crates/world-postgres/src/queue.rs#Claim#park]] repairs missing sends under a verified tail without replacing delayed or running jobs.

### Native Postgres retries

[[crates/world/src/handoff/retry.rs#outcome]] applies the registered retry policy to explicit [[crates/python/workflow_sdk/app.py#RetryableError]] outcomes. Exhaustion rejects the awaitable with a fatal error containing the last retry request.

The first retry moves an inline step to a keyed message. [[crates/world-postgres/src/queue.rs#Claim#schedule]] sends it in the event transaction with the shared [[crates/core/src/spec9/dispatch.rs#step_key|step key]]. [[crates/world-postgres/src/queue.rs#Claim#park]] repairs missing messages for verified pending retries. An existing job keeps its identity and deadline.

The [[crates/world/src/handoff/retry.rs|retry driver]] validates the creation, name and recorded attempts. [[crates/core/src/spec9/dispatch.rs#delivery]] checks the deadline and attempt budget without activating the workflow. [[crates/python/workflow_sdk/app.py#step_attempt]] counts committed starts, including interrupted attempts. The background attempt leaves the in-band cursor unchanged. [[crates/world-postgres/src/queue.rs#PostgresWorld#release]] reschedules the job in place or acknowledges it with a new workflow wake.

When the last allowed attempt crashes, the failed event names the refused next attempt. The step row stays on the previous start. [[crates/world-postgres/src/write.rs#materialize]] checks that start before accepting the failure. A terminal background result sets the recovery marker before the wake is queued.

### Native joins of steps and sleeps

[[crates/world/src/handoff/waits.rs#Group#prepare]] separates steps from durable sleeps in a suspension. Only bodies spend the delivery budget. The writer checks event capacity for the known group before claiming work.

[[crates/world/src/handoff/waits.rs#Group#create]] commits all new deadlines between the selected step starts and the first callback. The retained session consumes those creations in the same suffix as the starts and outcomes. A later delivery completes due waits in issue order. [[crates/world/src/handoff/waits.rs#Group#park]] reports the earliest timer or retry deadline. [[crates/world/src/handoff.rs#Outcome]] keeps all open waits across a yield.

[[crates/core/src/spec9/dispatch/timers.rs#before_completion]] selects the earliest successor of each completing chain. The [[crates/world-vercel/src/queue.rs#Leased|Vercel delivery]] confirms that send before the completion write. [[crates/core/src/spec9/dispatch/timers.rs#arm]] also covers the incoming timer if it fired early, even when a sibling is due sooner.

### Native Postgres timers

[[crates/world-postgres/src/write.rs#materialize]] creates the wait row and [[crates/world-postgres/src/queue.rs#Claim#schedule]] schedules the first Graphile job in the event transaction. Completion requires the lease, both cursors and a due wait with the same deadline.

On completion the same transaction covers a missing successor of a TypeScript timer chain. Any live job for that wait and deadline, including an intermediate hop or re-arm with a different key, already covers it. [[crates/world-postgres/src/queue.rs#Claim#open_timer]] carries an early timer through a yield.

The [[crates/world-postgres/src/queue/timer.rs#Target|Postgres sender]] and [[crates/world-vercel/src/queue/send.rs#Message#timer|Vercel sender]] use [[crates/world/src/timer.rs#Continuation#next]] for the shared [[crates/core/src/spec9/dispatch/timers.rs#Timer#plan|deadline grid]] and the SDK's continuation keys. [[crates/world-postgres/src/queue.rs#PostgresWorld#try_claim]] advances intermediate hops under the job lock alone, without replaying the run. [[crates/world-postgres/src/queue.rs#Claim#park]] replaces an early final timer with a new attempt before acknowledging it. The Python [[crates/python/workflow_sdk/app.py#JobResult]] reports the final deadline for both parked and forwarded sleeps.

### Shared first-delivery policy

[[crates/core/src/spec9/startup.rs#plan]] selects a full load, admission before activation, or overlap with a required start write. It uses delivery facts and host capabilities, never a guest language.

Only overlap projects a start slot. When that slot is missing, the [[packages/core/src/runtime/spec9/delivery.ts|delivery loop]] folds the start receipt first, then checks for gaps before replay. A remaining hole still drains speculative writes.

[[crates/world/src/handoff.rs#drive]] asks Core before a queued start. The [[crates/bridge/src/dispatch.rs#exchange|dispatch bridge]] supplies the same planner to the Rust-backed Node and QuickJS delivery paths through the [[crates/bench/host-modules.mjs|host import table]]. [[packages/core/src/runtime/spec9/first-delivery.ts#planStart]] is the ordinary TypeScript reference. [[crates/core/src/spec9/startup.rs#inline]] separately checks whether a boundary permits bodies ahead of their claims.

[[crates/world-vercel/src/ahead.rs#Batch#confirm_start]] joins the required write before dependent mutations. [[crates/world/src/handoff.rs#deliver_job]] also joins after a failed activation and converts [[crates/core/src/spec9/startup.rs#ChangedClock]] to a reload. [[crates/world-vercel/src/queue/turbo_tests.rs#refused_held_start_never_commits_a_projected_result]] checks all guest stamps. The [[crates/bench/batches.test.mjs|bridge parity suite]] compares the same facts through WASM, native Rust and the TypeScript reference.

### Rust-driven simulator execution

[[crates/core/src/spec9/live.rs#Session]] drives one admitted delivery-clock run through the opt-in [[crates/bridge/src/live_payload.rs#Session#advance|simulator bridge]]. The SDK owns step execution and queue delivery. The World enforces the fence.

The [[crates/bench/live-workflow.mjs|delivery adapter]] pairs Rust with a Node or QuickJS guest for one invocation of the Node orchestrator. A turbo start can activate before its confirmation. [[crates/core/src/spec9/live.rs#Decision]] distinguishes a suspension from completion with a terminal drain. The host persists unrecorded terminal calls without dispatching them.

Each simulator delivery has exclusive bridge sessions until its handler settles. The [[crates/bench/bridge.mjs|Wasm pool]] copies replies out of linear memory and drops the [[crates/bridge/src/lib.rs#Engine]] and frame before reuse. It bounds both idle count and memory per instance. Overlapping deliveries never share a live writer, timer claims, guest realm or replay state.

Both live [[crates/bench/guest.mjs|guests]] share the host's CBOR codec. Node copies projected values into the receiving realm. QuickJS-WASI copies them through temporary handles, using tuples for simple settlements and single-step replies without hook interest. The host reconstructs the same Rust frames before advancing. Neither realm shares mutable bytes with the other.

The [[crates/bench/guest.mjs|QuickJS adapter]] can restore a bounded runtime image before binding input and evaluating application code. Only the SDK bootstrap and its extensions are shared. Each VM has private memory and host callbacks, including a run-seeded random stream. A failed restore boots fresh. This cache is independent of [[architecture#Architecture#Experimental Rust execution core#Optional cold recovery|per-run recovery]].

The [[crates/bench/live-payload.mjs|live adapter]] registers large plain text and binary trees with [[crates/bridge/src/live_payload.rs#Roots#register]]. Registration can return the durable frame with its token in one call. A reference belongs to one replay session and can select a binary leaf by array or insertion-order map position. [[crates/bridge/src/live_payload.rs#Value#logical]] resolves it to immutable content for equality, including against inline history and both sides of a speculative repair.

The adapter compares exact encoded snapshots before reusing a handle and gives callers independent mutable values. Only authenticated matching step events can bypass materialization on replay. After an activation is unpacked, [[crates/bridge/src/live_payload.rs#Roots#rotate]] can retire a full generation only when no Rust value references it. Otherwise new values travel inline at capacity. [[crates/bridge/src/live_payload.rs#Session#advance]] drops resident values on completion, cold replay or error. Neither guest nor World receives a handle.

The [[crates/bench/live-serialization.mjs|live codec adapter]] uses [[crates/payload/src/devalue.rs#decode_live]] for workflow inputs, step inputs, results and hook receipts. [[crates/payload/src/devalue/write.rs#encode_invocation]] writes a marked argument vector, captures and receiver. The SDK owns state contexts, identity-bearing graphs, thrown step errors, compression and encryption.

The delivery-local cache compares a bare byte result or a single byte-array argument by exact content and shape. A matching compressed plaintext can skip inflation within the same byte budget. Encrypted reads must authenticate before reuse. Rust-backed delivery prepares these bytes on demand instead of also decrypting and inflating them in the TypeScript event prewarmer.

[[crates/payload/src/devalue.rs#validate_state]] checks frozen-state records without resolving them. The [[crates/bench/live-state.mjs|state adapter]] registers hook strings at the original slot and versions at delivery, never on speculative inspection. A fresh input compares by value; a committed version travels by reference. The guest applies changes with [[packages/core/src/state.ts#applyStateOps]], retaining unchanged objects.

Each step reads and writes through its own [[packages/core/src/serialization/state-refs.ts#StateContext]] layer. A missing base on a cold queued attempt triggers [[packages/core/src/serialization/state-recovery.ts#recoverStateContext]] from the run's durable log. An uncommitted result cannot become another step's base.

[[crates/bench/web-values.mjs|Guest web bindings]] schedule HTTP body reads as steps. [[crates/payload/src/devalue.rs#validate_web]] checks headers, body references and stream descriptors. [[packages/core/src/serialization.ts#getStepReducers]] starts the native pipe; [[packages/core/src/serialization.ts#getStepRevivers]] reopens handles with the owning run, deployment, public key, flush state and run-ready barrier. Replay never opens a reader.

[[crates/payload/src/devalue/write.rs#encode_live]] preserves SDK step and workflow references, registered classes and instances, error values and undefined fields. Rust compares the captured environment and bound arguments as data. The [[crates/bench/sdk-values.mjs|realm adapter]] matches registered class IDs across separately bundled routes. The sender's constructor serializes its own private fields; the receiving registry supplies the constructor for revival. Step references become proxies in the workflow and registered bodies in a step, through [[packages/core/src/serialization.ts#getStepRevivers]]. The bundle's [[packages/core/src/runtime/child-run-completion.ts#awaitChildRunCompletion]] shares one system hook across awaited children.

[[crates/core/src/spec9/dispatch.rs#creations]] reserves no inline capacity for a step with unserializable arguments. [[packages/core/src/runtime/spec9/step-wait-creation.ts#finalizeUnserializableStep]] writes a placeholder and failure after the ordinary creations. Only the placeholder admits an attempt-one failure without a recorded start.

[[crates/bridge/src/live_payload.rs#Roots#initial]] can register a large argument list as it is decoded. [[crates/bridge/src/live_payload.rs#Roots#serialize]] encodes a matching root or byte leaf directly. For each shape, a delivery can reuse its last binding and plaintext pair by exact byte comparison. Authentication still precedes reuse, and each read creates fresh mutable values.

[[crates/core/src/spec9.rs#Replay]] keeps correlation IDs for duplicate detection and indexes open calls by guest issue order. A partial commit marks only the creations that landed. [[crates/core/src/spec9/order.rs#consumption_order]] checks physical suffixes. A changed prefix without a verified repair requires a fresh engine and guest. The physical slot count is independent of the writer's in-band position.

### Experimental workbench delivery

[[packages/core/src/runtime.ts#workflowEntrypoint]] consults [[packages/core/src/runtime/experimental-core.ts#experimentalCore]] at route creation. The default remains TypeScript. Explicit Rust selections require a matching registered host and a spec 9–11 delivery.

The [[crates/bench/workbench-preload.mjs|Node preload]] shares a lazy registration across bundled SDK copies. The [[crates/bench/workbench-host.mjs|local host]] runs the same Rust adapters as the simulator against the app's workflow code, registered steps and shipping SQLite or Postgres World. The [[crates/bench/live-vm.mjs|scoped VM adapter]] keeps the Node delivery loop while the run's stamp selects Node or QuickJS independently of the Rust binding.

[[crates/bench/pack-host.mjs]] links the [[crates/bench/host-modules.mjs|delivery adapters]] into a standalone ESM host. The [[workbench/nextjs-turbopack/instrumentation.ts#register|Turbopack]] and [[workbench/nextjs-webpack/instrumentation.ts#register|webpack]] workbenches share a [[workbench/nextjs-turbopack/rust-core-e2e.ts#registerRustCore|lazy loader]] when the deployment selects Rust WASM. Both [[workbench/nextjs-turbopack/next.config.ts|Turbopack]] and [[workbench/nextjs-webpack/next.config.ts|webpack]] trace the host and binaries into the flow function. Only development and the simulator require the checkout's import hooks.

Other local production servers use [[crates/bench/workbench-preload.mjs]] to register the standalone host by file URL before their framework loads the flow route. The package stays outside the app so builders that discover workflows across the whole source tree cannot transform the bundled SDK as application code.

[[crates/bench/packaged-host.mjs]] pins a WASM or napi-rs binding at package time and can bind an external guest to selected workflow names. [[crates/bench/live-workflow.mjs]] awaits its activation reply before advancing the same Rust session. The SDK still owns the queue, World and registered step bodies. [[crates/sdk/src/lib.rs#Guest]] exposes the Rust future and waiters independently of the turn engine for hosts that already own an SDK event session.

The host reuses [[packages/core/src/workflow.ts#compileWorkflowBundle|SDK-compiled scripts]] for Node and caches QuickJS bytecode separately. Each guest evaluates the bundle with its original filename and offsets in a fresh realm. The [[crates/bench/guest.mjs|guest]] rebuilds nested step errors and forwards uncaught rejections to the SDK's fenced failure path.

[[packages/core/src/runtime/delivery.ts#resolveWorkflowCodeForRun]] resolves stored dynamic source before replay. [[crates/bench/live-workflow.mjs]] checks the static bundle only for static runs. [[crates/bench/guest.mjs]] sends QuickJS rejections as data to preserve non-Error throws, causes and hook ownership fields. [[crates/payload/src/devalue.rs#validate_reducer]] checks ordered map entries before the receiving realm revives them.

For a fresh conflict receipt without a version, [[crates/bench/live-writer.mjs]] uses the matched hook creation request's version. [[crates/core/src/spec9.rs#Replay]] accepts an issued step's out-of-band attribute write before its optimistic start commits. The write cannot authorize a step outcome.

[[packages/core/src/runtime/helpers.ts#REPLAY_RESOLVE_DATA]] asks for full event data on Rust replay reads and inline deltas because Rust checks recorded step arguments. [[crates/bench/production-event.mjs]] removes the hosted run ID only when it represents an implicit lifecycle or step-attribute correlation. The same rule covers write receipts and cold histories.

[[crates/core/src/spec9/hooks.rs#HookInterest]] carries optional metadata and creation options by operation ID. Replay checks whether the recorded hook is public or private. [[crates/core/src/spec9/live.rs#decide]] supplies metadata only for uncommitted creations and keeps disposals in the terminal drain so retained tokens can be released early.

### Rust run-ahead and recovery

[[crates/core/src/spec9/ahead.rs#boundary]] classifies a suspension using hook observation, external steps, near-due waits and the run's ordering mode. The [[crates/bench/live-ahead.mjs|adapter]] connects it to the SDK's asynchronous delivery loop.

[[crates/core/src/spec9/ahead.rs#fold_read]] excludes speculative echoes and stops at a displaced slot. The host keeps its cursor behind skipped events and rebuilds the log from committed responses or another read. [[crates/core/src/spec9/live.rs#Repair]] compares the original and corrected suffixes with simultaneous aliases, preserving consumption order and rejecting changed values or unsafe insertions. Only newly visible rows reach the retained guest.

[[crates/core/src/spec9/writer/speculative.rs#Group]] combines unsent dependent writes only when the World guarantees the outcome barrier. The writer validates each receipt's time and consumption mark, counts allocations even for sealed refusals and stops on the first failed dependency. A hazard restricts queued work to outcomes whose starts committed.

The [[crates/core/src/spec9/writer.rs#View]] identifies an unsent serial ticket that can grow. Only the first batch after a fresh `run_started` receipt gets a timed collection budget based on that request's duration. Subsequent batches pipeline with guest execution. Only the idle timer can refresh; depth, a read, a drain or a restriction ends the wait. Host timers wake the queue, never authorize a send.

[[crates/core/src/spec9/writer/speculative.rs#Group#fits]] keeps the ordinary 16-event cap for fan-out. Sequential claim/outcome pairs share the [[crates/core/src/spec9/ahead.rs#paired_slots|depth budget]] with the native World; one further claim can ride beside the pending outcomes. The byte limit and checks on each receipt still apply.

[[crates/core/src/spec9/writer.rs#Writer#with_serial_batch_target]] accepts an optional World preference in opaque payload bytes (`serialBatchTargetBytes` on the host). [[crates/core/src/spec9/writer/speculative.rs#Group#at_target]] stops growing a serial group after a completed step reaches the target. This adds no timer, does not enlarge the run-ahead depth or hard byte limit and cannot release a dependent ticket before confirmation. Zero or absent preserves ordinary grouping.

### Rust simulator write fence

[[crates/core/src/spec9/writer.rs#Writer]] owns fenced write planning per delivery, independently of the guest. The [[crates/bench/live-writer.mjs|writer adapter]] keeps payloads and performs World I/O. The reference uses [[packages/core/src/runtime/spec9/in-band-writer.ts#InBandWriter]].

The [[crates/bridge/src/compact.rs#exchange|compact writer protocol]] maps positional requests to the same [[crates/core/src/spec9/writer.rs#Input]] as named frames. Neither encoding changes durable payloads or the writer's authority over ordering, receipts and fences.

[[crates/core/src/spec9/writer.rs#Plan]] freezes the ticket, expected in-band count, skipped-event cursor and optional consumption mark. A feed echo affects the predicted slot, never the fence. The writer advances the count on allocation and the complete cursor only on a complete report.

[[crates/core/src/spec9/writer.rs#Writer#with_resolved_batch_reports]] accepts the World's guarantee that lazy batch receipts leave skipped events fully resolved or flag an incomplete report. For a multi-event speculative group Core may omit the echo of the submitted payloads. [[crates/core/src/spec9/writer/speculative.rs#Group#settle]] rejects duplicate positions before those payloads are reused.

The [[crates/bench/live-writer.mjs|SDK writer adapter]] carries that decision as `omitStepPayloadEcho`. [[packages/world-vercel/src/events.ts#createWorkflowRunEventBatch]] forwards it only on explicitly lazy in-band batches. [[crates/world-vercel/src/lib.rs#VercelWorld#with_compact_step_receipts]] enables the same preference in Rust. Servers may answer with ordinary echoes; neither the hint nor an absent payload substitutes for receipt validation.

The [[crates/bridge/src/lib.rs#Engine#write_plan|bridge]] returns a [[crates/core/src/spec9/writer.rs#View]] after each input. An unanswered write holds later tickets while retryable. A stale fence or exhausted recovery window stops the writer. The host sends any messages owed by committed writes and handles redelivery with a fresh writer.

[[crates/core/src/spec9/writer/batch.rs#chunks]] bounds batches of independent creations by count and payload size. A batch has one ticket but predicts a position per item. [[crates/core/src/spec9/writer/batch.rs#settle]] validates the ordered responses before releasing work. Sealed refusals can advance the fence without creating a dispatch obligation.

### Rust simulator queue decisions

The [[crates/bridge/src/dispatch.rs#exchange|dispatch bridge]] exchanges metadata only. The [[crates/bench/live-dispatch.mjs|host]] owns queue I/O, registered bodies and payloads. A delivery keeps the same queue planner across guest restarts.

[[crates/core/src/spec9/dispatch.rs#creations]] spends the host's inline capacity on new steps and places waits last. [[crates/core/src/spec9/dispatch.rs#dispatch]] selects retention, input carriage and a stable step key. [[crates/core/src/spec9/dispatch.rs#resends]] respects deduplication age unless the World lost its queue. [[crates/core/src/spec9/dispatch.rs#delivery]] uses recorded attempts, outcomes and retry deadlines on redelivery.

[[crates/core/src/spec9/dispatch.rs#StepIndex]] keeps open steps in creation order and remembers finished IDs across scheduling passes. The host checks immutable event identities before sending a suffix. A replaced prefix resets the index; its cursor counts projected rows independently of the writer's slots. The [[crates/bench/live-writer.mjs|writer adapter]] opens a bridge session only on its first operation.

The [[crates/bench/live-dispatch.mjs|queue adapter]] reuses byte-identical small requests for pure boundary, creation and settled-outcome decisions within one delivery. Empty timer searches and reads without speculative overlap need no decision. Stateful operations always reach Rust.

The queue adapter uses the host's [[packages/core/src/runtime/spec9/wait-timer.ts#coalescedTimerHorizonMs|coalescing horizon]] for the no-op check. When a rate reservation moves or a timer send fails, it drops the host claim and calls [[crates/core/src/spec9/dispatch/timers.rs#Claims#release]] so the new deadline can be armed.

[[crates/core/src/spec9/dispatch/timers.rs#arm]] keeps reservations on independent timer chains. Rate timers can wake within the in-process wait window. Lock backstops keep one grid key per deadline. [[crates/core/src/spec9/dispatch.rs#delivery]] refuses a retry under an expired lease held since the step's creation, while honoring its first attempt.

[[crates/core/src/spec9/dispatch/timers.rs#owned_waits]] identifies eligible wait chains. [[crates/core/src/spec9/dispatch/timers.rs#before_completion]] selects successors before a completion commits. [[crates/core/src/spec9/dispatch/timers.rs#Claims]] reserves the group before sending. The host releases failed claims. [[crates/core/src/spec9/dispatch/timers.rs#Timer]] anchors each hop on the wait deadline.

The Node live profile takes a host time for new relative sleeps, independently of the guest clock. [[crates/core/src/spec9.rs#Replay]] binds an already created wait to its recorded deadline. Shadow replay still validates projected deadlines strictly.

### Optional cold recovery

The [[crates/bench/recovery.mjs|recovery driver]] uses ordinary replay unless the host supplies both a checkpoint provider and a cache. Restores bind the guest and scheduler to one build, run and committed prefix.

[[crates/core/src/checkpoint.rs#Checkpoint]] captures scheduler state at a blocked turn. Restore checks the version and pending operations. The [[crates/bench/continuation.mjs|Node probe]] pairs this state with a hand-written companion. The [[crates/dylink/host.mjs|image adapter]] restores an entire QuickJS-WASI image including Rust instead.

The journal verifies the prefix and supplies a fresh write fence. [[crates/core/src/lib.rs#Engine]] checks the [[crates/core/src/lib.rs#Input|resume offset]] in complete turns before replaying the committed suffix. Only a live decision reaches persistence. Fallback to full replay happens before the write; a failed commit cannot publish a checkpoint.

[[crates/world-local/src/recovery.rs#LocalWorld#commit_checkpoint]] marks the final event of a blocked decision in the same transaction as the write. [[crates/world-local/src/recovery.rs#Position#verify]] checks both sequences, turn count and a unique commit token, so equal-length forks of an append-only log cannot exchange checkpoints.

[[crates/world-local/src/recovery.rs#LocalWorld#load_after]] authenticates the run and reads the suffix under one snapshot. [[crates/world-local/src/log.rs#suffix]] reconstructs complete turns, using step completion metadata and indexed hook lookups to resolve operations that started before the cut. The current full sequence fences the next write.

### Encrypted checkpoint cache

[[crates/payload/src/storage.rs#Codec#seal_checkpoint]] compresses opaque runtime bytes and seals them under a dedicated key derived from the run key. [[crates/payload/src/storage.rs#Codec#open_checkpoint]] authenticates the run ID and exact snapshot header before decompression.

[[crates/world-local/src/snapshots.rs#LocalWorld#save_checkpoint]] verifies the durable marker and in-band position under the write lock. A later receipt can extend the suffix, but an older save cannot overwrite a newer turn. [[crates/world-local/src/snapshots.rs#LocalWorld#evict_checkpoint]] checks the generation before deleting a rejected entry. Terminal writes remove the cache transactionally.

The [[crates/bench/recovery-native.mjs|native recovery driver]] compares the authenticated position from [[crates/world-local/src/snapshots.rs#LocalWorld#load_checkpoint]] with the position embedded in the guest and scheduler envelope. An unreadable entry is a cache miss; replay still requires an authenticated journal.

### Adaptive checkpoint capture

The [[crates/bench/policy.mjs|host policy]] matches the workflow, format and build before allowing adaptive recovery. A cost estimate cannot establish that a provider preserves observable guest state.

[[crates/core/src/policy.rs#Profile#observe]] learns a replay baseline, marginal cost per turn, exact restore and capture costs. [[crates/core/src/policy.rs#Profile#advise]] credits only work beyond a usable older checkpoint and weights the saving by the host's cold-hit forecast. The decision engine never sees this profile.

[[crates/bridge/src/lib.rs#policy]] evaluates the profile by value. The [[crates/bench/recovery-native.mjs|driver]] checks packed size again after capture and before publication. A skipped or oversized image leaves an older checkpoint usable. Terminal outcomes still clear the cache.

### Experimental Wasm shared libraries

The optional [[crates/bridge/src/dylink.rs#workflow_api_v1]] provider exposes a versioned function table to [[crates/dylink/reactor.c]] and [[crates/dylink/quickjs.c]]. Only the latter depends on QuickJS. Each run has a private linear memory, table, stack and heap shared by its trusted modules.

[[crates/dylink/publish.c]] and [[crates/dylink/host.mjs]] pass the table address through private startup imports because the stock loader resolves functions only on the main module. The adapter borrows guest input synchronously and takes ownership of the Rust output. [[crates/dylink/quickjs.c#drive]] handles activation, job draining and replies inside Wasm. The host still owns persistence.

[[crates/bridge/src/typed.rs#run]] drives typed callbacks for signed integers and opaque handles. [[crates/bridge/src/typed/handles.rs#drive]] resolves reply handles to immutable payloads before the next engine transition. Only the initial input, delivery and commit use binding CBOR.

[[crates/bridge/src/typed/handles.rs#Scope]] bounds IDs and borrowed spans to one activation. [[crates/dylink/reactor.c#forward]] can return a root untouched. [[crates/dylink/values.c]] projects typed fields into QuickJS and copies mutable buffers. New reply roots pass through [[crates/payload/src/lib.rs#Payload#from_node]] for validation. Retries retain values, never IDs.

The snapshot harness pins the guest source, transport and exact module builds because restored pointers depend on identical layout.

### Native typed activations

The native adapters share the typed driver and payload rules with Wasm. Outer deliveries and commits use CBOR. An explicit forwarding mode lets Python and Go pass a whole root to a step or result without materializing it.

[[crates/bridge/src/python/callbacks.rs#activate]] invokes the asyncio guest directly through PyO3. [[crates/bridge/src/ffi.rs#workflow_drive]] invokes Go through cgo; [[crates/go/session.go#callbackPull]] uses a worker because cgo changes the thread-lock state that Go coroutines require at resume.

[[crates/bridge/src/ffi.rs#workflow_pull]] lets Go request a borrowed activation batch on the original coroutine. [[crates/bridge/src/typed/handles/pull.rs#Pull]] keeps the immutable backing values alive until the reply. [[crates/go/typed.go]] copies projected spans, batches small reply fields and rejects forwarding tokens from an earlier activation.

### Portable workflow payloads

The engine compares opaque handles. Rust owns materialized values through [[crates/payload/src/lib.rs#Payload]] and separately registered frames through [[crates/payload/src/arena.rs#Arena]]. Only pending retries retain input handles after commit release.

[[crates/bridge/src/payload.rs#exchange]] exposes codec operations and the frame arena through all bindings. [[crates/payload/src/node.rs#Node]] retains nested byte strings as buffers and preserves insertion order on binding transfers so SDK output serialization sees the original field order. Durable CBOR sorts keys independently. [[crates/payload/src/cbor.rs#decode_into]] translates a standalone frame directly into binding CBOR using the same validation as storage reads. A failed transfer discards partial output.

[[crates/bridge/src/payload.rs#validate]] checks frame IDs before replay. [[crates/payload/src/storage.rs#Codec#with_opaque]] pins the marker for adapter-owned frames. Equality then requires deterministic bytes.

[[crates/payload/src/lib.rs#Format]] selects the default SDK-compatible [[crates/payload/src/devalue/write.rs#encode|devalue subset]] or [[crates/payload/src/cbor.rs#encode|versioned CBOR]]. [[crates/payload/src/cbor.rs#decode]] validates the argument shape and bounds nested values. [[crates/payload/src/storage.rs#Codec#encode]] optionally compresses then encrypts. [[crates/payload/src/storage.rs#Codec#decode]] authenticates before inflating.

[[crates/payload/src/extension.rs#validate]] checks extension identity and schema version independently of class availability. The shared codec maps one descriptor to [[crates/payload/src/cbor.rs#EXTENSION_TAG]] or the SDK instance reducer. [[crates/bench/handles.mjs]], [[crates/python/workflow_sdk/runtime.py#Extensions]] and [[crates/payload/src/extension.rs]] own type mappings.

The portable JavaScript, [[crates/python/workflow_sdk/runtime.py#UnknownExtension|Python]] and [[crates/go/payload.go#UnknownExtension|Go]] bindings expose unknown type/version pairs as opaque objects with read-only metadata. Revival stops at the first unknown parent. Forwarding preserves the whole descriptor, including nested bytes, for a later registered reader. This application boundary is separate from raw transport records, adapter-owned frames and callback-scoped handles.

[[crates/world-local/src/lib.rs#LocalWorld#configure]] sets the native handle's codec. The host provides the same 32-byte run key and format after reopening. [[crates/world-local/src/lib.rs#Run#get]] checks the format. [[crates/world-local/src/lib.rs#Run#input]] authenticates protected input on cold loads and unbound writes. Retry input checks and receipt deduplication use the inner value because ciphertext changes with each nonce.

### Experimental cross-run encryption

The optional native hybrid feature separates a writer's [[crates/payload/src/hybrid.rs#SealTarget]] from the run owner's [[crates/payload/src/hybrid.rs#Recipient]]. It encrypts opaque frames independently of replay and same-run AES-GCM.

[[crates/payload/src/hybrid.rs#SealTarget#seal]] uses one-shot HPKE with ML-KEM-768 and X25519. [[crates/payload/src/hybrid.rs#Recipient#open]] requires the exact suite, project, run and purpose. It rejects other envelopes, including the shipping [[packages/core/src/sealed-box.ts#seal|X25519 sealed box]]. The prototype uses separate public descriptor and envelope markers.

### Experimental SQLite Local World

[[crates/world-local/src/lib.rs#LocalWorld]] stores prototype turns in the TypeScript Local World's SQLite schema. [[crates/world-local/build.rs]] reads the migrations from [[packages/world-local/src/db/schema.ts#MIGRATIONS]]. Only runs marked for the prototype are recovered.

[[crates/world-local/src/lib.rs#LocalWorld#commit]] checks the full log position under the write lock before changing events and materialized rows. [[crates/world-local/src/lib.rs#LocalWorld#resume]] deduplicates out-of-band hook receipts independently of the in-band fence. [[crates/world-local/src/log.rs#load]] reconstructs turns, pending work and unconsumed receipts from the log, so recovery needs no second store.

The optional native `local` feature routes Node, Python and Go requests through [[crates/bridge/src/local.rs#Handle#request]] and [[crates/world-local/src/lib.rs#Request#execute]]. The versioned CBOR transport preserves binary even in snapshots and opaque frames. The SQLite documents retain the TypeScript World's tagged JSON encoding. A handle owns a connection across calls. Node waits on libuv workers, Python releases the GIL and Go copies borrowed responses under the handle lock.

### Direct native Local World delivery

[[crates/world-local/src/delivery.rs#LocalWorld#prepare]] moves the decoded prefix into a cold engine input. It checks the workflow and optional caller position, resolves selected receipts in host order, and releases the read transaction before guest execution.

[[crates/bridge/src/typed.rs#replay]] returns a typed decision for Python callbacks. [[crates/bridge/src/typed/handles/pull.rs#Pull#advance_record]] exposes the equivalent Go pull path. The Rust library keeps the snapshot and record across both paths. Neither the World handle lock nor a database transaction spans guest work.

[[crates/world-local/src/delivery.rs#Fence#commit]] consumes the full snapshot sequence and delegates to the existing optimistic write transaction. Only committed effects, cursor and outcome return to the host. A newer receipt invalidates the fence even when it does not advance the in-band cursor.

### Python SDK worker

[[crates/python/workflow_sdk/app.py#WorkflowApp]] registers named coroutines and step bodies. [[crates/python/workflow_sdk/app.py#Client]] runs ready work outside the guest through the [[crates/python/workflow_sdk/app.py#World]] and [[crates/python/workflow_sdk/app.py#DeliverySession]] protocols.

[[crates/world-local/src/lib.rs#Snapshot#into_work]] projects committed pending effects, receipt IDs, logical time, sequence and outcome without sending history across the binding. [[crates/python/workflow_sdk/app.py#Client#_drive]] selects one job per turn, retaining a guest until a wait or terminal outcome. The caller drives another delivery after a deadline or receipt.

The sequence fence protects commits, not external side effects. [[crates/python/workflow_sdk/app.py#step_id]] combines the run and operation IDs for idempotency across repeated deliveries. Step exceptions become failure jobs, with only [[crates/python/workflow_sdk/app.py#RetryableError]] requesting another attempt. Workflow exceptions abort delivery.

### Incremental SQLite delivery

[[crates/python/workflow_sdk/runtime.py#LocalSession]] and [[crates/go/direct.go#LocalSession]] keep one guest and Rust engine across committed turns. Only the first delivery replays history. The execution core has no storage dependency.

[[crates/world-local/src/delivery.rs#Retained#prepare]] checks the same connection and codec generation, workflow, authenticated input envelope and in-band cursor. [[crates/world-local/src/log.rs#tail]] reads the contiguous suffix after the last full sequence. Only out-of-band hook receipts may extend the prefix. The host selects receipt order and grouping; unselected values survive the next commit.

[[crates/world-local/src/delivery.rs#Fence#commit_retained]] checks the exact prepared turn and full sequence before returning a new continuation. The engine releases the replay allocation at the live turn. A failed delivery, conflicting writer or terminal result discards the session. Recovery after eviction, a build change or process restart starts from SQLite with a fresh guest and engine.

## Wait timer delivery

Both spec 9 engines use [[packages/core/src/runtime/spec9/wait-timer.ts#createWaitTimerSender]] to claim, key and queue timers. Failed sends release their claim. Untimed locks rely on World wakes and timed locks use their grid key even during near-due sweeps.

After any acknowledgment, every open timed wait has a queued timer that the acknowledgment did not cover. So [[packages/core/src/runtime/spec9/consumed-position.ts#isNoopDelivery]] refuses the no-op exit to a delivery that may hold a coalesced timer while the earliest open wait is within [[packages/core/src/runtime/spec9/wait-timer.ts#coalescedTimerHorizonMs]]: it replays, and ends the wait or arms it again under a fresh key. A rate call the World reserves again drops its timer claim, so the new slot gets a timer.

[[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runQuickJSDelivery]] tracks completed sleeps across startup and the live loop. A completion queued behind a missing log slot is already durable even while the VM still reports the sleep as pending.

## Workflow execution model

Workflows consist of two types of functions:

1. **Workflow functions** (`"use workflow"`): Orchestrators that run in a sandboxed VM without full Node.js access
2. **Step functions** (`"use step"`): Individual pieces of logic with full Node.js runtime access

The framework uses compiler transformations to split workflow files into separate bundles for client, workflow, and step execution contexts.

New runs default to spec 11 (a single orchestrator per run behind the World's in-band fence, plus `experimental_rateLimit()` and `experimental_lock()`) on Worlds that declare the fence, rate limits and locks (Vercel, Local, Postgres), to spec 10 on Worlds that declare the fence and rate limits only, to spec 9 on Worlds that declare only the fence, and to spec 8 on Worlds without it; `WORKFLOW_SPEC_VERSION=8` opts out. Specs 10 and 11 are capability-only on top of spec 9, so they run on the spec 9 runtime. [[packages/world/src/spec-version.ts#mintedSpecVersion]] decides the version.

Concurrency locks ([[packages/core/src/lock.ts#experimental_lock]]) admit at most `concurrency` calls per key across every run of the project, queue the rest first come first served, and hand freed slots on. The World keeps each key's holders and queue and decides every lock event; [[packages/world/src/locks.ts|`packages/world/src/locks.ts`]] holds the decisions the Local and Postgres Worlds share, and it releases a run's lock calls when the run ends. The SDK sets no maximum `concurrency`: a World with one refuses a call above it with a `lock_failed` of reason `concurrency_too_high`, and the runtime maps each `lock_failed` reason to its error ([[packages/core/src/workflow/lock.ts#lockFailedError]]): `waitlist_full` and `concurrency_too_high` to their own errors, and every other reason (the call never held a slot) to `LockFailedError`. `LockLostError` is never from a World event: the runtime throws it under the lease rule, which is the SDK's on every World. Once the lease of a slot the run still holds has passed on the workflow's deterministic clock, a step already running may finish, but a new step, sleep, hook, rate limit or lock call throws it at its call site without writing anything ([[packages/core/src/workflow/lock-lease.ts#lockLeaseLost]]), and a step's retry that would start after the lease is failed with it instead of run ([[packages/core/src/runtime/spec9/step-delivery.ts#lockLostAtRetry]]); releasing stays allowed. The World returns each slot it hands on, and the writing runtime wakes that run ([[packages/core/src/runtime/lock-wake.ts#publishLockHandoffWakes]]). On a World that declares `lockTicks` (world-vercel), a lock answer may also name a lock tick, which the run sends to its deployment's reserved lock tick queue inside the workflow topics before its delivery acknowledges, failing the delivery if the send fails ([[packages/core/src/runtime/lock-tick.ts#armLockTick]]); the flow route runs it ([[packages/core/src/runtime/lock-tick.ts#handleLockTick]]), waking the runs the World owes a slot and re-arming itself. Ticks and handoff wakes go to the queue namespace of the flow route that sends them, the one its `workflowEntrypoint()` options name at build time, so a process missing `WORKFLOW_QUEUE_NAMESPACE` at runtime still sends them to topics its trigger consumes. A waiting call the World answers without a `retryAt` then has no timer of its own. The spec 9 README's "Concurrency locks (spec 11)" section describes the runtime side. The spec 9 runtime lives in [[packages/core/src/runtime/spec9/|`packages/core/src/runtime/spec9/`]], and the spec 8 one in [[packages/core/src/runtime/spec8/|`packages/core/src/runtime/spec8/`]].

Design notes live as markdown next to the code they describe, not in the docs site, which never links to source files: [[packages/core/src/runtime/spec9/README.md|`packages/core/src/runtime/spec9/README.md`]] (the spec 9 reference), `packages/core/src/runtime/spec8/*.md` (turbo mode, lazy inline step start, inline step message ownership, batched event writes), `packages/core/src/runtime/*.md` (eager processing, resilient start, durable and resilient hook resume) and [[packages/core/src/attributes-mvp.md|`packages/core/src/attributes-mvp.md`]]. Read the relevant note before changing that behaviour, and update it in the same change.

## Legacy queue wakes

For an [[packages/core/src/runtime/run-spec-routing.ts#isUnkeyedWake|unkeyed wake]], [[packages/core/src/runtime/run-spec-routing.ts#resolveRunSpec]] identifies the World that read the run. [[packages/core/src/runtime.ts#workflowEntrypoint]] uses that World to requeue the wake with the run's version before replay.

Past the delivery limit, transient infrastructure failures leave the wake available for redelivery. Permanent routing failures are logged and acknowledged without failing the run. A run that routing can't find is retried for a few deliveries, then acknowledged with a warning well before the limit.

Invoke executors already hold the run lease and retain their delivery count to recover unsent steps. A deployment mismatch goes through [[packages/core/src/runtime/deployment-guard.ts#guardDeploymentAffinity]] instead. If the fence refuses an unstamped delivery carrying work, [[packages/core/src/runtime/spec9/delivery.ts#runDelivery]] rejects it so the queue retries the same message rather than resetting its attempt count.

## QuickJS replay divergence

[[packages/core/src/runtime/quickjs-runtime.ts#processEvents]] shares a single guest claim across adjacent records of one live step. A mismatched name, unresolved claim, or rescan goes through individual validation. Outcome delivery ends the group.

[[packages/core/src/runtime/quickjs-runtime.ts#checkReplayClaim]] validates event identity before pending operations are released. [[packages/core/src/runtime/quickjs-runtime.ts#endTerminalInertBatch]] checks unresolved claims after the VM drains a complete batch. Only the current batch can retain unmatched events.

[[packages/core/src/runtime/spec9/delivery.ts#runDelivery]] retries a diverged replay in the same delivery from a full load, bypassing snapshots. [[packages/core/src/runtime/spec8/delivery.ts#runDelivery]] queues a recovery instead. Both bound retries and report the divergent event ids on exhaustion.

## Key workflow concepts

**These are only relevant when writing code using the Workflow SDK**

- Workflow functions orchestrate step execution but have limited runtime access
- Step functions handle side effects, API calls, and complex logic with full Node.js access
- All function inputs/outputs are serialized to the event log for replay
- Built-in retry semantics for step functions with [[packages/errors/src/index.ts#FatalError|`FatalError`]]/[[packages/errors/src/index.ts#RetryableError|`RetryableError`]] controls
- Standard JavaScript async patterns work: `Promise.all()`, `Promise.race()`, etc.

## QuickJS turbo fan-out

[[packages/core/src/runtime/spec9/quickjs-entrypoint.ts]] can start retryable inline bodies before the first creation batch commits when it contains every inline start. Background messages wait for their own commits and outcomes queue behind all creation batches.

## QuickJS delivery clock

[[packages/core/src/runtime/start.ts]] stamps a delivery clock only when the run records QuickJS as its engine. [[packages/core/src/runtime/quickjs-runtime.ts#processEvents]] defers buffered payload timestamps until claimed for those runs. Older histories and unstamped runs still advance on read.

## QuickJS host contract

[[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runWorkflowWithQuickJS]] requires its delivery host to provide the in-band writer, log or verified snapshot tail, message identity, resend policy and continuation. Direct engine fixtures construct the host in [[packages/core/src/test-support/quickjs-host.ts]].

## QuickJS guest state

[[packages/core/src/runtime/quickjs-runtime.ts#REPLAY_HELPERS_JS]] compiles state inspection, open-hook enumeration and pending operation projection once per VM. [[packages/core/src/runtime/quickjs-runtime.ts#openReplayHelpers]] replaces tables whose source hash is missing or differs on restore.

[[packages/core/src/runtime/quickjs-runtime.ts#VM_BOOTSTRAP]] shares one pending promise per hook, as [[packages/core/src/workflow/hook.ts#createCreateHook]] does on Node. Delivery or release clears it. Already buffered payloads are claimed individually.

[[packages/core/src/runtime/quickjs-runtime.ts#dumpPendingOps]] reads projected metadata separately from raw values. Suspension and terminal drain share the serialized byte cache so a getter cannot change an already captured input.

[[packages/core/scripts/build-quickjs-assets.js]] bundles [[packages/core/src/runtime/quickjs-state-guest.ts]] into the private serde root. The guest uses [[packages/core/src/serialization/state-refs.ts#StateContext]] so frozen identity, source strings and patches survive snapshots. Only step inputs opt into record writes; standalone outputs stay self-contained.

[[packages/core/src/runtime/quickjs-inline-state.ts#QuickJSInlineState]] mirrors delivered records for both spec 8 and spec 9 inline steps. [[packages/core/src/runtime/spec9/quickjs-parked-cache.ts#takeParkedInlineState]] transfers the host mirror once with matching parked bytes. Storage restores and racing readers rebuild on first dependency.

[[packages/core/src/runtime/quickjs-state-guest.ts#createGuestState]] shares one alias index across all whole records in a payload. [[packages/core/src/runtime/quickjs-serde.ts#createQuickJSSerde]] skips indexing sources without a long string. Older heaps without the state helper keep sending unmarked step inputs.

## File structure conventions

**These are only relevant when writing code using the Workflow SDK**

- Workflow files go in `workflows/` directory (or `src/workflows/` if using src)
- Generated API routes appear in `app/.well-known/workflow/v1/` (Next.js integration)
- Workflow files must contain `"use workflow"` or `"use step"` directives to be processed
- Add `.swc` directory to `.gitignore` for SWC plugin cache artifacts

## Workflow abort signal isolation

Each Node workflow session has its own abort signal class and prototype, so a prototype patch cannot affect another session.

[[packages/core/src/workflow/abort-controller.ts#createWorkflowAbortSignalClass]] creates the class used by the session's controllers, statics, and revived signals. The host associates it with the VM global through a weak map; reviving a signal does not trust the guest's mutable `AbortSignal` binding. QuickJS creates its signal class inside its VM bootstrap.

## QuickJS engine files

[[packages/builders/src/base-builder.ts#BaseBuilder#createFlowAssets]] ships the engine and four extensions independently of the optional snapshot. A run can choose QuickJS even on a deployment built with Node as the default.

[[packages/core/scripts/build-quickjs-assets.js]] records version, extension descriptors and digests instead of binary data. [[packages/core/src/runtime/quickjs-assets.ts#readQuickJSAssets]] verifies the files from the route loader or the installed package. [[packages/core/src/runtime/quickjs-runtime.ts#getCompiledAssets]] shares compilation across concurrent runs, retries failed loads and skips reads on hosts with precompiled modules.

[[packages/core/src/runtime/quickjs-runtime.ts#loadEngineFiles]] retries an unreadable or mismatched route set against the installed package. Both orchestrators propagate [[packages/core/src/runtime/quickjs-asset-error.ts#QuickJSAssetError]] to the queue for bounded redelivery rather than treating a host startup failure as a workflow outcome. [[packages/core/src/runtime/quickjs-assets.test.ts]] verifies that the same message can complete after repair.

## SvelteKit server assets

[[packages/sveltekit/src/plugin.ts#loadBuilder]] selects inline base64 for QuickJS assets when the app uses adapter-node 5, which drops non-JavaScript server files. Adapter-node 6 and adapter-vercel use the chunk-relative file loader.

## Astro server assets

For Astro production builds outside Vercel, [[packages/astro/src/builder.ts#LocalBuilder]] embeds QuickJS assets as base64 in the flow route and decodes them on demand to keep them out of the static manifest.

## QuickJS inline retry leases

After a tail restore, [[packages/core/src/runtime/spec9/quickjs-entrypoint.ts]] reads pre-checkpoint lock metadata once before retrying unfinished inline steps. [[packages/core/src/runtime/spec9/step-delivery.ts#lockLostAtRetry]] then sees slots acquired before the cursor. Ordinary resumes skip this read.

## QuickJS run-ahead restart

After a displaced write, [[packages/core/src/runtime/spec9/delivery.ts]] can reuse a parked prefix with a newly validated tail and fence. The restarted pass runs without speculation. Replay divergence still requires a full load.

## QuickJS preload reuse

The spec 8 QuickJS engine uses [[packages/core/src/runtime/quickjs-delivery-shared.ts#sliceSnapshotDelta]] on complete setup logs with a cursor. It lists from the snapshot instead when the preload cannot prove the boundary.

## QuickJS snapshot dictionaries

[[packages/core/src/runtime/quickjs-runtime.ts#prepareBaselineSnapshot]] and [[packages/core/src/runtime/quickjs-runtime.ts#makeLiveSession]] capture serialized bytes directly. [[packages/core/src/runtime/quickjs-runtime.ts#snapshotFromBytes]] shares them with the read-only heap view. Each restored VM owns its writable memory.

[[packages/core/src/runtime/quickjs-runtime.ts#getQuickJSBaselineDictionary]] reuses those bytes and hashes them only on demand for a locally hydrated baseline. Compiled modules and baseline caches are keyed by engine version. [[packages/core/src/serialization/compression.ts#zstdDecompressWithDictionary]] returns a view into the inflated frame.

[[packages/builders/src/base-builder.ts#BaseBuilder#shouldPrebuildQuickJSBaseline]] defaults to the build-time QuickJS selection. `WORKFLOW_QUICKJS_PREBUILT_BASELINE` overrides that choice for supported production builds. Watch builds skip it. Without a shipped baseline, QuickJS prepares one on demand.

[[packages/core/src/runtime/quickjs-runtime.ts#getBaselineEntry]] logs the source on each cache fill: prebuilt, hydrated or ineligible. If dictionary preparation throws, [[packages/core/src/runtime/quickjs-snapshot-warnings.ts#warnDictionaryFailure]] logs the cause once per process. Saves fall back to ordinary compression and restores that require the missing dictionary replay the event log.

For RAM-only parking, [[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runQuickJSDelivery]] skips heap telemetry and checks the WASM memory size before copying. The final serialized size still decides admission. A smaller RAM budget never prevents a scheduled persistent save.

## Experimental live parking

With `WORKFLOW_QUICKJS_LIVE_PARKING=1`, [[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runQuickJSDelivery]] can park a suspended session for RAM-only captures with an exact slot position. A lagging cursor requires a tail read before transfer. Storage captures use bytes.

[[packages/core/src/runtime/spec9/quickjs-parked-cache.ts#takeLiveVM]] transfers a validated entry once by object identity. A lost race triggers full replay with a debug-level `live_checkout_miss`. Eviction disposes an unclaimed VM; checkout refreshes the invocation environment and encryption key.

[[packages/core/src/runtime/spec9/quickjs-parked-cache.ts#setParkedQuickJSSnapshot]] charges both kinds of entry for the heap and estimated host mirror size. Decrypted state and source payload bytes approximate mirror cost. Exclusive checkout releases the corresponding charge.

[[packages/core/src/runtime/quickjs-runtime.ts#startQuickJSWorkflow]] keeps initial event arrays and snapshot bytes outside the scope captured by surviving callbacks, so live parking does not pin the original delivery inputs.

## Architecture notes

These notes describe shared runtime state, observability data and trace propagation constraints.

### executionContext field

The `executionContext` field on workflow runs is a flexible JSONB/CBOR object that can store arbitrary data without schema changes. It flows through all worlds (local, postgres, vercel).

### Observability data hydration

[[packages/core/src/serialization-format.ts|`packages/core/src/serialization-format.ts`]] contains [[packages/core/src/serialization-format.ts#hydrateResourceIO|`hydrateResourceIO`]] which strips certain fields (like `executionContext`) before UI display. If you need to display data from stripped fields, extract it before the stripping occurs.

In the standalone web app, [[packages/web/app/lib/client/hooks/use-resource-data.ts#fetchSpanDetailResource|span details]] read eligible finished steps by the creation and terminal event IDs already in the trace. Older specs, retries, expired data, incomplete traces, and unavailable event payloads use the normal step lookup. Both paths use the same run hydrator for encrypted and by-reference data.

### World packages must not hold mutable module state

`@workflow/world-local` and `@workflow/world-vercel` are bundled into the host
application's server build (see [[packages/next/src/index.ts#VERCEL_WORLD_DEPENDENCY_PACKAGES|`VERCEL_WORLD_DEPENDENCY_PACKAGES`]] in
[[packages/next/src/index.ts|`packages/next/src/index.ts`]]).

Bundlers key module identity on
`(resource, layer)`, and Next.js alone compiles `instrument`, app-route, `ssr`
and `edge` as separate module graphs, so one process holds one copy of every
module in these packages **per bundler layer**. A top-level `let`, or a `const`
holding a `Map`, is per-copy state, not the process singleton it reads as. A
duplicated mutex stops mutually excluding; a duplicated registry is a
deterministic miss; duplicated ID generators can fork a sequence.

Hold such state on the World instance where it is per-World, or on `globalThis`
via [[packages/utils/src/global-singleton.ts#globalSingleton|`globalSingleton()`]] from `@workflow/utils` where it is genuinely
process-wide. State that is deliberately per-copy needs a
`// per-copy-ok: <why>` annotation. [[scripts/lint/module-scope-state.mjs|`scripts/lint/module-scope-state.mjs`]]
enforces this across every published `packages/world-*`, run from
`@workflow/utils`'s test suite (with a local mirror in each world package), so
adding a new world package is covered automatically.

Custom worlds loaded through `WORKFLOW_TARGET_WORLD` are deduped by Node's
module cache and are safe today, but that is a property of how they are loaded,
not of how they are written, and it changed for world-vercel in #3493. Keep them
clean too. The author-facing version of this rule is in
`docs/content/worlds/{v4,v5}/building-a-world.mdx`; keep both versions in sync.

The sweep covers every package that ends up inside the host application's
server build: all published `packages/world-*` (discovered at runtime, so a new
world is covered the day it is added) plus `core`, `world`, `ai` and `nest`,
which are named in [[packages/utils/src/module-scope-state.test.ts#BUNDLED_RUNTIME_PACKAGES|`BUNDLED_RUNTIME_PACKAGES`]] in
[[packages/utils/src/module-scope-state.test.ts|`packages/utils/src/module-scope-state.test.ts`]]. Adding a package that runs in
the host server means adding it to that list: "does this run inside the host's
server bundle" is a judgement, not something to infer from a directory name.

Deliberately outside the sweep, because a single module graph makes the hazard
impossible: `next`, `builders` and `sveltekit` (build-time code), `cli` (its own
process), `web` and `web-shared` (the observability UI), `vitest` (the test
runner's process), and private packages such as `world-sim`.

### One @workflow/core release per deployment

A deployment must bundle one release of `@workflow/core`: a run written by one release and replayed by another can fail with `CORRUPTED_EVENT_LOG`.

Every function in a deployment shares its runs, so the copy that calls `start()` and the copies that replay the run in the flow and step routes must agree on step IDs, event shapes and the default spec version. Two releases end up side by side when a dependency pins its own `workflow` (installed as a nested copy) or when a package that vendors core into its `dist`, such as eve, is installed at more than one version.

Each release carries a copy marker, the literal `__WORKFLOW_CORE_COPY__@<version>__`, written into `src/version.ts` by [[packages/core/scripts/write-version.mjs]]. [[packages/core/src/runtime/core-copy.ts#registerWorkflowCoreCopy]] registers it on `globalThis` at module load, which keeps the literal in every bundle that includes the runtime (bundlers rename bindings but keep string literals) and logs once when one process loads two releases. [[packages/core/src/copy-marker.ts#findWorkflowCoreCopyVersions]] (exported as `@workflow/core/copy-marker`) reads markers back out of build output.

[[packages/builders/src/base-builder.ts#BaseBuilder#checkWorkflowCoreCopies]] runs after every bundle a builder writes and fails the build once the bundles hold more than one version. [[packages/builders/src/workflow-core-copies.ts#WorkflowCoreCopyTracker]] combines two sources: the `@workflow/core` `package.json` nearest to each metafile input, which also sees releases older than the marker, and markers in the written output, which also see copies vendored without a `package.json`. Watch builds only warn, and [[packages/builders/src/workflow-core-copies.ts#ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV]] downgrades the error to a warning.

The check covers the bundles a workflow builder writes itself. Output another bundler finishes, such as a Next.js app route that calls `start()`, is outside it; tooling that sees the whole deployment output can scan it for markers with the same helper.

### Workflow bundle import chains

Errors about modules the workflow bundle cannot load name the workflow file that pulls each one in, since barrel files and re-exported helpers hide that path.

[[packages/builders/src/node-module-esbuild-plugin.ts#createNodeModuleErrorPlugin]] reports a Node.js or Bun module used from project code, and [[packages/builders/src/flow-bundle-safety.ts#assertFlowBundleIsSandboxSafe]] reports imports left external and unresolved `require()` calls. Both walk the esbuild metafile with [[packages/builders/src/metafile-import-chain.ts#buildImportChainIndex]], take a shortest chain from the builder's virtual entry with [[packages/builders/src/metafile-import-chain.ts#importChainTo]], and print it with [[packages/builders/src/metafile-import-chain.ts#formatImportChain]], which shortens long chains in the middle. The Node.js module error also names the other workflow files that reach the module ([[packages/builders/src/metafile-import-chain.ts#rootsReaching]]).

[[packages/builders/src/workflow-bundle-check.ts#checkWorkflowBundle]] runs discovery and the workflow bundle build in memory, with esbuild's own logging silenced, and returns these errors instead of throwing. `workflow validate --bundle` ([[packages/cli/src/commands/validate.ts]]) uses it so CI can catch them without a framework build.

### Step registrations under "sideEffects": false

The flow route imports its step registrations module only for the registrations it runs, so every bundler in the chain must treat it as side-effectful even when the app's `package.json` says `"sideEffects": false`.

The generated module and the user's step files sit under the app's `package.json`, and bundlers drop modules nothing reads from when it declares `"sideEffects": false`. Each framework path opts out:

- Next.js (webpack and Turbopack) consumes the source registrations file from [[packages/builders/src/base-builder.ts#BaseBuilder#createStepSourceRegistrationFile]] directly. It imports every step and serde-only file as a namespace that the `__steps_registered` sentinel export references, because a bare `import "./file"` of such a module is dropped.
- Vite and Rollup integrations (SvelteKit among them) get `moduleSideEffects: true` for every generated `.well-known/workflow/` file from [[packages/rollup/src/index.ts#workflowTransformPlugin]]'s transform hook, which takes precedence over `package.json`.

[[packages/core/e2e/side-effects-false-build.test.ts]] builds minimal Next.js (both bundlers) and SvelteKit apps with a root `"sideEffects": false` and checks the flow route registers their step.

### Workflow instrumentation side effects

The Vercel Build Output workflow function preserves the instrumentation entry and its side-effect-only setup imports in the same package, even when it declares `"sideEffects": false`.

[[packages/builders/src/base-builder.ts#discoverInstrumentationSideEffects]] discovers the entry's resolved module graph before the steps bundle. The workflow transform retains bare imports and effectful module initializers throughout that graph, while unused named imports can still be removed. The builder overrides package side-effect metadata only for files owned by the entry's package; other packages and unrelated steps retain their tree-shaking rules.

### World analytics read namespace

`World.analytics` is an optional, metadata-only read API for the CLI and the web UI; the Vercel and Local Worlds implement it, and run usage lives under it as `analytics.usage`.

The contract is [[packages/world/src/analytics.ts#Analytics]]. [[packages/world-vercel/src/analytics.ts#createAnalytics]] serves it from the observability backend and adds `usage` only with `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1`. [[packages/world-local/src/storage/analytics-storage.ts#createAnalyticsStorage]] serves it from the data directory's SQLite database: rows are projected with `json_extract`, so payloads and hook tokens are never decoded, and hooks and waits are rebuilt from the run's `hook_*` and `wait_*` events because their tables drop rows when a hook is disposed or its run ends. A page of hooks reads only its own creation events through the partial index `events_hook_creations` ([[packages/world-local/src/storage/analytics-storage.ts#HOOK_CREATIONS_INDEX]]), created on first use outside the migrations so `user_version` is unchanged, then each hook's newest delivery or disposal; without the index (it can't be created) it lists only the run's live hooks, from the `hooks` table, rather than scan the run's history. Each hook is one row, its first creation, even where a retried conflicting create wrote several. Its tag scoping follows storage: `runs.get` and `usage.getRun` see only the World's tag and untagged runs, `runs.list` and the run-scoped listings read every tag. It has no plan window, so it never returns `pageInfo` or `observability-upgrade-required`.

`@workflow/world-postgres`, `@workflow/world-cloudflare`, `@workflow/world-sim` and `@workflow/world-testing` have no `analytics`, so the CLI ([[packages/cli/src/lib/inspect/output.ts#listRuns]], [[packages/cli/src/lib/bulk-cancel.ts#performBulkCancel]], [[packages/cli/src/lib/inspect/workflow-name.ts#resolveWorkflowNameFilter]]) and the web server actions keep their storage fallbacks. Removing them would need `analytics` to become a required World member, which breaks third-party Worlds.

### Postgres World encryption keys

`@workflow/world-postgres` implements `getEncryptionKeyForRun()` from a root key list or a user callback, chosen once in [[packages/world-postgres/src/index.ts#resolveEncryptionKeyFunction|`resolveEncryptionKeyFunction`]].

The list comes from the `encryptionKeys` option or the `WORKFLOW_POSTGRES_ENCRYPTION_KEYS` JSON. [[packages/world-postgres/src/index.ts#withEnvDefaults|`withEnvDefaults`]] gives every option a caller leaves out its `WORKFLOW_POSTGRES_*` variable, so a module passing only a callback keeps the deployment's job prefix and deployment ID. [[packages/world-postgres/src/encryption.ts#createKeyListResolver|`createKeyListResolver`]] picks the newest entry whose `from` is at or before the ULID time in the run ID and derives the run key with HKDF-SHA256 (zero salt, `workflow-postgres|<runId>` info). That derivation matches the World module the docs described before the option existed, so changing it makes stored runs unreadable. A malformed list, or a callback combined with keys, throws from `createWorld()` before a connection opens. Without either, the World has no `getEncryptionKeyForRun` and stores payloads unencrypted.

### Postgres World migrations

[[packages/world-postgres/src/migrate-database.ts#migrateDatabase|`migrateDatabase`]] applies the World's migrations, then Graphile Worker's, over a caller's pool or a connection string; the `bootstrap` CLI calls it.

The World's migrations go through [[packages/world-postgres/src/migrator.ts#migrate|`migrate`]], which matches applied migrations by journal timestamp under a transaction advisory lock. Graphile Worker's first `installSchema` is not safe against a concurrent caller, so `migrateDatabase` holds a transaction advisory lock, with a different key from the migrator's, on a dedicated connection built from the pool's settings and client class. A pool of size one therefore works. The lock is transaction-scoped because a transaction-mode pooler keeps the backend session open after the client disconnects, so a session lock would outlive the call. Waiters poll `pg_try_advisory_xact_lock` instead of blocking, so behind a pooler they hold no backend between attempts and can't starve the holder's migrations of connections. The default migrations folder is resolved relative to the module and does not exist in a bundle, so bundled callers pass `migrationsFolder`.

The Drizzle schema declares each column's type as the migrations create it; [[packages/world-postgres/test/run-spec-version.test.ts|`run-spec-version.test.ts`]] compares every column against a migrated database. `workflow_runs.spec_version` is `varchar` (migration 0005), unlike the other tables' `integer` `spec_version`. Converting it would rewrite `workflow_runs` under an ACCESS EXCLUSIVE lock, so it keeps its type: the schema maps it to a number, and SQL compares it through [[packages/world-postgres/src/drizzle/schema.ts#runSpecVersion|`runSpecVersion`]], its integer cast, since the column itself compares as text (`'10' < '9'`).

### Postgres World connection errors

A connection the server ends emits `'error'` on its `pg` client; with no listener that ends the process, so pools need listeners on the pool and on each client.

[[packages/world-postgres/src/connection-errors.ts#handleConnectionErrors|`handleConnectionErrors`]] adds them: a client listener at `connect`, because pg-pool detaches its own while a client is checked out and the World holds clients across a transaction's statements, and a no-op pool listener for the idle client errors pg-pool re-emits. It logs one line per lost connection, never the error object (pg-pool attaches the client, whose parameters hold the password), and nothing once `pool.ending` or the caller's `isClosing()` is true.

[[packages/world-postgres/src/index.ts#createOwnedPool|`createOwnedPool`]] applies it to the pool `createWorld()` creates. A pool passed as `pool` stays the caller's: the World adds no listeners and `close()` does not end it, so the helper is exported for callers to apply themselves.

### Vercel World live feed

[[packages/world-vercel/src/storage.ts#createStorage]] exposes `events.subscribe` only when [[packages/world-vercel/src/ws-transport-enabled.ts#isWsEventsTransportPossible]] permits WebSocket transport, including per-workflow overrides.

An HTTP-only delivery starts polling directly. A deliberate transport opt-out must not report an outage to the in-band writer and force a drain of the opening batch. An actual feed failure still reports `onError`.

### Trace context propagation (world-vercel HTTP requests)

Every outgoing HTTP request from `@workflow/world-vercel` to the backend (or the queue) MUST explicitly inject W3C trace context so the server can parent its spans to the caller and traces stay correlated end to end.

Call [[packages/world-vercel/src/telemetry.ts#injectTraceContextIntoHeaders|`injectTraceContextIntoHeaders(headers)`]] (from [[packages/world-vercel/src/telemetry.ts|`packages/world-vercel/src/telemetry.ts`]]) on the outgoing headers, inside the client span when one exists. [[packages/world-vercel/src/utils.ts#makeRequest|`makeRequest`]] in [[packages/world-vercel/src/utils.ts|`utils.ts`]] is the reference implementation. It is a no-op when no OpenTelemetry SDK is registered.

Do **not** rely on ambient OpenTelemetry auto-instrumentation to do this: world-vercel's request paths use custom undici dispatchers / `global fetch`, which auto-instrumentation does not reliably hook. When you add a new request path or API version (e.g. a future v5 events API), wire the injection in the same place you build the request headers. The v4 events path ([[packages/world-vercel/src/events-v4.ts#fetchV4|`fetchV4`]] in [[packages/world-vercel/src/events-v4.ts|`events-v4.ts`]]) regressed cross-service correlation precisely by routing around [[packages/world-vercel/src/utils.ts#makeRequest|`makeRequest`]] and skipping this step. Backend spans stopped joining the flow-route invocation trace until the injection was added back. Cover new paths with a test in [[packages/world-vercel/src/trace-propagation.test.ts|`trace-propagation.test.ts`]].

The same rule covers a request path that is not an HTTP request. A non-`fetch` transport must still open the client span callers read a trace through: use [[packages/world-vercel/src/http-core.ts#withHttpClientSpan|`withHttpClientSpan`]] ([[packages/world-vercel/src/http-core.ts|`http-core.ts`]]), the envelope [[packages/world-vercel/src/http-core.ts#instrumentedFetch|`instrumentedFetch`]] is built on, so the span carries the same name, kind, and attributes rather than a hand-rolled parallel shape. The WS events transport is the worked example. [[packages/world-vercel/src/events-v4.ts#postEventFrameOverWs|`postEventFrameOverWs`]] synthesizes an `http POST` span per frame and tags it `workflow.events.transport: 'ws'`, and the handshake gets its own `workflow.events.ws.connect` span ([[packages/world-vercel/src/ws-transport-spans.test.ts|`ws-transport-spans.test.ts`]]). Adding a transport that writes events without one silently deletes the per-event view of a run.

### Observability UI authentication

The self-hosted UI authenticates every request in [[packages/web/auth.js|`auth.js`]], after the host guard and before static assets, SSR, RPC and streams.

Both entry points, the standalone server ([[packages/web/server.js#startServer|`startServer`]]) and the embedded handler ([[packages/web/handler.js#createWorkflowWebHandler|`createWorkflowWebHandler`]]), build it with [[packages/web/auth.js#createAuth|`createAuth`]], which throws for an invalid configuration so the server never starts with less protection than configured. Without `WORKFLOW_WEB_AUTH` it serves loopback clients only, by socket address (srvx's `request.ip`) and `Host`; `jwt` verifies a token per request, `oidc` runs an authorization code login with PKCE and seals the session in an encrypted cookie.

The decision travels to the React Router app as `auth` in the load context ([[packages/web/server/app.ts#createFetchHandler|`createFetchHandler`]]'s second argument). The RPC route refuses the methods in [[packages/web/app/lib/rpc-access.ts#WRITE_RPC_METHODS|`WRITE_RPC_METHODS`]] to read access. The route accepts only a string that is an own key of its handler map ([[packages/web/app/lib/rpc-access.ts#isRpcMethod|`isRpcMethod`]]), so the check and the dispatch see the same name, and strips every `token` property from responses to read access ([[packages/web/app/lib/rpc-access.ts#redactForAccess|`redactForAccess`]]): hooks and `hook_created` event data carry the token, which resumes the hook. It also withholds `hook_received` payloads from read access: a webhook delivery's payload is the serialized `Request`, whose URL carries the token (as the `/.well-known/workflow/v1/webhook/{token}` path segment or a query parameter on a custom route) inside opaque, often encrypted bytes the server cannot scrub. The event log keeps the full request; only the read-access response drops it. A new RPC method that changes a run or a hook, or hands out such a capability, belongs in that set. The UI does not hide its buttons for read access; the server's `403` is the enforcement.

An embedding application can hand the dashboard its own World (`createWorkflowWebHandler({ world })`). [[packages/web/handler.js|`handler.js`]] registers it under `Symbol.for('@workflow/web//world')`, and the server build's data access reads it before building a World from env vars; the server build keeps that access in module scope, so a process has one provided World.

For the Vercel backend, [[packages/web/app/server/workflow-server-actions.server.ts#getWorldFromEnv|`getWorldFromEnv`]] applies caller-supplied `worldEnv` project, team, and environment overrides only when the caller also supplies `WORKFLOW_VERCEL_AUTH_TOKEN`; otherwise `worldEnv` is ignored and the server's environment configuration is used exclusively.

### Run usage UI

The run Usage UI is presentational code in `@workflow/web-shared`, so the local UI and the Vercel dashboard can render the same views; each host keeps its own data, routes and errors.

[[packages/web-shared/src/components/run-usage.tsx#RunUsageHeaderStats|`RunUsageHeaderStats`]], [[packages/web-shared/src/components/run-usage.tsx#RunUsagePage|`RunUsagePage`]] and [[packages/web-shared/src/components/run-usage.tsx#RunUsagePageSkeleton|`RunUsagePageSkeleton`]] take a `RunUsage` as props, the hrefs to link to, the host's check for its own `USAGE_READ_FAILED` error, and optionally the host's router link and skeleton. They fetch nothing.

`packages/web` keeps the read ([[packages/web/app/lib/client/hooks/use-run-usage.ts#useRunUsage|`useRunUsage`]]), the `/run/:runId/usage` route and the server action, and binds the shared components to its router in [[packages/web/app/components/run-usage.tsx|`run-usage.tsx`]]. No existing shared component renders usage, so a host shows it only where it renders these components.

### Dev server port detection

Off Vercel, when no `PORT` or base URL is set, the runtime finds the app's port among the ports its process listens on, and trusts only one that answers the workflow health check.

[[packages/utils/src/get-port.ts#detectWorkflowPort|`detectWorkflowPort`]] lists the listening ports and probes them with `HEAD` on the flow route's `?__health` endpoint. It returns the port with `confirmed: true` when one answers. With several ports and none answering 200, it returns the first unconfirmed. It warns once per process, naming the ports and their statuses, only when every port answered: a probe that times out can be the app compiling its route on the first request, as Vite's dev server does. [[packages/utils/src/get-port.ts#getWorkflowPort|`getWorkflowPort`]] wraps it and returns the only listening port without a probe. The Local and Postgres Worlds call it on every queue delivery, so a wrong answer is replaced on the next delivery.

Core keeps its answer for the process in [[packages/core/src/runtime/get-port-lazy.ts#getPortLazy|`getPortLazy`]], which feeds webhook URLs and `getWorkflowMetadata().url`. It probes even a single port and pins only a confirmed one. An unconfirmed port is reused for [[packages/core/src/runtime/get-port-lazy.ts#UNCONFIRMED_PORT_TTL_MS|`UNCONFIRMED_PORT_TTL_MS`]] and then rediscovered in the background, so after the first discovery no replay waits on `lsof` or the probes. Each rediscovery that returns the same unconfirmed port doubles that TTL, up to [[packages/core/src/runtime/get-port-lazy.ts#UNCONFIRMED_PORT_MAX_TTL_MS|`UNCONFIRMED_PORT_MAX_TTL_MS`]], so a port that never confirms (an HTTPS dev server, a health check that never answers 200) does not spawn `lsof` or `netstat` every few seconds. It reads `PORT` but not the Local World's base URL.

The Local World's queue names the URL of every failed delivery, without the userinfo a base URL can carry. The runtime's queue handler never answers 404, so a 404's hint points at the port rather than at the app's routes: `PORT` fixes both deliveries and webhook URLs, `WORKFLOW_LOCAL_BASE_URL` only deliveries. The hint to register a route (for a 404 or 400) is given only for a queue consumer's prefix that has none, never for the SDK's own prefix.

The Postgres World starts its Graphile runner only once its loopback base URL accepts TCP connections, so a base URL with the wrong port holds every job back. [[packages/world-postgres/src/loopback-target.ts#waitForLoopbackTarget|`waitForLoopbackTarget`]] warns once after [[packages/world-postgres/src/loopback-target.ts#LOOPBACK_WAIT_WARNING_MS|`LOOPBACK_WAIT_WARNING_MS`]], naming the host, port and the setting they came from ([[packages/world-postgres/src/loopback-target.ts#resolveExecutionBaseUrl|`resolveExecutionBaseUrl`]]), and logs once more if the target later connects. The target keeps only the URL's hostname and port, so no userinfo reaches the log.
