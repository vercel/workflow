---
'@workflow/core': minor
'@workflow/world': patch
'@workflow/world-local': patch
'@workflow/world-postgres': patch
'@workflow/world-vercel': patch
---

Add new performance opt-in feature: `allowSpeculativeDecisions` option on `start()`. Can also be enabled for the whole deployment using `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS`. This option lets a run start steps ahead of its event writes beside awaited hooks, background steps and sleeps.
