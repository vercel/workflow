---
'@workflow/core': patch
'@workflow/world': patch
---

`experimental_rateLimit()` validation errors show a refused `limit`, `period`, `maxWait`, `burst` or `allowReservedKey` only when it is a number, and otherwise only its type, so a value from a workflow's encrypted input does not reach plaintext logs.
