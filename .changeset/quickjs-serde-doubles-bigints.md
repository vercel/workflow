---
'@workflow/core': patch
---

With `WORKFLOW_VM=quickjs`, keep distinct doubles distinct and bigints outside int64 exact at workflow and step boundaries. Doubles whose low 32 bits matched (for example `0.1` and `0.2`) were serialized as references to each other, and bigints beyond ±2^63 were revived wrapped (for example `2n ** 70n` became `0n`).
