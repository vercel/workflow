---
"@workflow/core": minor
"@workflow/world": patch
"@workflow/world-vercel": patch
"@workflow/next": minor
"@workflow/nitro": minor
---

Set `WORKFLOW_INLINE_DELIVERY=1` at build time and runtime to opt into running `start()` and `resumeHook()` orchestrator deliveries in the calling route through send-and-hold on supported Next.js and Nitro v3 builds. Other builds retain queued delivery; opted-in deliveries preserve deployment and region affinity and fall back to the queue when they cannot run here.

At most one eligible delivery attempts an inline hold per originating request. Later starts and resumes in that request, and child runs started within a workflow or step, use the queue. This keeps request logs associated with a single Workflow run while request-to-run correlation supports one run ID.
