import { FatalError } from '@workflow/errors';
import { runtimeLogger } from '../logger.js';
import { getWorldLazy } from '../runtime/get-world-lazy.js';
import type { PayloadKey } from './encryption.js';
import { decodeFormatPrefix, peekFormatPrefix } from './format.js';
import { getCommonRevivers } from './reducers/common.js';
import {
  STATE_REF_REDUCER,
  StateContext,
  stateSourceId,
  WorkflowStateMissingError,
} from './state-refs.js';

const MAX_PAGES = 1000;
const MAX_BYTES = 256 * 1024 * 1024;

/**
 * Reading the run's log to rebuild frozen state failed for a reason that
 * may pass (the World could not be reached, for example). The step executors
 * rethrow it so the delivery is retried, instead of recording the user's step
 * as failed and spending one of its retries.
 */
export class WorkflowStateRecoveryError extends Error {
  override name = 'WorkflowStateRecoveryError';

  static is(value: unknown): value is WorkflowStateRecoveryError {
    return (
      value instanceof Error && value.name === 'WorkflowStateRecoveryError'
    );
  }
}

/** Recovery can never succeed for this log: retrying the step would fail the same way. */
function fatal(message: string): FatalError {
  return new FatalError(
    `Cannot rebuild the frozen state in this step's input: ${message}`
  );
}

/** Reads from the World; any failure is one recovery may get past next time. */
async function read<T>(what: string, fetch: () => Promise<T>): Promise<T> {
  try {
    return await fetch();
  } catch (cause) {
    throw Object.assign(
      new WorkflowStateRecoveryError(
        `Could not read the run's ${what} to rebuild frozen state: ${
          cause instanceof Error ? cause.message : String(cause)
        }`
      ),
      { cause }
    );
  }
}

/**
 * Rebuilds the frozen state versions a step input refers to when the step
 * runs without the replay that produced them (for example a retry in a new
 * invocation). Reads the run input, hook payloads and step outputs, and runs
 * no workflow code. Called only when the input refers to records a fresh
 * context lacks.
 *
 * Step inputs are read only when the input still lacks records without them:
 * it then refers to a frozen value where it was passed to an earlier step
 * (see `inputVersionId`). Most runs never need them, and they are most of a
 * log's bytes.
 */
export async function recoverStateContext(
  runId: string,
  key: PayloadKey | undefined,
  data: unknown
): Promise<StateContext | undefined> {
  if (!(data instanceof Uint8Array) || peekFormatPrefix(data) !== 'devl')
    return undefined;
  const startedAt = Date.now();
  const stats = { fetches: 0, bytes: 0 };
  const world = await getWorldLazy();
  const run = await read('input', () =>
    world.runs.get(runId, { resolveData: 'all' })
  );
  const pass = (withStepInputs: boolean) =>
    readStateContext(world, runId, run.input, key, withStepInputs, stats);
  // Without step inputs first. A step output may itself refer to a step
  // argument, and then this pass cannot read it.
  let context: StateContext | undefined;
  try {
    context = await pass(false);
  } catch (error) {
    if (!(error instanceof WorkflowStateMissingError)) throw error;
  }
  const recovered =
    context === undefined ||
    context.needsRecovery(decodeFormatPrefix(data).payload)
      ? await pass(true)
      : context;
  recovered.stats.recoveryFetches = stats.fetches;
  recovered.stats.recoveryBytes = stats.bytes;
  recovered.stats.recoveryMs = Date.now() - startedAt;
  runtimeLogger.debug('Rebuilt frozen state from the run log', {
    workflowRunId: runId,
    pages: stats.fetches,
    bytes: stats.bytes,
    durationMs: recovered.stats.recoveryMs,
    stepInputs: recovered !== context,
  });
  return recovered;
}

/**
 * One pass over the run's log, with or without its step inputs. The size
 * limit is on what one pass reads: the second reads the first's payloads
 * again. `stats` counts both.
 */
async function readStateContext(
  world: Awaited<ReturnType<typeof getWorldLazy>>,
  runId: string,
  runInput: unknown,
  key: PayloadKey | undefined,
  withStepInputs: boolean,
  stats: { fetches: number; bytes: number }
): Promise<StateContext> {
  const context = new StateContext();
  let passBytes = 0;
  // This context sees hook payloads replay may never deliver; see
  // `writesSourceRefs`.
  context.writesSourceRefs = false;
  const { prepareReplayPayload } = await import('../serialization.js');
  const ingest = async (value: unknown, source?: string, stepInput = false) => {
    if (value === undefined) return;
    const prepared = (await prepareReplayPayload(value, key)).data;
    if (
      !(prepared instanceof Uint8Array) ||
      peekFormatPrefix(prepared) !== 'devl'
    )
      return;
    const payload = decodeFormatPrefix(prepared).payload;
    // Only payloads recovery reads count: hook payloads and the run input
    // for their strings, and step payloads that hold state records.
    if (
      source === undefined &&
      !new TextDecoder().decode(payload).includes(STATE_REF_REDUCER)
    )
      return;
    stats.bytes += prepared.byteLength;
    passBytes += prepared.byteLength;
    if (passBytes > MAX_BYTES)
      throw fatal('the run log is larger than the 256 MiB recovery limit');
    context.ingest(
      payload,
      getCommonRevivers(globalThis) as Record<string, (v: unknown) => unknown>,
      source,
      stepInput
    );
  };
  await ingest(runInput, stateSourceId('run-input'));
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const events = await read('events', () =>
      world.events.list({
        runId,
        resolveData: withStepInputs ? 'all' : 'skip-step-inputs',
        pagination: { cursor, sortOrder: 'asc', limit: 1000 },
      })
    );
    stats.fetches++;
    // Versions build on earlier ones, so ingest in log order.
    for (const event of events.data) {
      if (event.eventType === 'hook_received')
        await ingest(event.eventData?.payload, stateSourceId(event));
      else if (event.eventType === 'step_completed')
        await ingest(event.eventData?.result);
      else if (
        withStepInputs &&
        (event.eventType === 'step_created' ||
          event.eventType === 'step_started')
      )
        await ingest(event.eventData?.input, undefined, true);
    }
    if (!events.hasMore) return context;
    if (!events.cursor || seen.has(events.cursor))
      throw new WorkflowStateRecoveryError(
        'The run log cursor did not advance while rebuilding frozen state'
      );
    seen.add(events.cursor);
    cursor = events.cursor;
  }
  throw fatal('the run log has more than 1000 pages');
}
