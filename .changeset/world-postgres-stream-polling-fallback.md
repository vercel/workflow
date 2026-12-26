---
"@workflow/world-postgres": patch
---

Add a 1-second incremental polling fallback to live `streams.get()` readers when `LISTEN`/`NOTIFY` notifications are missed (such as behind a transaction-mode connection pooler), and log a warning once per pool when PgBouncer 1.26+ reports a non-session `pgbouncer.pool_mode` at login.
