---
'@workflow/core': patch
---

Reject QuickJS replays that cannot match step, hook, wait or workflow attribute events to the workflow. Retry from a fresh log and report `CORRUPTED_EVENT_LOG` if replay still diverges.
