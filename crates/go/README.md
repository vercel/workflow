# Go execution experiment

One Go workflow runs against the shared WASM binary through wazero or calls
the same Rust bridge through cgo. The pull drivers use `iter.Pull` to resume a
single Go function at an `Await` boundary. Issuing two steps before awaiting
either allows both to be outstanding. The adapter resolves every future in
an activation before resuming the function.

```go
func reverseJoin(w *Workflow) any {
    a, b := w.Step("lookup", 1), w.Step("lookup", 2)
    value := a.Integer()*100 + b.Integer()
    w.Sleep(1000)
    return w.Step("save", value+int32(w.NowMS)).Await()
}
```

`Await` returns a [portable value](../payload/README.md). `Integer` is the
checked `int32` convenience method used by the arithmetic fixture.
The adapter uses `fxamacker/cbor` for binding messages, including Local World
requests. Byte strings stay `[]byte` even inside objects. Rust owns snapshots
and retains pending retry inputs. [PayloadCodec](payload.go) uses the shared
Rust codec for durable frames. Portable extension values arrive as
`*UnknownExtension`. `Type()` and `Version()` identify the schema; pass the
object itself to preserve the original value. `-forward` relays an invoice
from a hook to a step and checks each binding produces the original frame.
The guest sees a logical clock and resolved values. Rust checks recorded
decisions and handles retry wakes and cancellation. The host owns the log,
timer delivery and step bodies. A session is single-threaded; closing it
discards the suspended coroutine and releases the module or native handle.
Neither binding retains Go memory after a call. The response is borrowed
until the next call on that session.

## Native typed calls

The [typed adapter](typed.go) uses the same `Resolution`, `ValueView` and
reply operations as the Wasm DLL through the [C contract](native.h).
Delivery and commit remain CBOR. Rust owns operation IDs and snapshots.
Two transports handle the activations between them:

- **Pull** (`nativePull`): Go requests one activation at a time. Rust
  supplies a borrowed batch with child IDs indexing the view array.
  Go copies strings and byte slices before the next call can invalidate
  those views. The workflow uses its normal `iter.Pull` scheduler.
- **Callback** (`nativeHandles`): Rust invokes Go synchronously through
  a delivery-scoped `runtime/cgo.Handle`. Go's coroutine implementation
  requires the internal OS thread lock state to match at creation and
  resume. A cgo callback adds an internal lock, so this path uses a
  parked goroutine and channels. The measured time includes that handoff.

Both paths batch small outgoing fields and pass larger spans synchronously
to Rust. A guest panic returns a delivery error; discard the session.
`nativePullOpaque` and `nativeOpaque` skip projection for workflows that
only forward whole roots. Use the token in the current activation; a later
activation rejects it even if its first job has the same index.

## Run

With `-tags native,local`, [sqliteWorld.Deliver](direct.go) prepares a
cold replay, passes the stored argument to the workflow and pulls typed
activations. The Rust continuation owns its connection reference and the
snapshot fence. The Go handle lock is released before running user code.
See [direct delivery](../world-local/README.md#direct-native-delivery).

For [incremental delivery](../world-local/README.md#incremental-delivery),
create `s := world.Session(program, opaque)`, `defer s.Close()`, and call
`s.Deliver(request)` for each turn of the same run. The coroutine stays
suspended between commits. After a return, the adapter releases the borrowed
batch and serialized reply. Overlapping calls report a busy session. A
terminal outcome or delivery failure releases the coroutine and native
handle. Use a new session to recover an active run from SQLite.

Use Go 1.25 or newer. For both bindings alongside the Rust and JS controls,
run `node crates/bench/run.mjs --go --check` from the repository root.
After that builds the cgo library, run `go test -race -tags native ./...`
from `crates/go` for token lifetime, copied data and panic propagation.
See the [paired transport benchmark](../bench/README.md#native-python-and-go-transports).
The [combined runner](../README.md#optional-hosts-and-activation-boundaries)
builds the optional native library in `target/ffi` and enables the `native`
Go build tag. For just wazero, without Node or a C compiler:

```sh
rustup target add wasm32-unknown-unknown
cargo build --locked --profile workflow-bench -p workflow-core-bridge --target wasm32-unknown-unknown
cd crates/go
CGO_ENABLED=0 go run . --wasm ../../target/wasm32-unknown-unknown/workflow-bench/workflow_core_bridge.wasm --check
```

Omit `--check` for the reverse-join benchmark or pass `--history` for
sequential prefixes. Both modes first verify the shared fixtures, including
grouped versus split activations, a changed recorded argument, and the
[hook, retry, and cancellation cases](../sdk/fixtures/control.json).

## Local measurements (earlier JSON bridge)

Median of three fresh process medians on Apple M3 Max, Go 1.26.0, wazero
1.12.0 and Rust 1.93.1. Each process alternates binding order. Short cases
use six warm-up and 30 measured rounds. History cases use one warm-up and
ten measured rounds per prefix. Both bindings use identical JSON frames.

| Workload | wazero | cgo |
| --- | ---: | ---: |
| Five-turn workflow, retained | 559 µs | 87 µs |
| Five-turn workflow, restart at timer | 1,041 µs | 125 µs |
| Replay after 100 steps | 0.68 ms | 0.40 ms |
| Replay after 1,000 steps | 5.59 ms | 4.30 ms |
| Replay after 10,000 steps | 53.47 ms | 40.81 ms |

The short case includes instantiation and teardown. Replay starts with a
fresh, already instantiated session and ends at the save decision. The
runner checks the prefix and both decisions after timing. Compilation,
network and persistent storage are outside both measurements. These numbers
compare two bindings of this prototype, not production Go SDKs.
