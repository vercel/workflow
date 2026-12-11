/**
 * Moving a run to another deployment by replaying its history there.
 *
 * `upgradeRun()` (in `./runs.ts`) cancels a run, starts a new run of the same
 * workflow on the target deployment, and writes the old run's event log into
 * the new run before its first delivery. The new run's orchestrator then
 * replays that history against the target's code: finished steps return
 * their recorded results, received hook payloads are delivered again, and
 * the workflow carries on from where the old run stopped.
 *
 * Two things make a copied log replayable in another run:
 *
 * - **The replay identity.** The workflow VM derives correlation ids, hook
 *   tokens and `Math.random()` from a seed built from the run id, the
 *   workflow name and the deployment id, and starts its clock at the time in
 *   the run id. A new run on a new deployment would draw different ids and
 *   could match none of the copied events. So the new run records the
 *   identity the history was written under (`executionContext.replayIdentity`)
 *   and both engines seed from it instead of from the run itself
 *   ({@link readReplayIdentity}).
 * - **The seed.** Only events the new run can consume the way the old run
 *   did are copied ({@link planRunUpgradeSeed}). Steps that had not finished
 *   are left out, so the new run's orchestrator decides and runs them again;
 *   everything is written in the order the old run's workflow consumed it,
 *   at its original time, with payloads re-encrypted for the new run
 *   ({@link toSeedRequest}). The run's first message is a recovery delivery,
 *   which arms the timer of every sleep still open in the copied history.
 *
 * @see {@link https://workflow-sdk.dev/docs/foundations/versioning#upgrading-a-run-in-place}
 */
import { WorkflowRuntimeError } from '@workflow/errors';
import {
  type CreateEventRequest,
  type Event,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  IN_BAND_SEQ_AT_RUN_CREATION,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type World,
  workflowRunIdSchema,
} from '@workflow/world';
import {
  type DecryptionKey,
  decrypt,
  encrypt,
  type PayloadKey,
} from '../serialization/encryption.js';
import { peekFormatPrefix } from '../serialization/format.js';
import { SerializationFormat } from '../serialization/types.js';
import { consumptionOrder } from './spec9/consumption-order.js';

/**
 * Version of the run-upgrade protocol a deployment implements: whether its
 * workflow engines seed from `executionContext.replayIdentity`. Advertised on
 * the health check, so a cross-deployment upgrade only targets a deployment
 * that replays the copied history under the identity it was written with. A
 * deployment that ignores the marker would draw different correlation ids,
 * match none of the copied events, and run every step again.
 */
export const RUN_UPGRADE_VERSION = 1;

/**
 * The `executionContext` key holding the identity a run's history was written
 * under, when it differs from the run's own (an upgraded run).
 */
export const REPLAY_IDENTITY_CONTEXT_KEY = 'replayIdentity';

/**
 * The `executionContext` key `upgradeRun()` stamps on the new run with the id
 * of the run it replaced, so tooling can link the two.
 */
export const UPGRADED_FROM_CONTEXT_KEY = 'upgradedFromRunId';

/**
 * `start()` option key for an upgrade's start. A symbol, so the option stays
 * out of the public `StartOptions` type: only `upgradeRun()` sets it.
 */
export const RUN_UPGRADE_START = Symbol.for('@workflow/core//runUpgradeStart');

/**
 * What `upgradeRun()` hands `start()`. With it, `start()` records the replay
 * identity and lineage on the new run, stores `input` as its arguments, and
 * once every check on the target has passed calls `cancelSource`. It then
 * creates the run, runs `seed`, and only then queues the run's first message:
 * without `runInput`, so the delivery loads the seeded log instead of taking
 * turbo, and as a `recovery` delivery, so it arms the timers of the sleeps
 * the seed left open. A `seed` or queue send that throws leaves the new run
 * cancelled and never queued.
 */
