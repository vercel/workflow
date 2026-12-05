---
'@workflow/core': patch
'@workflow/world': patch
'@workflow/world-vercel': patch
---

Fix a failed step running a second time on Vercel when its `step_failed` was written in a batch with other events.
