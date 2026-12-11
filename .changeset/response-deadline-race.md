---
"@workflow/world-vercel": patch
---

End the wait for an events API response at its deadline even when the request's abort is never delivered, which left a run resuming about 18 minutes late
