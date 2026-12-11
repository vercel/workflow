import { WorkflowRuntimeError } from '@workflow/errors';

import { envNumber } from '@workflow/world/env-config';
import {
  drainFlushableSnapshot,
  type FlushableStreamState,
} from '../flushable-stream.js';
import { runtimeLogger } from '../logger.js';

export const STEP_STREAM_DRAIN_TIMEOUT_MS = 30_000;

export function getStepStreamDrainTimeoutMs(): number {
  return envNumber(
    'WORKFLOW_STEP_STREAM_DRAIN_TIMEOUT_MS',
    STEP_STREAM_DRAIN_TIMEOUT_MS,
    { integer: true, min: 1 }
  );
}

export function isClientDisconnectError(error: unknown): boolean {
  const name = (error as { name?: unknown })?.name;
  return name === 'AbortError' || name === 'ResponseAborted';
}

/**
 * Makes a finished step's `getWritable()` writes durable before the step's
 * outcome is recorded.
 *
 * A stream whose writer the step released (or closed) is drained up to a
 * checkpoint behind every write it queued, including writes it did not
 * await; a timeout here fails the step.
 *
 * A stream whose writer the step still holds is drained up to the writes it
 * had completed when it returned. Writes made after the step returned (by
 * code it left running) are not waited for, and a timeout or a failed drain
 * is logged rather than failing the step. Without this wait those writes
 * could land after the step's result, and so after the World ends the run's
 * `getWritable()` streams, which it does once the run is over and no step
 * of it still runs (see `@workflow/world/run-streams`): the late chunks are
 * then dropped, or the stream is never ended at all when none of them had
 * landed yet.
 */
export async function settleStepStreams(
  states: FlushableStreamState[]
): Promise<void> {
  if (states.length === 0) return;

  const held: FlushableStreamState[] = [];
  const timeoutMs = getStepStreamDrainTimeoutMs();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  // The first failure, rethrown only once the held streams have drained: a
  // stream that fails must not let the step's outcome overtake the others'
  // pending writes.
  let failure: { error: unknown } | undefined;
  const fail = (error: unknown) => {
    if (!isClientDisconnectError(error)) failure ??= { error };
  };
  try {
    await Promise.race([
      Promise.allSettled(
        states.map(async (state) => {
          if (!state.settleReleasedWrites) return;
          // A disconnected client may abandon one response stream, but it
          // must not let that rejection bypass durability waits for other
          // streams written by the same step.
          const settled = await state.settleReleasedWrites().catch((error) => {
            if (!isClientDisconnectError(error)) throw error;
            return true;
          });
          if (
            !settled &&
            !state.streamEnded &&
            !state.doneResolved &&
            state.pipeError === undefined
          ) {
            held.push(state);
          }
        })
      ).then((results) => {
        for (const result of results) {
          if (result.status === 'rejected') fail(result.reason);
        }
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new WorkflowRuntimeError(
                `Timed out draining step stream writes after ${timeoutMs}ms`
              )
            ),
          timeoutMs
        );
      }),
    ]);
  } catch (error) {
    fail(error);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }

  await drainHeldStepStreams(held, timeoutMs);
  if (failure) throw failure.error;
}

async function drainHeldStepStreams(
  held: FlushableStreamState[],
  timeoutMs: number
): Promise<void> {
  if (held.length === 0) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const warn = (error: unknown) =>
    runtimeLogger.warn(
      "Failed to drain a held stream's writes before the step completed",
      { error: error instanceof Error ? error.message : String(error) }
    );
  try {
    await Promise.race([
      // Every held stream settles before the step does: one that fails must
      // not let the step's outcome overtake the others' pending writes.
      Promise.allSettled(
        held.map((state) => drainFlushableSnapshot(state))
      ).then((results) => {
        for (const result of results) {
          if (
            result.status === 'rejected' &&
            !isClientDisconnectError(result.reason)
          ) {
            warn(result.reason);
          }
        }
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new WorkflowRuntimeError(
                `Timed out draining held step stream writes after ${timeoutMs}ms`
              )
            ),
          timeoutMs
        );
      }),
    ]);
  } catch (error) {
    if (isClientDisconnectError(error)) return;
    warn(error);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
