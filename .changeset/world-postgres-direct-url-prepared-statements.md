---
"@workflow/world-postgres": minor
---

Add native support for split pooled/direct PostgreSQL platforms (Supabase, Neon, PlanetScale Postgres):

- Add `directConnectionString` (`WORKFLOW_POSTGRES_DIRECT_URL`) for `LISTEN`/`NOTIFY` and `bootstrap` migrations, with automatic discovery of `POSTGRES_URL`, `DATABASE_URL_UNPOOLED`, and `POSTGRES_URL_NON_POOLING`.
- Add `preparedStatements` (`WORKFLOW_POSTGRES_PREPARED_STATEMENTS=0`) to disable named prepared statements in Drizzle storage lookups and Graphile Worker (`noPreparedStatements: true`) for poolers such as Supabase's shared Supavisor pooler.
- Multiplex all World `LISTEN` channels (streams, run-status waits, live event feed, and invocation notifications) onto one shared connection per World instance.
