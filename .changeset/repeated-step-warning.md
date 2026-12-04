---
"@workflow/core": patch
---

Log a warning when one step runs many times in a single run (100, 500 and 1000 times by default), the usual sign of a polling loop with no stop condition. Sleeps and other events between those steps don't reset the count, and a `Promise.all()` fan-out over one step counts once. Set `WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD` to change the first milestone, or to `0` to turn the warning off.
