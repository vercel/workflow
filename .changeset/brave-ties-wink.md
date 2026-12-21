---
"@workflow/core": patch
---

Prevent hook wakes from older SDKs from exhausting the retries of a running inline step by routing them through the run’s concurrency key before replay.
