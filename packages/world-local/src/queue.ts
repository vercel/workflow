import { setTimeout } from 'node:timers/promises';
import type { Transport } from '@vercel/queue';
import { createWorkflowUrl } from '@workflow/utils';
import {
  isNodeHttpEnabled,
  MessageId,
  parseQueueName,
  type Queue,
  type QueuePrefix,
  ValidQueueName,
} from '@workflow/world';
import {
  createNodeHttpAgents,
  destroyNodeHttpAgents,
  nodeHttpFetch,
} from '@workflow/world/node-http.js';
import { Sema } from 'async-sema';
import { monotonicFactory } from 'ulid';
import { Agent } from 'undici';
import { z } from 'zod/v4';
import type { Config } from './config.js';
import { resolveBaseUrl, resolveDirectBaseUrl } from './config.js';
import { jsonReplacer, jsonReviver } from './fs.js';
import { getPackageInfo } from './init.js';

/**
 * JSON transport that preserves Uint8Array values using the same
 * replacer/reviver that world-local uses for filesystem storage.
 * Uint8Array → { __type: 'Uint8Array', data: '<base64>' } in JSON.
 */
class TypedJsonTransport implements Transport<unknown> {
  readonly contentType = 'application/json';

  serialize(value: unknown): Buffer {
    return Buffer.from(JSON.stringify(value, jsonReplacer));
  }

  async deserialize(stream: ReadableStream<Uint8Array>): Promise<unknown> {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString();
    return JSON.parse(text, jsonReviver);
  }
}

// For local queue, there is no technical limit on the message visibility lifespan,
// but the environment variable can be used for testing purposes to set a max visibility limit.
const LOCAL_QUEUE_MAX_VISIBILITY =
  parseInt(process.env.WORKFLOW_LOCAL_QUEUE_MAX_VISIBILITY ?? '0', 10) ||
  Infinity;

// Maximum safe delay for setTimeout in Node.js (2^31 - 1 milliseconds ≈ 24.85 days)
// Larger values cause "TimeoutOverflowWarning: X does not fit into a 32-bit signed integer"
// When the clamped timeout fires, the handler will recalculate remaining time from
// persistent state and return another timeoutSeconds if needed.
const MAX_SAFE_TIMEOUT_MS = 2147483647;

// The local workers share the same Node.js process and event loop,
// so we need to limit concurrency to avoid overwhelming the system.
const DEFAULT_CONCURRENCY_LIMIT = 1000;
const WORKFLOW_LOCAL_QUEUE_CONCURRENCY =
  parseInt(process.env.WORKFLOW_LOCAL_QUEUE_CONCURRENCY ?? '0', 10) ||
  DEFAULT_CONCURRENCY_LIMIT;

export type DirectHandler = (req: Request) => Promise<Response>;

export type LocalQueue = Queue & {
  /** Close the HTTP agent and release resources. */
  close(): Promise<void>;
  /** Register a direct in-process handler for a queue prefix, bypassing HTTP. */
  registerHandler(prefix: QueuePrefix, handler: DirectHandler): void;
};

const DETACHED_ARRAYBUFFER_ERROR =
  'Cannot perform ArrayBuffer.prototype.slice on a detached ArrayBuffer';
const PROXY_HANDLER_DOCS_URL =
  'https://workflow-sdk.dev/docs/getting-started/next#configure-proxy-handler';

function isDetachedArrayBufferQueueError(error: unknown): boolean {
  let current = error;
  const visited = new Set<unknown>();

  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    if (
      'message' in current &&
      typeof current.message === 'string' &&
      current.message.includes(DETACHED_ARRAYBUFFER_ERROR)
    ) {
      return true;
    }
    current = 'cause' in current ? current.cause : undefined;
  }

  return false;
}

function getQueueRoute(queueName: ValidQueueName): {
  pathname: 'flow' | 'step';
  prefix: QueuePrefix;
} {
  const { kind, prefix } = parseQueueName(queueName);

  return {
    pathname: kind === 'workflow' ? 'flow' : 'step',
    prefix,
  };
}

