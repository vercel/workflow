---
"@workflow/world-postgres": patch
---

Redeliver every job of a killed process after 300 seconds by default, including queued steps, which stayed locked for 4 hours.
