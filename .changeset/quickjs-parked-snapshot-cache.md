---
"@workflow/core": patch
---

Add a bounded in-process parked QuickJS snapshot LRU cache (`quickjs-parked-cache.ts`) so warm spec 9/10 resumes below `WORKFLOW_SNAPSHOT_THRESHOLD` restore directly from RAM with a single tail `events.list` call and runs above the threshold close the post-response snapshot save window
