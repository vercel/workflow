# End-to-end spec 9 benchmark

[The runner](end-to-end.mjs) compares the shipping TypeScript orchestrators
with the live Rust experiment using one compiled workflow bundle and the
same in-memory World. It measures completed workflows, including real step
bodies and delivery through the SDK's queue handler.

## QuickJS bootstrap

The [guest adapter](guest.mjs) takes one in-memory copy after initializing
QuickJS, the web extensions and SDK helpers. It supplies inputs and
evaluates the application **after** the copy. Later guests restore into a
new Wasm instance and rebind host callbacks, including the run's random
generator. Both paths execute module code in every VM. There is no parked
run, history shortcut or application state in the bootstrap.

```sh
node crates/bench/end-to-end.mjs --fresh-quickjs > fresh.json
node crates/bench/end-to-end.mjs > image.json
node crates/bench/end-to-end-report.mjs image.json
jq -es 'map({system, hashes, settings, iterations, warmups, profiles, processes,
  runs: [.runs[] | {guest, binding, results: (.results | map_values({
    work, probes: [.probes[]? | {calls, bytesIn, bytesOut, stats, activations}]
  }))}]}) | .[0] == .[1]' fresh.json image.json
```

The two paths share the same host codec and binary cache. For an exact
match against a just-written, unencrypted compressed frame, the delivery
codec returns a fresh value without inflating the frame again. See
`probes[].stats.codec.compressedHits`, a subset of `readHits`. Large byte
results and single binary arguments use private byte snapshots; other
argument shapes use the ordinary CBOR comparison.

### Measurements

Apple M3 Max, macOS arm64, Node 24.24.0, Rust 1.93.1. Each path ran
2,160 timed workflows in 18 isolated workers, with 60 samples per cell.
The compiled bundle (`11d309f2704a`), Rust Wasm and native binaries,
work fingerprints and Rust traffic matched. All 180 QuickJS VM creations
in the separate Rust probes restored the bootstrap on the image path.
Both paths avoided three decompressions per binary echo, with zero
portable codec fallbacks.

**QuickJS, bytecode → bootstrap image.** Times are median ms. VM setup
comes from nine extra probes; fan-out includes three VMs. The other time
columns cover the whole workflow. Peak RSS covers all six cases in MiB.
The SDK row is an unchanged control.

| Engine | One VM setup | Fan-out VM setup | One | Fan-out | Timer | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SDK | — | — | 2.55 → 2.46 | 12.72 → 12.97 | 47.50 → 45.02 | 439.5 → 439.8 |
| Wasm | 1.61 → 1.26 | 4.73 → 3.56 | 3.08 → 2.49 | 15.41 → 15.35 | 38.67 → 38.34 | 487.6 → 508.7 |
| Native | 1.63 → 1.26 | 4.36 → 3.39 | 2.73 → 2.57 | 15.75 → 14.16 | 36.57 → 36.61 | 429.5 → 451.3 |

Setup improved in each of the three fan-out workers per binding. Median
end-to-end fan-out fell 10% on native but barely changed on Wasm. Neither
timer result shows a clear difference. Peak RSS increased by about 21 MiB
on both bindings, more than the single 1.94 MiB bootstrap image. Final
external memory after GC increased by 1.8 MiB per binding.

The table excludes the first VM in a process. A separate setup-only check
in seven fresh processes per path timed the guest factory, including lazy
module loading and the application script. First use took 22.81 → 22.84 ms
(median). Across processes, the median warm setup time (upper median of
the last 20 of 25 fresh VMs) was 1.84 → 1.50 ms. A one-shot host gets
no reuse benefit.

**Default path, median ms.** The shipping controls use their own
orchestrators. Both Rust bindings run on the Node delivery loop.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Timer | Wake → body |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 2.49 | 45.45 | 14.04 | 6.46 | 5.06 | 213.12 | 11.15 |
| Node / Wasm | 1.50 | 5.83 | 9.99 | 2.48 | 3.26 | 31.77 | 5.23 |
| Node / Native | 1.31 | 5.66 | 9.83 | 2.33 | 3.00 | 30.87 | 5.07 |
| QuickJS / SDK | 2.46 | 10.17 | 12.97 | 4.86 | 5.12 | 45.02 | 4.83 |
| QuickJS / Wasm | 2.49 | 7.72 | 15.35 | 5.36 | 4.75 | 38.34 | 7.65 |
| QuickJS / Native | 2.57 | 7.71 | 14.16 | 4.42 | 4.49 | 36.61 | 7.25 |

## Node worker memory

An isolated macOS diagnostic at `2597f216e` sampled `vmmap -summary` and
V8 heap spaces after forced GC at each workload boundary, before the
separate timing probes. One worker per stack ran the default workloads
and matched the primary run's work fingerprints. The table shows the
final measurements in MiB. These snapshots describe this allocator and
workload order; they do not predict a deployment's memory limit.

| Node guest | RSS | V8 physical | V8 new space | malloc dirty | malloc allocated | malloc fragmentation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SDK | 315.2 | 161.7 | 105.3 | 72.6 | 18.8 | 53.8 |
| Native | 385.7 | 185.9 | 128.0 | 116.8 | 21.7 | 95.2 |
| Wasm | 436.5 | 185.9 | 128.0 | 140.6 | 22.7 | 117.9 |

Node/native's 70.5 MiB RSS gap accompanied 24.2 MiB more physical V8
heap and 44.2 MiB more dirty malloc pages. Only 2.9 MiB of the latter
was additional allocated memory. The allocator reported the rest as
fragmentation. The largest jump came during the binary echo. New space
is part of the V8 heap; allocated and fragmented bytes share the same
malloc pages. Do not sum the columns.

Wasm had an earlier increase: after the 20-step chain, dirty malloc
pages reached 87.8 MiB, versus 35.9 MiB on native. A separate diagnostic
worker using V8's `--liftoff-only` test flag reached 37.2 MiB at that
point. This implicates Wasm optimizing compilation in the transient
allocation load. The normal pool held only 5.5 MiB of idle linear
memory at the end. Primary benchmarks use the normal V8 compiler.

### Young-generation control

For a matched memory control, set Node's maximum semi-space size on
**every** stack, including both shipping controls. The driver inherits
`NODE_OPTIONS` in each worker. The default runner does not set this flag.

```sh
node crates/bench/end-to-end.mjs > default.json
NODE_OPTIONS=--max-semi-space-size=16 node crates/bench/end-to-end.mjs > small.json
node crates/bench/end-to-end-report.mjs small.json
```

