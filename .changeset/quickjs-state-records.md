---
"@workflow/core": minor
---

Preserve deeply frozen values across QuickJS steps and store unchanged versions by reference. Steps that mutate these inputs should instead return a new frozen version.
