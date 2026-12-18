---
"@workflow/world-postgres": patch
---

Skip and log a run whose row fails the run schema during startup recovery, instead of failing `world.start()` on every boot. Migration 0038 restores the terminal status of ended runs that a late `run_started` moved back to `running` before 5.1.0.
