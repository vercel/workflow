---
'@workflow/world': patch
---

Refuse an `experimental_rateLimit()` key that contains a lone surrogate, which a World would store as U+FFFD.
