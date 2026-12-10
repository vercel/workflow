---
"@workflow/world-postgres": patch
---

Add `shutdownGraceMs` (`WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS`) to set how long `world.close()` lets running deliveries finish
