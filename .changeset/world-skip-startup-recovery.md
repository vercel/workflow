---
"@workflow/world": minor
"@workflow/world-local": patch
---

Skip runs whose `executionContext.skipStartupRecovery === true` during startup recovery (`reenqueueActiveRuns()`, exporting `shouldSkipStartupRecovery`), and avoid releasing orphaned inline steps for opted-out runs in `@workflow/world-local`, so self-managed World consumers are not re-enqueued or mutated on Postgres or Local World startup recovery.
