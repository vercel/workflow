---
"@workflow/core": minor
"workflow": minor
---

Support inline delivery for atomic start Hooks and synchronous `hook: ({ runId }) => options` factories using the SDK-minted candidate ID.

The deprecated `experimental_hook` alias accepts the same factory. Held candidates use the normal admission-gated orchestrator handler, retain queue-first publication and caller confirmation, and reuse one send key during held-send recovery. Factories run once before publication and can derive Hook tokens and metadata without replacing the run ID.
