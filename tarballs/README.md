# tarballs

Static Vercel project that builds and serves preview tarballs for every public package in `packages/*`.

For each public package, `scripts/pack.ts`:

1. Rewrites the package version to `<version>-<git-sha>`, updates generated version files to match, and rewrites every workspace dependency to a tarball URL on the current Vercel deployment (`https://$VERCEL_URL/<escaped-name>.tgz`).
2. Runs `pnpm pack` and writes the result to `public/<escaped-name>.tgz`.
3. Restores the original `package.json` and generated version files.

It also generates a `public/index.html` that lists every published package alongside a copyable `pnpm i …` command, so the bare deployment URL is itself useful when shared.

The deployment serves the resulting `*.tgz` files at the root of the project URL. For example, `https://<deployment>.vercel.sh/workflow.tgz`.

## Workflow Core previews

On the Rust experiment, `catalog.json` also exposes an `artifacts` array.
Pin the immutable deployment, compare `build.fullSha` with your expected
commit, then verify the listed byte length and SHA-256 before extraction.

- `sdk-sources`: extract `workflow-sdk-sources.tgz` into a directory such as
  `vendor/workflow`. Use `workflow-sdk-rs = { path = "vendor/workflow/crates/sdk" }`
  in Cargo.toml. The workspace includes the matching Worlds, Go guest module,
  bridge, Python sources, Local World schema and lockfile.
- `wasm-host`: extract `workflow-core-host.tgz` as one directory. Import
  `host.mjs` from there; it reads the adjacent binaries. Use the `workflow`
  npm tarball from this same catalog.
- `napi-host-linux-x64`: on Linux x86-64 with glibc, extract
  `workflow-core-host-linux-x64.tgz` instead. The same `host.mjs` interface
  uses `workflow.node` through napi-rs. Register its exported `engine`
  (`rust-native`) with the SDK and select `WORKFLOW_EXPERIMENTAL_CORE=rust-native`.
  The workflow VM remains independently selectable.
- `python-wheel`: use `uv pip install '<artifact URL>'` on Linux x86-64 with
  Python 3.12 or newer. Other platforms can build the wheel from the source
  workspace with `uv build --wheel crates/python`.

Use `WORKFLOW_CORE_PREVIEWS=1` for a local build with the same packaging.
The wheel is built only on Linux. These are commit previews, independent of
registry releases.

## npm previews

This is used for pre-release testing of `vercel/workflow` PRs by installing tarballs directly:

```json
{
  "dependencies": {
    "workflow": "https://<deployment>.vercel.sh/workflow.tgz"
  }
}
```

The Vercel project must be configured to be **publicly accessible** (no Deployment Protection on previews or production) so that `pnpm`/`npm` can fetch tarball URLs from third-party projects. The smoke check (`scripts/check-tarballs-smoke.mjs`) verifies this on every deployment and fails loudly if the deployment is behind a login redirect.
