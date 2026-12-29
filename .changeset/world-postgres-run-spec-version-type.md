---
"@workflow/world-postgres": patch
---

Declare `workflow_runs.spec_version` as the `varchar` column it is in the database, and compare it as an integer in SQL. The column keeps its type, so no migration rewrites the table.