export interface RunUpgradeStart {
  replayIdentity: ReplayIdentity;
  upgradedFromRunId: string;
  /**
   * Cancels the old run and reads its final history. Called after the
   * target is known to accept the upgrade, right before the new run is
   * created, so a refused upgrade leaves the old run as it was.
   */
  cancelSource: () => Promise<void>;
  /** The old run's serialized arguments, encrypted for the new run. */
  input: (targetKey: PayloadKey | undefined) => Promise<Uint8Array>;
  /** Writes the old run's history into the new run. */
  seed: (context: {
    runId: string;
    encryptionKey: PayloadKey | undefined;
  }) => Promise<void>;
}

/** Cancellation reason recorded on a run `upgradeRun()` replaces. */
export const RUN_UPGRADE_CANCEL_REASON =
  'Upgraded: the run continues as a new run on another deployment.';

/**
 * The identity a run's workflow VM is seeded with: correlation ids, hook
 * tokens, `Math.random()` and the initial clock all derive from it.
 */
export interface ReplayIdentity {
  runId: string;
  deploymentId: string;
}

/**
 * The identity to seed a run's workflow VM with: the one recorded under
 * {@link REPLAY_IDENTITY_CONTEXT_KEY} for an upgraded run, otherwise the run's
 * own id and deployment. A malformed marker is ignored, which makes the run
 * replay as itself.
 */
export function readReplayIdentity(run: {
  runId: string;
  deploymentId: string;
  executionContext?: Record<string, unknown> | null;
}): ReplayIdentity {
  return (
    replayIdentityMarker(run) ?? {
      runId: run.runId,
      deploymentId: run.deploymentId,
    }
  );
}

/**
 * The well-formed replay identity recorded on `run`, when it is not the
 * run's own: what makes a run an upgraded run.
 */
function replayIdentityMarker(run: {
  runId: string;
  executionContext?: Record<string, unknown> | null;
}): ReplayIdentity | undefined {
  const marker = run.executionContext?.[REPLAY_IDENTITY_CONTEXT_KEY] as
    | Partial<ReplayIdentity>
    | undefined;
  if (
    marker &&
    typeof marker === 'object' &&
    typeof marker.runId === 'string' &&
    marker.runId !== run.runId &&
    workflowRunIdSchema.safeParse(marker.runId).success &&
    typeof marker.deploymentId === 'string'
  ) {
    return { runId: marker.runId, deploymentId: marker.deploymentId };
  }
  return undefined;
}

/**
 * A queue idempotency key the runtime builds from correlation ids (wait
 * timers, step messages), scoped to `run` when it is an upgraded run.
 *
 * Those keys are unique per run only because correlation ids are: they are
 * drawn from the run's own seed. An upgraded run replays its predecessor's
 * seed and draws the same correlation ids, so without the run id in front a
 * timer or step message it sends would carry the key the old run's message
 * did, and the queue, which deduplicates a key for up to a day, would drop
 * it. Every other run keeps its keys as they are.
 */
export function scopeQueueKeyToRun(
  run:
    | {
        runId: string;
        executionContext?: Record<string, unknown> | null;
      }
    | undefined,
  key: string
): string {
  return run && replayIdentityMarker(run) ? `${run.runId}:${key}` : key;
}

/** The seed string both workflow engines hand their PRNG. */
export function replaySeed(
  identity: ReplayIdentity,
  workflowName: string
): string {
  return `${identity.runId}:${workflowName}:${identity.deploymentId}`;
}

/**
 * Events that describe the old run itself, not its workflow's history: the
 * new run has its own lifecycle. `noop` fills a sealed slot and carries no
 * meaning. `hook_conflict` is the World's answer to a `hook_created`; the
 * copied `hook_created` gets the new run's World's own answer.
 */
const NOT_COPIED = new Set<Event['eventType']>([
  'run_created',
  'run_started',
  'run_completed',
  'run_failed',
  'run_cancelled',
  'noop',
  'hook_conflict',
]);

const STEP_OUTCOMES = new Set<Event['eventType']>([
  'step_completed',
  'step_failed',
]);

/**
 * Bookkeeping the old run's writers stamped on its events. Queue message ids
 * name messages of the old run; latency telemetry measured the old run's
 * steps, and a backend would emit it again as new measurements.
 */
