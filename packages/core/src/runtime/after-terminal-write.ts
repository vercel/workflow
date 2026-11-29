import { RunExpiredError, StreamExpiredError } from '@workflow/errors';
import type { WorkflowRunWithoutData, World } from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import type { PayloadKey } from '../serialization/encryption.js';
import { getWorkflowRunStreamId } from '../util.js';
import { notifyParentOfRunCompletion } from './child-run-completion-notify.js';
import {
  dispatchRunCompletedHooks,
  dispatchRunFailedHooks,
} from './lifecycle-hooks.js';

/**
 * What every writer of a run's terminal event owes once the World recorded
 * it: the run's lifecycle hooks, the completion hook of the parent that
 * started it, which may be suspended waiting on this run, and the end of
 * every `getWritable()` stream of the run that is still open.
 *
 * Terminal events are written from many places (each engine's completion and
 * failure paths, fatal setup errors, max deliveries, replay timeout,
 * deployment mismatch, cancellation), so these are the only entry points: a
 * new terminal path that calls one of them cannot dispatch the lifecycle
 * hooks and forget the parent. `after-terminal-write.test.ts` fails on a
 * direct `dispatchRun*Hooks` call anywhere else.
 *
 * Call them only after the write succeeded: a parent that finds no
 * notification reads the child after registering its hook, and that read
 * must see the terminal event. None of them throws.
 */

/** The run as the caller has it (preferred, no read), or just its id. */
type TerminalRun =
  | Pick<WorkflowRunWithoutData, 'runId' | 'executionContext'>
  | string;

const runIdOf = (run: TerminalRun) =>
  typeof run === 'string' ? run : run.runId;

/**
 * Ends the run's `getWritable()` streams (default and namespaced) that are
 * still open, so their readers reach the end instead of waiting forever.
 *
 * Only those streams: a stream a step returned or passed on is piped by its
 * producer, which may still be writing after the run ended and ends it
 * itself, and abort-signal streams are written and ended by their own
 * writers.
 *
 * Every World ignores a second close, so a stream ended between the read
 * and the close is fine. A write that lands after the close is dropped (or
 * rejected, on Worlds that refuse writes to an ended stream). Never throws:
 * a failure is logged and leaves the stream as it was.
 */
async function closeRunStreams(world: World, runId: string): Promise<void> {
  const report = (message: string, err: unknown) => {
    // A run whose data is already gone has nothing left to end.
    const expired = RunExpiredError.is(err) || StreamExpiredError.is(err);
    runtimeLogger[expired ? 'debug' : 'warn'](message, {
      workflowRunId: runId,
      error: err instanceof Error ? err.message : String(err),
    });
  };
  try {
    const prefix = getWorkflowRunStreamId(runId);
    const names = (await world.streams.list(runId)).filter(
      (name) => name === prefix || name.startsWith(`${prefix}_`)
    );
    await Promise.all(
      names.map(async (name) => {
        try {
          const info = await world.streams.getInfo(runId, name);
          if (info.done) return;
          await world.streams.close(runId, name);
        } catch (err) {
          report("Failed to close a finished run's stream", err);
        }
      })
    );
  } catch (err) {
    report("Failed to list a finished run's streams", err);
  }
}

/**
 * Runs the work every terminal path shares, in parallel. Every caller awaits
 * it, so the stream closes land before the invocation ends.
 */
async function afterTerminal(
  world: World,
  run: TerminalRun,
  status: 'completed' | 'failed' | 'cancelled'
): Promise<void> {
  await Promise.all([
    notifyParentOfRunCompletion(world, run, status),
    closeRunStreams(world, runIdOf(run)),
  ]);
}

/** After a `run_completed` write. */
export async function afterRunCompleted(
  world: World,
  run: TerminalRun,
  workflowName: string
): Promise<void> {
  dispatchRunCompletedHooks(runIdOf(run), workflowName);
  await afterTerminal(world, run, 'completed');
}

/**
 * After a `run_failed` write.
 *
 * @param error - The serialized error payload stored by the terminal write.
 * @param errorCode - The classification written to the event's `errorCode`.
 */
export async function afterRunFailed(
  world: World,
  run: TerminalRun,
  workflowName: string,
  error: unknown,
  encryptionKey: PayloadKey | undefined,
  errorCode: string
): Promise<void> {
  dispatchRunFailedHooks(
    runIdOf(run),
    workflowName,
    error,
    encryptionKey,
    errorCode
  );
  await afterTerminal(world, run, 'failed');
}

/** After a `run_cancelled` write. Cancellation has no lifecycle hooks. */
export async function afterRunCancelled(
  world: World,
  run: TerminalRun
): Promise<void> {
  await afterTerminal(world, run, 'cancelled');
}
