---
"@workflow/world": minor
---

Exempt runs whose `executionContext.eventLimitExempt === true` in `isEventLimitExemptRun()` (returning `Number.MAX_SAFE_INTEGER` via `getMaxEventsForRun()`, matching QuickJS snapshotted runs) so self-snapshotting consumers that never replay the full event log can opt out of the 25,000 default while leaving full-log-replay runs untouched.
