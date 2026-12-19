---
"@workflow/world-postgres": minor
---

Export `handleConnectionErrors(pool)` so a `pg.Pool` passed to `createWorld({ pool })` can get the same `'error'` listeners as a pool the World creates, which keep a connection the server ends from ending the process
