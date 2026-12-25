import { MessageId, QueuePrefix } from '@workflow/world';
import { z } from 'zod/v4';
import { Base64Buffer } from './zod.js';

/**
 * graphile-worker is using JSON under the hood, so we need to base64 encode
 * the body to ensure binary safety
 * maybe later we can have a `blobs` table for larger payloads
 */
export const MessageData = z.object({
  attempt: z.number().describe('The attempt number of the message'),
  /** Attempts used before a legacy job was moved to the workflow execution task. */
  attemptOffset: z.number().int().nonnegative().optional(),
  /**
   * Deliveries of this message made by earlier Graphile jobs (a
   * `{ timeoutSeconds }` reschedule is a new job whose own attempt count
   * starts again at 1). Added to the job's attempts to report the
   * message's cumulative `deliveryCount`. Absent: `attemptOffset`.
   */
  deliveryOffset: z.number().int().nonnegative().optional(),
  messageId: MessageId.describe('The unique ID of the message'),
  /**
   * When the message was first enqueued (ISO 8601). Carried unchanged by
   * every reschedule of the same message. Absent on jobs enqueued before it
   * existed.
   */
  createdAt: z.iso.datetime().optional(),
  idempotencyKey: z.string().optional(),
  /**
   * The Graphile job key the message was published under in place of its
   * idempotency key or message id: a start's (see {@link startJobKey}), or
   * startup recovery's `startup-recovery:<runId>`. The jobs that continue it
   * (a reschedule, a run lease's re-add, a move to another task) keep it, so
   * a later boot's recovery job for the run replaces a waiting one instead of
   * adding another. Unlike `idempotencyKey`, it does not deduplicate the
   * delivery as a completed message.
   */
  jobKey: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  id: z
    .string()
    .describe(
      "The ID of the sub-queue. For workflows, it's the workflow name. For steps, it's the step name."
    ),
  /**
   * The queue prefix the message was enqueued under (`__wkf_workflow_`,
   * `__{namespace}_wkf_workflow_`), so a worker delivers it as the queue
   * name it was sent to. Absent on jobs enqueued before it existed: those
   * take the worker's own prefix, as they always did.
   */
  prefix: QueuePrefix.optional(),
  /**
   * The route the producer had registered for `prefix`
   * (`Queue.registerRoute`), so a worker in another process delivers it
   * there. A route the worker has registered itself takes precedence.
   */
  route: z.string().optional(),
  data: Base64Buffer.describe('The message that was sent'),
});
export type MessageData = z.infer<typeof MessageData>;

/**
 * The Graphile job key of a message `start()` queues for a run, the one that
 * carries the run's input (`runInput`). The run's id in it tells apart a run
 * whose start could not queue it (see `createStrandedStartsList`). The message
 * id keeps every send a job of its own, as under its message id alone: under
 * the run's id only, a second send would replace the first one's waiting job
 * and reset its attempts.
 */
export const startJobKey = (runId: string, messageId: string) =>
  `start:${runId}:${messageId}`;
