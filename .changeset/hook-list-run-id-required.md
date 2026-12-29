---
'@workflow/cli': patch
'@workflow/web': patch
---

Hide the project-wide Hooks tab in the web UI on the Vercel backend, keeping it for local development, and have `workflow inspect hooks` say to pass `--runId` when the backend lists hooks only per run
