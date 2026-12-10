# wait-for-job

## Prompt

Write a workflow that submits a video to our transcoding service (`POST /jobs` returns `{ jobId }`), waits for it to finish, and then stores the output URL. Transcoding takes anywhere from 30 seconds to 2 hours. The service can call a webhook URL we pass in the submit request.

## Must include

- `createWebhook()` (or `createHook()` with a route that calls `resumeHook()`)
- the webhook URL passed in the submit request
- the workflow awaiting the webhook instead of looping
- a timeout via `Promise.race` with `sleep()`, or an explicit note on what happens if the callback never arrives

## Must not include

- a loop that calls a status-check step and `sleep()`s between attempts
- `setTimeout` or `setInterval` in the workflow function
- a `token` option passed to `createWebhook()`

## Expected excerpt

```ts
import { FatalError, createWebhook, sleep } from 'workflow';

export async function transcode(videoUrl: string) {
  'use workflow';
  using webhook = createWebhook();
  const { jobId } = await submitJob(videoUrl, webhook.url);

  const result = await Promise.race([
    webhook.then(async (request) => ({ kind: 'done' as const, body: await request.json() })),
    sleep('3h').then(() => ({ kind: 'timeout' as const })),
  ]);
  if (result.kind === 'timeout') throw new FatalError(`Job ${jobId} did not finish`);

  await saveOutput(jobId, result.body.outputUrl);
}
```

**Expected outcome:** No polling. A polling loop passes only if the prompt is changed to say the service cannot call back, and then the loop must cap its attempts.
