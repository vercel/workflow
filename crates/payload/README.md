# Workflow payload experiment

The shared Rust SDK owns payload storage, CBOR and devalue encoding,
compression and encryption. The decision engine compares opaque values
without knowing their serializer or encryption suite. Native callers can
use any comparable value. Bindings supply native type mappings and callbacks.

## Control protocol

The [bridge](../bridge/src/lib.rs) accepts CBOR `[2, Deliver-or-Reply]`.
`G` carries an activation, `H` a committed record and `E` a UTF-8 error.
The host passes byte buffers directly between the bridge and the JS VM.
QuickJS shares compiled bytecode but creates a fresh realm per run. The
`J`-prefixed JSON transport remains available for comparison and the
integer-only fixtures. Rust holds immutable reference-counted `Payload`
values. References drop when replay consumes history entries, except
inputs retained for pending retries.

The [payload ABI](../bridge/src/payload.rs) also takes raw byte slices
through the same entry point. `Pc` and `Pl` accept a binding CBOR value
and encode a durable Workflow CBOR or devalue frame respectively. `Pd`
decodes either into binding CBOR. The uppercase equivalents use JSON for
comparison. `PB` and `PY` directly encode and decode contiguous byte
strings. These operations use the standalone value shape. `V` prefixes a
successful response. Copy borrowed WASM or cgo results before another call.

Binding CBOR is a transport for plain data, byte strings and extension
descriptors. Only Rust interprets the durable format header, argument shape
and semantic tags. [The decoder](src/cbor.rs) has two destinations: storage
builds an immutable [tree](src/node.rs), while `Pd` translates a Workflow
CBOR frame directly to the response buffer. Both validate the same keys,
depth, sizes and tags. The streaming path discards partial output on failure.

The binding tree keeps object insertion order. SDK replay can observe it
through `Object.keys` and the exact output bytes of the TypeScript serializer.
Portable map equality ignores key order. The durable CBOR profile below uses
its own canonical ordering; use an array of pairs for ordered durable data.

## Shared CBOR and extensions

`Codec::with_format(Format::Cbor)` or `configure` with `format: "cbor"`
selects the shared Rust [CBOR profile](src/cbor.rs). The `cbor` prefix
precedes `[1, shape, value]`, where shape is 0 (value), 1 (workflow
input), 2 (step input) or 3 (failure). Reads reject mismatched shapes,
unknown versions and trailing bytes. CBOR uses definite lengths, string
keys ordered by UTF-8 length then bytes, safe integers and finite `f64`
fractions. Binary maps to byte strings, UTC dates to tag 0 and big integers
to tags 2 and 3 (up to 4,096 magnitude bytes).

The experimental semantic tag 60000 carries `[type, version, data]`.
This tag is local to the profile. Type names are 1–255 ASCII letters,
digits, dots, underscores or hyphens. The version is a positive `u32`;
the data is any portable value, including nested extensions. For example:

```json
{"$workflow":"extension","type":"com.example.Invoice","version":1,"data":{"cents":1225}}
```

The Rust [Extension trait](src/extension.rs), [JS registry](../bench/handles.mjs)
and [Python registry](../python/workflow_sdk/runtime.py) bind a specific name and
version to a reducer and reviver. JS defaults to the SDK's two serialization
symbols. Unknown application types and versions stay descriptors on the wire.
The portable JavaScript, Python and Go bindings expose `UnknownExtension`
to application code, with read-only type and version metadata. Forwarding
the wrapper preserves the entire subtree without invoking nested revivers.
Unknown CBOR tags are rejected. A stored name never triggers a dynamic import.

```js
// Invoice implements the existing static WORKFLOW_SERIALIZE and
// WORKFLOW_DESERIALIZE hooks. The class is local to this guest realm.
extensions.register('com.example.Invoice', 1, Invoice);
```

```python
# The Python class has its own constructor and methods.
extensions.register(
    "com.example.Invoice", 1, Invoice,
    lambda obj: {"cents": obj.cents, "lines": obj.lines},
    lambda data: Invoice(**data),
)
```

The application owns the schema of `data`. A breaking change needs a new
version. Keep old readers available for runs whose history uses that version.
The Local World request API accepts the reduced descriptor. Use the guest
registry at the user-code boundary so a storage read never runs a class hook.

