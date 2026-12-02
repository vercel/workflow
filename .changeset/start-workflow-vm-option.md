---
"@workflow/core": minor
"workflow": minor
---

Add a `workflowVm` option to `start()` that chooses the engine (`node` or `quickjs`) for a single run. It takes precedence over `WORKFLOW_VM` in the calling process.
