import { trace } from '@opentelemetry/api';
import { resumeHook } from 'workflow/api';
import {
  originatingRequestId,
  processInstanceId,
} from '@/workflows/inline_start';

/**
 * Resumes `inlineHookWorkflow`'s hook. On a World that can hold queue
 * messages, `resumeHook()` runs the woken orchestrator delivery here.
 * This route and the start fixture are pinned to iad1 in vercel.json:
 * resuming from another region intentionally queues instead of running here.
 */
export async function POST(req: Request) {
  const { token } = (await req.json()) as { token: string };
  const resumedAt = Date.now();
  const hook = await resumeHook(token, { resumedAt });
  return Response.json({
    runId: hook.runId,
    resumedAt,
    resumeReturnedAt: Date.now(),
    instance: processInstanceId(),
    requestId: originatingRequestId(),
    region: process.env.VERCEL_REGION ?? null,
    traceId: trace.getActiveSpan()?.spanContext().traceId,
  });
}
