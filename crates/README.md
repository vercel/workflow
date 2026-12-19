# Workflow Core experiment

One [Rust engine](core/) drives native Rust futures, JavaScript in `node:vm`
and QuickJS, Python coroutines, and a cooperative Go runner. The experiments
use in-memory hosts and native Local, Postgres and Vercel Worlds.

| Component | Responsibility |
| --- | --- |
| `workflow-sdk-core` | Match replay decisions, allocate operation IDs, validate resolutions, compute timer deadlines, and issue new decisions. |
| `workflow-sdk-payload` | Own immutable values, frame handles, versioned extensions, CBOR and devalue. Compression and encryption are native host features. |
| `workflow-sdk-rs` (import `workflow_sdk`) | Poll a Rust workflow future against the typed core API. `examples/bench.rs` is the native consumer and scripted control. |
| `workflow-core-bridge` | Exchange CBOR control messages, nested binary values and opaque frame handles through napi-rs, raw WASM, PyO3 and a C ABI. Each session owns a native object or a fresh WASM instance. |
| `bench/guest.mjs` | Run one JS implementation of steps, sleep, and the workflow. Only loading the guest and draining jobs differ between VMs. |
| [`workflow_sdk`](python/) | Python wheel, workflow and step decorators, synchronous worker and isolated asyncio scheduler. |
| `go/session.go` | Drive one Go coroutine with `iter.Pull` through wazero or native cgo. |
| [`workflow-sdk-world`](world/) | Normalize production events and drive replay, bounded inline step groups and serial handoff over a native storage contract. |
| `workflow-sdk-world-local` | Commit and recover turns, verify SDK histories and hand off running SDK workflows in SQLite. |
| [`workflow-sdk-world-vercel`](world-vercel/) | Start static Vercel runs, poll regional queues under a receipt lease, verify histories and commit fenced manual handoffs. |
| [`workflow-sdk-world-postgres`](world-postgres/) | Admit static SDK runs, schedule durable waits, drive Graphile jobs under a run lease, verify histories and commit manual handoffs. |

## Embedding and Worlds

