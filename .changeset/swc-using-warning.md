---
"@workflow/builders": patch
"@workflow/next": patch
"@workflow/rollup": patch
---

Warn at build time when a workflow or step file uses `using` with something other than a Workflow hook, since `@swc/core` 1.16 can lose its errors (swc-project/swc#12531).
