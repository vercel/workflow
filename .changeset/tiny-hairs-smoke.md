---
"@workflow/core": patch
---

Fix QuickJS losing pending awaits when a workflow waits for the same hook more than once concurrently.
