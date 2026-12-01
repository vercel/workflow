---
'@workflow/core': patch
'@workflow/world': patch
'@workflow/world-local': patch
'@workflow/world-postgres': patch
'@workflow/world-vercel': patch
---

Add `allowSpeculativeDecisions` to `start()` and `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS`, which let a run start steps ahead of its event writes beside awaited hooks, background steps and sleeps.
