---
"@workflow/world-vercel": patch
"@workflow/world": patch
"@workflow/cli": patch
---

Deprecate `world.runs.list()` on the Vercel World in favor of `world.analytics.runs.list()`. On Vercel it calls `GET /v2/runs`, which reads up to 30 days of runs per call and can fail with a scan-limit error on large projects, especially with a `status` filter. The Local and Postgres Worlds keep supporting `runs.list()`. The CLI now finds the latest run (for `workflow inspect` commands run without a run ID) through `world.analytics` when the World has it.
