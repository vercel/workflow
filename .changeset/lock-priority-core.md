---
'@workflow/core': minor
---

Add a `priority` option to `experimental_lock()`: a head start in whole seconds (-600 to 600) in the key's queue, refused with a `RangeError` on a World without `capabilities.lockPriority`.
