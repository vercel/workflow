---
"@workflow/core": minor
"workflow": minor
"@workflow/cli": patch
---

Hook retention and idempotent start settings are now stable. Renamed `start(workflow, args, { experimental_hook })` to `start(workflow, args, { hook })`, and Hook retention `experimental_minRetention` to `minRetention` on both `start({ hook })` and `createHook()`. The old names keep working as deprecated aliases; passing both names with different values throws.