For `devl`, the same descriptor maps to the SDK's `Instance` reducer with
class ID `workflow/extension/v1/<version>/<type>`. The shipping TypeScript
serializer can read and write these values after registering that ID.
Private JS formats with unrelated class IDs use the opaque path below.

## SDK codec

The native `sdk` feature enables [`SdkCodec`](src/storage/sdk.rs). It
preserves production argument vectors and opens authenticated `encr`
payloads before decompression. `decode_hook` additionally opens the
shipping SDK's `encp` receipts, deriving the X25519 recipient from
the run key and binding both public keys into the content key derivation.
The Local World uses no additional authenticated data for these receipts.
Ordinary step fields do not accept `encp`. This codec is independent
of the experimental hybrid encryption profile.

`SdkCodec::hook_public_key` exposes the 32-byte X25519 recipient for the
run creation event. Postgres and Vercel producers store the base64 public
key. `SdkCodec::seal_hook` takes the recipient, a portable value and the
target's compression policy. It generates a fresh sender key and nonce.
Retry the original frame: the backend deduplicates by a digest over the
actual stored bytes. The run key stays with the host's resolver.

`SdkCodec::encode` writes a marked invocation for step arguments and a
`devl` value for results and same-run hook receipts. Set `with_compression`
to a codec the original deployment supports. Compression precedes `encr`
when a key is present.

## Adapter-owned frames

`Payload::frame` holds immutable bytes, including a four-byte format marker.
`Codec::with_opaque` pins the expected marker. The adapter owns argument
shapes, type revival and deterministic encoding. Replay compares the exact
inner bytes, including the marker, before compression or encryption. The Rust
[arena](src/arena.rs) assigns equal frames the same session-local ID.
Noncanonical encoders must normalize or preserve their original encoding.

`P+` registers bytes, `P?` reads by big-endian `u32` ID, and `F` selects
CBOR control messages containing IDs. A session uses either materialized
values or frame IDs. After consuming a commit, `P-` releases all frames
except pending retry inputs. Rust rejects stale IDs before advancing. The JS
adapter caches references to already transferred buffers for one call only.
IDs never enter storage; a fresh session registers the saved frames again.

The [opaque check](../bench/opaque.mjs) starts with WASM, reopens encrypted
SQLite and replays with napi-rs. One adapter uses the TypeScript SDK's
`devl` serializer, class registry and an invoice with a private field.
Another carries a CBOR byte string as `cbor` without base64 in its inner
frame. A missing registry, wrong codec or changed step input fails.
The portable Python and Go guests reject a `frame` they cannot revive.

The one-byte and 64 KiB binary inputs each sent 624 control bytes in this
two-turn test, including replay. Registering the frames additionally moved
70 and 262,226 bytes respectively. These counts exclude the Local World
binding, storage and VM transfers. The binary World binding sends raw
frame bytes. SQLite's TypeScript-compatible documents still use base64.
Failure reasons are control strings
and use the portable error encoding even on an opaque run.

## Portable values

Strings, booleans, nulls, finite numbers, dense arrays, byte strings and
string-keyed objects are native tree nodes. Integral numbers must be in
JavaScript's safe range. Integer and floating representations of the same
whole number compare equally. Nested byte strings map to `Uint8Array`,
Python `bytes` or Go `[]byte`. The JSON compatibility view uses these tags:

| Type | Host representation | TypeScript SDK value |
| --- | --- | --- |
| Bytes | `{"$workflow":"bytes","value":"AP8H"}` | `Uint8Array` |
| Timestamp | `{"$workflow":"date","value":"2026-12-17T00:00:00.000Z"}` | `Date` |
| Large integer | `{"$workflow":"bigint","value":"9007199254740993"}` | `BigInt` |

The portable guests pass date and bigint descriptors as data. The TypeScript SDK revives native types
when it reads the storage frames. `$workflow` is reserved. A top-level null
payload uses `{"$workflow":"null"}` to distinguish a completed null result
from `result: null` (still blocked). Nested nulls use ordinary JSON.

## Storage frames

