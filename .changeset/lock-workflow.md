---
'workflow': minor
---

Export `experimental_lock()`, `LockWaitlistFullError`, `LockConcurrencyTooHighError`, `LockFailedError` (a call that never held a slot) and `LockLostError` (a held slot whose lease ran out: nothing more runs under it).
