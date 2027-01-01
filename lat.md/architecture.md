# Architecture

Workflow SDK is a durable functions framework for JavaScript/TypeScript that enables writing long-running, stateful application logic on top of stateless compute.

The runtime persists progress as an event log and deterministically replays code to reconstruct state after cold starts, failures, or scale events.

This repository contains the client-side SDK code for workflows, along with example apps that showcase Workflow SDK in action.

## Core components

These packages provide the runtime, integrations, backends and example applications.

- **packages/core**: Core workflow runtime and primitives (`@workflow/core`)
- **packages/next**: Next.js integration (`@workflow/next`)
- **packages/cli**: Command-line interface (`@workflow/cli`)
- **packages/world**: Core interfaces and types for workflow storage backends (`@workflow/world`)
- **packages/world-local**: Filesystem-based workflow backend for local development and testing (`@workflow/world-local`)
- **packages/world-vercel**: Production workflow backend for Vercel platform deployments (`@workflow/world-vercel`)
- **packages/swc-plugin-workflow**: SWC compiler plugin for workflow transformations
- **workbench/example**: Basic workflow examples using the CLI (aka "standalone mode")
- **workbench/nextjs-turbopack**: Workflow examples using the Next.js integration

## Wait timer delivery

Both spec 9 engines use [[packages/core/src/runtime/spec9/wait-timer.ts#createWaitTimerSender]] to claim, key and queue timers. Failed sends release their claim. Untimed locks rely on World wakes and timed locks use their grid key even during near-due sweeps.

After any acknowledgment, every open timed wait has a queued timer that the acknowledgment did not cover. So [[packages/core/src/runtime/spec9/consumed-position.ts#isNoopDelivery]] refuses the no-op exit to a delivery that may hold a coalesced timer while the earliest open wait is within [[packages/core/src/runtime/spec9/wait-timer.ts#coalescedTimerHorizonMs]]: it replays, and ends the wait or arms it again under a fresh key. A rate call the World reserves again drops its timer claim, so the new slot gets a timer.

[[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runQuickJSDelivery]] tracks completed sleeps across startup and the live loop. A completion queued behind a missing log slot is already durable even while the VM still reports the sleep as pending.

## Workflow execution model

Workflows consist of two types of functions:

1. **Workflow functions** (`"use workflow"`): Orchestrators that run in a sandboxed VM without full Node.js access
2. **Step functions** (`"use step"`): Individual pieces of logic with full Node.js runtime access

The framework uses compiler transformations to split workflow files into separate bundles for client, workflow, and step execution contexts.

New runs default to spec 11 (a single orchestrator per run behind the World's in-band fence, plus `experimental_rateLimit()` and `experimental_lock()`) on Worlds that declare the fence, rate limits and locks (Vercel, Local, Postgres), to spec 10 on Worlds that declare the fence and rate limits only, to spec 9 on Worlds that declare only the fence, and to spec 8 on Worlds without it; `WORKFLOW_SPEC_VERSION=8` opts out. Specs 10 and 11 are capability-only on top of spec 9, so they run on the spec 9 runtime. [[packages/world/src/spec-version.ts#mintedSpecVersion]] decides the version.

Concurrency locks ([[packages/core/src/lock.ts#experimental_lock]]) admit at most `concurrency` calls per key across every run of the project, queue the rest first come first served, and hand freed slots on. The World keeps each key's holders and queue and decides every lock event; [[packages/world/src/locks.ts|`packages/world/src/locks.ts`]] holds the decisions the Local and Postgres Worlds share, and it releases a run's lock calls when the run ends. The SDK sets no maximum `concurrency`: a World with one refuses a call above it with a `lock_failed` of reason `concurrency_too_high`, and the runtime maps each `lock_failed` reason to its error ([[packages/core/src/workflow/lock.ts#lockFailedError]]): `waitlist_full` and `concurrency_too_high` to their own errors, and every other reason (the call never held a slot) to `LockFailedError`. `LockLostError` is never from a World event: the runtime throws it under the lease rule, which is the SDK's on every World. Once the lease of a slot the run still holds has passed on the workflow's deterministic clock, a step already running may finish, but a new step, sleep, hook, rate limit or lock call throws it at its call site without writing anything ([[packages/core/src/workflow/lock-lease.ts#lockLeaseLost]]), and a step's retry that would start after the lease is failed with it instead of run ([[packages/core/src/runtime/spec9/step-delivery.ts#lockLostAtRetry]]); releasing stays allowed. The World returns each slot it hands on, and the writing runtime wakes that run ([[packages/core/src/runtime/lock-wake.ts#publishLockHandoffWakes]]). On a World that declares `lockTicks` (world-vercel), a lock answer may also name a lock tick, which the run sends to its deployment's reserved lock tick queue inside the workflow topics before its delivery acknowledges, failing the delivery if the send fails ([[packages/core/src/runtime/lock-tick.ts#armLockTick]]); the flow route runs it ([[packages/core/src/runtime/lock-tick.ts#handleLockTick]]), waking the runs the World owes a slot and re-arming itself. Ticks and handoff wakes go to the queue namespace of the flow route that sends them, the one its `workflowEntrypoint()` options name at build time, so a process missing `WORKFLOW_QUEUE_NAMESPACE` at runtime still sends them to topics its trigger consumes. A waiting call the World answers without a `retryAt` then has no timer of its own. The spec 9 README's "Concurrency locks (spec 11)" section describes the runtime side. The spec 9 runtime lives in [[packages/core/src/runtime/spec9/|`packages/core/src/runtime/spec9/`]], and the spec 8 one in [[packages/core/src/runtime/spec8/|`packages/core/src/runtime/spec8/`]].

Design notes live as markdown next to the code they describe, not in the docs site, which never links to source files: [[packages/core/src/runtime/spec9/README.md|`packages/core/src/runtime/spec9/README.md`]] (the spec 9 reference), `packages/core/src/runtime/spec8/*.md` (turbo mode, lazy inline step start, inline step message ownership, batched event writes), `packages/core/src/runtime/*.md` (eager processing, resilient start, durable and resilient hook resume) and [[packages/core/src/attributes-mvp.md|`packages/core/src/attributes-mvp.md`]]. Read the relevant note before changing that behaviour, and update it in the same change.

## Legacy queue wakes

For an [[packages/core/src/runtime/run-spec-routing.ts#isUnkeyedWake|unkeyed wake]], [[packages/core/src/runtime/run-spec-routing.ts#resolveRunSpec]] identifies the World that read the run. [[packages/core/src/runtime.ts#workflowEntrypoint]] uses that World to requeue the wake with the run's version before replay.

Past the delivery limit, transient infrastructure failures leave the wake available for redelivery. Permanent routing failures are logged and acknowledged without failing the run. A run that routing can't find is retried for a few deliveries, then acknowledged with a warning well before the limit.

Invoke executors already hold the run lease and retain their delivery count to recover unsent steps. A deployment mismatch goes through [[packages/core/src/runtime/deployment-guard.ts#guardDeploymentAffinity]] instead. If the fence refuses an unstamped delivery carrying work, [[packages/core/src/runtime/spec9/delivery.ts#runDelivery]] rejects it so the queue retries the same message rather than resetting its attempt count.

## QuickJS replay divergence

[[packages/core/src/runtime/quickjs-runtime.ts#processEvents]] shares a single guest claim across adjacent records of one live step. A mismatched name, unresolved claim, or rescan goes through individual validation. Outcome delivery ends the group.

[[packages/core/src/runtime/quickjs-runtime.ts#checkReplayClaim]] validates event identity before pending operations are released. [[packages/core/src/runtime/quickjs-runtime.ts#endTerminalInertBatch]] checks unresolved claims after the VM drains a complete batch. Only the current batch can retain unmatched events.

[[packages/core/src/runtime/spec9/delivery.ts#runDelivery]] retries a diverged replay in the same delivery from a full load, bypassing snapshots. [[packages/core/src/runtime/spec8/delivery.ts#runDelivery]] queues a recovery instead. Both bound retries and report the divergent event ids on exhaustion.

## Key workflow concepts

**These are only relevant when writing code using the Workflow SDK**

- Workflow functions orchestrate step execution but have limited runtime access
- Step functions handle side effects, API calls, and complex logic with full Node.js access
- All function inputs/outputs are serialized to the event log for replay
- Built-in retry semantics for step functions with [[packages/errors/src/index.ts#FatalError|`FatalError`]]/[[packages/errors/src/index.ts#RetryableError|`RetryableError`]] controls
- Standard JavaScript async patterns work: `Promise.all()`, `Promise.race()`, etc.

## QuickJS turbo fan-out

[[packages/core/src/runtime/spec9/quickjs-entrypoint.ts]] can start retryable inline bodies before the first creation batch commits when it contains every inline start. Background messages wait for their own commits and outcomes queue behind all creation batches.

## QuickJS delivery clock

[[packages/core/src/runtime/start.ts]] stamps a delivery clock only when the run records QuickJS as its engine. [[packages/core/src/runtime/quickjs-runtime.ts#processEvents]] defers buffered payload timestamps until claimed for those runs. Older histories and unstamped runs still advance on read.

## QuickJS host contract

[[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runWorkflowWithQuickJS]] requires its delivery host to provide the in-band writer, log or verified snapshot tail, message identity, resend policy and continuation. Direct engine fixtures construct the host in [[packages/core/src/test-support/quickjs-host.ts]].

## QuickJS guest state

[[packages/core/src/runtime/quickjs-runtime.ts#REPLAY_HELPERS_JS]] compiles state inspection, open-hook enumeration and pending operation projection once per VM. [[packages/core/src/runtime/quickjs-runtime.ts#openReplayHelpers]] replaces tables whose source hash is missing or differs on restore.

[[packages/core/src/runtime/quickjs-runtime.ts#VM_BOOTSTRAP]] shares one pending promise per hook, as [[packages/core/src/workflow/hook.ts#createCreateHook]] does on Node. Delivery or release clears it. Already buffered payloads are claimed individually.

[[packages/core/src/runtime/quickjs-runtime.ts#dumpPendingOps]] reads projected metadata separately from raw values. Suspension and terminal drain share the serialized byte cache so a getter cannot change an already captured input.

[[packages/core/scripts/build-quickjs-assets.js]] bundles [[packages/core/src/runtime/quickjs-state-guest.ts]] into the private serde root. The guest uses [[packages/core/src/serialization/state-refs.ts#StateContext]] so frozen identity, source strings and patches survive snapshots. Only step inputs opt into record writes; standalone outputs stay self-contained.

[[packages/core/src/runtime/quickjs-inline-state.ts#QuickJSInlineState]] mirrors delivered records for both spec 8 and spec 9 inline steps. [[packages/core/src/runtime/spec9/quickjs-parked-cache.ts#takeParkedInlineState]] transfers the host mirror once with matching parked bytes. Storage restores and racing readers rebuild on first dependency.

[[packages/core/src/runtime/quickjs-state-guest.ts#createGuestState]] shares one alias index across all whole records in a payload. [[packages/core/src/runtime/quickjs-serde.ts#createQuickJSSerde]] skips indexing sources without a long string. Older heaps without the state helper keep sending unmarked step inputs.

## File structure conventions

**These are only relevant when writing code using the Workflow SDK**

- Workflow files go in `workflows/` directory (or `src/workflows/` if using src)
- Generated API routes appear in `app/.well-known/workflow/v1/` (Next.js integration)
- Workflow files must contain `"use workflow"` or `"use step"` directives to be processed
- Add `.swc` directory to `.gitignore` for SWC plugin cache artifacts

## Workflow abort signal isolation

Each Node workflow session has its own abort signal class and prototype, so a prototype patch cannot affect another session.

[[packages/core/src/workflow/abort-controller.ts#createWorkflowAbortSignalClass]] creates the class used by the session's controllers, statics, and revived signals. The host associates it with the VM global through a weak map; reviving a signal does not trust the guest's mutable `AbortSignal` binding. QuickJS creates its signal class inside its VM bootstrap.

## QuickJS engine files

[[packages/builders/src/base-builder.ts#BaseBuilder#createFlowAssets]] ships the engine and four extensions independently of the optional snapshot. A run can choose QuickJS even on a deployment built with Node as the default.

[[packages/core/scripts/build-quickjs-assets.js]] records version, extension descriptors and digests instead of binary data. [[packages/core/src/runtime/quickjs-assets.ts#readQuickJSAssets]] verifies the files from the route loader or the installed package. [[packages/core/src/runtime/quickjs-runtime.ts#getCompiledAssets]] shares compilation across concurrent runs, retries failed loads and skips reads on hosts with precompiled modules.

[[packages/core/src/runtime/quickjs-runtime.ts#loadEngineFiles]] retries an unreadable or mismatched route set against the installed package. Both orchestrators propagate [[packages/core/src/runtime/quickjs-asset-error.ts#QuickJSAssetError]] to the queue for bounded redelivery rather than treating a host startup failure as a workflow outcome. [[packages/core/src/runtime/quickjs-assets.test.ts]] verifies that the same message can complete after repair.

## SvelteKit server assets

[[packages/sveltekit/src/plugin.ts#loadBuilder]] selects inline base64 for QuickJS assets when the app uses adapter-node 5, which drops non-JavaScript server files. Adapter-node 6 and adapter-vercel use the chunk-relative file loader.

## SvelteKit Vercel functions

[[packages/sveltekit/src/builder.ts#SvelteKitBuilder#build]] requests a separate non-ISR function for the flow route so the Vercel adapter traces its dependencies independently of application routes.

[[packages/sveltekit/src/vc-config.ts#vercelOutputPlugin]] checks for fresh adapter output in both the sequential post-order `closeBundle` hook (Kit 2) and the post-order `buildApp` hook (Kit 3). It configures the flow trigger once per new output, including local prebuilds, without waiting for process exit.

## Astro server assets

For Astro production builds outside Vercel, [[packages/astro/src/builder.ts#LocalBuilder]] embeds QuickJS assets as base64 in the flow route and decodes them on demand to keep them out of the static manifest.

## QuickJS inline retry leases

After a tail restore, [[packages/core/src/runtime/spec9/quickjs-entrypoint.ts]] reads pre-checkpoint lock metadata once before retrying unfinished inline steps. [[packages/core/src/runtime/spec9/step-delivery.ts#lockLostAtRetry]] then sees slots acquired before the cursor. Ordinary resumes skip this read.

## QuickJS run-ahead restart

After a displaced write, [[packages/core/src/runtime/spec9/delivery.ts]] can reuse a parked prefix with a newly validated tail and fence. The restarted pass runs without speculation. Replay divergence still requires a full load.

## QuickJS preload reuse

The spec 8 QuickJS engine uses [[packages/core/src/runtime/quickjs-delivery-shared.ts#sliceSnapshotDelta]] on complete setup logs with a cursor. It lists from the snapshot instead when the preload cannot prove the boundary.

## QuickJS snapshot dictionaries

[[packages/core/src/runtime/quickjs-runtime.ts#prepareBaselineSnapshot]] and [[packages/core/src/runtime/quickjs-runtime.ts#makeLiveSession]] capture serialized bytes directly. [[packages/core/src/runtime/quickjs-runtime.ts#snapshotFromBytes]] shares them with the read-only heap view. Each restored VM owns its writable memory.

[[packages/core/src/runtime/quickjs-runtime.ts#getQuickJSBaselineDictionary]] reuses those bytes and hashes them only on demand for a locally hydrated baseline. Compiled modules and baseline caches are keyed by engine version. [[packages/core/src/serialization/compression.ts#zstdDecompressWithDictionary]] returns a view into the inflated frame.

[[packages/builders/src/base-builder.ts#BaseBuilder#shouldPrebuildQuickJSBaseline]] defaults to the build-time QuickJS selection. `WORKFLOW_QUICKJS_PREBUILT_BASELINE` overrides that choice for supported production builds. Watch builds skip it. Without a shipped baseline, QuickJS prepares one on demand.

[[packages/core/src/runtime/quickjs-runtime.ts#getBaselineEntry]] logs the source on each cache fill: prebuilt, hydrated or ineligible. If dictionary preparation throws, [[packages/core/src/runtime/quickjs-snapshot-warnings.ts#warnDictionaryFailure]] logs the cause once per process. Saves fall back to ordinary compression and restores that require the missing dictionary replay the event log.

For RAM-only parking, [[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runQuickJSDelivery]] skips heap telemetry and checks the WASM memory size before copying. The final serialized size still decides admission. A smaller RAM budget never prevents a scheduled persistent save.

## Experimental live parking

With `WORKFLOW_QUICKJS_LIVE_PARKING=1`, [[packages/core/src/runtime/spec9/quickjs-entrypoint.ts#runQuickJSDelivery]] can park a suspended session for RAM-only captures with an exact slot position. A lagging cursor requires a tail read before transfer. Storage captures use bytes.

[[packages/core/src/runtime/spec9/quickjs-parked-cache.ts#takeLiveVM]] transfers a validated entry once by object identity. A lost race triggers full replay with a debug-level `live_checkout_miss`. Eviction disposes an unclaimed VM; checkout refreshes the invocation environment and encryption key.

[[packages/core/src/runtime/spec9/quickjs-parked-cache.ts#setParkedQuickJSSnapshot]] charges both kinds of entry for the heap and estimated host mirror size. Decrypted state and source payload bytes approximate mirror cost. Exclusive checkout releases the corresponding charge.

[[packages/core/src/runtime/quickjs-runtime.ts#startQuickJSWorkflow]] keeps initial event arrays and snapshot bytes outside the scope captured by surviving callbacks, so live parking does not pin the original delivery inputs.

## Architecture notes

These notes describe shared runtime state, observability data and trace propagation constraints.

### executionContext field

The `executionContext` field on workflow runs is a flexible JSONB/CBOR object that can store arbitrary data without schema changes. It flows through all worlds (local, postgres, vercel).

### Observability data hydration

[[packages/core/src/serialization-format.ts|`packages/core/src/serialization-format.ts`]] contains [[packages/core/src/serialization-format.ts#hydrateResourceIO|`hydrateResourceIO`]] which strips certain fields (like `executionContext`) before UI display. If you need to display data from stripped fields, extract it before the stripping occurs.

In the standalone web app, [[packages/web/app/lib/client/hooks/use-resource-data.ts#fetchSpanDetailResource|span details]] read eligible finished steps by the creation and terminal event IDs already in the trace. Older specs, retries, expired data, incomplete traces, and unavailable event payloads use the normal step lookup. Both paths use the same run hydrator for encrypted and by-reference data.

### World packages must not hold mutable module state

`@workflow/world-local` and `@workflow/world-vercel` are bundled into the host
application's server build (see [[packages/next/src/index.ts#VERCEL_WORLD_DEPENDENCY_PACKAGES|`VERCEL_WORLD_DEPENDENCY_PACKAGES`]] in
[[packages/next/src/index.ts|`packages/next/src/index.ts`]]).

Bundlers key module identity on
`(resource, layer)`, and Next.js alone compiles `instrument`, app-route, `ssr`
and `edge` as separate module graphs, so one process holds one copy of every
module in these packages **per bundler layer**. A top-level `let`, or a `const`
holding a `Map`, is per-copy state, not the process singleton it reads as. A
duplicated mutex stops mutually excluding; a duplicated registry is a
deterministic miss; duplicated ID generators can fork a sequence.

Hold such state on the World instance where it is per-World, or on `globalThis`
via [[packages/utils/src/global-singleton.ts#globalSingleton|`globalSingleton()`]] from `@workflow/utils` where it is genuinely
process-wide. State that is deliberately per-copy needs a
`// per-copy-ok: <why>` annotation. [[scripts/lint/module-scope-state.mjs|`scripts/lint/module-scope-state.mjs`]]
enforces this across every published `packages/world-*`, run from
`@workflow/utils`'s test suite (with a local mirror in each world package), so
adding a new world package is covered automatically.

Custom worlds loaded through `WORKFLOW_TARGET_WORLD` are deduped by Node's
module cache and are safe today, but that is a property of how they are loaded,
not of how they are written, and it changed for world-vercel in #3493. Keep them
clean too. The author-facing version of this rule is in
`docs/content/worlds/{v4,v5}/building-a-world.mdx`; keep both versions in sync.

The sweep covers every package that ends up inside the host application's
server build: all published `packages/world-*` (discovered at runtime, so a new
world is covered the day it is added) plus `core`, `world`, `ai` and `nest`,
which are named in [[packages/utils/src/module-scope-state.test.ts#BUNDLED_RUNTIME_PACKAGES|`BUNDLED_RUNTIME_PACKAGES`]] in
[[packages/utils/src/module-scope-state.test.ts|`packages/utils/src/module-scope-state.test.ts`]]. Adding a package that runs in
the host server means adding it to that list: "does this run inside the host's
server bundle" is a judgement, not something to infer from a directory name.

Deliberately outside the sweep, because a single module graph makes the hazard
impossible: `next`, `builders` and `sveltekit` (build-time code), `cli` (its own
process), `web` and `web-shared` (the observability UI), `vitest` (the test
runner's process), and private packages such as `world-sim`.

### One @workflow/core release per deployment

A deployment must bundle one release of `@workflow/core`: a run written by one release and replayed by another can fail with `CORRUPTED_EVENT_LOG`.

Every function in a deployment shares its runs, so the copy that calls `start()` and the copies that replay the run in the flow and step routes must agree on step IDs, event shapes and the default spec version. Two releases end up side by side when a dependency pins its own `workflow` (installed as a nested copy) or when a package that vendors core into its `dist`, such as eve, is installed at more than one version.

Each release carries a copy marker, the literal `__WORKFLOW_CORE_COPY__@<version>__`, written into `src/version.ts` by [[packages/core/scripts/write-version.mjs]]. [[packages/core/src/runtime/core-copy.ts#registerWorkflowCoreCopy]] registers it on `globalThis` at module load, which keeps the literal in every bundle that includes the runtime (bundlers rename bindings but keep string literals) and logs once when one process loads two releases. [[packages/core/src/copy-marker.ts#findWorkflowCoreCopyVersions]] (exported as `@workflow/core/copy-marker`) reads markers back out of build output.

[[packages/builders/src/base-builder.ts#BaseBuilder#checkWorkflowCoreCopies]] runs after every bundle a builder writes and fails the build once the bundles hold more than one version. [[packages/builders/src/workflow-core-copies.ts#WorkflowCoreCopyTracker]] combines two sources: the `@workflow/core` `package.json` nearest to each metafile input, which also sees releases older than the marker, and markers in the written output, which also see copies vendored without a `package.json`. Watch builds only warn, and [[packages/builders/src/workflow-core-copies.ts#ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV]] downgrades the error to a warning.

The check covers the bundles a workflow builder writes itself. Output another bundler finishes, such as a Next.js app route that calls `start()`, is outside it; tooling that sees the whole deployment output can scan it for markers with the same helper.

### Workflow bundle import chains

Errors about modules the workflow bundle cannot load name the workflow file that pulls each one in, since barrel files and re-exported helpers hide that path.

[[packages/builders/src/node-module-esbuild-plugin.ts#createNodeModuleErrorPlugin]] reports a Node.js or Bun module used from project code, and [[packages/builders/src/flow-bundle-safety.ts#assertFlowBundleIsSandboxSafe]] reports imports left external and unresolved `require()` calls. Both walk the esbuild metafile with [[packages/builders/src/metafile-import-chain.ts#buildImportChainIndex]], take a shortest chain from the builder's virtual entry with [[packages/builders/src/metafile-import-chain.ts#importChainTo]], and print it with [[packages/builders/src/metafile-import-chain.ts#formatImportChain]], which shortens long chains in the middle. The Node.js module error also names the other workflow files that reach the module ([[packages/builders/src/metafile-import-chain.ts#rootsReaching]]).

[[packages/builders/src/workflow-bundle-check.ts#checkWorkflowBundle]] runs discovery and the workflow bundle build in memory, with esbuild's own logging silenced, and returns these errors instead of throwing. `workflow validate --bundle` ([[packages/cli/src/commands/validate.ts]]) uses it so CI can catch them without a framework build.

### Step registrations under "sideEffects": false

The flow route imports its step registrations module only for the registrations it runs, so every bundler in the chain must treat it as side-effectful even when the app's `package.json` says `"sideEffects": false`.

The generated module and the user's step files sit under the app's `package.json`, and bundlers drop modules nothing reads from when it declares `"sideEffects": false`. Each framework path opts out:

- Next.js (webpack and Turbopack) consumes the source registrations file from [[packages/builders/src/base-builder.ts#BaseBuilder#createStepSourceRegistrationFile]] directly. It imports every step and serde-only file as a namespace that the `__steps_registered` sentinel export references, because a bare `import "./file"` of such a module is dropped.
- Vite and Rollup integrations (SvelteKit among them) get `moduleSideEffects: true` for every generated `.well-known/workflow/` file from [[packages/rollup/src/index.ts#workflowTransformPlugin]]'s transform hook, which takes precedence over `package.json`.

[[packages/core/e2e/side-effects-false-build.test.ts]] builds minimal Next.js (both bundlers) and SvelteKit apps with a root `"sideEffects": false` and checks the flow route registers their step.

### Workflow instrumentation side effects

The Vercel Build Output workflow function preserves the instrumentation entry and its side-effect-only setup imports in the same package, even when it declares `"sideEffects": false`.

[[packages/builders/src/base-builder.ts#discoverInstrumentationSideEffects]] discovers the entry's resolved module graph before the steps bundle. The workflow transform retains bare imports and effectful module initializers throughout that graph, while unused named imports can still be removed. The builder overrides package side-effect metadata only for files owned by the entry's package; other packages and unrelated steps retain their tree-shaking rules.

### World analytics read namespace

`World.analytics` is an optional, metadata-only read API for the CLI and the web UI; the Vercel and Local Worlds implement it, and run usage lives under it as `analytics.usage`.

The contract is [[packages/world/src/analytics.ts#Analytics]]. [[packages/world-vercel/src/analytics.ts#createAnalytics]] serves it from the observability backend and adds `usage` only with `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1`. [[packages/world-local/src/storage/analytics-storage.ts#createAnalyticsStorage]] serves it from the data directory's SQLite database: rows are projected with `json_extract`, so payloads and hook tokens are never decoded, and hooks and waits are rebuilt from the run's `hook_*` and `wait_*` events because their tables drop rows when a hook is disposed or its run ends. A page of hooks reads only its own creation events through the partial index `events_hook_creations` ([[packages/world-local/src/storage/analytics-storage.ts#HOOK_CREATIONS_INDEX]]), created on first use outside the migrations so `user_version` is unchanged, then each hook's newest delivery or disposal; without the index (it can't be created) it lists only the run's live hooks, from the `hooks` table, rather than scan the run's history. Each hook is one row, its first creation, even where a retried conflicting create wrote several. Its tag scoping follows storage: `runs.get` and `usage.getRun` see only the World's tag and untagged runs, `runs.list` and the run-scoped listings read every tag. It has no plan window, so it never returns `pageInfo` or `observability-upgrade-required`.

`@workflow/world-postgres`, `@workflow/world-cloudflare`, `@workflow/world-sim` and `@workflow/world-testing` have no `analytics`, so the CLI ([[packages/cli/src/lib/inspect/output.ts#listRuns]], [[packages/cli/src/lib/bulk-cancel.ts#performBulkCancel]], [[packages/cli/src/lib/inspect/workflow-name.ts#resolveWorkflowNameFilter]]) and the web server actions keep their storage fallbacks. Removing them would need `analytics` to become a required World member, which breaks third-party Worlds.

### Postgres World encryption keys

`@workflow/world-postgres` implements `getEncryptionKeyForRun()` from a root key list or a user callback, chosen once in [[packages/world-postgres/src/index.ts#resolveEncryptionKeyFunction|`resolveEncryptionKeyFunction`]].

The list comes from the `encryptionKeys` option or the `WORKFLOW_POSTGRES_ENCRYPTION_KEYS` JSON. [[packages/world-postgres/src/index.ts#withEnvDefaults|`withEnvDefaults`]] gives every option a caller leaves out its `WORKFLOW_POSTGRES_*` variable, so a module passing only a callback keeps the deployment's job prefix and deployment ID. [[packages/world-postgres/src/encryption.ts#createKeyListResolver|`createKeyListResolver`]] picks the newest entry whose `from` is at or before the ULID time in the run ID and derives the run key with HKDF-SHA256 (zero salt, `workflow-postgres|<runId>` info). That derivation matches the World module the docs described before the option existed, so changing it makes stored runs unreadable. A malformed list, or a callback combined with keys, throws from `createWorld()` before a connection opens. Without either, the World has no `getEncryptionKeyForRun` and stores payloads unencrypted.

### Postgres World migrations

[[packages/world-postgres/src/migrate-database.ts#migrateDatabase|`migrateDatabase`]] applies the World's migrations, then Graphile Worker's, over a caller's pool or a connection string; the `bootstrap` CLI calls it.

The World's migrations go through [[packages/world-postgres/src/migrator.ts#migrate|`migrate`]], which matches applied migrations by journal timestamp under a transaction advisory lock. Graphile Worker's first `installSchema` is not safe against a concurrent caller, so `migrateDatabase` holds a transaction advisory lock, with a different key from the migrator's, on a dedicated connection built from the pool's settings and client class. A pool of size one therefore works. The lock is transaction-scoped because a transaction-mode pooler keeps the backend session open after the client disconnects, so a session lock would outlive the call. Waiters poll `pg_try_advisory_xact_lock` instead of blocking, so behind a pooler they hold no backend between attempts and can't starve the holder's migrations of connections. The default migrations folder is resolved relative to the module and does not exist in a bundle, so bundled callers pass `migrationsFolder`.

The Drizzle schema declares each column's type as the migrations create it; [[packages/world-postgres/test/run-spec-version.test.ts|`run-spec-version.test.ts`]] compares every column against a migrated database. `workflow_runs.spec_version` is `varchar` (migration 0005), unlike the other tables' `integer` `spec_version`. Converting it would rewrite `workflow_runs` under an ACCESS EXCLUSIVE lock, so it keeps its type: the schema maps it to a number, and SQL compares it through [[packages/world-postgres/src/drizzle/schema.ts#runSpecVersion|`runSpecVersion`]], its integer cast, since the column itself compares as text (`'10' < '9'`).

### Postgres World connection errors

A connection the server ends emits `'error'` on its `pg` client; with no listener that ends the process, so pools need listeners on the pool and on each client.

[[packages/world-postgres/src/connection-errors.ts#handleConnectionErrors|`handleConnectionErrors`]] adds them: a client listener at `connect`, because pg-pool detaches its own while a client is checked out and the World holds clients across a transaction's statements, and a no-op pool listener for the idle client errors pg-pool re-emits. It logs one line per lost connection, never the error object (pg-pool attaches the client, whose parameters hold the password), and nothing once `pool.ending` or the caller's `isClosing()` is true.

[[packages/world-postgres/src/index.ts#createOwnedPool|`createOwnedPool`]] applies it to the pool `createWorld()` creates. A pool passed as `pool` stays the caller's: the World adds no listeners and `close()` does not end it, so the helper is exported for callers to apply themselves.

### Postgres World stranded starts

`start()` creates a run and queues its first message in separate writes, so a failed queue write leaves the run `pending` with no job; running workers find and queue these runs.

[[packages/world-postgres/src/stranded-starts.ts#recoverStrandedStarts|`recoverStrandedStarts`]] runs in the once-a-minute pass of every process with a runner, for all deployments of the app. [[packages/world-postgres/src/storage.ts#createStrandedStartsList|`createStrandedStartsList`]] selects the runs `pending` for longer than [[packages/world-postgres/src/storage.ts#STRANDED_AFTER_SECONDS|`STRANDED_AFTER_SECONDS`]] with no Graphile job under [[packages/world-postgres/src/message.ts#startJobKey|`startJobKey`]] or startup recovery's key. [[packages/world-postgres/src/kubernetes/backlog.ts#getDeploymentBacklog|`getDeploymentBacklog`]] counts them in `wanted` when nothing is due, so a deployment scaled to zero starts a worker. The Crash recovery section of [[packages/world-postgres/HOW_IT_WORKS.md|`HOW_IT_WORKS.md`]] has the details.

### Postgres World pooled and direct connections

`@workflow/world-postgres` supports split pooled and direct Postgres endpoints (Supabase, Neon, PlanetScale Postgres) and poolers that disallow prepared statements without provider-specific flags.

[[packages/world-postgres/src/config.ts#resolveConnectionStrings|`resolveConnectionStrings`]] resolves `connectionString` (`WORKFLOW_POSTGRES_URL`, `DATABASE_URL`, `POSTGRES_URL`) and `directConnectionString` (`WORKFLOW_POSTGRES_DIRECT_URL`, `DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`) without cross-wiring an explicit `pool`/`connectionString` or `WORKFLOW_POSTGRES_URL` to an application's unpooled env var; [[packages/world-postgres/src/config.ts#resolveMigrationConnectionString|`resolveMigrationConnectionString`]] prefers the direct URL for `bootstrap`. [[packages/world-postgres/src/listen.ts#createSharedListener|`createSharedListener`]] multiplexes all of the World's `LISTEN` channels (streams, run-status waits, live event feeds, and invocation notifications) onto one dedicated client on `directConnectionString` when set, reducing direct-endpoint usage from up to four connections per process to one. Setting `preparedStatements: false` (or `WORKFLOW_POSTGRES_PREPARED_STATEMENTS=0`) bypasses Drizzle's named `.prepare()` queries in storage and passes `noPreparedStatements: true` to Graphile Worker.

### Trace context propagation (world-vercel HTTP requests)

Every outgoing HTTP request from `@workflow/world-vercel` to the backend (or the queue) MUST explicitly inject W3C trace context so the server can parent its spans to the caller and traces stay correlated end to end.

Call [[packages/world-vercel/src/telemetry.ts#injectTraceContextIntoHeaders|`injectTraceContextIntoHeaders(headers)`]] (from [[packages/world-vercel/src/telemetry.ts|`packages/world-vercel/src/telemetry.ts`]]) on the outgoing headers, inside the client span when one exists. [[packages/world-vercel/src/utils.ts#makeRequest|`makeRequest`]] in [[packages/world-vercel/src/utils.ts|`utils.ts`]] is the reference implementation. It is a no-op when no OpenTelemetry SDK is registered.

Do **not** rely on ambient OpenTelemetry auto-instrumentation to do this: world-vercel's request paths use custom undici dispatchers / `global fetch`, which auto-instrumentation does not reliably hook. When you add a new request path or API version (e.g. a future v5 events API), wire the injection in the same place you build the request headers. The v4 events path ([[packages/world-vercel/src/events-v4.ts#fetchV4|`fetchV4`]] in [[packages/world-vercel/src/events-v4.ts|`events-v4.ts`]]) regressed cross-service correlation precisely by routing around [[packages/world-vercel/src/utils.ts#makeRequest|`makeRequest`]] and skipping this step. Backend spans stopped joining the flow-route invocation trace until the injection was added back. Cover new paths with a test in [[packages/world-vercel/src/trace-propagation.test.ts|`trace-propagation.test.ts`]].

The same rule covers a request path that is not an HTTP request. A non-`fetch` transport must still open the client span callers read a trace through: use [[packages/world-vercel/src/http-core.ts#withHttpClientSpan|`withHttpClientSpan`]] ([[packages/world-vercel/src/http-core.ts|`http-core.ts`]]), the envelope [[packages/world-vercel/src/http-core.ts#instrumentedFetch|`instrumentedFetch`]] is built on, so the span carries the same name, kind, and attributes rather than a hand-rolled parallel shape. The WS events transport is the worked example. [[packages/world-vercel/src/events-v4.ts#postEventFrameOverWs|`postEventFrameOverWs`]] synthesizes an `http POST` span per frame and tags it `workflow.events.transport: 'ws'`, and the handshake gets its own `workflow.events.ws.connect` span ([[packages/world-vercel/src/ws-transport-spans.test.ts|`ws-transport-spans.test.ts`]]). Adding a transport that writes events without one silently deletes the per-event view of a run.

### Observability UI authentication

The self-hosted UI authenticates every request in [[packages/web/auth.js|`auth.js`]], after the host guard and before static assets, SSR, RPC and streams.

Both entry points, the standalone server ([[packages/web/server.js#startServer|`startServer`]]) and the embedded handler ([[packages/web/handler.js#createWorkflowWebHandler|`createWorkflowWebHandler`]]), build it with [[packages/web/auth.js#createAuth|`createAuth`]], which throws for an invalid configuration so the server never starts with less protection than configured. Without `WORKFLOW_WEB_AUTH` it serves loopback clients only, by socket address (srvx's `request.ip`) and `Host`; `jwt` verifies a token per request, `oidc` runs an authorization code login with PKCE and seals the session in an encrypted cookie.

The decision travels to the React Router app as `auth` in the load context ([[packages/web/server/app.ts#createFetchHandler|`createFetchHandler`]]'s second argument). The RPC route refuses the methods in [[packages/web/app/lib/rpc-access.ts#WRITE_RPC_METHODS|`WRITE_RPC_METHODS`]] to read access. The route accepts only a string that is an own key of its handler map ([[packages/web/app/lib/rpc-access.ts#isRpcMethod|`isRpcMethod`]]), so the check and the dispatch see the same name, and strips every `token` property from responses to read access ([[packages/web/app/lib/rpc-access.ts#redactForAccess|`redactForAccess`]]): hooks and `hook_created` event data carry the token, which resumes the hook. It also withholds `hook_received` payloads from read access: a webhook delivery's payload is the serialized `Request`, whose URL carries the token (as the `/.well-known/workflow/v1/webhook/{token}` path segment or a query parameter on a custom route) inside opaque, often encrypted bytes the server cannot scrub. The event log keeps the full request; only the read-access response drops it. A new RPC method that changes a run or a hook, or hands out such a capability, belongs in that set. The UI does not hide its buttons for read access; the server's `403` is the enforcement.

An embedding application can hand the dashboard its own World (`createWorkflowWebHandler({ world })`). [[packages/web/handler.js|`handler.js`]] registers it under `Symbol.for('@workflow/web//world')`, and the server build's data access reads it before building a World from env vars; the server build keeps that access in module scope, so a process has one provided World.

For the Vercel backend, [[packages/web/app/server/workflow-server-actions.server.ts#getWorldFromEnv|`getWorldFromEnv`]] applies caller-supplied `worldEnv` project, team, and environment overrides only when the caller also supplies `WORKFLOW_VERCEL_AUTH_TOKEN`; otherwise `worldEnv` is ignored and the server's environment configuration is used exclusively.

### Run usage UI

The run Usage UI is presentational code in `@workflow/web-shared`, so the local UI and the Vercel dashboard can render the same views; each host keeps its own data, routes and errors.

[[packages/web-shared/src/components/run-usage.tsx#RunUsageHeaderStats|`RunUsageHeaderStats`]], [[packages/web-shared/src/components/run-usage.tsx#RunUsagePage|`RunUsagePage`]] and [[packages/web-shared/src/components/run-usage.tsx#RunUsagePageSkeleton|`RunUsagePageSkeleton`]] take a `RunUsage` as props, the hrefs to link to, the host's check for its own `USAGE_READ_FAILED` error, and optionally the host's router link and skeleton. They fetch nothing.

`packages/web` keeps the read ([[packages/web/app/lib/client/hooks/use-run-usage.ts#useRunUsage|`useRunUsage`]]), the `/run/:runId/usage` route and the server action, and binds the shared components to its router in [[packages/web/app/components/run-usage.tsx|`run-usage.tsx`]]. No existing shared component renders usage, so a host shows it only where it renders these components.

### Dev server port detection

Off Vercel, when no `PORT` or base URL is set, the runtime finds the app's port among the ports its process listens on, and trusts only one that answers the workflow health check.

[[packages/utils/src/get-port.ts#detectWorkflowPort|`detectWorkflowPort`]] lists the listening ports and probes them with `HEAD` on the flow route's `?__health` endpoint. It returns the port with `confirmed: true` when one answers. With several ports and none answering 200, it returns the first unconfirmed. It warns once per process, naming the ports and their statuses, only when every port answered: a probe that times out can be the app compiling its route on the first request, as Vite's dev server does. [[packages/utils/src/get-port.ts#getWorkflowPort|`getWorkflowPort`]] wraps it and returns the only listening port without a probe. The Local and Postgres Worlds call it on every queue delivery, so a wrong answer is replaced on the next delivery.

Core keeps its answer for the process in [[packages/core/src/runtime/get-port-lazy.ts#getPortLazy|`getPortLazy`]], which feeds webhook URLs and `getWorkflowMetadata().url`. It probes even a single port and pins only a confirmed one. An unconfirmed port is reused for [[packages/core/src/runtime/get-port-lazy.ts#UNCONFIRMED_PORT_TTL_MS|`UNCONFIRMED_PORT_TTL_MS`]] and then rediscovered in the background, so after the first discovery no replay waits on `lsof` or the probes. Each rediscovery that returns the same unconfirmed port doubles that TTL, up to [[packages/core/src/runtime/get-port-lazy.ts#UNCONFIRMED_PORT_MAX_TTL_MS|`UNCONFIRMED_PORT_MAX_TTL_MS`]], so a port that never confirms (an HTTPS dev server, a health check that never answers 200) does not spawn `lsof` or `netstat` every few seconds. It reads `PORT` but not the Local World's base URL.

The Local World's queue names the URL of every failed delivery, without the userinfo a base URL can carry. The runtime's queue handler never answers 404, so a 404's hint points at the port rather than at the app's routes: `PORT` fixes both deliveries and webhook URLs, `WORKFLOW_LOCAL_BASE_URL` only deliveries. The hint to register a route (for a 404 or 400) is given only for a queue consumer's prefix that has none, never for the SDK's own prefix.

The Postgres World starts its Graphile runner only once its loopback base URL accepts TCP connections, so a base URL with the wrong port holds every job back. [[packages/world-postgres/src/loopback-target.ts#waitForLoopbackTarget|`waitForLoopbackTarget`]] warns once after [[packages/world-postgres/src/loopback-target.ts#LOOPBACK_WAIT_WARNING_MS|`LOOPBACK_WAIT_WARNING_MS`]], naming the host, port and the setting they came from ([[packages/world-postgres/src/loopback-target.ts#resolveExecutionBaseUrl|`resolveExecutionBaseUrl`]]), and logs once more if the target later connects. The target keeps only the URL's hostname and port, so no userinfo reaches the log.
