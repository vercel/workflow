---
"@workflow/world-postgres": patch
"@workflow/world-local": patch
---

Fix `experimental_rateLimit()` recording a granted call's `acquireAt` before the slot it was given
