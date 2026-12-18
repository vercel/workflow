---
"@workflow/core": patch
---

Fix a spec 9 run parked on a queued `experimental_rateLimit()` call or a `sleep()` never being woken when the queue coalesced the wait's timer into a busy delivery whose next re-run found nothing new. Also arm a timer for the new slot of a rate limit call that the delivery which armed its first slot gets reserved again.
