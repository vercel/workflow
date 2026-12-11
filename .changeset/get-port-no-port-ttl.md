---
'@workflow/core': patch
---

Reuse a "no listening port" answer for 5 seconds, so a process without a detectable port no longer queries the OS (`lsof`, `netstat` or `/proc`) on every workflow replay and step.
