import { ReplayDivergenceError } from '@workflow/errors';
import { parseDurationToDate, withResolvers } from '@workflow/utils';
import type { StringValue } from 'ms';
import { EventConsumerResult } from '../events-consumer.js';
import type { WaitInvocationQueueItem } from '../global.js';
import {
  awaitEarlierDeliveries,
  registerDeliveryBarrier,
  scheduleWorkflowSuspension,
  type WorkflowOrchestratorContext,
} from '../private.js';
import { lockLeaseLost } from './lock-lease.js';
import {
  decorateTrackedPromise,
  type StepOpTracker,
  type TrackedPromiseMeta,
} from '../step.js';

function subscribeSleepEvents(
  ctx: WorkflowOrchestratorContext,
  correlationId: string,
  resumeAt: Date,
  resolve: () => void
): void {
  ctx.eventsConsumer.subscribe((event) => {
    if (!event) {
      scheduleWorkflowSuspension(ctx);
      return EventConsumerResult.NotConsumed;
    }

    if (event.correlationId !== correlationId) {
      return EventConsumerResult.NotConsumed;
    }

    if (event.eventType === 'wait_created') {
      const queueItem = ctx.invocationsQueue.get(correlationId);
      if (queueItem && queueItem.type === 'wait') {
        queueItem.hasCreatedEvent = true;
        queueItem.resumeAt = event.eventData.resumeAt;
      }
      return EventConsumerResult.Consumed;
    }

    if (event.eventType === 'wait_completed') {
      const eventResumeAt = event.eventData?.resumeAt;
      if (eventResumeAt !== undefined) {
        const queueItem = ctx.invocationsQueue.get(correlationId);
        const expectedResumeAt =
          queueItem && queueItem.type === 'wait'
            ? queueItem.resumeAt
            : resumeAt;
        const eventResumeAtDate = new Date(eventResumeAt);
        const eventResumeAtMs = eventResumeAtDate.getTime();
        const expectedResumeAtMs = expectedResumeAt.getTime();
        const eventResumeAtForMessage = Number.isFinite(eventResumeAtMs)
          ? eventResumeAtDate.toISOString()
          : String(eventResumeAt);

        if (eventResumeAtMs !== expectedResumeAtMs) {
          ctx.promiseQueue = ctx.promiseQueue.then(() => {
            ctx.onWorkflowError(
              new ReplayDivergenceError(
                `Replay divergence: wait_completed event for ${correlationId} has resumeAt "${eventResumeAtForMessage}", but the current wait consumer expects "${expectedResumeAt.toISOString()}"`,
                { eventId: event.eventId }
              )
            );
          });
          return EventConsumerResult.Finished;
        }
      }

      ctx.invocationsQueue.delete(correlationId);
      const eventIndex = ctx.eventsConsumer.eventIndex;
      const barrier = registerDeliveryBarrier(ctx, eventIndex, 'wait', {
        deliveredAt: +event.createdAt,
      });
      const earlierDelivered = awaitEarlierDeliveries(ctx, eventIndex, 'wait');
      const queueAtCompletion = ctx.promiseQueue;
      void queueAtCompletion
        .then(() => earlierDelivered)
        .then(() => {
          barrier.markDelivered();
          resolve();
        });
      return EventConsumerResult.Finished;
    }

    ctx.promiseQueue = ctx.promiseQueue.then(() => {
      ctx.onWorkflowError(
        new ReplayDivergenceError(
          `Replay divergence: Unexpected event type for wait ${correlationId} "${event.eventType}"`,
          { eventId: event.eventId }
        )
      );
    });
    return EventConsumerResult.Finished;
  });
}

export function reattachSleepPromise(
  ctx: WorkflowOrchestratorContext,
  correlationId: string,
  resumeAtMs: number,
  tracker?: StepOpTracker
): Promise<void> {
  const { promise, resolve } = withResolvers<void>();
  const resumeAt = new Date(resumeAtMs);
  const meta: TrackedPromiseMeta = {
    correlationId,
    kind: 'wait',
    resumeAtMs,
    settled: false,
    ok: false,
    value: undefined,
  };
  decorateTrackedPromise(promise, meta);
  ctx.invocationsQueue.set(correlationId, {
    type: 'wait',
    correlationId,
    resumeAt,
    hasCreatedEvent: true,
  });
  tracker?.onCreated?.(correlationId, meta);
  subscribeSleepEvents(ctx, correlationId, resumeAt, () => {
    meta.settled = true;
    meta.ok = true;
    meta.value = undefined;
    tracker?.onSettled?.(correlationId);
    resolve();
  });
  return promise;
}

export function createSleep(
  ctx: WorkflowOrchestratorContext,
  tracker?: StepOpTracker
) {
  return function sleepImpl(
    param: StringValue | Date | number
  ): Promise<void> {
    // A sleep is protected work: refused once the lease of a lock slot the
    // run still holds has passed (see `lock-lease.ts`).
    const lost = lockLeaseLost(ctx);
    if (lost) throw lost;

    const { promise, resolve } = withResolvers<void>();
    const correlationId = `wait_${ctx.generateUlid()}`;
    let resumeAt: Date;
    try {
      resumeAt = parseDurationToDate(param);
    } catch (error) {
      return Promise.reject(error);
    }
    const meta: TrackedPromiseMeta = {
      correlationId,
      kind: 'wait',
      resumeAtMs: resumeAt.getTime(),
      settled: false,
      ok: false,
      value: undefined,
    };
    decorateTrackedPromise(promise, meta);

    const waitItem: WaitInvocationQueueItem = {
      type: 'wait',
      correlationId,
      resumeAt,
    };
    ctx.invocationsQueue.set(correlationId, waitItem);
    tracker?.onCreated?.(correlationId, meta);

    subscribeSleepEvents(ctx, correlationId, resumeAt, () => {
      meta.settled = true;
      meta.ok = true;
      meta.value = undefined;
      tracker?.onSettled?.(correlationId);
      resolve();
    });

    return promise;
  };
}
