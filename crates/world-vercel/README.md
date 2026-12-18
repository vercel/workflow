# Vercel World for Workflow Core

`workflow-sdk-world-vercel` implements the native [Reader](../world/) for the
Vercel World. The crate depends on neither a database driver nor a language
runtime. Its HTTP client uses the platform TLS verifier and a reusable
connection pool.

```rust
use workflow_sdk_world_vercel::{VercelWorld, Config, Reader};

fn load(run_id: &str, config: Config) -> anyhow::Result<()> {
    let mut world = VercelWorld::new(config)?;
    let replay = world.replay(run_id, None, None)?;
    // Supply replay.arguments to the registered guest, then drive replay.engine.
    println!("{}: {} slots", replay.workflow_name, replay.seq);
    Ok(())
}
```

Set `project_id`, `team_id`, `environment`, `token`, `api_url` and
`trace_context` in `Config`. With `api_url: None`, use an API token for
`https://api.vercel.com`. An explicit authenticating REST proxy can omit
the token. The client forwards only explicitly configured W3C trace fields.
No credentials are read from the environment. The client follows no redirects.

`get_run` is a lazy v2 metadata read. Replay uses the v5 event route, whose
v4 frames carry CBOR metadata and raw SDK payloads. The first complete
page pins the physical and in-band positions. Later appends cannot extend
the replay. Each request has a 60-second deadline and at most two retries
for transient failures. An incomplete page is discarded before retrying.
The reader accepts up to 128 frames per page, 1 MiB of metadata per frame,
100,000 slots and 256 MiB of wire data per history.

An encrypted creation triggers a scoped run-key lookup unless a key was
supplied explicitly. The [payload codec](../payload/) decrypts outside
the guest. See the [Python example](../../docs/content/core/vercel.mdx).

## Admission and handoff

`VercelWorld::new(config)?.with_deployment(id)?` enables writes for one
deployment. Call `start(Start { workflow, arguments, spec_version, runtime,
region, namespace })` with a portable positional array. The adapter mints a
region-tagged run ID, resolves the deployment's run key and confirms
`run_created` before sending the initial CBOR message through the queue
proxy. Only an explicit null key permits plaintext. The deployed SDK
consumes the message.

Event creation and queue submission are independent requests. No POST is
automatically repeated. Downcast a failed write to `WriteError` for its
run ID, operation and code. Check the run first and use `wake_pending`
to send a wake for that same pending record without replaying admission.

For a paused run use `handoff::deliver` with its last observed physical
slot. A pending run returns `Action::Started` after committing `run_started`;
reload its authoritative start time before driving the guest. The adapter
supports existing ordinary hook receipts, new serial inline steps and
terminal outcomes. In-band writes send the physical `maxSlot` and
`expectedSeqInBand` from the loaded snapshot. A refused, displaced or
unconfirmed claim never authorizes a step. Reload after any write failure.

## Interoperability check

From the checkout root with workspace dependencies installed, use a new
recording directory. The loopback fixture runs the shipping hosted reader
and the installed wheel against the same recorded events and test key.

```sh
pnpm exec turbo run build --filter=workflow --filter=@workflow/world-sim --filter=@workflow/world-vercel
uv build --wheel --python 3.12 --out-dir target/python-wheels crates/python
WORKFLOW_VM=quickjs WORKFLOW_SPEC_VERSION=10 node crates/bench/record-typescript.mjs target/vercel-recording --encrypted
node crates/bench/vercel-replay.mjs target/vercel-recording uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl python -I crates/python/check_vercel.py
WORKFLOW_VM=quickjs WORKFLOW_SPEC_VERSION=10 node crates/bench/vercel-write.mjs target/vercel-writes uv run --no-project --isolated --python 3.12 --with target/python-wheels/*.whl python -I crates/python/check_vercel_write.py
```
