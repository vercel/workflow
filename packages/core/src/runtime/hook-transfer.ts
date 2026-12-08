import {
  EntityConflictError,
  FatalError,
  RunExpiredError,
} from '@workflow/errors';
import {
  type BatchEventRequest,
  type CreateEventRequest,
  type EventBatchResult,
  HOOK_TRANSFER_MAX_HOOKS,
  type World,
} from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { isWorldValidationFailure } from './hook-creation.js';
import { publishForceClaimVictimWake } from './hook-wake.js';

/**
 * Writes a hook transfer: the `hook_created` events of `events.length` forced
 * creations, through the World's `events.transferHooks` (directly, or through
 * the run's in-band writer). Each orchestrator supplies its own, which adds
 * the log position and folds the skipped-slot report into its log.
 */
export type HookTransferWrite = (
  events: BatchEventRequest[]
) => Promise<EventBatchResult>;

/** Whether `world` takes a hook transfer (`events.transferHooks`). */
export function worldTransfersHooks(
  world: Pick<World, 'events' | 'capabilities'>
): boolean {
  return (
    world.capabilities?.hookForceClaimTransfer === true &&
    typeof world.events.transferHooks === 'function'
  );
}

/** What a hook creation needs to be part of a transfer. */
export interface HookTransferCandidate {
  token: string;
  /** The run a `createHook({ experimental_force: { fromRunId } })` names. */
  fromRunId: string | undefined;
}

/**
 * The hook creations of one suspension that go out as hook transfers: every
 * `createHook({ experimental_force: { fromRunId } })` registered in the same
 * suspension that names the same other run, two or more of them, take their
 * tokens together or not at all.
 *
 * `groups` are the suspension's hook operations by token, in code order. A
 * creation joins a transfer only when it is the only operation on its token
 * (a token disposed or registered again in the same suspension keeps its
 * ordered path), and `eligible` says it is a plain creation: one not yet
 * written, not disposed or aborted in the same suspension.
 *
 * A set larger than the World's limit (`HOOK_TRANSFER_MAX_HOOKS`) is not
 * split into several transfers, which could each land on its own: it is
 * left to independent creations, each still guarded by its `fromRunId`.
 */
export function hookTransferSets<T>(
  runId: string,
  groups: Iterable<readonly T[]>,
  candidate: (item: T) => HookTransferCandidate | undefined
): T[][] {
  const byRun = new Map<string, T[]>();
  for (const group of groups) {
    if (group.length !== 1) continue;
    const item = group[0]!;
    const fromRunId = candidate(item)?.fromRunId;
    if (fromRunId === undefined || fromRunId === runId) continue;
    const set = byRun.get(fromRunId);
    if (set) set.push(item);
    else byRun.set(fromRunId, [item]);
  }
  const sets: T[][] = [];
  for (const [fromRunId, set] of byRun) {
    if (set.length < 2) continue;
    if (set.length > HOOK_TRANSFER_MAX_HOOKS) {
      runtimeLogger.warn(
        'More hooks take their tokens from one run than a hook transfer holds; creating each on its own',
        {
          workflowRunId: runId,
          fromRunId,
          hooks: set.length,
          limit: HOOK_TRANSFER_MAX_HOOKS,
        }
      );
      continue;
    }
    sets.push(set);
  }
  return sets;
}

/** One hook's outcome in a transfer, index-aligned with its `events`. */
export type HookTransferOutcome =
  /** The transfer took the token. */
  | 'created'
  /** The transfer was refused: the hook got a `hook_conflict`. */
  | 'conflict'
  /** An earlier write of this transfer already committed. */
  | 'exists'
  /** The run has finished; nothing was written. */
  | 'expired';

/**
 * Writes one hook transfer and wakes the run it took the tokens from, once.
 *
 * The World commits every `hook_created` or a `hook_conflict` for every hook,
 * so the outcome is the same for all of them. A write that fails (a 429, a
 * transport error) moved no token and rejects, as a single creation's would:
 * the suspension is retried and the transfer with it.
 *
 * A retry of a transfer that committed is rejected whole as a duplicate
 * (`EntityConflictError`), which reads as every hook already existing, as a
 * single creation's duplicate does. Its victim wake is owed by the committed
 * `hook_created` rows, which every replay inside the republish window finds
 * (`republishOwedForceClaimVictimWakes`).
 */
export async function transferHookSet({
  runId,
  events,
  write,
  world,
  forceClaimVictimWakes,
}: {
  runId: string;
  /** The forced `hook_created` events, all naming the same `fromRunId`. */
  events: CreateEventRequest[];
  write: HookTransferWrite;
  world: World;
  /** Hooks whose victim wake this invocation already sent. */
  forceClaimVictimWakes?: Set<string>;
}): Promise<HookTransferOutcome[]> {
  let result: EventBatchResult;
  try {
    result = await write(events.map((event) => ({ event })));
  } catch (err) {
    if (EntityConflictError.is(err)) {
      runtimeLogger.info('Hook transfer already committed, continuing', {
        workflowRunId: runId,
        hooks: events.length,
        message: err.message,
      });
      return events.map(() => 'exists');
    }
    if (RunExpiredError.is(err)) {
      runtimeLogger.info(
        'Workflow run already completed, skipping hook transfer',
        { workflowRunId: runId, message: err.message }
      );
      return events.map(() => 'expired');
    }
    if (isWorldValidationFailure(err)) {
      const fatal = new FatalError(
        `createHook failed World validation: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      fatal.cause = err;
      throw fatal;
    }
    throw err;
  }

  const outcomes = result.results.map(
    (item): HookTransferOutcome =>
      item.event?.eventType === 'hook_created' ? 'created' : 'conflict'
  );
  const hooks = result.results.flatMap((item) =>
    item.hook?.claimedFrom ? [item.hook] : []
  );
  if (hooks.length > 0) {
    const hookIds = hooks.map((hook) => hook.hookId);
    for (const hookId of hookIds) forceClaimVictimWakes?.add(hookId);
    const victimWake = await publishForceClaimVictimWake(
      world,
      runId,
      hooks[0]!,
      hookIds
    );
    runtimeLogger.info('Hook tokens transferred from another run', {
      workflowRunId: runId,
      hookIds,
      victimRunId: hooks[0]!.claimedFrom!.runId,
      victimWake,
    });
  } else if (outcomes.every((outcome) => outcome === 'conflict')) {
    runtimeLogger.info('Hook transfer refused; no token was taken', {
      workflowRunId: runId,
      hooks: events.length,
    });
  }
  return outcomes;
}
