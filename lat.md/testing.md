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

## QuickJS handle lifetime

[[packages/core/src/runtime/quickjs-serde.test.ts]] samples the active scope from a final getter during step input serialization. Checking before the scope closes catches disposed wrappers that bulk cleanup would hide.

## Engine benchmarks

[[packages/core/src/runtime/spec9/quickjs-parking-pressure.runtime.test.ts]] exercises bounded VM churn in waves of eight suspensions, races three readers per VM, and checks eviction disposal and resumed results. Set `QUICKJS_PRESSURE_WAVES=32` for 256 runs and process RSS samples.

[[.github/workflows/benchmarks.yml]] runs the deployed [[packages/core/e2e/benchmark.test.ts]] on Node and adds QuickJS on main, manual dispatches and QuickJS matrix PRs. The deployment selects the engine per run and the preflight verifies the persisted stamp.

[[.github/scripts/render-benchmark-comment.mjs]] matches results by engine. The shared deployment selects QuickJS at runtime without requesting a prebuilt baseline, so cold starts can include preparing it on demand. A build with `WORKFLOW_QUICKJS_PREBUILT_BASELINE=1` can avoid this cost.

The 510-step timer scenario runs on both engines on main and manual dispatches, not on PRs. It measures deadline to step entry, including queue delay, rather than isolated VM restore. Process CPU and RSS readings are diagnostic samples, not per-workflow accounting.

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
