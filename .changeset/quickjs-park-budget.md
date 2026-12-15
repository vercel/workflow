---
"@workflow/core": patch
---

Skip the heap walk for RAM-only QuickJS snapshots and avoid copying heaps that cannot fit in the parked cache.
