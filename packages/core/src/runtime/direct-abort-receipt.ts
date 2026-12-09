import { type Event, eventIdToSlot, type World } from '@workflow/world';
import { AbortPublicationError } from './abort-publication-error.js';

/**
 * An out-of-band step or a stale spec 8 replay can commit its own receipt
 * before ours. Publish the same first reason the source VM will replay.
 */
export async function selectDirectAbortReceipt(
  world: World,
  runId: string,
  correlationId: string,
  createdEventId: string | undefined,
  receipt: Event | undefined,
  packet: Uint8Array
): Promise<{ packet: Uint8Array; fresh: boolean }> {
  const createdSlot = createdEventId ? eventIdToSlot(createdEventId) : null;
  if (
    receipt?.eventId &&
    createdSlot !== null &&
    eventIdToSlot(receipt.eventId) === createdSlot + 1
  ) {
    return { packet, fresh: true };
  }

  // The first two events for a live controller are its creation and the
  // first accepted resume. Resolving just those two avoids reading either
  // the full source history or every payload from a racing set of resumes.
  try {
    const page = await world.events.listByCorrelationId({
      runId,
      correlationId,
      resolveData: 'all',
      pagination: { sortOrder: 'asc', limit: 2 },
    });
    const first = page.data.find(
      (event) => event.eventType === 'hook_received'
    );
    if (receipt?.eventId && first?.eventId === receipt.eventId) {
      return { packet, fresh: true };
    }
    const earlier = first?.eventData?.payload;
    if (earlier instanceof Uint8Array) return { packet: earlier, fresh: false };
    throw new Error('The first recorded abort receipt is unavailable');
  } catch (error) {
    throw new AbortPublicationError(error);
  }
}
