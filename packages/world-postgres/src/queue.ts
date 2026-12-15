import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import * as Stream from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Transport } from '@vercel/queue';
import { WorkflowWorldError } from '@workflow/errors';
import {
  captureInvocationOutcome,
  isTerminalInvocationError,
} from '@workflow/errors/invocation';
import {
  createAppRouteUrl,
  createWorkflowBaseUrl,
  createWorkflowHealthEndpoint,
  createWorkflowUrl,
} from '@workflow/utils';
import { getWorkflowPort } from '@workflow/utils/get-port';
import {
  getQueueTopicPrefix,
  HealthCheckPayloadSchema,
  isSingleOrchestratorMessage,
  MessageId,
  messageRunSpecVersion,
  orchestratorRunIdOf,
  parseQueueName,
  parseQueueRoute,
  type Queue,
  type QueueOptions,
  type QueuePayload,
  QueuePayloadSchema,
  QueuePrefix,
  resolveQueueNamespace,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  singleOrchestratorRunIdOf,
  type ValidQueueName,
  WorkflowInvokePayloadSchema,
} from '@workflow/world';
import {
  createNodeHttpAgents,
  destroyNodeHttpAgents,
  nodeHttpFetch,
} from '@workflow/world/node-http.js';
import { createWorld } from '@workflow/world-local';
import {
  Logger,
  makeWorkerUtils,
  parseCronItems,
  type Runner,
  run,
  type Worker,
  type WorkerEvents,
  type WorkerUtils,
} from 'graphile-worker';
import type { Pool } from 'pg';
import { monotonicFactory } from 'ulid';
import { z } from 'zod/v4';
import {
  type PostgresWorldConfig,
  resolveGraphileSchema,
  resolveJobPrefix,
  UNPINNED_DEPLOYMENT_ID,
} from './config.js';
import { createClient } from './drizzle/index.js';
import { executeWithInputs } from './executor.js';
import { createInvocations } from './invocations.js';
import {
  createJobLeases,
  DEFAULT_RUN_LEASE_LOCK_STALE_SECONDS,
  type JobLeasePolicy,
  resolveJobLeasePolicy,
} from './job-lease.js';
import { createLegacyJobQueues } from './legacy-job-queues.js';
import { MessageData } from './message.js';
import { createPurgeBackstopTask, worldPurgeTask } from './retention.js';
import {
  createRetentionSweepTask,
  RETENTION_SWEEP_CRON,
  resolveRetentionPolicy,
  worldRetentionSweepTask,
} from './retention-sweep.js';
import {
  createRunLeases,
  graphileSchemaIdentifier,
  isMissingTable,
  type LeftJob,
} from './run-lease.js';
import {
  connectionLossOf,
  isUncommittedConnectionLoss,
  retryOnConnectionLoss,
} from './transport-errors.js';
import { connectionErrorCode } from './util.js';

/**
 * Serialize Graphile Worker log metadata. `JSON.stringify` alone renders an
 * `Error` as `{}` because `name`, `message`, `stack`, and `cause` are
 * non-enumerable, which is how a failed delivery used to log `"error": {}`.
 * Errors are expanded to those fields plus their enumerable properties (such as
 * a transport `code`), recursively through `cause` and `AggregateError.errors`.
 * An error that has already been expanded is replaced with a marker: a cyclic
 * cause chain would otherwise make `JSON.stringify` throw from inside the
 * logger, and Graphile has no fallback for a logger that throws.
 */
export function serializeGraphileMeta(meta: unknown): string {
  const seen = new WeakSet<object>();
  const expandError = (error: Error): Record<string, unknown> => {
    if (seen.has(error)) {
      return { name: error.name, message: error.message, repeated: true };
    }
    seen.add(error);
    const expanded: Record<string, unknown> = {
      ...error,
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
    if (error.cause !== undefined) expanded.cause = error.cause;
    if (error instanceof AggregateError) expanded.errors = error.errors;
    return expanded;
  };
  return JSON.stringify(
    meta,
    (_key, value) => (value instanceof Error ? expandError(value) : value),
    2
  );
}

function createGraphileLogger() {
  const isJsonMode = () => process.env.WORKFLOW_JSON_MODE === '1';
  const isVerbose = () => Boolean(process.env.DEBUG);

  return new Logger(() => (level: string, message: string, meta?: unknown) => {
    if (isJsonMode()) return;
    if ((level === 'debug' || level === 'info') && !isVerbose()) return;
    const pipe = level === 'error' ? process.stderr : process.stdout;
    if (meta) {
      pipe.write(
        `[Graphile Worker] ${message} ${serializeGraphileMeta(meta)}\n`
      );
    } else {
      pipe.write(`[Graphile Worker] ${message}\n`);
    }
  });
}

const graphileLogger = createGraphileLogger();

/**
 * Default deadlines for a queue delivery's response: none. A delivery executes
 * the workflow body inline, so response headers arrive only once that work is
 * done, and a bound here declares a slow-but-healthy delivery crashed and
 * redelivers it while the original is still running (two executions of the
 * same steps). Crash recovery does not need one: `reenqueueActiveRuns`
 * re-enqueues active runs on start, and a running delivery renews its job
 * lock while any other process releases a job whose lock goes unrenewed
 * (because its process died), for redelivery (see `job-lease.ts`). By
 * default that release covers only jobs that own a run's delivery lease (a
 * spec 9 run's orchestrator deliveries, invoke mode's executor lane; see
 * `run-lease.ts`) of renewing holders, after 300 seconds; with
 * `jobLockStaleSeconds` set it covers every job of this World after that
 * window, and `0` turns it off, leaving Graphile Worker's 4 hour reset
 * (`resetLockedAt`).
 */
export const DEFAULT_DELIVERY_HEADERS_TIMEOUT_MS = 0;
export const DEFAULT_DELIVERY_BODY_TIMEOUT_MS = 0;

/**
 * How long `close()` lets running deliveries finish before it aborts them, when
 * neither `shutdownGraceMs` nor WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS is set:
 * Graphile Worker's own `gracefulShutdownAbortTimeout` default.
 */
export const DEFAULT_SHUTDOWN_GRACE_MS = 5000;
/** The longest delay Node's timers keep: Graphile Worker arms one with it. */
export const MAX_SHUTDOWN_GRACE_MS = 2 ** 31 - 1;

export function resolveShutdownGraceMs(configured?: number): number {
  if (configured === undefined) return DEFAULT_SHUTDOWN_GRACE_MS;
  if (
    !Number.isInteger(configured) ||
    configured < 0 ||
    configured > MAX_SHUTDOWN_GRACE_MS
  ) {
    throw new RangeError(
      `shutdownGraceMs must be an integer from 0 to ${MAX_SHUTDOWN_GRACE_MS}, got ${configured}`
    );
  }
  return configured;
}

function envTimeoutMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Per-request deadlines for the loopback delivery request. `0` disables the
 * deadline. An operator who prefers a hung handler to be redelivered rather
 * than hold its worker slot until restart sets these to a value above the
 * longest inline step they expect.
 */
export function getDeliveryTimeouts() {
  return {
    headersTimeoutMs: envTimeoutMs(
      'WORKFLOW_POSTGRES_HEADERS_TIMEOUT_MS',
      DEFAULT_DELIVERY_HEADERS_TIMEOUT_MS
    ),
    bodyTimeoutMs: envTimeoutMs(
      'WORKFLOW_POSTGRES_BODY_TIMEOUT_MS',
      DEFAULT_DELIVERY_BODY_TIMEOUT_MS
    ),
  };
}
const COMPLETED_IDEMPOTENCY_CACHE_LIMIT = 10_000;
// Core records MAX_DELIVERIES_EXCEEDED on delivery 49 (MAX_QUEUE_DELIVERIES +
// 1). Past that delivery, core only retries its terminal write, and it throws
// on a transient failure (429 / 5xx / transport) so the queue redelivers
// rather than acking and leaving the run `running`. Those redeliveries need
// attempts left on the job: with a cap of exactly 49, the first post-ceiling
// throw would retire the job and strand the run anyway. Graphile's retry
// backoff is exp(min(attempts, 10)) seconds, so each extra attempt waits ~6h
// and 24 of them keep retrying the terminal write for ~6 days.
// Mirrors `MAX_QUEUE_DELIVERIES + 1` in @workflow/core (runtime/constants.ts),
// which this package does not depend on. Keep the two in sync.
const CORE_MAX_DELIVERIES_EXCEEDED_ATTEMPT = 49;
const POST_CEILING_RETRY_ATTEMPTS = 24;
const MAX_GRAPHILE_JOB_ATTEMPTS =
  CORE_MAX_DELIVERIES_EXCEEDED_ATTEMPT + POST_CEILING_RETRY_ATTEMPTS;
/**
 * Re-runs of one spec 9 orchestrator delivery for the wakes other
 * deliveries left on its run lease (see `run-lease.ts`), as world-vercel
 * bounds its coalesced re-runs. Past the cap the delivery releases the lease,
 * which re-adds the wake still left as a job.
 */
export const MAX_COALESCED_RERUNS = 32;
/**
 * How often a process with a runner recovers orphaned run leases (see
 * `RunLeases.recoverOrphans`), and removes the per-run Graphile queues that
 * earlier versions left (see `legacy-job-queues.ts`). An owner can stop
 * being able to run only after the stale-lock sweep released it, so this
 * need not be frequent.
 */
const ORPHANED_LEASE_INTERVAL_MS = 60_000;
/**
 * Graphile priority of a spec 9 handoff's job: below the default 0, so the
 * continuation, which the run's lease passes to, starts ahead of other work
 * (Graphile takes the lowest priority first, then the earliest `run_at`).
 */
const HANDOFF_JOB_PRIORITY = -1;
/**
 * When the invocation that runs a delivery began (epoch ms), passed to the
 * handler as `invocationStartedAt`. The same for every coalesced re-run, so
 * a late re-run does not get a fresh inline budget.
 */
const INVOCATION_STARTED_AT_HEADER =
  'x-workflow-postgres-invocation-started-at';
const EXECUTOR_JOB_HEADER = 'x-workflow-postgres-executor-job';
const EXECUTOR_WORKER_HEADER = 'x-workflow-postgres-executor-worker';
const EXECUTOR_ATTEMPT_HEADER = 'x-workflow-postgres-executor-attempt';
const ExecutorDelivery = z.object({
  id: z.string().regex(/^\d+$/),
  worker: z.string().min(1),
  attempt: z.coerce.number().int().positive(),
});
type ExecutorDelivery = z.infer<typeof ExecutorDelivery>;

const GraphileHelpers = z.object({
  abortSignal: z.instanceof(AbortSignal).optional(),
  job: z.object({
    attempts: z.number().int().positive(),
    id: z.string().optional(),
    locked_by: z.string().nullable().optional(),
    task_identifier: z.string().optional(),
    max_attempts: z.number().int().positive().optional(),
  }),
});

type HttpExecutionResult =
  | { type: 'completed' }
  | { type: 'reschedule'; timeoutSeconds: number }
  | {
      type: 'error';
      status: number;
      text: string;
      headers: Record<string, string>;
    };

type RunnerStart = { controller: AbortController; promise: Promise<void> };
type LoopbackTarget = { hosts: string[]; port: number };

/** A coalesced hook wake's resume timing and event, for the re-run. */
interface CoalescedResume {
  hookResumeTiming: unknown;
  traceCarrier?: unknown;
  wakeEventId?: unknown;
}

/** Whether a queue message is a step's execution message. */
function isStepMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof (message as { stepId?: unknown }).stepId === 'string'
  );
}

