---
"@workflow/world-local": patch
"@workflow/world-postgres": patch
---

End a finished run's open `getWritable()` streams so their readers reach the end.
