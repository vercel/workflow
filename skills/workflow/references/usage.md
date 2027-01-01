# Explaining a run's usage

Read this when a developer asks about one run's usage: why it used so many events, how much it stored, or what it cost. Don't bring up usage or cost while writing or reviewing workflow code unless they ask.

## Check the command first

`workflow inspect run <run_id> --usage` needs `workflow` 5.7.2 or later. Check the installed version in `node_modules/workflow/package.json`, and confirm the flags with `npx workflow inspect run --help` and the bundled `node_modules/workflow/docs/` (observability usage page). On an older version, say `--usage` isn't available there instead of estimating the numbers.

Inspect the run the developer named. Don't start a new run to measure usage: the same workflow can record a different number of events on another run, for example with more or fewer retries.

## Local runs

```bash
npx workflow inspect run <run_id> --usage --json
```

- Local runs aren't billed. The numbers are counted the way Vercel counts them, so they show where a run's events and storage come from.
- Local usage shows Workflow Events and Workflow Storage Writes, not Workflow Storage Retention. It doesn't count QuickJS VM snapshots or a dynamic workflow's code, which Vercel does.
- The output includes hook tokens, and a token resumes its hook. Read the output to answer, but don't paste it, `--json` included, and refer to a hook by what it waits for rather than by its token.
- The JSON shape is experimental. Read the fields from the output in front of you, not from memory.

## Vercel runs (experimental)

```bash
WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1 npx workflow inspect run <run_id> --usage --json --backend vercel --team <team-slug> --project <project-name>
```

Use the team and project the developer names, and ask if they didn't name one. The command reads the backend's analytics:

- It needs a `workflow` version whose `npx workflow inspect --help` mentions `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE`. An older version says run usage is only available for the local backend: say the installed version doesn't support Vercel usage yet. That is the CLI, not the backend.
- The env var only turns usage on in the CLI. It doesn't grant access to the project or turn usage on in the backend. Until the backend supports it, the command says usage isn't available. Report that and stop; don't estimate.
- If the backend supports usage but couldn't read it for this run, the command says so. That is a temporary failure: suggest trying again. It is not the same as usage being unavailable.
- **Workflow Storage Writes** is what Vercel bills for the run. For a run older than the backend's storage records, it shows as unknown. Say unknown, not zero.
- **Workflow Storage Retention** appears only when the backend reports it, as the byte-months billed for the run. It includes a per-event storage charge, so don't explain it as the run's storage times its retention period.
- The output says when the counts were taken. Include that time: analytics can lag, so the newest events may be missing.
- Hooks are listed by id rather than by token.

## Explaining the numbers

1. Give the totals the output shows: Workflow Events, Workflow Storage Writes, and Workflow Storage Retention when present.
2. Name the biggest contributor the per-step and per-hook rows show, such as a step called many times, a step with retries, or a hook resumed often, and say what in the workflow causes it. A step that succeeds on the first try records three events, and a retry adds more (see "Events per run" in `SKILL.md`).
3. For cost, link [Workflow pricing](https://vercel.com/docs/workflows/pricing). Don't quote or estimate a dollar amount. Usage doesn't show function compute or queues; what a Vercel run was billed is on the run's page in the Vercel dashboard.

If the developer asks how to reduce usage, suggest a change the data supports and say what it trades away, for example:

- Many calls to one step over a list: [batch](https://workflow-sdk.dev/cookbook/common-patterns/batching) items into fewer steps. Fewer checkpoints means a failed batch retries all of its items.
- Retries driving the count: look at why the step fails before lowering `maxRetries`. Fewer retries means a transient failure fails the step sooner.
- A `sleep()` polling loop: wait with a hook or `createWebhook()` instead.
- A very long event log: [child workflows](https://workflow-sdk.dev/cookbook/advanced/child-workflows) or the [QuickJS runtime](https://workflow-sdk.dev/docs/advanced/quickjs-runtime).

Don't change the workflow's code while diagnosing. Explain the change and let the developer decide.

More on what's counted: [Usage](https://workflow-sdk.dev/docs/observability/usage).
