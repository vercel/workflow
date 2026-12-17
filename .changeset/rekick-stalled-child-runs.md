---
"@workflow/core": patch
---

A parent awaiting child runs now wakes children that show no activity at its safety-net check (`WORKFLOW_CHILD_KICK_IDLE_MS`, default 5 minutes), so a child whose wake-up message was lost no longer holds the parent open, and checks at most an hour apart instead of six.
