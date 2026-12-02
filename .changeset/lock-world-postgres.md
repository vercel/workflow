---
'@workflow/world-postgres': patch
---

Keep concurrency locks for `experimental_lock()` in a `workflow_lock_keys` table, scoped to the World's `jobPrefix`, reclaim a run's lock calls when it ends, and create spec 11 runs by default.
