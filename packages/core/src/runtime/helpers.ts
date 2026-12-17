import {
  PreconditionFailedError,
  RUN_ERROR_CODES,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  CreateEventParams,
  CreateEventRequest,
  Event,
  EventLogSnapshot,
  EventResult,
  HealthCheckPayload,
  RunDispatchContext,
  ValidQueueName,
  WorkflowRun,
  World,
  WorldCapabilities,
} from '@workflow/world';
import {
  FIRST_EVENT_SLOT,
  getQueueTopicPrefix,
  HealthCheckPayloadSchema,
  HOOK_RESUME_INPUT_VERSION,
  isSealedNoopEvent,
  parseWorldCapabilities,
  ROOT_RUN_ID_ATTRIBUTE,
  requireEventSlot,
  resolveQueueNamespace,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_LEGACY,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { getCurrentNodeVersion } from '../capabilities.js';
import { runtimeLogger } from '../logger.js';
import { bytesToBase64, deriveRunKeyPair } from '../sealed-box.js';
import {
  deriveRunPayloadKeys,
  type RunPayloadKeys,
} from '../serialization/encryption.js';
import * as Attribute from '../telemetry/semantic-conventions.js';
import { getSpanKind, trace } from '../telemetry.js';
import { CHILD_RUN_COMPLETION_VERSION } from './child-run-completion.js';
import { isDynamicWorkflowsEnabled } from './constants.js';
import { workflowCoreVersion } from './core-copy.js';
import { getWorldLazy } from './get-world-lazy.js';
import { withRunSpecVersion } from './run-spec-routing.js';

/** Default timeout for health checks in milliseconds */
const DEFAULT_HEALTH_CHECK_TIMEOUT = 30_000;

/**
 * Pattern for safe workflow names. Only allows alphanumeric characters,
 * underscores, hyphens, dots, forward slashes (for namespaced workflows),
 * at signs (for scoped packages), and parentheses and square brackets (for
 * Next.js route groups and dynamic segments, which appear verbatim in the
 * module path a workflow name is derived from).
 */
const SAFE_WORKFLOW_NAME_PATTERN = /^[a-zA-Z0-9_\-./@()[\]]+$/;

/**
 * Validates a workflow name and returns the corresponding queue name.
 * Ensures the workflow name only contains safe characters before
 * interpolating it into the queue name string.
 */
export function getWorkflowQueueName(
  workflowName: string,
  namespace?: string
): ValidQueueName {
  if (!SAFE_WORKFLOW_NAME_PATTERN.test(workflowName)) {
    throw new Error(
      `Invalid workflow name "${workflowName}": must only contain alphanumeric characters, underscores, hyphens, dots, forward slashes, at signs, parentheses, or square brackets`
    );
  }
  const prefix = getQueueTopicPrefix(
    'workflow',
    resolveQueueNamespace(namespace)
  );
  return `${prefix}${workflowName}` as ValidQueueName;
}

const generateId = monotonicFactory();

/**
 * Returns the stream name for a health check with the given correlation ID.
 */
function getHealthCheckStreamName(correlationId: string): string {
  return `__health_check__${correlationId}`;
}

/** Version of the dynamic-workflow runtime contract advertised by deployments. */
export const DYNAMIC_WORKFLOW_VERSION = 1;

/**
 * Result of a health check operation.
 */
export interface HealthCheckResult {
  healthy: boolean;
  /** Error message if health check failed */
  error?: string;
  /** Latency if the health check was successful */
  latencyMs?: number;
  /** Spec version of the responding deployment */
  specVersion?: number;
  /**
   * `@workflow/core` version of the responding deployment, used for
   * capability detection (see `getRunCapabilities`). Omitted when the
   * responding deployment did not provide the field as a string:
   * for example, an older `@workflow/core` that predates this field,
   * or a non-JSON plain-text health response.
   */
  workflowCoreVersion?: string;
  /**
   * Node.js version of the responding deployment, used for capability
   * detection (zstd decoding depends on it; see `getRunCapabilities`).
   * Omitted when the responder predates this field or is not Node.js.
   */
  nodeVersion?: string;
  /**
   * The target run's X25519 public key (base64), returned only when the probe
   * carried a `runId` and the responding deployment has encryption enabled.
   *
   * Lets a cross-deployment `start()` seal the workflow arguments using a
   * response it was already waiting on, instead of making a separate
   * key-lookup request.
   */
  encryptionPublicKey?: string;
  /**
   * The responding deployment's `HOOK_RESUME_INPUT_VERSION`: the protocol
   * version at which the *consumer* (queue-message target) materializes the
   * `hook_received` event from `hookInput` on replay. A cross-deployment
   * `start()` stamps the *target's* value (not the caller's) into the new
   * run's `executionContext.hookResumeInputVersion`. Current producers write
   * the event durably before publishing the wake and do not read the marker;
   * OLDER producers still gate their lazy path on it, so it keeps being
   * stamped. Omitted when the responding deployment predates this field,
   * which fails that gate closed.
   */
  hookResumeInputVersion?: number;
  /**
   * The responding deployment's `CHILD_RUN_COMPLETION_VERSION`: whether a run
   * it executes resumes its parent's child-run completion hook when it
   * finishes. A cross-deployment `start()` from a workflow stamps the child to
   * resume that hook only when the target advertises it. Omitted when the
   * responding deployment predates the hook, so its parents poll instead.
   */
  childRunCompletionVersion?: number;
  /**
   * The format the responding deployment answered in, set whenever it
   * answered: `'text'` for the plain-text reply of deployments that predate
   * the versioned JSON response (spec 3), `'json'` otherwise. A JSON reply
   * proves the responder runs spec 3 or later even when its `specVersion`
   * field is missing or malformed.
   */
  format?: 'json' | 'text';
  /**
   * Version of dynamic-workflow execution supported by the target runtime.
   * Present only when the target has opted in to dynamic workflows.
   */
  dynamicWorkflowVersion?: number;
  /**
   * The responding deployment's `World.capabilities`, so a cross-deployment
   * `start()` can check that the World which will execute the run supports a
   * feature before relying on it (`start({ hook })` checks
   * `atomicStartHook`). Parsed tolerantly: an unknown capability is dropped
   * and a malformed one reads as unsupported, so a peer on a different SDK
   * version can only ever lose a feature, never its health. Omitted when the
   * responder predates the field or declares none.
   */
  capabilities?: WorldCapabilities;
}

/**
 * Checks if the given message is a health check payload.
 * If so, returns the parsed payload. Otherwise returns undefined.
 */
export function parseHealthCheckPayload(
  message: unknown
): HealthCheckPayload | undefined {
  const result = HealthCheckPayloadSchema.safeParse(message);
  if (result.success) {
    return result.data;
  }
  return undefined;
}

/**
 * Generates a deterministic fake runId for health check streams.
 * Both the writer (handleHealthCheckMessage) and reader (healthCheck) derive
 * the same runId from the correlationId so that implementations that scope
 * stream reads by runId still work correctly.
 */
function generateHealthCheckRunId(correlationId: string): string {
  return `wrun_hc_${correlationId}`;
}

/**
 * Handles a health check message by writing the result to the world's stream.
 * The caller can listen to this stream to get the health check response.
 *
 * @param healthCheck - The parsed health check payload
 */
export async function handleHealthCheckMessage(
  healthCheck: HealthCheckPayload,
  worldSpecVersion?: number
): Promise<void> {
  const world = await getWorldLazy();
  const streamName = getHealthCheckStreamName(healthCheck.correlationId);

  // When the probe names a run the caller is about to create, publish that
  // run's public key. We are executing inside the target deployment, so its
  // key material is available locally (no API call), and the caller can then
  // seal the workflow arguments straight from this response rather than
  // making a separate key-lookup request.
  //
  // Only a *public* key may travel this way: the probe response stream is
  // deliberately unauthenticated, so anything secret would be exposed.
  // Best-effort: a failure here must not fail the health check itself, which
  // callers also rely on for plain capability detection.
  let encryptionPublicKey: string | undefined;
  const probeRunId = healthCheck.probeRunId ?? healthCheck.runId;
  if (probeRunId) {
    try {
      const rawKey = await world.getEncryptionKeyForRun?.(probeRunId);
      if (rawKey) {
        encryptionPublicKey = bytesToBase64(
          (await deriveRunKeyPair(rawKey)).publicKey
        );
      }
    } catch (err) {
      runtimeLogger.warn(
        'Health check could not derive a run public key; the caller will fall back to a key lookup',
        {
          correlationId: healthCheck.correlationId,
          error: err instanceof Error ? err.message : String(err),
        }
      );
    }
  }

  const response = JSON.stringify({
    healthy: true,
    correlationId: healthCheck.correlationId,
    specVersion: worldSpecVersion ?? SPEC_VERSION_CURRENT,
    workflowCoreVersion,
    nodeVersion: getCurrentNodeVersion(),
    // We are executing inside the target deployment, so this constant reflects
    // the *consumer's* hook-resume protocol version, exactly what a
    // cross-deployment caller needs to gate its parallel resume path on.
    hookResumeInputVersion: HOOK_RESUME_INPUT_VERSION,
    childRunCompletionVersion: CHILD_RUN_COMPLETION_VERSION,
    // Advertised only when this deployment has opted in to executing
    // dynamic workflow code; an absent field reads as "unsupported".
    ...(isDynamicWorkflowsEnabled()
      ? { dynamicWorkflowVersion: DYNAMIC_WORKFLOW_VERSION }
      : {}),
    ...(encryptionPublicKey ? { encryptionPublicKey } : {}),
    ...(world.capabilities ? { capabilities: world.capabilities } : {}),
    timestamp: Date.now(),
  });
  // Use a deterministic fake runId derived from the correlationId so that
  // the reader side produces the same value.
  const fakeRunId = generateHealthCheckRunId(healthCheck.correlationId);
  await writeHealthCheckResponse(
    world,
    fakeRunId,
    streamName,
    response,
    healthCheck.correlationId
  );
}

/**
 * Writes and closes a probe response stream. A probe answer is only useful
 * within the caller's timeout, so a World that refuses it outright must not
 * turn the probe into a queue redelivery loop: rethrowing would retry the same
 * refused write for as long as the queue keeps the message, long after the
 * caller gave up. Transient failures still rethrow, since an early retry can
 * land inside the caller's window.
 */
async function writeHealthCheckResponse(
  world: World,
  runId: string,
  streamName: string,
  response: string,
  correlationId: string
): Promise<void> {
  try {
    await world.streams.write(runId, streamName, response);
    await world.streams.close(runId, streamName);
  } catch (err) {
    if (!isDefinitiveWorldRefusal(err)) throw err;
    runtimeLogger.warn(
      'Health check response was refused by the World; not retrying the probe',
      {
        correlationId,
        status: worldErrorStatus(err),
        error: err instanceof Error ? err.message : String(err),
      }
    );
  }
}

/**
 * Whether a World error is a refusal that retrying the same request cannot
 * change: a 4xx other than the statuses that ask the client to come back
 * (408 Request Timeout, 425 Too Early, 429 Too Many Requests).
 */
function isDefinitiveWorldRefusal(err: unknown): boolean {
  // Read `status` structurally: World errors are matched by `name`, and the
  // subclasses a stream write throws (e.g. `StreamError`) carry their own.
  const status = worldErrorStatus(err);
  if (status === undefined || status < 400 || status >= 500) return false;
  return status !== 408 && status !== 425 && status !== 429;
}

function worldErrorStatus(err: unknown): number | undefined {
  if (!(err instanceof Error) || !('status' in err)) return undefined;
  return typeof err.status === 'number' ? err.status : undefined;
}

export interface HealthCheckOptions {
  /** Timeout in milliseconds to wait for health check response. Default: 30000 (30s) */
  timeout?: number;
  /** Deployment ID to send the health check to. Falls back to process.env.VERCEL_DEPLOYMENT_ID. */
  deploymentId?: string;
  /**
   * The run id the caller is about to create. When set, the responding
   * deployment derives that run's public key locally and returns it as
   * `encryptionPublicKey`, letting a cross-deployment `start()` seal the
   * workflow arguments without a separate key lookup.
   */
  runId?: string;
  /**
   * Queue namespace of the target deployment (e.g. `'eve'` for topics like
   * `__eve_wkf_workflow_*`). Falls back to `WORKFLOW_QUEUE_NAMESPACE` in the
   * calling process. Cross-context callers (e.g. the observability
   * dashboard) must pass the target deployment's namespace explicitly:
   * the env fallback resolves in the caller's process, and a message
   * published to a mismatched topic has no consumer, so the check would
   * always time out.
   */
  namespace?: string;
}

/**
 * Performs a health check by sending a message through the queue pipeline
 * and verifying it is processed by the combined workflow endpoint.
 *
 * This function bypasses Deployment Protection on Vercel because it goes
 * through the queue infrastructure rather than direct HTTP.
 *
 * @param world - The World instance to use for the health check
 * @param options - Optional configuration for the health check
 * @returns Promise resolving to health check result
 */
// Poll interval for health check retries (ms)
const HEALTH_CHECK_POLL_INTERVAL = 100;
// Per-read timeout to prevent blocking forever on local world's EventEmitter
// (which doesn't work across processes)
const HEALTH_CHECK_READ_TIMEOUT = 500;

/**
 * Read chunks from a stream with a timeout per read operation.
 * Returns { chunks, timedOut } where timedOut indicates if a read timed out.
 */
/**
 * Race a promise against a deadline. Rejects with a timeout error when the
 * deadline elapses first. Used to bound `world.streams.get()` inside the
 * health-check poll loop: some worlds hold that request open until the
 * stream has data (e.g. world-vercel holds unwritten streams open for
 * ~2 minutes), which would otherwise blow through the configured health
 * check timeout, since the `while` condition is only re-checked between
 * iterations.
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Operation timed out after ${ms}ms`)),
        ms
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readStreamWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  readTimeout: number
): Promise<{ chunks: Uint8Array[]; timedOut: boolean }> {
  const chunks: Uint8Array[] = [];
  let done = false;
  let timedOut = false;

  while (!done && !timedOut) {
    const readPromise = reader.read();
    const timeoutPromise = new Promise<{ done: true; value: undefined }>(
      (resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve({ done: true, value: undefined });
        }, readTimeout)
    );

    const result = await Promise.race([readPromise, timeoutPromise]);
    done = result.done;
    if (result.value) chunks.push(result.value);
  }

  return { chunks, timedOut };
}

/**
 * Parse and validate a health check response from stream chunks.
 * Returns the parsed response or null if invalid.
 */
function parseHealthCheckResponse(
  chunks: Uint8Array[]
): Omit<HealthCheckResult, 'latencyMs' | 'error'> | null {
  if (chunks.length === 0) return null;

  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  const responseText = new TextDecoder().decode(combined);

  let response: unknown;
  try {
    response = JSON.parse(responseText);
  } catch {
    // Old deployments (specVersion < 3) return plain text like
    // 'Workflow SDK "..." endpoint is healthy'. Treat any non-empty
    // text response as a healthy deployment with unknown specVersion.
    if (responseText.length > 0) {
      return { healthy: true, format: 'text' };
    }
    return null;
  }

  if (
    typeof response !== 'object' ||
    response === null ||
    !('healthy' in response) ||
    typeof (response as { healthy: unknown }).healthy !== 'boolean'
  ) {
    return null;
  }

  const r = response as Record<string, unknown>;
  const parsed: Omit<HealthCheckResult, 'latencyMs' | 'error'> = {
    healthy: r.healthy as boolean,
    format: 'json',
  };
  if (typeof r.specVersion === 'number') {
    parsed.specVersion = r.specVersion;
  }
  if (typeof r.workflowCoreVersion === 'string') {
    parsed.workflowCoreVersion = r.workflowCoreVersion;
  }
  if (typeof r.nodeVersion === 'string') {
    parsed.nodeVersion = r.nodeVersion;
  }
  if (typeof r.encryptionPublicKey === 'string') {
    parsed.encryptionPublicKey = r.encryptionPublicKey;
  }
  if (typeof r.hookResumeInputVersion === 'number') {
    parsed.hookResumeInputVersion = r.hookResumeInputVersion;
  }
  if (typeof r.childRunCompletionVersion === 'number') {
    parsed.childRunCompletionVersion = r.childRunCompletionVersion;
  }
  if (typeof r.dynamicWorkflowVersion === 'number') {
    parsed.dynamicWorkflowVersion = r.dynamicWorkflowVersion;
  }
  const capabilities = parseWorldCapabilities(r.capabilities);
  if (capabilities) {
    parsed.capabilities = capabilities;
  }
  return parsed;
}

export async function healthCheck(
  world: World,
  options?: HealthCheckOptions
): Promise<HealthCheckResult> {
  const timeout = options?.timeout ?? DEFAULT_HEALTH_CHECK_TIMEOUT;
  // Use the world's ID generator when available so the correlationId is a
  // region-tagged ULID. The health-check response is delivered over a stream
  // whose name embeds this correlationId; under platform-directed routing the
  // reader and the responding endpoint can be served from different physical
  // regions, so the region must be encoded in the ID itself for both sides to
  // resolve the same (region-pinned) backend. Falls back to a plain ULID for
  // worlds that don't tag IDs (e.g. local), which resolve to the default
  // region on both sides.
  const correlationId = world.createRunId?.() ?? generateId();
  const streamName = getHealthCheckStreamName(correlationId);

  const queueName =
    `${getQueueTopicPrefix('workflow', resolveQueueNamespace(options?.namespace))}health_check` as ValidQueueName;

  const startTime = Date.now();

  try {
    await world.queue(
      queueName,
      {
        __healthCheck: true,
        correlationId,
        // Sent as `probeRunId`, never `runId`: a 4.x responder would parse a
        // `runId`-bearing probe as a run invocation (see
        // `HealthCheckPayloadSchema`).
        ...(options?.runId ? { probeRunId: options.runId } : {}),
      },
      {
        // Use JSON transport so the health check works against both
        // old (JSON-only) and new (dual) deployments.
        specVersion: SPEC_VERSION_LEGACY,
        deploymentId: options?.deploymentId,
      }
    );

    while (Date.now() - startTime < timeout) {
      try {
        const remainingMs = timeout - (Date.now() - startTime);
        const stream = await withDeadline(
          world.streams.get(
            generateHealthCheckRunId(correlationId),
            streamName
          ),
          remainingMs
        );
        const reader = stream.getReader();
        const { chunks, timedOut } = await readStreamWithTimeout(
          reader,
          HEALTH_CHECK_READ_TIMEOUT
        );

        if (timedOut) {
          try {
            reader.cancel();
          } catch {
            // Ignore cancel errors
          }
          await new Promise((resolve) =>
            setTimeout(resolve, HEALTH_CHECK_POLL_INTERVAL)
          );
          continue;
        }

        const response = parseHealthCheckResponse(chunks);
        if (response) {
          return {
            ...response,
            latencyMs: Date.now() - startTime,
          };
        }

        await new Promise((resolve) =>
          setTimeout(resolve, HEALTH_CHECK_POLL_INTERVAL)
        );
      } catch {
        await new Promise((resolve) =>
          setTimeout(resolve, HEALTH_CHECK_POLL_INTERVAL)
        );
      }
    }
    return {
      healthy: false,
      error: `Health check timed out after ${timeout}ms`,
    };
  } catch (error) {
    return {
      healthy: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function eventPaginationContractError(
  runId: string,
  message: string
): WorkflowWorldError {
  return new WorkflowWorldError(
    `Event pagination ${message} for workflow run "${runId}".`,
    { code: RUN_ERROR_CODES.WORLD_CONTRACT_ERROR }
  );
}

function recordRequestedEventCursor(
  runId: string,
  cursor: string | null,
  requestedCursors: Set<string>
): void {
  if (!cursor) {
    return;
  }
  if (requestedCursors.has(cursor)) {
    throw eventPaginationContractError(runId, 'did not advance');
  }
  requestedCursors.add(cursor);
}

/**
 * Appends events whose IDs are not already present in `target`.
 *
 * Pass the IDs currently present in `target` when appending repeatedly to the
 * same array. The set is updated alongside `target`.
 *
 * Events are appended in the order the World returned them, and are not
 * re-sorted. Every append source is already in canonical order relative to the
 * tail (a cursor-delimited page, or a write-response delta), so receipt order is
 * the order to keep, and re-sorting here would only cost a pass over the log.
 * Nothing downstream may assume the tail is the newest event. See
 * {@link maxEventSlot}.
 */
export function appendUniqueEvents(
  target: Event[],
  events: readonly Event[],
  targetIds?: Set<string>
): void {
  if (events.length === 0) {
    return;
  }

  const ids = targetIds ?? new Set(target.map((event) => event.eventId));
  for (const event of events) {
    if (ids.has(event.eventId)) {
      continue;
    }
    ids.add(event.eventId);
    target.push(event);
  }
}

/**
 * Inserts `event` into `target` at the position that keeps `target` ordered by
 * ascending `eventId`, or no-ops if an event with the same `eventId` is already
 * present (idempotent).
 *
 * `preloadedEvents` is loaded `sortOrder: 'asc'` and is never re-sorted
 * client-side, so a `hook_received` spliced in by the lazy-resume consumer must
 * land in `eventId` order: a plain `push` would place a late-committing
 * earlier event after events that sort before it, corrupting replay.
 *
 * Lexicographic string order is the log's order: a slot id is a fixed-width
 * zero-padded position, so comparing the strings compares the positions. This
 * needs no parse of its own for that reason, and the comparison is exact rather
 * than a reconstruction.
 */
export function insertEventByEventId(target: Event[], event: Event): void {
  // Linear scan from the end: the spliced event is almost always the newest
  // (it sorts at or near the tail), so this finds the slot in O(1)–O(k) for the
  // common case while still handling an out-of-order late arrival correctly.
  let i = target.length;
  while (i > 0) {
    const existing = target[i - 1];
    if (existing.eventId === event.eventId) {
      // Already present: keep the splice idempotent.
      return;
    }
    if (existing.eventId < event.eventId) {
      break;
    }
    i--;
  }
  target.splice(i, 0, event);
}

/**
 * Throws when a page of a run's log says more follows (`hasMore`) and gives
 * no way to read it: no cursor, or one a request of this read already used.
 */
export function assertEventPaginationProgress(
  runId: string,
  hasMore: boolean,
  cursor: string | null,
  requestedCursors: Set<string>
): void {
  if (!hasMore) {
    return;
  }
  if (cursor === null) {
    throw eventPaginationContractError(
      runId,
      'returned more pages without a cursor'
    );
  }
  if (requestedCursors.has(cursor)) {
    throw eventPaginationContractError(runId, 'repeated a cursor');
  }
}

export function shouldRetryWithoutEventCursor(
  error: unknown,
  cursor: string | null,
  alreadyRetried: boolean
): boolean {
  return (
    cursor !== null &&
    !alreadyRetried &&
    WorkflowWorldError.is(error) &&
    error.status === 400
  );
}

/**
 * How replay reads the event log. Replay recomputes every step's arguments by
 * re-running workflow code and never reads the recorded ones (a step reads its
 * input from the step entity), so replay reads let the World leave them out.
 * For a workflow passing growing state into its steps, they are the part of
 * the log that grows quadratically.
 */
export const REPLAY_RESOLVE_DATA = 'skip-step-inputs' as const;

/**
 * Params for a write whose inline delta (`sinceCursor`) is folded into a
 * replay log: that delta is read the way replay reads the log. The created
 * event and `step` entity are unaffected, so a write that asks for no delta
 * is left exactly as it was.
 */
export function withReplayDelta(
  params: CreateEventParams | undefined
): CreateEventParams | undefined {
  return params?.sinceCursor === undefined
    ? params
    : { resolveData: REPLAY_RESOLVE_DATA, ...params };
}

/**
 * Loads workflow run events by iterating through all pages of paginated
 * results. Events are returned in chronological (ascending) order for
 * deterministic workflow replay.
 *
 * @param runId - The workflow run ID.
 * @param afterCursor - If provided, only events after this cursor are
 *   returned (incremental load). If omitted, all events are returned.
 *   The returned cursor can be passed back in on a subsequent call for
 *   incremental loading.
 * @param options.signal - Abandons the load: handed to every page read, and
 *   checked between pages.
 * @param options.specVersion - The run's spec version, handed to every page
 *   read as `ListEventsParams.specVersion`. The spec 9 orchestrator passes it
 *   so the World reads from where the fence `snapshot` is reported.
 * @param options.eventLimit - Maps the World's reported
 *   {@link EventListResponse.maxEvents} to the ceiling the caller enforces.
 *   When given, the load stops following `hasMore` once it holds that many
 *   workflow events (sealed `noop`s are not counted): a run already past its
 *   ceiling fails on what it holds, rather than reading its whole log first.
 *   The returned log then ends at its cursor with more events after it, and
 *   carries the ceiling as {@link LoadedEventLog.stoppedAtEventLimit}.
 */
export async function loadWorkflowRunEvents(
  runId: string,
  afterCursor?: string,
  options?: {
    signal?: AbortSignal;
    specVersion?: number;
    eventLimit?: (maxEvents: number | undefined) => number | undefined;
  }
): Promise<LoadedEventLog> {
  const signal = options?.signal;
  const specVersion = options?.specVersion;
  const eventLimit = options?.eventLimit;
  const incremental = afterCursor !== undefined;
  return trace('workflow.replay.load', async (span) => {
    span?.setAttributes({
      ...Attribute.WorkflowRunId(runId),
      ...Attribute.WorkflowReplayLoadSource(
        incremental ? 'events_list_incremental' : 'events_list'
      ),
    });

    const loadedEvents: Event[] = [];
    // The fence snapshot of a full load comes from its FIRST page: that is
    // the sequencer state the listing as a whole covers.
    let snapshot: EventLogSnapshot | undefined;
    let snapshotTaken = false;
    let maxEvents: number | undefined;
    let workflowEventCount = 0;
    let stoppedAtLimit: number | undefined;
    const loadedEventIds = new Set<string>();
    const requestedCursors = new Set<string>();
    let cursor: string | null = afterCursor ?? null;
    let hasMore = true;
    let pagesLoaded = 0;
    let retriedWithoutCursor = false;
    const world = await getWorldLazy();
    const loadStart = Date.now();
    while (hasMore) {
      // TODO: we're currently loading all the data with resolveRef behavior. We need to update this
      // to lazyload the data from the world instead so that we can optimize and make the event log loading
      // much faster and memory efficient
      signal?.throwIfAborted();
      const pageStart = Date.now();
      const requestedCursor = cursor;
      recordRequestedEventCursor(runId, requestedCursor, requestedCursors);

      let response: Awaited<ReturnType<typeof world.events.list>>;
      try {
        response = await world.events.list({
          runId,
          pagination: {
            sortOrder: 'asc',
            cursor: requestedCursor ?? undefined,
          },
          resolveData: REPLAY_RESOLVE_DATA,
          ...(signal ? { signal } : {}),
          ...(specVersion !== undefined ? { specVersion } : {}),
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (
          shouldRetryWithoutEventCursor(
            error,
            requestedCursor,
            retriedWithoutCursor
          )
        ) {
          runtimeLogger.warn(
            'Event cursor was rejected; retrying with a full event reload.',
            { workflowRunId: runId }
          );
          loadedEvents.length = 0;
          loadedEventIds.clear();
          snapshotTaken = false;
          snapshot = undefined;
          workflowEventCount = 0;
          requestedCursors.clear();
          cursor = null;
          retriedWithoutCursor = true;
          continue;
        }
        throw error;
      }

      if (!snapshotTaken && !incremental) {
        snapshotTaken = true;
        snapshot = response.snapshot;
      }
      maxEvents = response.maxEvents ?? maxEvents;
      const before = loadedEvents.length;
      appendUniqueEvents(loadedEvents, response.data, loadedEventIds);
      if (eventLimit) {
        for (let i = before; i < loadedEvents.length; i++) {
          if (!isSealedNoopEvent(loadedEvents[i])) workflowEventCount++;
        }
      }
      hasMore = response.hasMore;
      assertEventPaginationProgress(
        runId,
        hasMore,
        response.cursor,
        requestedCursors
      );
      // Preserve the last non-null cursor across pages. A World may
      // legitimately return `{ data: [], cursor: null, hasMore: false }`
      // on a trailing empty page, for example when the previous page's
      // underlying DB query hit the limit exactly and returned a
      // precautionary `LastEvaluatedKey`. Overwriting with that null
      // would lose the position past the last real event we loaded and
      // force the runtime into the "no cursor after initial load" full-
      // reload fallback on every subsequent replay iteration.
      cursor = response.cursor ?? cursor;
      pagesLoaded++;

      runtimeLogger.debug('Loaded event page', {
        workflowRunId: runId,
        incremental,
        page: pagesLoaded,
        pageEvents: response.data.length,
        totalEvents: loadedEvents.length,
        hasMore,
        pageMs: Date.now() - pageStart,
      });

      const limit = eventLimit?.(maxEvents);
      if (hasMore && limit !== undefined && workflowEventCount >= limit) {
        stoppedAtLimit = limit;
        runtimeLogger.info('Event load stopped at the run event ceiling', {
          workflowRunId: runId,
          totalEvents: loadedEvents.length,
          workflowEvents: workflowEventCount,
          limit,
        });
        break;
      }
    }

    runtimeLogger.debug('Event load complete', {
      workflowRunId: runId,
      incremental,
      totalEvents: loadedEvents.length,
      pagesLoaded,
      totalMs: Date.now() - loadStart,
    });

    span?.setAttributes({
      ...Attribute.WorkflowEventsCount(loadedEvents.length),
      ...Attribute.WorkflowEventsPagesLoaded(pagesLoaded),
      ...(eventLimit
        ? Attribute.WorkflowEventsLoadStoppedAtLimit(
            stoppedAtLimit !== undefined
          )
        : {}),
      ...(stoppedAtLimit !== undefined
        ? Attribute.WorkflowEventsLimit(stoppedAtLimit)
        : {}),
    });

    return {
      events: loadedEvents,
      cursor,
      ...(snapshot !== undefined ? { snapshot } : {}),
      ...(maxEvents !== undefined ? { maxEvents } : {}),
      ...(stoppedAtLimit !== undefined
        ? { stoppedAtEventLimit: stoppedAtLimit }
        : {}),
    };
  });
}

/**
 * The runtime's loaded event-log snapshot: the events replayed so far and the
 * cursor positioned after them. Handed to helpers that derive the precondition
 * snapshot from it; they do not mutate it.
 */
export interface LoadedEventLog {
  events: Event[];
  cursor: string | null;
  /**
   * The fence snapshot from the first page of a full load, when the World
   * returned one. Absent on incremental loads.
   */
  snapshot?: EventLogSnapshot;
  /**
   * The run's event ceiling the World reported on the load
   * ({@link EventListResponse.maxEvents}), when it did.
   */
  maxEvents?: number;
  /**
   * The ceiling the load stopped at (see `eventLimit`), when it stopped
   * before the end of the log: the log holds at least that many workflow
   * events, and more after the returned cursor.
   */
  stoppedAtEventLimit?: number;
}

/**
 * Extend a loaded log with a page that continues it — a listed page, or the
 * inline delta a write handed back — and move its read position with it.
 *
 * The cursor is only advanced when the page carries one, so a source with no
 * position of its own (a skipped-slot report) cannot walk the read position
 * past events it did not carry. Appending does not re-sort; see
 * {@link appendUniqueEvents} for why receipt order is the order to keep.
 */
export function appendEventLog(
  log: LoadedEventLog,
  appended: { events: readonly Event[]; cursor?: string | null }
): void {
  appendUniqueEvents(log.events, appended.events);
  log.cursor = appended.cursor ?? log.cursor;
}

/**
 * Whether a replay refuses to run over a log with a hole in it (see
 * {@link findEventSlotGap}). Always `true`: the `WORKFLOW_SLOT_GAP_CHECK`
 * opt-out is no longer read.
 *
 * @deprecated No longer read by the runtime; always returns `true`.
 */
export function isSlotGapCheckEnabled(): boolean {
  return true;
}

/*
 * Merging into a log a replay is midway through reading.
 *
 * Three paths add events to a loaded log after the replay has started: a
 * bump-and-report write hands back the slots it skipped ({@link
 * mergeReportedEvents}), an inline delta extends the tail (`absorbCreateDelta`
 * in `runtime.ts`), and a listed page appends ({@link appendUniqueEvents}).
 * They look alarming (the replay is reading an array while something else
 * writes to it) and they are safe for one reason worth stating plainly, since
 * every correctness argument in this file leans on it.
 *
 * **An event in the log is a fact, and a longer log cannot retract one.** The
 * log is append-only and positions are never reused, so a replay that produced
 * event E from the prefix it had loaded has made E true for every replay that
 * follows. A later replay reading a fuller log does not get to decide E should
 * not be there; it consumes E and reconciles to it, which is what the events
 * consumer does when it walks a log holding writes from a replay that raced it.
 *
 * Merging is therefore monotone: it can only add facts this replay has yet to
 * reconcile to, never remove one it already has. That is why absorbing is
 * always optional and never wrong to decline (an unabsorbed event is one the
 * next read returns), and why the guards below can afford to be strict.
 */

/**
 * Merge the events a bump-and-report write handed back into the log it was
 * derived from, and answer how many of them were new.
 *
 * Unlike {@link appendUniqueEvents}, this re-sorts. The reported events occupy
 * slots *below* the write that reported them, so appending them would put them
 * after events they precede. Sorting by id restores the World's canonical order
 * rather than guessing at it: a slot id is that order, written down.
 */
export function mergeReportedEvents(
  target: Event[],
  events: readonly Event[]
): number {
  const before = target.length;
  appendUniqueEvents(target, events);
  const added = target.length - before;
  if (added > 0) {
    target.sort((a, b) =>
      a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
    );
  }
  return added;
}

/** What {@link absorbSkippedSlotReport} did with a write's report. */
export interface SkippedSlotReport {
  /** How many of the reported events were new to the log. Zero if dropped. */
  added: number;
  /** How many events the report offered, whether or not they were taken. */
  offered: number;
  /** The report was truncated, so it was dropped whole instead of merged. */
  truncated: boolean;
}

/**
 * Apply a write's skipped-slot report to the log it was derived from, deciding
 * whether the report may be taken at all.
 *
 * Every replay-context write can come back carrying the events on the slots it
 * skipped over, and every caller wants the same thing from them: fold them in
 * so the writes that follow name a position above them, and so the replay
 * resuming from this log sees them without a reload.
 *
 * The one policy is that a **truncated report is dropped whole**. It covers a
 * span of positions but carries only some of the events on them, so merging it
 * would raise the log's highest position past a position whose event is
 * missing. Later writes read that maximum to say what they have seen, so each
 * would claim a position it never saw, and the World only reports the span a
 * write skips: it would never send the missing one. Dropping costs one more
 * round of the same events on the next write and keeps the log a prefix of the
 * truth, which the note above {@link mergeReportedEvents} explains is always an
 * available answer.
 *
 * Callers that log do so from the returned counts; the decision is not theirs
 * to re-derive.
 */
export function absorbSkippedSlotReport(
  target: Event[],
  result: { events?: readonly Event[]; hasMore?: boolean }
): SkippedSlotReport {
  const offered = result.events?.length ?? 0;
  if (offered === 0) {
    return { added: 0, offered: 0, truncated: false };
  }
  if (result.hasMore === true) {
    return { added: 0, offered, truncated: true };
  }
  return {
    added: mergeReportedEvents(target, result.events ?? []),
    offered,
    truncated: false,
  };
}

/**
 * The highest slot the loaded log occupies, or `undefined` for an empty log.
 *
 * The maximum, not the count, and the two are not interchangeable even though
 * a healthy log makes them equal. A World hands a position to the insert that
 * occupies it, so a write that never lands leaves no hole behind and the log
 * stays dense. What the count cannot survive is a *partial* read: a log
 * assembled from a truncated report, or read while a concurrent write is
 * committing, holds fewer events than its highest position. Counting those
 * would make the next write claim to have seen less than it has, so the World
 * would report the same events back to it on every attempt.
 *
 * A hole below the maximum is therefore a property of the read, not of the log,
 * which is what lets {@link settleEventSlotGap} re-read instead of giving up.
 *
 * @throws if any event id carries no slot. Every World the runtime replays
 * against numbers events by slot, so an id that does not is a broken log rather
 * than an older one, and a maximum derived by skipping it would understate the
 * log to every write that reads it.
 */
export function maxEventSlot(events: readonly Event[]): number | undefined {
  let max: number | undefined;
  for (const event of events) {
    const slot = requireEventSlot(event.eventId);
    if (max === undefined || slot > max) {
      max = slot;
    }
  }
  return max;
}

/** A position the log skips over, described well enough to name in an error. */
export interface EventSlotGap {
  /** The lowest slot below the log's maximum that no event occupies. */
  firstMissingSlot: number;
  /** How many slots below the maximum no event occupies. */
  missingCount: number;
  /** The highest slot the log occupies. */
  maxSlot: number;
}

/**
 * The hole in a loaded log, or `undefined` when there is none to find.
 *
 * The World allocates every position, so a log that holds `n` events below slot
 * `n` is missing one. That matters before a replay
 * and nowhere else: the replay reads the log as the complete record of what has
 * happened, and an absent position is indistinguishable from an event that
 * never occurred. The branch it would have decided gets decided the other way,
 * and the run diverges quietly rather than failing.
 *
 * Order-independent, unlike the equivalent audit the World runs over a page it
 * just read. A loaded log is assembled from listed pages plus whatever a
 * bump-and-report write handed back, and while {@link mergeReportedEvents}
 * restores id order, a check that can fail a healthy run should not depend on
 * that having happened.
 *
 * The first slot is never counted. It belongs to `run_created`, which `start()`
 * posts concurrently with the queue send, so a log read in that window
 * legitimately begins at the second slot and fills in on its own. Every replay
 * that races a run's own start would otherwise report a hole.
 *
 * Returns `undefined` for an empty log, which has no density to check.
 *
 * @throws if any event id carries no slot, for the reason {@link maxEventSlot}
 * gives.
 */
export function findEventSlotGap(
  events: readonly Event[]
): EventSlotGap | undefined {
  const occupied = new Set<number>();
  let maxSlot = 0;
  for (const event of events) {
    const slot = requireEventSlot(event.eventId);
    occupied.add(slot);
    if (slot > maxSlot) {
      maxSlot = slot;
    }
  }
  if (maxSlot === 0) {
    return undefined;
  }
  const floor = occupied.has(FIRST_EVENT_SLOT)
    ? FIRST_EVENT_SLOT
    : FIRST_EVENT_SLOT + 1;
  // Every slot is at or above `floor` by construction, so the log is dense
  // exactly when it holds one event per position in `[floor, maxSlot]`. The
  // scan below only runs once that has already answered no.
  if (occupied.size === maxSlot - floor + 1) {
    return undefined;
  }
  let firstMissingSlot: number | undefined;
  let missingCount = 0;
  for (let slot = floor; slot <= maxSlot; slot++) {
    if (!occupied.has(slot)) {
      firstMissingSlot ??= slot;
      missingCount++;
    }
  }
  if (firstMissingSlot === undefined) {
    return undefined;
  }
  return { firstMissingSlot, missingCount, maxSlot };
}

/**
 * How many times a detected hole is re-read before the log is taken at its
 * word, and the backoff before each re-read (doubling per attempt).
 *
 * A hole can be transient. The World allocates a slot inside the insert that
 * occupies it, so two concurrent writers can collide, one retry past the other,
 * and the higher slot commit first, leaving a window in which the lower one is
 * genuinely absent from a strongly-consistent read and fills in a moment later.
 * The window is one commit wide, so a short backoff clears it; anything that
 * survives all three re-reads is a position no write will ever occupy.
 */
export const SLOT_GAP_RECHECK_ATTEMPTS = 3;
export const SLOT_GAP_RECHECK_BASE_DELAY_MS = 25;

/**
 * Re-read a log that looks holey until the hole fills in or the re-reads run
 * out, and return the settled log alongside the hole that survived.
 *
 * Reads are strongly consistent, so a hole is not an artifact of *when* the log
 * was read, but it can be an artifact of a write that had not committed yet
 * (see {@link SLOT_GAP_RECHECK_ATTEMPTS}). Distinguishing the two costs a
 * re-read, which is only ever paid by a replay that already found a hole.
 *
 * The reload is full rather than incremental: the missing position is below the
 * log's maximum, so a cursor-anchored read starts past it and can never see it
 * arrive. Each re-read keeps every event the caller already held: the
 * orchestrator's log holds its own writes from their responses, and with
 * run-ahead an outcome the workflow consumed before its write committed. A
 * re-read can come back without one of those, and replacing the log with it
 * would leave a position this delivery already took in nobody's view.
 */
export async function settleEventSlotGap(
  runId: string,
  loaded: LoadedEventLog,
  options?: { specVersion?: number }
): Promise<{ log: LoadedEventLog; gap: EventSlotGap | undefined }> {
  let log = loaded;
  let gap = findEventSlotGap(log.events);
  for (
    let attempt = 0;
    gap !== undefined && attempt < SLOT_GAP_RECHECK_ATTEMPTS;
    attempt++
  ) {
    await new Promise((resolve) =>
      setTimeout(resolve, SLOT_GAP_RECHECK_BASE_DELAY_MS * 2 ** attempt)
    );
    log = await loadWorkflowRunEvents(runId, undefined, options);
    mergeReportedEvents(log.events, loaded.events);
    gap = findEventSlotGap(log.events);
  }
  return { log, gap };
}

/**
 * How much of its run's log a replay-context event creation had loaded when it
 * decided to write, as the highest slot that log occupies.
 *
 * One integer says it because the World keeps its positions dense: a writer
 * that names slot N is claiming to hold every event from 1 to N and nothing
 * above. The World answers by numbering the write above whatever the log has
 * actually reached and handing back the events on the slots in between: the
 * ones this writer decided without.
 *
 * Density is the World's invariant, not a claim about this particular read. A
 * reader that is short of a position it holds no event for names a lower N,
 * which understates what it has seen and only costs it a wider report. Naming
 * a position it cannot account for is the direction that is unsafe, which is
 * why {@link slotSnapshotParams} takes the maximum rather than the count.
 *
 * Its own object rather than a bare number so a call site cannot half-send it,
 * and so the empty case spreads to nothing.
 */
export interface SlotSnapshotParams {
  eventCount?: number;
}

/**
 * Build the slot snapshot to attach to a replay-context event creation.
 *
 * Empty for an empty log, which is the state a `run_created` write is issued
 * from: there is no position held yet to name.
 *
 * ## Who names a position
 *
 * A World can hand events back on a write's success response through two
 * params (`CreateEventParams` in `@workflow/world`): `eventCount`, which is
 * answered with the events on the positions the write skipped over (the
 * skipped-slot report), and `sinceCursor`, which is answered with everything
 * after that cursor (the inline delta). Both exist to save the writer a
 * reload. So the rule for which writes send them is not about the event type;
 * it is about whether **the process that writes holds a loaded log it will
 * keep deciding from**, its own next writes or the replay it resumes. A writer
 * with no log has nothing to merge a page into, and whoever decides next is a
 * fresh replay that loads the log anyway.
 *
 * Three gates, all of which must pass for a page to come back:
 *
 * 1. The writer names a position. Only the replay loop's `createEvent` seam
 *    (runtime.ts) and the suspension handler's `createGuarded` do; the QuickJS
 *    engine's `createEvent` (quickjs-entrypoint.ts) follows the same rule. Raw
 *    `world.events.create` calls send nothing.
 * 2. The World reads a page for that event type. A World may decline for types
 *    whose writer never holds a log (step executor writes, run-terminal
 *    writes), whatever the client sent.
 * 3. There is something to hand back: the report only when the write landed
 *    more than one position above `eventCount`; the delta always.
 *
 * | Event | Writer | Sends | Why |
 * |---|---|---|---|
 * | `run_created` | `start()` | nothing | no log exists yet |
 * | `run_started` | replay loop, first write of a delivery | `eventCount` when a log is loaded; no cursor, the `run_started` preload owns the response fields | the preload already returns the full log |
 * | `step_created`, `wait_created`, `hook_disposed`, `attr_set` | suspension handler (`createGuarded`) | `eventCount` | the handler keeps writing from, and resumes replay from, this log |
 * | `step_created` | queue-consumer re-ensure (raw) | nothing | runs from a queue message, no log |
 * | `hook_created` | suspension handler (node), `dispatchPendingOps` (QuickJS) | `eventCount` + `sinceCursor` (only when the suspension creates exactly one hook); independent concurrent node registrations in a hooks-only suspension defer both | a lone create returns a delta; concurrent registrations reconcile committed responses together, reloading when they do not prove a consecutive suffix |
 * | `hook_received` | replay loop lazy resume; handler in-suspension resume | `eventCount` (preload owns the cursor fields) | both replay from the log right after |
 * | `hook_received` | webhook / `resumeHook` (raw) | nothing | out-of-band, enqueues a delivery that loads the log |
 * | `wait_completed` | replay loop timer path | `eventCount` | the loop keeps replaying from the log |
 * | `wait_completed` | `runs.*` out-of-band (raw) | nothing | no log |
 * | `step_started`, `step_retrying` | step executor | nothing | no log; the next decision is a replay that reloads or receives the delta below |
 * | `step_completed`, `step_failed` | step executor | `sinceCursor` only, outside turbo, single inline step | this is where the inline execution loop gets its log back; in turbo or from a queued delivery a fresh replay loads it anyway |
 * | `step_failed` | suspension handler, unserializable input | `eventCount` | the handler holds a log; rare, and follows a `step_created` that drew the page |
 * | `attr_set` | `setAttributes()` API (raw) | nothing | out-of-band |
 * | `run_completed`, `run_failed`, `run_cancelled` | replay loop, replay budget, `runs.cancel` | `eventCount` where the node loop's seam stamps it (the QuickJS engine sends nothing); never `sinceCursor` (`deltaRequestCursor` excludes terminal types) | terminal: nothing replays the log afterwards, so a World reads no page for them |
 *
 * Batched writes (`events.createBatch`) are outside all of this: a batch carries
 * no per-event position and gets no page. The user-facing version of this table
 * is in `docs/content/docs/v5/how-it-works/event-sourcing.mdx`; keep the two in
 * step.
 *
 * The maximum rather than the length, for the reason {@link maxEventSlot}
 * gives: a partially-read log holds fewer events than its highest position, and
 * counting those would make the write claim to have seen less than it has, so
 * the World would report the same events back on every attempt.
 */
export function slotSnapshotParams(
  events: readonly Event[]
): SlotSnapshotParams {
  const eventCount = maxEventSlot(events);
  return eventCount === undefined ? {} : { eventCount };
}

/**
 * The events a rejecting World attached to a `PreconditionFailedError`, when it
 * returned the ones the client's snapshot was missing inline.
 *
 * Returns `null` for anything else: no details, a World that did not implement
 * this, or a payload that does not narrow cleanly. Callers fall back to
 * reloading the event log, which is always correct; this is untrusted-shaped
 * data on a failure path, so nothing here is repaired.
 *
 * `runId` is the caller's run. Every event must belong to it: the delta is
 * merged straight into the replay's log, and one foreign event there is a
 * corrupt log rather than a corrected one: the replay would consume a
 * correlation id for an event that does not exist on this run.
 */
export function preconditionEventDelta(
  error: unknown,
  runId: string
): { events: Event[]; cursor: string | null } | null {
  if (!PreconditionFailedError.is(error)) {
    return null;
  }
  const details = error.details;
  if (typeof details !== 'object' || details === null) {
    return null;
  }
  const { events, cursor } = details as { events?: unknown; cursor?: unknown };
  if (!Array.isArray(events) || events.length === 0) {
    return null;
  }
  for (const event of events) {
    if (
      typeof event !== 'object' ||
      event === null ||
      typeof (event as { eventId?: unknown }).eventId !== 'string' ||
      (event as { runId?: unknown }).runId !== runId
    ) {
      return null;
    }
  }
  return {
    events: events as Event[],
    cursor: typeof cursor === 'string' ? cursor : null,
  };
}

/** Creates one event on a bound run, carrying replay-recovery telemetry. */
export type EventCreator = (
  data: CreateEventRequest,
  params?: CreateEventParams
) => Promise<EventResult>;

/**
 * CORS headers for health check responses.
 * Allows the observability UI to check endpoint health from a different origin.
 */
const HEALTH_CHECK_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS, GET, HEAD',
  'Access-Control-Allow-Headers': 'Content-Type',
};

/**
 * Wraps a request/response handler and adds a health check "mode"
 * based on the presence of a `__health` query parameter.
 */
export function withHealthCheck(
  handler: (req: Request) => Promise<Response>,
  worldSpecVersion?: number
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const url = new URL(req.url);
    const isHealthCheck = url.searchParams.has('__health');
    if (isHealthCheck) {
      // Handle CORS preflight for health check
      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: HEALTH_CHECK_CORS_HEADERS,
        });
      }
      return new Response(
        JSON.stringify({
          healthy: true,
          endpoint: url.pathname,
          specVersion: worldSpecVersion ?? SPEC_VERSION_CURRENT,
          workflowCoreVersion,
          nodeVersion: getCurrentNodeVersion(),
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ...HEALTH_CHECK_CORS_HEADERS,
          },
        }
      );
    }
    return await handler(req);
  };
}

/**
 * The lineage root of a loaded run: its `$rootRunId` attribute, or its own id
 * when it is itself a root.
 */
export function rootRunIdFrom(
  attributes: Record<string, string> | undefined,
  runId: string
): string {
  return attributes?.[ROOT_RUN_ID_ATTRIBUTE] ?? runId;
}

/**
 * The immutable run identity a step-execution message carries so its consumer
 * can start the step without a blocking `runs.get` — see
 * `RunDispatchContextSchema` in @workflow/world. Built at dispatch time from
 * the run row the producer already holds.
 */
export function runDispatchContext(
  run: Pick<
    WorkflowRun,
    'runId' | 'deploymentId' | 'specVersion' | 'startedAt' | 'attributes'
  >
): RunDispatchContext {
  return {
    deploymentId: run.deploymentId,
    specVersion: run.specVersion ?? SPEC_VERSION_LEGACY,
    ...(run.startedAt ? { startedAt: +run.startedAt } : {}),
    rootRunId: rootRunIdFrom(run.attributes, run.runId),
  };
}

/** FNV-1a 32-bit hash of a string, as 8 hex chars. Tiny, deterministic, and
 *  dependency-free. Used only to scope idempotency keys, not for security. */
function fnv1a32Hex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Idempotency key for a step's background-dispatch queue message, scoped to
 * the step's IDENTITY, correlation id plus (hashed) step name, rather than
 * the bare correlation id.
 *
 * The scoping matters when a step message is still in flight for a
 * correlation id that a corrected replay re-derives for a DIFFERENT step.
 * Under a bare-correlationId key the corrected replay's dispatch would
 * silently dedupe against the stale in-flight message,
 * which then resolves `skipped` against the re-created entity (the server's
 * stepName fence rejects its bare start), and the legitimate step would
 * never be executed. Scoping by step name keeps every dedup property that
 * matters (crash recovery re-dispatch, concurrent handlers, the delayed
 * retry sharing the suspension re-dispatch's key: all name the same step)
 * while letting the corrected schedule's dispatch through.
 *
 * Every producer of a step-dispatch (or step-retry) message must use this
 * key. Cross-version mixing is not a concern: queue messages are pinned to
 * the deployment that produced them, so one run never sees two key schemes.
 */
export function stepDispatchIdempotencyKey(
  correlationId: string,
  stepName: string
): string {
  return `${correlationId}:${fnv1a32Hex(stepName)}`;
}

// A registered symbol, so a mark set by one bundled copy of this module is
// read by every other copy in the process.
const QUEUE_SEND_FAILURE = Symbol.for('workflow.core.queueSendFailure');

/**
 * Whether `err` came from a failed queue publish ({@link queueMessage} or
 * {@link queueMessages}). Queue errors are not `WorkflowWorldError`s, so the
 * orchestrator would otherwise read them as a failure of the run. A failed
 * publish fails the delivery instead: the queue redelivers it, and the
 * redelivery publishes again.
 */
export function isQueueSendFailure(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { [QUEUE_SEND_FAILURE]?: true })[QUEUE_SEND_FAILURE] === true
  );
}

