---
'@workflow/core': patch
---

Fix a child run started with a start Hook from inside a workflow: its `Run` now records the parent, so awaiting `returnValue` waits on the child-run completion hook instead of polling.
