---
"@workflow/core": patch
---

Close a run's still-open `getWritable()` streams when the run completes, fails or is cancelled, so readers reach the end.
