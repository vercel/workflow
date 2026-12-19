---
"@workflow/web": patch
---

Require a caller-supplied `WORKFLOW_VERCEL_AUTH_TOKEN` before applying `worldEnv` project, team, and environment overrides in `getWorldFromEnv()`.