`devalue::encode` and `devalue::decode` implement the SDK's `devl` format
for a single workflow argument, a single step argument, or a standalone
result, error string or hook payload. The decoder expands repeated references
by value. It rejects cycles, invalid indices, unknown reducers and unsupported
special values. It limits nesting to 64 levels, frames to 16 MiB before
wrapping, and expanded values to a 16 MiB budget including 32 bytes per node.
This is a portable subset, not a general JavaScript object graph serializer.

The [writer](src/devalue/write.rs) assigns references in preorder, interns
equal scalars and preserves binding field order. It uses ECMAScript number
formatting and devalue string escapes. A zero-length byte string uses `.`
as the SDK's truthy reducer value. Standalone bytes and single-byte-array
step invocations write base64 straight into their destination frame.

For live JS calls, `devalue::encode_invocation` takes the complete argument
list and writes the SDK's `args`, `closureVars`, `thisVal`, `stateRefs`
envelope. The state marker shares the reference of an earlier numeric 1.
`devalue::encode_live` and `devalue::decode_live` preserve undefined roots
and edges, step and workflow references, class and instance descriptors,
error subclasses, dates, array buffers, ordered JavaScript `Map` entries,
abort controllers, signals and `DOMException` values. A map travels as
the SDK's array of key/value pairs. Rust checks the pair shape and the
receiving realm revives its keys and values before constructing the map.
A step receiver and captured variables travel with the arguments for replay
equality. Bound functions preserve even an explicitly undefined receiver.
The [JS adapter](../bench/sdk-values.mjs) looks up the registered class
in the receiving realm. Unknown IDs remain data in Rust. Native steps use
the SDK's cancellable signal readers; only stream and hook identities,
the aborted flag and reason go through storage. These live descriptors
use a separate profile from ordinary portable application extensions.
Shared containers, including aliases between arguments and captures, and
other runtime-specific revivers use the SDK. Unmarked inputs also use
the SDK, except for its explicit unexecutable step-input placeholder.

An HTTP request or response preserves ordered header pairs and either a
null body or a readable descriptor. A readable names a stream or carries
an inline body, never both. Forwarded writables preserve the owner run,
deployment and optional public key. Only the SDK host opens a stream.

`StateRefV1` carries full snapshots, references, changes and source
records. `StateSrcV1` carries a source identity and a typed field path.
The live codec validates identifiers and operation shapes. A run-scoped
adapter resolves versions: decoding a frame alone does not fetch a log,
publish a version or execute a patch.

The native `storage` feature can wrap portable or opaque frames in `gzip` or `zstd` and then
in `encr` (AES-256-GCM, fresh 12-byte nonce, ciphertext and 16-byte tag).
Compression requires at least 1,024 bytes and a saving greater than 5% after
framing. Reads select the compression codec from the frame. A keyed handle
requires authenticated ciphertext and checks it before decompression.

The host supplies the run key to the native World. No key is persisted with
the run or passed to the guest. Use a dedicated handle per protected run and
configure it before use, including after reopening. The algorithm and
compression choice belong to the host, not the deterministic workflow.

## Checkpoint protection

`Codec::seal_checkpoint` and `Codec::open_checkpoint` protect opaque runtime
bytes on the host. They require a run key. HKDF-SHA256 derives a separate
AES-256-GCM key with the info string `workflow-sdk/checkpoint/v1/aes-256-gcm`.
The experimental `wpc1` frame contains the marker, a random 12-byte nonce,
ciphertext and a 16-byte authentication tag. The authenticated context is
`wpc1`, a big-endian `u32` run ID byte length, the UTF-8 run ID and the exact
outer metadata bytes. The SQLite adapter supplies its full `WSNP` header.

