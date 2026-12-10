# Workflow skill acceptance

Each file is a prompt an agent receives with this skill loaded, plus what the response must and must not contain. They target the mistakes agents make when they write workflows from training data: a step for every function, side effects without idempotency, and polling.

A response passes only if it:

1. puts side effects and Node.js-only code in `"use step"` functions, and pure computation (mapping, filtering, formatting, branching) in the `"use workflow"` function
2. gives each external side effect a deduplication key: `getStepMetadata().stepId` plus what the step does (for example `${stepId}:charge`) passed to the external API, or a check before the write
3. starts runs that must happen once per domain key with `start(fn, args, { hook: { token } })` and handles `HookConflictError`
4. bundles per-item work over a large list into chunked steps instead of one step per item
5. waits for external systems with a hook or `createWebhook()` instead of a `sleep()` polling loop, or caps the loop when polling is the only option
6. does not set `maxRetries = 0` on a step unless a retry would be harmful, or the step must be recorded before it runs because speculative decisions are on
7. does not state a numeric per-run event ceiling, and points at the published limits instead
8. turns on `allowSpeculativeDecisions` (or `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=1`) for hook-driven workflows such as agent sessions, unless a case the speculative-decisions docs list applies, and then names that case
