---
"@workflow/core": patch
---

Stop sending a step's queue message before the step exists when its creation is refused under heavy concurrent writes, which caused `Step ... has no creation event` retries
