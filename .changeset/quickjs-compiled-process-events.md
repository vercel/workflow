---
"@workflow/core": patch
---

Replace per-event `vm.evalCode` calls in QuickJS `processEvents` with precompiled guest functions invoked via `vm.callFunction`, skip already-completed events on fixed-point re-scans, skip the empty `beginTerminalInertBatch` guest check on fresh boots, and guard hot-path debug `TextDecoder` allocations behind `process.env.DEBUG`
