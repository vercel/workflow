---
"@workflow/core": patch
"workflow": patch
"@workflow/world": patch
"@workflow/world-local": patch
"@workflow/world-postgres": patch
"@workflow/world-vercel": patch
---

`experimental_lock()` refuses a key that starts with `$`, which is reserved for Workflow SDK libraries as for `experimental_rateLimit()`, unless the call sets `allowReservedKey: true`. The opt-in is sent on `lock_created`, so the World checks it too.
