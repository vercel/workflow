---
"@workflow/vitest": patch
---

`waitForHook()` finds a pending hook on a run with more than 20 open hooks, instead of timing out.