**Default → 16 MiB per semi-space**, using the new bootstrap in both
reports. Peak RSS is in MiB; young-generation size is V8's physical
`new_space` after GC in MiB. Timings are ms. All 2,160 additional timed
workflows matched the default run's work fingerprints. Every Rust probe
matched on traffic, decisions, cache hits and guest activations.

| Guest / engine | Peak RSS | Young generation | Fan-out p50 | Timer p50 | Timer p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 318.0 → 239.4 | 105.0 → 29.2 | 14.04 → 13.13 | 213.12 → 254.78 | 294.45 → 300.62 |
| Node / Wasm | 442.9 → 341.8 | 127.8 → 32.0 | 9.99 → 9.79 | 31.77 → 30.61 | 41.26 → 37.52 |
| Node / Native | 392.0 → 289.5 | 128.0 → 32.0 | 9.83 → 9.55 | 30.87 → 30.59 | 40.87 → 41.17 |
| QuickJS / SDK | 439.8 → 326.4 | 128.0 → 32.0 | 12.97 → 13.11 | 45.02 → 46.58 | 66.79 → 66.69 |
| QuickJS / Wasm | 508.7 → 376.5 | 126.1 → 32.0 | 15.35 → 14.96 | 38.34 → 38.04 | 57.33 → 55.90 |
| QuickJS / Native | 451.3 → 356.9 | 125.4 → 32.0 | 14.16 → 14.38 | 36.61 → 36.76 | 57.01 → 55.13 |

Node/native peaked 102.5 MiB lower, with almost identical live JS heap
(53.4 → 53.3 MiB). The same setting reduced the Node SDK peak by 78.6 MiB,
leaving a 50.1 MiB gap between the two. Rust timer medians changed by less
than 4% in this run. The Node SDK timer median moved by 20%; this is a
process-wide tradeoff, and the serial runs do not measure GC pressure
under high concurrency.

## QuickJS activation transport

These measurements at `2597f216e` predate bootstrap reuse. Use
`--fresh-quickjs` on the host-codec side to compare the transports.

Both live guests use the host's binding CBOR codec. QuickJS-WASI
copies projected values through temporary handles. The adapter packs a
single ordinary resolution or a single step without hook interest into
a tuple for the VM crossing, then reconstructs the full Rust message.
The durable codec, Rust protocol and guest drain boundaries stay the same.

```sh
node crates/bench/end-to-end.mjs --quickjs-guest-codec > guest.json
node crates/bench/end-to-end.mjs --fresh-quickjs > host.json
jq -es 'map({system, hashes, settings, iterations, warmups, profiles, processes,
  runs: [.runs[] | {guest, binding, results: (.results | map_values({
    work, probes: [.probes[]? | {calls, bytesIn, bytesOut, stats, activations}]
  }))}]}) | .[0] == .[1]' guest.json host.json
```

### Matched results with the host codec

The QuickJS guest spent most of its cold replay time handling activations.
Moving its wire codec to the host and using tuples cut median wake-to-body
time by 34% with Wasm and 35% with native Rust. The full timer finished
19% and 17% sooner, respectively. The shipping QuickJS stack still woke
sooner and finished the fan-out faster.

Apple M3 Max, macOS arm64, Node 24.24.0, Rust 1.93.1, SDK base `5740909a2`.
The pair used the same compiled bundle (`11d309f2704a`), Wasm and napi-rs
binaries. Each run measured 2,160 workflows, 60 per cell in three processes.
Work fingerprints matched, including event order and serialized outputs
for each stack. All 216 Rust probes per run matched on decisions, activation
counts and Rust traffic by route. No portable case fell back to the SDK.

**Default path, p50 / p95 in ms**. Peak RSS is the median high-water mark
of an entire worker in MiB. These are single-workflow measurements with
an in-memory World. Both Rust guests use the Node delivery loop; the SDK
controls use their own orchestrators.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Full timer | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 2.55 / 3.11 | 40.43 / 55.29 | 14.40 / 16.90 | 6.44 / 7.43 | 4.71 / 6.72 | 210.87 / 282.41 | 317.8 |
| Node / Wasm | 1.69 / 3.08 | 5.97 / 7.86 | 10.78 / 13.63 | 2.96 / 4.56 | 3.84 / 5.46 | 32.32 / 42.93 | 445.7 |
| Node / Native | 1.51 / 3.18 | 6.10 / 7.61 | 10.72 / 14.14 | 2.89 / 4.58 | 3.68 / 5.68 | 33.51 / 41.46 | 397.1 |
| QuickJS / SDK | 2.53 / 4.57 | 10.50 / 13.88 | 13.33 / 19.68 | 5.05 / 7.26 | 5.51 / 6.71 | 46.81 / 68.17 | 454.3 |
| QuickJS / Wasm | 3.02 / 4.99 | 8.00 / 10.22 | 15.53 / 20.78 | 5.42 / 7.48 | 5.19 / 6.98 | 38.37 / 58.28 | 476.6 |
| QuickJS / Native | 2.99 / 5.10 | 7.81 / 10.56 | 15.90 / 21.61 | 5.44 / 7.40 | 5.22 / 6.71 | 38.82 / 57.78 | 431.0 |

**QuickJS, guest CBOR → host CBOR**, medians in ms. The shipping control
does not change transport. All six optimized timer worker medians for
the wake were between 7.47 and 8.30 ms, versus 11.68–12.05 ms before.

| Engine | Chain | Fan-out | Full timer | Timer CPU | Wake → body |
| --- | ---: | ---: | ---: | ---: | ---: |
| SDK | 10.56 → 10.50 | 12.83 → 13.33 | 46.14 → 46.81 | 54.91 → 53.54 | 4.90 → 5.08 |
| Wasm | 9.24 → 8.00 | 17.04 → 15.53 | 47.43 → 38.37 | 53.83 → 46.52 | 12.00 → 7.94 |
| Native | 9.45 → 7.81 | 17.12 → 15.90 | 46.93 → 38.82 | 52.60 → 45.90 | 11.77 → 7.71 |

**Wake probes**, median ms across nine extra deliveries per row and
transport. The unchanged Node/native path gives a same-orchestrator
comparison. These counters exclude history projection and other host
work; they do not sum to the primary timing.

