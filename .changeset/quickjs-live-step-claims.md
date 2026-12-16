---
"@workflow/core": patch
---

Reduce QuickJS replay overhead by checking adjacent step events against the same live resolver in one guest call.
