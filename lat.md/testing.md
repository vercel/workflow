# Testing

Core package tests and end-to-end suites validate workflows through workbench applications.

## Core package testing

Core package and end-to-end test commands cover local and deployed workbench applications.

The spec 9 QuickJS runtime suites install their in-memory span processors in the OpenTelemetry SDK 2 provider constructor before exercising real deliveries.

The [[packages/core/src/runtime/quickjs-snapshot-lifecycle.test.ts#invoke|QuickJS snapshot lifecycle harness]] awaits the promises passed to [[packages/core/src/runtime/wait-until.ts#safeWaitUntil]] before checking saves and deletes. The response can finish before compression or storage, so a timer cannot establish that those writes are complete.

```bash
# Test core functionality
cd packages/core && pnpm test

# Test specific file
cd packages/core && pnpm vitest run src/[filename].test.ts

# Run E2E tests (requires environment variables and running dev server)
# Note: Use nextjs-turbopack for local e2e testing (not example app - it has no dev server)

# Step 1: Start the dev server in background
# NOTE: WORKFLOW_PUBLIC_MANIFEST=1 is required for e2e tests to access the workflow manifest
# NOTE: WORKFLOW_QUEUE_AUTH=off matches the e2e-local CI lanes, which keep
# queue auth off until the team decides to run them with it on. It is refused
# while dynamic workflows are enabled; the dynamic-workflow e2e runs with auth
# on and starts its runs through the app (see the header of
# packages/core/e2e/e2e-dynamic-workflow.test.ts).
cd workbench/nextjs-turbopack && WORKFLOW_PUBLIC_MANIFEST=1 WORKFLOW_QUEUE_AUTH=off pnpm dev > /tmp/nextjs-dev.log 2>&1 &

# Step 2: Wait for server to be ready (usually 15-20 seconds)
sleep 15

# Step 3: Run the e2e tests from the project root
DEPLOYMENT_URL="http://localhost:3000" APP_NAME="nextjs-turbopack" pnpm vitest run packages/core/e2e/e2e.test.ts

# Step 4: Stop the dev server when done
pkill -f "pnpm dev"

# To run specific tests, use the -t flag:
DEPLOYMENT_URL="http://localhost:3000" APP_NAME="nextjs-turbopack" pnpm vitest run packages/core/e2e/e2e.test.ts -t "sleeping"

# For running E2E locally against a deployed Vercel preview/production app:
# The test matrix in .github/workflows/tests.yml is the source of truth —
# each app entry defines the project-id / project-slug needed below.
#
# Required environment variables (matches the CI `e2e-vercel-prod` job):
# - DEPLOYMENT_URL: Full URL of the deployed app (e.g. a preview deployment URL)
# - VERCEL_DEPLOYMENT_ID: The dpl_... ID of the deployment (get via `vercel inspect <url>`)
# - APP_NAME: App name (example, nextjs-turbopack, nextjs-webpack, nitro, vite,
#             nuxt, sveltekit, hono, express, fastify, astro)
# - WORKFLOW_VERCEL_ENV: "preview" or "production"
# - WORKFLOW_VERCEL_AUTH_TOKEN: Vercel auth token with access to the team
# - WORKFLOW_VERCEL_TEAM: Vercel team ID (CI uses team_nO2mCG4W8IxPIeKoSsqwAxxB for labs)
# - WORKFLOW_VERCEL_PROJECT: Vercel project ID (prj_...) — see test matrix
# - WORKFLOW_VERCEL_PROJECT_SLUG: Vercel project slug — see test matrix
# - VERCEL_OIDC_TOKEN:         Short-lived OIDC token used to bypass
#                              deployment protection via Trusted Sources.
#                              In CI this is auto-minted from the GitHub
#                              Actions runner. Locally, run
#                              `vercel env pull` from any workbench app's
#                              directory and the resulting `.env.local`
#                              will contain a `VERCEL_OIDC_TOKEN` value
#                              that all workbench projects accept (they
#                              are configured to trust each other under
#                              `trustedSources.projects`).
#
# Example (nextjs-turbopack preview deployment):
NODE_OPTIONS="--enable-source-maps" \
DEPLOYMENT_URL="https://example-nextjs-workflow-turbopack-<hash>.labs.vercel.dev" \
VERCEL_DEPLOYMENT_ID="dpl_..." \
APP_NAME="nextjs-turbopack" \
WORKFLOW_VERCEL_ENV="preview" \
WORKFLOW_VERCEL_AUTH_TOKEN="<vercel_labs_token>" \
WORKFLOW_VERCEL_TEAM="team_nO2mCG4W8IxPIeKoSsqwAxxB" \
WORKFLOW_VERCEL_PROJECT="prj_yjkM7UdHliv8bfxZ1sMJQf1pMpdi" \
WORKFLOW_VERCEL_PROJECT_SLUG="example-nextjs-workflow-turbopack" \
VERCEL_OIDC_TOKEN="$(grep VERCEL_OIDC_TOKEN workbench/nextjs-turbopack/.env.local | cut -d= -f2-)" \
pnpm run test:e2e
```

## Workflow body readers

[[packages/core/src/runtime/spec9/body-readers.runtime.test.ts]] checks that a Node workflow can read a request or response it constructs. The body methods must resolve to the prototype's durable steps, including the array-buffer step used by `bytes()`.

## World streams conformance

[[packages/world/src/test-support/streams-conformance.ts#streamsConformance]] checks a `Streamer` against the contract in `docs/content/worlds/v5/building-a-world.mdx`, so composed Worlds can test a replacement streamer.

It is published under `@workflow/world/test-support/`, so third-party streamers can run it too. It writes length-prefixed frames as the runtime does, which lets it check the reconnecting reader's completion rule: `done && startIndex + chunksDelivered > tailIndex`. A `tailIndex` that counts the end-of-stream marker fails it. World-local, world-postgres (two streamers on one database) and world-sim run it in their own tests.

## World simulator scripts

[[workbench/sim-world/scenarios/writers-scripted-tempo.ts#scenario]] arms its completion watch before releasing the held writer. A release yields a turn, so the entire workflow can finish before the script resumes. The watch only sees future calls.

## Stray inline step start

[[packages/core/src/runtime/spec9/stray-inline-start.runtime.test.ts]] copies a real post-hook step start into an unresumed run. Both engines must report the stray event on all four replay attempts and fail the run in one delivery. Healthy controls exercise coalescing and live feeds.

## Overlapping inline starts

[[packages/core/src/runtime/spec9/fenced-overlap.runtime.test.ts]] holds a single inline start before commit. A second delivery in the same process must win the fence and enter the body. The stale delivery requests redelivery without running the body again.

## Speculative decisions

The runtime tests compare external side effects, durable events, and replayed results while varying write and delivery order.

The [[packages/core/tla/speculative-decision-failures/README.md|failure model]] distinguishes a dropped POST, a lost acknowledgment, a process crash, and a redelivery. [[.github/workflows/tla-models.yml]] checks it and the ordering models at reduced bounds when either changes.

### Overlapping branch effects

Two deliveries of one run race a hook against an inline step outcome. A downstream service records the operation and returns the first result for a step ID, exposing collisions between distinct branches.

### Awaited inline starts

A retryable inline body checks for its own committed start while speculative decisions are enabled and optimistic inline starts are disabled.

### Same-run hook receipt

A step resumes its own hook. The test compares live and replayed workflow output after the receipt commits, for both ways a resume travels.

Written directly, the queue accepts or refuses the wake. Handed to the run's executor (`World.invoke`), the executor answers or its answer is lost. The resume is counted as a write to the step's own run before either is sent ([[packages/core/src/runtime/resume-hook.ts#resumeHookAttempt]]).

### Lost event-write acknowledgment

A step start commits before a hook arrives. The test drops or delivers the response, then compares the branch bodies that ran with the branch the World recorded.

A delivery that ran the body without hearing of the commit reports the start's outcome as unknown, never as refused.

With [[packages/core/src/runtime/constants.ts#isOptimisticInlineStartExplicitlyDisabled|optimistic inline starts disabled]], no body runs for a branch the log lacks.

### Partial event batches

A World refuses one step's outcome, and a hook arrives before redelivery. The run recovers whether or not the World keeps the batch outcome barrier and whether or not it allows speculative decisions.

The writer sends an outcome and the start decided from it in one batch only to a World that declares `capabilities.batchOutcomeBarrier` ([[packages/core/src/runtime/spec9/in-band-writer.ts#InBandWriter#enqueueAhead]]). Without it, the refused outcome is sent alone and nothing decided from it is written.

### Full load beside an unanswered outcome

A first delivery that carries the run's input reads its whole log while an inline step's outcome is written ahead, and another delivery's event takes the slot that outcome was placed at.

The workflow is handed the outcome, and a replay of the committed log returns what the live run did. The loaded log is folded by the rule of every other read ([[packages/core/src/runtime/spec9/speculative-placement.ts#foldReadEvents]]), so the other event stays out until the repair.

### Full load beside another orchestrator

A second orchestrator delivery consumes a hook payload and records a wait while the first delivery's full load is held, and the first then writes a step's outcome ahead with a mark below the payload.

The World refuses that outcome and the run completes: a full load that finds the fence moved while speculative writes are unanswered keeps the fence they were decided under ([[packages/core/src/runtime/spec9/in-band-writer.ts#InBandWriter#adoptSnapshot]]).

### Read beside an outcome not yet taken in

The delivery reads the log before a pass, and an inline step returns while that read is held: its outcome is written ahead, with a mark below a hook payload the read then brings.

The workflow is handed the outcome before the payload, as the mark has every replay do, and a replay of the committed log returns what the live run did. The loop takes in a step whose outcome was written ahead before each pass ([[packages/core/src/runtime/spec9/delivery.ts#runDelivery]]).

### Run with no recorded engine

A run that records no engine is lived on node with speculative decisions allowed by the environment, then replayed on QuickJS. Its workflow picks a step from two clock readings around a racing hook payload.

The run makes no speculative decisions: no event carries a mark, and the replay picks the same step ([[packages/core/src/runtime/constants.ts#allowsSpeculativeDecisions]], [[packages/core/src/runtime/vm-mode.ts#recordsWorkflowVm]]). With marks, the QuickJS replay would read a later clock at the payload and pick the other step.

### Run that records its engine

The same workflow on a run that records the node engine: a step's creation is written ahead with a mark below the racing payload, and a replay stays on node when `WORKFLOW_VM` names QuickJS.

The test also replays the log with the stamp changed to QuickJS, which no run reaches. The workflow picks the other step and [[packages/core/src/runtime/quickjs-runtime.ts#checkReplayClaim]] rejects the mismatched name instead of consuming the recorded outcome. The engine stamp prevents this switch ([[packages/core/src/runtime/vm-mode.ts#useQuickJSVm]]).

### Start of a body that ran ahead

A step body starts while its creation is in flight, and the creation is then refused or loses its answer. The delivery logs which of the two happened, on both engines.

A refusal says the attempt is not in the log. A lost answer says it may be, and the test checks that the start did commit ([[packages/core/src/runtime/spec9/step-executor.ts#BatchStartReports]], [[packages/core/src/runtime/spec9/in-band-writer.ts#isAnsweredRefusal]]). A start that commits, loses its answer and is refused when the writer sends it again is reported as a lost answer.

Either line is logged only for an attempt that entered user code. An executor test refuses the optimistic start of a step whose stored input is the placeholder of an unserializable argument: the body never runs and nothing is reported.

A batch can be refused while a body it started still reads its input. The report is kept and made when that body enters user code. One case refuses the start at once and checks that every run of the body without a start in the log is reported, and unit tests cover both orders.

### Rate limit call behind a refused outcome

A World that batches rate events refuses a step's outcome while the rate limit call made after it is queued. Nothing of the call commits, with or without the batch outcome barrier, and the redelivery finishes the run.

The writer puts a call's write behind a run-ahead write only on a World that declares `capabilities.batchOutcomeBarrier` ([[packages/core/src/runtime/spec9/in-band-writer.ts#InBandWriter#writeRate]]). Calls made at once still share a batch.

### Payload after the workflow returned

A hook payload commits after the workflow function returned and before the run's completion. The test runs it live on each engine, replays the log on each engine, with and without speculative decisions, and compares the whole returned value.

The workflow returns its payload array by reference, so an engine that fed the payload to code the settled function left running would show it in the result. QuickJS stops delivering once the function has settled ([[packages/core/src/runtime/quickjs-runtime.ts#workflowSettled]]), as the node:vm engine's replay ends there. The live-order fuzz compares the returned payload array whole across engines for the same reason.

### QuickJS snapshot cursor

A delivery hands off after observing a hook and before a marked step outcome commits. The test compares a snapshot restore against a full replay of the same log. The [[packages/core/tla/consumption-order/README.md|ordering models]] check this interleaving independently.

The restore reads the log above the snapshot's cursor, and replays in full when a mark there reaches below the cursor ([[packages/core/src/runtime/spec9/consumption-order.ts#markReachesBelowFirst]]).

The fixture checks that a heap was stored at the hook payload, and each test checks what the next delivery did with it: read it and replayed in full here, restored it and then restarted in the after-restore case.

### QuickJS snapshot heap ahead of its cursor

A delivery saves a heap that consumed events above its read cursor, and a marked outcome that reaches between the two commits later. The test compares a snapshot restore against a full replay of the same log.

The save stores the heap with a cursor that covers every event it consumed, or not at all ([[packages/core/src/runtime/spec9/snapshot-position.ts#positionCoveringHeap]]), so the restore's check sees the mark reach below it.

The save reads the log above the captured cursor without payloads, follows every continuation (a page may hold nothing while the log goes on), and stops at the first event the heap has not consumed. Unit tests cover each case with a paging World.

### QuickJS snapshot of a run that never writes a mark

A run started with speculative decisions off saves a heap that consumed events above its read cursor, while the log holds an event the heap has not consumed. The test compares a snapshot restore against a full replay of the same log.

The save reads nothing and stores the heap at the read cursor ([[packages/core/src/runtime/constants.ts#neverAllowsSpeculativeDecisions]]): no delivery of such a run writes a mark, so its log replays in slot order. Unit tests cover which runs those are under every setting of the variable.

### QuickJS snapshot restore across an empty page

The log above a stored heap holds a payload that ends the workflow, then a marked outcome that crosses the heap's cursor. A read returns them on two pages with a page between that holds nothing and says more follows.

The restore's read follows that page ([[packages/core/src/runtime/quickjs-delivery-shared.ts#logReadGoesOn]]), sees the mark and replays in full, so the run returns what a cold replay returns. A read that stopped at the empty page would restore the heap and end the run on the payload.

### QuickJS log read across an empty page

The QuickJS engine's log read follows a page that holds nothing and says more follows, and fails when such a page has no cursor or repeats one.

Unit tests of [[packages/core/src/runtime/quickjs-delivery-shared.ts#listRunLogFrom]] with a paging World cover the three cases, a read that ends on an empty last page, and a World whose cursor is the empty string.

### QuickJS snapshot cursor after restore

The marked outcome commits after a delivery restored the snapshot, ahead of that delivery's first write. The delivery reads it into a live VM, and the test compares its result against a full replay.

A marked event of another delivery that is ordered before an event the VM already consumed restarts the delivery from a fresh load.

## Hook conflict across turns

[[packages/core/src/runtime/spec9/retained-vm.runtime.test.ts]] checks that both engines reject a second payload await with the original conflict error, even after an intervening step. The rejected hook cannot receive a payload to wake a fresh awaiter.

## Simulator CI gate

[[.github/workflows/tests.yml]] requires [[.github/workflows/world-sim.yml]] on every runtime change. The docs and UI fast path skips it. The server-test label does not bypass this gate.

[[workbench/sim-world/run.ts]] runs the [[workbench/sim-world/scenarios/index.ts#scenarios|scenario book]] in parallel Node and QuickJS jobs and checks the recorded VM. Fail-fast is disabled so both jobs report independently. Each uploads its own trace and summary, which one follow-up job combines for the PR comment. Either engine's failure propagates to `E2E Required Check`.

[[workbench/sim-world/scenarios/hook-concurrent-awaits.ts#scenario]] holds hook registration while two receipts commit. In [[workbench/sim-world/workflows/index.ts#concurrentHookAwaitsWorkflow]], both pending awaits must receive `null` and the next await must receive `42`.

## Engine benchmarks

[[packages/core/src/runtime/spec9/quickjs-parking-pressure.runtime.test.ts]] exercises bounded VM churn in waves of eight suspensions, races three readers per VM, and checks eviction disposal and resumed results. Set `QUICKJS_PRESSURE_WAVES=32` for 256 runs and process RSS samples.

[[.github/workflows/benchmarks.yml]] runs the deployed [[packages/core/e2e/benchmark.test.ts]] on Node and adds QuickJS on main, manual dispatches and QuickJS matrix PRs. The deployment selects the engine per run and the preflight verifies the persisted stamp.

[[.github/scripts/render-benchmark-comment.mjs]] matches results by engine. The shared deployment selects QuickJS at runtime without requesting a prebuilt baseline, so cold starts can include preparing it on demand. A build with `WORKFLOW_QUICKJS_PREBUILT_BASELINE=1` can avoid this cost.

The 510-step timer scenario runs on both engines on main and manual dispatches, not on PRs. It measures deadline to step entry, including queue delay, rather than isolated VM restore. Process CPU and RSS readings are diagnostic samples, not per-workflow accounting.

## Rust execution benchmark

[[crates/bench/run.mjs]] checks the native Rust SDK, a scripted control and both Node VM guests with WASM and napi-rs against [[crates/sdk/fixtures/reverse-join.json]]. The benchmark uses virtual time and a scripted in-memory host.

Run `node crates/bench/run.mjs --check` for conformance or omit `--check` to time retained sessions and cold replay after a timer suspension. [[crates/README.md]] defines the timing boundaries. Compare bindings within a VM; native Rust skips VM creation and serialization.

Add `--python` for asyncio on Wasmtime and PyO3 and `--go` for wazero and cgo. [[crates/python/bench.py#verify_cuts]], [[crates/go/main.go#verifyCuts]], the JS runner and [[crates/sdk/examples/bench/boundaries.rs#verify]] replay [[crates/sdk/fixtures/activation-boundaries.json]] from every cut. Grouped and split resolutions have identical order and timestamps but must issue different save arguments.

[[crates/sdk/fixtures/control.json]] checks receipt of a one-shot hook, delayed retry success, retry exhaustion and cancellation across the same adapters. [[crates/core/tests/control.rs]] also exercises stale attempts, premature timers, duplicate receipts, changed deadlines and late wakes after cancellation.

The `--history` mode measures setup, sequential activations, retained timer delivery and full replay separately in [[crates/bench/history.mjs]], [[crates/python/bench.py#sample_history]], [[crates/go/history.go#measureHistory]] and [[crates/sdk/examples/bench/history.rs#measure]]. They stop at the next decision. The TypeScript [[packages/core/src/runtime/spec9/engine-latency.bench.runtime.test.ts|delivery benchmark]] includes World calls and runs through step entry.

[[crates/bench/delivery.test.mjs]] compares timer-to-step entry on identical spec 9 logs within each VM. The test-only [[crates/bench/spec9.mjs|adapter]] translates successful sequential inline steps and one wait. It reads plain integer frames without step-executor setup. A changed result must reach the guest and a changed argument must fail replay, with or without gzip. [[crates/bench/README.md]] describes the replay boundary and parity checks.

### End-to-end Rust delivery measurements

[[crates/bench/end-to-end.mjs]] compares six isolated variants against one compiled bundle. The SDK controls run their shipping orchestrators. Both experimental guests use the Node delivery loop via [[crates/bench/live-host.mjs]].

[[crates/bench/end-to-end-worker.mjs]] times start through queue drain using [[packages/world-sim/src/drive.ts#deliver]] and virtual deadlines. It checks outputs, event and message identities, body entries and [[packages/world-sim/src/invariants.ts#checkInvariants|World invariants]] after timing. The timer case also measures the wake through step entry.

Separate passes record session construction, bridge calls, bytes, host codec, VM setup, activation and teardown times. Each timer probe measures from wake to the final body entry and checks a fresh guest drains the entire committed prefix. A size-matched transport control excludes decisions and decoding. [[crates/bench/end-to-end.md]] defines the throughput and process-memory boundaries.

[[tarballs/scripts/pack.ts#packCore]] stages a portable WASM host and a separate Linux x64 napi-rs host. The [[crates/bench/pack-host.mjs|host packager]] resolves the application's initialized World via [[packages/core/src/runtime/get-world-lazy.ts#getWorldLazy]] and checks that the archives exclude duplicate World factories.

The native archive also exposes the Vercel event client for matched World comparisons. The [[crates/world-vercel/src/steps.rs|grouped write test]] checks the two counters, opaque bodies and receipt rejection across a step boundary. A client comparison must keep the execution binding fixed and distinguish HTTP from WebSocket writes.

[[crates/world-vercel/src/steps.rs#VercelWorld#measure_inline_steps]] times frame encoding, transport and receipt validation independently of the guest clock. Only measured Node calls request these diagnostics. [[crates/core/tests/ahead.rs#a_payload_target_seals_only_after_a_pair_and_keeps_the_next_fence]] checks that splitting a large chain at a completed pair carries the committed fence to the next request.

[[crates/bench/pack-host.mjs|The event binding check]] loads the staged native addon and attempts a lifecycle write on a closed channel. The promise must reject locally with the operation, run ID and failure code intact.

The [[crates/world-vercel/src/websocket.rs|event socket tests]] exercise one upgrade for a single write and a batch, interleaved ping and drain, request-ID mismatch, a refused acknowledgement and a lost response. The hosted comparison checks the upgrade's client identity and the count of acknowledged messages, independently of the host's configured transport.

The [[crates/world-vercel/src/websocket.rs|upgrade overlap tests]] hold the opener pending while another worker sends the start. They check that a lost HTTP reply cannot cause a second write on either transport.

With delivery evidence enabled, `WORKFLOW_CORE_PROFILE=1` collects [[crates/bench/delivery-profile.mjs|per-delivery probes]], process and available thread CPU, collection and successful World write durations on either binding. The [[crates/bench/live-envelopes.mjs|envelope probes]] count actual transformations separately from elapsed wrapper time. The writer records start, intermediate and terminal request times separately from receipt processing. Writes can overlap guest work; do not sum these spans.

The `--full-scan` control projects complete step histories and opens writers eagerly. [[crates/core/tests/dispatch.rs#incremental_steps_retain_retry_ownership_and_reject_stale_cursors]] checks the indexed path across retry, duplicate completion, invalid offsets and replacement. [[crates/bench/batches.test.mjs]] replaces a terminal event at the same slot and verifies the step reopens on both bindings.

`--fresh`, `--named-frames` and `--all-decisions` independently disable Wasm reuse, compact writer frames and redundant-call elimination. [[crates/bench/batches.test.mjs]] checks overlapping claims, exceptions, stale sessions, output ownership and eviction after linear memory grows.

`--guest-codec` moves CBOR into both guest VMs. `--quickjs-guest-codec` changes only QuickJS. [[crates/bench/production.test.mjs]] compares the reply bytes to the host codec path, checks mutation isolation and replays the same shipping histories through both transports.

`--fresh-quickjs` disables bootstrap reuse while retaining the host codec. [[crates/bench/production.test.mjs]] checks concurrent restores across distinct bundles, fresh module globals, callback rebinding, random draws and a failed restore. [[crates/bench/end-to-end-report.mjs]] separates bootstrap restores and post-GC V8 space usage from the process peak.

`BENCH_BINARY_SIZES` sweeps the same step at different byte lengths. `--inline-payloads` disables registration for a matched control. [[crates/bench/live-payload.test.mjs]] checks text and binary equality across representations, changed inputs, mutation isolation, invalid paths, stale namespaces, blocked and successful table rotation and inline fallback on both bindings.

`--sdk-codec` selects the shipping durable serializer while retaining Rust scheduling. [[crates/bench/live-serialization.test.mjs]] compares exact `devl` frames, cold reads, state bindings, JS fallbacks, mutable bytes and authenticated cache reads. The timed fixtures require zero SDK fallbacks and compare output bytes within the Node delivery host.

### Native typed transport checks

[[crates/bench/native.mjs]] compares native CBOR, callbacks, Go pull and activation-local opaque forwarding on identical histories. Each case checks the resulting commit after timing. See [[crates/bench/README.md]] for the measurement boundaries.

[[crates/python/bench.py#verify_typed]] and [[crates/go/typed_test.go]] reject stale handles and verify guest errors propagate. The Go race tests also verify that a projected byte array survives the next activation without aliasing native memory.

### Wasm shared-library checks

[[crates/dylink/run.mjs]] checks the same Rust DLL in QuickJS-WASI and a C reactor. It covers replay cuts, divergence, view aliasing, ownership across heap growth and independent restores during retry backoff.

[[crates/dylink/handles.mjs]] checks that an opaque frame survives forwarding without a decoder. Mutating the guest's invoice after issuing a step must leave its nested bytes intact across retry and snapshot forks. With `--dylink`, [[crates/bench/extensions.mjs]] compares the typed and isolated commits before writing to encrypted SQLite.

The timer benchmark compares two separate Wasm memories with linked frames and typed callbacks. The document and [[crates/bench/invoice.mjs|invoice]] cases count host traffic for nested binary, and the view benchmark compares borrowing a resident slice with a copying relay. [[crates/dylink/README.md]] records the build, timing boundaries and limitations.

### Portable payload checks

[[crates/sdk/fixtures/payloads.json]] checks structured replay and a null result across guests. [[crates/bench/payloads.mjs]] checks the Rust and TypeScript codecs against the same SQLite history with no compression, gzip or zstd, in plaintext and under AES-GCM.

[[crates/payload/tests/portable.rs]] covers aliases, invalid references, size bounds, compression and authentication failures. [[crates/payload/examples/codec.rs#measure]] isolates encoding and decoding costs. See [[crates/payload/README.md]] for the supported value shapes and commands.

[[crates/bench/opaque.mjs]] checks encrypted SQLite recovery from WASM to napi-rs, rejecting a changed input or missing codec. It measures control and bulk traffic separately, checks retry inputs survive backoff and verifies released IDs expire.

[[crates/payload/tests/cbor.rs]] checks the CBOR profile, streaming and tree decoder agreement, malformed input rollback, extension preservation, arena lifetime and storage wrappers. [[crates/bench/extensions.mjs]] compares codec and replay times, including an invoice with a binary attachment. [[crates/python/extensions.py]] revives the invoice; [[crates/go/payload.go#forward]] verifies an unregistered type survives a hook and step byte-for-byte before QuickJS replay.

[[crates/sdk/fixtures/payloads.json]] exercises unknown extensions through hook, step, result and cold replay boundaries. [[crates/bench/extensions.mjs]] checks opaque values across registries and guests. [[crates/python/tests/test_worker.py#WorkerTests#test_unknown_extension_survives_a_worker_restart]] checks a registered producer reading a relay's result after suspension. [[crates/go/typed_test.go#TestForwardUnknownExtension]] checks nested metadata and forwarding after the original activation ends.

[[crates/payload/tests/hybrid.rs]] checks recipient and purpose binding, corruption and downgrade rejection. An opt-in test exchanges messages with [[crates/payload/tests/interop.go]] using Go 1.26 HPKE. [[crates/world-local/tests/local.rs#public_writer_can_resume_an_opaque_run_via_its_owning_host]] checks a freshly sealed retry deduplicates after the owner opens it.

### SQLite handoff

[[crates/bench/local.mjs]] starts a workflow in Python, delivers a persisted hook from Go or the TypeScript Local World and finishes it in JS. It checks in-process storage bindings, CLI output, hydrated payloads, event positions and recovery across hosts.

[[crates/world-local/tests/local.rs]] reopens the database after each turn of every shared fixture, races duplicate hook receipts and checks stale decisions, transaction rollback, token cleanup, and incompatible directories. Run instructions are in [[crates/world-local/README.md]].

[[crates/bench/local-storage.mjs]] measures the same approval sequence on the native Node binding and TypeScript Local World with separate warm SQLite files. The TypeScript reader verifies both histories outside timing. The Rust path commits turns, while TypeScript commits individual events.

### Direct SQLite delivery checks

[[crates/bench/direct.mjs]] checks an encrypted Python → Go → Python handoff. It compares direct and explicit load/replay/commit on copies of identical databases, checking cursors, effects and results outside the timed region.

[[crates/world-local/tests/delivery.rs]] checks receipt selection, retries, null completion and cancellation. [[crates/go/direct_test.go#TestDirectDeliveryFencesAReceiptDuringReplay]] writes through the same handle during a guest yield and verifies the stale decision cannot escape. [[crates/python/direct.py#check_failed_replay]] checks exceptions and divergence leave the fence usable.

[[crates/world-local/src/delivery/tests.rs#warm_turn_reads_and_decodes_only_the_suffix]] counts event rows, payload decodes and replay records across an encrypted sequential workflow. [[crates/world-local/tests/delivery.rs#retained_cursor_is_bound_to_the_run_world_and_codec_generation]] checks invalidation at preparation and commit.

[[crates/python/direct.py#check_recovery]] verifies a failed warm guest leaves an unconsumed receipt recoverable. [[crates/go/direct_test.go#TestRetainedSessionRejectsCompetingDecision]] checks eviction after another writer commits. The `--incremental` mode of [[crates/bench/direct.mjs]] primes both connections before comparing a cold restart to a retained turn.

### Production history shadow checks

[[crates/bench/production.test.mjs]] compares the SDK orchestrators with Wasm and native Rust on unannotated test World histories. It checks the next operation at a replay cut, terminal results, and that no step body runs during shadow replay.

[[crates/bench/record-typescript.mjs]] records shipping Node and QuickJS Local World runs. [[crates/python/check_replay.py#check_run]] replays each physical prefix in the installed wheel and compares withheld creations and terminal results. Corrupted suffixes, changed inputs and outputs, and incorrect keys must fail without changing the original database.

[[crates/bench/vercel-replay.mjs]] serves the same histories through a loopback REST API using the shipping [[packages/world-vercel/src/frames.ts#encodeFrame|frame encoder]]. The TypeScript Vercel reader checks the frame stream and payloads. [[crates/python/check_vercel.py#compare]] compares each prefix with SQLite using the installed wheel. [[crates/python/check_vercel.py#check_pages]] exercises a growing tail, header snapshots, throttling, truncated pages, redaction and refusals before guest activation.

[[crates/bench/vercel-write.mjs]] compares native event frames and regional queue envelopes with the TypeScript Vercel adapter over loopback. The shipping Local World stores events under the untagged SQLite key; the API, runtime and key resolver see the original tagged ID. [[crates/python/check_vercel_write.py#check_handoff]] verifies an external receipt, serial execution and terminal failure. [[crates/python/check_vercel_write.py#check_race]] requires exactly one body after competing claims. [[crates/python/check_vercel_write.py#recover]] and [[crates/python/check_vercel_write.py#check_lost_result]] recover interrupted creation, queue submission and step publication.

[[crates/bench/vercel-queue.mjs]] serves the same multipart stream to the shipping polling client and the [[architecture#Architecture#Experimental Rust execution core#Native Vercel queue delivery|native worker]]. [[crates/python/check_vercel_worker.py#check_retry_crossings]] changes hosts in both directions after the inline attempt. [[crates/python/check_vercel_worker.py#check_settlement]] races a hook receipt against acknowledgement, checks a shared step budget and recovers a lost reply. [[crates/python/check_vercel_worker.py#check_renewal]] blocks two step bodies until one renewal succeeds and the other loses its lease. [[crates/python/check_vercel_worker.py#check_recovery]] interrupts timer, retry and wake sends.

The opt-in [[crates/python/check_vercel_live.py#check|live preview check]] uses an isolated queue namespace for parallel steps, handoff, retry, sleep and cold replay. [[crates/bench/vercel-live.mjs]] admits an encrypted run from TypeScript, runs the Python worker beyond its initial visibility timeout and checks message ownership, both counters and the decrypted result with the shipping SDK. [[crates/python/check_vercel_live.py#check_join]] also exercises initial background deliveries or a mixed join split across a step limit.

[[crates/python/check_vercel_worker.py#check_background]] and [[crates/python/check_postgres_parallel.py#check_dispatched]] consume first attempts dispatched by both TypeScript engines. They remove a message, check repair by creation ID and key, corrupt an input copy and refuse a displaced creation before executing the step. The Postgres test also exercises a retry, a failed body and a wake while its claim is still open.

[[crates/python/check_postgres_worker.py#check_hook_joins]] delivers two TypeScript approvals in reverse order during a blocked body and checks partial joins across workers. [[crates/python/check_vercel_worker.py#check_hook_joins]] checks callback order, retries, failures and refusal of altered receipts, results and counters. [[crates/python/check_vercel_live.py#check_hooks]] synchronizes a live preview step with TypeScript and Python senders in [[crates/bench/vercel-live.mjs]] and verifies cold replay.

[[crates/python/check_postgres_worker.py#check_sender]] races identical submissions, rejects a different value and checks rollback when Graphile blocks. [[crates/python/check_vercel_worker.py#check_sender]] retries the same sealed bytes after a lost reply and repairs a failed wake. In both tests the shipping SDK consumes one Python approval. [[crates/payload/tests/sdk.rs#sealed_resumes_are_randomized_and_compressed_for_the_recipient]] checks all compression modes and key separation.

[[crates/payload/tests/sdk.rs#opens_a_shipping_sealed_hook_only_with_the_recipient_key]] checks a sealed receipt from the TypeScript SDK and rejects tampering, noncontributory senders and wrong keys. [[crates/core/tests/spec9.rs#recorded_waits_bind_the_completion_but_strict_replay_checks_creation_too]] checks recorded and strict deadline policies.

Set `WORKFLOW_TARGET_WORLD=local WORKFLOW_CORE_REPLAY_CHECK=1` and run `pnpm exec vitest run crates/bench/production.test.mjs`. Cases cover reverse-order joins, retry success and exhaustion, hook receipts, timers, cancellation, changed records and the two outcomes of a speculative race. [[crates/core/tests/spec9.rs]] covers clock modes, duplicate outcomes, correlation rollover, gaps and checkpoint-crossing marks.

The [[crates/bench/simulator.mjs|simulator differential]] runs the [[workbench/sim-world/scenarios/index.ts#scenarios|scenario book]] with [[packages/world-sim/src/scenario.ts#runScenario]]. It uses the same compiled workflow code in fresh guests, withholds each creation and final output and compares both Rust bindings. Reference failures remain failures even when an independent restart yields a comparable log. See [[crates/bench/README.md]] for commands and diagnostic limits.

### Rust-driven simulator checks

[[crates/bench/live-simulator.mjs]] compares independent SDK, Wasm and napi-rs runs of the same compiled bundle. It checks normalized events, writers, body entries, in-band positions, rejected calls and exact output bytes.

[[packages/world-sim/src/replay.ts#verifyReplay]] also rebuilds each completed Rust-driven run from its terminal prefix using the stock SDK. Cold replay must execute no step body. [[crates/payload/tests/portable.rs#binding_keeps_guest_order_while_durable_cbor_is_canonical]] checks the binding preserves nested field order without changing canonical storage bytes.

[[crates/bench/interruptions.mjs]] interrupts background creation and inline completion before or after commit. Each case runs with an in-place resend and a queue redelivery. The checks distinguish a dropped write from a lost acknowledgment and verify resends use the original fence and cursor. [[crates/core/tests/spec9.rs#live_fanout_tracks_partial_commits_without_dispatching_recorded_work]] covers partial fan-out, duplicate settlements across suffixes and the terminal drain.

[[crates/core/tests/writer.rs]] exercises feed echoes, duplicate writes, truncated reports, speculative hazards, stale snapshots and retry deadlines. The live comparison counts every in-band attempt, including the simulator's cold replay, and requires a matching Rust write plan for each one.

[[crates/bench/batches.test.mjs]] moves one rate reservation after a timer batch. Both bindings must release and re-arm just that timer with a new deadline key, keeping its sibling claimed.

[[crates/bench/queue-cases.mjs]] exercises mixed fan-out, chained sleeps, retries and failed queue publications before or after admission. The differential compares queue inputs, keys, delays, delivery counts and placement relative to writes. [[crates/core/tests/dispatch.rs]] covers deduplication age, lost queues, ownership transfer, early timer hops and claim rollback.

[[crates/bench/batches.test.mjs]] compares creation batches on [[packages/core/src/test-support/append-only-world.ts#AppendOnlyWorld]] with and without partial refusals. A superseded batch releases no events and blocks the queued successor. [[crates/core/tests/writer.rs#malformed_batch_acknowledgments_never_release_the_next_ticket]] checks invalid receipts stop the writer.

[[crates/bench/speculation.mjs]] forces the same physical hook-before-step order with speculation disabled, depth zero, marked writes and an unobserved hook. The driver checks branch outputs and retained repairs. [[crates/core/tests/spec9.rs#displaced_outcome_rebases_only_across_an_inert_or_ordered_insert]] checks cold fallback on altered payloads, aliases, marks and timestamps.

[[crates/core/tests/ahead.rs]] covers observation, collision handling, depth and broken outcome barriers. The batch differential compares dependent writes against the SDK with both capability settings, including a refused outcome, a dropped mark and a hazard that preserves only a committed start's outcome.

### Opt-in Rust CI and workbench tests

[[.github/workflows/rust-core.yml]] separates conformance, simulator guests, serialization, delivery benchmarks and staged Next.js dev and production jobs. The matrix reports failures independently of the required E2E check.

The benchmark job runs the full [[testing#Testing#Rust execution benchmark#End-to-end Rust delivery measurements|six-stack measurement]], publishes [[crates/bench/end-to-end-report.mjs|latency, memory and wake profiles]] and uploads raw JSON. Correctness gates the job; runner timings have no pass threshold.

The Python SDK job builds the native wheel once and installs it into isolated CPython 3.12 and 3.14 environments. [[crates/python/tests/test_worker.py#WorkerTests]] covers cross-process restart, retries, stable step identity, cancellation and a receipt racing a step commit. [[crates/python/tests/test_guides.py#GuideTests]] executes the Python examples in the [[docs/content/core|embedder guides]] against the installed wheel.

[[crates/bench/handoff.mjs]] starts and restarts the shipping Local World on each guest at specs 9–11 around the [[architecture#Architecture#Experimental Rust execution core#Production World handoff|Python handoff]]. [[crates/python/check_handoff.py#compete]] races two writers at the same snapshot. [[crates/python/check_handoff.py#check_refusals]] checks ownership, retention, deduplication and rollback. [[crates/python/check_handoff.py#verify_finished]] replays both completion paths, a compressed binary result, a cancellation during execution and an interrupted process recovered by the original SDK.

[[crates/python/check_handoff.py#inspect_sqlite_claim]] opens an independent process at body entry to check the committed running step and acquire a write lock. Python's standard library and the wheel link separate copies of SQLite; their POSIX lock tables cannot coordinate on the same WAL database within one process.

[[crates/bench/postgres-handoff.mjs]] runs the same matrix against the shipping Postgres migrations. It starts Graphile without a startup recovery scan and verifies delivery of Rust's actual message IDs. [[crates/python/check_handoff.py#check_postgres]] checks deployment isolation and refusal under an existing lease. [[crates/python/check_handoff.py#check_queue_rollback]] holds the recovery job locked until replacement times out and checks that no claim, event or cursor advance survived.

[[crates/bench/postgres-worker.mjs]] starts, resumes and finishes runs around the [[architecture#Architecture#Experimental Rust execution core#Native Postgres job execution|native queue worker]]. [[crates/python/check_postgres_worker.py#check_admission]] forces enqueue failure and checks retention of one guest across steps. [[crates/python/check_postgres_worker.py#check_crash]] exits inside a claimed body. [[crates/python/check_postgres_worker.py#check_fence]] reclaims the same job while the first worker is blocked, rejects the first worker's write and recovers both messages parked on the lease. [[crates/python/check_postgres_worker.py#check_retry]] verifies backoff, namespace routing and error redaction.

[[crates/python/check_postgres_worker.py#check_typescript_timer]] resumes a shipping timer in Python. [[crates/bench/postgres-worker.mjs]] verifies both directions by message ID, event order, correlation and deadline. [[crates/python/check_postgres_worker.py#check_hops]] delivers intermediate messages under a competing lease, forces two early re-arms and cancels the run before the last wake. [[crates/python/check_postgres_worker.py#check_timer_rollback]] checks the wait, event and cursor roll back together on a failed send.

[[crates/python/check_postgres_worker.py#check_mixed]] splits a group at its first step, re-arms a non-head timer and resumes [[crates/bench/end-to-end-workflows.ts#mixedJoin]] in both directions. [[crates/python/check_vercel_worker.py#check_mixed]] verifies deadline preservation across retries, failed successor sends, a lost wait receipt and event-budget refusal. Both fixtures verify duplicate timers cannot repeat a completed body.

[[crates/python/check_postgres_parallel.py#check_overlap]] holds three step bodies open and releases them in a different order from their calls. It verifies committed results before releasing the next sibling. [[crates/python/check_postgres_parallel.py#check_interrupted_group]] kills a worker after one result and checks that a narrower continuation retries only the open IDs. [[crates/python/check_postgres_parallel.py#check_partial_failure]] checks a single exception preserves sibling outcomes. [[crates/python/check_postgres_parallel.py#check_cancellation]] cancels a live group through TypeScript and checks no stale result commits.

[[crates/python/check_postgres_failures.py#check_history]] compares TypeScript and Python error histories before and after the terminal event. [[crates/python/check_postgres_failures.py#check_crash]] exits after a committed rejection. [[crates/python/check_postgres_failures.py#check_join]] mixes a rejection, success and retryable delivery error. [[crates/bench/postgres-worker.mjs]] checks step hydration and the caller's error cause. [[crates/bench/verify-failed-handoff.mjs]] checks both manual Worlds, including hook cleanup.

[[crates/python/check_postgres_retries.py#check_typescript]] takes a shipping retry message, verifies step identity and checks that background attempts neither activate the workflow nor advance its in-band counter. [[crates/bench/postgres-worker.mjs]] completes Python's message and hydrates the recorded deadlines and cause. [[crates/python/check_postgres_retries.py#check_deadline]] loses a send, forces early delivery and cancels. [[crates/python/check_postgres_retries.py#check_rollback]] blocks the retry key during promotion. [[crates/python/check_postgres_retries.py#check_crash]] interrupts both a recoverable and a final attempt.

Opt in with `e2e-rust-core` on a PR, manual dispatch or `[rust-ci]` on a push to `experiment/workflow-core`. [[packages/core/src/runtime/experimental-core.test.ts]] checks default routing, mismatched registrations, unsupported versions and failed loads. Each simulator lane audits the shipping VM's histories and then exercises the live Rust driver with that guest.

[[crates/bench/workbench-e2e.mjs]] selects existing cases in [[packages/core/e2e/e2e.test.ts]] on the Node delivery loop, including explicit QuickJS starts. Each binding runs spec 9, spec 10 rate cases and spec 11 lock cases. The [[crates/bench/workbench-cases.mjs|baseline]] declares title multiplicity, guest and expected outcomes in each test's start order. The runner checks stored and delivered specs, the actual guest engine and [[packages/core/e2e/utils.ts#writeDiagnosticsSidecar|tracked run IDs]] against binding-specific starts and fenced plans. Codec fallbacks, missing runs or missing queue decisions fail the lane.

[[crates/core/tests/spec9.rs#webhook_admission_is_part_of_replay_identity]] rejects changes to public access. [[crates/payload/tests/portable.rs#stream_references_keep_foreign_owners_and_reject_ambiguous_framing]] checks forwarding and stream identity. [[crates/bench/production.test.mjs]] compares recorded body reads on both guests and rejects a changed body without repeating I/O.

[[crates/core/tests/spec9.rs#a_rate_reservation_can_move_without_waking_the_guest]] checks late re-reservation. [[crates/core/tests/spec9.rs#release_uses_the_committed_slot_and_rejects_a_different_fence]] verifies release identity. [[crates/core/tests/dispatch.rs#retry_under_expired_lock_is_refused_only_while_still_held]] checks the first attempt and release exemptions, and [[crates/core/tests/dispatch.rs#independent_reservations_do_not_coalesce_and_lock_grid_keys_are_stable]] checks the timer rules.

The runner checks each outcome against SQLite, including child runs found through root lineage and both runs of the force capability probe. Repeated parent tracking must match the declared multiplicity. Failures require an acknowledged write with the expected code and a guest rejection or typed capability refusal. Cancellation requires suspension. The [[crates/bench/README.md|runner guide]] documents staging and artifacts.

[[crates/bench/workbench-production.mjs]] runs the unfiltered SDK, agent and dynamic suites on production Next.js builds. Both TypeScript Local and Postgres Worlds run Rust WASM with Turbopack on Node and QuickJS and with webpack on Node. Local restarts for authenticated [[workbench/nextjs-turbopack/app/api/e2e-dynamic-start/route.ts#POST|app-side dynamic starts]]. Postgres enables them in the main pass.

The `[rust-apps]` push opt-in runs the other stable Node production builds from [[scripts/create-test-matrix.mjs]]: every Local app and one Postgres app per pipeline. All jobs share one SDK and Rust host build. The [[crates/bench/workbench-shared.mjs|verifier]] accounts for Next-only fixtures, the production runner checks agent coverage on SvelteKit and both Next apps, and Postgres requires all dynamic cases.

[[crates/bench/live-serialization.test.mjs]] registers two constructors for one class ID and verifies byte parity with the SDK, zero codec fallbacks and cold revival with the second constructor. Route bundlers can load a second copy after the first creates a run handle.

The verifier checks the flow route's deployment trace for the packaged host, then compares new run IDs from paginated World reads with tracked starts and [[crates/bench/workbench-shared.mjs|delivery evidence]], including agent and child runs. It rejects unexpected core skips and requires the default run version, matching guest execution, Rust write plans and terminal evidence. On Postgres [[workbench/nextjs-turbopack/rust-core-e2e.ts#registerRustCore]] starts the workers and the short-lived test clients only publish. An unfinished attempt stays visible even when Vitest retries the case.

The separate `[rust-preview]` push opt-in uses [[.github/actions/deploy-vercel-preview/action.yml]] to deploy independent Node and QuickJS previews for both Next.js workbenches. The runner and deployment share a default VM so app-side starts also exercise it. [[crates/bench/workbench-preview.mjs]] and the production runner check both the run stamp and executing engine against that default or the [[crates/bench/workbench-cases.mjs|test's explicit runtime override]]. [[crates/bench/workbench-shared.mjs]] enforces environment- and VM-specific skip rules.

Filtered log searches can return empty numbered pages, so the verifier pages backward by timestamp, overlaps the boundary millisecond and deduplicates by request and log index. Each VM has its own deployment-scoped Rust counters and E2E report artifacts.

A child that [[packages/core/e2e/e2e-dynamic-workflow.test.ts#skipIfUnsupportedDeployment]] records as created but never queued has no delivery to verify. Its parent still requires evidence. A missing creation echo alone does not establish whether the World persisted the source.

[[crates/core/tests/spec9.rs#an_optimistic_step_attribute_does_not_authorize_a_result]] checks an attribute before its start, including the missing-start refusal. [[crates/bench/live-serialization.test.mjs]] compares ordered map bytes to TypeScript, checks cold hydration and preserves the SDK path for shared identity.

[[crates/bench/workbench-state.mjs]] reconstructs the frozen chat from SQLite and checks snapshots, changes, versions, hook references and fan-out. [[crates/bench/workbench-retention.mjs]] checks that a completed zero-retention run keeps its status but loses run, step and event payloads. This local check is separate from the deployed SDK retention case.

[[crates/bench/production.test.mjs]] checks frozen base identity and divergence on a missing version across both guests. [[crates/payload/tests/portable.rs#live_state_preserves_source_paths_and_rejects_invalid_changes]] checks state record shapes. [[crates/core/tests/spec9.rs#live_refuses_a_lock_before_dispatch_on_a_rate_only_run]] checks a spec refusal closes the live session without dispatch.

[[crates/core/tests/spec9.rs#live_hook_metadata_belongs_to_the_issued_operation_until_creation]] checks partial registration and metadata ownership. [[crates/core/tests/spec9.rs#early_start_receipts_stay_ahead_of_takeover_without_moving_the_clock_on_loss]] checks late opening, and [[crates/core/tests/writer.rs#conflict_can_only_acknowledge_creation_of_the_same_hook]] checks the writer's correlation fence. [[crates/bench/production.test.mjs]] compares repeated conflict awaits across a step on both guests.

[[crates/payload/tests/portable.rs#live_method_receivers_participate_in_replay_equality]] checks different owners cannot match the same recorded step. [[crates/bench/live-serialization.test.mjs]] compares undefined roots and fields with SDK frames and verifies cold hydration preserves missing fields and nulls.

[[crates/bench/production.test.mjs]] checks that a changed receiver, partial argument or capture diverges when replaying a bound step reference. [[crates/bench/live-serialization.test.mjs]] compares SDK frames including an explicitly undefined receiver. [[crates/core/tests/spec9.rs#a_prestart_failure_requires_the_unavailable_input_placeholder]] checks that a serialization failure cannot mask an ordinary step's missing start.

### Optional checkpoint checks

[[crates/bench/recovery-check.mjs]] compares plain Node replay, a resumable Node companion and an optional QuickJS heap image at every reverse-join cut. It tests stale prefixes, corrupt entries, skipped captures and Wasm-to-native scheduler recovery.

[[crates/core/tests/control.rs#checkpoint_restores_backoff_and_replays_only_later_decisions]] checks retry state, turn offsets and suffix divergence. [[crates/bench/recovery-sqlite.mjs]] restarts Node for each encrypted delivery. It skips one capture, round-trips an envelope through the TypeScript snapshot store and checks that changed metadata causes replay and recapture.

[[crates/world-local/src/recovery/tests.rs#encrypted_restart_reads_one_marker_plus_the_suffix]] counts rows and payload decodes after reopening. The same suite checks equal-length forks, partial turns, legacy runs, retries and receipts crossing a checkpoint. [[crates/world-local/examples/recovery.rs]] compares full, one-turn and exact-position reads.

The [[crates/payload/tests/portable.rs|storage codec tests]] check that ordinary payloads and checkpoints cannot substitute for each other. [[crates/world-local/src/recovery/tests.rs#encrypted_cache_rejects_late_saves_and_stale_eviction]] checks generation, terminal cleanup and conflicting saves. [[crates/bench/recovery-bench.mjs]] measures capture and encrypted cold recovery on matched SQLite copies.

### Checkpoint policy checks

[[crates/core/tests/policy.rs]] checks incremental savings, estimated hit rates, calibration and budget limits. [[crates/bench/policy-check.mjs]] checks agreement between Wasm and native Rust and rejects an ineligible provider before opening it.

The optional DLL case compares every persisted turn against the reverse join across capture, skip, refresh, an oversize image and terminal cleanup. [[crates/bench/policy-eval.mjs]] scores a frozen profile on separate QuickJS benchmark samples.

## E2E matrix coverage

The E2E lanes test each axis where it varies instead of every combination of app, VM engine, World and transport. Every app runs the whole suite on node:vm in each lane; the other axes run once per build pipeline.

A pipeline is the SDK integration and bundler that build an app: the plain builder, Next.js on Turbopack, Next.js on webpack, standalone Nitro, the Vite plugin, Nuxt, SvelteKit, Astro and Nest. Apps sharing one (nitro, hono, express and fastify; vite and tanstack-start) differ only in the server mounted on the same build. Both matrix scripts tag each app with its `pipeline` and pick the first app listed for each, so an app that brings a new pipeline gets the legs below without being listed by hand. [[scripts/create-test-matrix.test.mjs]] and [[.github/scripts/vercel-e2e-matrix.test.js]] fail when a pipeline loses one.

- **QuickJS** embeds its WASM in the bundle, so the engine does not vary by app; how a pipeline bundles the lazily imported engine module does. E2E Vercel Prod, where the deployed bundle is the real one, runs the whole suite on it on one app per pipeline. The local lanes do so on nextjs-turbopack only. See [[.github/scripts/vercel-e2e-matrix.js]].
- **QuickJS copies** put the engine under every other leg. The engine is a per-run choice (`start({ runtime })`), so a node:vm leg runs a few of the suite's tests a second time on QuickJS against the same server or deployment: steps, hooks, sleep, a returned stream, class serialization, closures, metadata and a stack trace. [[packages/core/e2e/e2e.test.ts#alsoOnQuickJS]] registers the copy, which fails unless its runs recorded QuickJS as their engine.
- **world-postgres** is the only World in CI that the runtime loads by package name and that each pipeline bundles with its own externals, so the Postgres lane runs one app per pipeline. See [[scripts/create-test-matrix.mjs]].
- **Events transport** is an outbound client inside world-vercel. The WebSocket lane deploys four apps (example, nextjs-turbopack, express, vite). The HTTP lane deploys the same four, so a failure on one transport can be compared against the other, plus nextjs-webpack and sveltekit. The transport is fixed by the deployment's environment, so each of these is its own `vercel deploy`.
- **Next.js canary** runs on node:vm: both Next.js apps in the dev and production-build lanes, and nextjs-turbopack in the Postgres lane.

What this leaves untested is a bug that needs a specific server framework, rather than a pipeline, together with world-postgres or the HTTP transport; the HTTP transport on Nuxt, Astro and Nest; and the tests without a QuickJS copy on legs that run node:vm.

### Matrix labels

Two pull request labels run an axis on every app instead of a subset, for a change that touches it. [[AGENTS.md]] tells agents when to add them.

- `e2e-quickjs-all-apps`: every leg of the local lanes and of E2E Vercel Prod also runs the whole suite on QuickJS.
- `e2e-postgres-all-apps`: E2E Local Postgres runs every app and both Next.js canary legs.

With both, each local lane is the full cross-product of app and engine. The `ci-scope` job in [[.github/workflows/tests.yml]] reads the labels from the API rather than from the event payload, so a label added after the push takes effect on "Re-run all jobs" as well as on the next push. It passes them to the matrix scripts as `E2E_ALL_APPS_QUICKJS` and `E2E_ALL_APPS_POSTGRES`; see `buildMatrices` in [[scripts/create-test-matrix.mjs]] and [[.github/scripts/vercel-e2e-matrix.js#buildMatrices]].
