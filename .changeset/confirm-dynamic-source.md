---
"@workflow/core": patch
---

Confirm stored dynamic workflow code before queueing a run when the World omits the code from its creation response. This prevents `start()` from rejecting a dynamic workflow the World saved successfully.
