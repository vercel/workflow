# SQLite Local World experiment

`workflow-sdk-world-local` persists the [experimental core's](../core/README.md)
turns in the same `world.db` schema that the TypeScript Local World and CLI
read. Node, Python and Go open the native Rust library in process and keep
one SQLite connection per handle. The execution engine can still run in
WASM. It has no access to the database or filesystem.

## Read-only SDK histories

With the `sdk` feature, [`sdk::open`](src/sdk.rs) reads a shipping
TypeScript `world.db` through an independent read-only connection. Pass
the data directory, run ID, optional inclusive event slot and optional
32-byte run key. The reader selects only that physical prefix in one
transaction. It rejects tagged or turn-protocol runs, unsupported events
and payloads that need JS revivers. It never creates a database or runs
migrations.

Drive the returned engine with the guest registered for `workflow_name`
and the original positional `arguments`. For a full audit, check that
the verified report agrees with `expected_status`. Proposals describe
the guest at the selected boundary and are never dispatchable commits.
See the [Python reader](../python/examples/replay.py).

## SDK handoff

[`sdk::handoff::deliver`](src/sdk/handoff.rs) uses the [native World contract](../world/) to drive one live action on an
existing, untagged, running SDK history. Stop the original worker first.
Supply the physical `expected_seq`, optional hook receipt and optional run
key. Implement `Host` to initialize a workflow, drain each activation and
execute a claimed step with its SDK correlation ID and positional arguments.
Only `execute` may perform step side effects. See the [Python example](../python/examples/handoff.py).

The writer opens the current schema without migrating it. Each event
transaction checks both `seq_in_band` and `seq` under the SQLite write lock.
It updates the event, cursors and materialized entities together. An external
receipt advances only `seq` and claims `(run_id, resume_id)` with the payload
digest. An inline claim and its result commit separately, each advancing both
cursors. The guest and step body run outside transactions. Reload after every
action, including an error that may have left a committed claim.

The supported decisions are one existing ordinary hook, one new serial
inline step and terminal success or [application failure](../world/README.md#application-failures).
The adapter refuses active step ownership, retained tokens, child runs,
retention policies and locks. It leaves retries after an interrupted claim
to the original SDK's Local World startup recovery. The turn APIs below
use a separate log protocol.

## In-process bindings

The `local` feature of `workflow-core-bridge` adds the World to a native
binding. It is optional and does not link SQLite into the WASM engine.

| Host | Binding | Connection lifetime |
| --- | --- | --- |
| Node | [napi-rs](../bench/bridge.mjs) | `await open(dir)`, then `await world.request(command)`. Call `world.close()` in `finally`. Opening and requests run on libuv workers; accepted calls keep the connection alive through completion. |
| Python | [PyO3](../python/local.py) | `with LocalWorld(module, directory) as world:`. `world.request(op, **fields)` releases the GIL during the native call. |
| Go | [cgo](../go/local_native.go) | Build with `-tags local` and defer `Close()`. Each call copies the response before the next call can reuse its buffer. |

Use the [build helpers](../bench/bridge.mjs) to select `local` for the
required host. Bindings send a `W` byte, version byte `1`, then one CBOR
request. The response is one CBOR item. The same typed commands also
accept the original JSON transport. A handle serializes database access,
not the workflow itself.
Await dependent writes in order; independent handles coordinate through
SQLite and the log cursor.

`work` takes a `run_id` and returns `workflow_name`, `status`, `seq`,
`now_ms`, pending effects, unconsumed receipt IDs in arrival order and the
terminal result or failure. Rust reconstructs the snapshot but sends
neither the workflow input nor the replay log to the worker. Select hook
receipts by ID and submit the observed `seq` as `expected_seq`. This is a
read, not an exclusive claim on step execution.

## Direct native delivery

`LocalWorld::prepare` reads one snapshot and moves its history into a
typed engine input. It returns the stored argument and a single-use
`Fence` containing the run ID and the snapshot's full sequence. The read
transaction ends before the guest runs. `Fence::commit` writes the record
through the same optimistic transaction as `LocalWorld::commit`.

The direct adapters are [Python callbacks](../python/direct.py) and
[Go pull](../go/direct.go) (`-tags native,local`). Their shared request
contains `run_id`, `workflow_name`, optional `expected_seq` and `jobs` for
one live turn. Supply no jobs to start a pending run. A `{"receipt": 0}`
job selects a previously persisted hook by operation ID. The host selects
the group and order; Rust rejects duplicate, missing and caller-supplied
hook values. Step completions, timers, retries and cancellation use the
normal job representation. The snapshot supplies the logical time.

```python
async def archive(cx, token):
    invoice = await cx.hook(token)
    return await cx.step("store", invoice)

run = world.request("start", workflow_name="archive", input="document")
world.deliver(**run, workflow_name="archive", workflow=archive)
receipt = world.request("resume", **run, token="document",
                        resume_id="review-1", value={"amount": 42})
decision = world.deliver(**run, workflow_name="archive", workflow=archive,
                         expected_seq=receipt["seq"], jobs=[{"receipt": 0}])
```

The response contains `cursor`, `effects`, `result`, and `terminal` when
applicable. Rust keeps the replay prefix and live record in process; the
language receives the argument, required resolutions and committed outcome.
Dispatch only returned effects. Discard a conflicting delivery and reload.
The optional caller position checks for stale scheduling before replay;
the full sequence is always checked again at commit. A concurrent receipt
invalidates the decision even if `seq_in_band` is unchanged. Guest failure,
replay divergence or an abandoned pull does not write a decision.

```sh
node crates/bench/direct.mjs --check
go test -C crates/go -race -tags native,local ./...
```

The [direct check](../bench/direct.mjs) starts a run in Python, uses Go to
persist an invoice receipt and forward its opaque root into a step, then
reopens the encrypted run in Python and revives the invoice class during
replay. It verifies the 64 KiB attachment, both cursors and final history.
The [paired benchmark](../bench/README.md#direct-sqlite-delivery) measures
the remaining cost of a cold read, replay and write.

## Incremental delivery

Keep one session per live run to avoid repeatedly reading and replaying its
prefix. The first delivery starts a pending run or replays a running one.
Each subsequent delivery supplies only one new turn. For example, using
the `archive` workflow above:

```python
run = world.request("start", workflow_name="archive", input="invoice")
with world.session(**run, workflow_name="archive", workflow=archive) as session:
    session.deliver()
    receipt = world.request("resume", **run, token="invoice",
                            resume_id="invoice-1", value={"amount": 42})
    saved = session.deliver(expected_seq=receipt["seq"], jobs=[{"receipt": 0}])
    step = saved["effects"][0]["Step"]
    done = session.deliver(jobs=[{"Step": {"id": step["id"], "value": 42}}])
```

Go uses `s := world.Session(program, opaque)` and `s.Deliver(request)`;
defer `s.Close()`. In Rust, keep the `Retained` returned by
`Fence::commit_retained` alongside the same SDK session. Consume it with
`state.prepare(&mut world, delivery)` to obtain the next engine input and
single-use fence. A successful nonterminal commit returns a new continuation.

The World compares the run identity, deployment, codec generation, exact
authenticated input envelope and in-band cursor. It reads `seq > last_seq`
in order in the same transaction. Only external hook receipts can extend
that prefix. Unselected receipts stay available across turns, including
turns with no new effects. A fence binds the chosen values, order and clock
to the decision. The full sequence check still runs under the write lock.

The guest and engine are process-local. Keep the same workflow build,
extension mappings and connection throughout a session. Close it for
eviction or a code change. A competing decision, changed codec, invalid
turn, guest exception or failed commit invalidates the pair. Recover by
opening a fresh session and selecting work from the latest durable state.
Process restarts use the same cold path. Completion, failure and cancellation
release the session. The host controls how many suspended guests to keep.

Run `node crates/bench/direct.mjs --incremental` for the
[matched measurement](../bench/README.md#incremental-sqlite-delivery).

## Cold checkpoint recovery

For a guest that can checkpoint, use `commit_checkpoint` instead of `commit`
at a blocked turn. The transaction adds `coreCheckpoint` to the last event
and returns that exact position. Save it with the matching guest and engine
bytes **after** the commit succeeds. Use ordinary `commit` for terminal
decisions or whenever the host skips capture. A failed cache write can leave
an older checkpoint usable.

`load_after` verifies the position by `(run_id, seq)` and reads the contiguous
suffix in one SQLite transaction. The marker includes both sequences, the
number of complete decisions and a fresh opaque token. Two forks can reach
identical counts with different decisions, so counts alone cannot verify a
prefix. The marker relies on the append-only log: it identifies the original
commit and does not detect arbitrary in-place edits to older rows.

The response contains only later turns, the current clock and cursors,
the total turn count, workflow name and unselected receipts. A step completion
records whether it resolved a retry and which attempt succeeded. Open hooks
and receipts crossing the boundary use indexed lookups by run and correlation.
The World authenticates the original workflow argument on each cold read.
Use `load` for full work discovery.

Pass the **saved** turn count as `Input::Resume.after` and the returned
history as its suffix. Use the **current** full sequence as the next write
fence. Discard an incompatible checkpoint and replay from `load` before
attempting a write. The [process restart check](../bench/recovery-sqlite.mjs)
uses the TypeScript World's optional snapshot store. The marker itself
contains no VM state and needs no schema migration. Older experimental
runs initialize their decision count from the log on the first checkpoint
write. See the [paired journal reads](../bench/README.md#sqlite-recovery-reads).

## Encrypted checkpoint cache

With a keyed native handle, `save_checkpoint` stores a single encrypted
envelope in the existing `snapshots` table. The [host codec](../payload/README.md#checkpoint-protection)
compresses and encrypts outside the write transaction. The write then
verifies the run key, checkpoint marker and in-band sequence. A newer
receipt may extend the suffix. A newer decision or terminal run rejects a
late save. The header is readable by the TypeScript World's
`experimental_snapshots` API and authenticated together with the run ID.

`load_checkpoint` returns opaque bytes, their authenticated position and
a generation identifying this exact envelope. The controller checks the
guest build, format and embedded cursor before restoring. `load_after`
still verifies the durable marker. A bad cache entry can be replaced after
full replay. `evict_checkpoint` removes only the generation the reader
rejected, so a delayed eviction cannot delete a replacement. Terminal
decisions remove the cache in the same transaction as the log write.

The [restart check](../bench/recovery-sqlite.mjs) transfers keys through
worker stdin and configures the native World in each fresh process. The
TypeScript host rewrites one envelope unchanged, then in a separate run
alters only its event count. The altered header forces replay and recapture.
The [paired benchmark](../bench/README.md#encrypted-cold-delivery)
includes encrypted storage, guest startup and a fenced commit.

## Cross-process check

Use the [benchmark prerequisites](../README.md#run), `uv`, CPython 3.12+ and
Go 1.25+ with cgo and a C compiler. Build the TypeScript workspace dependencies, including `@workflow/core`,
`@workflow/world-local` and the CLI. From the repository root:

```sh
cargo test --locked -p workflow-sdk-world-local
node crates/bench/local.mjs
```

The [handoff check](../bench/local.mjs) uses fresh temporary directories and
deletes them on exit. It exercises both Rust-first and TypeScript-first database
initialization.

1. [Python](../python/local.py) starts an approval workflow with input `37`,
   commits a one-shot hook, and exits. The CLI reads the running state and
   decodes the input.
2. [Go](../go/local.go) resumes the hook with `5`, restores the workflow from
   history, commits the resulting `save(42)` step and exits. In the second case,
   the TypeScript Local World writes `hook_received` directly and a JS guest
   handles the receipt.
3. A fresh JS session loads the pending step, executes its body, and replays
   the prefix to completion. The CLI reads `42`. The check validates the
   TypeScript run, hook, step and event schemas, all eight event slots, the
   seven in-band positions, and a lost-acknowledgment retry after completion.

The three workflow definitions are equivalent programs registered explicitly
by the harness. SQLite does not translate user code between languages.

## Storage benchmark

Run `node crates/bench/local-storage.mjs` from the repository root to
compare the Node native binding with the existing TypeScript Local World.
See [method and measurements](../bench/README.md#sqlite-storage).

## Storage contract

`build.rs` extracts the existing static SQL migrations from
[`schema.ts`](../../packages/world-local/src/db/schema.ts). A schema change
requires a compatibility review at build time. The adapter refuses newer
schemas and refuses to create a database over legacy JSON directories. Use a
dedicated data directory: the experiment writes untagged runs, and a regular
TypeScript application would otherwise try to recover them with its own
workflow registry. Use `recoverActiveRuns: false` when opening a TypeScript
World for inspection or receipt delivery.

The SQLite event log is the only replay history. Each decision marks its
first event with `coreTurn`, including decisions that only consume a result.
An attempt carries `coreRetry` and a failure carries `coreRetryable`. Payloads
use the SDK's tagged dates, binary envelopes and `devl` encoding. The run's
deployment and `executionContext.workflowCore` identify the adapter; Rust
does not adopt unrelated runs.

Each write uses `BEGIN IMMEDIATE`. The host supplies the `seq` it loaded
when committing a decision. A concurrent write, including a hook receipt,
invalidates that decision. Reload and replay before dispatching any effects.
`seq_in_band` excludes external hook receipts and cancellation. The token
claim, hook row, event append, step/wait projections and run cursor change
atomically. Repeating the same `(run_id, resume_id)` with the same token and
payload returns the original slot even after disposal.

## Request interface

All three bindings use the same operations as Rust's `LocalWorld`. For
one-off debugging, `workflow-sdk-world-local <data-directory>` also accepts
one request on stdin and prints its result on stdout. It exits nonzero on
rejection.

| `op` | Fields | Result |
| --- | --- | --- |
| `configure` | `compression` (`none`, `gzip`, `zstd`), optional `key` (32 bytes as an array), `format` (`devl` or `cbor`) or `opaque` (four-character inner format) | Set in-memory codec options on a persistent handle; returns `encrypted` |
| `start` | `workflow_name`, `input` | New `run_id` and a durable pending run |
| `active_runs` | — | IDs of this adapter's pending and running runs |
| `load` | `run_id` | Run state, cursors, logical clock, replay history, pending effects and unconsumed hook receipts |
| `commit` | `run_id`, `expected_seq`, `record` | Both new cursors after persisting the engine's commit |
| `commit_checkpoint` | `run_id`, `expected_seq`, `record` | Persist a blocked turn and return `{seq, seq_in_band, turns, token}` |
| `load_after` | `run_id`, `after` (the saved position) | Verified replay suffix, current cursors, clock, total turns, workflow name and receipts |
| `save_checkpoint` | `run_id`, `position`, `value` (bytes) | Store a protected optional checkpoint and return `stored_bytes` |
| `load_checkpoint` | `run_id` | `null` on miss or `{generation, position, value}` after authentication |
| `evict_checkpoint` | `run_id`, `generation` | `{evicted}` for a conditional deletion |
| `resume` | `run_id`, `token`, `resume_id`, `value` | Slot of the durable receipt |

The prototype supports [portable inputs, results and hook payloads](../payload/README.md).
The default is uncompressed plaintext. Configure a dedicated handle with the
same run key on each open for protected data. Encryption covers serialized
payloads, not indexed metadata or hook tokens. The CLI's one-request mode
does not retain settings across invocations.

`format` defaults to `devl` for existing logs. With `format: "cbor"`, the
Rust codec serializes each value, including versioned extensions, before
compression and encryption. The run pins `executionContext.payloadFormat`
on creation. A reader with a different format fails before writing.

For adapter-owned serialization, configure the same `opaque` marker on
every open. `executionContext.opaqueFormat` distinguishes complete frames
from portable data even when both use `devl`. The World preserves the
inner bytes across storage, retries and recovery. Both nested buffers and
opaque frames cross the binary binding as byte strings. The legacy JSON
transport and tagged SQLite documents still require base64. The execution
bridge uses transient handles, which never appear in SQLite.

Hosts drive recovery and dispatch pending work explicitly. There is no
background queue service, legacy importer or stream support in this adapter.
