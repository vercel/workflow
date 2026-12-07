import { setTimeout as delay } from 'node:timers/promises';
import { getRun } from 'workflow/api';
import { getWorld } from 'workflow/runtime';

/**
 * A run's outcome and event log, read by this deployment, for
 * packages/core/e2e/e2e-inline-start.test.ts. Waits up to `waitMs` (default
 * and maximum 60s) for the run to finish. Answers `{ status, completedAt,
 * returnValue, events: [{ eventType, correlationId, createdAt }] }`.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ runId: string }> }
) {
  const { runId } = await params;
  const requestedWaitMs = Number(
    new URL(req.url).searchParams.get('waitMs') ?? 60_000
  );
  const waitMs = Number.isFinite(requestedWaitMs)
    ? Math.max(0, Math.min(60_000, requestedWaitMs))
    : 60_000;
  const deadline = Date.now() + waitMs;
  const world = await getWorld();
  let entity = await world.runs.get(runId, { resolveData: 'none' });
  const isPending = () =>
    entity.status === 'pending' || entity.status === 'running';

  // Keep polling in this request's awaited work. Racing returnValue against
  // a timeout would leave its unbounded poller alive after the response.
  while (isPending() && Date.now() < deadline) {
    await delay(Math.max(0, Math.min(100, deadline - Date.now())), undefined, {
      signal: req.signal,
    });
    entity = await world.runs.get(runId, { resolveData: 'none' });
  }
  const returnValue = isPending()
    ? undefined
    : await getRun(runId).returnValue.catch((error: unknown) => ({
        error: String(error),
      }));
  const page = await world.events.list({
    runId,
    resolveData: 'none',
    pagination: { limit: 1000, sortOrder: 'asc' },
  });
  return Response.json({
    status: entity.status,
    completedAt: entity.completedAt?.getTime() ?? null,
    returnValue: returnValue ?? null,
    events: page.data.map((e) => ({
      eventType: e.eventType,
      correlationId: e.correlationId ?? null,
      createdAt: new Date(e.createdAt).getTime(),
    })),
  });
}
