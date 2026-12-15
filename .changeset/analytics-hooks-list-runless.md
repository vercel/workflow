---
'@workflow/world': minor
'@workflow/world-local': minor
'@workflow/world-vercel': patch
'@workflow/web': patch
'@workflow/cli': minor
---

`world.analytics.hooks.list()` no longer requires a `runId`: without one it lists the project's hooks, and the web UI's Hooks tab now reads it. On the Vercel backend, `workflow inspect hooks` now asks for `--runId` instead of listing every hook.
