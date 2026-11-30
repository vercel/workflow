---
'@workflow/core': patch
---

Deliver a force-claimed hook's rejection in event-log order on replay, so a takeover that lands right after a step result no longer makes a cold replay diverge with `CORRUPTED_EVENT_LOG`.
