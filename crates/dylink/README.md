# Workflow Wasm shared-library experiment

One Rust Wasm provider runs inside two different main modules. Only the
QuickJS adapter imports QuickJS. This is an opt-in experiment in removing
activation boundaries **from the transport**, while preserving their
meaning for deterministic replay.

## What is linked

```text
One QuickJS-WASI instance per run
  quickjs.wasm      owns memory, table, stack, malloc/free and the guest
    quickjs.so      C adapter: JS values, pending jobs, exceptions
          ↕         typed call_indirect via WorkflowApi v1
    workflow.so     Rust decisions and payloads, no QuickJS imports

Alternate main module
  reactor.wasm      plain C caller, owns its own memory/table/heap
          ↕         same API, same workflow.so binary
    workflow.so
```

The [provider](../bridge/src/dylink.rs) exports a versioned table of
function pointers described by [api.h](api.h). Its imports are the main
module's memory, indirect function table, stack pointer, relocation bases,
`malloc`, `calloc`, `realloc`, `free` and a startup-only registration hook.
The [C reactor](reactor.c) and its [loader](provider.mjs) have no QuickJS
dependency. The [QuickJS adapter](quickjs.c) owns every `JSValue` and calls
`JS_ExecutePendingJob` until the queue is empty after each activation.
World access, run keys and external effects stay outside this memory.

