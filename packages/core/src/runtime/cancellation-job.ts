import { setTimeout as delay } from 'node:timers/promises';
import { FatalError } from '@workflow/errors';
import {
  CancellationJobIdSchema,
  CancellationJobRequestSchema,
  type CancellationJobSnapshot,
  type CancellationJobs,
  isTerminalCancellationJob,
  type World,
} from '@workflow/world';
import { getWorldLazy } from './get-world-lazy.js';
import { transientReadRetryDelayMs } from './transient-read-retry.js';

export type { CancellationJobSnapshot };

export type StartCancellationJobRequest = {
  /** Supply a stable UUID when retrying a submission across calls. */
  idempotencyKey?: string;
  /** Recorded on each cancellation event, at most 512 characters. */
  cancelReason?: string;
} & (
  | { workflowName: string; limit?: number; runIds?: never }
  | { runIds: readonly string[]; workflowName?: never; limit?: never }
);

export interface CancellationJobStreamOptions {
  /** Last sequence already received (exclusive). Omit or use -1 to replay. */
  after?: number;
  /** Stops reading, not the server-side job. */
  signal?: AbortSignal;
}

export interface CancellationJob {
  /** Save this ID to reattach from another process in the same environment. */
  readonly jobId: string;
  /** Snapshot returned on submission. Absent when reattaching by ID. */
  readonly initialStatus?: CancellationJobSnapshot;
  /** Fetch a fresh snapshot, including all outcome counts. */
  getStatus(): Promise<CancellationJobSnapshot>;
  /** Replay cumulative snapshots and follow live progress through completion or failure. */
  getReadable(
    options?: CancellationJobStreamOptions
  ): ReadableStream<CancellationJobSnapshot>;
}

function jobsFor(world: World): CancellationJobs {
  if (!world.cancellationJobs) {
    throw new FatalError(
      'The configured World does not support deferred cancellation jobs.'
    );
  }
  return world.cancellationJobs;
}

/** Submit once to the backend. Do not enumerate, enqueue, or cancel runs here. */
export async function startCancellationJobInWorld(
  world: World,
  request: StartCancellationJobRequest
): Promise<CancellationJob> {
  const jobs = jobsFor(world);
  const { idempotencyKey = globalThis.crypto.randomUUID() } = request;
  const input = CancellationJobRequestSchema.parse({
    ...request,
    idempotencyKey,
  });
  const initialStatus = await jobs.start(input);
  return handle(initialStatus.jobId, world, initialStatus);
}

export function getCancellationJobInWorld(
  world: World,
  jobId: string
): CancellationJob {
  return handle(jobId, world);
}

/**
 * Start a server-side cancellation by exact workflow name (up to 100,000
 * pending/running runs created in the trailing 30 days) or by up to 10,000
 * unique run IDs. The job keeps running when the caller exits.
 */
export async function startCancellationJob(
  request: StartCancellationJobRequest
): Promise<CancellationJob> {
  return startCancellationJobInWorld(await getWorldLazy(), request);
}

/** Reattach without submitting anything. The first read resolves the World. */
export function getCancellationJob(jobId: string): CancellationJob {
  return handle(jobId);
}

function handle(
  jobId: string,
  world?: World,
  initialStatus?: CancellationJobSnapshot
): CancellationJob {
  CancellationJobIdSchema.parse(jobId);
  const getJobs = async () => {
    world ??= await getWorldLazy();
    return jobsFor(world);
  };
  return {
    jobId,
    initialStatus,
    async getStatus() {
      return (await getJobs()).get(jobId);
    },
    getReadable(options = {}) {
      return progressStream(jobId, getJobs, options);
    },
  };
}

const RECONNECT_DELAY_MS = 250;

async function cursorIncludesTerminal(
  jobs: CancellationJobs,
  jobId: string,
  after: number,
  signal: AbortSignal
) {
  const latest = await jobs.get(jobId, { signal });
  return isTerminalCancellationJob(latest) && latest.sequence <= after;
}

async function* follow(
  jobId: string,
  getJobs: () => Promise<CancellationJobs>,
  after: number,
  signal: AbortSignal
): AsyncGenerator<CancellationJobSnapshot, void> {
  const jobs = await getJobs();
  let failures = 0;
  let checkCursor = after >= 0;
  let quietDelay = RECONNECT_DELAY_MS;
  for (;;) {
    signal.throwIfAborted();
    let wait = quietDelay;
    try {
      for await (const snapshot of jobs.stream(jobId, { after, signal })) {
        signal.throwIfAborted();
        if (snapshot.sequence <= after) continue;
        after = snapshot.sequence;
        checkCursor = false;
        failures = 0;
        wait = RECONNECT_DELAY_MS;
        // progressStream closes the iterator immediately on a terminal row.
        yield snapshot;
      }
      signal.throwIfAborted();
      // A clean EOF isn't completion. Only an explicitly supplied cursor
      // might already include the terminal snapshot, leaving nothing to replay.
      if (
        checkCursor &&
        (await cursorIncludesTerminal(jobs, jobId, after, signal))
      )
        return;
      checkCursor = false;
      // Don't spin if a proxy repeatedly closes an idle connection.
      quietDelay = Math.min(wait * 2, 5_000);
    } catch (error) {
      signal.throwIfAborted();
      const retry = transientReadRetryDelayMs(
        error,
        failures++,
        RECONNECT_DELAY_MS
      );
      if (retry === undefined) throw error;
      wait = retry;
    }
    await delay(wait, undefined, { signal });
  }
}

function progressStream(
  jobId: string,
  getJobs: () => Promise<CancellationJobs>,
  { after = -1, signal }: CancellationJobStreamOptions
): ReadableStream<CancellationJobSnapshot> {
  if (!Number.isSafeInteger(after) || after < -1) {
    throw new RangeError('after must be an integer of at least -1');
  }
  // Cancelling a reader must interrupt a pending network read or backoff,
  // not wait for the iterator's next yield. Each reader owns its connection.
  const lifetime = new AbortController();
  const snapshots = follow(jobId, getJobs, after, lifetime.signal);
  let onAbort: (() => void) | undefined;
  function stop(reason?: unknown) {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    lifetime.abort(reason);
    void snapshots.return().catch(() => {});
  }
  return new ReadableStream<CancellationJobSnapshot>(
    {
      start(controller) {
        if (!signal) return;
        onAbort = () => {
          controller.error(signal.reason);
          stop(signal.reason);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      },
      async pull(controller) {
        try {
          const { value, done } = await snapshots.next();
          if (lifetime.signal.aborted) return;
          if (!done) controller.enqueue(value);
          if (done || isTerminalCancellationJob(value)) {
            controller.close();
            stop();
          }
        } catch (error) {
          if (lifetime.signal.aborted) return;
          controller.error(error);
          stop(error);
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 }
  );
}
