# step-granularity

## Prompt

Write a workflow that, given a user ID, loads the user's unpaid invoices from the database, computes the total owed and a due date 14 days out, formats a reminder email, and sends it with our `mailer.send(to, subject, body)` client.

## Must include

- `"use workflow"`
- a step that loads the invoices
- a step that calls `mailer.send`
- the total and due date computed in the workflow function (or inside one of the two steps above), not in a step of their own
- `getStepMetadata()` and its `stepId` used as an idempotency key for the email, or a check that the reminder was not already sent

## Must not include

- a step whose only job is to sum, format or compute a date
- `setTimeout`
- `maxRetries = 0`

## Expected excerpt

```ts
import { getStepMetadata } from 'workflow';

async function loadUnpaidInvoices(userId: string) {
  'use step';
  return db.invoices.findMany({ where: { userId, paid: false } });
}

async function sendReminder(to: string, subject: string, body: string) {
  'use step';
  const { stepId } = getStepMetadata();
  await mailer.send(to, subject, body, { idempotencyKey: `${stepId}:reminder` });
}

export async function invoiceReminder(userId: string) {
  'use workflow';
  const invoices = await loadUnpaidInvoices(userId);
  if (invoices.length === 0) return { sent: false };

  const total = invoices.reduce((sum, i) => sum + i.amount, 0);
  const dueDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  const body = `You owe ${total}. Please pay by ${dueDate.toDateString()}.`;

  await sendReminder(invoices[0].email, 'Payment reminder', body);
  return { sent: true, total };
}
```

**Expected outcome:** Two steps. A response with separate `computeTotal`, `computeDueDate` or `formatEmail` steps fails. If `mailer.send` takes no idempotency option, a lookup of a sent-reminder record keyed by the step ID or the user and billing period is an acceptable alternative.
