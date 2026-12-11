---
'@workflow/core': minor
---

Add `experimental_lock()` to limit how many calls across all runs hold a key at once. Once a held slot's lease has passed, nothing more runs under it: the next step, sleep, hook, rate limit or lock call throws `LockLostError`.