| Guest / engine | VM setup | 102 guest activations | Rust calls | Host CBOR |
| --- | ---: | ---: | ---: | ---: |
| Node / Native | 0.61 → 0.62 | 0.95 → 0.95 | 0.71 → 0.73 | 0.83 → 0.87 |
| QuickJS / Wasm | 2.22 → 1.75 | 6.21 → 2.03 | 0.77 → 0.77 | 0.62 → 0.89 |
| QuickJS / Native | 2.18 → 1.74 | 6.18 → 2.07 | 0.72 → 0.71 | 0.62 → 0.88 |

Fan-out created three fresh guests per workflow. With the host codec,
QuickJS/native spent 4.90 ms setting them up and 1.90 ms in 27 activations.
Node/native spent 1.41 and 0.44 ms respectively. Rust calls took 0.72 and
0.60 ms. Setup is the largest measured difference between these two paths.
Memory is another tradeoff: both Node/Rust workers peaked above the shipping
Node worker despite a similar latency for the two Rust bindings.

## Durable codec

This comparison holds the QuickJS activation codec in the guest. The
live adapters use Rust for portable `devl` serialization and hydration.
`--sdk-codec` uses the TypeScript serializer while keeping
the same Rust scheduler, guest, handle table and writer. Both runs use
the SDK's compression, encryption and state contexts. All workload checks
run after timing, including the SDK's final result reader.

```sh
node crates/bench/end-to-end.mjs --quickjs-guest-codec --sdk-codec > sdk-codec.json
node crates/bench/end-to-end.mjs --quickjs-guest-codec > rust-codec.json
jq -es 'map([.runs[] | {guest, binding, work: (.results | map_values(.work))}])
  | .[0] == .[1]' sdk-codec.json rust-codec.json
```

The benchmark requires a Rust decode of the workflow input and a Rust
encoding or byte-verified reuse for each step input, each step result and
the workflow result. The portable fixtures must not fall back. Inspect
`probes[].stats.codec` for encoding, decoding, handle reuse and cache hits.
`PE`, `PH`, `LI` and `LX` are included in `advanceMs`, calls and bytes.
`codecMs` continues to time only the host binding CBOR operations.

### Matched results

Commit `f73cfaffa`, Apple M3 Max, macOS arm64, Node 24.24.0, Rust 1.93.1.
Each path ran 2,160 timed workflows in 18 processes, with five warm-ups and 20 samples
per case and process. Both reports used the same bundle and Rust binaries.
Their per-variant work fingerprints matched. All 216 separate Rust probes
per path also matched on scheduler counts. No portable case fell back.

**Median milliseconds, SDK codec → Rust codec** (60 samples per cell).
The SDK rows repeat the unchanged shipping controls. Each Rust row holds
the delivery loop, guest and binding fixed. The Rust path includes the
delivery-local cache. The unchanged Node SDK timer median moved by 19%.
These measurements describe whole runs; they cannot isolate how much of
each latency change came from the serializer.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Full timer |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 2.46 → 2.54 | 43.93 → 35.48 | 14.62 → 13.68 | 6.13 → 6.71 | 4.55 → 4.52 | 241.41 → 194.87 |
| Node / Wasm | 1.82 → 1.57 | 7.68 → 6.10 | 11.78 → 10.86 | 2.73 → 2.84 | 4.24 → 3.73 | 38.66 → 32.55 |
| Node / Native | 1.49 → 1.51 | 7.14 → 6.05 | 11.62 → 10.40 | 2.83 → 2.58 | 4.21 → 3.74 | 38.47 → 31.63 |
| QuickJS / SDK | 2.35 → 2.83 | 10.47 → 11.30 | 13.25 → 13.30 | 4.75 → 5.64 | 5.21 → 5.64 | 47.15 → 47.58 |
| QuickJS / Wasm | 3.44 → 3.55 | 10.94 → 9.59 | 18.42 → 17.89 | 6.43 → 6.93 | 6.21 → 6.17 | 56.01 → 50.68 |
| QuickJS / Native | 3.70 → 3.41 | 11.26 → 9.78 | 18.74 → 18.20 | 6.15 → 6.75 | 6.51 → 5.93 | 54.11 → 49.29 |

**Timer workflow and memory, SDK codec → Rust codec**. Times are ms.
Peak RSS is the median process high-water mark across all six cases.
Shipping QuickJS still enters the final step soonest on a cold wake.

| Guest / engine | Timer p95 | Timer CPU | Timer runs/s | Wake → body | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 296.85 → 270.57 | 149.19 → 95.82 | 4.1 → 4.9 | 13.16 → 10.50 | 321.7 → 316.0 |
| Node / Wasm | 60.98 → 41.07 | 48.10 → 39.92 | 24.2 → 29.6 | 6.30 → 5.59 | 468.2 → 449.4 |
| Node / Native | 61.33 → 38.36 | 47.38 → 37.88 | 24.2 → 30.5 | 6.18 → 5.38 | 416.9 → 399.0 |
| QuickJS / SDK | 67.98 → 67.97 | 57.22 → 54.67 | 19.8 → 19.7 | 4.91 → 5.17 | 434.5 → 445.6 |
| QuickJS / Wasm | 79.35 → 68.04 | 66.57 → 58.21 | 16.7 → 18.7 | 13.19 → 12.70 | 459.0 → 460.7 |
| QuickJS / Native | 76.06 → 69.12 | 62.29 → 55.51 | 17.4 → 19.0 | 12.77 → 12.22 | 428.1 → 437.2 |

**Binding traffic per workflow**, identical for both guests and bindings.
The last three columns count operations on the Rust codec path only.

| Case | Calls, SDK → Rust | Bytes, SDK → Rust | Encodes | Decodes | Cached writes / reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| One | 24 → 27 | 3,207 → 3,313 | 2 | 1 | 1 / 3 |
| Chain | 214 → 255 | 34,563 → 36,413 | 40 | 1 | 1 / 60 |
| Fan-out | 204 → 348 | 63,843 → 72,222 | 41 | 103 | 0 / 4 |
| Hook | 49 → 59 | 9,554 → 10,242 | 5 | 5 | 0 / 6 |
| Binary | 25 → 27 | 68,960 → 331,290 | 2 | 1 | 1 / 3 |
| Timer | 1,151 → 1,555 | 263,563 → 282,789 | 202 | 202 | 1 / 303 |

The step-heavy cases got faster despite more bridge calls. The cold
timer delivery still decodes the committed history. In the binary case
the Rust boundary now includes durable storage bytes: `LI` transfers
152,975 bytes for the initial frame and decoded arguments, and two `LX`
calls use 174,917 bytes to return the serialized step input and result.
The workflow output reuses the last plaintext result. An initial probe
without the resident-value shortcuts used 527,897 bytes. The SDK-codec
control keeps the durable frames entirely outside this boundary.

