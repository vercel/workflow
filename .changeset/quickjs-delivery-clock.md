---
"@workflow/core": patch
---

Advance the clock on workflow deliveries for new runs that record QuickJS as their engine. Speculative creations and unread hook payloads no longer change `Date.now()` on those runs. Runs without the new marker keep their original clock behavior.
