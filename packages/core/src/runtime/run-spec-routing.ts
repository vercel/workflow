import { WorkflowRunNotFoundError } from '@workflow/errors';
import {
  SPEC_VERSION_LEGACY,
  type WorkflowInvokePayload,
  type WorkflowRun,
} from '@workflow/world';
import { trace } from '../telemetry.js';
import { getWorld } from './world.js';

/** The spec version of a message's run, and the run when it had to be read. */
export interface RunSpec {
  specVersion: number;
  /** The run (`resolveData: 'none'`), when routing read it. */
  run?: WorkflowRun;
}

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
 *    `SPEC_VERSION_LEGACY`. A run that cannot be found takes the World's own
 *    version, and the orchestrator then handles the missing run as it would
 *    any other. The run read here is handed on, so the orchestrator does not
 *    read it again.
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
  try {
    const run = (await trace('workflow.route.resolve_spec', () =>
      world.runs.get(message.runId, { resolveData: 'none' })
    )) as WorkflowRun | undefined;
    if (!run) return { specVersion: world.specVersion };
    return { specVersion: run.specVersion ?? SPEC_VERSION_LEGACY, run };
  } catch (error) {
    if (WorkflowRunNotFoundError.is(error)) {
      return { specVersion: world.specVersion };
    }
    throw error;
  }
}

/** A wake whose work is already durable, so a coalesced replay can cover it. */
export function isPlainWake(message: WorkflowInvokePayload): boolean {
  return Object.keys(message).every(
    (key) =>
      key === 'runId' ||
      key === 'runSpecVersion' ||
      key === 'traceCarrier' ||
      key === 'requestedAt' ||
      key === 'hookResumeTiming' ||
      key === 'wakeEventId'
  );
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
