# @workflow/cli

CLI Package bundled in the [Workflow SDK](https://workflow-sdk.dev).

## Deferred cancellation

Use the exact `workflowName` from `workflow inspect runs --json`. On Vercel, the
job targets pending and running runs created in the last 30 days in the selected
environment. The CLI asks for confirmation before submitting; pass `-y` in scripts.

```sh
workflow cancel --backend vercel --deferred -n 'workflow//./orders//submit' --limit 50000
workflow cancel --backend vercel --job <job-id> --watch
```

The first command prints a job ID. The second follows progress without submitting
another job. Ctrl+C stops watching, not the job. Add `--json` for one snapshot
per line. Without `--deferred` or `--job`, cancellation remains synchronous.