This uses [QuickJS-WASI 3.10.0's extension mechanism](https://github.com/vercel-labs/quickjs-wasi/blob/09aa987aa1431b65dc03aaaf0e34ec27f6bbe453/EXTENSIONS.md)
and the experimental [Wasm `dylink.0` convention](https://github.com/WebAssembly/tool-conventions/blob/main/DynamicLinking.md).
The loader relocates each DLL and installs its functions in the main table.
This is ordinary single-threaded Wasm memory imported by multiple instances.
It does not require Wasm threads, `SharedArrayBuffer` or the Component Model.

### Linking siblings

The [stock loader](https://github.com/vercel-labs/quickjs-wasi/blob/09aa987aa1431b65dc03aaaf0e34ec27f6bbe453/src/extensions.ts)
looks up `env` functions on the main module only. It does not automatically
resolve an adapter's imports against an earlier DLL. The [host](host.mjs)
uses the extension descriptor's `wasi` factory for two **private** startup
imports, `workflow_publish_v1` and `workflow_resolve_v1`. These names are
not WASI standard functions. The [publisher](publish.c) hands the API address
to the loader, and the adapter takes it once and checks the version and size.
The C reactor instead binds its own Wasm function directly to the publisher.

Every subsequent adapter/provider call uses the common function table.
No host callback participates in that dispatch. The outer host still sends
one delivery, gets back a commit or error, and performs storage and dispatch.
Modules in the same address space must trust each other. In particular, a
guest runtime cannot protect its heap from a sibling Wasm module. External
`malloc` allocations are not charged to QuickJS's JS heap limit.

### Three ways to call the engine

- **Linked frames:** The adapter borrows the guest `Uint8Array` during a
  synchronous Rust call. The provider returns a newly owned allocation from
  the common heap. QuickJS wraps it in an external ArrayBuffer and releases
  it on collection. The replay loop stays inside Wasm. This removes the host
  relay but still encodes and decodes CBOR between activations.
- **Typed words:** The [signed-word probe](../bridge/src/typed/words.rs)
  decodes the outer delivery once. Rust calls the adapter with a logical
  timestamp, first operation ID and borrowed resolution slice. The adapter
  drains jobs and emits calls into a short-lived reply sink. There are no
  intermediate CBOR or JSON messages. Only the outer commit is encoded.
  This path accepts signed 32-bit values only; operation names and tokens
  still cross as UTF-8 strings.
- **Typed handles:** The [payload adapter](../bridge/src/typed/handles.rs)
  uses the same typed control loop, with an activation-scoped capability in
  each value slot. Rust resolves these handles to immutable `Payload` values
  before calling the engine. Workflow input, delivery and commit use binding
  CBOR at the outer boundary. No CBOR codec runs inside the guest.

The [typed driver](../bridge/src/typed.rs) also serves native Python and Go.
The callback definitions in [api.h](api.h) are shared with cgo; only the
Wasm function table, relocation and allocator depend on dynamic linking.
See the [native measurements](../bench/README.md#native-python-and-go-transports).

### Payload lifetime

An input handle denotes a value in the current activation. The C reactor
can pass it straight back to `emit` without inspecting or copying the
payload. This also works for a foreign `frame` that neither consumer nor
provider can decode. QuickJS uses [values.c](values.c) to project the
portable tree into guest-owned values. `inspect` exposes a scalar or
immutable span and assigns contiguous child IDs for arrays and objects.
Text is length-delimited UTF-8. A missing timer value is distinct from
a resolved null. A mutable JS byte array gets a copy, never a writable
alias into history.

| Value in the callback | Valid use |
| --- | --- |
| `present == 0` | Resolve a timer without a value. Do not inspect or emit ID zero. |
| Input root | Inspect a portable value or forward the ID directly. |
| Array children | Inspect `first + i` for `i < len`. |
| Object fields | Inspect the key at `first + 2*i` and its value at the next ID. |
| Sealed reply root | Pass the ID to `emit` for a step, retrying step or result. |

For a newly created value, the guest first runs its registered reducer at
the call site. The adapter then pushes the reduced tree in postorder and
`seal` validates it using the shared payload rules. Only complete input
and sealed reply roots can be used for steps and results. Descendant IDs
are read-only. IDs are local to the synchronous callback and may repeat
in the next one. The callback cannot retain a scope or borrowed span.
Pending retries hold Rust references, not transient IDs. This avoids
serialized intermediate messages, not the cost of constructing JS objects.

`bytes_view` separately tests a direct read. Rust validates a standalone
Workflow CBOR byte string and returns its offset and length within a
caller-owned frame. QuickJS creates a view of that **same** ArrayBuffer.
The test checks a nonzero offset, aliasing, rejection of truncation and an
earlier output surviving heap growth. This is a mutable borrow, not an
immutable history entry. It does not remove copies into or out of a World.

### Snapshots

Function table indices and Rust heap pointers belong to one VM. The probe
pins the version, main binary, ordered DLL hashes and guest source, and
captures the private entry handles with the heap. Restore reinstantiates
the DLLs at the recorded offsets before restoring memory. Neither startup
hook runs again. The harness forks a snapshot taken during retry backoff
and completes it with two different results. The [handle checks](handles.mjs)
mutate a nested 64 KiB attachment after scheduling the retry, then verify
the receipt and both attempts retain the original bytes. A changed input
must fail cold replay. A mismatched build or transport is rejected.
Use committed history for recovery across different builds.

## Build and run

Use the [normal prerequisites](../README.md#run), `make`, and [WASI SDK
32.0](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-32)
matching QuickJS-WASI 3.10.0. Set `WASI_SDK` to the extracted directory
or place it at `target/workflow-dylink/wasi-sdk`. The build checks the
exact QuickJS-NG header hash. From the repository root:

```sh
rustup toolchain install nightly-2026-02-18 --component rust-src
mkdir -p target/workflow-dylink/include
curl -fsSL https://raw.githubusercontent.com/quickjs-ng/quickjs/d7215b0ad3fc2c562e8317fd9bca058fd4863804/quickjs.h \
  -o target/workflow-dylink/include/quickjs.h
make -f crates/dylink/Makefile
node crates/dylink/run.mjs --check
BENCH_ITERATIONS=30 node crates/dylink/run.mjs --bench-only
# With built SDK packages and the Python and Go prerequisites:
node crates/bench/extensions.mjs --check --dylink
```

Alternatively set `QUICKJS_NG` to the `quickjs-ng` submodule of a matching
checkout. Only the experiment needs nightly: it rebuilds Rust std with
position-independent code and panic abort, using LLVM 22.1.0 and WASI SDK
32's linker. The [Makefile](Makefile) isolates artifacts in
`target/workflow-dylink`. The normal bridge still builds with stable Rust.
Local stripped binaries were 859,887 bytes for `workflow.so` and 7,495
bytes for `quickjs.so` (273,152 and 3,143 bytes gzipped).

The last command exercises a separate, encrypted SQLite handoff. JS
starts the run, Python revives the invoice, Go forwards it without a
registration and QuickJS restores from history. The runner compares the
typed commit to the isolated binding before persisting the typed result.

## Measurements

Apple M3 Max, Node 24.24.0. Median of three fresh process medians, three
warm-ups and 30 measured rounds per workload per process. Cases rotate.
Setup includes instantiation and guest installation with compiled code
cached. Replay starts after setup with a committed prefix and stops at the
next decision. The [runner](run.mjs) checks each record outside timing.
There is no SQL, network, actual sleep or step execution here.

| QuickJS replay path | 0 prior steps | 100 | 1,000 | Host bytes at 1,000 |
| --- | ---: | ---: | ---: | ---: |
| Standalone Rust, JSON | 0.11 ms | 1.46 ms | 11.48 ms | 452,257 |
| Standalone Rust, CBOR | 0.15 ms | 4.03 ms | 37.68 ms | 315,421 |
| C reactor + Rust DLL, CBOR | 0.14 ms | 4.02 ms | 37.81 ms | 315,421 |
| QuickJS + Rust DLL, CBOR | 0.13 ms | 3.72 ms | 35.91 ms | 92,815 |
| QuickJS + Rust DLL, typed words | 0.06 ms | 0.79 ms | 6.93 ms | 92,815 |
| QuickJS + Rust DLL, typed handles | 0.06 ms | 0.81 ms | 7.21 ms | 92,815 |

Host bytes count both directions of each host/module exchange, including
the outer delivery and commit. The separate modules pay for both legs of
each relayed frame. Setup at 1,000 steps was 0.43 ms for JSON, 0.88 ms for
standalone CBOR, 0.93 ms for the reactor, 1.03 ms for linked CBOR, 0.59 ms
for typed words and 0.69 ms for typed handles. The reactor and linked CBOR cases use identical
Rust DLL bytes; this is the closest comparison for co-location alone.
Typed handles and linked CBOR use the same engine payload type, outer
messages and Rust DLL. They differ in the inner guest transport.

### Structured replay

The [invoice](../bench/invoice.mjs) uses a class with a private field and
128 line items. Both cases replay a recorded step, consume its live result
and return a new invoice. JSON represents the optional file as base64.
Initial input transfer and class revival belong to setup. Host bytes count
the delivery and commit, excluding setup and internal shared-memory calls.

| Input | QuickJS path | Setup | Replay | Host bytes |
| --- | --- | ---: | ---: | ---: |
| Invoice | Standalone JSON | 0.79 ms | 2.29 ms | 84,025 |
| Invoice | Standalone CBOR | 2.29 ms | 5.57 ms | 70,363 |
| Invoice | Linked CBOR | 2.34 ms | 5.55 ms | 28,119 |
| Invoice | Typed handles | 0.93 ms | 1.81 ms | 28,119 |
| Invoice + 64 KiB | Standalone JSON | 1.29 ms | 4.95 ms | 958,575 |
| Invoice + 64 KiB | Standalone CBOR | 2.34 ms | 5.80 ms | 726,083 |
| Invoice + 64 KiB | Linked CBOR | 2.37 ms | 5.84 ms | 290,407 |
| Invoice + 64 KiB | Typed handles | 0.95 ms | 1.97 ms | 290,407 |

For a structured hook → step replay with a nested 64 KiB field, host
traffic fell from 395,134 to 131,781 bytes. Standalone, reactor and linked
CBOR took 416, 406 and 437 µs. QuickJS with handles took 184 µs. The C
reactor forwarding roots without projecting values took 76 µs; it runs
no JS workflow, so this is a separate lower-bound control.

A separate 100-read loop over a resident 64 KiB byte string took 12.26 µs
per read via the copying host relay and 0.40 µs via the borrowed view. It
observes only the length and first and last bytes.

## Decision

Keep the engine independent of guest runtimes. A native
[rquickjs](https://docs.rs/rquickjs/0.15.0/rquickjs/) consumer could own
its own `Runtime`, `Context`, value conversions and job scheduling, but
would tie that consumer to a particular native JS implementation. The DLL
path keeps the existing snapshotable VM and supports a non-JS consumer
with the same provider. Typed handles generalize the word path without
requiring new application serializers. Shared memory alone does not justify
adopting the experimental linker or replacing the isolated bridge.
