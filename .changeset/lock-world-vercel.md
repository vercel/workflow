---
'@workflow/world-vercel': minor
---

Add support for `experimental_lock()`. Waiting calls are woken by handoffs and by one recurring lock tick per lock queue and deployment, with no timer per waiter.