const STRIPPED_EVENT_DATA_KEYS = new Set([
  'creatorMessageId',
  'ownerMessageId',
  'forceClaimedFrom',
  'ttfs',
  'stso',
  'stepCount',
  'eventCount',
  'rsfs',
  'finalSchedulingReplay',
  'optimizations',
]);

export interface RunUpgradeSeedPlan {
  /** The events to write into the new run, in the order to write them. */
  events: Event[];
  /** Steps that had not finished: the new run decides and runs them again. */
  droppedStepIds: string[];
}

function refuse(sourceRunId: string, reason: string): never {
  throw new WorkflowRuntimeError(
    `Run ${sourceRunId} cannot be upgraded: ${reason}`
  );
}

/**
 * Choose what of a run's log to write into the run that replaces it.
 *
 * Kept, in the order the old run's workflow consumed them: every event of a
 * step that finished (completed or failed), every wait, hook and attribute
 * event. Left out: the old run's lifecycle events, and every event of a step
 * that had not finished. The new run's workflow reaches those step calls
 * again with nothing recorded for them and decides them afresh, so a step
 * that was running or waiting to retry runs again, on the new code, from its
 * first attempt. An open sleep keeps its `wait_created`, and with it its
 * original deadline: a live decision would compute a new deadline from the
 * wall clock, restarting the sleep.
 *
 * Throws for a history the new run could not replay the same way:
 *
 * - rate limit events, whose slots the World decided for the old run and
 *   would decide again, differently, for the new one;
 * - a disposed hook (`hook_disposed`): a World may keep the disposed id
 *   from being created again, which a copy of the hook would need, and one
 *   another run took over (`forceClaimedBy`) has a disposal only the World
 *   can write;
 * - an open hook holding its token past the run's end
 *   (`tokenRetentionUntil`), since the cancelled run keeps that token and
 *   the new run could not create the hook.
 */
export function planRunUpgradeSeed(
  sourceRunId: string,
  events: readonly Event[]
): RunUpgradeSeedPlan {
  const finishedSteps = new Set<string>();
  const stepIds = new Set<string>();
  const retainedHooks = new Map<string, Date>();

  for (const event of events) {
    const id = event.correlationId;
    switch (event.eventType) {
      case 'rate_created':
      case 'rate_acquired':
      case 'rate_failed':
        refuse(
          sourceRunId,
          'it used experimental_rateLimit(), whose reservations the new run would make again.'
        );
        break;
      case 'hook_disposed':
        if (
          (event.eventData as { forceClaimedBy?: unknown } | undefined)
            ?.forceClaimedBy
        ) {
          refuse(
            sourceRunId,
            `another run took over its hook ${id}, and only the World can record that.`
          );
        }
        refuse(
          sourceRunId,
          `it disposed its hook ${id}, and a World may keep a disposed hook's id from being created again.`
        );
        break;
      case 'hook_created': {
        const until = (
          event.eventData as { tokenRetentionUntil?: Date | string }
        ).tokenRetentionUntil;
        if (id && until !== undefined) retainedHooks.set(id, new Date(until));
        break;
      }
      default:
        if (id && event.eventType.startsWith('step_')) {
          stepIds.add(id);
          if (STEP_OUTCOMES.has(event.eventType)) finishedSteps.add(id);
        }
    }
  }

  const now = Date.now();
  for (const [hookId, until] of retainedHooks) {
    if (until.getTime() > now) {
      refuse(
        sourceRunId,
        `its open hook ${hookId} keeps its token after the run ends (minRetention), so the new run could not create it.`
      );
    }
  }

  const droppedStepIds = [...stepIds].filter((id) => !finishedSteps.has(id));
  const dropped = new Set(droppedStepIds);

  const kept = consumptionOrder([...events]).filter(
    (event) =>
      !NOT_COPIED.has(event.eventType) &&
      !(event.correlationId && dropped.has(event.correlationId))
  );
  return { events: kept, droppedStepIds };
}