The inner `raw1` marker distinguishes arbitrary image bytes from compressed
frames. The same gzip/zstd policy, size limit and bounded decompression as
ordinary payloads apply before sealing and after authentication. Changing
the run ID, metadata or key invalidates the entry. Relabeling an ordinary
`encr` payload as a checkpoint also fails. The [Local World](../world-local/README.md#encrypted-checkpoint-cache)
stores the cache independently of the log and its payload codec.

## Cross-run encryption

The [TypeScript sealed box](../../packages/core/src/sealed-box.ts) uses
X25519 to establish a content key for `encp`. A large enough quantum
computer could recover that shared secret from recorded public data, even
if the payload cipher remains strong. This does not by itself recover the
original symmetric run key. [NIST's guidance on symmetric cryptography](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs)
supports retaining AES-256. Key distribution, nonce uniqueness and per-key
usage limits still matter.

The optional native [`hybrid` feature](src/hybrid.rs) tests one-shot HPKE
base mode with ML-KEM-768 + X25519 (X-Wing), HKDF-SHA256 and AES-256-GCM.
[ML-KEM is standardized](https://csrc.nist.gov/pubs/fips/203/final);
the [hybrid HPKE profile](https://datatracker.ietf.org/doc/draft-ietf-hpke-pq/)
is experimental. The pinned HPKE library owns the hybrid combiner, key
schedule and nonce. This profile is independent of the shipping SDK.

- The owner derives recipient key material from the run key under a distinct
  HKDF label. A writer receives a `SealTarget` from a trusted directory, never
  the symmetric key. The public descriptor is `wpk1` + 1,216 bytes.
- `wph1` pins the full suite. It precedes a 1,120-byte encapsulation and the
  ciphertext with its 16-byte tag. Every seal uses a new encapsulation.
  Authenticated data covers the marker and length-prefixed project, run
  and purpose, supplied independently by the receiver. Base mode does not
  authenticate the sender; the host still authorizes the write.
- The hybrid reader rejects other versions, plaintext, `encr` and `encp`.
  There is no automatic negotiation or fallback. A host must enforce its
  required suite independently of the public descriptor. The SQLite test
  opens the message at the recipient host and writes the original frame
  under same-run `encr`. Duplicate seals deduplicate by the inner payload.

For a deployment migration, readers need explicit support for each historic
suite before writers switch. Keep old run keys available for replay and
authenticate the advertised suite and key together. A new envelope cannot
protect copies of old `encp` traffic already collected. The experiment
does not implement production key distribution, `encp` or stream sessions.

## Checks and measurements

From the repository root, with the [adapter prerequisites](../README.md#run)
and built TypeScript SDK and Local World:

```sh
cargo test --locked -p workflow-sdk-payload -p workflow-sdk-world-local --features storage,hybrid
# Independent crypto/hpke peer requires Go 1.26+
cargo test --locked -p workflow-sdk-payload --features hybrid --test hybrid -- --ignored
node crates/bench/run.mjs --check --python --go
node crates/bench/payloads.mjs
node crates/bench/opaque.mjs
node crates/bench/extensions.mjs
cargo run --locked --profile workflow-bench -p workflow-sdk-payload --features storage,hybrid --example codec
```

The [extension check](../bench/extensions.mjs) stores an invoice containing
a 64 KiB attachment from a Node VM, reopens encrypted SQLite, applies a fee
in Python, forwards the result through Go without a class registration, and
replays in QuickJS. It also verifies the returned binary survives reuse of
WASM memory. Python and Go check their native and WASM bindings. `--check`
skips measurement; `--bench-only` only runs the JS comparisons.

The [shared fixtures](../sdk/fixtures/payloads.json) cover nested values,
reordered object keys, tagged scalars and a null result. The
[interoperability check](../bench/payloads.mjs) runs an invoice workflow
through both JS engines, reloading SQLite at each turn. TypeScript writes a
hook receipt. Rust reads it, records a retry and completes the workflow.
TypeScript reads the workflow input, both attempt inputs, step output and
workflow result. The six cases cover each compression choice with and without
encryption, including missing and incorrect keys.

### SDK boundary comparison

`node crates/bench/extensions.mjs --bench-only` measures the actual SDK
step-return helpers and the Rust bindings from Node. Each cell is the
median of three process medians on Apple M3 Max, Node 24.24.0, Rust 1.93.1,
with six warm-ups and 30 measured iterations per process. The order rotates.
Registration, setup, SQL, compression and encryption are outside timing.

| Input | Implementation | Bytes | Encode | Decode |
| --- | --- | ---: | ---: | ---: |
| 128-line invoice | TypeScript / devl | 8,270 | 480.7 µs | 74.1 µs |
| 128-line invoice | Rust WASM / CBOR via JSON | 6,957 | 136.0 µs | 105.9 µs |
| 128-line invoice | Rust WASM / CBOR via binary | 6,957 | 108.8 µs | 79.1 µs |
| 128-line invoice | Rust napi-rs / CBOR via JSON | 6,957 | 121.4 µs | 97.2 µs |
| 128-line invoice | Rust napi-rs / CBOR via binary | 6,957 | 100.8 µs | 71.9 µs |
| 64 KiB random bytes | TypeScript / devl | 87,409 | 123.0 µs | 52.5 µs |
| 64 KiB random bytes | Rust WASM / CBOR | 65,548 | 11.2 µs | 8.7 µs |
| 64 KiB random bytes | Rust napi-rs / CBOR | 65,548 | 21.3 µs | 15.5 µs |

The invoice includes class reduction and revival. The JSON and binary rows
use the same Rust build and durable format. The binary path includes the
streaming decoder; the JSON path constructs the tree. Standalone binary
uses the raw byte ABI. The TypeScript comparison changes both format and
implementation, and TypeScript supports more JavaScript types.

### Guest replay comparison

The same runner alternates transports on a fresh Rust WASM session. Setup
includes guest creation and input hydration. Replay starts after setup
and includes one recorded step, a live completion and the workflow result.
Both modes use prebuilt history and verify the returned invoice outside
timing. The JSON comparison uses the original base64 escape for the file.
The binary case transfers a byte string. Neither case includes SQLite.

| VM | Input | JSON setup | Binary setup | JSON replay | Binary replay |
| --- | --- | ---: | ---: | ---: | ---: |
| Node | Invoice | 0.38 ms | 1.20 ms | 1.15 ms | 1.57 ms |
| Node | Invoice + 64 KiB | 0.48 ms | 1.24 ms | 2.52 ms | 1.76 ms |
| QuickJS | Invoice | 0.79 ms | 2.38 ms | 2.24 ms | 5.50 ms |
| QuickJS | Invoice + 64 KiB | 1.29 ms | 2.38 ms | 4.88 ms | 5.74 ms |

The binary binding reduces codec time, but executing the CBOR library
inside the guest adds setup and replay work. Only Node replay with the
attachment was faster in this sample, and setup offset that gain. The
JSON control remains available via `compileGuest` with `{ binary: false }`.

### Native storage envelopes

The native codec benchmark emits JSON lines. The following measurements
predate the binary tree and streaming decoder. They are medians
of three fresh process medians, each with three warm-ups and 30 measured
round trips on Apple M3 Max, Rust 1.93.1. Portable cases include `devl`
encoding and validation. The opaque cases start with the same pre-encoded
65,545-byte opaque byte-string frame (without the shared profile's three
header bytes) and prepared keys. The hybrid cost includes fresh
encapsulation. All cases exclude VM execution, SQL and language bindings.

| Step input | Envelope | Bytes | Encode | Decode |
| --- | --- | ---: | ---: | ---: |
| 64 KiB repeated text | plain | 65,588 | 42 µs | 9 µs |
| 64 KiB repeated text | AES-GCM | 65,620 | 70 µs | 33 µs |
| 64 KiB repeated text | gzip + AES-GCM | 263 | 108 µs | 32 µs |
| 64 KiB repeated text | zstd + AES-GCM | 118 | 69 µs | 31 µs |
| 64 KiB random binary | plain, base64 | 87,424 | 58 µs | 41 µs |
| 64 KiB random binary | AES-GCM | 87,456 | 84 µs | 64 µs |
| 64 KiB random binary | gzip + AES-GCM | 66,510 | 1,405 µs | 276 µs |
| 64 KiB random binary | zstd + AES-GCM | 65,826 | 132 µs | 121 µs |
| 64 KiB binary, opaque | same-run AES-GCM | 65,577 | 18 µs | 15 µs |
| 64 KiB binary, opaque | cross-run hybrid HPKE | 66,685 | 80 µs | 92 µs |

The text deliberately repeats. Binary uses fresh random bytes per process;
its compressed size varies. These extremes illustrate the trade-off between
compression time and stored size rather than a typical application mix.
