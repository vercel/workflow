---
"@workflow/core": patch
---

Stop abort-stream readers with a shared reason after a step finishes, so a signal that outlives an inline step no longer keeps that replay's workflow VM context alive.
