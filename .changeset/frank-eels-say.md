---
'@workflow/core': patch
---

Keep spec-9 orchestrators responsive to events while an inline start is throttled. Retry refused starts after their backoff while sibling bodies run, preserving their original inputs and identities, and hand off only the remaining backoff when no body remains.

