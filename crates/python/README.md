# Python SDK for Workflow Core

The experimental `workflow-sdk` wheel bundles the native PyO3 bridge
and Rust SQLite, Postgres and hosted API adapters. It uses CPython 3.12+ and `cbor2`. Build it from
the repository root with Rust, a C compiler and `uv`:

```sh
uv build --wheel --python 3.12 --out-dir target/python-wheels crates/python
uv run --no-project --isolated --with target/python-wheels/*.whl python -I crates/python/examples/approval.py
uv run --no-project --isolated --with target/python-wheels/*.whl python -I crates/python/examples/approval.py YOUR_RUN_ID
```

The first process prints the quote's idempotency key and the blocked run
ID. The second persists approval and completes with `42` without running
the quote body again. Both use `.workflow-data/python-approval/world.db` relative to the current
directory. The [Python guide](../../docs/content/core/python.mdx) explains
the API. The experimental turn log is separate from production histories.

`WorkflowApp` registers named workflows and steps. `app.local(directory)`
opens a client. A different host can supply the `World` and
`DeliverySession` protocols to `Client(app, world)`. Run one worker at
a time per run. The worker is synchronous, processes ready work serially,
and returns when the run blocks. The caller schedules the next wake.
Step bodies must handle repeat delivery using `step_id()`.

```sh
uv run --no-project --isolated --with target/python-wheels/*.whl \
  python -I -m unittest discover -s crates/python/tests -v
```

## Replay TypeScript histories

`app.replay(directory, run_id, through=None, key=None)` reads an existing
untagged TypeScript Local World run. Register the exact SDK workflow and
step names with matching positional arguments. The wheel opens SQLite in
read-only mode and returns a `ReplayReport` without running step bodies.
`through` is an inclusive physical slot. `has_output` distinguishes a
computed `None` from a blocked guest. `proposed` and `pending` are
observations, not work to dispatch.

From a checkout with dependencies installed, record a fresh sample using
the shipping SDK and then run the installed wheel in a separate process:

```sh
pnpm exec turbo run build --filter=workflow --filter=@workflow/world-sim
WORKFLOW_VM=node WORKFLOW_SPEC_VERSION=9 \
  node crates/bench/record-typescript.mjs target/sdk-recording
uv run --no-project --isolated --with target/python-wheels/*.whl \
  python -I crates/python/examples/replay.py target/sdk-recording
```

The [replay guide](../../docs/content/core/python-replay.mdx) covers the
supported subset. The [differential](check_replay.py) verifies every
physical cut, including the one before the recorded final result. Pass
`--encrypted` to both the recorder and the example to use the public test
key. Use a separate directory for each recording.

## Vercel World

Use `VercelWorld(project_id=..., team_id=..., environment=..., token=...)`
for Vercel World runs. `world.get_run(run_id)` returns a `RunInfo` without
payloads. `app.replay(world, run_id, through=None, key=None)` verifies a
pinned event prefix. The client can resolve an encrypted run's key from
the API. Project-only clients are read-only.

Add `deployment_id=` for `app.start(world, workflow, *args)` and manual
`continue_run` with the other worker paused. A deployed workflow name can
replace a registered callable for `start`. The Vercel API resolves the run
key. A `VercelWriteError` carries the original `run_id`, `operation`, `code`
and optional HTTP `status`. If admission or queue submission loses its reply,
inspect that ID and call `world.wake_pending(run_id)` for a pending run.