export function createQueue(config: Partial<Config>): LocalQueue {
  // Create a custom agent optimized for high-concurrency local workflows:
  // - headersTimeout: 0 allows long-running steps
  // - connections: 1000 allows many parallel connections to the same host
  // - pipelining: 1 (default) for HTTP/1.1 compatibility
  // - keepAliveTimeout: 30s keeps connections warm for rapid step execution
  // - bodyTimeout: undici's own default, stated explicitly because the
  //   node:http transport arms no timer unless it is passed one, and the two
  //   transports must bound a socket that goes quiet mid-response the same way
  const agentOptions = {
    headersTimeout: 0,
    connections: 1000,
    keepAliveTimeout: 30_000,
    bodyTimeout: 300_000,
  } as const;
  // Exactly one of these is built, and close() shuts down whichever it is.
  // Resolved once per queue rather than per delivery so a single queue never
  // mixes transports mid-flight.
  const nodeHttpAgents = isNodeHttpEnabled()
    ? createNodeHttpAgents({
        maxSockets: agentOptions.connections,
        keepAliveMs: agentOptions.keepAliveTimeout,
      })
    : undefined;
  const httpAgent = nodeHttpAgents ? undefined : new Agent(agentOptions);
  const transport = new TypedJsonTransport();
  const generateId = monotonicFactory();
  const semaphore = new Sema(WORKFLOW_LOCAL_QUEUE_CONCURRENCY);

  // Aborted by close(): cancels in-flight deliveries so shutdown isn't held
  // hostage by a request the agent is still waiting on, and no delivery is
  // attempted against the closed agent. The resulting AbortError is silently
  // dropped by the isAbortError check in the delivery catch handler.
  const closeController = new AbortController();
  const closeSignal = closeController.signal;

  /**
   * holds inflight messages by idempotency key to ensure
   * that we don't queue the same message multiple times
   */
  const inflightMessages = new Map<string, MessageId>();
  /** Direct in-process handlers by queue prefix, bypassing HTTP when set. */
  const directHandlers = new Map<string, DirectHandler>();

  const queue: Queue['queue'] = async (queueName, message, opts) => {
    const cleanup = [] as (() => void)[];

    if (opts?.idempotencyKey) {
      const existing = inflightMessages.get(opts.idempotencyKey);
      if (existing) {
        return { messageId: existing };
      }
    }

    const body = transport.serialize(message);
    const { pathname, prefix } = getQueueRoute(queueName);
    const messageId = MessageId.parse(`msg_${generateId()}`);

    // Extract identifiers from the message for structured logging.
    // Workflow messages have `runId`, step messages have `workflowRunId` + `stepId`.
    const msg = message as Record<string, unknown>;
    const runId = (msg.runId ?? msg.workflowRunId ?? undefined) as
      | string
      | undefined;
    const stepId = (msg.stepId ?? undefined) as string | undefined;

    if (opts?.idempotencyKey) {
      const key = opts.idempotencyKey;
      inflightMessages.set(key, messageId);
      cleanup.push(() => {
        inflightMessages.delete(key);
      });
    }

    (async () => {
      const token = semaphore.tryAcquire();
      if (!token) {
        console.warn(
          `[world-local]: concurrency limit (${WORKFLOW_LOCAL_QUEUE_CONCURRENCY}) reached, waiting for queue to free up`
        );
        await semaphore.acquire();
      }
      // Safety limit to prevent infinite loops in the local queue.
      // The actual max delivery enforcement happens in the workflow/step handlers
      // (at MAX_QUEUE_DELIVERIES = 48), so this just needs to be comfortably higher.
      const MAX_LOCAL_SAFETY_LIMIT = 256;
      try {
        for (let attempt = 0; attempt < MAX_LOCAL_SAFETY_LIMIT; attempt++) {
          const headers: Record<string, string> = {
            ...opts?.headers,
            'content-type': 'application/json',
            'x-vqs-queue-name': queueName,
            'x-vqs-message-id': messageId,
            'x-vqs-message-attempt': String(attempt + 1),
          };
          const directHandler = directHandlers.get(prefix);
          let response: Response;

          if (directHandler) {
            const req = new Request(
              createWorkflowUrl(resolveDirectBaseUrl(config), {
                type: pathname,
              }),
              {
                method: 'POST',
                headers,
                body,
              }
            );
            response = await directHandler(req);
          } else {
            const baseUrl = await resolveBaseUrl(config);
            const url = createWorkflowUrl(baseUrl, { type: pathname });
            response = nodeHttpAgents
              ? await nodeHttpFetch(url, {
                  method: 'POST',
                  headers: new Headers(headers),
                  body,
                  agents: nodeHttpAgents,
                  signal: closeSignal,
                  headersTimeoutMs: agentOptions.headersTimeout,
                  bodyTimeoutMs: agentOptions.bodyTimeout,
                })
              : // eslint-disable-next-line @typescript-eslint/no-explicit-any -- undici v7 dispatcher types don't match @types/node's RequestInit
                await fetch(url, {
                  method: 'POST',
                  duplex: 'half',
                  dispatcher: httpAgent,
                  headers,
                  body,
                  signal: closeSignal,
                } as any);
          }

          const text = await response.text();

          if (response.ok) {
            try {
              const timeoutSeconds = Number(JSON.parse(text).timeoutSeconds);
              if (Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0) {
                // Clamp to MAX_SAFE_TIMEOUT_MS to avoid Node.js setTimeout overflow warning.
                // When this fires early, the handler recalculates remaining time from
                // persistent state and returns another timeoutSeconds if needed.
                if (timeoutSeconds > 0) {
                  const timeoutMs = Math.min(
                    timeoutSeconds * 1000,
                    MAX_SAFE_TIMEOUT_MS
                  );
                  await setTimeout(timeoutMs);
                }
                continue;
              }
            } catch {}
            return;
          }

          console.error(
            `[world-local] Queue message failed (attempt ${attempt + 1}, HTTP ${response.status})`,
            {
              queueName,
              messageId,
              ...(runId && { runId }),
              ...(stepId && { stepId }),
              handlerError: text,
            }
          );

          // 5s linear backoff to approximate VQS retry timing in local dev.
          // VQS uses 5s linear for attempts 1–32, then exponential, but for
          // local dev linear 5s is sufficient — the handler enforces the real
          // cap at MAX_QUEUE_DELIVERIES (48) which keeps total time under ~4min.
          await setTimeout(5000);
        }

        console.error(
          `[world-local] Queue message exhausted safety limit (${MAX_LOCAL_SAFETY_LIMIT} attempts)`,
          {
            queueName,
            messageId,
            ...(runId && { runId }),
            ...(stepId && { stepId }),
          }
        );
      } finally {
        semaphore.release();
      }
    })()
      .catch((err) => {
        // Silently ignore client disconnect errors (e.g., browser refresh during streaming)
        // These are expected and should not cause unhandled rejection warnings
        const isAbortError =
          err?.name === 'AbortError' || err?.name === 'ResponseAborted';
        if (!isAbortError) {
          if (isDetachedArrayBufferQueueError(err)) {
            console.error(
              `[local world] Queue operation failed: detected "${DETACHED_ARRAYBUFFER_ERROR}". ` +
                "This usually means a Next.js proxy/middleware consumed Workflow's internal " +
                'request before the executor could read it. Exclude `/.well-known/workflow/*` ' +
                `from your matcher. See ${PROXY_HANDLER_DOCS_URL}`,
              {
                queueName,
                messageId,
                ...(runId && { runId }),
                ...(stepId && { stepId }),
                originalError: err,
              }
            );
          } else {
            console.error('[local world] Queue operation failed:', err);
          }
        }
      })
      .finally(() => {
        for (const fn of cleanup) {
          fn();
        }
      });

    return { messageId };
  };

  const HeaderParser = z.object({
    'x-vqs-queue-name': ValidQueueName,
    'x-vqs-message-id': MessageId,
    'x-vqs-message-attempt': z.coerce.number(),
  });

  const createQueueHandler: Queue['createQueueHandler'] = (prefix, handler) => {
    return async (req) => {
      const headers = HeaderParser.safeParse(Object.fromEntries(req.headers));

      if (!headers.success || !req.body) {
        return Response.json(
          {
            error: !req.body
              ? 'Missing request body'
              : 'Missing required headers',
          },
          { status: 400 }
        );
      }

      const queueName = headers.data['x-vqs-queue-name'];
      const messageId = headers.data['x-vqs-message-id'];
      const attempt = headers.data['x-vqs-message-attempt'];

      if (!queueName.startsWith(prefix)) {
        return Response.json({ error: 'Unhandled queue' }, { status: 400 });
      }

      const body = await new TypedJsonTransport().deserialize(req.body);
      try {
        const result = await handler(body, { attempt, queueName, messageId });

        let timeoutSeconds: number | null = null;
        if (typeof result?.timeoutSeconds === 'number') {
          timeoutSeconds = Math.min(
            result.timeoutSeconds,
            LOCAL_QUEUE_MAX_VISIBILITY
          );
        }

        if (timeoutSeconds != null) {
          return Response.json({ timeoutSeconds });
        }

        return Response.json({ ok: true });
      } catch (error) {
        return Response.json(String(error), { status: 500 });
      }
    };
  };

  const getDeploymentId: Queue['getDeploymentId'] = async () => {
    const packageInfo = await getPackageInfo();
    return `dpl_local@${packageInfo.version}`;
  };

  return {
    queue,
    createQueueHandler,
    getDeploymentId,
    registerHandler(prefix: QueuePrefix, handler: DirectHandler) {
      directHandlers.set(prefix, handler);
    },
    async close() {
      // Idempotent: shutdown paths (CLI signal handlers, test teardown)
      // may close the queue more than once.
      if (closeSignal.aborted) return;
      closeController.abort();
      if (nodeHttpAgents) destroyNodeHttpAgents(nodeHttpAgents);
      // Bun's undici Agent is an empty shim with no close()
      await httpAgent?.close?.();
    },
  };
}