The [Workflow Core guides](../docs/content/core/index.mdx) cover the
binding protocol, a runnable guest, scheduler integration and conformance.
The [Python SDK](python/) runs the Rust Local World without Node.js. It
can also [verify recorded TypeScript runs](python/README.md#replay-typescript-histories)
without opening a writer or invoking step bodies. An explicit
[handoff](python/README.md#continue-a-typescript-run) can resume an ordinary
hook, run serial inline steps and return the same run to TypeScript or
complete it in Python.

The [Postgres worker](../docs/content/core/postgres-worker.mdx) starts and
executes workflows with serial and parallel inline steps from Rust. The [Postgres handoff](../docs/content/core/postgres.mdx)
uses the same production contract with transactional event and queue writes. The
[Vercel worker](../docs/content/core/vercel.mdx#poll-the-queue-from-python)
shares the delivery driver. It confirms event writes and queue sends separately
before acknowledging the receipt. Neither backend accepts the experimental turn log.

Both support [one-shot hook senders](../docs/content/core/postgres-worker.mdx#send-an-approval-from-python)
without a guest or decryption key. The sender prepares a value once and
retains the original target and encoded bytes for explicit retries.

## Run

Use the repository's Node 24 and `pnpm install` for `cbor-x` and `packages/core`'s
`quickjs-wasi` dependency. Install the Rust `wasm32-unknown-unknown` target.
From the repository root:

```sh
# Rust only
cargo test --locked -p workflow-sdk-core -p workflow-sdk-rs --all-targets
cargo run --locked --profile workflow-bench -p workflow-sdk-rs --example bench

# Build both bindings, verify all traces, then measure
node crates/bench/run.mjs --check
node crates/bench/run.mjs > target/workflow-bench/samples.json
```

The Node runner builds the binaries with Cargo. It prints medians to stderr
and writes raw samples to stdout. The `workflow-bench` profile uses optimization
level 3 rather than the workspace's size-optimized release profile.

The WASM module includes the payload codecs and bridge as well as the
execution engine. On Rust 1.93.1 the benchmark build was 904,084 bytes
(280,833 gzip level 9), compared with 163,380 bytes for the previous
handle-only bridge. The size-optimized build was 711,915 bytes (227,929
gzip level 9). Both measurements exclude the opt-in shadow and simulator
routes. SQLite, compression and encryption remain native features.

```sh
cargo build --locked --release --no-default-features \
  -p workflow-core-bridge --target wasm32-unknown-unknown
```

## Optional hosts and activation boundaries

Add `--python` to include the [asyncio adapter](python/README.md) via both
Wasmtime and PyO3. This requires `uv` and CPython 3.12 or newer. The default
runner does not require Python.

Add `--go` to include the [Go adapter](go/README.md) via wazero and cgo. The
combined run needs Go 1.25+ and a C compiler. There is also a standalone
wazero-only command that runs with `CGO_ENABLED=0`.

```sh
node crates/bench/run.mjs --check --python --go
node crates/bench/run.mjs --go > target/workflow-bench/go-trace.json
BENCH_LOG_SIZES=0,100,1000,10000 BENCH_ITERATIONS=5 \
  node crates/bench/run.mjs --go --history > target/workflow-bench/go-history.json
node crates/bench/run.mjs --python > target/workflow-bench/python-trace.json
BENCH_LOG_SIZES=0,100,1000,10000 BENCH_ITERATIONS=5 \
  node crates/bench/run.mjs --python --history > target/workflow-bench/python-history.json
```

The [activation boundary fixtures](sdk/fixtures/activation-boundaries.json)
resolve `first` and `stop` in the same order at the same timestamp. The
workflow observes whether `stop` is visible after `first` resolves. A
single activation must issue `save(1)`; two activations must issue `save(0)`.
All four languages check every committed record after a restart at every
possible turn boundary. This catches adapters that drain between jobs or
combine adjacent turns with the same timestamp.

The [control fixtures](sdk/fixtures/control.json) use the same restart checks
for hook receipt, delayed retry, exhaustion and run cancellation. The adapters
request a hook followed by a retryable step. Only the Rust core decides when
to dispatch another attempt or end the run.

## Native typed bindings

The [native comparison](bench/README.md#native-python-and-go-transports)
uses the same delivery histories to measure CBOR, typed callbacks and
Go's typed pull interface. The native bindings reuse the Rust activation
loop and payload model without loading a Wasm DLL or QuickJS.

```sh
node crates/bench/native.mjs --check
node crates/bench/native.mjs > target/workflow-bench/native.json
```

## Payloads and encryption

`node crates/bench/payloads.mjs` verifies both directions of the
[storage codec](payload/README.md) against the TypeScript SDK. The
cross-runtime conformance suite also replays structured payloads and checks
that a completed null value is distinct from a suspension.

`node crates/bench/extensions.mjs` checks a registered invoice with a nested
binary attachment across Node, Python, Go and QuickJS with encrypted SQLite
recovery. It measures the shared Rust codec against the TypeScript SDK and
compares JSON and binary transfers on the same Rust build. Use `--check` to skip
timings or `--bench-only` to omit the Python and Go handoff.

`node crates/bench/opaque.mjs` exercises byte buffers and JS-only frames
through the Rust arena, including a retry during backoff.
The [optional hybrid experiment](payload/README.md#cross-run-encryption)
tests public-key writes against Go's independent HPKE implementation.

## Wasm shared-library experiment

The [DLL probe](dylink/README.md) loads the same Rust Wasm provider into
QuickJS-WASI and a plain C reactor. A separate adapter owns the QuickJS ABI
and job queue. Compare ordinary relaying, shared-memory frames, typed
words, opaque handles and borrowed byte views with `node crates/dylink/run.mjs`
after the separate [PIC build](dylink/README.md#build-and-run).
`node crates/bench/extensions.mjs --check --dylink` compares the typed
invoice commit with the isolated bridge on the same encrypted history.

## Production event logs

The [shadow adapter](core/README.md#read-only-production-replay) reads
unannotated SDK events and compares guest decisions with the recorded
history. Run [the parity suite](bench/README.md#production-log-shadow-replay)
against both SDK orchestrators, with Wasm and napi-rs:

```sh
WORKFLOW_TARGET_WORLD=local WORKFLOW_CORE_REPLAY_CHECK=1 \
  pnpm exec vitest run crates/bench/production.test.mjs
```

The [simulator differential](bench/README.md#world-simulator-differential)
also replays the workbench's compiled workflow bundle, withholding each
operation in turn and the final answer. Run `node crates/bench/simulator.mjs`
after building the simulator and SDK workspaces.

For the opt-in CI lanes and the existing Next.js suite against the shipping
SQLite and Postgres Worlds, see [workbench E2E](bench/README.md#workbench-e2e).

Run `node crates/bench/live-simulator.mjs` for [live execution](bench/README.md#rust-driven-simulator).
Rust decides each suspension and completion, plans fenced writes and
selects [step dispatches, redeliveries and timer hops](core/README.md#queue-decisions).
Rust also classifies [run-ahead boundaries](core/README.md#run-ahead-and-repair)
and repairs displaced outcomes. The SDK's Node delivery loop executes
registered steps and the host performs World and queue I/O. An append-only
test World exercises independent and dependent batches separately.
`WORKFLOW_SIM_GUEST=quickjs` runs the same compiled user code in QuickJS.

## End-to-end measurements

Run `node crates/bench/end-to-end.mjs --check` to compare both shipping
orchestrators to the four Rust binding/guest combinations. `--sdk-codec`
switches the experimental variants back to the TypeScript durable codec
for a matched [serialization comparison](bench/end-to-end.md#durable-codec).
Omit `--check`
to collect [full-run latency, throughput, memory and bridge costs](bench/end-to-end.md)
from isolated processes. This uses the same live adapters as the simulator.

## Matched timer deliveries

For a direct comparison against the shipping TypeScript replay engines, run
the [matched delivery benchmark](bench/README.md). It uses a real spec 9 log,
an in-memory World, and the same timer-to-step-entry boundary for all three
replay implementations in each VM. It requires built workspace dependencies.

## Shared SQLite storage

Run `node crates/bench/direct.mjs --check` for [direct delivery](world-local/README.md#direct-native-delivery).
Python uses typed callbacks and Go pulls borrowed activations. A
[retained session](world-local/README.md#incremental-delivery) replays once,
then reads only new events and advances the same guest and Rust engine.
Every turn commits before returning effects. Use `--incremental` to
[compare cold and retained SQLite deliveries](bench/README.md#incremental-sqlite-delivery)
or omit both flags to compare cold delivery with explicit load, replay and commit.

Run `node crates/bench/local.mjs` for the [cross-process handoff](world-local/README.md).
Python starts a run, Go resumes it, and JavaScript finishes it. A second case
uses a receipt written by the TypeScript Local World. The existing CLI inspects
both runs before and after completion. Storage calls stay in each host process.

Run `node crates/bench/local-storage.mjs` for the [SQLite API comparison](bench/README.md#sqlite-storage).

## Long histories and incremental work

```sh
BENCH_LOG_SIZES=0,100,1000,2000,10000 BENCH_ITERATIONS=5 \
  node crates/bench/run.mjs --history > target/workflow-bench/history.json
```

Run `--check` first to create the output directory on a fresh checkout. The
history mode uses a native Rust future and both bindings in each JS guest.
Each case starts with one warm-up, then runs `BENCH_ITERATIONS` samples
(default 5). `BENCH_LOG_SIZES` counts sequential steps (default 0, 100, 1000,
2000). Each resolution returns the previous input plus one. The runner checks
all prefix records and both timer decisions against the expected trace.

| Field | Timed work |
| --- | --- |
| `setupNs` | Construct one guest and engine in a warm process, before the first activation. |
| `prefixNs` | Feed N step results into the retained session and collect N decisions ending in a sleep. Divide by N for the average incremental cost; undefined at zero. |
| `retainedNs` | Deliver the timer to that session and obtain the save decision. |
| `replayNs` | Deliver the same timer with N+1 prior records to a fresh session. Includes sending the history once, replaying it and obtaining the save decision. Excludes setup. |

The existing TypeScript harness provides a separate delivery-level reference.
From `packages/core`, after building its workspace dependencies:

```sh
WORKFLOW_TARGET_WORLD=local WORKFLOW_ENGINE_BENCH=1 BENCH_ITERATIONS=3 \
  BENCH_LOG_SIZES=0,100,1000 BENCH_OUT=../../target/workflow-bench/typescript.json \
  pnpm exec vitest run src/runtime/spec9/engine-latency.bench.runtime.test.ts \
  -t 'resume after a sleep|per-step overhead'
```

Its timer measurement ends at step entry and includes World calls, delivery
setup, and the runtime's recovery path. Compare growth within a harness;
the prototype stops at a decision and cannot establish an SDK speedup.

## Optional cold recovery

Run `node crates/bench/recovery-check.mjs` to compare ordinary `node:vm`
replay and a hand-written resumable guest. Add `--dylink` after the
[DLL build](dylink/README.md#build-and-run) to exercise a QuickJS image
through the same [checkpoint interface](bench/README.md#optional-cold-recovery).
`node crates/bench/recovery-sqlite.mjs` checks five separate Node processes
against the Rust Local World's [verified suffix reads](world-local/README.md#cold-checkpoint-recovery)
and TypeScript snapshot storage.
`node crates/bench/recovery-bench.mjs --dylink` compares [encrypted cold
delivery and checkpoint cost](bench/README.md#encrypted-cold-delivery)
for the Node companion and QuickJS-WASI image. Omit `--dylink` for Node only.

`node crates/bench/policy-check.mjs --dylink` exercises the optional
[Rust capture policy](bench/README.md#adaptive-checkpoint-capture) with
encrypted SQLite and a QuickJS-WASI image. The host selects eligible
providers; the scheduler runs independently of checkpoint timing.

## What the reverse-join fixture tests

The [reference trace](sdk/fixtures/reverse-join.json) starts two lookup steps.
The second resolves first. That turn issues no commands, but still belongs in
the log. The first resolution then unblocks the join, which arms a timer.
After the timer, `save` receives `100 * a + b + logical_time_ms`. Swapping the
results or advancing the clock incorrectly changes the recorded input.

**Retained** keeps the guest and engine for all five turns. **Replay** drops both
at the wait, constructs a fresh pair, and replays the first three committed turns
before delivering the timer. Only newly committed effects reach the host. The
runner checks every record, and the JavaScript cases also replay a deliberately
changed step input that must fail before any new effect escapes.

## Reading the numbers

Each sample measures the **whole workflow**, including session creation and
in-memory step dispatch. The one-second timer advances virtual time instantly.
There is no network, disk, queue, production bundle, or production telemetry.

- Rust reports nanoseconds per workflow averaged over 1,000 runs per sample,
  with five warm-up rounds and 30 measured rounds. The scripted control feeds
  known replies to the engine instead of polling a user future.
- Node measures one workflow per sample, with six warm-up rounds and 30
  measured rounds per configuration. The order of the two bindings alternates.
  Module compilation and loading happen before timing; VM and engine
  instantiation, handle management, VM and control conversions, and replay are included.
- Python uses the same warm-up and sample counts as Node in a separate process.
  Wasmtime and PyO3 run the same asyncio guest; PyO3 also tests direct callbacks.
- Go compares wazero with cgo CBOR, callbacks and pull using the same sample counts.
  Compilation and loading are outside timing; both use the same Go guest.

Compare bindings **within** a VM. The native Rust path has no guest VM or
wire conversion. Its difference from JS is not the cost of a single crossing.
Repeat in fresh processes on the same machine before drawing conclusions.
