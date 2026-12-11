---
'@workflow/errors': minor
---

Add the errors of `experimental_lock()`: `LockWaitlistFullError` and `LockConcurrencyTooHighError` for a call refused at once, `LockFailedError` (with the World's `reason`, such as `expired`) for a call that ended before it held a slot, and `LockLostError` (with `key`, `fencingToken` and `leaseExpiresAt`) for a held slot whose lease ran out, thrown by the runtime at the next operation under the slot. `TooEarlyError` carries the `lockTick` of a lock call that still waits.
