---
"@workflow/ai": patch
---

Call DurableAgent `onError` once when a model stream fails, and not at all when it is aborted (`onAbort` covers that).
