# Matched spec 9 delivery benchmark

For the full workflow path, including starts, real queue messages and step
bodies, see the [end-to-end benchmark](end-to-end.md). The narrower timer
measurement below uses the original replay-only adapter.

This experiment compares **timer delivery to entry into the next step body**.
Each VM uses its normal spec 9 orchestrator. Only the replay entry point changes
between the TypeScript engine, Rust via WASM, and Rust via napi-rs.

## Run

Use the [Rust benchmark prerequisites](../README.md#run) and build the
TypeScript SDK's workspace dependencies. From the repository root:

```sh
WORKFLOW_TARGET_WORLD=local WORKFLOW_CORE_DELIVERY_BENCH=1 \
  BENCH_LOG_SIZES=0,100,1000 BENCH_ITERATIONS=30 \
  BENCH_OUT=target/workflow-bench/delivery.json \
  pnpm exec vitest run crates/bench/delivery.test.mjs
```

`BENCH_LOG_SIZES` counts steps before the wait. `BENCH_ITERATIONS` defaults
to six; use a multiple of three to balance the order of the cases. The runner
prints medians in milliseconds and, if `BENCH_OUT` is set, writes the raw rows
after all cases pass. `BENCH_ITERATIONS=1 BENCH_LOG_SIZES=0,2` is a smoke test.

## What is held constant

1. For each VM and prefix length, the TypeScript SDK runs the [same guest
   function](guest.mjs) once. It increments a value through inline steps and
   suspends on a timer. Only `Date` is virtual; `performance.now()` measures
   elapsed time. The clock advances to the recorded deadline.
2. [The harness](delivery.test.mjs) seeds a fresh `AppendOnlyWorld` with that
   committed log for every case and redelivers the same timer payload. It
   disables parking, run-ahead, optimistic inline start and linger. A test spy
   delegates to the original VM entry point or the [prototype adapter](spec9.mjs).
3. The real orchestrator completes the wait, commits the new step, executes
   the body, records the result, and finishes the run. The harness checks
   that no prefix step ran again, `save` ran once, and its argument and the
   hydrated run output equal the prefix length. Event kinds, correlation IDs,
   calls before step entry, log reads, writes, and queue counts must match.
4. Each case warms up once. The runner rotates the three cases every round.
   The primary metric is `timerToBodyMs`. `deliveryMs` includes completion;
   `replayMs` measures the initial VM call. For Rust, `translateMs` is **part
   of** `replayMs`: the adapter reads serialized arguments and results, checks
   operation identities, and constructs turns. It excludes the execution bridge.

## What is decoded

The adapter still reads each stored argument and result. For the plain
integer workload it parses `devl` frames directly with the SDK's `devalue`
dependency. It checks the argument count and integer range before the Rust
engine compares the guest's commands with the recorded effects. It does not
need to set up a step's streams, class revivers or state writer for that check.
Wrapped payloads use SDK hydration, reusing the delivery's prepared input and
results where available. An untimed case changes a recorded result and then
an argument, checking both plain and gzip-wrapped records.

Both Rust bindings return a routing byte (`G` for the guest, `H` for the
host, `E` for errors). This integer-only benchmark uses direct JSON
forwarding as a control. Structured guests use a binary transport. Rust
owns [payload handles](../payload/README.md). The guest drains microtasks
once per activation. The durable payload format is independent of the
control transport; the [extension benchmark](extensions.mjs) measures the
durable codecs separately.

## Production-log shadow replay

The [parity suite](production.test.mjs) runs the shipping Node and QuickJS
orchestrators on the SDK's append-only test World. It passes their committed
events to [Rust](../core/src/spec9.rs) through both Wasm and napi-rs. Build
the workspace dependencies and install the [benchmark prerequisites](../README.md#run),
then run from the repository root:

```sh
WORKFLOW_TARGET_WORLD=local WORKFLOW_CORE_REPLAY_CHECK=1 \
  pnpm exec vitest run crates/bench/production.test.mjs
```

This is a correctness check independent of the sequential timer benchmark.
The SDK alone executes step bodies, owns the fence and writes the log.
The optional `shadow` bridge feature accepts `S` followed by CBOR
`[1, history]`, then `S` followed by `[2, { Reply, Hooks? }]`. `Hooks`
lists the registration and payload subscriptions at the end of that drain.
It returns `G` for a guest activation, `V` for a read-only report, or `E`
for an error. The test checks that replay leaves step execution counts
unchanged.

The [host](production.mjs) uses SDK hydration, normalizes dates to epoch
milliseconds and supplies the first seeded ULID. It preserves physical
slot order and `consumedThrough`. Rust checks sequence coverage, run identity
and versions. It walks the merged consumption order, allocating correlation
IDs in guest call order. Creation order can differ from call order. A bare
start advances the recorded attempt count; an inline first start also
claims the step input. Settlements resume the guest one at a time. A
recorded retry deadline belongs to the step owner and never becomes a new
workflow call. A sealed `noop` occupies a slot without advancing time.

The tests compare the SDK's consumption order and final output, plus the
next `save` name, argument and correlation ID at an interrupted prefix.
They cover reverse-order fan-out, a timer, an explicit hook, a successful
retry, exhausted retries caught by the workflow, cancellation, structured
values and an inline outcome racing a hook receipt. In that race the
receipt commits first: ordinary replay chooses the hook, speculative
replay chooses the step. Changed calls, wrong runs, missing slots, deadline
mismatches and changed results must reject.

**Scope:** the JS probe uses portable argument lists, including empty and
multi-argument calls. It supports `Date.now()`, integer durations in ms,
s, m, h and d, reusable hooks, registration outcomes, attribute
acknowledgments and a limited error projection. The guest reconstructs
`FatalError` using the bundle's registered class and rebuilds nested
built-in error causes in its own realm. A plain thrown value stays data.
On both engines the [guest adapter](shadow-guest.mjs)
shares the pending receipt across concurrent hook awaits. A subsequent
await consumes the next receipt. The probe checks abort controllers and
spec 10 rate and spec 11 lock histories, including the release fence.
It does not model arbitrary VM state, extra random or stream ID draws,
or uncaught run failures.
It reads a complete snapshot, with no incremental production-log restore.
An unsupported or divergent history cannot yield a dispatchable decision.

## World simulator differential

The [runner](simulator.mjs) builds the [scenario book](../../workbench/sim-world/README.md)
once in a temporary output directory. It exposes the builder's existing
`workflowCode` binding on that temporary module, so the real handler and
the two shadow engines execute the same compiled workflow functions. Only
the simulator runs step bodies, writer scripts and the SDK cold replay.

```sh
pnpm exec turbo run build --filter=@workflow/world-sim --filter=workflow
node crates/bench/simulator.mjs > target/workflow-bench/sim-node.json
node crates/bench/simulator.mjs race-duplicate-delivery fork-hook-wins
WORKFLOW_VM=quickjs node crates/bench/simulator.mjs --wall-ms=5000
```

Run the first simulator command without redirection on a fresh checkout
if `target/workflow-bench` doesn't exist yet. Positional arguments are exact
scenario IDs. `WORKFLOW_VM` defaults to `node`. `--wall-ms` overrides the
per-scenario wall-clock guard for diagnosis, leaving virtual time and the
scenario's expectations intact.

For each completed history the runner withholds `run_completed` and any
later events. Rust must independently produce the hydrated output with
no unrecorded work. Cancellation is an external input, so the cancelled
case includes that event and checks late completions are inert. A stall
must still have an outstanding hook. The runner also cuts immediately
before every creation and checks the next proposal by correlation ID,
including step arguments, timer deadlines, hook tokens and workflow
attribute changes. It compares the full Wasm and napi-rs reports and the
SDK's consumption order.

The runner prints per-scenario JSON to stdout and counts to stderr. A
reference failure, a shadow mismatch or an unavailable history makes it
exit nonzero. A failed script can still leave a usable log. If a timeout
leaves a running prefix, the runner seeds a fresh SDK World and redelivers
it without the script. It checks the prefix is intact and records the cut
as `restartedFrom`. That diagnostic never erases the original failure.

The shipping simulator gate runs the complete scenario book on Node and
QuickJS. The experimental lanes also replay the history produced by each
shipping orchestrator through both Rust bindings. The 46-case book yielded
152 withheld creation boundaries on each VM. In `hook-concurrent-awaits`
the first two pending awaits share `null` before the next consumes `42`.
These checks cover reconstruction. The live differential below also
compares scheduling and write fences.

## Workbench E2E

The [experimental CI workflow](../../.github/workflows/rust-core.yml) runs
twelve independent jobs. Opt in with the `e2e-rust-core` PR label or manual
dispatch. Before the workflow lands on the default branch, a push to
`experiment/workflow-core` whose tip commit contains `[rust-ci]` also opts
in. Failures are visible but outside the regular required E2E check.

- Rust tests and conformance across Rust, JavaScript, Python and Go.
- A [Python wheel](../python/README.md) built once and tested in isolated
  CPython 3.12 and 3.14 environments. Download `rust-core-python-sdk` for
  the Linux build, `python-replay.jsonl`, `python-handoff.jsonl`,
  `postgres-handoff.jsonl`, `postgres-worker.jsonl` and
  `postgres-parallel.jsonl`. The job records seven
  shipping SDK workflows on each VM at specs 9–11, including encrypted
  spec 10 runs, and verifies every prefix through the installed wheel.
  The separate [handoff fixture](handoff.mjs) runs the shipping SDK on
  both sides of a Python worker, including competing writers, a sealed
  external receipt, cancellation during a step and recovery after process exit.
  The [Postgres fixture](postgres-handoff.mjs) runs those scenarios on
  the migrated Postgres World and checks that Graphile delivers the Rust
  recovery messages without the startup scan.
  The [native worker check](../python/check_postgres_worker.py) exchanges
  jobs with [TypeScript](postgres-worker.mjs) and checks atomic admission,
  redelivery after process exit, stale holders and coalesced messages.
  It also resumes sleeps across languages in both directions, forces
  early hops and cancellation, and checks timer enqueue rollback.
  It sends a Python approval to TypeScript, including concurrent duplicate
  sends and Graphile rollback. The [Vercel fixture](vercel-write.mjs)
  drops a committed receipt response and refuses a subsequent queue send.
  The same handle recovers both, with one receipt in the TypeScript log.
  The [parallel check](../python/check_postgres_parallel.py) forces
  out-of-order completion, kills a worker mid-join and checks partial
  failure, cancellation and a bounded handoff to TypeScript.
- World Sim, one job each for the Node and QuickJS guests. Each checks
  the shipping VM's history, then runs the whole book, queue cases,
  interrupted writes and speculation live on **both** bindings under the
  Node delivery host.
- Serialization, replay, handle and batch parity, including the SQLite
  payload round trips.
- Six-stack [delivery measurements](end-to-end.md), with a job summary
  and raw `benchmark.json`. Correctness gates the job; timing does not.
- Staged Next.js Turbopack dev on the shipping SQLite Local World, one job
  per Rust binding with the Node guest.
- Production builds of Next.js using Rust WASM on the shipping TypeScript
  SQLite and Postgres Worlds: Turbopack on Node and QuickJS, webpack on Node.

Use Node 24, the repository pnpm version and the [bridge prerequisites](../README.md#run).
From the repository root, stage the workbench the same way as CI:

```sh
pnpm exec turbo run build --filter=@workflow/world-sim --filter=workflow --filter=@workflow/next
node scripts/stage-workbench.mjs workbench/nextjs-turbopack
# Set this to the "Staged workbench" directory printed above.
export WORKBENCH_APP_PATH=/path/to/stage/workbench/nextjs-turbopack
for core in rust-wasm rust-native; do
  for spec in 9 10 11; do
    WORKFLOW_EXPERIMENTAL_CORE="$core" WORKFLOW_CORE_SPEC="$spec" node crates/bench/workbench-e2e.mjs
  done
done
```

Run the profiles serially. The [runner](workbench-e2e.mjs) uses port
3109 unless `PORT` is set. It builds the selected bridge and starts a real
Next dev server. Only the server gets the [preload](workbench-preload.mjs).
The ordinary `workflowEntrypoint` selects the registered host, which loads
the experiment's unbundled spec 9 delivery module using the same adapters
as World Sim. The app supplies the compiled bundle, step registry, queue
messages and World. This tests local execution with a checkout-provided
bridge, not distribution of a Rust binary in an npm tarball.

`WORKFLOW_EXPERIMENTAL_CORE` is separate from `WORKFLOW_VM`. The runner
defaults to `WORKFLOW_VM=node` and sets `WORKFLOW_SPEC_VERSION` from
`WORKFLOW_CORE_SPEC` (default 9) for both server and client. An explicit
`start({ runtime: 'quickjs' })` selects QuickJS for the life of that run.
The default core (`typescript` or unset) uses normal SDK routing.
An unknown selection, missing preload, unavailable binary or mismatched
run cannot silently switch back to TypeScript.

The [baseline](workbench-cases.mjs) selects 195 tests from the unchanged
[SDK suite](../../packages/core/e2e/e2e.test.ts) on each binding. It checks
261 distinct runs, including the force-support probe and a supplemental
Local World retention check.

| Run spec | Existing tests | Verified runs | Coverage |
| --- | ---: | ---: | --- |
| 9 | 180 | 237 | Base execution, signals, references, classes, streams, HTTP and frozen state, including nine QuickJS cases |
| 10 | 7 | 10 | Rate reservations, burst, sharing, max-wait refusals and the below-spec lock refusal |
| 11 | 8 | 14 | Lock concurrency, handoff, disposal, reclamation and lease loss |

These tests cover step retries and catchability, uncaught failures, cancellation,
reusable hooks, lifecycle callbacks, attributes, parallel branches, races
and timers. Hook cases include competing owners, admission before run
start, retention, explicit release and forced takeover. Child cases include
step-backed owner accessors, signal delivery, failure, fan-out on a shared
system hook and a 15-run recursive tree. Stream cases cover named output,
tail and chunk reads, forwarded writables and returned readable streams.
Webhooks cover default, static and manual responses, alongside a real
fetch and repeated webhook registration after parallel steps.

The [VM adapter](live-vm.mjs) keeps the Node delivery loop for both guests.
The [host](workbench-host.mjs) selects the guest from the run stamp and
checks the actual engine on every replay. Node reuses the SDK script.
QuickJS compiles the same source separately from the bootstrap with its
original filename. This preserves line offsets for source maps. Each replay
gets a fresh realm; compiled code is cached per engine.

The runner compares the exact set of passing titles, including duplicate
fixtures, and counts the starts associated with each title. It checks
repeated tracking of the same parent, finds untracked descendants by
`$rootRunId` in SQLite, and checks each expected terminal status. A test
that returns on the first chunk still requires terminal delivery evidence.
The stored guest, selected guest and execution engine must agree. Two
additional force-support probe runs race cancellation against completion;
the runner identifies the pair by its shared token and checks each against
its recorded outcome. Every run must have Rust starts and fenced write
plans without codec fallback:

- Successful runs require exactly one completion. The selected fan-out
  and retry cases must also exercise a queued step.
- Expected failures require a guest rejection and an acknowledged
  `run_failed` with the expected code. Missing workflows require
  `WORKFLOW_NOT_REGISTERED`. A below-spec lock call requires a Rust
  capability refusal instead of a guest throw. Other failures require
  `USER_ERROR`. A bridge error cannot satisfy these checks.
- Cancellations require a Rust suspension without a completion or failure.

The [state check](workbench-state.mjs) reads actual SQLite frames using
the SDK reader. The eight-turn chat must retain one snapshot, seven patches,
15 step-input references and a reference to the hook text. It checks a
retry, eight fan-out readers and evidence of cold state recovery.

The SDK's zero-retention case requires a deployed World. The separate
[local check](workbench-retention.mjs) starts a padded run through the
same Next.js server. It checks the expired-result error and the absence of
run, step and event payloads. It does not count as a passing SDK test.

A warm-up run cannot satisfy a missing case. The runner waits for the
delivery of a race winner to finish draining its losing step. Server logs,
Vitest JSON, tracked runs, `verified-runs.json` and delivery counters go
to `target/workflow-ci/<binding>/`, with `spec-10/` and `spec-11/`
subdirectories for the reservation profiles. Both the stored run and
its delivery evidence must match the requested spec.

### Production workbench

The [production runner](workbench-production.mjs) starts the built server
and runs the unfiltered `pnpm run test:e2e` command. The three suites cover the
SDK, WorkflowAgent and dynamic workflows. The server uses the shipping
defaults for the run version, optimistic starts, linger and inline budget.
The [packager](pack-host.mjs) binds the [same delivery imports](host-modules.mjs)
as the simulator at build time. The staged Next.js application loads a standalone
ESM host, Rust WASM and QuickJS files without a preload or runtime import hooks.
The runner checks that Next.js traces every file into the flow route.

`node crates/bench/pack-host.mjs DIR --native` packages the same adapters
with a napi-rs addon for the build machine instead. Set
`WORKFLOW_EXPERIMENTAL_CORE=rust-native` when registering it. The ESM
module exports the actual `engine`; a missing binary fails the import.
With `WORKFLOW_CORE_EVIDENCE=stdout`, set `WORKFLOW_CORE_PROFILE=1` to
include delivery-scoped bridge counts, bytes and time (including copies),
CBOR transfer, VM, collection and successful World write times. `sizes` lists
event counts for the first 32 successful writes. These wall times overlap.
`processCpuMs` includes all threads in the Function; `threadCpuMs` measures
only the delivery thread on supporting Node releases. Use isolated traffic.
The host shares the SDK's installed World via `getWorldLazy`, so the same
World must be initialized in the application before delivery.

`encodeMs` measures preparation of the durable plaintext including bridge
calls. `compressMs`, `encryptMs`, `decryptMs` and `decompressMs` include
await time and no-op checks; the corresponding counts include only actual
transformations. `rawBytes`, `compressedBytes` and `storedBytes` are write
volumes before compression, after compression and after encryption.
`prewarmCount` counts speculative SDK preparations. The successful World
request times split into `startWriteMs`, `stepWriteMs` (all intermediate
writes) and `terminalWriteMs`. `receiptMs` times local receipt processing.
No probe logs data or keys.

Stage a fresh copy of `nextjs-turbopack` or `nextjs-webpack` as above for
each combination. Set `APP_NAME` to match. Use `WORKFLOW_VM=node`
or `quickjs` and `WORKFLOW_TARGET_WORLD=local` or
`@workflow/world-postgres`. For Postgres use a dedicated empty database,
set `WORKFLOW_POSTGRES_URL`, build `@workflow/world-postgres` before
staging and run `./packages/world-postgres/bin/setup.js`.

```sh
export APP_NAME=nextjs-turbopack WORKFLOW_PUBLIC_MANIFEST=1
export WORKFLOW_VM=node WORKFLOW_TARGET_WORLD=local
node crates/bench/pack-host.mjs "$WORKBENCH_APP_PATH/.workflow-core"
# Keep the build test's source-map fixture for next start.
CI=true pnpm vitest run packages/core/e2e/local-build.test.ts
pnpm vitest run packages/core/e2e/manifest.test.ts
node crates/bench/workbench-production.mjs
```

Postgres enables dynamic workflows during the main run. Local first tests
the ordinary production server with queue auth off. It then restarts the
same build with authenticated delivery and runs the dynamic suite through
the app. The summary counts each dynamic test once.

On Postgres the application starts Graphile at boot. Vitest and its CLI
children use `WORKFLOW_POSTGRES_SKIP_WORKERS=1` so short-lived test workers
cannot take delivery leases. The verifier retains `incomplete-runs.json`
when a run lacks evidence, even if a retry of the test succeeded.

The verifier pages through run metadata before and after the suite. It
checks every new run, including children and agent workflows outside the
main diagnostics file, against Rust starts, fenced plans, terminal evidence
and the requested and stored VM. An unexpected core skip or codec fallback
fails the job. Artifacts under
`target/workflow-ci/<app>/{local-prod,postgres}-{node,quickjs}/`
include the Vitest reports, server logs, deliveries and verified run IDs.
Run the lanes serially within a checkout: Vitest shares the diagnostics file.

### Other production frameworks

The `[rust-apps]` push opt-in takes the stable Node legs outside Next.js
from the [SDK's local matrix](../../scripts/create-test-matrix.mjs).
It runs every Local app and one Postgres app per build pipeline. The jobs
share one SDK build and one packaged WASM host. The server's
[preload](workbench-preload.mjs) registers that host without installing the
development import hooks. Keep it outside the app: Nitro can otherwise
discover the bundled SDK as workflow source.

For a prepared workbench with its workflow symlinks resolved, run:

```sh
export APP_NAME=sveltekit WORKFLOW_VM=node WORKFLOW_TARGET_WORLD=local
export WORKBENCH_APP_PATH="$PWD/workbench/$APP_NAME" WORKFLOW_PUBLIC_MANIFEST=1
node crates/bench/pack-host.mjs target/workflow-host
pnpm vitest run packages/core/e2e/local-build.test.ts
pnpm vitest run packages/core/e2e/manifest.test.ts
node crates/bench/workbench-production.mjs
```

The SDK runs agent tests on SvelteKit and Next.js. Outside Next.js the
Local lane runs the dynamic syntax check; Postgres runs all dynamic tests.
Separate route bundles can register the same class ID with different
constructors. The originating class serializes its instance and the receiving
registry revives it, including when the class holds private fields.

### Dedicated Vercel previews

The separate `[rust-preview]` opt-in on a push to `experiment/workflow-core`
deploys the packaged host with the Next.js Turbopack and webpack sources.
Each app runs the complete TypeScript E2E command twice, once per guest.
Each job sets
`WORKFLOW_VM` on both the client and its own preview so that app-side and
child starts default to the same VM. All four deployments select `rust-wasm`
and enable dynamic workflows.

`WORKFLOW_CORE_EVIDENCE=stdout` emits delivery counters keyed by run ID.
The [preview verifier](workbench-preview.mjs) reads the deployment's runtime
logs and matches Rust starts and write plans to the test sidecars. It checks
the requested VM against both the stored stamp and actual guest execution,
including [per-run overrides](workbench-cases.mjs). Both VM engines, agent
runs and executed generated workflows must appear. The
collector reads newest-first windows with a one-millisecond overlap and
deduplicates by request and log index. When the creation response doesn't
confirm dynamic source storage, the SDK records a skipped test
and the never-queued child ID. The verifier reports that gap separately
and still checks the parent. Logs and counters stay outside the event log.
Download `e2e-results-rust-preview-<app>-<vm>` and
`rust-core-preview-evidence-<app>-<vm>` for the corresponding app and guest.

For a language comparison, the packaged module also exports `withGuest(binding)`.
The binding supplies `name`, `matches(workflowName)` and `open([metadata, ...args])`.
For each matched replay, return an isolated `{ engine: name, runValue, dispose }`.
`runValue({ Activate })` can asynchronously return `[2, { Reply: { calls, result }, Hooks }]`.
For a guest with no hooks use `{ registrations: [], payloads: [], disposed: [] }`
as `Hooks`, including on completion.
The host waits for the complete activation, verifies the engine identity and
disposes the guest on release or delivery failure. The VM stamp still selects
the SDK clock profile. The guest issues calls; the unchanged SDK host executes
the registered steps. Unmatched workflows keep the ordinary VM guest.

Rust replay requires recorded step inputs for comparison. The adapter
also normalizes the hosted run-ID correlation on lifecycle and step-authored
attribute events. A mismatched step, wait or hook identity still fails.

## Rust-driven simulator

The [live runner](live-simulator.mjs) executes each scenario independently
with the stock SDK, Rust/Wasm and Rust/napi-rs. Its process-local Node
import hook redirects selected spec 9 imports in the delivery loop, step
executor and background step handler. The [adapter](live-workflow.mjs)
selects the engine per handler invocation.
The stock reference and cold verifier call the SDK implementation.

Each delivery checks out exclusive Rust sessions and closes them even if
the handler fails. The [Wasm pool](bridge.mjs) keeps up to four idle
instances of the same compiled module, each at most 2 MiB. A trap or a
larger memory discards the instance. Replies are copied out, and the
simulator-only `reset` export drops the engine and frame before reuse.
Native `close` drops the engine without waiting for V8 to collect its
wrapper. Guest VMs are always fresh. This is logical session isolation,
not erasure of the bytes in the Rust allocator.

Both live guests use the host's CBOR encoder and decoder. The
[guest adapter](guest.mjs) copies projected arguments, activations and
replies between realms. Node uses the receiving realm's constructors.
QuickJS-WASI copies the values through temporary handles. A successful
single settlement and a lone step with no hook interest can cross the
QuickJS boundary as tuples. Rejections, hook receipts, resource decisions
and replies carrying subscriptions keep their full control data. Both
guests send the same Rust frames.

The Node guest uses an ordinary VM global, as in the shipping SDK, with
a private microtask queue. Node workers load the QuickJS Wasm module only
when a QuickJS guest is requested. The QuickJS host keeps one process-local
bootstrap image (at most 3 MiB) for the SDK adapter and web extensions.
The image is captured before injecting arguments or evaluating any user
module. A restored VM gets its own memory, random stream, token generator
and host callbacks. Each application script still runs from bytecode in
the new VM. If capture or restore fails, the adapter boots from scratch.
This optimization never restores a running workflow or skips replay.

```sh
pnpm exec turbo run build --filter=@workflow/world-sim --filter=workflow
node crates/bench/live-simulator.mjs
WORKFLOW_SIM_GUEST=quickjs node crates/bench/live-simulator.mjs
WORKFLOW_SIM_SCENARIOS=crates/bench/interruptions.mjs node crates/bench/live-simulator.mjs
WORKFLOW_SIM_SCENARIOS=crates/bench/queue-cases.mjs node crates/bench/live-simulator.mjs
WORKFLOW_SIM_SCENARIOS=crates/bench/speculation.mjs node crates/bench/live-simulator.mjs
WORKFLOW_TARGET_WORLD=local WORKFLOW_CORE_REPLAY_CHECK=1 \
  pnpm exec vitest run --no-file-parallelism crates/bench/batches.test.mjs \
    crates/bench/live-payload.test.mjs crates/bench/live-serialization.test.mjs
```

Both guest choices use the Node delivery host and its delivery-clock and
hook semantics. `WORKFLOW_SIM_GUEST` selects where the Rust-driven user
code runs. The SDK supplies the inline capacity, invokes registered bodies,
classifies thrown errors, orchestrates asynchronous drains and performs queue I/O.
Use the shadow runner with `WORKFLOW_VM`
to compare the two shipping orchestrators.

The `simulator` bridge feature enables a separate `L` route. `LS` carries
CBOR `[2, now, history]`, `LG` carries the guest reply used in shadow replay,
and `LA` carries `[2, now, after, events]` for a strict suffix. The host's
`now` anchors uncommitted sleeps without changing the guest clock. Rust returns `G`
for another activation, `D` for a suspension or completion, and `E` on
error. `LR` carries `[2, now, repair]` for a corrected view. If Rust returns
`Replay`, the host replaces the guest and engine together. The SDK admits
start-hook candidates before Rust runs the guest. Rust binds a matching
call once, buffers early receipts and orders takeovers after them.

### Live durable codec

The [serialization adapter](live-serialization.mjs) uses the shared Rust
[`devl` codec](../payload/README.md#storage-frames) for portable workflow
input, invocation arguments, successful step results, hook receipts and
workflow output. The import hook also selects it in the spec 9 step
executor, including queued steps. SDK clients still start runs, send
external hook payloads and read final results. Shadow replay uses the SDK.

`PE` carries binding CBOR `[1, isInvocation, value]`; `PH` carries version
1, a one-byte invocation flag and the plaintext `devl` frame. The reply is
`V` and the opposite representation, or `U` to use the SDK. The adapter
keeps the last encoding pair up to 1 MiB per shape in each delivery.
It checks exact bytes and returns independent mutable copies. When the
compressed plaintext fits in the same budget, an exact match after
authentication can skip decompression. Rust deliveries prepare frames
on demand instead of also prewarming the SDK's event-keyed cache.
A large byte result or single
binary argument can use a private byte snapshot instead of CBOR. Array
and bare-byte shapes never alias. The SDK
compresses before encryption and authenticates before decompression and
cache lookup. Keys remain on the host. Shared graphs, getters and thrown
step errors use the SDK handlers.

The [state adapter](live-state.mjs) preserves deeply frozen plain step
arguments and results. The Rust codec reads and writes `StateRefV1` and
`StateSrcV1`. The SDK chooses snapshots and patches by JS object identity
and rebuilds missing bases for cold queued steps. Step outputs become
available to the replay only at their Rust activation. The guest applies
changes to its own frozen versions and sends known values back by reference.
Random IDs from fresh step inputs do not enter replay comparisons.

The [web bindings](web-values.mjs) expose inert references in the guest.
Body reads schedule the SDK's built-in steps. A step returning a stream
uses the SDK pipe exactly once; the Rust codec preserves its reference,
byte framing and any forwarding target. Step hydration passes the native
stream state and run-ready barrier to the SDK, so writes still flush and
forward under the owner's encryption policy. A webhook's reply channel
travels with the request until a step calls `respondWith()`.

The [JS adapter](sdk-values.mjs) maps registered classes and instances,
step and workflow references, error values and `undefined` to versioned
descriptors. Rust reads and writes their SDK `devl` representations.
Both realms use their own class registry. A step reference in the workflow
becomes a scheduling proxy; in a step it invokes the registered body with
the captured variables, receiver and prefilled arguments. Shadow projection
keeps references as data without invoking the referenced functions.

The [creation adapter](live-creation.mjs) asks Rust to schedule invalid
inputs after valid calls without spending inline capacity. The SDK writes
its placeholder and failure through the same fenced writer. A workflow can
catch the resulting `SerializationError`, including when a step returns
an unsupported class rather than receiving one.

The workflow VM uses a private copy of the SDK signal class. Rust orders
abort receipts with other settlements and returns pending abort writes
even when a race winner completes the workflow. Rust `devl` preserves the
signal descriptors; SDK step revivers attach live abort readers. The SDK
publishes the local notification and durable stream packet.

`LI` prepares a large initial argument list and can register the same
decoded tree before `LS`. `LX` serializes an existing reference directly
after comparing the current binding bytes with the registered snapshot.
A new plain tree can be registered while Rust encodes it; other values
use `PE`. See the [matched comparison](end-to-end.md#durable-codec).

### Live payload snapshots

The [payload adapter](live-payload.mjs) registers large plain portable
trees, including text, lists of short strings, and raw bytes. It estimates
size by summing string lengths and byte lengths, with a threshold of 4096.
`LB` v1 carries the version byte, a big-endian 32-bit namespace and a CBOR root. The
[Rust table](../bridge/src/live_payload.rs) validates and owns that root
and returns `B` followed by `ref1`, the namespace and a one-based slot.
The binding uses the opaque frame envelope for that token. Optional
big-endian 32-bit indices select a nested byte string by array position
or map insertion order. Rust checks every path before replay. It compares
the underlying values, so an inline history entry can match a handle and
different map orders can compare equal without changing serialization.

`LB` v2 adds a role byte (value or invocation) before the CBOR root. It
returns the token followed by the durable `devl` frame, or `U` without
allocating a slot if the SDK must handle the value. A matching step event
can reuse this reference on replay only after the usual authentication
and exact plaintext comparison. Body reads still materialize copies.

The host keeps the original binding snapshot to materialize decisions.
It compares exact bytes before reusing a root or a byte string within it.
For example, a step that returns a binary argument unchanged can refer to
the bytes inside the already registered argument list. Each materialization
copies mutable bytes. The host expands references before guest execution,
World writes and queue publication. The benchmark counts Rust bridge
bytes, not copies within a VM.

Each replay engine can hold 32 roots and 4 MiB of encoded snapshots.
After materializing an activation, `LU` can switch to a fresh namespace
when the table is near capacity. Rust declines while a pending operation,
hook or buffered event still owns any root. The adapter falls back to
inline values when a new root would exceed either limit. Tagged values
stay inline so Rust can normalize them. A
cold replay starts over with a fresh namespace, including when a pooled
instance is reused. See [binary measurements](end-to-end.md#binary-payloads).

### Live writer and dispatch

The [writer adapter](live-writer.mjs) creates a distinct Rust
writer per delivery. `LW` carries `[1, policy]` at initialization, including
the resend window, deadline, run-ahead depth, batch outcome barrier and
whether skipped-slot reports resolve payloads even on lazy batch receipts.
Subsequent named messages carry `[2, input]`. A `W` response names the
next action and writer positions. Frequent queue, begin and receipt
messages instead use `LT` with `[1, command]` and positional fields
defined in [compact.rs](../bridge/src/compact.rs). The `T` reply is
`[action, expected, highest, predicted, awaited, collect]`. Both encodings can
alternate on one writer, including across retries.
Rust controls the order, `expectedSeqInBand`, `eventCount`, slot
prediction, acceptance, refusals, resend timing and when to abandon the
writer. JavaScript retains the actual event bytes, sequences asynchronous
World calls and passes the result back to Rust. The World enforces the
fence. The SDK drives the send loop for committed obligations and reloads
the log after a stopped delivery.

When the World declares `resolvedBatchReports`, a fenced speculative
group can request metadata for its own events. The host already holds
their bytes. Rust rejects a duplicate slot before the host can attach
those bytes to an earlier event. Intervening writes still arrive with
their payloads or trigger a reload.

The [run-ahead adapter](live-ahead.mjs) supplies outstanding operations
and World capabilities. Rust classifies boundaries, predicts slots,
distinguishes echoes from collisions, and checks each speculative receipt.
The SDK waits for outstanding writes and assembles the corrected log.
The adapter finds the shared prefix, widening the repair to cover crossing
marks. Only the two affected suffixes cross the bridge. Rust verifies
aliases, order and values before retaining the guest. The host still owns
the async wait at the depth limit, the in-flight step registry and the
process-wide switches that disable speculation for a misbehaving World.

The [queue adapter](live-dispatch.mjs) uses `LQ` with `[1, command]` and
receives `Q` plus the decision. A dispatch session lasts one delivery,
including guest restarts. The [creation adapter](live-creation.mjs)
serializes the calls selected by Rust and associates receipts with the
original inputs. Rust computes step keys, retention, input carriage, resend
eligibility, background decisions, timer ownership, claims and keyed hops.
The SDK retains the invocation ledger for coalesced reruns and the
process-wide near-due timer cache. Each independent simulation starts with
an empty timer cache because the fixtures reuse the same run IDs and clock.

Repeated step analysis uses a per-delivery index. Only an extension of
the same immutable physical event objects can reuse the prior view. A
replacement, including a speculative repair at the same slot, rebuilds it.
The Rust writer is opened on its first operation so a delivery that never
uses the fence needs no writer instance. See the [traffic measurements](end-to-end.md#step-analysis-traffic).

The adapter skips empty wait searches and reads with no speculative
overlap. Even one overlap sends the entire read to Rust. Each delivery
can reuse the most recent boundary, creation order and settled-outcome
answer for an identical request of up to 256 bytes. Claims and all other
stateful decisions always go through the bridge.

The comparison covers hydrated events in physical order, writer identities,
correlation IDs, deadlines, outcomes, exact step input, result and workflow
output bytes, step body entries,
write attempts with their fences, cursors and marks, and World rejections.
It compares step and timer messages, input bytes, queue keys, delays,
positions relative to the event log, delivery attempts and requeue times.
Every in-band attempt must have a Rust plan in the Rust-driven runs. The
simulator runs its own assertions and cold replay. The stock SDK must also
regenerate each Rust-driven completion with the terminal event withheld.
Neither cold replay may execute a step body.

The [scenario fix](https://github.com/vercel/workflow/pull/6192) arms the
completion watch in `writers-scripted-tempo` before releasing the writer.
The default scenario book now runs from the same checkout as the runtime.

The 46 shipping scenarios plus the queue, interruption and speculation
books cover 70 cases per guest and binding. The
[speculation book](speculation.mjs) separately forces a
hook receipt into the predicted slot of a step. With speculation disabled
the hook wins; with a mark, the step wins despite committing later. A
buffered, unobserved receipt also permits a repair without a mark.

The eight [interruption cases](interruptions.mjs) drop a background creation
or inline outcome before commit, or lose only its acknowledgment. Each runs
twice: a 503 outside the resend window forces queue redelivery; within the
window, the writer resends with the same fence. If the first attempt landed,
the fence refuses the resend. Optimistic starts are off so each body must
see its start and every predecessor's outcome. Only a dropped inline outcome
followed by redelivery requires a second body attempt.

The [queue book](queue-cases.mjs) adds eleven cases, including a mixed
20-step fan-out, a three-deadline sleep chain, background retries, and a
lost send or acknowledgment at four publication boundaries. It compiles
[extra workflows](queue-workflows.ts) in the temporary workbench. A failed
initial timer send can change an uncommitted deadline; a failed successor
send must leave the previous wait open until the chain is armed.

The simulator has no batch endpoint. The [batch differential](batches.test.mjs)
uses the SDK's append-only test World instead. It compares both Rust
bindings to stock delivery across a 64-item boundary, including a sealed
409 refusal, a transient 503 and a competing writer. It also submits an
outcome and the start decided from it with and without the outcome barrier.
It checks the physical batches, verifier callbacks, refusal behavior,
hazard restriction and a World that advertises but loses a consumption mark.

## Native Python and Go transports

[native.mjs](native.mjs) supplies identical records to CPython and Go.
Each case starts a fresh session, then times the delivery from the host's
in-memory history through the decoded commit, including outer CBOR
conversions. Setup, compilation, disk I/O and result checks are excluded.

```sh
node crates/bench/native.mjs --check
BENCH_PROCESSES=3 BENCH_ITERATIONS=30 node crates/bench/native.mjs > target/workflow-bench/native.json
```

Each process warms up five times per case, rotates the order and checks
every commit. These local figures are medians of three process medians
in **microseconds** on Apple M3 Max, Rust 1.93.1, CPython 3.15.2 and
Go 1.26.0. The runner writes raw nanosecond samples to stdout.

| Python / PyO3 | CBOR | Callback | Opaque callback |
| --- | ---: | ---: | ---: |
| Timer, 0 steps | 16.8 | 10.9 | — |
| Timer, 100 steps | 716.9 | 413.9 | — |
| Timer, 1,000 steps | 6,656.1 | 3,823.7 | — |
| 64 KiB bytes | 46.0 | 26.3 | 23.7 |
| Invoice | 366.5 | 294.6 | 147.5 |
| Invoice + 64 KiB | 390.4 | 305.6 | 159.7 |

| Go / cgo | CBOR | Callback | Pull | Opaque callback | Opaque pull |
| --- | ---: | ---: | ---: | ---: | ---: |
| Timer, 0 steps | 19.6 | 42.5 | 14.3 | — | — |
| Timer, 100 steps | 258.1 | 1,214.5 | 174.9 | — | — |
| Timer, 1,000 steps | 2,491.4 | 11,689.3 | 1,709.3 | — | — |
| 64 KiB bytes | 37.4 | 65.1 | 29.9 | 56.1 | 23.9 |
| Invoice | 252.9 | 349.4 | 246.3 | 163.7 | 121.9 |
| Invoice + 64 KiB | 277.3 | 374.8 | 272.5 | 176.3 | 132.4 |

The timer case replays a sequential prefix and issues `save` after a
timer. It needs numeric values. The other cases replay a hook, pass its
value into `store`, then return the live step result. The invoice is an
unregistered extension descriptor with 128 lines. Opaque variants skip
materializing values in the guest and can only forward them. Rust still
decodes the outer delivery and validates the replayed input.

Python benefits from calling the scheduler directly. In Go the callback
includes cgo reentry and a goroutine handoff. Pull avoids both and batches
reads. It improved long replay, while the cost of fully projecting the
invoice was close to CBOR. The forwarding savings apply only when the
workflow does not need to inspect or modify the data.

## Structured payloads and binary replay

`node crates/bench/extensions.mjs --bench-only` alternates the legacy
JSON and binary transports against the same Rust WASM module. It times
guest setup separately from replay, first with a 128-line invoice, then
with a 64 KiB file nested inside it. See the [paired measurements](../payload/README.md#guest-replay-comparison).

The [guest](guest.mjs) loads the no-eval build of `cbor-x` into each binary
realm. Node reuses the compiled `Script`; QuickJS reuses bytecode compiled
by the same pinned runtime. Each realm owns its own registry and buffers.
The host forwards activation and reply buffers without decoding them.
The benchmark includes these copies, including QuickJS's WASM boundary.

## Rust-owned payloads (integer control)

These results predate the binary guest and QuickJS bytecode cache.
Median timer-to-body time in milliseconds on Apple M3 Max, Node 24.24.0,
Rust 1.93.1. Each cell is the median of three fresh process medians with
six measured rounds per process (`BENCH_ITERATIONS=6`), 324 deliveries.

| VM | Prior steps | TypeScript | Rust / WASM | Rust / napi-rs |
| --- | ---: | ---: | ---: | ---: |
| node:vm | 0 | 2.41 | 0.97 | 0.86 |
| node:vm | 100 | 6.37 | 2.80 | 2.78 |
| node:vm | 1,000 | 35.30 | 13.94 | 14.31 |
| QuickJS | 0 | 2.30 | 1.19 | 1.29 |
| QuickJS | 100 | 4.43 | 3.69 | 3.60 |
| QuickJS | 1,000 | 22.38 | 20.83 | 21.51 |

Direct VM message forwarding and Rust-owned values recover most of the
overhead of the earlier handle experiment for this integer workload.
The 1,000-step QuickJS differences are small. These separate sweeps do
not isolate the effects of the transport, ownership or runtime.

## Earlier CBOR control and language-owned handles

Median timer-to-body time in milliseconds on Apple M3 Max, Node 24.24.0,
Rust 1.93.1. Each cell is the median of three fresh process medians with
six measured rounds per process (`BENCH_ITERATIONS=6`), 324 deliveries.

| VM | Prior steps | TypeScript | Rust / WASM | Rust / napi-rs |
| --- | ---: | ---: | ---: | ---: |
| node:vm | 0 | 2.37 | 1.05 | 0.95 |
| node:vm | 100 | 7.12 | 3.27 | 3.16 |
| node:vm | 1,000 | 35.01 | 17.12 | 17.14 |
| QuickJS | 0 | 2.62 | 1.45 | 1.51 |
| QuickJS | 100 | 4.55 | 3.89 | 3.95 |
| QuickJS | 1,000 | 22.09 | 24.97 | 26.39 |

This integer workload pays for resolving handles and converting between
CBOR and the guest's JSON on every activation. At 1,000 steps both Rust
bindings beat TypeScript on node:vm and trailed it on QuickJS. The
[opaque-frame measurement](../payload/README.md#adapter-owned-frames)
shows the bandwidth benefit for large values separately. The two bridge
experiments ran in different processes with different iteration counts.

## Local experiment (earlier JSON bridge)

These measurements predate the handle protocol. Median timer-to-body time
in milliseconds on Apple M3 Max, Node 24.24.0,
Rust 1.93.1, SDK base `ae05cefa9`. Each cell is the median of three fresh
process medians, 30 measured rounds per process. These are local measurements,
not CI thresholds.

| VM | Prior steps | TypeScript | Rust / WASM | Rust / napi-rs |
| --- | ---: | ---: | ---: | ---: |
| node:vm | 0 | 2.10 | 0.76 | 0.66 |
| node:vm | 100 | 6.00 | 2.29 | 2.13 |
| node:vm | 1,000 | 35.73 | 13.45 | 13.65 |
| QuickJS | 0 | 2.27 | 1.22 | 1.17 |
| QuickJS | 100 | 4.09 | 3.13 | 3.00 |
| QuickJS | 1,000 | 22.96 | 19.81 | 20.19 |

All 1,620 measured deliveries made five calls before the step body: one run
read, one key lookup, one event listing and two event writes. Each finished
with four writes in total and no queue sends.

At 1,000 steps, the initial adapter spent 13.4–14.6 ms translating history.
Direct data decoding reduced that to 2.0–2.2 ms. With message forwarding,
median `replayMs` (including translation) was 6.6–6.8 ms on node:vm and
13.4 ms on QuickJS, down from 8.9–9.0 ms and 15.3–15.5 ms with direct
decoding alone. The earlier variants ran in separate 30-round sweeps; use
those differences to locate costs rather than as precise speedup estimates.

The adapter deliberately accepts only the successful, sequential integer
workflow above, with complete inline inputs, one sleep and one final step.
The shipping engines support broader payloads and different optimizations.
The numbers include those differences, exclude network and process startup,
and do not isolate the cost of Rust or establish a default binding.

## Direct SQLite delivery

`node crates/bench/direct.mjs --check` verifies the encrypted handoff,
failed guest recovery and all three delivery paths. Run the paired benchmark from the repository root
with Node 24, Rust, `uv`, and Go with cgo:

```sh
BENCH_PROCESSES=3 BENCH_ITERATIONS=10 node crates/bench/direct.mjs > target/workflow-bench/direct.json
```

The [runner](direct.mjs) copies each closed, checkpointed SQLite database
for each timed delivery. The two paths use the same typed guest, encryption
key, CBOR storage, zstd policy, log, and live job. **Explicit** loads the
snapshot into the host, sends the full history to Rust and submits the
returned record for commit. **Direct** moves the decoded history to the
engine and the resulting record to the World inside Rust.

Timing includes the SQLite read, guest setup, replay and committed write,
through decoding the result. Copying files, opening the connection,
configuring the codec and checking outcomes are outside timing. Each
process alternates both paths, warms up twice per path and measures ten
pairs. Every returned cursor, effect and result must match. The history
column is a reference encoding of the prefix alone, not total traffic.

Medians of three process medians on Apple M3 Max, Rust 1.93.1, Python
3.15.2 and Go 1.26.0, in milliseconds:

| Workload | History bytes | Python explicit | Python direct | Go explicit | Go direct |
| --- | ---: | ---: | ---: | ---: | ---: |
| Timer, 0 prior steps | 78 | 0.31 | 0.31 | 0.32 | 0.31 |
| Timer, 100 prior steps | 9,585 | 1.33 | 0.96 | 1.02 | 0.72 |
| Timer, 1,000 prior steps | 98,964 | 9.53 | 6.14 | 7.85 | 4.87 |
| Invoice + 64 KiB | 145,280 | 1.49 | 1.17 | 1.38 | 0.97 |

The timer case replays sequential steps and commits a new `save` step.
The invoice case replays the hook and `store` step with opaque forwarding,
then commits the live step result and completes the run. Direct delivery
removes the history round trip; both paths still read, authenticate,
decode and replay the full log. There was little difference at zero steps.

## Incremental SQLite delivery

```sh
BENCH_PROCESSES=3 BENCH_ITERATIONS=10 node crates/bench/direct.mjs --incremental > target/workflow-bench/incremental.json
```

Both sides start from copies of the same encrypted database **one turn
earlier**. Each uses the direct binding to commit that turn before timing.
The cold side discards its guest and engine; the retained side keeps them.
Both reuse a warm SQLite connection. Timing covers the next host call
through the decoded, committed outcome. It excludes the preceding turn,
connection setup and result checks. Compare within this pair because the
cold comparison above starts from a newly opened connection.

Median of three process medians, ten measured pairs per process after
two warm-ups per path, in **microseconds** on Apple M3 Max, Rust 1.93.1,
CPython 3.15.2 and Go 1.26.0:

| Workload | Python cold | Python retained | Go cold | Go retained |
| --- | ---: | ---: | ---: | ---: |
| Timer, 0 prior steps | 143.9 | 121.3 | 121.0 | 106.4 |
| Timer, 100 prior steps | 710.1 | 117.2 | 512.9 | 113.2 |
| Timer, 1,000 prior steps | 5,624.3 | 129.3 | 4,136.3 | 123.1 |
| Invoice + 64 KiB | 700.8 | 451.3 | 714.4 | 455.3 |

The timer turn commits a `save` step. The invoice turn commits a step
completion and the run output. Even without replay it updates the
materialized step document containing the large encrypted input. The
[instrumented Rust test](../world-local/src/delivery/tests.rs) counts
event rows and payload decodes separately from timing: after 100 steps
cold preparation reads 204 rows and decodes 202 payloads. A retained
delivery reads and decodes only the one new hook receipt. The subsequent
timer delivery reads zero event rows and decodes zero stored payloads.

## Optional cold recovery

The [handoff driver](recovery.mjs) treats **how to resume** and **where to
save** as independent capabilities. Full replay is the baseline. Live
retention needs neither capability. For a cold handoff:

1. `adapter.open()` provides a fresh session with `deliver` and `dispose`.
   An optional `adapter.checkpoint` supplies a format, build identity and
   `open(bytes?)` for a capturable session. Its `capture()` returns opaque
   bytes or declines that boundary. A prior checkpoint can still be useful.
2. `journal.read(position?)` verifies the saved prefix and returns all later
   committed turns and a fresh write fence. The Rust engine checks the turn
   offset and replays those turns before applying the live input. A missing
   capability uses ordinary replay. A rejected restore or failed optimized
   decision discards the guest and tries ordinary replay once.
3. `journal.commit` runs once, outside the fallback path. Only an acknowledged,
   blocked decision can publish a checkpoint. The optional cache stores the
   bytes and position together, and terminal decisions remove the entry.
   A cache write failure leaves the journal authoritative.

### Which state crosses the boundary

[PR #6177](https://github.com/vercel/workflow/pull/6177) explores two
representations. Its [Node companion](https://github.com/vercel/workflow/blob/29b7a9d5ed39b9efa7b5f417cf08ba48ff4c81d2/packages/core/src/runtime/node-continuation.ts)
uses compiler-generated state functions and live locals. Its
[compact QuickJS runtime](https://github.com/vercel/workflow/blob/29b7a9d5ed39b9efa7b5f417cf08ba48ff4c81d2/packages/core/src/runtime/quickjs-compact-checkpoint.ts)
uses VM support to capture reachable objects and restore realm references.
The scheduler does not need to understand either format.

- Plain `node:vm` can keep a context live but cannot export an arbitrary
  suspended context through its public API. V8 code cache stores compiled
  code, not pending promises. The [Node probe](continuation.mjs) hand-writes
  companions for two integer workflows using the PR's `start`, `states`,
  `suspended` and `completed` shapes. It stores the program counter, locals,
  pending IDs and partially resolved `Promise.all` slots. No PR compiler,
  arbitrary closure serialization or general promise capture is involved.
- For this split representation, `KS` exports a **materialized** Rust
  scheduler as versioned CBOR and `KR` imports it into a new engine. The
  guest frame and scheduler travel together. The same bytes resume with
  Wasm or napi-rs. The bridge declines export for external frame arenas.
- The [QuickJS-WASI probe](../dylink/host.mjs) captures the whole Wasm
  memory, including Rust, so it skips `KS` and `KR`. This exercises the
  existing image implementation, not the PR's compact graph codec. An
  adapter capturing just a guest graph would pair it with the scheduler
  like the Node companion.

```sh
node crates/bench/recovery-check.mjs
# After building the Wasm DLLs:
node crates/bench/recovery-check.mjs --dylink
# With the TypeScript Local World workspace dependencies built:
node crates/bench/recovery-sqlite.mjs
```

The [in-memory journal check](recovery-check.mjs) discards the runtime at
every boundary of the reverse join. The four uncompressed envelopes were
378–414 bytes for the integer companion and 1,512,816 bytes each for the
whole VM image on this build. These are fixture sizes, not measurements of
the PR or a general compression ratio. Skipping two captures exercises
suffix replay across a partial join and timer arm without redispatch.

The [SQLite check](recovery-sqlite.mjs) starts a fresh Node process per
turn and uses the native Rust World for both the encrypted journal and
the [checkpoint cache](../world-local/README.md#encrypted-checkpoint-cache).
It skips one capture, restores an earlier checkpoint, and verifies the
final history and deletion. TypeScript's `experimental_snapshots` API
round-trips the cache envelope and separately tests metadata tampering.
The [Rust journal](../world-local/README.md#cold-checkpoint-recovery)
verifies the saved turn's final event by primary key before reading the
suffix. The process test uses a full load for initial setup, the deliberately
uncached turn and final verification. The [retained SQLite path](#incremental-sqlite-delivery)
keeps both the engine and guest live without a stored image.

The in-memory check uses a checksum for accidental corruption. The SQLite
probe adds authenticated encryption. Both use synthetic data and trusted
runtime providers. The turn-log test omits speculative
ordering, host randomness, streams and external resources. A runtime with
such state must cover it at the same cut or decline the checkpoint.

### Encrypted cold delivery

The [runner](recovery-bench.mjs) compares a cold timer delivery on two
copies of the same closed SQLite file. One arm fully replays the prefix.
The other reads an encrypted checkpoint, authenticates the exact position,
restores the guest and engine, and consumes the timer. Both persist the same
`save` step. The harness checks the cursor, emitted record and stored suffix
after timing. Cold means a fresh guest and engine in a warm process.

```sh
node crates/bench/recovery-bench.mjs --check --dylink
BENCH_ITERATIONS=15 BENCH_LOG_SIZES=0,10,25,50,100,300,400,500,1000,2000 \
  node crates/bench/recovery-bench.mjs --dylink > target/workflow-bench/recovery.json
```

Use the [DLL prerequisites](../dylink/README.md#build-and-run) or omit
`--dylink` for Node alone. Defaults: ten measured pairs at 0, 10, 100 and
1,000 steps. Each case warms up twice and alternates which arm goes first.
The runner writes raw nanoseconds and byte counts to stdout.

- **Replay / restore** cover the host call through committed result and
  guest disposal. They include SQLite, binding transfers and VM setup.
  Connection opening, key configuration, file copies and module compilation
  are outside timing. Neither timed delivery refreshes the checkpoint.
- **Capture** starts just after the preceding turn commits its marker and
  ends after runtime capture, packing, compression, encryption and the SQLite
  cache write. It excludes the preceding decision and marker insertion.
- **Net** is the median of `replay − restore − capture` within pairs.
  Positive means one hit paid for that capture. Each column is aggregated
  independently, so the displayed medians need not add up.

Local Apple M3 Max, Node 26.13.0, Rust 1.93.1, CBOR, zstd policy, AES-256-GCM.
Times in milliseconds are medians of three fresh process medians, 15 pairs
per process. Wins count positive pairs across all three processes.

| Runtime | Steps | Replay | Restore | Capture | Net | Wins |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node | 0 | 0.82 | 0.94 | 0.20 | −0.33 | 1/45 |
| Node | 10 | 1.06 | 1.07 | 0.17 | −0.13 | 9/45 |
| Node | 25 | 1.31 | 1.05 | 0.16 | 0.12 | 31/45 |
| Node | 50 | 1.72 | 1.36 | 0.20 | 0.21 | 34/45 |
| Node | 100 | 2.02 | 1.03 | 0.14 | 0.83 | 44/45 |
| Node | 1,000 | 12.57 | 1.63 | 0.37 | 9.64 | 45/45 |
| Node | 2,000 | 19.20 | 1.07 | 0.23 | 17.85 | 45/45 |
| QuickJS | 0 | 1.50 | 2.94 | 2.93 | −4.30 | 0/45 |
| QuickJS | 100 | 2.90 | 2.90 | 2.72 | −2.88 | 0/45 |
| QuickJS | 300 | 5.53 | 3.36 | 2.97 | −0.49 | 9/45 |
| QuickJS | 400 | 6.59 | 3.16 | 2.92 | 0.55 | 32/45 |
| QuickJS | 500 | 7.76 | 3.22 | 3.05 | 1.00 | 39/45 |
| QuickJS | 1,000 | 13.60 | 3.53 | 3.38 | 6.34 | 45/45 |
| QuickJS | 2,000 | 25.55 | 4.12 | 4.28 | 17.12 | 45/45 |

At 1,000 steps the Node frame was 433 bytes before storage and 695 bytes
including the authenticated envelope. The QuickJS image went from 1,775,293
to 193,249 bytes. The Node comparison uses a hand-written state machine
versus ordinary `node:vm` replay; QuickJS uses the same typed DLL on both
paths. The first positive medians at 25 and 400 steps describe these
fixtures and a guaranteed hit. They are not default checkpoint thresholds.

### Adaptive checkpoint capture

The [native recovery driver](recovery-native.mjs) defaults to ordinary
replay. Its fixed `capture` and `restore` modes are benchmark controls.
For adaptive operation pass `{ policy, hitBps }` to `deliverCold`. Create
the [host policy](policy.mjs) with a separate bridge session and a trusted
workflow name, format and build ID, `maxBytes`, `marginNs` and initial
timing samples. A mismatch bypasses the cache and provider entirely.

Provider eligibility comes first. For example, a restored local might be
equal in content to a module constant but no longer identical to it. A
guest can then issue a different live command without throwing. Neither
the log fence nor replay fallback establishes semantic equivalence. The
Node companion remains a fixture. The adaptive integration exercises the
whole QuickJS image and a deliberately ineligible provider.

The [Rust model](../core/src/policy.rs) uses the shortest observed replay
as a baseline and estimates additional cost per committed turn from longer
replays. New time samples get one quarter of the weight. Exact restores
train the restore estimate; partial hits include suffix execution and are
excluded. Failed optimizations do not train the model. A capture sample
includes packing through storage acknowledgment.

For one potential use, the estimated saving is full replay minus exact
restore, floored at zero. With a usable older checkpoint the saving is
capped at the cost of replaying the uncovered turns. Capture only when:

```text
probability of usable cold hit × estimated saving > capture cost + margin
```

An uncalibrated model skips capture. A zero probability skips publication
but still permits a previously approved restore on this delivery. The
policy checks the last packed size before capture and the actual size
before storage. An overrun leaves any earlier checkpoint usable and
suppresses additional attempts until recalibrated. Publication still
requires an acknowledged commit. Profile updates stay on the host. The
versioned `KP` bridge operation takes and returns the profile by value;
neither samples nor advice enter engine state, the log or the VM image.

```sh
node crates/bench/policy-check.mjs
# With the Wasm shared libraries:
node crates/bench/policy-check.mjs --dylink
# Supply three separate JSON outputs from the encrypted cold delivery command:
node crates/bench/policy-eval.mjs calibration.json held-out-1.json held-out-2.json
```

The [offline evaluation](policy-eval.mjs) uses QuickJS pairs only. It
calibrates once on per-length medians from the first process in ascending
length order, then freezes the profile for two held-out processes. Each
pair represents an initial checkpoint with no older usable cut. The model
uses a 16 MiB minus 32-byte packed budget and zero margin. The score charges
capture on every selected pair and weights the observed replay-minus-restore
difference by the assumed hit probability.

| Usable cold hit | Captures / 300 | Selected step counts | Always capture | Adaptive |
| --- | ---: | --- | ---: | ---: |
| 100% | 90 | 500, 1,000, 2,000 | +0.595 ms | +2.555 ms |
| 50% | 60 | 1,000, 2,000 | −1.258 ms | +0.835 ms |
| 25% | 30 | 2,000 | −2.185 ms | +0.133 ms |

The last two columns are **estimated mean savings per opportunity relative
to replay** over this equally weighted fixture mix. The calculation excludes
the cost of policy calls, cache misses and calibration. The hit rates are
scenarios, not measured production frequencies.

### SQLite recovery reads

```sh
cargo run --locked --profile workflow-bench -p workflow-sdk-world-local --example recovery
```

The [Rust benchmark](../world-local/examples/recovery.rs) reopens a database
with CBOR, zstd and AES-256-GCM enabled. After N sequential decisions it
records two checkpointed decisions, each leaving one step open. It rotates
three reads of that same tip: full history, one decision after the older
checkpoint, and an exact hit on the newer one. Each checks the full sequence
and returned history. Medians in microseconds over 30 rounds after three
warm-ups on Apple M3 Max, Rust 1.93.1:

| N | Full history | One-turn suffix | Exact checkpoint |
| ---: | ---: | ---: | ---: |
| 0 | 35.6 | 34.2 | 24.2 |
| 100 | 430.1 | 18.9 | 13.6 |
| 1,000 | 3,049.5 | 15.2 | 10.4 |

These numbers measure the **journal read** on a warm connection, including
authentication and payload decoding. They exclude opening SQLite, checkpoint
blob I/O, guest or scheduler restoration, replay and writes. This workload
has no open hooks. In the [encrypted restart test](../world-local/src/recovery/tests.rs),
a single later turn needs three event rows (one marker and two suffix rows)
and three payload decodes, compared with 205 rows and 204 decodes for a
full load. An exact hit reads one marker and authenticates the run input.

## SQLite storage

[The storage benchmark](local-storage.mjs) compares the in-process Rust World
through napi-rs with `@workflow/world-local` from one Node process. It runs
the storage operations of an approval workflow without timing a guest,
network requests, queue delivery, CLI launches or process startup.

```sh
BENCH_ITERATIONS=120 node crates/bench/local-storage.mjs > local-storage.json
```

Use a positive even number of rounds (default 60). Each implementation keeps
a warm connection to its own temporary `world.db`. The harness alternates
which goes first after ten warm-ups. It includes host serialization, native
worker scheduling and SQLite operations. After timing, it reopens both files
through the TypeScript SDK, checks the eight events and seven in-band slots,
verifies the hook was disposed, and hydrates the run and step payloads.
Raw timings in milliseconds go to stdout; medians in microseconds go to stderr.

On an Apple M3 Max with Node 24.24.0 and Rust 1.93.1, the median of three
fresh process medians was:

| Operation | Rust via napi-rs | TypeScript |
| --- | ---: | ---: |
| Create run | 62 µs | 119 µs |
| Start and register hook | 91 µs | 210 µs |
| Deliver hook receipt | 77 µs | 123 µs |
| Load run, history and receipt | 31 µs | 100 µs |
| Dispose hook and start step | 124 µs | 250 µs |
| Complete step and run | 81 µs | 225 µs |
| **Whole sequence** | **475 µs** | **1,036 µs** |

Each process measured 120 runs per implementation. The whole-sequence
median is computed from total elapsed time, not by adding phase medians.
The Rust World uses five write transactions, committing each turn together.
TypeScript commits eight individual events. This workload uses integers. Rust
reconstructs turns; TypeScript uses its general SDK codecs and reads the
run and events separately. This is a comparison of those APIs under this
workload, not an isolated SQLite or language speedup.
