# @workflow/next

Next.js plugin for [Workflow SDK](https://workflow-sdk.dev).

Set `WORKFLOW_INLINE_DELIVERY=1` at build time and runtime to opt into running
`start()` and `resumeHook()` deliveries in the calling Node.js route on Worlds
that support queue holds. Opted-in production builds include per-workflow
inline entries in routes that import those workflows. Other builds keep the
queued layout without these entries. Rebuild after changing the setting.
