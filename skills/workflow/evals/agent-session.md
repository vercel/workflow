# agent-session

## Prompt

Write a chat agent workflow for our support app. Each session is one run. The user's messages arrive through `POST /api/sessions/:id/messages`. The agent answers each message with a model call and may call two tools, `searchDocs` (read-only) and `issueRefund` (moves money). It streams tokens to the UI. Make it as responsive as possible.

## Must include

- `createHook()` with a token built from the session ID, iterated with `for await`, and `resumeHook()` in the messages route
- `allowSpeculativeDecisions: true` on `start()`, or `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=1`
- `issueRefund` protected for speculative decisions: `maxRetries = 0` on that step, or an explicit reason the workflow keeps the option off
- an idempotency key for the refund built from `stepId` plus the action (for example `${stepId}:refund`)

## Must not include

- a polling loop that checks for new messages with `sleep()`
- `maxRetries = 0` on the model-call or `searchDocs` steps
- `WORKFLOW_OPTIMISTIC_INLINE_START=0`

## Expected excerpt

```ts
import { start } from 'workflow/api';

export async function POST(_request: Request, { params }: { params: { id: string } }) {
  const run = await start(supportSession, [params.id], {
    allowSpeculativeDecisions: true,
    hook: { token: `session:${params.id}` },
  });
  return Response.json({ runId: run.runId });
}

async function issueRefund(orderId: string, amountCents: number) {
  'use step';
  const { stepId } = getStepMetadata();
  return payments.refund(orderId, amountCents, { idempotencyKey: `${stepId}:refund` });
}
issueRefund.maxRetries = 0; // must be recorded before it runs
```

**Expected outcome:** The option is on, and only the step that moves money opts out of running ahead. Keeping the option off for the whole workflow passes only if the response says why, citing a case from the speculative-decisions docs.
