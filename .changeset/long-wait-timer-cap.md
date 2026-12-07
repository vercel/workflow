---
"@workflow/core": patch
---

Cap the in-process wait timer at Node's largest delay and clear it when a delivery stops waiting, so a run holding a long `sleep()` neither wakes its delivery every millisecond nor keeps it in memory after a linger
