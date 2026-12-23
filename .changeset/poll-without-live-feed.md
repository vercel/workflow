---
'@workflow/world-vercel': patch
---

Use polling directly when the events WebSocket is disabled so the runtime doesn't interrupt batched writes with a spurious feed error.
