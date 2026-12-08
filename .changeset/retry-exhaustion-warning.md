---
"@workflow/core": patch
---

Log a warning when steps with the same name run out of retries 10 times in one run, suggesting `FatalError` for errors that retrying won't fix and an idempotency check. Set `WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD` to change the count, or `0` to turn the warning off.
