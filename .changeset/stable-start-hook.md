---
"@workflow/core": minor
"workflow": minor
"@workflow/cli": patch
---

Stabilize idempotent starts: `start(workflow, args, { experimental_hook })` is now `start(workflow, args, { hook })`, and Hook retention `experimental_minRetention` is now `minRetention` on both `start({ hook })` and `createHook()`. The old names keep working as deprecated aliases; passing both names with different values throws.
