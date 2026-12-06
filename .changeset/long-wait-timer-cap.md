---
"@workflow/core": patch
---

Cap the in-process wait timer at Node's largest delay, so a delivery whose run holds a `sleep()` more than about 24.8 days away no longer wakes every millisecond
