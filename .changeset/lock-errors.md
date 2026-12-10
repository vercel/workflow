---
'@workflow/errors': minor
---

Add `LockWaitlistFullError`, `LockConcurrencyTooHighError`, `LockLostError` and `LockFailedError`, thrown by `experimental_lock()`. `TooEarlyError` carries the `lockTick` of a lock call that still waits.
