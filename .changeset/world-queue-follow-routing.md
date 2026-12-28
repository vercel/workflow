---
"@workflow/world": minor
"@workflow/world-vercel": minor
---

Add opt-in `routing: 'follow'` support to `QueueOptions` and `WorldCapabilities.queueFollowRouting` in `@workflow/world`, and implement it in `@workflow/world-vercel`, so unpinned queue consumers (such as `WorldActor` delayed alarms and handovers) can route messages to the active deployment for an environment or preview branch instead of pinning to the sender's deployment.
