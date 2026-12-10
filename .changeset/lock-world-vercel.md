---
'@workflow/world-vercel': minor
---

Add support for `experimental_lock()`. Waiting calls are woken by one recurring lock tick per lock queue and deployment, with a long fallback timer per waiter.
