---
'@workflow/core': patch
---

Fix awaiting `returnValue` of a child run started with a start Hook, which polled instead of waiting on the child-run completion hook
