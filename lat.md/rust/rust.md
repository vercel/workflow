# Rust

Rust code shares one Cargo workspace. This directory holds the conventions for Rust World code and the design and plan for building it. Implemented components get one document each as they land.

- [[plan]] — Design and plan for the language-neutral World contract and the Rust Worlds behind it; retire it once its decisions are resolved.

A component document describes only what is implemented. The plan holds what is decided and what remains, and a component that ports a TS implementation lists each current difference from it.

## Workspace

The root [[Cargo.toml]] lists every crate as a workspace member and shares package metadata, including the edition and the minimum Rust version.

Its members today are the SWC compiler plugin in [[packages/swc-plugin-workflow/]] and the playground in [[workbench/swc-playground/wasm/]]. They predate the layout in [[plan#Layout]] and keep their own structure.

- **Metadata.** A new crate inherits `version`, `edition`, `license`, `publish` and `rust-version` from the workspace.
- **Minimum Rust version.** Dependency versions must build on the workspace minimum. CI installs the stable toolchain, so it does not verify that; check it locally, for example with `cargo +<version> check --locked`.
- **Release profile.** The one shared profile optimizes for size, with LTO and stripped symbols, as the compiler plugin needs.
- **Formatting.** Run `cargo fmt` with `-p <crate>`. The SWC crates are not formatted to the workspace's style edition, so a workspace-wide run rewrites files outside the change.
- **Turbo.** A package whose build runs Cargo declares `RUSTUP_HOME` and `CARGO_HOME` on its build task, as [[packages/swc-plugin-workflow/turbo.json]] does. Turbo's strict environment mode otherwise hides a relocated toolchain, such as the one on Vercel's build image.

## Design conventions

Rust code ports TS behavior but takes its form from Rust. These conventions apply to every crate and loader; component documents record how each applies them.

### Behavior from TS, form from Rust

Port what callers of the TS implementation can rely on: the World contract, documented behavior and what existing consumers read. Properties the TS implementation exposes only incidentally, through its dependencies, are not part of that behavior.

Names, types and error shapes follow Rust conventions and the libraries in use, not the TS code or the C and Node APIs beneath it.

### Precedent before invention

Base new code on a precedent: the TS implementation for behavior, the language and its libraries for form. When neither offers one, say so in the PR, so reviewers know the design is new.

### Reasons before matching or departing

Before matching or departing from a TS mechanism, find out why TS uses it. When that reason does not hold in Rust, the mechanism can differ while the behavior stays.

Record the reason where the difference is documented. Do not record unverified guesses about TS intent as fact.

### Every surface has a reader

Each public item, field or error property exists because a current consumer reads it. Leave out what nothing reads yet, and remove what loses its last reader, along with code that only served it.

### Names say what they mean

A name states its subject and reads correctly in its language's conventions, where a verb implies the conventional behavior.

### Simplest construct

Prefer what the language and libraries already provide, such as trait conversions, methods on the type that owns the data and direct constructors, over helpers repeated at call sites or round-trip conversions. Each added layer needs a reason.

### World semantics live in the World

A World decides its own outcomes, including which contract error answers a failure. Loaders and generated clients only carry them, so no host language holds a second copy of a decision.

Optionality, defaults and value names come from the World contract and are written once, in the model. A default a World reads from the environment is the World's too, so every host gets the same behavior. A loader may map a contract error to its SDK's exception class and nothing more.

## Ownership and failures

Rust code makes ownership, failures and concurrency explicit. Concrete runtime and connection designs start from the TS implementation being ported and belong to the PR that introduces them.

- Make ownership of database handles, connections, workers and shutdown state explicit. Process-local synchronization cannot enforce cross-process invariants.
- The async runtime belongs to the server that serves a World, not to the host. Blocking work stays off its workers, with defined shutdown behavior. A timeout or dropped call does not establish that an executing write was canceled.
- Never call into the host while holding a write transaction or a critical lock. Define how notifications and delivery recover when a commit succeeds but the signal after it fails.
- Return typed failures for expected errors. Malformed input, contention and contract refusals must not become panics, and a panic never crosses the library boundary.
- Justify any unsafe code. Each buffer and handle is released by the side that created it.
- Review dependency features, native linkage and compile cost per consumer. Test the distributed library itself; a successful standalone build does not establish that a host can load it.

## Tests

Each crate carries its own tests, and each loader package also tests end to end through its host.

Unit tests sit inline in the module they cover, as `#[cfg(test)] mod tests`, and are limited to behavior the public API cannot observe. Functional tests in `crates/<name>/tests/` use only the public API; Cargo runs each file as a separate process.

A crate is usable without a host, so its tests stand alone and do not lean on host-level coverage. Each expectation comes from outside the implementation: TS behavior, a documented result of the library in use or the test's own input, never a second run of the code under test. A failure case behaves the same on every platform.

Cargo tests reach CI only through a package's `test` script, which runs `cargo test --locked` before its host tests, as the SWC plugin's script runs its crates' tests. CI's unit job installs Rust and runs `pnpm turbo test` on Linux and Windows.
