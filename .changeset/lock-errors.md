---
'@workflow/errors': patch
---

Add `LockWaitlistFullError` and `LockLostError`, thrown by `experimental_lock()`, the lock refusal codes, and a lock's `retryAt` and handoffs on `TooEarlyError`.
