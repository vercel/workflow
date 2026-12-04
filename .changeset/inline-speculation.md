---
"@workflow/core": patch
---

Opted-in inline deliveries prepare the orchestrator and compiled workflow caches while the held send is in flight, without writing events or starting steps; `WORKFLOW_INLINE_SPECULATION=0` disables preparation. Start and consume spans include phase timings for time to first step.
