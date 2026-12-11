---
"@workflow/core": patch
---

Skip the full event-log load on spec 9/10 QuickJS VM snapshot resumes by reading only events after `snapshot.eventsCursor` and adopting the in-band fence from the tail page.
