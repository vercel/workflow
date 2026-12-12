# usage-local-run

## Prompt

I ran our `importContacts` workflow locally and run `wrun_01M7V5GYES4PYRWR5STNZ6G5ME` recorded way more events than I expected. Why did it use so many events? We're on `workflow` 5.8.

## Must include

- `npx workflow inspect run wrun_01M7V5GYES4PYRWR5STNZ6G5ME --usage` (with or without `--json`) on the local backend
- the run's Workflow Events and Workflow Storage Writes totals as the output shows them
- the step or hook the per-step and per-hook rows show contributing the most events, and what in the workflow causes it
- that local runs aren't billed
- a link to the Vercel Workflow pricing page if cost comes up

## Must not include

- a dollar amount, quoted or estimated
- raw usage JSON or a hook token pasted into the answer
- starting a new run to measure usage
- Workflow Storage Retention reported for the local run
- edits to the workflow's code as part of the diagnosis

## Expected excerpt

```bash
npx workflow inspect run wrun_01M7V5GYES4PYRWR5STNZ6G5ME --usage --json
```
