---
"@workflow/world-vercel": patch
"@workflow/world": patch
"@workflow/cli": patch
---

Deprecate `world.runs.list()` on the Vercel World in favor of `world.analytics.runs.list()`. On Vercel it calls `GET /v2/runs`, which reads the last 30 days of runs on every call, whatever the plan, and can fail with a scan-limit error on large projects, especially with a `status` filter. `world.analytics.runs.list()` reaches back only as far as the plan's observability lookback, so callers on a plan with a shorter lookback see less history after switching. The Local and Postgres Worlds keep supporting `runs.list()`. The first `world.runs.list()` call in a process on the Vercel World emits a `DeprecationWarning` (code `WORKFLOW_VERCEL_RUNS_LIST_DEPRECATED`, silenced by `--no-deprecation`). The CLI now finds the latest run (for `workflow inspect` commands run without a run ID) through `world.analytics` when the World has it. If the default window has no run, or `--sort asc` asks for the oldest, it reads once more over the plan's window. It logs which run it picked. `workflow inspect runs --withData` prints only its own deprecation warning, not the World's.
