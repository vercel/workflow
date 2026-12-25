---
"@workflow/world-postgres": patch
---

Queue runs left `pending` with no job because `start()` could not queue them, one to two minutes after they were created, so a `start()` that threw can still run. The Kubernetes backlog's `wanted` counts these runs when nothing is due.