For polling, match the deployment, region, namespace and consumer group of
the queue. `app.work_once(world)` returns `None` when idle or a `JobResult`
for one delivery. Rust renews the receipt while Python runs. A lost lease
stops new writes. Use `step_id()` to deduplicate external effects if a body
runs again. Parallel step groups, ordinary hooks, sleeps and step retries
use the same Python API as the Postgres worker. See the
[Vercel worker example](../../docs/content/core/vercel.mdx#poll-the-queue-from-python).

The Rust Core planner chooses when `work_once` may activate the workflow
while `run_started` is in flight. Set `turbo=False` on `VercelWorld` to
await that write first. Step bodies still wait for their claims by default.
Only for a replay-safe step, pass `run_ahead=("registered-step-name", 10)`
to permit bounded batching. That body can run twice or have its result
discarded if confirmation fails.

## Continue a TypeScript run

After building the wheel and the workspace packages above, run the three
processes in order, using a new directory:

```sh
node crates/bench/handoff.mjs start target/sdk-handoff
uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl \
  python -I crates/python/examples/handoff.py target/sdk-handoff
node crates/bench/handoff.mjs finish target/sdk-handoff
```

`app.continue_run(directory, run_id, expected_seq=report.seq, ...)` opens a
live delivery against the production event log. Pass a `HookReceipt` for an
existing one-shot hook, or omit it when the sender already committed the
receipt. `max_steps=1` hands control back after the next serial step result.
Without a limit Python can complete the workflow. For encrypted runs, supply
`key=` on both calls. The wheel enables the `handoff` bridge feature separately
from read-only `shadow` replay.

Run only one worker on the directory. Python sets `step_id()` to the SDK
step correlation ID. If execution stops after the claim, restart the original
TypeScript worker for recovery. The [handoff guide](../../docs/content/core/python-handoff.mdx)
covers supported decisions and failure handling.

## Postgres jobs and histories

After applying the shipping Postgres migrations, use `app.start(world,
workflow, *args)` and `app.work_once(world)` to produce and consume SDK
jobs. The worker returns `None` when idle and a `JobResult` for an
acknowledged message. It supports inline step groups, durable sleeps and ordinary one-shot
hooks. A step can run again after an interrupted claim, with the same
`step_id()`. The [worker guide](../../docs/content/core/postgres-worker.mdx)
explains delivery limits, queue scope and key resolution.

Use `await asyncio.gather(...)` to join independent step calls.
`app.work_once(world, max_concurrency=8, max_steps=32)` bounds each
group separately from the delivery's total body count. Each parallel
body runs in a separate thread with its own context and, for async
functions, its own event loop. Use `max_concurrency=1` for serial access.
Results commit in completion order, while `step_ids` and the values
returned by `gather` follow dispatch and input order respectively.

You can [join ordinary hooks with steps](../../docs/content/core/postgres-worker.mdx#join-steps-and-approvals)
on both native queues. Use distinct tokens. `job.pending_hooks` lists
unresolved tokens in workflow order at the last observed cursor.
`job.waiting_for` is the first token when the status is `waiting`.
Either TypeScript `resumeHook` or a Python sender can resolve a hook
during a sibling body. Match the sender's namespace to the worker's.

For a [Python sender](../../docs/content/core/postgres-worker.mdx#send-an-approval-from-python),
use `approval = app.prepare_resume(world, token, value)` outside workflow
code. Check `approval.run_id`, then call `approval.send()` to get the
committed event ID. The sender needs no workflow registration or run key.
After an uncertain response, retry on the same `PreparedResume` so Rust
reuses the original target, resume ID and encoded bytes. The handle is
in memory only. On Vercel, a confirmed receipt followed by a failed queue
send retries only the wake.

On both Postgres and Vercel, `app.work_once` also consumes steps that
TypeScript queued on the first attempt. Register matching workflows,
steps and retry policies. `dispatched` means the workflow is waiting for
step messages. `stepped` means one of those messages settled a step and
queued a workflow wake. See the [delivery contract](../../docs/content/core/postgres-worker.mdx#consume-a-step-from-typescript).

In queued SDK jobs, `@app.step("send", retries=2, delay_ms=1000)` allows
two additional attempts when a body raises `RetryableError`. Inspect
`step_attempt()` for the one-based attempt and `step_id()` for the stable
key. Continue taking jobs after `retrying` (a scheduled attempt) and
`stepped` (a settled retry and a queued workflow wake). See the
[retry example](../../docs/content/core/postgres-worker.mdx#retry-a-step).

In SDK jobs and manual handoffs, raise `FatalError` in a step to reject
its awaitable immediately. Other step exceptions abort delivery. If the
workflow coroutine raises, the worker returns `status="failed"` and a
`WorkflowError` in `error`. Replay compares the name, message and explicit
causes. See the [failure example](../../docs/content/core/postgres-worker.mdx#handle-a-failed-step).

Use `asyncio.gather` to [join steps and sleeps](../../docs/content/core/postgres-worker.mdx#join-steps-and-sleeps)
on either native queue. All sleep deadlines commit before the first body.
Only step bodies count towards the delivery and concurrency limits. When
timers and retries are both pending, `wake_at_ms` reports the earliest
known deadline.

`await sleep(ms)` parks the workflow and returns a `sleeping` job result
to the worker. Long sleeps may return `forwarded` on intermediate messages.
Both report the final `wake_at_ms` in Unix milliseconds. Continue taking
other jobs while Graphile holds the timer.

Pass `PostgresWorld(url, job_prefix="workflow_", deployment_id=None, namespace=None)`
instead of a directory to `app.replay()` or `app.continue_run()`. Each call
opens a native connection scoped to the original deployment and reuses it
across actions. Use a current, migrated Postgres World, stop its workers
before handing off, then restart them to deliver any remaining work. The
wheel uses native TLS and requires no Python database driver. See the
[Postgres example](../../docs/content/core/postgres.mdx).

## Low-level embedding

The [adapter](workflow_sdk/runtime.py) runs a Python coroutine on an isolated asyncio
loop. The [runner](bench.py) loads the same WASM artifact as Node with Wasmtime,
or calls Rust through a native PyO3 module. Both accept CBOR deliveries and
return CBOR commits. A binary field arrives as `bytes`. Rust owns the payload
handles, retains pending retry inputs, validates history, correlates
operations, computes timer deadlines, and distinguishes replay from new work.

```python
async def reverse_join(cx):
    a, b = await asyncio.gather(cx.step("lookup", 1), cx.step("lookup", 2))
    await cx.sleep(1000)
    return await cx.step("save", a * 100 + b + cx.now_ms)
```

`Session.deliver(history, turn)` is synchronous. Call it on a thread without
another running event loop. Each activation sets the clock and resolves all
jobs before running callbacks. The loop drains its ready queue, including
callbacks scheduled by other callbacks, then returns a reply without polling
for I/O. `asyncio.sleep(0)` yields within a turn; use `cx.sleep(ms)` for
durable waits. Closing a suspended session cancels its Python tasks locally.

`Extensions.register(name, version, cls, reduce, revive)` maps a Python class
to portable data. [The invoice example](extensions.py) uses the same registry
with `Session` and `PayloadCodec`. The Rust codec owns durable CBOR and
devalue framing. A missing reader for a type or version produces an opaque
`workflow_sdk.UnknownExtension` with `.type` and `.version`. Pass the object
itself to a step or return it to preserve its contents for a later reader.

## Native typed calls

Pass `Typed(module.Session)` as the session factory to use the [PyO3
callbacks](../bridge/src/python/callbacks.rs). Rust passes the first operation
ID, clock and job pairs directly into the existing asyncio scheduler. Python
returns calls, a completion flag and a result. The flag distinguishes a final
`None` from suspension. Guest exceptions keep their Python exception type.

`Typed(module.Session, opaque=True)` is an explicit forwarding mode. Each
incoming value is a token for the full root, including frames the Python
adapter cannot interpret. A token can be passed to a step or returned within
that activation. It holds no foreign data pointer. A token used after the
next activation raises `ValueError`. The [native benchmark](../bench/README.md#native-python-and-go-transports)
measures both modes separately.

This prototype uses the [portable value contract](../payload/README.md)
and trusted workflow code. It uses CPython's
internal ready queue and handle API. The conformance command exercises both
the grouped and split schedules, every restart point in the reverse join,
a changed argument, and a premature timer. It has been run on CPython
3.12–3.15.

## Run

`LocalWorld.deliver(run_id, workflow_name, workflow, jobs=...)` uses the
native typed driver with a fresh asyncio guest. The workflow receives
`(context, stored_argument)`. The Rust library owns the snapshot and
commit, releasing the GIL during SQLite access. See [direct delivery](../world-local/README.md#direct-native-delivery).

For [incremental delivery](../world-local/README.md#incremental-delivery),
use `with world.session(run_id, workflow_name, workflow) as session:` and
call `session.deliver(jobs=...)` once per turn. The coroutine, futures,
extension registry and Rust engine live across commits. Closing the session
discards the guest locally. A terminal result or failed delivery closes it
automatically; create a new session to recover a still-active run.

For both bindings and the JS and Rust controls, use the [combined runner](../README.md#optional-hosts-and-activation-boundaries).
For a WASM-only run without Node, from the repository root:

```sh
rustup target add wasm32-unknown-unknown
cargo build --locked --profile workflow-bench -p workflow-core-bridge --target wasm32-unknown-unknown
uv run --no-project --script crates/python/bench.py \
  target/wasm32-unknown-unknown/workflow-bench/workflow_core_bridge.wasm --check
```

Omit `--check` to emit JSON timings, or add `--history` for sequential
prefixes. The script pins Wasmtime and `cbor2`. The combined runner builds PyO3 with the
`python` Cargo feature in a separate target directory, then passes its library
path via `--native`. No wheel installation is required.

## Local measurements (earlier JSON bridge)

Median of three fresh process medians on Apple M3 Max, CPython 3.15.2,
Wasmtime 51.0.0, PyO3 0.30.1 and Rust 1.93.1. The order of the two bindings
alternates. Each short case has six warm-up rounds and 30 measured rounds;
each prefix length has one warm-up and five measured rounds.

| Workload | Wasmtime | PyO3 |
| --- | ---: | ---: |
| Five-turn workflow, retained | 483 µs | 74 µs |
| Five-turn workflow, restart at timer | 717 µs | 118 µs |
| Replay after 100 steps | 3.95 ms | 0.82 ms |
| Replay after 1,000 steps | 36.16 ms | 6.50 ms |
| Replay after 10,000 steps | 356.53 ms | 66.11 ms |

The short workflow includes guest and session creation. Replay starts with
an already instantiated session and ends at the save decision. Both exclude
module loading, compilation, storage, and network I/O. Wasmtime uses separate
reserve, advance, and output calls plus linear-memory transfers. PyO3 exchanges
bytes in a single call. The comparison measures those two implementations,
not the cost of WebAssembly in isolation.
