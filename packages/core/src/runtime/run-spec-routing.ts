import { WorkflowRunNotFoundError } from '@workflow/errors';
import {
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowInvokePayload,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { isRetryableWorldError } from '../classify-error.js';
import { trace } from '../telemetry.js';
import { getWorld } from './world.js';

/** The spec version of a message's run, and the run when it had to be read. */
export type RunSpec = { specVersion: number } & (
  | { run?: WorkflowRun; requeueOn?: never }
  | { run: WorkflowRun; requeueOn: World }
);

/**
 * The spec version of the run `message` belongs to, which picks the
 * orchestrator that handles it. In order:
 *
 * 1. `runInput.specVersion` (a run's first delivery, from `start()`) or
 *    `runContext.specVersion` (a step message), which the run's creator or
 *    its orchestrator wrote from the run itself.
 * 2. The `runSpecVersion` hint, which every other producer in this runtime
 *    stamps on the orchestrator messages it sends, from the run row or from
 *    the delivery that sends them.
 * 3. `runs.get`, for a message that carries neither. That covers a producer
 *    that does not know the run's version (`resumeHook()` on a hook that
 *    records none), a World's own message for a run that records none, and
 *    producers that predate the fields. A run without a stored version is
 *    `SPEC_VERSION_LEGACY`. A missing run falls back to the World's version,
 *    except for an unkeyed wake that must retry the lookup before replay.
 *    The orchestrator reuses the run read here.
 *
 * A wrong hint routes the message to the other orchestrator, which finds the
 * run's own version on the row it loads and hands the message on (see
 * `handOffToRunOrchestrator`).
 *
 * An older producer can wake a spec 9 run without a stamp. The entrypoint
 * uses the run read here to put a plain wake back on the serialized queue
 * before replay. A stamped delivery never takes that extra hop.
 */
export async function resolveRunSpec(
  message: WorkflowInvokePayload
): Promise<RunSpec> {
  const stamped =
    message.runInput?.specVersion ??
    message.runContext?.specVersion ??
    message.runSpecVersion;
  if (stamped !== undefined) return { specVersion: stamped };
  const world = await getWorld();
  const unkeyedWake = isUnkeyedWake(message, world);
  let run: WorkflowRun | undefined;
  try {
    run = (await trace('workflow.route.resolve_spec', () =>
      world.runs.get(message.runId, { resolveData: 'none' })
    )) as WorkflowRun | undefined;
  } catch (error) {
    if (!WorkflowRunNotFoundError.is(error) || unkeyedWake) throw error;
  }
  if (!run) {
    // A second read inside the orchestrator could find the run and start
    // replay on this unkeyed delivery. Retry routing instead.
    if (unkeyedWake) throw new WorkflowRunNotFoundError(message.runId);
    return { specVersion: world.specVersion };
  }
  const specVersion = run.specVersion ?? SPEC_VERSION_LEGACY;
  if (
    unkeyedWake &&
    specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR &&
    // Misrouted messages need the deployment guard's backoff and failure policy.
    (!world.capabilities?.deploymentAffinity ||
      (await world.getDeploymentId()) === run.deploymentId)
  ) {
    return { specVersion, run, requeueOn: world };
  }
  return { specVersion, run };
}

/**
 * Deliveries of an unkeyed wake that may find its run missing before the wake
 * is acknowledged. The retries cover a routing read that misses a run a later
 * read finds; a run still missing after them is not coming back, and the full
 * delivery cap would spend hours of redeliveries on it.
 */
export const UNKEYED_WAKE_MISSING_RUN_DELIVERIES = 5;

/**
 * Whether an unstamped message of a single-orchestrator run can be delivered
 * on `world` beside the delivery that holds the run. A World that serializes
 * a run's messages (`maxConcurrency`) does so from the payload stamp, so an
 * unstamped one is outside the run's serialization: world-vercel sends it
 * without the run's concurrency key, and world-local and world-postgres
 * deliver it as it is when their own read of the run failed. An invoke
 * executor already holds the run lease, and its bare wake must keep its
 * delivery count so a retry can recover unsent step messages.
 */
export function deliversUnstampedBesideHolder(world: World): boolean {
  return (
    Boolean(world.capabilities?.maxConcurrency) && !world.capabilities?.invoke
  );
}

/** A wake whose work is already durable, so a coalesced replay can cover it. */
export function isUnkeyedWake(
  message: WorkflowInvokePayload,
  world: World
): boolean {
  if (!deliversUnstampedBesideHolder(world)) return false;
  return Object.entries(message).every(
    ([key, value]) =>
      value === undefined ||
      key === 'runId' ||
      key === 'traceCarrier' ||
      key === 'requestedAt' ||
      key === 'hookResumeTiming' ||
      key === 'deploymentMismatchRetryCount' ||
      key === 'wakeEventId'
  );
}

const RETRYABLE_QUEUE_SEND_ERROR_NAMES = new Set([
  'TooManyRequestsError',
  'InternalServerError',
]);

const TRANSIENT_QUEUE_SEND_CODES = new Set([
  'UND_ERR_INFO',
  'UND_ERR_REQ_RETRY',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'WORKFLOW_QUEUE_REQUEST_DEADLINE',
]);

function hasTransientTransportCode(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && depth < 6; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_QUEUE_SEND_CODES.has(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether a failed unkeyed-wake queue forward is a transient infrastructure
 * error worth retrying past the delivery cap. Keeps deployment-unavailable,
 * config, auth, validation, and unclassified send errors bounded.
 */
export function isRetryableWakeForwardError(
  error: unknown,
  world: Pick<World, 'isDeploymentUnavailableError'>
): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (world.isDeploymentUnavailableError?.(error)) return false;
  const name = (error as { name?: unknown }).name;
  if (
    name === 'ConsumerDiscoveryError' ||
    name === 'ConsumerRegistryNotConfiguredError'
  ) {
    return false;
  }
  if (typeof name === 'string' && RETRYABLE_QUEUE_SEND_ERROR_NAMES.has(name)) {
    return true;
  }
  if (isRetryableWorldError(error)) return true;
  const status =
    (error as { status?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number') {
    return status >= 500 || status === 408 || status === 429;
  }
  return hasTransientTransportCode(error);
}

/**
 * `payload` with `specVersion` as its routing hint (`runSpecVersion`), for an
 * orchestrator message whose producer passed the run's version as a queue
 * option. Unchanged when no version was passed, when it is not a run's
 * message, or when it already carries the hint.
 */
export function withRunSpecVersion<T>(payload: T, specVersion?: number): T {
  if (specVersion === undefined) return payload;
  if (typeof payload !== 'object' || payload === null) return payload;
  const message = payload as Record<string, unknown>;
  if (typeof message.runId !== 'string' || 'runSpecVersion' in message) {
    return payload;
  }
  return { ...message, runSpecVersion: specVersion } as T;
}