## Binary payloads

This earlier comparison holds durable serialization in TypeScript. It
measures how much of the *execution* traffic handles remove. Reproduce
it with `--sdk-codec --quickjs-guest-codec` on both sides.

For a 64 KiB echo, handles reduced total traffic from 461,920 to 68,960
bytes (85%). The bytes cross the Rust binding once. Median latency fell
from 4.78 to 4.35 ms on Node/Wasm and from 4.87 to 4.24 ms on Node/native.

The [live adapter](live-payload.mjs) can register large logical values
in Rust once per replay engine. The echo workflow returns one byte array
from inside the registered step argument list. That result references a
binary leaf of the list. Every registration, request and response counts
toward bridge traffic, including the returned handles. World serialization
and copies between guest and host remain inside the wall-clock interval.

```sh
BENCH_BINARY_SIZES=1024,4096,65536,262144 node crates/bench/end-to-end.mjs \
  --sdk-codec --quickjs-guest-codec --inline-payloads > inline.json
BENCH_BINARY_SIZES=1024,4096,65536,262144 node crates/bench/end-to-end.mjs \
  --sdk-codec --quickjs-guest-codec > handles.json
```

Both runs used the same bundle and Rust binaries on an Apple M3 Max,
macOS arm64, Node 24.24.0 and Rust 1.93.1. Each run measured 1,440
workflows: 60 per size and variant in three isolated processes. All
per-variant work fingerprints and decision counters matched between
runs. Both bindings and both guests produced the same traffic counts in
all 144 separate probes per run.

| Payload | Inline bytes | Handle bytes | Calls, inline → handles |
| --- | ---: | ---: | ---: |
| 1 KiB | 10,320 | 10,320 | 24 → 24 |
| 4 KiB | 31,824 | 7,516 | 24 → 25 |
| 64 KiB | 461,920 | 68,960 | 24 → 25 |
| 256 KiB | 1,838,176 | 265,568 | 24 → 25 |

The 1 KiB control stays inline. The other sizes add one `LB` registration.
At 64 KiB that request and response used 65,562 bytes. The two `LG` calls
used 505 bytes and `LA` used 913 bytes. Registering whole roots without
selecting leaves took 134,505 bytes in a separate diagnostic run: the
argument list and its result each needed a registration.

**Latency in ms, inline → handles.** The two shipping variants are
unchanged controls. The last column is the median peak RSS of entire
workers running all four sizes, including warm-up and validation.

| Guest / engine | 64 KiB p50 | 64 KiB p95 | 256 KiB p50 | 256 KiB p95 | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 4.77 → 4.50 | 6.65 → 6.32 | 11.48 → 11.17 | 18.38 → 18.83 | 335.3 → 328.2 |
| Node / Wasm | 4.78 → 4.35 | 6.08 → 6.10 | 13.22 → 11.61 | 23.17 → 18.08 | 447.8 → 419.8 |
| Node / Native | 4.87 → 4.24 | 6.40 → 5.65 | 12.60 → 11.91 | 17.99 → 21.09 | 409.0 → 394.8 |
| QuickJS / SDK | 5.46 → 5.11 | 7.08 → 6.81 | 12.10 → 11.42 | 14.91 → 16.25 | 416.2 → 413.1 |
| QuickJS / Wasm | 6.32 → 6.25 | 7.71 → 8.17 | 14.19 → 13.59 | 16.83 → 16.64 | 484.1 → 449.1 |
| QuickJS / Native | 6.33 → 5.86 | 8.23 → 7.22 | 13.78 → 12.63 | 20.20 → 15.63 | 454.7 → 402.0 |

Each Wasm worker constructed 27 instances inline and three with handles.
Large inline frames grew the workflow instance beyond the 2 MiB reuse
limit. At 256 KiB Node/Wasm median `advance` time fell from 0.523 to
0.250 ms. The reduction in traffic did not translate uniformly to CPU or
tail latency: Node/native median CPU rose from 14.46 to 16.04 ms at that
size and p95 worsened. Small timing differences are inconclusive given
the variation in the SDK controls. RSS includes the host and both copies
of a registered value: the encoded snapshot and the Rust tree.

### Mixed-workload check

A separate run of the default six cases used the same binaries as the
binary sweep. All 2,160 samples matched their earlier per-variant work
fingerprints. Only the binary case registered a payload; all other cases
kept the same call, byte and session counts as the inline baseline.
The table shows p50 milliseconds and median peak process RSS. Compare
the paired size sweeps above to evaluate the handle change itself.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Full timer | Wake → body | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 2.57 | 44.62 | 13.59 | 6.34 | 4.60 | 265.55 | 13.84 | 317.8 |
| Node / Wasm | 1.86 | 7.34 | 11.41 | 2.79 | 4.07 | 39.76 | 6.39 | 440.6 |
| Node / Native | 1.73 | 7.32 | 11.91 | 2.89 | 3.98 | 39.45 | 6.09 | 427.9 |
| QuickJS / SDK | 2.49 | 10.96 | 13.65 | 5.77 | 5.62 | 49.26 | 5.27 | 434.7 |
| QuickJS / Wasm | 3.10 | 10.10 | 17.09 | 5.61 | 5.76 | 55.27 | 12.84 | 453.6 |
| QuickJS / Native | 2.81 | 9.66 | 16.38 | 5.15 | 5.72 | 54.18 | 12.27 | 425.5 |

## Six-workload baseline

The measurements in this section predate live payload registration.
Use `--sdk-codec --quickjs-guest-codec --inline-payloads` to reproduce that
transfer path.

The Node guest with native Rust had the lowest median for all six full
workflows in this run. Wasm was within 4% of native on fan-out and within
1% on the full timer workflow. Shipping QuickJS still had the fastest
cold timer wake. The Node SDK had the lowest peak memory.

Apple M3 Max, macOS arm64, Node 24.24.0, Rust 1.93.1, SDK base `ae05cefa9`.
This run includes 2,160 timed workflows, 60 per cell, in three
processes per variant. Each process warmed up five times per case.
`Native` means napi-rs. Both Rust guests use the Node delivery loop.
The SDK rows use their own shipping delivery loops. The Node SDK checks
for idleness with host timers; the experimental Node guest drains a private
microtask queue. Ratios compare stacks, not the speed of Rust alone.

