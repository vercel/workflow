---
"@workflow/core": patch
---

Advance the clock on workflow deliveries for new QuickJS runs so speculative creations and unread hook payloads do not change `Date.now()`. Preserve the clock rule recorded by older runs.
