---
"@workflow/core": patch
---

Avoid redundant per-turn `fullLog()` rebuilds/sorts in the spec 9 QuickJS orchestrator and reuse `delivery.ts`'s memoized encryption key across QuickJS execution and inline steps
