---
'@workflow/core': patch
'@workflow/world': patch
'@workflow/world-local': patch
'@workflow/world-vercel': patch
---

Run inline steps ahead of their writes while a workflow awaits a hook or holds an open `AbortController`, on Worlds that store `consumedThrough`.