function markQueueSendFailure(err: unknown): never {
  if (typeof err === 'object' && err !== null) {
    try {
      Object.defineProperty(err, QUEUE_SEND_FAILURE, { value: true });
    } catch {
      // A frozen error stays unmarked and fails the run as before.
    }
  }
  throw err;
}

/**
 * Queues a message to the specified queue with tracing.
 */
export async function queueMessage(
  world: World,
  ...args: Parameters<typeof world.queue>
) {
  const [queueName, message, opts] = args;
  await queueMessageTraced(world, queueName, [
    queueName,
    withRunSpecVersion(message, opts?.specVersion),
    opts,
  ]).catch(markQueueSendFailure);
}

async function queueMessageTraced(
  world: World,
  queueName: string,
  args: Parameters<World['queue']>
) {
  await trace(
    'queue.publish',
    {
      // Standard OTEL messaging conventions
      attributes: {
        ...Attribute.MessagingSystem('vercel-queue'),
        ...Attribute.MessagingDestinationName(queueName),
        ...Attribute.MessagingOperationType('publish'),
        // Peer service for Datadog service maps
        ...Attribute.PeerService('vercel-queue'),
        ...Attribute.RpcSystem('vercel-queue'),
        ...Attribute.RpcService('vqs'),
        ...Attribute.RpcMethod('publish'),
      },
      kind: await getSpanKind('PRODUCER'),
    },
    async (span) => {
      const { messageId } = await world.queue(...args);
      if (messageId) {
        span?.setAttributes(Attribute.MessagingMessageId(messageId));
      }
    }
  );
}

