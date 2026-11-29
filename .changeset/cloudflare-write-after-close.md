---
"@workflow/world-cloudflare": patch
---

Drop writes to a closed stream instead of throwing, as world-local and world-postgres do.
