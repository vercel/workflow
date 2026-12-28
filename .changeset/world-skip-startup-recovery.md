---
"@workflow/world": minor
---

Skip runs whose `executionContext.skipStartupRecovery === true` in `reenqueueActiveRuns()` (exporting `shouldSkipStartupRecovery`) so self-managed World consumers (such as `WorldActor`) are not re-enqueued to `__wkf_workflow_<name>` on Postgres or Local World startup recovery.
