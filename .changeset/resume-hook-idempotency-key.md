---
"@workflow/core": patch
"@workflow/errors": patch
"workflow": patch
---

Accept an `idempotencyKey` option on `resumeHook()` so repeated calls with the same key and payload deliver one `hook_received`.
