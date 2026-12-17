import { WorkflowWorldError } from '@workflow/errors';
import {
  getLockTickQueueName,
  type LockTickPayload,
  type LockTickRef,
  lockTickGridTime,
  lockTickMessageKeys,
  lockTickRearmAt,
  SPEC_VERSION_LOCKS,
  type World,
} from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { liveDelivery } from './delivery-watchdog.js';
import { publishLockHandoffWakes } from './lock-wake.js';

/**
 * Lock ticks (`WorldCapabilities.lockTicks`, see `lock-ticks.ts` in
 * `@workflow/world`): one recurring wake per waiting lock queue and
 * deployment, instead of a backstop timer per waiting call. A tick is
 * a message on the workflow queue (`getLockTickQueueName`), so the flow route
 * runs it with no route or queue trigger of its own.
 *
 * Every send names the queue namespace of the flow route that sends it: the
 * one its `workflowEntrypoint()` options name, resolved at build time, as the
 * route's queue trigger is. So a tick goes to a topic the trigger consumes
 * even when `WORKFLOW_QUEUE_NAMESPACE` is missing at runtime; only a caller
 * that names none falls back to it.
 */

/** Where and when a lock tick is sent. */
export interface LockTickSendOptions {
  /**
   * The queue namespace of the sending flow route (`workflowEntrypoint()`'s
   * `namespace` option). `undefined` falls back to `WORKFLOW_QUEUE_NAMESPACE`.
   */
  namespace?: string;
  now?: () => number;
}

type LockTickWorld = Pick<
  World,
  'capabilities' | 'locks' | 'queue' | 'getDeploymentId'
>;

/**
 * Whether the runtime arms the lock ticks this World names: it declares
 * `lockTicks` and implements `World.locks.tick`. The runtime marks its
 * `lock_created` writes with `lockTicks: true` only then.
 */
export function worldRunsLockTicks(
  world: Pick<World, 'capabilities' | 'locks'>
): boolean {
  return (
    world.capabilities?.lockTicks === true &&
    typeof world.locks?.tick === 'function'
  );
}

/**
 * Send a tick's message to this deployment's lock tick queue, delayed until
 * `at` rounded up to the tick grid. Sends for one tick and grid point carry
 * one idempotency key, so the queue keeps the first and drops the rest; the
 * World's queue keys every message of the tick by `lockTickConcurrencyKey`,
 * so one delivery per tick runs at a time. Throws when the send fails.
 */
export async function sendLockTick(
  world: LockTickWorld,
  tick: LockTickRef,
  { namespace, now = Date.now }: LockTickSendOptions = {}
): Promise<void> {
  const deploymentId = await world.getDeploymentId();
  const gridTime = lockTickGridTime(tick.at);
  const payload: LockTickPayload = {
    __lockTick: true,
    id: tick.id,
    deploymentId,
  };
  const delayMs = gridTime - now();
  await liveDelivery(world).queue(getLockTickQueueName(namespace), payload, {
    deploymentId,
    idempotencyKey: lockTickMessageKeys(tick.id, gridTime).idempotencyKey,
    ...(delayMs > 0 && { delaySeconds: Math.ceil(delayMs / 1000) }),
    specVersion: SPEC_VERSION_LOCKS,
  });
}

/**
 * Arm the tick the World named in a lock call's answer, on this deployment.
 * The World names one on any lock answer while this deployment has calls
 * waiting on the key's queue, and a waiting call it answers without a
 * `retryAt` has no timer of its own: the tick is what wakes it. So the arm
 * is not best effort: a failed send throws, and the caller fails its
 * delivery, whose redelivery asks the World again and arms the tick again.
 * Every waiter arms it: the queue collapses the sends for one tick and grid
 * point into one message.
 */
export async function armLockTick(
  world: LockTickWorld,
  tick: LockTickRef,
  context: { workflowRunId?: string; correlationId?: string } = {},
  namespace?: string
): Promise<void> {
  if (!worldRunsLockTicks(world)) return;
  try {
    await sendLockTick(world, tick, { namespace });
  } catch (error) {
    runtimeLogger.warn(
      'Could not arm a lock tick; the delivery will be retried to arm it again',
      {
        ...context,
        lockTickId: tick.id,
        lockTickAt: tick.at,
        error: error instanceof Error ? error.message : String(error),
      }
    );
    throw error;
  }
}

/**
 * Run one delivery of a lock tick message: ask the World which waiting
 * calls the tick owes a slot, wake their runs (on their own deployments, as
 * any handoff), and while the World names a next tick, re-arm it before the
 * message is acknowledged.
 *
 * The flow route calls this for a message on the lock tick queue, before
 * anything that reads a run: a tick is no run's message, runs no workflow
 * code, and writes no event.
 *
 * The re-arm time comes from the clock on every run, coalesced re-runs
 * included (`lockTickRearmAt`), never from this tick's own grid point: a
 * later tick may already have been coalesced into this delivery, and a
 * re-arm at its point would be dropped as a duplicate of it.
 *
 * A transient failure (of the tick or the re-arm) throws, so the queue
 * delivers the message again. A 400, an id the World does not accept, is
 * logged and the message acknowledged: every retry would be refused the
 * same way. On a World that runs no ticks the message is acknowledged.
 *
 * `namespace` is the flow route's own, the one its trigger delivered this
 * message on: the re-arm and the wakes go back to the same topics.
 */
export async function handleLockTick(
  world: LockTickWorld & Partial<Pick<World, 'isDeploymentUnavailableError'>>,
  message: LockTickPayload,
  meta: { messageId: string },
  { namespace, now = Date.now }: LockTickSendOptions = {}
): Promise<void> {
  if (!worldRunsLockTicks(world)) {
    runtimeLogger.warn('Dropping a lock tick: this World runs no lock ticks', {
      lockTickId: message.id,
      messageId: meta.messageId,
    });
    return;
  }
  // biome-ignore lint/style/noNonNullAssertion: checked by worldRunsLockTicks
  const locks = world.locks!;
  const deploymentId = await world.getDeploymentId();
  let result: Awaited<ReturnType<typeof locks.tick>>;
  try {
    result = await locks.tick({ id: message.id, deploymentId });
  } catch (error) {
    if (WorkflowWorldError.is(error) && error.status === 400) {
      runtimeLogger.error('The World refused a lock tick; dropping it', {
        lockTickId: message.id,
        messageId: meta.messageId,
        error: error.message,
      });
      return;
    }
    throw error;
  }
  await publishLockHandoffWakes(
    world as World,
    undefined,
    result.lockHandoffs,
    namespace
  );
  if (result.next !== undefined) {
    await sendLockTick(
      world,
      { id: message.id, at: lockTickRearmAt(result.next.at, now()) },
      { namespace, now }
    );
  }
}