/**
 * Publishes several messages to one logical queue, using the World's batch
 * send when it has one and falling back to concurrent single sends when it
 * does not.
 *
 * Rejects if ANY message failed to publish, because every caller so far wants
 * all-or-nothing: the recovery is to fail the delivery and let redelivery
 * republish the whole set, deduped by the per-message `idempotencyKey`. That
 * means a partial batch can leave some messages already out — which is
 * exactly why the keys are required rather than advisory.
 */
export async function queueMessages(
  world: World,
  queueName: Parameters<typeof world.queue>[0],
  messages: readonly {
    message: Parameters<typeof world.queue>[1];
    opts?: Parameters<typeof world.queue>[2];
  }[]
): Promise<void> {
  if (messages.length === 0) return;
  await queueMessagesTraced(
    world,
    queueName,
    messages.map((entry) => ({
      ...entry,
      message: withRunSpecVersion(entry.message, entry.opts?.specVersion),
    }))
  ).catch(markQueueSendFailure);
}

async function queueMessagesTraced(
  world: World,
  queueName: Parameters<World['queue']>[0],
  messages: Parameters<typeof queueMessages>[2]
): Promise<void> {
  const batch = world.queueBatch?.bind(world);
  if (!batch) {
    await Promise.all(
      messages.map((entry) =>
        queueMessage(world, queueName, entry.message, entry.opts)
      )
    );
    return;
  }
  await trace(
    'queue.publish',
    {
      attributes: {
        ...Attribute.MessagingSystem('vercel-queue'),
        ...Attribute.MessagingDestinationName(queueName),
        ...Attribute.MessagingOperationType('publish'),
        ...Attribute.MessagingBatchMessageCount(messages.length),
        ...Attribute.PeerService('vercel-queue'),
        ...Attribute.RpcSystem('vercel-queue'),
        ...Attribute.RpcService('vqs'),
        ...Attribute.RpcMethod('publishBatch'),
      },
      kind: await getSpanKind('PRODUCER'),
    },
    async () => {
      const results = await batch(queueName, messages);
      // A World that answers with the wrong number of results has told us
      // nothing about the messages it left out. Treated as a failure of the
      // whole batch rather than read as success for the entries that ARE
      // present: republishing under the same idempotency keys is safe,
      // silently never dispatching a step is not (the run makes no progress
      // and nothing surfaces an error).
      if (results.length !== messages.length) {
        throw Object.assign(
          new Error(
            `Queue batch for ${queueName} returned ${results.length} ` +
              `result(s) for ${messages.length} message(s)`
          ),
          { retryable: true }
        );
      }
      const failures = results.filter((result) => result.error !== undefined);
      if (failures.length === 0) return;
      const retryable = failures.some(
        (failure) => failure.error !== undefined && failure.retryable
      );
      const error = new Error(
        `Failed to publish ${failures.length} of ${messages.length} queue ` +
          `message(s) to ${queueName}: ${failures[0]?.error}`
      );
      // Carried on the error so a caller CAN tell a transient partial batch
      // from a permanent rejection. Nothing reads it yet: today every caller
      // rejects the delivery either way, so a permanently rejected entry
      // still costs the full redelivery budget. Left in place because the
      // information is only available here, and a fast-fail on
      // `retryable: false` needs it.
      Object.assign(error, { retryable });
      throw error;
    }
  );
}

