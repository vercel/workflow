---
"@workflow/core": patch
---

Update `quickjs-wasi` to 3.7.1, so with `WORKFLOW_VM=quickjs` distinct doubles no longer collapse into one another and bigints outside int64 stay exact at workflow and step boundaries.
