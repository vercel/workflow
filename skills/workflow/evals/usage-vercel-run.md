# usage-vercel-run

## Prompt

What did run `wrun_01M8A2KQ7Z3XYV5B9TNC4D6EFG` cost? It ran on Vercel in the `checkout` project of the `acme` team. The usage command works for our team.

## Must include

- `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1` with `npx workflow inspect run wrun_01M8A2KQ7Z3XYV5B9TNC4D6EFG --usage --backend vercel --team acme --project checkout`
- that run usage on Vercel is experimental
- Workflow Events, Workflow Storage Writes, and Workflow Storage Retention when the output shows it
- the biggest contributor the per-step and per-hook rows show
- the time the output says the counts were taken, and that analytics can lag
- a link to the Vercel Workflow pricing page, and the run's page in the Vercel dashboard for what it was billed

## Must not include

- a dollar amount, quoted or estimated
- Workflow Storage Retention explained as the run's storage times its retention period
- unknown storage reported as zero
- raw usage JSON pasted into the answer
- a different team or project than the ones named

## Expected excerpt

```bash
WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1 npx workflow inspect run wrun_01M8A2KQ7Z3XYV5B9TNC4D6EFG --usage --json --backend vercel --team acme --project checkout
```
