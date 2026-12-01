---
"@workflow/core": patch
---

Fix steps that throw a promise, a thenable, or an error that cannot be serialized never recording their retry or failure
