---
'@workflow/core': minor
---

Add `experimental_lock()` to limit how many calls across all runs hold a key at once. The SDK sets no maximum `concurrency`; a World may, and refuses a call above it with `LockConcurrencyTooHighError`. On a World with lock ticks, a waiting call arms its queue's tick on the workflow queue, and the flow route runs it.
