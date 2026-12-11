---
"@workflow/core": patch
---

Achieve observability and latency telemetry parity for QuickJS: thread `latencyTracking` (TTFS/STSO/RSFS) and `resumeTracking` (hook-resume TTR) into QuickJS step execution, tag `workflow.vm: 'node'` on `node:vm` spans, and record QuickJS startup phase attributes (`wasm_compile_ms`, `baseline`, `baseline_ms`, `vm_boot_ms`, `replay_ms`, `events_replayed`)
