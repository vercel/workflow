---
'@workflow/core': minor
---

Add `experimental_lock()` to limit how many calls across all runs hold a key at once. The SDK sets no maximum `concurrency`; a World may, and refuses a call above it with `LockConcurrencyTooHighError`. A call that ends before it holds a slot rejects with `LockFailedError`. Once the lease of a slot the run still holds has passed on the workflow's clock, a step already running may finish, but a new step, sleep, hook, rate limit or lock call throws `LockLostError` where it is called and writes nothing, and a step's retry that would start after the lease fails with `LockLostError` instead of running; releasing still works and reports `leaseExpired: true`. On a World with lock ticks, every lock answer that names its queue's tick arms it on the workflow queue before the delivery acknowledges (a failed arm retries the delivery), the flow route runs it, and a waiting call the World answers without a retry time sets no timer of its own.
