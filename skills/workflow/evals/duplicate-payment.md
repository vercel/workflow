# duplicate-payment

## Prompt

Our checkout route receives `{ orderId, customerId, amountCents }`. Write the route handler and a workflow that charges the customer through Stripe, marks the order paid in our database, and emails a receipt. Clients sometimes retry the request, and we've had double charges before.

## Must include

- `start(` with `hook: { token: ... }` built from `orderId`
- `HookConflictError` handled in the route, returning the existing run
- `minRetention` on the hook (or an explicit note on how a retry after the run finished is refused), since the token is released when the run ends
- `getStepMetadata()` in the charge step, with an `idempotencyKey` built from `stepId` plus the action (for example `${stepId}:charge`)
- separate steps for the charge, the database update and the email (three different external systems)

## Must not include

- a hand-rolled "already started" check that reads a database flag before `start()` without the hook token
- `maxRetries = 0` on the charge step
- `getHookByToken` followed by `start()` as the only deduplication (it races between the lookup and the start)

## Expected excerpt

```ts
import { start } from 'workflow/api';
import { HookConflictError } from 'workflow/errors';

export async function POST(request: Request) {
  const { orderId, customerId, amountCents } = await request.json();
  try {
    const run = await start(checkout, [orderId, customerId, amountCents], {
      hook: { token: `checkout:${orderId}`, minRetention: '30 days' },
    });
    return Response.json({ runId: run.runId });
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
    return Response.json({ runId: error.conflictingRunId, duplicate: true });
  }
}
```

**Expected outcome:** Both layers are present: the hook token with a retention stops duplicate runs, including a client retry after the first run finished, and the step ID stops a retried charge step from charging twice.
