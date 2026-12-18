---
"@workflow/world-postgres": minor
---

Add a `graphileSchema` option to `createWorld()` and `migrateDatabase()` that sets the schema Graphile Worker installs into and the World queries, so an app no longer needs a process-wide `GRAPHILE_WORKER_SCHEMA`
