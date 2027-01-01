import {
  getQueueTopicPrefix,
  getRunQueueNamespace,
  resolveQueueNamespace,
} from '@workflow/world';
import type { Pool } from 'pg';
import {
  assertValidDeploymentId,
  type PostgresWorldConfig,
  resolveJobPrefix,
  UNPINNED_DEPLOYMENT_ID,
} from './config.js';
import { createClient } from './drizzle/index.js';
import type { PostgresQueue } from './queue.js';
import { createStrandedStartsList } from './storage.js';

/**
 * Queue the app's stranded starts, whichever deployment they are for: runs
 * still `pending` after a minute with no job (see
 * `createStrandedStartsList`). `start()` creates the run and queues its first
 * message in separate writes, so when the queue write fails and the caller
 * does not start the run again, nothing delivers it
 * (https://github.com/vercel/workflow/issues/6247).
 *
 * Each gets the job startup recovery would give it, under the same key, so
 * processes that find a run at once leave one job. A run that cannot be
 * queued does not keep the others from being: `error` is the first failure.
 * `stopping` ends the pass between runs.
 */
export async function recoverStrandedStarts(
  pool: Pool,
  config: PostgresWorldConfig,
  queue: PostgresQueue['queue'],
  stopping: () => boolean
): Promise<{ queued: number; error?: unknown }> {
  const appPrefix = resolveJobPrefix({ jobPrefix: config.jobPrefix });
  const list = createStrandedStartsList(createClient(pool), appPrefix);
  let queued = 0;
  let error: unknown;
  let cursor: string | undefined;
  do {
    const page = await list({
      resolveData: 'none',
      pagination: { cursor, limit: 100, sortOrder: 'asc' },
    });
    for (const run of page.data) {
      if (stopping()) return { queued, error };
      // `queue` sends the message of an id that names no task to this
      // World's own, which need not be the one that created the run.
      if (!namesDeployment(run.deploymentId, appPrefix)) continue;
      try {
        const prefix = getQueueTopicPrefix(
          'workflow',
          getRunQueueNamespace(run.executionContext) ??
            resolveQueueNamespace(config.namespace)
        );
        await queue(
          `${prefix}${run.workflowName}`,
          { runId: run.runId, runSpecVersion: run.specVersion },
          {
            deploymentId: run.deploymentId,
            jobKey: `startup-recovery:${run.runId}`,
          }
        );
        queued++;
      } catch (cause) {
        error ??= cause;
      }
    }
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor !== undefined);
  return { queued, error };
}

function namesDeployment(deploymentId: string, appPrefix: string): boolean {
  if (deploymentId === UNPINNED_DEPLOYMENT_ID) return true;
  try {
    assertValidDeploymentId(deploymentId, appPrefix);
    return true;
  } catch {
    return false;
  }
}