function executorInput(message: unknown) {
  if (HealthCheckPayloadSchema.safeParse(message).success) return undefined;
  const parsed = WorkflowInvokePayloadSchema.safeParse(message);
  return parsed.success && !parsed.data.stepId ? parsed.data : undefined;
}

/**
 * Process workflow and step jobs, with optional run-scoped execution queues for invoke().
 */
export type PostgresQueue = Omit<Queue, 'queue'> & {
  queue(
    queueName: ValidQueueName,
    message: QueuePayload,
    opts?: QueueOptions & {
      /**
       * The Graphile `jobKey`, in place of the idempotency key or the
       * message id. It is carried on the message for the jobs that continue
       * it (see `MessageData.jobKey`), but unlike `idempotencyKey` the
       * delivery is not deduplicated as a completed message. Startup
       * recovery keys its job by run with it.
       */
      jobKey?: string;
    }
  ): ReturnType<Queue['queue']>;
  start(): Promise<void>;
  close(): Promise<void>;
  /** Deliver a queue prefix's messages to `handler` in this process (see `Queue.registerHandler`). */
  registerHandler(
    prefix: QueuePrefix,
    handler: (req: Request) => Promise<Response>
  ): void;
  /** Deliver a queue prefix's messages over HTTP to `path` on the app (see `Queue.registerRoute`). */
  registerRoute(prefix: QueuePrefix, path: string): void;
  /**
   * The runs with an orchestrator job that a worker holds locked: a delivery
   * running here or in a live peer, or cut off by a process that died.
   * Startup recovery lists them even when they look parked (see
   * `createRecoverableRunsList`). `undefined` when the jobs cannot be read.
   */
  lockedOrchestratorRunIds(): Promise<string[] | undefined>;
};

