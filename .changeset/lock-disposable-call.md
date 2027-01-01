---
"workflow": minor
"@workflow/core": minor
---

`experimental_lock()` now returns a disposable `LockCall`, so `await using acquiring = experimental_lock(key)` gives the slot back on every exit from the block, including a call the workflow stopped waiting for, whose slot is released as soon as it is granted.
