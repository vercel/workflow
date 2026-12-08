---
'@workflow/core': minor
---

Add `experimental_lock()` to limit how many calls across all runs hold a key at once. The SDK sets no maximum `concurrency`; a World may, and refuses a call above it with `LockConcurrencyTooHighError`.
