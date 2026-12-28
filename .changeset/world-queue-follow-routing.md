---
"@workflow/world": minor
"@workflow/world-vercel": minor
"@workflow/world-postgres": minor
---

Add opt-in `routing: 'follow'` support to `QueueOptions` and `WorldCapabilities.queueFollowRouting` so unpinned queue consumers (such as `WorldActor` delayed alarms and handovers) can route messages to the active deployment for an environment or preview branch instead of pinning to the sender's deployment.
