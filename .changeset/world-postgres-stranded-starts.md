---
"@workflow/world-postgres": patch
---

Recover runs that `start()` created but could not queue, without a worker restart, and count them in the Kubernetes backlog's `wanted`.
