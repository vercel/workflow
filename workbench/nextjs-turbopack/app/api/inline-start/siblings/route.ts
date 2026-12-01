import { start } from 'workflow/api';
import {
  inlineTimingWorkflow,
  originatingRequestId,
  processInstanceId,
} from '@/workflows/inline_start';

/** Two starts from one HTTP request share its single inline attempt. */
export async function POST(req: Request) {
  const { sequential } = (await req.json()) as { sequential?: boolean };
  const startCalledAt = Date.now();
  const first = start(inlineTimingWorkflow, [startCalledAt]);
  const second = sequential
    ? first.then(() => start(inlineTimingWorkflow, [startCalledAt]))
    : start(inlineTimingWorkflow, [startCalledAt]);
  const runs = await Promise.all([first, second]);
  return Response.json({
    runIds: runs.map((run) => run.runId),
    instance: processInstanceId(),
    requestId: originatingRequestId(),
  });
}
