---
"@workflow/core": patch
"@workflow/builders": minor
"@workflow/next": minor
"workflow": patch
---

Next.js production builds opted in with `WORKFLOW_INLINE_DELIVERY=1` include per-workflow inline entries and a shared serde prelude only in routes importing those workflows. Builds without the opt-in omit the entries and imports; missing steps or an unavailable QuickJS engine leave delivery to the queue.
