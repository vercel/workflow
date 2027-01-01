import { stepLogger } from '../logger.js';

/** A step retry scheduled further out than this logs a warning. */
export const LONG_RETRY_AFTER_WARNING_MS = 24 * 60 * 60 * 1000;

/**
 * Logs a warning when a step's retry is scheduled more than
 * {@link LONG_RETRY_AFTER_WARNING_MS} from now, and returns whether it did.
 *
 * A step keeps one queue message across its retries, and a queue caps how
 * long it defers a message (Vercel Queues included). A retry further out than
 * the cap is delivered early and deferred again, once per cap, until it is
 * due, and each of those deliveries reads the run's event log. A wait that
 * long is cheaper as a `sleep()` in the workflow between two step calls.
 */
export function warnIfLongRetryAfter(params: {
  workflowRunId: string;
  stepName: string;
  attempt: number;
  retryAt: Date;
  nowMs?: number;
}): boolean {
  const { workflowRunId, stepName, attempt, retryAt } = params;
  const delayMs = retryAt.getTime() - (params.nowMs ?? Date.now());
  if (!(delayMs > LONG_RETRY_AFTER_WARNING_MS)) return false;
  stepLogger.warn(
    'Step retryAfter is more than 1 day away. Queues cap how long they defer a message, so the step is delivered early and deferred again until the retry is due. For waits this long, return from the step and use sleep() in the workflow instead.',
    {
      workflowRunId,
      stepName,
      attempt,
      retryAt: retryAt.toISOString(),
      retryAfterSeconds: Math.ceil(delayMs / 1000),
    }
  );
  return true;
}