/**
 * Calculates the queue overhead time in milliseconds for a given message.
 */
export function getQueueOverhead(message: { requestedAt?: Date }) {
  if (!message.requestedAt) return;
  try {
    return Attribute.QueueOverheadMs(
      Date.now() - message.requestedAt.getTime()
    );
  } catch {
    return;
  }
}

/**
 * Resolve the run's full payload-encryption capability. This includes the
 * symmetric key and X25519 keypair needed to open cross-run sealed payloads.
 * Missing world support or key material resolves to `undefined`; lookup and
 * derivation failures propagate rather than silently falling back to plaintext.
 */
export async function resolveRunEncryptionKey(
  world: World,
  runOrId: WorkflowRun | string,
  context?: Record<string, unknown>
): Promise<RunPayloadKeys | undefined> {
  const rawKey =
    typeof runOrId === 'string'
      ? await world.getEncryptionKeyForRun?.(runOrId, context)
      : await world.getEncryptionKeyForRun?.(runOrId);
  return rawKey ? await deriveRunPayloadKeys(rawKey) : undefined;
}

/**
 * Return a lazy, memoized accessor around {@link resolveRunEncryptionKey}.
 * Concurrent callers share the same promise, including its rejection.
 */
export function memoizeEncryptionKey(
  world: World,
  runOrId: WorkflowRun | string
): () => Promise<RunPayloadKeys | undefined> {
  let cached: Promise<RunPayloadKeys | undefined> | undefined;
  return () => {
    if (!cached) {
      cached = resolveRunEncryptionKey(world, runOrId);
    }
    return cached;
  };
}
