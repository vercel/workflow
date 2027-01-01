---
'@workflow/world-postgres': minor
---

Order lock queues by each call's `priority`, keep it on the call's row (migration 0039), and declare `capabilities.lockPriority`.
