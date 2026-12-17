---
'@workflow/cli': patch
'@workflow/web': patch
---

Remove the project-wide Hooks tab from the web UI, and have `workflow inspect hooks` say to pass `--runId` when the backend lists hooks only per run
