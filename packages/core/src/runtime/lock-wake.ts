import { LOCK_REFUSAL_CODES, WorkflowWorldError } from '@workflow/errors';
import {
  isTerminalWorkflowRunStatus,
  type LockHandoff,
  SPEC_VERSION_LOCKS,
  type WorkflowInvokePayload,
  type World,
} from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { liveDelivery } from './delivery-watchdog.js';
import { getWorkflowQueueName } from './helpers.js';
import { publishHookWakeWithRetry } from './hook-wake.js';

const LOCK_REFUSALS: ReadonlySet<string> = new Set(
  Object.values(LOCK_REFUSAL_CODES)
);

/**
 * A lock write the World refused for good (`LOCK_REFUSAL_CODES`): nothing
 * was committed, and the same request is refused again on every replay.
 */
export function isLockRefusal(error: unknown): boolean {
  return (
    WorkflowWorldError.is(error) &&
    typeof error.code === 'string' &&
    LOCK_REFUSALS.has(error.code)
  );
}

/**
 * Whether the World refused a `lock_released` because the run had already
 * ended: a run cancelled while a step ran, say, whose release comes after the
 * end of the run released its calls. The release has nothing left to do, so
 * the caller logs it and goes on rather than failing a run that has ended.
 * Reads the run only for a `NOT_HELD` refusal; a run it can't read counts as
 * running, so the refusal stands.
 */
export async function isReleaseAfterRunEnded(
  world: World,
  runId: string,
  error: unknown
): Promise<boolean> {
  if (
    !WorkflowWorldError.is(error) ||
    error.code !== LOCK_REFUSAL_CODES.NOT_HELD
  ) {
    return false;
  }
  try {
    const run = await world.runs.get(runId, { resolveData: 'none' });
    return isTerminalWorkflowRunStatus(run.status);
  } catch {
    return false;
  }
}

/** The log message for a release {@link isReleaseAfterRunEnded} let go. */
export const RELEASE_AFTER_RUN_ENDED_MESSAGE =
  'experimental_lock() release came after the run ended, so its lock was already released';

/**
 * Wake the runs a lock write handed slots to (`EventResult.lockHandoffs`),
 * so each claims its slot at once rather than at its backstop.
 *
 * The World cannot publish these wakes (it has no queue), so the writing
 * runtime does, right after its write returns. Like every spec 9 orchestrator
 * wake, it carries no idempotency key. A wake that can't be published is
 * logged, not thrown: the waiter's backstop timer, at most about a minute
 * out near the head of the queue, finds the grant, which the World keeps for
 * it until then.
 *
 * A handoff to the writing run itself is not published: the caller gets
 * those correlation ids back and claims them in this delivery. A lock tick
 * (`lock-tick.ts`) writes for no run, and passes `undefined`.
 *
 * `namespace` is the queue namespace of the flow route that wrote: the one
 * its `workflowEntrypoint()` options name, resolved at build time, so a
 * process missing `WORKFLOW_QUEUE_NAMESPACE` at runtime still wakes on the
 * topics the route's trigger consumes. The waiters' runs belong to the same
 * app, whose namespace is the same on every deployment. Without one (a
 * caller outside the flow route, such as `cancelRun()`),
 * `WORKFLOW_QUEUE_NAMESPACE` applies.
 */
export async function publishLockHandoffWakes(
  world: World,
  writerRunId: string | undefined,
  handoffs: readonly LockHandoff[] | undefined,
  namespace?: string
): Promise<string[]> {
  if (!handoffs || handoffs.length === 0) return [];
  const own: string[] = [];
  // One wake per run, however many of its calls got a slot.
  const others = new Map<string, LockHandoff>();
  for (const handoff of handoffs) {
    if (handoff.runId === writerRunId) own.push(handoff.correlationId);
    else if (!others.has(handoff.runId)) others.set(handoff.runId, handoff);
  }
  await Promise.all(
    [...others.values()].map(async (handoff) => {
      if (handoff.workflowName === undefined) {
        runtimeLogger.warn(
          'Handed a lock slot to a run whose workflow name is unknown; it claims it at its backstop',
          { workflowRunId: writerRunId, grantedRunId: handoff.runId }
        );
        return;
      }
      try {
        await publishHookWakeWithRetry(
          () =>
            liveDelivery(world).queue(
              getWorkflowQueueName(handoff.workflowName as string, namespace),
              {
                runId: handoff.runId,
                // Only a run at spec 11 or later can wait on a lock.
                runSpecVersion: SPEC_VERSION_LOCKS,
              } satisfies WorkflowInvokePayload,
              {
                ...(handoff.deploymentId !== undefined && {
                  deploymentId: handoff.deploymentId,
                }),
                specVersion: SPEC_VERSION_LOCKS,
              }
            ),
          world.isDeploymentUnavailableError?.bind(world)
        );
      } catch (error) {
        runtimeLogger.warn(
          'Handed a lock slot to a run but could not wake it; it claims the slot at its backstop',
          {
            workflowRunId: writerRunId,
            grantedRunId: handoff.runId,
            correlationId: handoff.correlationId,
            error: error instanceof Error ? error.message : String(error),
          }
        );
      }
    })
  );
  return own;
}