**Wall time, p50 / p95 in ms**

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Timer, whole run |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 2.45 / 3.24 | 44.47 / 55.68 | 12.72 / 15.37 | 6.13 / 6.43 | 4.15 / 6.38 | 259.03 / 312.08 |
| Node / Wasm | 1.71 / 3.31 | 7.23 / 9.34 | 11.13 / 13.49 | 2.58 / 3.81 | 4.07 / 5.49 | 35.12 / 42.87 |
| Node / Native | 1.39 / 1.99 | 6.74 / 8.37 | 10.73 / 13.30 | 2.49 / 3.31 | 3.66 / 5.80 | 34.88 / 59.12 |
| QuickJS / SDK | 2.30 / 3.23 | 10.03 / 13.28 | 12.42 / 17.96 | 4.56 / 6.05 | 4.84 / 6.02 | 44.48 / 65.69 |
| QuickJS / Wasm | 2.53 / 3.50 | 9.25 / 12.16 | 15.40 / 20.83 | 4.67 / 6.14 | 5.42 / 6.31 | 49.23 / 73.40 |
| QuickJS / Native | 2.55 / 3.85 | 9.38 / 12.71 | 15.38 / 21.75 | 4.49 / 6.22 | 5.37 / 6.10 | 48.71 / 73.23 |

**Serial completions per active second** and **cold delivery in ms**.
The last two columns start at the timer wake after 100 committed steps.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Timer | Wake → body | Wake → response |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 383.3 | 22.7 | 77.7 | 163.8 | 222.6 | 3.9 | 14.99 | 15.71 |
| Node / Wasm | 513.7 | 135.4 | 89.9 | 358.5 | 236.0 | 27.0 | 5.51 | 5.86 |
| Node / Native | 629.8 | 146.3 | 92.2 | 381.0 | 250.5 | 26.3 | 5.44 | 5.78 |
| QuickJS / SDK | 395.2 | 96.1 | 76.7 | 206.4 | 202.2 | 20.6 | 4.73 | 5.01 |
| QuickJS / Wasm | 352.9 | 105.0 | 61.7 | 203.6 | 189.5 | 18.9 | 11.49 | 11.90 |
| QuickJS / Native | 358.8 | 103.2 | 62.2 | 208.4 | 187.9 | 18.7 | 11.28 | 11.70 |

**Process memory in MiB** and **median CPU in ms**. V8 physical heap
includes unused space. All Rust workers finished with one V8 native
context and no detached contexts after GC. These snapshots do not
attribute the remaining RSS to individual libraries or allocators.

| Guest / engine | Final RSS | Peak RSS | JS heap used | V8 physical | CPU one | CPU chain | CPU fan-out | CPU timer |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 313.2 | 313.9 | 50.5 | 164.0 | 1.48 | 28.27 | 11.12 | 159.63 |
| Node / Wasm | 456.8 | 457.8 | 52.5 | 186.4 | 4.85 | 10.55 | 14.14 | 43.77 |
| Node / Native | 415.7 | 416.7 | 50.2 | 185.1 | 1.77 | 9.07 | 12.86 | 43.46 |
| QuickJS / SDK | 405.8 | 433.2 | 53.2 | 188.0 | 3.04 | 14.29 | 16.65 | 51.55 |
| QuickJS / Wasm | 442.1 | 459.2 | 51.0 | 185.4 | 6.68 | 12.39 | 19.52 | 60.66 |
| QuickJS / Native | 424.1 | 436.5 | 50.4 | 184.1 | 3.23 | 11.88 | 18.10 | 58.57 |

### What changed the result

