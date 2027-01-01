import type { Event, EventLogSnapshot } from '@workflow/world';
import { stepsToReenqueue } from '../runtime/spec9/creator-rules.js';
import { InBandWriter } from '../runtime/spec9/in-band-writer.js';
import { runWorkflowWithQuickJS as dispatch } from '../runtime/spec9/quickjs-entrypoint.js';
import { getWorld } from '../runtime/world.js';

/** Direct engine tests supply their own event stores instead of running setup. */
export async function runWorkflowWithQuickJS(
  options: Omit<Parameters<typeof dispatch>[0], 'host'> & {
    preloadedEvents?: Event[];
    preloadedEventsComplete?: boolean;
    preloadedCursor?: string | null;
    fence?: EventLogSnapshot;
    ownerMessageId?: string;
    continueInNextDelivery?: () => Promise<void>;
  }
) {
  const {
    fence,
    preloadedEvents = [],
    preloadedCursor = null,
    preloadedEventsComplete = false,
    ownerMessageId = 'test-quickjs',
    continueInNextDelivery,
    ...params
  } = options;
  const world = await getWorld();
  const writer = new InBandWriter(
    {
      events: world.events,
      capabilities: { ...world.capabilities, inBandFence: true },
    },
    options.workflowRun.runId
  );
  // Mock stores without a fence have no previous in-band writes.
  writer.adoptSnapshot(fence ?? { seq: preloadedEvents.length, seqInBand: 1 });
  return dispatch({
    ...params,
    host: {
      writer,
      ownerMessageId,
      log: { preloadedEvents, preloadedCursor, preloadedEventsComplete },
      stepResends: (events) =>
        new Set(
          stepsToReenqueue({
            events,
            deliveryCount: params.deliveryAttempt,
            nowMs: Date.now(),
          }).resend
        ),
      continueInNextDelivery:
        continueInNextDelivery ??
        (async () => {
          throw new Error('Unexpected QuickJS handoff in standalone fixture');
        }),
    },
  });
}
