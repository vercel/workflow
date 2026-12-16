---
"@workflow/world-vercel": patch
---

End a World API request that gets no response by its request deadline, even when aborting it does not end it, so a held request fails and is retried instead of holding the invocation until its maximum duration.
