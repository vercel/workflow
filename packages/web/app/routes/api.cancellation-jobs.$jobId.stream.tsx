import {
  CancellationJobIdSchema,
  type CancellationJobSnapshot,
  isTerminalCancellationJob,
} from '@workflow/world';
import { getCancellationJob } from '~/server/workflow-server-actions.server';
import type { Route } from './+types/api.cancellation-jobs.$jobId.stream';

/**
 * A read-only, same-origin EventSource. Each browser reconnect starts with a
 * fresh cumulative status, then the SDK resumes immediately after its sequence.
 * Neither the browser nor the UI server needs to enumerate runs.
 */
export async function loader({ params, request }: Route.LoaderArgs) {
  const id = CancellationJobIdSchema.safeParse(params.jobId);
  if (!id.success) return new Response(null, { status: 400 });

  try {
    const job = await getCancellationJob(id.data);
    if (!job) return new Response(null, { status: 404 });
    const current = await job.getStatus();
    const headers = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    };
    const encoder = new TextEncoder();
    const event = (row: CancellationJobSnapshot) =>
      encoder.encode(`data: ${JSON.stringify(row)}\n\n`);
    if (isTerminalCancellationJob(current)) {
      return new Response(event(current), { headers });
    }
    const body = job
      .getReadable({ after: current.sequence, signal: request.signal })
      .pipeThrough(
        new TransformStream<CancellationJobSnapshot, Uint8Array>({
          start(controller) {
            controller.enqueue(event(current));
          },
          transform(row, controller) {
            controller.enqueue(event(row));
          },
        })
      );
    return new Response(body, { headers });
  } catch {
    // EventSource only exposes the connection failure, never the backend's
    // error body or credentials. The UI can reconnect without resubmitting.
    return new Response(null, { status: 502 });
  }
}
