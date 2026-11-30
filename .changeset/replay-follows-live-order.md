---
'@workflow/core': patch
'@workflow/world': patch
'@workflow/world-local': patch
'@workflow/world-postgres': patch
'@workflow/world-vercel': patch
---

Add `allowSpeculativeDecisions` to `createHook()` and `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS`, which let steps start ahead of their event writes while a workflow awaits a hook.
