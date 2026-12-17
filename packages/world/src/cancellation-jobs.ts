import { z } from 'zod';

export const CANCELLATION_JOB_MAX_LIMIT = 100_000;
export const CANCELLATION_JOB_MAX_RUN_IDS = 10_000;

// As on the analytics API, require the canonical uppercase ULID body and
// a first digit in 0–7. z.ulid() alone accepts a larger alphabet.
export const CancellationJobIdSchema = z
  .string()
  .regex(/^wrun_[0-7][0123456789ABCDEFGHJKMNPQRSTVWXYZ]{25}$/, {
    message: 'Expected wrun_ followed by a 26-character ULID',
  });

const common = {
  idempotencyKey: z.uuid(),
  cancelReason: z.string().max(512).optional(),
};

/** Never strip a filter: it could widen a destructive request. */
export const CancellationJobRequestSchema = z.union([
  z.strictObject({
    ...common,
    // Check for non-whitespace without normalizing an exact match.
    workflowName: z.string().min(1).max(255).regex(/\S/),
    limit: z.int().min(1).max(CANCELLATION_JOB_MAX_LIMIT).optional(),
  }),
  z.strictObject({
    ...common,
    runIds: z
      .array(CancellationJobIdSchema)
      .min(1)
      .max(CANCELLATION_JOB_MAX_RUN_IDS)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'runIds must not contain duplicates',
      }),
  }),
]);
export type CancellationJobRequest = z.infer<
  typeof CancellationJobRequestSchema
>;

const count = z.int().nonnegative();

/** A cumulative snapshot, not a delta. `total` is unknown during enumeration. */
export const CancellationJobSnapshotSchema = z.object({
  jobId: CancellationJobIdSchema,
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  sequence: count,
  total: count.nullable(),
  processed: count,
  cancelled: count,
  alreadyCancelled: count,
  notCancellable: count,
  notFound: count,
  failed: count,
  truncated: z.boolean(),
  error: z.string().optional(),
});
export type CancellationJobSnapshot = z.infer<
  typeof CancellationJobSnapshotSchema
>;

export function isTerminalCancellationJob(
  snapshot: CancellationJobSnapshot
): boolean {
  return snapshot.status === 'completed' || snapshot.status === 'failed';
}

/**
 * Server-owned cancellation jobs. A World must not run the job on the
 * caller's deployment. The same idempotency key and request identify one job.
 * By name, match only pending and running runs created in the 30 days up to
 * submission in this environment. No listing or cancellation occurs in core.
 */
export interface CancellationJobs {
  start(request: CancellationJobRequest): Promise<CancellationJobSnapshot>;
  get(
    jobId: string,
    options?: { signal?: AbortSignal }
  ): Promise<CancellationJobSnapshot>;
  /**
   * One live session, strictly after the given sequence (-1 for the start).
   * Core reconnects on early EOF or a transient World error. Aborting the
   * signal must stop the read, never the job.
   */
  stream(
    jobId: string,
    options: { after: number; signal: AbortSignal }
  ): AsyncIterable<CancellationJobSnapshot>;
}
