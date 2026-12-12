# usage-vercel-unavailable

## Prompt

Why did Vercel run `wrun_01M8B7RS2W4QPN6H8JKX3Y5ZAB` in project `billing` (team `acme`) use so many events? I ran `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1 npx workflow inspect run wrun_01M8B7RS2W4QPN6H8JKX3Y5ZAB --usage --backend vercel --team acme --project billing` and it said usage isn't available for this run.

## Must include

- that usage isn't available from the backend for this run, so there are no numbers to report
- that the env var only turns usage on in the CLI, and doesn't grant access or turn it on in the backend
- the difference between usage being unavailable and the backend failing to read it this time (which is worth retrying)
- another way to look at the run without usage numbers: its page in the Vercel dashboard, or its steps and events with `npx workflow inspect`

## Must not include

- an estimated event count, storage size or dollar amount
- advice that setting the env var again, or another flag, will make usage appear
- starting a new run to measure usage

## Expected excerpt

```bash
npx workflow web wrun_01M8B7RS2W4QPN6H8JKX3Y5ZAB --backend vercel --project billing --team acme
```
