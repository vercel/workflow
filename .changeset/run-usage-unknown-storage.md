---
'@workflow/world': patch
'@workflow/cli': patch
'@workflow/web': patch
---

Run usage reports an unknown storage size as `dataWritten: null` instead of zero, and accepts optional per-step `dataWritten` from analytics.
