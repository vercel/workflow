---
"@workflow/core": patch
"workflow": patch
"@workflow/world": patch
"@workflow/errors": patch
"@workflow/world-local": patch
"@workflow/world-postgres": patch
"@workflow/world-vercel": patch
"@workflow/web-shared": patch
"@workflow/cli": patch
---

Add `experimental_lock(key, { wait: false })`: it takes a slot only if one is free right now and nobody is queued, and otherwise rejects with the new `LockWaitError` (a `LockFailedError` with reason `held`) without queueing. Worlds opt in with `capabilities.lockNoWait`; the Local, Postgres and Vercel Worlds declare it.
