---
'@workflow/world': patch
'@workflow/world-local': patch
'@workflow/world-postgres': patch
---

Refuse an out-of-band `hook_received` on an in-band-only `AbortController` hook of a single-orchestrator run with 409 `hook-resume-in-band-only`.
