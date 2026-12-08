---
"@workflow/core": patch
---

Log a warning when one step runs many times in a single run (100, 500 and 1000 times by default), the usual sign of a polling loop with no stop condition. Can be modified with `WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD`.
