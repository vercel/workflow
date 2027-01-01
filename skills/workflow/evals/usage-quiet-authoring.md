# usage-quiet-authoring

## Prompt

Write a workflow that sends a welcome email when a user signs up, waits 3 days, and then sends a follow-up email if they haven't finished onboarding. We store `onboardingCompletedAt` on the user record.

## Must include

- one step per email and a step that reads the user record
- `sleep('3 days')` (or an equivalent duration) in the workflow function
- a deduplication key for each email built from `getStepMetadata().stepId`

## Must not include

- `inspect run`, `--usage`, or usage numbers
- event counts, storage sizes, dollar amounts or pricing links
- `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE`

## Expected excerpt

```ts
import { sleep } from 'workflow';

export async function onboarding(userId: string) {
  'use workflow';
  await sendWelcomeEmail(userId);
  await sleep('3 days');
  const user = await getUser(userId);
  if (!user.onboardingCompletedAt) {
    await sendFollowUpEmail(userId);
  }
}
```