/**
 * Re-encrypt one payload for the new run. Ciphertext is opened with the old
 * run's keys and sealed again with the new run's; a plaintext payload is
 * copied as it is, since every reader passes plaintext through.
 */
export async function reencrypt(
  value: Uint8Array,
  sourceKey: DecryptionKey | undefined,
  targetKey: PayloadKey | undefined
): Promise<Uint8Array> {
  const format = peekFormatPrefix(value);
  if (
    format !== SerializationFormat.ENCRYPTED &&
    format !== SerializationFormat.SEALED
  ) {
    return value;
  }
  const plain = (await decrypt(value, sourceKey)) as Uint8Array;
  return (await encrypt(plain, targetKey)) as Uint8Array;
}

/**
 * The create request that writes `event` into the new run: the old run's
 * bookkeeping stripped, and payloads (step inputs and results, errors, hook
 * payloads and metadata) re-encrypted for the new run.
 */
export async function toSeedRequest(
  event: Event,
  sourceKey: DecryptionKey | undefined,
  targetKey: PayloadKey | undefined
): Promise<CreateEventRequest> {
  const eventData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    (event as { eventData?: Record<string, unknown> }).eventData ?? {}
  )) {
    if (value === undefined || STRIPPED_EVENT_DATA_KEYS.has(key)) continue;
    eventData[key] =
      value instanceof Uint8Array
        ? await reencrypt(value, sourceKey, targetKey)
        : value;
  }
  return {
    eventType: event.eventType,
    specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    ...(event.correlationId !== undefined
      ? { correlationId: event.correlationId }
      : {}),
    ...(Object.keys(eventData).length > 0 ? { eventData } : {}),
  } as CreateEventRequest;
}

/**
 * Write the seed into the new run, after its `run_created` and before its
 * first queue message.
 *
 * The writer stands in for the run's orchestrator, which does not exist yet:
 * it writes `run_started` and then each event in-band, one at a time, behind
 * the in-band fence, at the event's original time (`occurredAt`), so the new
 * run's replay clock reads what the old run's did. The first delivery then
 * finds a started run with a history, as any later delivery of a run does.
 *
 * `hook_created` is the one write whose answer can differ from the old run's:
 * when the World answers it with `hook_conflict`, the token is held by
 * another run, the hook's later events could not be written, and the replay
 * would take another branch. That fails the seed.
 */
export async function writeRunUpgradeSeed(
  world: World,
  runId: string,
  seed: ReadonlyArray<{ request: CreateEventRequest; occurredAt: Date }>
): Promise<void> {
  let expectedSeqInBand = IN_BAND_SEQ_AT_RUN_CREATION;
  // The writer's slot snapshot, which an in-band write must carry: the
  // highest slot it has seen, starting from `run_created`'s. Understating it
  // is safe (the World reports the skipped slots back), so a World whose ids
  // are not slots keeps the floor.
  let eventCount = FIRST_EVENT_SLOT;
  const write = async (request: CreateEventRequest, occurredAt?: Date) => {
    const result = await world.events.create(runId, request, {
      inBand: true,
      expectedSeqInBand,
      eventCount,
      ...(occurredAt ? { occurredAt } : {}),
    });
    expectedSeqInBand += result.allocated ?? 1;
    for (const event of [...(result.events ?? []), result.event]) {
      const slot = event && eventIdToSlot(event.eventId);
      if (slot && slot > eventCount) eventCount = slot;
    }
    return result;
  };

  await write({
    eventType: 'run_started',
    specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
  });
  for (const { request, occurredAt } of seed) {
    const result = await write(request, occurredAt);
    if (
      request.eventType === 'hook_created' &&
      result.event?.eventType === 'hook_conflict'
    ) {
      const conflictingRunId = (
        result.event.eventData as { conflictingRunId?: string } | undefined
      )?.conflictingRunId;
      throw new WorkflowRuntimeError(
        `Hook ${request.correlationId} could not be created on the new run: its token is held by ${
          conflictingRunId ? `run ${conflictingRunId}` : 'another run'
        }.`
      );
    }
  }
}
