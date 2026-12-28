---
"@workflow/world": minor
---

Add opt-in per-run `executionContext.maxEvents` support in `getMaxEventsForRun()` (bounded by `MAX_CUSTOM_EVENTS_PER_RUN = 1_000_000`) so self-snapshotting runs that never replay the full event log can request a higher event ceiling while keeping the 25,000 default untouched for replay-based runs.
