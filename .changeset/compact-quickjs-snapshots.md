---
'@workflow/core': minor
'@workflow/builders': minor
'workflow': minor
---

Add `WORKFLOW_VM=quickjs-compact`: QuickJS with snapshots that hold only the run's own state and refer to the workflow bundle's code, instead of a copy of the VM's memory. Set it at build time and at run time. The build embeds the engine and the compiled bundle in the workflow function; other builds are unchanged.
