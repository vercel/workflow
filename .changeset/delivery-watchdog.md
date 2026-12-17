---
"@workflow/core": patch
"@workflow/world-vercel": patch
"@workflow/world": patch
"@workflow/errors": patch
---

Abandon and redeliver a queue delivery that stops making progress, such as one whose await never settles (delivery watchdog, `WORKFLOW_DELIVERY_WATCHDOG_MS`), and release the Vercel queue lease of a stalled or timed-out delivery within seconds instead of renewing it until the visibility timeout lapses.