Each row compares three full runs in order: the [indexed control](#indexed-control),
the compact bridge with `--guest-codec`, and the compact bridge with Node
host CBOR. All three use inline payloads. The middle run adds pooling, explicit release, compact writer
frames and redundant-call elimination together. The last run moves CBOR
out of each Node realm, copying the projected values at the realm boundary.
All three used the same compiled workflow bundle and matched per-variant
work fingerprints. These are separate runs; the SDK controls also varied.

| Guest / engine | One (ms) | Fan-out (ms) | Full timer (ms) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Node / SDK | 2.71 → 2.78 → 2.45 | 14.22 → 13.82 → 12.72 | 252.73 → 203.06 → 259.03 | 319.5 → 318.3 → 313.9 |
| Node / Wasm | 2.84 → 2.57 → 1.71 | 20.38 → 14.07 → 11.13 | 44.19 → 41.12 → 35.12 | 440.5 → 474.1 → 457.8 |
| Node / Native | 2.21 → 2.20 → 1.39 | 13.54 → 13.41 → 10.73 | 41.02 → 38.75 → 34.88 | 452.4 → 452.7 → 416.7 |

Every pooled worker served 1,575 leases across warm-ups and timed runs
with four Rust Wasm instances. The idle pool ended at 6.25 MiB of linear
memory. Each guest still got a fresh VM. All 42 sessions in each warm
fan-out probe reused instances. Node/Wasm acquisition time for that case
fell from 2.453 ms to 0.005 ms, with another 0.027 ms spent on release.

### Wasm reuse tradeoff

A fourth full run switched only `--fresh`. The binaries, workload
fingerprints, decision counters, calls and frame sizes matched the pooled
inline-payload run.
Fresh instances can lend out an output view; pooled instances copy replies
before returning them. The comparison includes that ownership cost.

| Wasm guest | Fan-out p50 ms, fresh → pooled | Fan-out CPU ms | Timer p50 ms | Peak RSS MiB |
| --- | ---: | ---: | ---: | ---: |
| Node | 17.25 → 11.13 | 32.55 → 14.14 | 35.11 → 35.12 | 439.9 → 457.8 |
| QuickJS | 21.97 → 15.40 | 39.53 → 19.52 | 50.94 → 49.23 | 432.9 → 459.2 |

Pooling cut fan-out latency by 35% with Node and 30% with QuickJS.
It showed no memory saving. Peak RSS rose by about 18 and 26 MiB,
respectively. Process peaks varied even for unchanged native controls
(by 16–18 MiB between medians), so these differences are not a direct
measurement of the pool's allocation.

### Bridge traffic with inline payloads

Both bindings and both guests produced the same per-workflow counts.
The indexed control and the compact adapter use the same incremental
step index. `Calls` counts `advance`, not instance acquisition or reset.
`Bytes` includes both directions; `Writer` is the subset for `LW` and `LT`.

| Case | Calls, indexed → compact | Bytes, indexed → compact | Writer bytes, indexed → compact |
| --- | ---: | ---: | ---: |
| One | 30 → 24 | 4,936 → 3,207 | 2,184 → 1,013 |
| Chain | 353 → 214 | 61,600 → 34,563 | 24,176 → 11,244 |
| Fan-out | 238 → 204 | 74,303 → 63,843 | 12,471 → 5,847 |
| Hook | 63 → 49 | 12,664 → 9,123 | 3,964 → 1,965 |
| Binary | 30 → 24 | 463,649 → 461,920 | 2,188 → 1,017 |
| Timer | 1,856 → 1,151 | 398,993 → 263,563 | 120,566 → 56,943 |

For the timer, 705 fewer queue-planner calls came from empty timer scans,
reads without speculative overlap and reuse of byte-identical pure decisions.
All 623 writer calls remained. Compact fields saved 63,623 writer bytes.
The binary case still spends almost all its traffic on transferring values.

**Node guest bridge times in ms**, median of nine separate probes per row.
The transport control uses the same frame sizes. Host CBOR now includes
the Node guest's activation and reply, so its scope differs from the
indexed control. See [memory and bridge probes](#memory-and-bridge-probes).

| Case / binding | Setup | Release | Control | Advance | Host CBOR |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chain / Wasm | <0.001 | 0.004 | 0.043 | 0.353 | 0.486 |
| Chain / Native | 0.003 | 0.003 | 0.083 | 0.353 | 0.503 |
| Fan-out / Wasm | 0.005 | 0.027 | 0.039 | 0.458 | 0.486 |
| Fan-out / Native | 0.034 | 0.019 | 0.075 | 0.418 | 0.476 |
| Timer / Wasm | 0.001 | 0.020 | 0.212 | 2.132 | 2.357 |
| Timer / Native | 0.010 | 0.011 | 0.392 | 2.040 | 2.309 |

## Indexed control

<details>
<summary>Earlier full measurement with fresh Wasm and named frames</summary>

On this local run, the Node guest with native Rust had the lowest median
for sequential work and hook approval. Shipping QuickJS had the fastest
fan-out and cold timer delivery. Native Rust with the Node guest had a
larger process memory footprint than the Node SDK. These are comparisons
of complete stacks, including their different VM scheduling strategies.

Apple M3 Max, macOS arm64, Node 24.24.0, Rust 1.93.1, SDK base `ae05cefa9`.
Each cell below is **p50 / p95 in milliseconds**, from 60 timed workflows
in three processes per variant. Each process warmed up five times per
workload. The Rust rows use the incremental step index and lazy writer,
with `--fresh --named-frames --all-decisions --guest-codec --inline-payloads --sdk-codec` for the bridge.
`Native` is the napi-rs bridge. The Rust QuickJS guest runs under the Node
delivery loop; the QuickJS SDK row uses the shipping QuickJS delivery loop.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Timer, whole run |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 2.71 / 4.02 | 46.74 / 67.64 | 14.22 / 17.14 | 6.39 / 7.98 | 4.64 / 7.19 | 252.73 / 303.06 |
| Node / Wasm | 2.84 / 4.85 | 9.16 / 12.27 | 20.38 / 27.38 | 5.11 / 7.37 | 5.54 / 7.13 | 44.19 / 69.64 |
| Node / Native | 2.21 / 2.97 | 8.38 / 10.17 | 13.54 / 16.85 | 4.02 / 4.77 | 5.26 / 6.97 | 41.02 / 64.79 |
| QuickJS / SDK | 2.35 / 4.29 | 10.05 / 13.58 | 12.89 / 18.55 | 5.02 / 7.54 | 5.19 / 6.65 | 46.49 / 66.73 |
| QuickJS / Wasm | 3.29 / 5.61 | 10.58 / 14.41 | 23.32 / 28.63 | 5.63 / 7.40 | 5.50 / 7.53 | 55.41 / 76.16 |
| QuickJS / Native | 2.83 / 4.12 | 10.53 / 13.88 | 17.03 / 24.13 | 5.32 / 7.00 | 5.88 / 7.62 | 53.01 / 77.00 |

**Serial completions per active second**, including the start and all
deliveries. The last two columns isolate median milliseconds from the
timer wake to entering the final step and returning the final response.

| Guest / engine | One | Chain | Fan-out | Hook | Binary | Timer | Wake → body | Wake → response |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 344.6 | 20.8 | 70.9 | 151.7 | 199.3 | 4.0 | 13.14 | 13.79 |
| Node / Wasm | 322.4 | 104.4 | 48.2 | 183.3 | 177.9 | 20.2 | 7.55 | 7.97 |
| Node / Native | 414.0 | 116.1 | 72.3 | 239.3 | 188.2 | 22.8 | 6.90 | 7.27 |
| QuickJS / SDK | 377.2 | 95.3 | 75.1 | 187.0 | 189.9 | 20.0 | 4.87 | 5.18 |
| QuickJS / Wasm | 281.2 | 91.2 | 43.2 | 168.4 | 169.9 | 17.1 | 12.16 | 12.67 |
| QuickJS / Native | 337.7 | 92.5 | 54.6 | 181.0 | 166.5 | 17.3 | 11.79 | 12.25 |

**Process memory (MiB)** and selected **median CPU times (ms)**. Native
Rust with Node reduced elapsed time and CPU time for the chain, but used
more CPU than the SDK for a single step. The Node SDK yields to host
timers to check for VM idleness. The experimental Node guest drains its
own microtask queue. The latency ratios do not isolate Rust execution speed.

| Guest / engine | Loaded RSS | Final RSS | Peak RSS | Final JS heap | CPU one | CPU chain | CPU fan-out | CPU timer |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Node / SDK | 167.1 | 318.0 | 319.5 | 50.4 | 1.75 | 31.69 | 12.95 | 151.96 |
| Node / Wasm | 181.7 | 433.4 | 440.5 | 50.6 | 8.39 | 13.25 | 37.44 | 56.04 |
| Node / Native | 180.1 | 450.3 | 452.4 | 50.3 | 2.75 | 11.96 | 16.06 | 53.67 |
| QuickJS / SDK | 165.8 | 399.5 | 448.2 | 53.2 | 3.17 | 14.26 | 16.26 | 54.13 |
| QuickJS / Wasm | 181.3 | 402.7 | 425.4 | 50.3 | 9.60 | 15.40 | 39.28 | 67.12 |
| QuickJS / Native | 180.2 | 419.4 | 439.1 | 50.3 | 4.31 | 13.13 | 20.79 | 64.44 |

**Node guest bridge probes**, medians over nine extra runs per row. Times
are milliseconds per complete workflow. The control replays the frame
sizes only. `advance` includes the real transport, decoding and Rust work.

| Workload / binding | Sessions | Calls | Bytes | Setup | Control | Advance | Host CBOR |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Chain / Wasm | 3 | 353 | 61,600 | 0.134 | 0.065 | 0.618 | 0.609 |
| Chain / Native | 3 | 353 | 61,600 | 0.003 | 0.139 | 0.588 | 0.817 |
| Fan-out / Wasm | 42 | 238 | 74,303 | 2.453 | 0.041 | 1.053 | 0.696 |
| Fan-out / Native | 42 | 238 | 74,303 | 0.035 | 0.087 | 0.499 | 0.648 |
| Timer / Wasm | 6 | 1,856 | 398,993 | 0.323 | 0.303 | 3.299 | 2.990 |
| Timer / Native | 6 | 1,856 | 398,993 | 0.009 | 0.659 | 3.316 | 2.919 |

The shipping QuickJS handler used 16 World calls for the hook and 225 for
the timer, versus 17 and 234 on the Node delivery host. The binary case
returned identical 64 KiB values but its serialized event fingerprint
differed across the two delivery hosts. All six variants matched on logical
events, scheduled deliveries, body identities and outputs. All four Rust
variants also matched the Node SDK on physical fingerprints and World calls.

</details>

## Reproduce

Use the [workspace prerequisites](../README.md#run) and Node 24. From the
repository root:

```sh
pnpm exec turbo run build --filter=@workflow/world-sim --filter=workflow
node crates/bench/end-to-end.mjs --check
mkdir -p target/workflow-bench
node crates/bench/end-to-end.mjs > target/workflow-bench/end-to-end.json
node crates/bench/end-to-end-report.mjs target/workflow-bench/end-to-end.json
```

The opt-in `benchmark-check` job runs the full measurement. It publishes
the Markdown summary and uploads `benchmark.json` in the
`rust-core-benchmark-check` artifact. The wall times are descriptive;
the same correctness checks gate every timed and instrumented run.

`--check` runs one warm-up and one measured sample per case plus one bridge
probe per Rust case. The full run defaults to `BENCH_PROCESSES=3`,
`BENCH_WARMUPS=5`, `BENCH_ITERATIONS=20` and `BENCH_PROFILES=3`. These
are positive integers. Progress goes to stderr. The JSON includes toolchain
and machine details, hashes of the bundle and binaries, runtime settings,
raw samples, work fingerprints, memory snapshots, profiles and summaries.
`BENCH_LOG_SIZES` selects only timer workloads, with comma-separated prefix
lengths. `BENCH_BINARY_SIZES` instead runs the binary workflow at a list of
byte lengths up to 1 MiB. The following options change only the experimental
variants:

- `--fresh`: instantiate Rust Wasm per session instead of leasing a reset
  instance. The original unpooled adapter can borrow the response.
- `--fresh-quickjs`: rebuild the QuickJS runtime from bytecode instead of
  restoring the pre-application image. Both paths instantiate a new VM,
  evaluate the bundle and replay every activation. The guest-codec control
  always boots fresh.
- `--named-frames`: send every writer operation by field name (`LW`)
  instead of using `LT` tuples for common operations.
- `--all-decisions`: send repeated pure decisions, empty wait scans and
  reads without speculative overlap across the bridge.
- `--quickjs-guest-codec`: load CBOR into each QuickJS guest and relay
  binary frames instead of copying projected values through QuickJS-WASI.
- `--guest-codec`: use the guest codec on both Node and QuickJS.
- `--inline-payloads`: send full values for every live payload slot, including
  repeated binary inputs, results and guest activations.
- `--sdk-codec`: use TypeScript for durable `devl` frames. This is
  independent of `--guest-codec`, which controls activation CBOR.
- `--full-scan`: enable `--fresh --named-frames --all-decisions --guest-codec
  --inline-payloads --sdk-codec`, project every step event on each scheduling
  pass and open the writer eagerly. Use just the six flags for the indexed control.

For example, to see the cold timer delivery and memory figures without
printing every sample:

```sh
jq '.summary[] | {guest, binding, memory: .memory.finished, timer: .cases.timer}' \
  target/workflow-bench/end-to-end.json
```

To isolate the Wasm binding choice, repeat the same run with `--fresh`.
Check per-variant work fingerprints before comparing the reports:

```sh
node crates/bench/end-to-end.mjs --fresh > target/workflow-bench/fresh.json
jq -es 'map([.runs[] | {guest, binding, work: (.results | map_values(.work))}])
  | .[0] == .[1]' target/workflow-bench/{end-to-end,fresh}.json
```

## What runs

Each [worker](end-to-end-worker.mjs) loads one variant. Workers run serially
in rotating order. The two SDK controls import the ordinary built handler
without the Rust module hook. The other four use the [live host](live-host.mjs)
with Wasm or napi-rs and a Node or QuickJS guest. All four use the SDK's
Node delivery loop. The QuickJS SDK control uses its own delivery loop:
comparing it to a Rust QuickJS guest changes both the guest integration
and the orchestrator. The closest binding comparison holds the guest fixed.

The SDK runs with two inline slots, turbo enabled, run-ahead depth ten,
speculative decisions off, optimistic starts off and no parked QuickJS
cache. The [workbench](../../workbench/sim-world/workflows/index.ts) and
[additional fixtures](end-to-end-workflows.ts) are compiled once.

| Case | Work per sample |
| --- | --- |
| `one` | One inline step returning null |
| `chain` | 20 sequential increments |
| `fanout` | 20 parallel increments, two inline and 18 queued, then sum |
| `hook` | Reserve, externally resume an approval hook after suspension, settle |
| `binary` | Pass 64 KiB of deterministic bytes through one step and back |
| `timer` | 100 increments, a one-second virtual sleep and one increment on replay |

### Timing and checks

Start the wall and process CPU clocks immediately before `start()`. Stop
when the last delivery has returned and the queue is empty. Include the
start writes, queue encoding and leases, workflow activations, serialization,
World operations, retries if any, and terminal response. Advance virtual
`Date` to each scheduled wake. The simulator's scripted inter-delivery
settling sleeps are excluded; the SDK's own timers are real. The timer case
also reports the final delivery separately, to step entry and through its
response. That delivery starts from the committed history.

Compilation, loading binaries, fresh World setup, forced GC, the post-drain
turn and validation are outside the timed interval. Each run must finish
on the right VM with the expected hydrated output, no repeated body,
no World refusal, no leftover message and no simulator invariant violation.
The harness compares event identities and deliveries including queue keys
and virtual deadlines across controls. Within the Node delivery host it
also compares World call counts, physical order, consumption marks and
digests of serialized step inputs, results and final workflow output.

P50 and nearest-rank p95 pool the measured samples. The serial completion
rate is the sample count divided by total timed wall seconds. It measures
service time with one active workflow; it does not model saturation,
database latency or network transport. CPU includes all threads in the worker.

### Memory and bridge probes

Memory is per process. `loaded` follows imports and `finished` follows all
timed cases, before the profiling passes. Both follow forced GC. Each case
also records snapshots after warm-up and after its samples. RSS includes
the Node runtime, VM, native libraries, allocator and World. Peak RSS is
the OS high-water mark through that point, including validation and
warm-up. Memory summaries take medians across processes. The worker also
records V8 physical heap, physical young-generation space when available,
context counts, external and ArrayBuffer bytes.
These categories overlap. For pooled workers, `pool` reports cumulative
leases, instance constructions and idle linear memory before the separate
probes. It includes warm-ups. Idle bytes measure addressable Wasm memory,
not resident pages.

The Rust workers make extra validated runs after timing:

- `setupMs` times acquiring bridge sessions, including any Wasm instantiation.
  `releaseMs` measures closing them, including reset. `reuses` counts
  leases served from the idle pool. `sessions` counts every lease.
- `advanceMs` times actual bridge calls, including Rust logic, Rust CBOR and
  binding traffic. `routes` breaks this down by two-byte protocol prefix.
  `sessionKinds` counts the first route of each logical session;
  `dispatch` counts requests, bytes and projected rows by queue command.
- `codecMs` times the host's binding CBOR encoder and decoder. This includes
  activation decoding and reply encoding when the guest uses the host codec.
  It excludes guest-realm codecs, SDK durable serialization, indexing
  private binary views, realm copies and frame assembly. Its scope changes
  with `--guest-codec` and `--quickjs-guest-codec`.
- `guestSetupMs` covers fresh VM creation through bootstrap, argument
  import and bundle evaluation. `bootstrapRestores` counts VMs initialized
  from the QuickJS runtime image. `guestRunMs` covers the guest entry points,
  realm copies, job drains and reply extraction. `guestDisposeMs` times
  teardown. Each guest must be disposed and each activation must have a
  matching Rust reply call. With inline payloads the binary entry point
  can include host codec work, so these counters can overlap.
- `wake` records counter deltas within one timer probe, from wake to the
  first body entry. After *n* committed steps, it requires one fresh VM and
  *n* + 2 activations: start, all *n* settlements and the timer. Its `ms`
  includes probe overhead. Use `timerToBodyMs` for primary wake latency.
- `controlMs` measures warmed transport using the same ordered input and
  response lengths. The simulator-only `LC` route accepts a big-endian
  response length followed by padding and allocates a zeroed response.
  It uses one empty session with preallocated inputs. This is a transport
  control, not a measurement of all serialization or an estimate to subtract
  from the timed runs.

## Step analysis traffic

The original queue adapter projected the entire physical step history twice
per suspension, once for the run-ahead gate and again for dispatch. The
incremental adapter reuses a result within a pass and sends only appended
metadata to `StepIndex` on later passes. The Node host still checks prefix
identity in JavaScript. These counts describe bridge traffic, not the
asymptotic cost of the entire workflow.

```sh
BENCH_LOG_SIZES=20,50,100,200 BENCH_PROCESSES=1 BENCH_ITERATIONS=1 \
  BENCH_WARMUPS=1 BENCH_PROFILES=1 node crates/bench/end-to-end.mjs \
  --fresh --named-frames --all-decisions --guest-codec --inline-payloads --sdk-codec > indexed.json
BENCH_LOG_SIZES=20,50,100,200 BENCH_PROCESSES=1 BENCH_ITERATIONS=1 \
  BENCH_WARMUPS=1 BENCH_PROFILES=1 node crates/bench/end-to-end.mjs --full-scan > full.json
```

These separate probes count both directions of the `steps` or `openSteps`
command, including the control frames. Both bindings and both guests
produced the same counts. Every prefix is processed once in the initial
delivery and again in the cold timer delivery.

| Steps before wait | Full rows | Indexed rows | Full bytes | Indexed bytes |
| ---: | ---: | ---: | ---: | ---: |
| 20 | 920 | 80 | 117,104 | 6,171 |
| 50 | 5,300 | 200 | 673,600 | 15,351 |
| 100 | 20,600 | 400 | 2,617,100 | 30,651 |
| 200 | 81,200 | 800 | 10,319,648 | 61,324 |

At 100 steps, `steps` alone accounted for 2,617,100 of the original
2,985,442 bytes transferred. With the index, `openSteps` accounted for
30,651 of 398,993 bytes. The remaining traffic includes the real cold
replay, workflow activations, writer decisions and other queue commands.

The fan-out exposed a different cost. The initial trace created 77
bridge sessions: 37 queue planners, 37 writers and three workflow engines.
A queued step writes its own events out of band, and a redundant wake can
finish without an in-band write. Deferring writer construction until its
first operation cut that to 42 sessions, including just two writers.

### Before and after

Two separate full runs used the same compiled bundle (SHA-256 prefix
`b280f4ceca5a`) and matched each variant's work fingerprints. Each run
included 2,160 timed workflows. Values are **median ms, before → after**
the index and deferred writer changes together. The SDK controls also
varied between runs, so small deltas are inconclusive.

| Guest / engine | Chain | Fan-out | Timer |
| --- | ---: | ---: | ---: |
| Node / SDK | 42.15 → 46.74 | 14.33 → 14.22 | 216.03 → 252.73 |
| Node / Wasm | 11.04 → 9.16 | 23.66 → 20.38 | 72.91 → 44.19 |
| Node / Native | 9.67 → 8.38 | 14.17 → 13.54 | 71.40 → 41.02 |
| QuickJS / SDK | 10.80 → 10.05 | 13.56 → 12.89 | 49.20 → 46.49 |
| QuickJS / Wasm | 12.46 → 10.58 | 24.93 → 23.32 | 87.25 → 55.41 |
| QuickJS / Native | 12.06 → 10.53 | 18.55 → 17.03 | 82.26 → 53.01 |
