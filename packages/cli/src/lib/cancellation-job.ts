import {
  type CancellationJob,
  getCancellationJob,
  startCancellationJob,
} from '@workflow/core/runtime';
import { isVercelWorldTarget } from '@workflow/utils';
import {
  CANCELLATION_JOB_MAX_LIMIT,
  CancellationJobIdSchema,
  type CancellationJobSnapshot,
  isTerminalCancellationJob,
  type World,
} from '@workflow/world';
import { z } from 'zod';
import { CLI_CANCEL_REASON } from './bulk-cancel.js';
import { logger } from './config/log.js';

interface StartByName {
  workflowName: string;
  limit: number;
  idempotencyKey?: string;
}

type Action = { jobId: string } | StartByName;

/** Parse before auth or backend setup. Never silently drop a cancel filter. */
export function cancellationJobAction(
  runId: string | undefined,
  flags: {
    deferred?: boolean;
    job?: string;
    watch?: boolean;
    'idempotency-key'?: string;
    status?: string;
    workflowName?: string;
    attribute?: string[];
    limit?: number;
    confirm: boolean;
  }
): Action | undefined {
  const idempotencyKey = flags['idempotency-key'];
  if (!flags.deferred && flags.job === undefined) {
    if (flags.watch) throw new Error('--watch requires --deferred or --job.');
    if (idempotencyKey !== undefined)
      throw new Error('--idempotency-key requires --deferred.');
    return undefined;
  }
  if (
    runId !== undefined ||
    flags.status !== undefined ||
    flags.attribute !== undefined
  ) {
    throw new Error(
      'Neither --deferred nor --job accepts a run ID, --status, or --attribute.'
    );
  }
  if (flags.job !== undefined) {
    if (
      flags.deferred ||
      flags.workflowName !== undefined ||
      flags.limit !== undefined ||
      flags.confirm ||
      idempotencyKey !== undefined
    ) {
      throw new Error(
        '--job only checks an existing job. Drop --deferred, --workflowName, --limit, --confirm, and --idempotency-key.'
      );
    }
    if (!CancellationJobIdSchema.safeParse(flags.job).success) {
      throw new Error(
        '--job must be a cancellation job ID (wrun_ followed by a 26-character ULID).'
      );
    }
    return { jobId: flags.job };
  }
  return startByName(flags.workflowName, flags.limit, idempotencyKey);
}

function startByName(
  workflowName: string | undefined,
  limit = CANCELLATION_JOB_MAX_LIMIT,
  idempotencyKey?: string
): StartByName {
  if (!workflowName?.trim() || workflowName.length > 255) {
    throw new Error(
      '--deferred requires an exact -n/--workflowName (1–255 characters).'
    );
  }
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > CANCELLATION_JOB_MAX_LIMIT
  ) {
    throw new Error(
      `--limit must be an integer between 1 and ${CANCELLATION_JOB_MAX_LIMIT} with --deferred.`
    );
  }
  if (
    idempotencyKey !== undefined &&
    !z.uuid().safeParse(idempotencyKey).success
  ) {
    throw new Error('--idempotency-key must be a UUID.');
  }
  return { workflowName, limit, idempotencyKey };
}

function printSnapshot(snapshot: CancellationJobSnapshot, json: boolean) {
  if (json) {
    console.log(JSON.stringify(snapshot));
    return;
  }
  logger.log(
    `${snapshot.jobId} ${snapshot.status}: ${snapshot.processed}/${snapshot.total ?? '?'} processed, ` +
      `${snapshot.cancelled} cancelled, ${snapshot.alreadyCancelled} already cancelled, ` +
      `${snapshot.notCancellable} not cancellable, ${snapshot.notFound} not found, ${snapshot.failed} failed` +
      (snapshot.truncated
        ? ' (limit reached; additional matches not included)'
        : '')
  );
  if (snapshot.error) logger.error(snapshot.error);
}

interface JobOptions {
  action: Action;
  world: World;
  backend: string;
  confirm: boolean;
  watch?: boolean;
  json: boolean;
  promptConfirm?: (message: string) => Promise<boolean>;
}

function confirmJob(
  action: StartByName,
  { backend, world, confirm, promptConfirm }: JobOptions
) {
  if (confirm) return true;
  if (!promptConfirm) {
    throw new Error(
      'No terminal to confirm cancellation on; pass -y/--confirm to submit non-interactively.'
    );
  }
  const target = isVercelWorldTarget(backend)
    ? [
        process.env.WORKFLOW_VERCEL_TEAM,
        process.env.WORKFLOW_VERCEL_PROJECT,
        world.getEnvironment?.(),
      ]
        .filter(Boolean)
        .join('/')
    : backend;
  return promptConfirm(
    `Cancel up to ${action.limit} pending or running runs named exactly ${JSON.stringify(action.workflowName)} ` +
      `created in the last 30 days on ${target || backend}? The job continues after you disconnect.`
  );
}

function exitCode(snapshot: CancellationJobSnapshot) {
  return snapshot.status === 'failed' || snapshot.failed > 0 ? 1 : 0;
}

export async function performCancellationJob(
  options: JobOptions
): Promise<number> {
  const { action, world, watch, json } = options;
  if (!world.cancellationJobs) {
    throw new Error(
      'This backend does not support deferred cancellation jobs.'
    );
  }
  let job: CancellationJob;
  if ('jobId' in action) {
    job = getCancellationJob(world, action.jobId);
  } else {
    if (!(await confirmJob(action, options))) {
      logger.log('Aborted.');
      return 0;
    }
    job = await startCancellationJob(world, {
      ...action,
      cancelReason: CLI_CANCEL_REASON,
    });
  }

  // Print the ID before following progress so a disconnected CLI can reattach.
  const current = job.initialStatus ?? (await job.getStatus());
  printSnapshot(current, json);
  if (isTerminalCancellationJob(current)) return exitCode(current);
  if (!json) {
    logger.log(
      `Resume with workflow cancel --job ${job.jobId} --watch using the same backend, project and environment.`
    );
  }
  return watch ? watchJob(job, current, json) : exitCode(current);
}

async function watchJob(
  job: CancellationJob,
  latest: CancellationJobSnapshot,
  json: boolean
) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  try {
    for await (const snapshot of job.getReadable({
      after: latest.sequence,
      signal: controller.signal,
    })) {
      latest = snapshot;
      printSnapshot(snapshot, json);
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    logger.log(
      'Stopped watching. The cancellation job continues on the server.'
    );
    return 130;
  } finally {
    process.off('SIGINT', interrupt);
  }
  return exitCode(latest);
}
