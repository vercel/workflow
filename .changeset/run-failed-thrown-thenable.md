---
"@workflow/core": patch
---

Fix workflows that throw a promise, a thenable, or an error that cannot be serialized never recording their run failure
