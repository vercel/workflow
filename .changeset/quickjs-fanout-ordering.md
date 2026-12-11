---
"@workflow/core": patch
---

Port `node:vm` fan-out ordering and non-inert inline creation batching to spec 9 QuickJS: commit inline `step_started` events first in a single creation batch, launch inline bodies immediately, and overlap background `step_created` batches and batched step queue sends beside them
