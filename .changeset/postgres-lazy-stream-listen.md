---
"@workflow/world-postgres": patch
---

Open the stream `LISTEN` connection on the first stream read instead of in `createWorld()`, and report its failure to that read
