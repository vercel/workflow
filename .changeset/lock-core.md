---
'@workflow/core': patch
---

Add `experimental_lock()` for spec 11 runs: hold one of at most `concurrency` slots on a key shared by every run, waiting first come first served like `sleep()`, and wake the runs a write hands slots to.