export function createQueue(
  config: PostgresWorldConfig,
  pool: Pool,
  /** @internal Test hooks; not part of the public API. */
  internal?: {
    /** The `'run-leases'` default window, in place of 300 seconds. */
    defaultJobLockStaleSeconds?: number;
    /** How often orphaned run leases are recovered, in place of 60 seconds. */
    orphanedLeaseIntervalMs?: number;
    /** Deferred messages one run lease keeps, in place of 100. */
    maxDeferredPerLease?: number;
  }
): PostgresQueue {
  // Resolved here, so that a malformed retention setting fails `createWorld`
  // rather than the first sweep.
  const retentionPolicy = resolveRetentionPolicy(config);
  const shutdownGraceMs = resolveShutdownGraceMs(config.shutdownGraceMs);
  const port = process.env.PORT ? Number(process.env.PORT) : undefined;
  // Only for its queue handler. 'read' so a Postgres app never creates a
  // queue auth key file or a `.workflow-data` directory: this World declares
  // queueAuthMode 'skip', and the key is read only if something sends.
  const localWorld = createWorld({
    dataDir: undefined,
    port,
    queueAuthKey: 'read',
    // This World's runs are in Postgres, not in the Local World's storage,
    // and its worker resolves an unstamped orchestrator message itself.
    readUnstampedRunSpec: false,
  });
  // Deliveries go over Node's core HTTP client rather than the global `fetch`:
  // undici's default 300s headers/body deadlines cannot be lifted without a
  // custom dispatcher, and a queue-owned pool keeps these sockets out of the
  // process-global agent. Concurrency is bounded by the Graphile runner, so
  // the pool itself does not need a socket cap.
  const httpAgents = createNodeHttpAgents({
    maxSockets: Infinity,
    keepAliveMs: 30_000,
  });
  const deliveryTimeouts = getDeliveryTimeouts();

  // JSON transport that preserves Uint8Array values via a tagged
  // envelope ({ __type: 'Uint8Array', data: '<base64>' }).  Required
  // for the resilient start path where runInput.input (a Uint8Array)
  // is sent through the queue.
  const transport: Transport<unknown> = {
    contentType: 'application/json',
    serialize(value: unknown): Buffer {
      return Buffer.from(
        JSON.stringify(value, (_key, v) =>
          v instanceof Uint8Array
            ? { __type: 'Uint8Array', data: Buffer.from(v).toString('base64') }
            : v
        )
      );
    },
    async deserialize(stream: ReadableStream<Uint8Array>): Promise<unknown> {
      const chunks: Uint8Array[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString(), (_key, v) =>
        v !== null &&
        typeof v === 'object' &&
        v.__type === 'Uint8Array' &&
        typeof v.data === 'string'
          ? new Uint8Array(Buffer.from(v.data, 'base64'))
          : v
      );
    },
  };
  const generateMessageId = monotonicFactory();

  function getJobQueueName(
    deploymentId: string | undefined = config.deploymentId
  ): string {
    return `${resolveJobPrefix(config, deploymentId)}flows`;
  }

  /**
   * The task of another deployment's runs, when `opts.deploymentId` names one:
   * a pinned run's messages go to the workers of the deployment that started
   * it, wherever they are enqueued from, and an unpinned run's (one recorded
   * with {@link UNPINNED_DEPLOYMENT_ID}, such as a run started before
   * `deploymentId` was set) go to the unpinned task. `undefined` means this
   * World's own, as it does for an id that cannot name a deployment's task.
   */
  function deploymentTask(deploymentId: string | undefined) {
    if (
      deploymentId === undefined ||
      deploymentId === (config.deploymentId ?? UNPINNED_DEPLOYMENT_ID)
    ) {
      return undefined;
    }
    if (deploymentId === UNPINNED_DEPLOYMENT_ID) {
      return `${resolveJobPrefix({ jobPrefix: config.jobPrefix })}flows`;
    }
    try {
      return getJobQueueName(deploymentId);
    } catch {
      return undefined;
    }
  }

  const invocations = config.enableInvoke ? createInvocations(pool) : undefined;
  const leasePolicy: JobLeasePolicy = resolveJobLeasePolicy(
    config.jobLockStaleSeconds,
    internal?.defaultJobLockStaleSeconds
  );
  // Passed to Graphile Worker as its `schema`, and used by every query this
  // World makes against Graphile's tables, so both work in the same schema.
  const graphileSchema = resolveGraphileSchema(config);
  const graphileSchemaSql = graphileSchemaIdentifier(graphileSchema);
  const legacyJobQueues = createLegacyJobQueues(pool, {
    jobPrefix: resolveJobPrefix({ jobPrefix: config.jobPrefix }),
    graphileSchema,
  });
  const runLeases = createRunLeases(pool, {
    graphileSchema,
    ...(internal?.maxDeferredPerLease !== undefined
      ? { maxDeferred: internal.maxDeferredPerLease }
      : {}),
  });
  const jobLeases = createJobLeases(pool, {
    staleSeconds: leasePolicy.staleSeconds,
    graphileSchema,
    ...(leasePolicy.scope === 'off' ? {} : { scope: leasePolicy.scope }),
  });
  /**
   * The Workflow SDK prefix this World serves: messages on it (and jobs that
   * predate the stored prefix) are workflow runs, which the run-scoped
   * executor lanes and the flow route are for. Any other prefix belongs to a
   * queue consumer of its own and is delivered as is.
   */
  const ownPrefix = () =>
    getQueueTopicPrefix('workflow', resolveQueueNamespace(config.namespace));
  /** In-process handlers by queue prefix (`registerHandler`). */
  const directHandlers = new Map<string, (req: Request) => Promise<Response>>();
  /** HTTP delivery routes by queue prefix (`registerRoute`). */
  const routes = new Map<string, string>();
  /**
   * A single-orchestrator run's (spec >= 9) orchestrator deliveries never
   * overlap: each takes the run's delivery lease before it runs
   * (`run-lease.ts`), across every worker and process sharing the database.
   * That is the queue half of the single-writer guarantee (the in-band fence
   * in storage.ts is the other). Step messages, health checks and the
   * messages of earlier runs take no lease and keep full parallelism (see
   * `singleOrchestratorRunIdOf`). A delayed job (a timer, a
   * `{ timeoutSeconds }` redelivery) holds no lease until it runs.
   *
   * The invoke executor lane takes the same lease, so a run's ordinary and
   * executor deliveries serialize with each other too, including while a
   * deployment switches `enableInvoke`.
   */
  const executorTask = () => `${getJobQueueName()}_executor`;
  /**
   * The query that adds an executor wake for a run: a job on the executor
   * task whose delivery reads the run's invocation mailbox. No job_key:
   * every invoke (including a completed request's retry) gets a wake.
   */
  const addExecutorWake = (
    queueId: string,
    runId: string
  ): [text: string, values: unknown[]] => [
    `SELECT ${graphileSchemaSql}.add_job(identifier => $1, payload => $2::json,
          max_attempts => $3)`,
    [
      executorTask(),
      JSON.stringify(
        MessageData.encode({
          id: queueId,
          data: transport.serialize({ runId }) as Buffer,
          messageId: MessageId.parse(`msg_${generateMessageId()}`),
          attempt: 1,
        })
      ),
      MAX_GRAPHILE_JOB_ATTEMPTS,
    ],
  ];

  const createQueueHandler: Queue['createQueueHandler'] = (
    prefix,
    givenHandler
  ) => {
    // Passes the delivering worker's `invocationStartedAt` (set on the
    // request, see `deliverMessage`) through to the handler.
    const withInvocationStart =
      (req: Request): typeof givenHandler =>
      (message, metadata) => {
        const startedAt = Number(req.headers.get(INVOCATION_STARTED_AT_HEADER));
        return givenHandler(
          message,
          Number.isFinite(startedAt) && startedAt > 0
            ? { ...metadata, invocationStartedAt: startedAt }
            : metadata
        );
      };
    if (!invocations || prefix !== ownPrefix())
      return (req) =>
        localWorld.createQueueHandler(prefix, withInvocationStart(req))(req);
    return async (req) => {
      const handler = withInvocationStart(req);
      // Keep transport provenance request-scoped; it is not a World API field.
      const delivery = ExecutorDelivery.safeParse({
        id: req.headers.get(EXECUTOR_JOB_HEADER),
        worker: req.headers.get(EXECUTOR_WORKER_HEADER),
        attempt: req.headers.get(EXECUTOR_ATTEMPT_HEADER),
      });
      const hasDelivery = [
        EXECUTOR_JOB_HEADER,
        EXECUTOR_WORKER_HEADER,
        EXECUTOR_ATTEMPT_HEADER,
      ].some((header) => req.headers.has(header));
      return localWorld.createQueueHandler(
        prefix,
        async (message, metadata) => {
          const input = executorInput(message);
          if (!input) {
            return handler(message, metadata);
          }
          if (!hasDelivery) {
            // Old workers can still POST ordinary orchestrator deliveries. Move
            // those to the serialized lane before acknowledging, never run them here.
            await transferToExecutor(
              {
                id: parseQueueName(metadata.queueName).id,
                data: transport.serialize(message) as Buffer,
                messageId: metadata.messageId,
                attempt: metadata.attempt,
              },
              input.runId,
              metadata.attempt,
              metadata.deliveryCount ?? metadata.attempt
            );
            return;
          }
          if (!delivery.success)
            throw new WorkflowWorldError('Invalid executor delivery metadata', {
              status: 400,
            });
          const proof = delivery.data;
          // Use Graphile's public jobs view, not private tables. This verifies the
          // actual active task/attempt and that the job owns the run's lease,
          // rather than trusting a boolean header. It is an admission check,
          // NOT a fence on later journal writes.
          const { rows } = await pool.query(
            `SELECT jobs.id FROM ${graphileSchemaSql}.jobs AS jobs
         JOIN workflow.workflow_run_delivery_leases AS leases
           ON leases.owner_job_id = jobs.id AND leases.run_id = $3
         WHERE jobs.id = $1 AND jobs.task_identifier = $2
           AND jobs.locked_by = $4 AND jobs.attempts = $5
           AND jobs.locked_at IS NOT NULL`,
            [proof.id, executorTask(), input.runId, proof.worker, proof.attempt]
          );
          if (rows.length === 0)
            throw new WorkflowWorldError(
              'Executor delivery does not hold the run lease',
              { status: 409 }
            );
          if (input.invoke) {
            if (!input.requestId)
              throw new WorkflowWorldError('Invocation requestId is required', {
                status: 400,
              });
            const outcome = await captureInvocationOutcome(
              () => handler(message, metadata),
              isTerminalInvocationError
            );
            await invocations.respondOutcome(
              input.runId,
              input.requestId,
              outcome
            );
            return;
          }
          const initial = await invocations.pending(input.runId);
          // A responded input may have committed just before the previous executor
          // died. Always drive the run; an empty mailbox alone is not a no-op proof.
          const feed = invocations.feed(input.runId, initial);
          return executeWithInputs(
            feed,
            () => handler(message, metadata),
            async (pending) => {
              const outcome = await captureInvocationOutcome(
                () =>
                  handler(
                    {
                      runId: input.runId,
                      invoke: true,
                      requestId: pending.id,
                      input: pending.payload,
                    },
                    metadata
                  ),
                isTerminalInvocationError
              );
              await invocations.respondOutcome(
                input.runId,
                pending.id,
                outcome
              );
            },
            async () => {
              // Intake has stopped. An invocation still in the mailbox was
              // not delivered, and this delivery may be the only wake it
              // had: the wakes of invocations submitted while the run's
              // lease was held collapse into one (see `run-lease.ts`). Leave
              // a wake for it. One submitted during this delivery has a wake
              // of its own, and a second one costs a delivery that finds
              // nothing to do.
              if ((await invocations.pending(input.runId)).length === 0) return;
              await pool.query(
                ...addExecutorWake(
                  parseQueueName(metadata.queueName).id,
                  input.runId
                )
              );
            }
          );
        }
      )(req);
    };
  };

  const getDeploymentId: Queue['getDeploymentId'] = async () => {
    return config.deploymentId ?? UNPINNED_DEPLOYMENT_ID;
  };

  const completedMessages = new Set<string>();
  const inflightMessages = new Map<
    string,
    Promise<'completed' | 'rescheduled'>
  >();
  let workerUtils: WorkerUtils | null = null;
  let runner: Runner | null = null;
  let runnerStart: RunnerStart | null = null;
  let closing = false;
  let startPromise: Promise<void> | null = null;
  /** Aborted by `close()`: stops retries that would outlive the queue. */
  const closeController = new AbortController();

  /**
   * How long a delivery retries its run lease's release while the database
   * connection is lost: the stale window, after which the stale-lock sweep may
   * have released the job for redelivery anyway (its lock renewals fail
   * through the same outage).
   */
  const leaseReleaseRetryMs =
    (leasePolicy.staleSeconds || DEFAULT_RUN_LEASE_LOCK_STALE_SECONDS) * 1000;

  /**
   * Check for a coalesced wake on the delivery's run lease, retrying only when
   * the database error proves the statement was never sent to the server
   * (connecting failed, `isUncommittedConnectionLoss`).
   *
   * `takeWake` clears the wake in the statement that returns it, so an
   * ambiguous disconnect on an open connection (`Connection terminated
   * unexpectedly`, `ECONNRESET`, `EHOSTUNREACH`, `57P01`) is not retried: the error falls through to
   * `finally` (which releases the lease once the database is back) and fails
   * the job so Graphile Worker redelivers it, covering any wake that may have
   * been cleared.
   */
  async function takeRunLeaseWake(
    runId: string,
    jobId: string,
    workerId: string | undefined,
    signal: AbortSignal | undefined
  ): Promise<LeftJob | undefined> {
    let warned = false;
    return await retryOnConnectionLoss(
      () => runLeases.takeWake(runId, jobId, workerId),
      {
        forMs: leaseReleaseRetryMs,
        signal,
        shouldRetry: isUncommittedConnectionLoss,
        onRetry(error) {
          if (warned || process.env.WORKFLOW_JSON_MODE === '1') return;
          warned = true;
          console.warn(
            `[world-postgres] Could not reach the database while checking run ${runId}'s delivery lease for a wake (job ${jobId}); retrying: ${connectionErrorCode(error)}`
          );
        },
      }
    );
  }

  /**
   * Release a delivery's run lease, retrying while the database connection
   * is lost (a failover, a restart, a server moving to another host).
   *
   * Without the retry, a delivery whose release fails leaves its job failed;
   * if Graphile Worker then could not record that failure either, it would
   * give up the worker and leave the job locked, and every message for the
   * run would wait on the lease until the stale-lock sweep.
   *
   * Repeating a release is safe: it deletes only the row this job owns while
   * this worker still holds the job's lock (`workerId`), and re-adds what was
   * left on it in the same transaction. A retry after a commit whose reply
   * was lost — or after the job was swept and redelivered to another worker
   * under the same job id — deletes nothing and adds nothing twice. The
   * delivery's lock is still renewed while it retries. It stops retrying when
   * Graphile Worker aborts the job (a shutdown).
   */
  async function releaseRunLease(
    runId: string,
    jobId: string,
    workerId: string | undefined,
    signal: AbortSignal | undefined
  ) {
    let warned = false;
    await retryOnConnectionLoss(
      () => runLeases.release(runId, jobId, workerId),
      {
        forMs: leaseReleaseRetryMs,
        signal,
        onRetry(error) {
          if (warned || process.env.WORKFLOW_JSON_MODE === '1') return;
          warned = true;
          console.warn(
            `[world-postgres] Lost the database connection while releasing run ${runId}'s delivery lease (job ${jobId}); retrying: ${connectionErrorCode(error)}`
          );
        },
      }
    );
  }

  /** Unlocks of lost workers' jobs still in progress, awaited by `close()`. */
  const lostWorkerUnlocks = new Set<Promise<void>>();

  /**
   * Whether a `worker:fatalError` from `completeJob` or `failJob` is a
   * transient database failure (lost connection, or serialization/deadlock
   * contention that outlasted Graphile Worker's 100 retries). Permanent
   * statement errors (e.g. invalid UTF-8 `22021` in a job's error message)
   * are not unlocked immediately, or a single poisoned job would kill every
   * remaining worker in a tight loop.
   */
  function isTransientWorkerFatalError(error: unknown): boolean {
    if (connectionLossOf(error)) return true;
    const code =
      typeof error === 'object' && error !== null
        ? (error as { code?: unknown }).code
        : undefined;
    return code === '40001' || code === '40P01';
  }

  /**
   * Unlock the job of a worker that Graphile Worker gave up on after a
   * transient database error.
   *
   * Graphile Worker 0.16 gives up a worker when it cannot record the outcome
   * of the job the worker ran (`completeJob` or `failJob` failed with an
   * error it does not retry, such as a lost connection). It leaves the job
   * locked by that worker until it resets locks older than 4 hours. If the
   * job owns a run's delivery lease, the lease looks live all that time, and
   * every message for the run is left on it.
   *
   * The worker has exited and its task has returned, so nothing runs the
   * job any more. Unlocking it by the worker's own id leaves any other
   * worker's job alone, as well as a job whose release did commit before the
   * error. The job is then claimed again within a poll interval: it takes
   * its lease back and runs for what was left on it. Retried while the
   * connection is lost, until `close()`.
   */
  function unlockLostWorker(worker: Worker, fatalError: unknown) {
    if (closeController.signal.aborted) return;
    const jobId = worker.getActiveJob()?.id;
    if (!isTransientWorkerFatalError(fatalError)) {
      if (process.env.WORKFLOW_JSON_MODE !== '1') {
        console.warn(
          `[world-postgres] Graphile Worker gave up worker ${worker.workerId} after failing to release job ${jobId ?? '(unknown)'} with a non-transient error (${connectionErrorCode(fatalError)}); leaving the job to the stale-lock sweep or Graphile Worker's 4 hour reset`
        );
      }
      return;
    }
    if (process.env.WORKFLOW_JSON_MODE !== '1') {
      console.warn(
        `[world-postgres] Graphile Worker gave up worker ${worker.workerId} after failing to release job ${jobId ?? '(unknown)'}; unlocking the worker's job for redelivery`
      );
    }
    const unlockQuery = `SELECT ${graphileSchemaSql}.force_unlock_workers($1::text[])`;
    const unlock = retryOnConnectionLoss(
      () => pool.query(unlockQuery, [[worker.workerId]]),
      {
        forMs: Number.POSITIVE_INFINITY,
        signal: closeController.signal,
        unref: true,
      }
    )
      .then(() => {})
      .catch((error: unknown) => {
        if (
          closeController.signal.aborted ||
          process.env.WORKFLOW_JSON_MODE === '1'
        ) {
          return;
        }
        console.warn(
          `[world-postgres] Could not unlock the job of lost Graphile worker ${worker.workerId}; the stale-lock sweep or Graphile Worker's 4 hour reset releases it later: ${connectionErrorCode(error)}`
        );
      })
      .finally(() => {
        lostWorkerUnlocks.delete(unlock);
      });
    lostWorkerUnlocks.add(unlock);
  }

  /**
   * Aborted when the worker pool starts shutting down (`close()`, or Graphile
   * Worker's own signal handling), whose graceful shutdown waits for the
   * workers held at {@link claimGate}.
   */
  const claimUnlockController = new AbortController();
  /** Workers whose claim lost its connection, for the next unlock batch. */
  const failedClaimWorkerIds = new Set<string>();
  /** The latest unlock batch of failed claims, until it settles. */
  let failedClaimUnlock: Promise<void> | undefined;

  /**
   * Unlock the job a worker's claim may have locked when the claim lost its
   * connection.
   *
   * Graphile Worker 0.16 claims a job with one autocommit statement
   * (`getJob`). When the connection drops after that statement commits but
   * before its reply arrives, the worker only sees the lost connection: it
   * goes back to polling, and the job stays locked under its id until
   * Graphile Worker resets locks older than 4 hours. The job has not been
   * delivered, so it owns no run lease, and the default stale-lock sweep
   * does not release it either.
   *
   * A worker holds no job while it claims, so every job still locked under
   * its id after a failed claim is one it will never run, and unlocking them
   * by its id is safe as long as it does not claim again first. Each worker
   * reads Graphile Worker's `forbiddenFlags` before every claim, which
   * {@link claimGate} holds until the unlock has landed. Failed claims of
   * several workers (every polling worker in an outage) share one unlock.
   * Retried while the connection is lost, until the pool shuts down.
   *
   * A claim that failed to open its connection (a refused connection, a
   * server starting up, a pool checkout timeout) never reached the server
   * and locked nothing, so it neither unlocks nor holds the next claims.
   */
  function unlockFailedClaim(worker: Worker, error: unknown) {
    if (
      claimUnlockController.signal.aborted ||
      !connectionLossOf(error) ||
      isUncommittedConnectionLoss(error)
    ) {
      // Any other error rolled the claim back, or the claim was never sent.
      return;
    }
    const batchPending = failedClaimWorkerIds.size > 0;
    failedClaimWorkerIds.add(worker.workerId);
    if (batchPending) return;
    const unlock = (failedClaimUnlock ?? Promise.resolve()).then(async () => {
      const workerIds = [...failedClaimWorkerIds];
      failedClaimWorkerIds.clear();
      if (claimUnlockController.signal.aborted) return;
      if (process.env.WORKFLOW_JSON_MODE !== '1') {
        console.warn(
          `[world-postgres] Lost the database connection while Graphile worker(s) ${workerIds.join(', ')} claimed a job; unlocking any job the claim locked`
        );
      }
      const unlockQuery = `SELECT ${graphileSchemaSql}.force_unlock_workers($1::text[])`;
      try {
        await retryOnConnectionLoss(
          () => pool.query(unlockQuery, [workerIds]),
          {
            forMs: Number.POSITIVE_INFINITY,
            signal: claimUnlockController.signal,
            unref: true,
          }
        );
      } catch (unlockError) {
        if (
          claimUnlockController.signal.aborted ||
          process.env.WORKFLOW_JSON_MODE === '1'
        ) {
          return;
        }
        console.warn(
          `[world-postgres] Could not unlock the jobs claimed by Graphile worker(s) ${workerIds.join(', ')}; the stale-lock sweep or Graphile Worker's 4 hour reset releases them later: ${connectionErrorCode(unlockError)}`
        );
      }
    });
    failedClaimUnlock = unlock;
    void unlock.finally(() => {
      if (failedClaimUnlock === unlock) failedClaimUnlock = undefined;
    });
  }

  /**
   * Graphile Worker's `forbiddenFlags`, read by each worker before every
   * claim: holds the claim until the unlock of failed claims has settled
   * (see {@link unlockFailedClaim}). Skips no flags.
   *
   * A worker released by a shutdown while held here still claims once more
   * when the hold ends, as a worker caught in the middle of a claim does:
   * Graphile Worker 0.16 does not check whether the worker is still active
   * between this hook and the claim. Failing the hook instead would make
   * Graphile Worker report every held worker as exited with an error.
   */
  function claimGate(): null | Promise<null> {
    return failedClaimUnlock?.then(() => null) ?? null;
  }

  function markMessageCompleted(idempotencyKey: string) {
    completedMessages.delete(idempotencyKey);
    completedMessages.add(idempotencyKey);
    if (completedMessages.size > COMPLETED_IDEMPOTENCY_CACHE_LIMIT) {
      const oldestKey = completedMessages.values().next().value;
      if (oldestKey) {
        completedMessages.delete(oldestKey);
      }
    }
  }

  async function addGraphileJob({
    queueId,
    prefix,
    route,
    body,
    messageId,
    attempt,
    idempotencyKey,
    headers,
    delaySeconds,
    jobKey,
    messageJobKey,
    executorRunId,
    attemptOffset,
    deliveryOffset,
    createdAt,
    maxAttempts = MAX_GRAPHILE_JOB_ATTEMPTS,
    jobKeyMode = 'preserve_run_at',
    priority,
    handoffLease,
    task,
  }: {
    queueId: string;
    prefix?: QueuePrefix;
    route?: string;
    body: Buffer | Uint8Array;
    messageId: MessageId;
    createdAt?: string;
    attempt: number;
    idempotencyKey?: string;
    headers?: Record<string, string>;
    delaySeconds?: number;
    jobKey?: string;
    /** Stored on the message as `MessageData.jobKey`. */
    messageJobKey?: string;
    /** Run the job on the invoke executor task. */
    executorRunId?: string;
    attemptOffset?: number;
    deliveryOffset?: number;
    maxAttempts?: number;
    /**
     * What a job already holding `jobKey` does with this one (see
     * {@link jobKeyModeFor}). `'preserve_run_at'` replaces an unlocked job
     * (keeping its `run_at` while it has no attempts), and next to a locked
     * one inserts a second job. `'unsafe_dedupe'` makes the add a no-op
     * while any job holds the key, locked or not.
     */
    jobKeyMode?: 'preserve_run_at' | 'unsafe_dedupe';
    /** Graphile priority; lower runs first. Default 0. */
    priority?: number;
    /**
     * The run lease this job continues, as a handoff: the job is added and
     * handed the lease in one transaction (see `RunLeases.handoff`).
     */
    handoffLease?: { runId: string; jobId: string; workerId?: string };
    /** Another deployment's task ({@link deploymentTask}); default this World's. */
    task?: string;
  }): Promise<{ handedOff: boolean }> {
    const utils = workerUtils;
    if (!utils) {
      throw new Error('Postgres queue worker utils are not initialized');
    }

    const runAt =
      typeof delaySeconds === 'number' && delaySeconds > 0
        ? new Date(Date.now() + delaySeconds * 1000)
        : undefined;

    const jobTask =
      task ?? (executorRunId ? executorTask() : getJobQueueName());
    const payload = MessageData.encode({
      id: queueId,
      ...(prefix ? { prefix } : {}),
      ...(route ? { route } : {}),
      data: Buffer.from(body),
      attempt,
      ...(attemptOffset !== undefined ? { attemptOffset } : {}),
      ...(deliveryOffset !== undefined ? { deliveryOffset } : {}),
      messageId,
      ...(createdAt ? { createdAt } : {}),
      idempotencyKey,
      ...(messageJobKey ? { jobKey: messageJobKey } : {}),
      headers,
    });
    if (handoffLease) {
      const handedOff = await runLeases.handoff(
        handoffLease.runId,
        handoffLease.jobId,
        {
          task: jobTask,
          payload,
          jobKey,
          jobKeyMode,
          maxAttempts,
          priority,
          runAt,
        },
        handoffLease.workerId
      );
      return { handedOff };
    }
    await utils.addJob(jobTask, payload, {
      ...(jobKey ? { jobKey, jobKeyMode } : {}),
      ...(runAt ? { runAt } : {}),
      ...(priority !== undefined ? { priority } : {}),
      maxAttempts,
    });
    return { handedOff: false };
  }

  async function transferToExecutor(
    message: MessageData,
    runId: string,
    attempt: number,
    deliveryCount: number,
    remainingAttempts = Math.max(1, MAX_GRAPHILE_JOB_ATTEMPTS - attempt + 1)
  ) {
    await start();
    await addGraphileJob({
      queueId: message.id,
      prefix: message.prefix,
      route: message.route,
      body: message.data,
      messageId: message.messageId,
      createdAt: message.createdAt,
      attempt,
      attemptOffset: attempt - 1,
      deliveryOffset: deliveryCount - 1,
      maxAttempts: remainingAttempts,
      idempotencyKey: message.idempotencyKey,
      messageJobKey: message.jobKey,
      headers: message.headers,
      // A distinct key avoids replacing the legacy job that is still locked.
      jobKey: `${executorTask()}:transfer:${message.messageId}`,
      executorRunId: runId,
    });
  }

  async function getExecutionBaseUrl(): Promise<string | undefined> {
    if (process.env.WORKFLOW_LOCAL_BASE_URL) {
      return process.env.WORKFLOW_LOCAL_BASE_URL;
    }

    if (typeof port === 'number') {
      return createWorkflowBaseUrl(`http://localhost:${port}`);
    }

    if (process.env.PORT) {
      return createWorkflowBaseUrl(`http://localhost:${process.env.PORT}`);
    }

    const detectedPort = await getWorkflowPort({
      endpoint: createWorkflowHealthEndpoint(),
    });
    if (typeof detectedPort === 'number') {
      return createWorkflowBaseUrl(`http://localhost:${detectedPort}`);
    }

    return undefined;
  }

  function getLoopbackHosts(hostname: string): string[] {
    if (hostname === 'localhost') {
      return ['127.0.0.1', '::1'];
    }
    if (hostname === '[::1]') {
      return ['::1'];
    }
    return hostname === '127.0.0.1' || hostname === '::1' ? [hostname] : [];
  }

  function getLoopbackTarget(baseUrl: string | undefined) {
    if (!baseUrl) {
      return undefined;
    }

    const url = new URL(baseUrl);
    const hosts = getLoopbackHosts(url.hostname);
    if (hosts.length === 0) {
      return undefined;
    }

    return {
      hosts,
      port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    };
  }

  async function canConnectToLoopbackTarget(
    target: LoopbackTarget
  ): Promise<boolean> {
    for (const host of target.hosts) {
      const reachable = await new Promise<boolean>((resolve) => {
        const socket = connect({ host, port: target.port });
        socket.unref();
        const finish = (isReachable: boolean) => {
          socket.destroy();
          resolve(isReachable);
        };

        socket.setTimeout(200, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
      });

      if (reachable) {
        return true;
      }
    }

    return false;
  }

  async function startRunnerUnlessAborted(controller: AbortController) {
    if (controller.signal.aborted) {
      return;
    }

    await setupListeners();
  }

  async function waitForLoopbackAndStartRunner(
    controller: AbortController,
    target: LoopbackTarget
  ) {
    while (
      !controller.signal.aborted &&
      !(await canConnectToLoopbackTarget(target))
    ) {
      await sleep(50, undefined, {
        ref: false,
      });
    }

    await startRunnerUnlessAborted(controller);
  }

  function deferRunnerStart(
    controller: AbortController,
    target: LoopbackTarget
  ) {
    const promise = waitForLoopbackAndStartRunner(controller, target)
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.warn(
            '[world-postgres] Failed to start Graphile Worker after local workflow executor became reachable:',
            err
          );
        }
      })
      .finally(() => {
        if (runnerStart?.promise === promise) {
          runnerStart = null;
        }
      });
    runnerStart = { controller, promise };
  }

  /**
   * One delivery of a job: to the in-process handler registered for its
   * prefix, else over HTTP to the prefix's route (this worker's registration,
   * then the producer's), else to the Workflow SDK's flow route.
   */
  async function deliverMessage({
    queueName,
    prefix,
    route,
    messageId,
    createdAt,
    attempt,
    deliveryCount,
    body,
    headers: extraHeaders,
    abortSignal,
    executorDelivery,
    invocationStartedAt,
  }: {
    queueName: ValidQueueName;
    prefix: QueuePrefix;
    /** The route the producer recorded on the job, if any. */
    route?: string;
    messageId: MessageId;
    createdAt?: string;
    attempt: number;
    deliveryCount: number;
    body: Uint8Array;
    headers?: Record<string, string>;
    abortSignal?: AbortSignal;
    executorDelivery?: ExecutorDelivery;
    /** See {@link INVOCATION_STARTED_AT_HEADER}. */
    invocationStartedAt?: number;
  }): Promise<HttpExecutionResult> {
    const headers = new Headers(extraHeaders);
    headers.set('content-type', 'application/json');
    headers.set('x-vqs-queue-name', queueName);
    headers.set('x-vqs-message-id', messageId);
    headers.set('x-vqs-message-attempt', String(attempt));
    headers.set('x-vqs-message-delivery-count', String(deliveryCount));
    if (createdAt) headers.set('x-vqs-message-created-at', createdAt);
    else headers.delete('x-vqs-message-created-at');
    // Strip caller-supplied provenance case-insensitively. Only the verified
    // executor task may set these headers, including on retries.
    headers.delete(EXECUTOR_JOB_HEADER);
    headers.delete(EXECUTOR_WORKER_HEADER);
    headers.delete(EXECUTOR_ATTEMPT_HEADER);
    headers.delete(INVOCATION_STARTED_AT_HEADER);
    if (invocationStartedAt !== undefined) {
      headers.set(INVOCATION_STARTED_AT_HEADER, String(invocationStartedAt));
    }
    if (executorDelivery) {
      headers.set(EXECUTOR_JOB_HEADER, executorDelivery.id);
      headers.set(EXECUTOR_WORKER_HEADER, executorDelivery.worker);
      headers.set(EXECUTOR_ATTEMPT_HEADER, String(executorDelivery.attempt));
    }
    const directHandler = directHandlers.get(prefix);
    const deliveryRoute = routes.get(prefix) ?? route;
    let response: Response;
    if (directHandler) {
      // In process, like world-local's `registerHandler`: the request a
      // route serving `createQueueHandler(prefix, ...)` would get.
      const url = (baseUrl: string) =>
        deliveryRoute
          ? createAppRouteUrl(baseUrl, deliveryRoute)
          : createWorkflowUrl(baseUrl, { type: 'flow' });
      response = await directHandler(
        new Request(url(createWorkflowBaseUrl('http://localhost')), {
          method: 'POST',
          headers,
          body,
        })
      );
    } else {
      const baseUrl = await getExecutionBaseUrl();
      if (!baseUrl) {
        throw new Error('Unable to resolve base URL for workflow queue.');
      }
      // Queue shutdown aborts the delivery through Graphile's signal; the
      // deadlines are the operator's (see `getDeliveryTimeouts`).
      response = await nodeHttpFetch(
        deliveryRoute
          ? createAppRouteUrl(baseUrl, deliveryRoute)
          : createWorkflowUrl(baseUrl, { type: 'flow' }),
        {
          method: 'POST',
          headers: new Headers(headers),
          body,
          signal: abortSignal,
          agents: httpAgents,
          ...deliveryTimeouts,
        }
      );
    }
    const text = await response.text();

    if (!response.ok) {
      return {
        type: 'error',
        status: response.status,
        text,
        headers: Object.fromEntries(response.headers.entries()),
      };
    }

    try {
      const timeoutSeconds = Number(JSON.parse(text).timeoutSeconds);
      if (Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0) {
        return { type: 'reschedule', timeoutSeconds };
      }
    } catch {}

    return { type: 'completed' };
  }

  async function migratePgBossJobs(utils: WorkerUtils): Promise<void> {
    // Scenario A: Drizzle migration already ran, so the staging table exists
    const hasStaging = await pool.query(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'workflow'
        AND table_name = '_pgboss_pending_jobs'
      ) AS exists`
    );
    if (hasStaging.rows[0]?.exists) {
      const jobs = await pool.query(
        `SELECT name, data, singleton_key, retry_limit
        FROM "workflow"."_pgboss_pending_jobs"`
      );
      for (const job of jobs.rows) {
        await utils.addJob(job.name, job.data as Record<string, unknown>, {
          jobKey: job.singleton_key ?? undefined,
          maxAttempts: Math.max(
            job.retry_limit ?? 0,
            MAX_GRAPHILE_JOB_ATTEMPTS
          ),
        });
      }
      await pool.query(`DROP TABLE "workflow"."_pgboss_pending_jobs"`);
      return;
    }

    // Scenario B: Drizzle migration didn't run, so the pgboss schema still
    // exists
    const hasPgBoss = await pool.query(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.schemata
        WHERE schema_name = 'pgboss'
      ) AS exists`
    );
    if (hasPgBoss.rows[0]?.exists) {
      const jobs = await pool.query(
        `SELECT name, data, singleton_key, retry_limit
        FROM pgboss.job
        WHERE state IN ('created', 'retry')`
      );
      for (const job of jobs.rows) {
        await utils.addJob(job.name, job.data as Record<string, unknown>, {
          jobKey: job.singleton_key ?? undefined,
          maxAttempts: Math.max(
            job.retry_limit ?? 0,
            MAX_GRAPHILE_JOB_ATTEMPTS
          ),
        });
      }
      await pool.query(`DROP SCHEMA pgboss CASCADE`);
    }
  }

  async function startRunnerWhenExecutorIsReady(): Promise<void> {
    if (closing || runner || runnerStart) {
      return;
    }

    const controller = new AbortController();
    const promise = (async () => {
      const target = getLoopbackTarget(await getExecutionBaseUrl());
      if (!target) {
        await startRunnerUnlessAborted(controller);
        return;
      }

      if (await canConnectToLoopbackTarget(target)) {
        await startRunnerUnlessAborted(controller);
        return;
      }

      if (controller.signal.aborted) {
        return;
      }

      deferRunnerStart(controller, target);
    })().finally(() => {
      if (runnerStart?.promise === promise) {
        runnerStart = null;
      }
    });
    runnerStart = { controller, promise };
    await promise;
  }

  async function start(): Promise<void> {
    if (closing) {
      return;
    }

    if (!startPromise) {
      startPromise = (async () => {
        try {
          workerUtils = await makeWorkerUtils({
            pgPool: pool,
            schema: graphileSchema,
            logger: graphileLogger,
          });
          await workerUtils.migrate();
          await migratePgBossJobs(workerUtils);
          if (!config.skipWorkers) {
            await startRunnerWhenExecutorIsReady();
          }
        } catch (err) {
          startPromise = null;
          throw err;
        }
      })();
    }
    await startPromise;
    if (!closing && !config.skipWorkers && !runner && !runnerStart) {
      await startRunnerWhenExecutorIsReady();
    }
  }

  /**
   * The Graphile job-key mode of a publish (`queue`). A follow-up job the
   * queue schedules itself (a reschedule, a transfer to the executor, a
   * stamped move) keeps `'preserve_run_at'`: it is sent while the
   * job it continues is locked, and must be inserted next to it.
   *
   * - A step's execution message (`stepId` set), of any run, and a
   *   single-orchestrator run's other keyed messages (spec >= 9: each hop of
   *   a wait's timer) are sent with a key only to be deduplicated: the
   *   runtime sends them again from later deliveries of the run (spec 9's
   *   re-send rule, a timer every delivery that may owe it sends; spec 8's
   *   republish of a delivery's step messages after a failed send, and its
   *   dispatch of a step another handler may already have queued), and a
   *   second job would be a second owner of the step's body, or a second
   *   chain of a long wait's hops. `'unsafe_dedupe'` makes the send a no-op
   *   while any job holds the key: a locked one (being delivered), one
   *   waiting out its delay, or one in retry backoff, whose attempts and
   *   `run_at` it keeps. The key is free again once the job completes and is
   *   deleted. A step's retry is not such a send: it is a reschedule of the
   *   step's own job.
   * - Any other keyed publish of an earlier run (spec 8's timers, hook wakes
   *   and backstops) keeps `'preserve_run_at'`: a duplicate may be an
   *   immediate replay of a delayed retry, and keeping the first job's
   *   `run_at` keeps that backoff.
   */
  /** The Graphile key of a job that continues `message`'s own job. */
  const followUpJobKey = (message: MessageData) =>
    message.jobKey ?? message.idempotencyKey ?? message.messageId;

  const jobKeyModeFor = (
    message: unknown,
    idempotencyKey: string | undefined
  ): 'preserve_run_at' | 'unsafe_dedupe' =>
    idempotencyKey !== undefined &&
    (isSingleOrchestratorMessage(message) || isStepMessage(message))
      ? 'unsafe_dedupe'
      : 'preserve_run_at';

  const queue: PostgresQueue['queue'] = async (queue, message, opts) => {
    await start();
    const { prefix, id: queueId } = parseQueueName(queue);
    const body = transport.serialize(message) as Buffer;
    const messageId = MessageId.parse(`msg_${generateMessageId()}`);
    const task = deploymentTask(opts?.deploymentId);
    // Invoke mode's executor lane is this World's own; another deployment's
    // runs are delivered on its flow task, as without invoke.
    const input =
      invocations && !task && prefix === ownPrefix()
        ? executorInput(message)
        : undefined;
    await addGraphileJob({
      task,
      queueId,
      // Kept, so the job is delivered under the queue name it was sent to
      // whichever worker takes it, rather than the worker's own prefix.
      prefix,
      route: routes.get(prefix),
      body,
      messageId,
      createdAt: new Date().toISOString(),
      attempt: 1,
      idempotencyKey: opts?.idempotencyKey,
      headers: opts?.headers,
      delaySeconds: opts?.delaySeconds,
      jobKey: opts?.jobKey ?? opts?.idempotencyKey ?? messageId,
      messageJobKey: opts?.jobKey,
      jobKeyMode: jobKeyModeFor(message, opts?.idempotencyKey),
      ...(input ? { executorRunId: input.runId } : {}),
    });
    return { messageId };
  };

  const invoke: NonNullable<Queue['invoke']> = async (
    runId,
    payload,
    options
  ) => {
    if (!invocations) throw new Error('Postgres invoke is not enabled');
    await start();
    return invocations.invoke(
      runId,
      payload,
      options,
      async (client, _id, run) => {
        // The mailbox insertion and wake share this transaction.
        await client.query(...addExecutorWake(run.workflowName, runId));
      }
    );
  };

  async function deserializeMessageBody(data: Buffer): Promise<unknown> {
    const bodyStream = Stream.Readable.toWeb(Stream.Readable.from([data]));
    return transport.deserialize(bodyStream as ReadableStream<Uint8Array>);
  }

  /**
   * The spec version a run's row records, or `undefined` when the run is not
   * found, records none, or cannot be read. An unread version leaves the
   * message ungated, as before this check existed: the in-band fence keeps
   * an overlap safe, so a failed read must not fail the delivery.
   */
  async function readRunSpecVersion(
    runId: string
  ): Promise<number | undefined> {
    let value: number | string | null | undefined;
    try {
      const { rows } = await pool.query<{
        spec_version: number | string | null;
      }>('SELECT spec_version FROM workflow.workflow_runs WHERE id = $1', [
        runId,
      ]);
      value = rows[0]?.spec_version;
    } catch {
      return undefined;
    }
    // Migration 0005 created the column as `varchar` (drizzle's schema says
    // integer), so the driver returns a string on a migrated database.
    const specVersion =
      value === null || value === undefined ? Number.NaN : Number(value);
    return Number.isSafeInteger(specVersion) ? specVersion : undefined;
  }

  /**
   * The body of a coalesced re-run: the delivery's own message, with the
   * resume timing (and trace context) of a hook wake it absorbed in place of
   * its own. The runtime starts a resume's TTR measurement only from the
   * `hookResumeTiming` of the message it handles, and the re-run is what
   * consumes the absorbed resume, so without this the measurement would be
   * lost. Its own timing is dropped either way: the first run consumed it,
   * and a re-run must not report that resume again. The same goes for its
   * `wakeEventId`, which the first run consumed.
   */
  function rerunBody(body: unknown, resume: CoalescedResume | undefined) {
    const {
      hookResumeTiming: _consumed,
      wakeEventId: _consumedWake,
      ...rest
    } = body as Record<string, unknown>;
    return transport.serialize(
      resume
        ? {
            ...rest,
            hookResumeTiming: resume.hookResumeTiming,
            ...(resume.traceCarrier !== undefined && {
              traceCarrier: resume.traceCarrier,
            }),
            ...(resume.wakeEventId !== undefined && {
              wakeEventId: resume.wakeEventId,
            }),
          }
        : rest
    ) as Buffer;
  }

  /** The hook resume's timing a wake left on a run lease carries, if any. */
  async function resumeOf(left: LeftJob): Promise<CoalescedResume | undefined> {
    const message = MessageData.safeParse(left.payload);
    if (!message.success) return undefined;
    let body: unknown;
    try {
      body = await deserializeMessageBody(message.data.data);
    } catch {
      return undefined;
    }
    if (typeof body !== 'object' || body === null) return undefined;
    const { hookResumeTiming, traceCarrier, wakeEventId } = body as Record<
      string,
      unknown
    >;
    return hookResumeTiming === undefined
      ? undefined
      : {
          hookResumeTiming,
          ...(traceCarrier !== undefined && { traceCarrier }),
          ...(wakeEventId !== undefined && { wakeEventId }),
        };
  }

  /**
   * Whether a later delivery of the run covers this orchestrator message, so
   * that it can be left on the run's lease as a wake (see `run-lease.ts`), as
   * world-vercel coalesces it: every producer commits what such a message is
   * for (a step outcome, a `hook_received`, a cancellation) before it sends
   * it, and the re-run reads the log. `run.wakeUp()`'s waits are
   * best-effort, and a final timer's wait is found due by the re-run. A start
   * message (`runInput`) carries the run's input for a start that has not
   * committed its `run_created` yet, and a hook's input or an invocation
   * carries data of its own, so those are deferred and re-added instead.
   */
  function isCoveredWake(body: unknown): boolean {
    return !(
      typeof body === 'object' &&
      body !== null &&
      ('runInput' in body || 'invoke' in body || 'hookInput' in body)
    );
  }

  function createTaskHandler(queue: QueuePrefix, executor = false) {
    return async (payload: unknown, helpers: unknown) => {
      const messageData = MessageData.parse(payload);
      const graphileHelpers = GraphileHelpers.safeParse(helpers);
      const attempt = graphileHelpers.success
        ? graphileHelpers.data.job.attempts + (messageData.attemptOffset ?? 0)
        : messageData.attempt;
      // `attempt` is what core counts against its max-deliveries cap. A
      // `{ timeoutSeconds: n > 0 }` reschedule starts it over (as it always
      // has), so a step retried in place many times on one message is not
      // failed by the cap; a spec 9 handoff (`{ timeoutSeconds: 0 }`) carries
      // it over (`attemptOffset`). `deliveryCount` keeps counting across both,
      // and is what a spec 9 orchestrator's re-send rule reads.
      const deliveryCount = graphileHelpers.success
        ? graphileHelpers.data.job.attempts +
          (messageData.deliveryOffset ?? messageData.attemptOffset ?? 0)
        : messageData.attempt;
      // A job without a stored prefix predates it and is the worker's own.
      const prefix = messageData.prefix ?? queue;
      const queueName = `${prefix}${messageData.id}` as ValidQueueName;
      const body = await deserializeMessageBody(messageData.data);
      QueuePayloadSchema.parse(body);
      const orchestration =
        invocations && prefix === queue ? executorInput(body) : undefined;
      let executorDelivery: ExecutorDelivery | undefined;
      if (orchestration) {
        if (
          !executor ||
          !graphileHelpers.success ||
          graphileHelpers.data.job.task_identifier !== executorTask()
        ) {
          const job = graphileHelpers.success
            ? graphileHelpers.data.job
            : undefined;
          await transferToExecutor(
            messageData,
            orchestration.runId,
            attempt,
            deliveryCount,
            job
              ? Math.max(
                  1,
                  (job.max_attempts ?? MAX_GRAPHILE_JOB_ATTEMPTS) -
                    job.attempts +
                    1
                )
              : undefined
          );
          return;
        }
        executorDelivery = ExecutorDelivery.parse({
          id: graphileHelpers.data.job.id,
          worker: graphileHelpers.data.job.locked_by,
          attempt: graphileHelpers.data.job.attempts,
        });
      } else if (prefix === queue && !executor) {
        // An orchestrator message without a spec stamp (an older SDK's
        // `resumeHook()` or `cancel()` during a rolling upgrade, another
        // client of the World) does not say it needs the run's lease. If its
        // run is spec 9, stamp it with the run's version and re-add it, so it
        // takes the lease and waits for the run's live delivery instead of
        // running beside it. Only unstamped messages pay the read; every
        // message this runtime sends is stamped.
        const unstampedRunId =
          messageRunSpecVersion(body) === undefined
            ? orchestratorRunIdOf(body)
            : undefined;
        if (unstampedRunId !== undefined) {
          const specVersion = await readRunSpecVersion(unstampedRunId);
          if (
            specVersion !== undefined &&
            specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR
          ) {
            const stamped = {
              ...(body as Record<string, unknown>),
              runSpecVersion: specVersion,
            };
            await addGraphileJob({
              queueId: messageData.id,
              prefix: messageData.prefix,
              route: messageData.route,
              body: transport.serialize(stamped) as Buffer,
              messageId: messageData.messageId,
              createdAt: messageData.createdAt,
              // Not a delivery: the moved job reports this one's counts.
              attempt,
              attemptOffset: attempt - 1,
              deliveryOffset: deliveryCount - 1,
              idempotencyKey: messageData.idempotencyKey,
              messageJobKey: messageData.jobKey,
              headers: messageData.headers,
              jobKey: `${getJobQueueName()}:stamped:${messageData.messageId}`,
            });
            return;
          }
        }
      }
      const job = graphileHelpers.success
        ? graphileHelpers.data.job
        : undefined;
      const ownJobId = job?.id;
      const ownWorkerId = job?.locked_by ?? undefined;
      /**
       * The run whose delivery lease this delivery takes (`run-lease.ts`): a
       * spec 9 orchestrator delivery's, or an invoke executor delivery's.
       */
      const leaseRunId =
        ownJobId === undefined
          ? undefined
          : orchestration
            ? orchestration.runId
            : prefix === queue
              ? singleOrchestratorRunIdOf(body)
              : undefined;
      /**
       * Whether this delivery re-runs for the wakes other deliveries leave
       * on its lease. Not on the invoke executor lane, whose deliveries also
       * drive the run's invocation mailbox.
       */
      const coalescing = leaseRunId !== undefined && !orchestration;
      const invocationStartedAt = Date.now();
      const executeTask = async (): Promise<'completed' | 'rescheduled'> => {
        let leased = false;
        if (leaseRunId !== undefined && ownJobId !== undefined && job) {
          const remainingAttempts = Math.max(
            1,
            (job.max_attempts ?? MAX_GRAPHILE_JOB_ATTEMPTS) - job.attempts + 1
          );
          const claim = await runLeases.claim(
            leaseRunId,
            ownJobId,
            {
              task:
                job.task_identifier ??
                (executor ? executorTask() : getJobQueueName()),
              // Not a delivery: the re-added job reports this one's counts.
              payload: MessageData.encode({
                ...messageData,
                attempt,
                attemptOffset: attempt - 1,
                deliveryOffset: deliveryCount - 1,
              }),
              jobKey: followUpJobKey(messageData),
              maxAttempts: remainingAttempts,
              ...(orchestration ? { executor: true } : {}),
            },
            // An executor wake is covered by any later executor delivery,
            // which reads every pending invocation: it collapses into the
            // lease's one wake rather than piling up as deferred messages.
            isCoveredWake(body) ? 'wake' : 'deferred',
            typeof body === 'object' &&
              body !== null &&
              (body as { hookResumeTiming?: unknown }).hookResumeTiming !==
                undefined
          );
          // Left for the lease's owner, which re-runs for it or re-adds it.
          // Not 'completed': a re-added job under the same key must not be
          // skipped as already done in this process.
          if (claim.owner === false) return 'rescheduled';
          if (claim.owner === 'busy') {
            // The owner already has as many deferred messages as a lease
            // keeps: this one stays a job of its own, retried after a delay
            // that grows with its age (half of it, 1 to 60 seconds), and
            // takes the lease or a free slot then.
            const createdAtMs = messageData.createdAt
              ? Date.parse(messageData.createdAt)
              : Number.NaN;
            await addGraphileJob({
              task: job.task_identifier,
              queueId: messageData.id,
              prefix: messageData.prefix,
              route: messageData.route,
              body: messageData.data,
              messageId: messageData.messageId,
              createdAt: messageData.createdAt,
              attempt,
              attemptOffset: attempt - 1,
              deliveryOffset: deliveryCount - 1,
              idempotencyKey: messageData.idempotencyKey,
              messageJobKey: messageData.jobKey,
              headers: messageData.headers,
              delaySeconds: Number.isFinite(createdAtMs)
                ? Math.min(
                    60,
                    Math.max(1, Math.round((Date.now() - createdAtMs) / 2000))
                  )
                : 5,
              jobKey: followUpJobKey(messageData),
              maxAttempts: remainingAttempts,
              ...(orchestration ? { executorRunId: orchestration.runId } : {}),
            });
            return 'rescheduled';
          }
          leased = claim.owner === true;
        }
        let handedOff = false;
        try {
          return await deliverLeased();
        } finally {
          if (leased && !handedOff && leaseRunId && ownJobId) {
            await releaseRunLease(
              leaseRunId,
              ownJobId,
              ownWorkerId,
              graphileHelpers.success
                ? graphileHelpers.data.abortSignal
                : undefined
            );
          }
        }

        async function deliverLeased(): Promise<'completed' | 'rescheduled'> {
          let rerun = 0;
          let result: HttpExecutionResult;
          let deliveryBody: Buffer | Uint8Array = messageData.data;
          for (;;) {
            result = await deliverMessage({
              queueName,
              prefix,
              route: messageData.route,
              messageId: messageData.messageId,
              createdAt: messageData.createdAt,
              attempt,
              // A coalesced re-run reports the next delivery count and the
              // same attempt, so the runtime reads the log as on a
              // redelivery (see `Queue.createQueueHandler`).
              deliveryCount: deliveryCount + rerun,
              body: deliveryBody,
              headers: messageData.headers,
              executorDelivery,
              invocationStartedAt,
              abortSignal: graphileHelpers.success
                ? graphileHelpers.data.abortSignal
                : undefined,
            });
            if (
              result.type !== 'completed' ||
              !leased ||
              !coalescing ||
              leaseRunId === undefined ||
              ownJobId === undefined ||
              rerun >= MAX_COALESCED_RERUNS
            ) {
              break;
            }
            const wake = await takeRunLeaseWake(
              leaseRunId,
              ownJobId,
              ownWorkerId,
              graphileHelpers.success
                ? graphileHelpers.data.abortSignal
                : undefined
            );
            if (wake === undefined) break;
            deliveryBody = rerunBody(body, await resumeOf(wake));
            rerun++;
          }

          if (result.type === 'completed') {
            // The run has consumed the wakes it had, and a wake stored while
            // this delivery ran queued its own job or was left on the run's
            // lease (re-added when the lease is released, or by orphan
            // recovery), so startup recovery may treat the run as parked
            // again (see `createRecoverableRunsList`). A step delivery or
            // wait-timer hop is not an orchestrator delivery and leaves the
            // flag set, and neither is a message on another queue prefix (a
            // queue consumer of its own), whatever `runId` it carries.
            // Cleared before the lease is released. Best effort: a flag left
            // set costs the run one replay at the next start(), which is no
            // reason to fail a delivery that completed.
            const completedRunId =
              prefix === queue ? orchestratorRunIdOf(body) : undefined;
            if (completedRunId) {
              await pool
                .query(
                  `UPDATE workflow.workflow_runs
                   SET wake_pending = false
                   WHERE id = $1 AND wake_pending IS TRUE`,
                  [completedRunId]
                )
                .catch((error: { code?: unknown }) => {
                  // No runs table (the queue used on its own) or no
                  // migration 0032: nothing to clear.
                  if (error?.code === '42P01' || error?.code === '42703')
                    return;
                  console.warn(
                    `[world-postgres] Could not clear wake_pending for run ${completedRunId}: ${error}`
                  );
                });
            }
            return 'completed';
          }

          if (result.type === 'reschedule') {
            // On a single-orchestrator run, `{ timeoutSeconds: 0 }` is a
            // handoff: the next delivery continues this one and reports the
            // same `attempt` (see `Queue.createQueueHandler`). Core derives a
            // delivery's creator identity from `attempt`, so a crash
            // redelivery that hands off must stay a redelivery for its
            // successor.
            const handoff =
              result.timeoutSeconds === 0 && isSingleOrchestratorMessage(body);
            // A spec 9 orchestrator's `{ timeoutSeconds: n > 0 }` (a
            // redelivery after the in-band fence refused its write, or a run
            // deferred for load) is a counted redelivery of the same message,
            // as on world-vercel and world-local: it carries `attempt` over,
            // so a run refused on every pass reaches the delivery cap
            // (`MAX_DELIVERIES_EXCEEDED`) instead of looping. A step message's
            // in-place retry still starts `attempt` over.
            const countedRedelivery =
              !handoff &&
              isSingleOrchestratorMessage(body) &&
              orchestratorRunIdOf(body) !== undefined;
            const currentDeliveryCount = deliveryCount + rerun;
            // Schedule the follow-up job before we return so a crash cannot
            // lose the wake-up request.
            const next = await addGraphileJob({
              queueId: messageData.id,
              prefix: messageData.prefix,
              route: messageData.route,
              // As last delivered: after a coalesced re-run, that is the body
              // carrying the absorbed hook wake's resume timing (`rerunBody`).
              // A re-run that hands off before consuming it, at its invocation
              // deadline say, passes it on to the next invocation, as an
              // uncoalesced timed wake that hands off does.
              body: deliveryBody,
              // The same message: its id and creation time carry over. The
              // replacement is a new Graphile job whose own attempt count
              // starts again at 1; the deliveries made so far ride along as
              // `deliveryOffset`, so the handler sees the next deliveryCount.
              // A handoff also carries the attempts so far as
              // `attemptOffset`; any other reschedule starts `attempt` over,
              // so a step retried in place many times on one message is not
              // failed by core's max-deliveries cap.
              messageId: messageData.messageId,
              createdAt: messageData.createdAt,
              attempt: handoff ? attempt : attempt + 1,
              attemptOffset: handoff
                ? attempt - 1
                : countedRedelivery
                  ? attempt
                  : messageData.attemptOffset,
              deliveryOffset: currentDeliveryCount,
              idempotencyKey: messageData.idempotencyKey,
              messageJobKey: messageData.jobKey,
              headers: messageData.headers,
              delaySeconds: result.timeoutSeconds,
              ...(handoff ? { priority: HANDOFF_JOB_PRIORITY } : {}),
              jobKey: followUpJobKey(messageData),
              ...(orchestration ? { executorRunId: orchestration.runId } : {}),
              // A handoff's continuation takes the run's lease over, with the
              // wakes left on it, so the run's other deliveries keep waiting
              // for it rather than starting between the two.
              ...(handoff && leased && leaseRunId && ownJobId
                ? {
                    handoffLease: {
                      runId: leaseRunId,
                      jobId: ownJobId,
                      workerId: ownWorkerId,
                    },
                  }
                : {}),
            });
            handedOff = next.handedOff;
            return 'rescheduled';
          }

          throw new Error(
            `[postgres world] Queue execution failed (${result.status}): ${result.text}`
          );
        }
      };

      const idempotencyKey = messageData.idempotencyKey;
      if (!idempotencyKey) {
        // Wakes carry no key, and get no run-level exclusion here. A
        // single-orchestrator run's orchestrator deliveries are serialized by
        // its delivery lease (see `run-lease.ts`), and its orchestrator
        // reads new events from the log itself while it runs an inline step.
        // An earlier run's delivery can hold an inline step until another
        // wake aborts it, and run-level exclusion would exclude that wake.
        await executeTask();
        return;
      }

      // A job whose key is being delivered in this process waits for that
      // delivery, and is acknowledged without its own only if that delivery
      // completed. One that rescheduled (a handoff's continuation, which is
      // this job's own message and can be taken while its predecessor is
      // still returning) or failed leaves this job to run.
      for (;;) {
        if (completedMessages.has(idempotencyKey)) {
          return;
        }
        const existing = inflightMessages.get(idempotencyKey);
        if (!existing) break;
        if ((await existing.catch(() => 'failed' as const)) === 'completed') {
          return;
        }
      }

      const execution = executeTask()
        .then((result) => {
          if (result === 'completed') {
            markMessageCompleted(idempotencyKey);
          }
          return result;
        })
        .finally(() => {
          inflightMessages.delete(idempotencyKey);
        });
      inflightMessages.set(idempotencyKey, execution);
      await execution;
    };
  }

  async function setupListeners() {
    const taskList: Record<
      string,
      (payload: unknown, helpers: unknown) => Promise<void>
    > = {};
    const namespace = resolveQueueNamespace(config.namespace);
    const workflowPrefix = getQueueTopicPrefix('workflow', namespace);
    taskList[getJobQueueName()] = jobLeases.wrap(
      createTaskHandler(workflowPrefix)
    );
    if (invocations)
      taskList[executorTask()] = jobLeases.wrap(
        createTaskHandler(workflowPrefix, true)
      );
    // The backstop of a zero-retention run's purge, which its terminal
    // transaction adds (see `purgeTask`). Not a delivery: no run lease.
    // Shared by every deployment (see `worldPurgeTask`).
    taskList[worldPurgeTask(config)] = createPurgeBackstopTask(
      createClient(pool)
    );
    // The retention sweep, on Graphile Worker's cron: one job per tick across
    // every runner sharing the database, claimed by any process of this app
    // that has retention set. Off unless it is.
    const retentionSweepTask = worldRetentionSweepTask(config);
    if (retentionPolicy) {
      taskList[retentionSweepTask] = createRetentionSweepTask(
        createClient(pool),
        retentionPolicy,
        resolveJobPrefix({ jobPrefix: config.jobPrefix })
      );
    }

    const events: WorkerEvents = new EventEmitter();
    events.on('worker:fatalError', ({ worker, error }) =>
      unlockLostWorker(worker, error)
    );
    events.on('worker:getJob:error', ({ worker, error }) =>
      unlockFailedClaim(worker, error)
    );
    // A graceful shutdown waits for every worker, including those held at the
    // claim gate. With Graphile Worker's own signal handling (no
    // `applicationManagedShutdown`), SIGTERM starts one without `close()`, so
    // releasing the hold only in `close()` would leave that shutdown waiting
    // for the database. A forceful shutdown does not wait for its workers,
    // but stops the retries all the same.
    const stopClaimUnlock = () => claimUnlockController.abort();
    events.on('pool:gracefulShutdown', stopClaimUnlock);
    events.on('pool:forcefulShutdown', stopClaimUnlock);
    runner = await run({
      pgPool: pool,
      schema: graphileSchema,
      events,
      forbiddenFlags: claimGate,
      // Default of 50 is high enough to avoid worker-pool exhaustion in
      // workflows that use parent→child polling patterns (e.g. awaiting a
      // child workflow via `childRun.returnValue` inside the parent).
      // Every such poll holds a worker slot for the duration of the child
      // run. Recursive workflows like `fibonacciWorkflow` fan out rapidly.
      // fib(6) produces ~24 concurrent polling steps at peak, and at
      // concurrency=10 (the previous default) it would deadlock on the
      // default Postgres setup. See packages/core/src/runtime/run.ts and
      // packages/core/src/runtime/eager-processing.md for context.
      concurrency: config.queueConcurrency || 50,
      logger: graphileLogger,
      ...(config.applicationManagedShutdown === true && {
        noHandleSignals: true,
      }),
      // How long a stop (from `close()` or Graphile Worker's signal handler)
      // waits for running jobs before it aborts their signals, which abort
      // the deliveries.
      gracefulShutdownAbortTimeout: shutdownGraceMs,
      pollInterval: config.pollInterval ?? 500, // per worker; LISTEN/NOTIFY only wakes idle workers early
      taskList,
      ...(retentionPolicy && {
        parsedCronItems: parseCronItems([
          {
            task: retentionSweepTask,
            match: RETENTION_SWEEP_CRON,
            // Scopes the tick, which `_private_known_crontabs` records once
            // for every runner sharing the database.
            identifier: retentionSweepTask,
            options: {
              // A missed tick is not made up: the next sweep takes whatever
              // is due by then.
              backfillPeriod: 0,
              // Failing again would only overlap the next tick's sweep.
              maxAttempts: 1,
            },
          },
        ]),
      }),
    });
    // Graphile Worker only resets locks older than 4 hours. Release this
    // World's jobs (including spec 9 orchestrator and invoke executor jobs)
    // whose holders stopped renewing them. By default only jobs that own a
    // run's delivery lease, and only those of holders registered as renewing
    // (see `JobLeasePolicy`).
    jobLeases.startSweeper([getJobQueueName(), executorTask()]);
    scheduleOrphanRecovery();
  }

  const orphanedLeaseIntervalMs =
    internal?.orphanedLeaseIntervalMs ?? ORPHANED_LEASE_INTERVAL_MS;
  let orphanTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveringOrphans: Promise<void> | undefined;
  let orphanRecoveryFailing = false;
  let legacyQueueReclaimFailing = false;

  /**
   * Periodically recover the run leases whose owner can no longer run (see
   * `RunLeases.recoverOrphans`), and remove the per-run Graphile queues
   * earlier versions left, with jitter so the processes sharing the
   * database spread their checks. Every process with a runner recovers
   * every deployment's leases: a pinned deployment whose workers scaled to
   * zero runs no process of its own to recover them.
   */
  function scheduleOrphanRecovery() {
    if (closing || orphanTimer || orphanedLeaseIntervalMs <= 0) return;
    orphanTimer = setTimeout(
      () => {
        orphanTimer = undefined;
        recoveringOrphans = recoverOrphanedLeases()
          .then(reclaimLegacyJobQueues)
          .finally(() => {
            recoveringOrphans = undefined;
            scheduleOrphanRecovery();
          });
      },
      orphanedLeaseIntervalMs * (0.8 + 0.4 * Math.random())
    );
    orphanTimer.unref?.();
  }

  async function recoverOrphanedLeases() {
    try {
      const recovered = await runLeases.recoverOrphans();
      orphanRecoveryFailing = false;
      if (recovered.leases > 0 && process.env.WORKFLOW_JSON_MODE !== '1') {
        console.warn(
          `[world-postgres] Recovered ${recovered.leases} run lease(s) whose owner job can no longer run, re-adding the ${recovered.jobs} message(s) left on them`
        );
      }
    } catch (error) {
      // A missing table (migration 0031) is reported by the leases' first
      // claim; anything else is retried on the next tick.
      if (
        !orphanRecoveryFailing &&
        !isMissingTable(error) &&
        process.env.WORKFLOW_JSON_MODE !== '1'
      ) {
        console.warn(
          '[world-postgres] Failed to recover orphaned run leases; retrying:',
          error
        );
      }
      orphanRecoveryFailing = true;
    }
  }

  /**
   * Remove the per-run Graphile queues earlier versions left behind (see
   * `legacy-job-queues.ts`). Every process with a runner does, for every
   * deployment sharing this World's job prefix and for none other, as for
   * orphaned leases.
   */
  async function reclaimLegacyJobQueues() {
    try {
      const reclaimed = await legacyJobQueues.reclaim(() => closing);
      legacyQueueReclaimFailing = false;
      if (process.env.WORKFLOW_JSON_MODE === '1') return;
      if (reclaimed.queues > 0) {
        console.warn(
          `[world-postgres] Removed ${reclaimed.queues} empty per-run Graphile job queue(s) left by an earlier version`
        );
      }
      if (reclaimed.jobs > 0) {
        console.warn(
          `[world-postgres] Moved ${reclaimed.jobs} Graphile job(s) whose named queue no longer exists out of it, so that they run`
        );
      }
    } catch (error) {
      if (
        !legacyQueueReclaimFailing &&
        process.env.WORKFLOW_JSON_MODE !== '1'
      ) {
        console.warn(
          '[world-postgres] Failed to remove per-run Graphile job queues left by an earlier version; retrying:',
          error
        );
      }
      legacyQueueReclaimFailing = true;
    }
  }

  async function lockedOrchestratorRunIds(): Promise<string[] | undefined> {
    try {
      // Only the jobs being delivered: a few per worker, whatever the
      // backlog.
      const { rows } = await pool.query<{ payload: unknown }>(
        `SELECT payload FROM ${graphileSchemaSql}._private_jobs
         WHERE locked_at IS NOT NULL`
      );
      const runIds = new Set<string>();
      for (const { payload } of rows) {
        const message = MessageData.safeParse(payload);
        // Another queue consumer's job, whatever `runId` it carries.
        if (
          !message.success ||
          (message.data.prefix ?? ownPrefix()) !== ownPrefix()
        )
          continue;
        const runId = orchestratorRunIdOf(
          await deserializeMessageBody(message.data.data).catch(() => undefined)
        );
        if (runId) runIds.add(runId);
      }
      return [...runIds];
    } catch (error) {
      console.warn(
        `[world-postgres] Could not read locked jobs; startup recovery re-enqueues every active run: ${error}`
      );
      return undefined;
    }
  }

  return {
    lockedOrchestratorRunIds,
    // The runtime does not check the flow route until messages are delivered
    // in-process and the route is denied
    // (https://github.com/vercel/workflow/issues/5258). Meanwhile the database
    // credentials control who can enqueue, and the route has to be protected
    // at the network edge (see "Protect the queue route" in the docs).
    queueAuthMode: 'skip',
    createQueueHandler,
    getDeploymentId,
    queue,
    ...(invocations ? { invoke } : {}),
    registerHandler(prefix, handler) {
      directHandlers.set(QueuePrefix.parse(prefix), handler);
    },
    registerRoute(prefix, path) {
      routes.set(QueuePrefix.parse(prefix), parseQueueRoute(path));
    },
    start,
    async close() {
      closing = true;
      await invocations?.close();
      if (runnerStart) {
        runnerStart.controller.abort();
        await runnerStart.promise;
        runnerStart = null;
      }
      await startPromise?.catch(() => {});
      const activeRunner = runner;
      // Releases the workers held at the claim gate once no unlock query is
      // in flight, so the runner can stop during an outage.
      claimUnlockController.abort();
      await failedClaimUnlock;
      if (activeRunner) {
        try {
          await activeRunner.stop();
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== 'Runner is already stopped'
          ) {
            throw error;
          }
        }
        await activeRunner.promise.catch(() => {});
        runner = null;
      }
      // After the runner, whose active deliveries keep renewing while it
      // drains them.
      await jobLeases.stop();
      closeController.abort();
      await Promise.all(lostWorkerUnlocks);
      clearTimeout(orphanTimer);
      orphanTimer = undefined;
      await recoveringOrphans;
      if (workerUtils) {
        await workerUtils.release();
        workerUtils = null;
      }
      startPromise = null;
      destroyNodeHttpAgents(httpAgents);
      await localWorld.close?.();
    },
  };
}
