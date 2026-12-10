---
'@workflow/core': patch
---

Make `Temporal.Now` inside workflow functions read the workflow's logical clock, like `Date`
