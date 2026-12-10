---
'@workflow/core': minor
---

Add `experimental_lock()` to limit how many calls across all runs hold a key at once. The SDK sets no maximum `concurrency`; a World may, and refuses a call above it with `LockConcurrencyTooHighError`. On a World with lock ticks, every lock answer that names its queue's tick arms it on the workflow queue before the delivery acknowledges (a failed arm retries the delivery), the flow route runs it, and a waiting call the World answers without a retry time sets no timer of its own.
