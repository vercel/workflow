---
'@workflow/world-postgres': patch
---

Keep concurrency locks for `experimental_lock()` in the `workflow_lock_keys` and `workflow_lock_calls` tables (migration `0035_add_locks`), scoped to the World's `jobPrefix`, reclaim a run's lock calls when it ends, and create spec 11 runs by default.
