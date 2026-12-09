---
"@workflow/core": patch
"@workflow/utils": patch
"@workflow/world-local": patch
"@workflow/world-postgres": patch
"@workflow/world-vercel": patch
---

Fix deliveries waking every millisecond while their run holds a `sleep()` more than about 24.8 days away
