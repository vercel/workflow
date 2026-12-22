# Rust Worlds

Implement each official World once in Rust behind a language-neutral World contract, so every language SDK loads the same implementation in its own process. This document is the proposed design and the plan for reaching it.

## Using and maintaining this plan

This is a working guide for successive agents and reviewers. Keep it aligned with accepted decisions and executable evidence as the work progresses.

Before a slice, read this plan and inspect the current code and tests. Each topic in [[plan#Design#Decisions]] is marked decided, proposed or open; a planned milestone does not establish readiness. Select the next bounded gap and state its acceptance criteria in the PR.

When a decision changes, revise the affected guidance in the same PR, with its consequences for dependencies, compatibility and rollout. Replace superseded recommendations instead of accumulating alternatives. Settle a proposed or open topic in the PR that first depends on it, and explain the choice for review. Routine implementation choices inside decided boundaries need no design discussion.

As work lands, move what is implemented into a component document listed in [[rust]] and leave a link here. Keep permanent knowledge with its authority under [[development#Knowledge ownership]]. Chronological progress belongs in PRs.

Retire this plan when delivery and adoption decisions are resolved. Move lasting guidance to maintained documents, then delete this file with its index entry and incoming references.

## Problem

Supporting another language today means rewriting every World in it. The contract is a TypeScript interface, and each World is an npm package loaded into the application process.

- **One implementation per backend per language.** Two languages and three official Worlds already make six implementations, and community Worlds do not cross languages at all.
- **A TypeScript-shaped contract.** [[packages/world/src/interfaces.ts#World]] is written in promises, `Request` and `Response`, `ReadableStream`, `AbortSignal` and `Date`, and validated by zod schemas. No other language can implement or call it as defined.

The Python SDK shows the cost, as [vercel-py#599](https://github.com/vercel/vercel-py/issues/599) reports: it has no Postgres World and no public World interface, its local World writes a layout the CLI and web UI cannot read, and its supported spec version trails TypeScript's.

## Goals and constraints

The goal is one World implementation per backend that every language SDK uses, defined by a contract no single language owns.

- Any SDK, the CLI and the web UI can read and operate on runs created from any language.
- TypeScript types are generated from the contract like any other language's.
- A single run that mixes languages is the end state. This design must not block it and does not deliver it.

Language SDKs keep compilation, workflow replay and step execution; Rust holds World implementations only. How a World persists its data and how payloads are encoded across languages are outside the contract.

A World runs inside the application process in every environment, including function platforms with nowhere to run a sidecar. Loading one must not start a child process or need a separate service; threads are acceptable. Existing TypeScript Worlds keep working for TypeScript workflows.

## Design

The contract is a set of named operations with serialized request and response messages. How those bytes reach a World is a separate layer, so one model, one implementation and one set of generated types serve every host.

A host SDK loads a World as a dynamic library and starts it. The library serves the contract over HTTP on a loopback port, guarded by a token only the host holds, and the SDK calls it through a client generated from the same model. No World operation crosses a language binding.

### Decisions

Each topic below has its own section. Decided topics guide implementation; proposed ones are defaults awaiting review; open ones are settled in the PR that first depends on them. A leaning is the choice to build on until its open cost is settled.

| Topic | Direction | Status |
| --- | --- | --- |
| Shared implementation | Each official World is written once in Rust and loaded by every SDK. Replay stays in each SDK. | Decided |
| Contract level | Today's World interface and semantics, without its JavaScript types. Storage format is not part of it. | Decided |
| Model | Smithy, serialized as RPC v2 CBOR. | Decided; shown for Rust and TypeScript, not yet for Python |
| Library interface | Three exported functions, `wf_world_abi_version`, `wf_world_start` and `wf_world_stop`, and one generic loader per language. | Decided; signatures open |
| Transport | A started World serves the model's protocol over HTTP on a loopback TCP port, guarded by a token. The same server can listen on a network. Direct calls over FFI may follow as an optimization. | Current leaning; its permission cost is unsettled |
| Queue | Part of the contract. The first SQLite milestone keeps the TS queue. | Decided; delivery into a host is open |
| Distribution and signing | One language-neutral binary per World and platform, wrapped for npm and PyPI. | Decided; not started |
| Existing TypeScript Worlds | A shim keeps them working for TypeScript workflows. Official Worlds move to Rust. | Proposed |
| Versioning and conformance | Per-run spec versions and fail-closed capabilities stay. Conformance runs once per World. | Proposed |
| Payload encoding, Vercel World | Left open; neither blocks the SQLite World. | Deferred |

### Contract

The contract keeps the level of [[packages/world/src/interfaces.ts#World]]: runs, steps, events, hooks, streams and the queue, with their current semantics. Only what ties it to JavaScript changes.

| Today | In the contract |
| --- | --- |
| Promise-returning methods | Operations with a request and a response message |
| `ReadableStream` for live reads | Pull-based chunk reads with a cursor |
| `AbortSignal` | Canceling the request in flight |
| Named error classes | Error shapes with stable names; each language generates its exception types |
| zod schemas | Constraint traits in the model |
| `Request` to `Response` queue handler | The message and metadata handler stays; the HTTP wrapper becomes a codec |
| `require()` loading and `globalThis` state | Library loading through the SDK's loader; state owned by the World instance |

Keeping the high level lets a World keep backend-specific optimizations, such as arbitrating an event slot inside one SQL statement, and keeps the shim for existing Worlds thin.

Application payloads stay opaque bytes. Every conversion between the model and an SDK's types must keep absent values, nulls, timestamps and binary values distinct. Errors are typed and map explicitly to SDK errors, and a caller can always tell a definite refusal from an uncertain outcome.

Storage format stays private to a World. Cross-language reads work because each backend has one implementation that every language loads. Two implementations of one backend must not write to the same store unless their layouts are deliberately kept compatible, as the [[plan#SQLite World]] keeps them during migration.

### World model

The contract is a Smithy model, and RPC v2 CBOR is its wire protocol. The model itself carries no protocol traits; a separate projection applies the protocol.

The model starts from the proposal in [#3611](https://github.com/vercel/workflow/pull/3611): one `World` service whose operations follow the TS contract, traits that mark optional and local-only operations, and the runtime's queue consumer as a second service. Named errors are error shapes, cursor pagination and idempotency keys use Smithy's traits, and event types are a union. An operation reports the spec version, the capabilities and which optional operations exist, because a caller cannot inspect method presence across a transport.

[RPC v2 CBOR](https://smithy.io/2.0/additional-specs/protocols/smithy-rpc-v2.html) was chosen because the smithy-rs server generator and the TypeScript, Python and Go client generators support it without AWS-specific code. A request is an operation name and a CBOR body, and bytes travel without Base64.

Rust contract types, their runtime schemas and the server come from [smithy-rs](https://github.com/smithy-lang/smithy-rs); the TypeScript client comes from smithy-typescript. Generated code is kept in the repository, so building needs neither the Smithy CLI, which runs on the JVM, nor network access.

The zod schemas in `@workflow/world` remain the definition of the current interface, for existing TypeScript Worlds and the [[plan#Design#Existing TypeScript Worlds|shim]]. They resemble the model but do not map to it one to one, so neither is generated from the other.

The experiment in [[plan#Evidence and prior work]] found these generator constraints:

- RPC v2 CBOR has no document types. Free-form JSON members become a blob of JSON text marked with its media type.
- A smithy-rs server checks constraints before the handler runs and requires its validation error to be modeled on the service.
- A streaming blob is buffered whole, so live stream reads are pull-based operations.
- The Rust and TypeScript generators need different versions of Smithy's protocol traits, so each has its own build file.
- The smithy-rs runtime crates need Rust 1.94.1, above the workspace minimum in [[Cargo.toml]]. Raising it is accepted.

The model predates parts of the TS contract on `main`. Reconcile it with [[packages/world/src/interfaces.ts#World]] and [[packages/world/src/interfaces.ts#WorldCapabilities]] before implementing an operation, and agree model changes with the model's authors.

### Library interface

A World is a dynamic library that exports three functions. Each language SDK ships one generic loader that can load any World library, so no World carries code for a host language.

| Function | Purpose |
| --- | --- |
| `wf_world_abi_version` | Returns the version of this interface, which a loader checks before it calls anything else |
| `wf_world_start` | Takes the World's configuration, starts an instance that serves the contract, and returns it with the port and token in [[plan#Design#Connection]] |
| `wf_world_stop` | Lets requests in flight finish, then releases the instance and its threads |

C is the calling convention only: it is the one layer every language's foreign-function interface reaches. A helper in the server crate exports the functions for a World, so no World author writes C.

The interface version covers only what the functions themselves define: their signatures, the configuration's encoding and what a start returns. The contract version and capabilities travel over HTTP instead, as [[plan#Design#Versioning, capabilities and conformance]] describes.

- The library owns its async runtime and threads and never calls into the host.
- A panic never crosses the boundary.
- A forked child must start its own instance. This matters for prefork Python servers.
- Trace context travels with each request.

The Node loader is one N-API addon that opens a library by path, calls the functions and hands the port and token to JavaScript. The Python loader uses `ctypes` or `cffi`, with no compiled extension. A host loads only the World it selected, and a third-party Rust World loads the same way as an official one.

Exact signatures are open: the configuration's encoding and how a failed start reports its reason.

A napi-rs or PyO3 binding inside each World was rejected. It gives the nicest host integration, but every World must then be built and packaged once per language.

### Connection

A started instance listens on a loopback TCP port that the operating system picks. `wf_world_start` returns the port with a token generated for the instance.

The host's HTTP client dials `127.0.0.1` on that port and sends the token with every request.

Any process on the machine can reach a loopback port, so the token is what admits a caller. The server refuses a request without it before any World code runs. The token exists only in the memory of the library and its host: it is never written to disk, the environment or a log.

This is the form that asks the least of a host's code. Every HTTP client in every language dials a TCP address, opens as many connections as its concurrent calls need and sets a header; the generated clients run unchanged, and no platform needs its own code path. A call costs more than over a local socket, which is accepted for the first version.

Two local-socket forms were weighed and set aside:

- **Unix sockets and named pipes.** A dialable local endpoint needs a different form on each system: an abstract socket on Linux, a socket file on macOS, which has no abstract sockets and can leave the file behind, and a named pipe on Windows. That is more code and more platform-specific failure modes for little gain in speed.
- **Anonymous socket pairs.** They leave nothing behind and nothing else can reach them, but each pair is one connection and HTTP/1.1 carries one request at a time. The library would export a fourth function to hand out pairs, every host would wrap a descriptor into its HTTP client, and Windows has no socket pairs. HTTP/2 on one pair would avoid the function at the price of a more complex client.

Calls that bypass HTTP are a possible second stage, for hosts where the per-call cost matters and the environment is under our control. Direct calls over FFI would add to this interface, not replace it, and must first solve concurrent asynchronous calls, coordination between the host's runtime and the library's, and callbacks.

How the token travels is open: as a header the SDK sets, or through an authentication scheme declared on the protocol projection so that generated clients send it themselves.

#### Permissions

A process reaching a World inside itself should need no network permission, and with a loopback port it sometimes does. This cost is not settled: the loopback port is the current leaning, not a final choice.

An ordinary process needs nothing: in a terminal or a container, including a container without a network, it listens on loopback and connects to it freely. System firewalls prompt for listeners on other interfaces, not on loopback. Function platforms are expected to behave the same.

Environments that meter network access count the port as network access, although both ends are one process:

- **Permissioned runtimes.** Deno requires `--allow-net` for the connection, on top of the `--allow-ffi` that loading the library needs. Node's permission model requires `--allow-net` from Node 25, on top of `--allow-addons`.
- **Sandboxes that deny network access.** The macOS App Sandbox refuses the bind and the connection without its network entitlements. The sandboxes that coding agents run commands in refuse them unless local binding is allowed.

A Unix socket or a named pipe would not avoid the grant: both runtimes and a sandbox profile that denies network access refuse them too, though the App Sandbox allows a socket inside the app's own container. An anonymous socket pair passes such a profile, and a direct call needs no grant anywhere.

The requirement is new only where the SDK uses no network today. The local and Postgres queues already send HTTP to the app's own port, but [[packages/vitest/src/index.ts#setupWorkflowTests]] registers an in-process handler, so workflow tests on the TS local World need no network for delivery.

When a bind or a connection is refused, the error names the cause and the permission that would allow it. Confirm it in each claimed environment, function platforms and Windows included.

### Remote transport

The same generated server can listen on a network address, as a standalone executable or a container built from the same crates. It is optional; a loaded library stays the default in every environment.

It serves a language before its loader exists, deployments that prefer a separate service, and community World authors who implement the Smithy service in another language. Both transports are HTTP over TCP carrying the same messages, so they share the server, the clients and their tests. They differ in where the server listens and how a caller is authenticated.

### Queue

The queue is part of the contract: [[packages/world/src/queue.ts#Queue]] carries over member by member, losing only its HTTP and JavaScript types. The model already holds enqueueing and the runtime's delivery handler.

Delivery stays at-least-once. A World honors `delaySeconds` and `idempotencyKey` and keeps `messageId` stable across redeliveries. Queue name prefixes, payloads and the handler's metadata keep their current definitions.

The first SQLite milestone does not move the queue. Its Node package composes the TS in-memory queue with Rust storage and streams, the smallest step to a complete World for the TS SDK; the [[plan#SQLite World]] section has the details.

That is a stage, not the end state. Another language's SDK can run workflows on a Rust World only once that World's queue is behind the contract, or by composing a queue of its own in the same way.

Moving a queue into Rust needs a design for delivery, because a World that never calls into its host cannot invoke the SDK's handler. Settle it before the first Rust queue, along with whether [vercel/vercel-rs#32](https://github.com/vercel/vercel-rs/issues/32) supplies the shared embedded queue. The candidates:

- An HTTP request to the app's route, as the TS local queue sends today.
- Deliveries the SDK pulls through an operation and answers with the handler's result.
- A listener the SDK opens for the model's consumer service, which the World calls.

### Distribution and signing

A World ships as one dynamic library per platform with no language-specific code. The loader takes a file path; how the file arrives is a separate, replaceable step. None of this is started.

- Official Worlds wrap the same binaries as data-only npm packages, with per-platform optional dependencies, and as PyPI platform wheels. Community Rust Worlds publish binaries that the Workflow CLI fetches at build time and pins by hash in a lockfile.
- Targets are Linux x64 and arm64 for glibc and musl, macOS x64 and arm64, and Windows. Dependencies, TLS included, are linked statically.
- Nothing downloads at install time; many organizations disable install scripts.
- Native files cannot be bundled. Each framework integration must treat the library as external and copy the right platform's file into the deployment output.
- Official Worlds are signed on macOS and Windows. Every World is verified by lockfile hash and build provenance, which an OS signature does not replace.

### Existing TypeScript Worlds

A shim adapts any World written against the current TypeScript interface to the contract inside the TS SDK. It is written by hand against the zod-based interface and serves TypeScript workflows only.

Community Worlds can stay on the shim indefinitely. Official Worlds are reimplemented in Rust, and at the end state the TS SDK loads them through the Node loader with no shim involved, which the storage rule in [[plan#Design#Contract]] depends on.

These defaults are proposed and not yet reviewed:

- The contract arrives as a new spec version, and a run keeps the version it was created under.
- In-flight runs continue in place.
- A Rust World adopts its TS counterpart's storage layout, so both can coexist during migration.
- A missing World library fails with an error that names the platform and the fix.

### Versioning, capabilities and conformance

Each run records its spec version, and capabilities fail closed: an absent flag means unsupported. The defaults below are proposed and not yet reviewed.

- A World reports the contract version it implements and its capabilities through the model's `GetWorldInfo` operation, so a loaded library and a remote server answer the same way. The operation reports the spec version and capabilities today; the contract version is to be added.
- `wf_world_abi_version` covers only the [[plan#Design#Library interface]]. A loader refuses a library whose interface version it does not know, before starting it.
- Rust Worlds add one capability for cross-language use; shimmed TypeScript Worlds do not declare it.
- One version line is kept until mixed-language runs are designed.
- CI checks the model for backward-incompatible changes.
- The World-level conformance suite runs once per World, through the served protocol, and again over the remote transport. Each language tests only its loader: round trips, concurrent calls, cancellation, error mapping, a refused request without the token and behavior after `fork`.
- Shimmed TypeScript Worlds keep the current TypeScript suite.

### Deferred topics

Two topics are left open, and neither blocks the SQLite World.

- **Payload encoding.** A World treats workflow inputs, step results and hook payloads as opaque bytes. Cross-language calls need a defined value model, proposed as a sibling contract versioned separately. The compression and encryption envelope belongs to the same discussion.
- **Vercel World.** Either a Rust World library calls the existing Vercel API like any other World, or the Vercel backend serves the contract's protocol and each SDK uses its generated client with no native binary. A Rust client of the existing API must preserve what [[packages/world-vercel/src/index.ts#createWorld]] does for encryption, capability negotiation, error classification, retry identities, transport shutdown and [[architecture#Architecture notes#Trace context propagation (world-vercel HTTP requests)|trace propagation]]. A retry after an explicit refusal is not the same as a retry after a response was lost following a possible commit.

## Rollout

The work is staged so that the riskiest assumptions are tested first and the first shipped World is the simplest one. No dates are set.

1. **Foundation.** Bring in the model, the generated code, the World trait, the server and the Node loader, with one operation end to end.
   - Exit: the open items in [[plan#Design#Library interface]] and [[plan#Design#Connection]] are settled on evidence.
   - Exit: Rust, TypeScript and Python exchange the model's messages with a loaded World.
2. **SQLite World.** Port the TS local World's storage and streams, then expose the World to the TS SDK with the TS queue.
   - Exit: the TS SDK runs workflows on the Rust SQLite World, and the CLI and web UI read its runs.
3. **Queue and second language.** Put the queue behind the contract and build the shim.
   - Exit: the TypeScript and Python SDKs run workflows on the same World library, and each side's tools inspect the other's runs.
   - Exit: one existing TypeScript World runs unchanged through the shim.
4. **Postgres World and distribution.** Add the Postgres World, the standalone server, CLI fetch with a lockfile and the community CI template.
   - Exit: a Python application self-hosts on Postgres, including on a function platform.
5. **Retirement and follow-ups.** Remove the legacy official TypeScript Worlds. Decide the Vercel World approach. Start the payload encoding and mixed-language run designs.

### Readiness stages

Each backend advances through its own stages; completing every backend is not a prerequisite for using the first. Rust and TypeScript implementations coexist until the last stage.

| Stage | Expected behavior |
| --- | --- |
| Development | Rust components and private harnesses grow in small PRs. TS implementations keep serving users. An incomplete World declares a spec version that [[packages/core/src/runtime/world-compatibility.ts#assertWorldSupportsRuntimeProtocol]] rejects, so no SDK runs workflows on it. |
| Functionally complete | A reviewed parity inventory covers the target TS World's operations, supported run formats, capabilities, configuration and lifecycle, and the Rust World passes the matching acceptance checks. |
| Selectable | The TS SDK can explicitly select the Rust World. Configuration, supported environments, persisted-data compatibility and switching are documented and tested. |
| Default | Operational use shows reliability, installation compatibility and representative performance. A separate reviewed change makes the Rust World the default for its environment, with a tested rollback. |
| Sole implementation | The TS implementation of that backend is removed. |

Keep a short readiness summary in each backend's section: parity inventory, entry point, test evidence and next gap, with planned and verified behavior marked apart. Optional capabilities the target TS World lacks do not become requirements because another backend has them, and any intended difference from the contract needs explicit review.

Coexistence does not imply mid-run handoff or concurrent ownership of the same work. Define data, queue and execution ownership when switching, including rollback. Never switch implementations silently after a failed operation whose commit outcome may be unknown.

## Layout

Pure Rust libraries live under `crates/`, the model under `idl/` and host packages under `packages/`. This layout is proposed; confirm it in the PR that first adds each directory.

| Directory | Rust crate | npm package | Contents |
| --- | --- | --- | --- |
| `idl/world` | — | — | The Smithy model, its protocol projection and the generation script |
| `crates/world-sdk` | `workflow-world-sdk` | — | Generated contract types, schemas and server |
| `crates/world` | `workflow-world` | — | The trait a Rust World implements, over the generated types |
| `crates/world-server` | `workflow-world-server` | — | Serves any World over HTTP and exports the library interface |
| `crates/world-sqlite` | `workflow-world-sqlite` | — | The SQLite World |
| `crates/world-postgres` | `workflow-world-postgres` | — | The Postgres World |
| `packages/world-idl` | — | `@workflow/world-idl` | Generated TypeScript client |
| `packages/world-rust` | `workflow-world-node` | `@workflow/world-rust` | The Node loader and the TS side of each loaded World |

A pure Rust library lives in `crates/<name>/` as crate `workflow-<name>`. The dependency direction is World, then trait, then generated types, with the server beside the trait. A backend crate depends on no host language or loader and also serves Rust consumers directly, such as a future Rust CLI.

Introduce each crate when work on it starts; avoid empty placeholders. Extract shared behavior when a second backend shows the need, not as a generic SQL or transition-engine crate upfront. SQLite implementation details must not become requirements of the Postgres or remote Worlds.

The trait has one method per operation and is asynchronous, so database-backed and remote Worlds share it. It grows with the operations Rust Worlds implement; an operation without a handler answers with the server's internal failure.

Each World library carries its own copy of the server, runtime and generated types. The duplicated size is accepted: a process normally loads one World.

New crates join the workspace that [[rust#Workspace]] describes. Its release profile is tuned for the compiler plugin, so decide how native libraries' profiles coexist with it, and validate any toolchain or profile change in its own PR, preserving the existing compiler targets.

Two layout questions are open: whether a backend crate builds its library as a second crate type or through a thin wrapper crate, and whether the generated TypeScript lives in its own package or behind an entry point of `@workflow/world`. Either way, the place where a World is handed to the server stays easy to find in that World's crate.

## SQLite World

The SQLite World ports `@workflow/world-local`, the TS local World, and is the first Rust World. Port its behavior instead of designing a new backend. Readiness: not started.

Start from [[packages/world-local/src/index.ts#createWorld]] and its tests, and match its defaults: [[packages/world-local/src/config.ts#Config|configuration]], data location ([[packages/world-local/src/db/index.ts#DATABASE_FILE_NAME]] in the data directory) and the SQLite settings applied by [[packages/world-local/src/db/index.ts#Database]]. Record the reason for any divergence in the PR that introduces it.

- **On-disk format.** Use the TS format defined by [[packages/world-local/src/db/schema.ts#migrate]] and [[packages/world-local/src/db/codec.ts#encode]], so TS and Rust share one database file. The implementation PR proves that in both directions and across processes. While both share a file, the format is one compatibility unit: a change to the TS format, such as an appended migration, must be ported before the two can share a file again, and a shared-file test fails until it is. One codec driven by the model's runtime schemas reads and writes the stored documents, so the crate holds no copy of any entity's shape.
- **Transactions.** An accepted event and every projection it changes commit together. Preserve slot allocation, idempotency, hook ownership and resume deduplication, fences, pagination, retention, tag scoping and the capability semantics of the supported run formats.
- **Connections.** Preserve what callers observe when the database behind [[packages/world-local/src/db/index.ts#databaseFor]] is closed, reopened or replaced. The storage PR settles concrete connection management and explains any difference.
- **Blocking.** The TS local World calls SQLite synchronously, and the Rust storage code does the same, kept off the thread that serves connections. Under write contention [[packages/world-local/src/db/index.ts#Database#transactAsync]] tries `BEGIN IMMEDIATE` without waiting, then yields and retries within a timeout. Match what callers observe; the first write PR settles where the retry runs.
- **Queue.** `@workflow/world-rust` keeps [[packages/world-local/src/queue.ts#createQueue]] in TS, with the queue's storage reads going through the Rust World, and owns restart recovery and shutdown as the TS `createWorld` does. [[packages/world-local/README.md]] explains the storage and queue split. Rust storage alone is an internal milestone, not a complete World; [[plan#Design#Queue]] covers what follows.

## Postgres World

Postgres follows SQLite, reusing the contract, server and loaders while providing its own transactional storage and durable delivery coordination. Readiness: not started.

Use [[packages/world-postgres/src/index.ts#createWorld]] and its tests as the behavioral reference. Review schema and data compatibility, event transactions, job delivery and leases, notifications, streams and shutdown as separate slices. Validate multi-process and multi-host behavior; the SQLite World does not establish distributed delivery correctness.

A Rust World opens its own database connections and cannot reuse the application's pool, which raises the connection count per instance on function platforms. Document whether Rust and TS workers can share storage and queues, and test the supported coexistence or migration path.

## PR progression

Each PR establishes one reviewable contract or capability with its own evidence. The work units below guide each backend without requiring a separate PR for every row.

| Work unit | Review boundary |
| --- | --- |
| Structural proposal | Agree the layout, library interface and data-compatibility direction before implementing them. |
| Foundation scaffold | Add only what one operation needs end to end: model, generated code, trait, server and loader, with error conversion and resource release through the host. A temporary probe operation is acceptable when the PR says what removes it. |
| Model changes | Reconcile the model with the TS contract one operation group at a time, regenerating code in the same PR. |
| Storage codecs and values | Test identities, timestamps, bytes and errors against documents the TS World stored. |
| Backend operations | Add read groups and write transition families independently. Each mutation keeps its complete transaction boundary. |
| Streams, delivery and lifecycle | Establish backpressure, cancellation, restart recovery, resource release and backend-specific coordination. |
| Loader and packaging | Grow the early probe into artifact and SDK integration tests across the claimed environments. Keep incomplete Worlds in private harnesses. |
| Explicit SDK selection | Expose the functionally complete World with documented configuration, capabilities and data compatibility. |
| Default promotion | Review maturity evidence, regressions, diagnostics and rollback before changing automatic selection. |

Open implementation PRs as drafts. Follow [[pull-requests]] and [[releases]] for review and changeset requirements. Say which platforms a PR's tests ran on locally and which only CI covers. Keep unrelated refactors, new World features, compiler changes and CLI work in separately scoped PRs.

## Acceptance

Readiness requires contract, integration and distribution evidence. Passing Rust unit tests is one part of it.

Use the reviewed parity inventory to map each operation and capability to its evidence, including delivery authentication, recovery, rate limits, retention, snapshots and observability where the World supports them. A passing generic suite is not complete coverage. Record the TS reference revision, and reconcile upstream contract changes before exposing selection or changing a default. Where contract and TS implementation disagree, resolve it explicitly, and tell an existing TS defect from behavior to keep.

Reuse the World conformance suite in [[packages/world-testing/src/index.mts]] and the helpers in [[packages/world/src/test-support]], and adapt existing World tests as each slice lands. Capture TS behavior upfront only where an ambiguity would affect the Rust design.

Compare the Rust World with its TS counterpart on equivalent stores: returned results and errors, and persisted outcomes. Normalize only controlled nondeterminism, never ordering or refusal semantics. Include committed refusals and unknown outcomes after interrupted writes; not every error means rollback.

SQLite acceptance includes real-file transactions, close and reopen, lock contention, crash consistency and cross-process access; [[packages/world-local/src/storage/crash-consistency.test.ts]] and [[packages/world-local/src/storage/fuzz-invariants.test.ts]] provide existing evidence. A World on a remote store also needs protocol, interruption and deployment tests. Run the execution formats and capabilities named by the [[architecture#Workflow execution model|runtime design notes]]. [[testing]] and [[event-log-race-repro]] describe existing validation procedures.

Before exposing a World to the TS SDK, exercise binary ownership, concurrent calls, live streams, cancellation and shutdown through the real loader. State the supported host runtimes, OS, architecture and libc targets. Validate installation without a Rust compiler, framework builds and workflow execution, plus read-only CLI and web UI access.

Selection goes through the SDK's World factory boundary, [[packages/core/src/runtime/world.ts#createWorldFromModule]]. A loading error must name the selected World and an actionable cause.

Implementation checks include rustfmt, clippy, rustdoc, locked builds, the minimum Rust version and the relevant feature combinations.

## Open questions and known costs

Questions tied to one topic are listed in its section. The rest, and the costs this design accepts, are collected here. The costs of the loopback port are not among the accepted ones while that choice is a leaning.

**Open questions**

- How the Smithy build fits CI given its JVM toolchain, and how CI detects generated code that no longer matches the model.
- How the optional members of today's interface map into the model: `invoke`, `analytics`, `createRunId`, `regionForRunId` and `describeRun`, and members the TS contract gained after the model was written.
- Whether a network grant to reach a World in the same process is acceptable where [[plan#Design#Connection#Permissions]] lists one. The leaning is to keep the loopback port for the first version; direct calls would remove the grant.
- Whether a third language is planned. Go is under consideration; the design must not depend on which language comes next.

**Accepted costs**

- Every World library carries an HTTP server and an async runtime, and every call pays HTTP framing and a loopback round trip.
- A Rust World cannot reuse the application's database connections.
- Native binaries bring a build matrix, signing and bundler work in every framework integration.
- A community World author writes Rust or runs a server behind the remote transport.
- An unsigned community World can be blocked on Windows machines with Smart App Control turned on.
- The team takes on two toolchains: Rust and Smithy.

## Evidence and prior work

Prior work supplies design and test evidence to weigh against the current contract. Its layouts and completion labels do not decide later implementation.

- **In-process server experiment.** An unpublished experiment built this design's foundation on Unix: the model with the changes listed in [[plan#Design#World model]], the generated Rust server and TypeScript client, a synchronous World trait, a server thread handing out socket pairs, a Node loader with the SQLite World linked in, and `runs.get` read from a database the TS local World wrote. The generated client and server ran unchanged over a socket pair, the server's wire bytes matched hand-written CBOR, and TS and Rust opened each other's database files. It did not cover Python, Windows, a dynamically loaded World, the exported interface, or the loopback port and token.
- **Permission checks.** The statements in [[plan#Design#Connection#Permissions]] were measured on macOS 26 with a sandbox profile that denies network access, with Deno 2.9 and Node 24, and in a Linux container started without a network. Node 25's network permission, the App Sandbox entitlements and the firewalls' behavior come from their documentation and reports, and Windows was not measured.
- **Smithy World model.** [#3611](https://github.com/vercel/workflow/pull/3611) proposes the transport-independent model this design starts from.
- **Portability experiment.** The [feat/rust-world-portability experiment](https://github.com/fantix/workflow/tree/feat/rust-world-portability) in a separate fork, at this [pinned snapshot](https://github.com/fantix/workflow/tree/fe3197e122e046785ac75cfe1b439efdd2960c37), contains reusable compatibility tests and transaction ideas. Its storage format, queue, bindings and async-runtime choices predate the current TS local World and this design.
- **Temporal sdk-core.** [sdk-core](https://github.com/temporalio/sdk-core) is a Rust core shared by Temporal's TypeScript, Python, .NET and Ruby SDKs, the direct precedent for a shared Rust implementation.
- **Turborepo.** Its [Node binding manifest](https://github.com/vercel/turborepo/blob/3210d69fe82bc95cf27c5ad9484b42d08bb1e2eb/packages/turbo-repository/rust/Cargo.toml) and [CI](https://github.com/vercel/turborepo/blob/3210d69fe82bc95cf27c5ad9484b42d08bb1e2eb/.github/workflows/turborepo-test.yml), pinned at `3210d69fe82bc95cf27c5ad9484b42d08bb1e2eb`, show ordinary libraries kept apart from a native Node addon and Rust and host packages tested independently.
- **vercel-rs.** At revision `84ffe3a28228d58da8a7c2dbb74486b9fe44c5b0`, its [architecture](https://github.com/vercel/vercel-rs/blob/84ffe3a28228d58da8a7c2dbb74486b9fe44c5b0/lat.md/architecture.md), [API design](https://github.com/vercel/vercel-rs/blob/84ffe3a28228d58da8a7c2dbb74486b9fe44c5b0/lat.md/api-design.md) and [runtime guidance](https://github.com/vercel/vercel-rs/blob/84ffe3a28228d58da8a7c2dbb74486b9fe44c5b0/lat.md/runtime.md) give reference patterns for incremental shared-code extraction, behavioral parity and resource ownership.
