---
'@workflow/core': patch
---

Propagate a workflow-owned AbortSignal through child and grandchild starts. A parent abort wakes children waiting on the signal and reaches in-flight child steps after the spawning step has returned.
