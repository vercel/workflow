import {
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { listRunLogFrom } from '../quickjs-delivery-shared.js';
import type { getWorld } from '../world.js';

/** Where a captured QuickJS heap stood in the run's log. */
export interface CapturedLogPosition {
  /** The read cursor when the heap was captured. */
  eventsCursor: string;
  /** How many events that cursor covers. */
  eventsThroughCursor: number;
  /** Whether the log's event ids are positions. */
  slotTracked: boolean;
  /**
   * The highest position delivered to the heap by this invocation, which can
   * lie above the read cursor. `undefined` when it delivered none.
   */
  fedThroughSlot: number | undefined;
}

/**
 * The log position to store with a captured heap: a read cursor that covers
 * exactly the events the heap consumed, and how many those are. `undefined`
 * when there is none, and the heap is then not stored.
 *
 * A restore gives the heap the events after its cursor and checks only those
 * against the cursor (`markReachesBelowFirst`). A heap that consumed an event
 * above its cursor passes that check for a later event whose
 * `consumedThrough` lies between the two, which the run consumed before the
 * event the heap already holds. The read cursor does lag the heap: the live
 * feed, a write's response and the caller's preload deliver events without
 * moving it. A cursor cannot be made from a position, so this reads the log
 * from the captured cursor to its end. When that returns the events up to the
 * heap's highest position and nothing else, the cursor after them is the
 * position. It is not when the log holds an event the heap has not consumed
 * (another writer's, since the capture) or the read stops short of the heap.
 *
 * A log whose ids are not positions carries no `consumedThrough`, and its
 * heap is delivered nothing between reads, so the captured position stands.
 */
export async function positionCoveringHeap(
  world: Awaited<ReturnType<typeof getWorld>>,
  runId: string,
  captured: CapturedLogPosition
): Promise<{ eventsCursor: string; eventCount: number } | undefined> {
  if (!captured.slotTracked) {
    return {
      eventsCursor: captured.eventsCursor,
      eventCount: captured.eventsThroughCursor,
    };
  }
  const tail = await listRunLogFrom(
    world,
    runId,
    captured.eventsCursor,
    SPEC_VERSION_SINGLE_ORCHESTRATOR
  );
  if (!tail.covered || tail.cursor === null) return undefined;
  if (tail.events.length === 0) {
    // Nothing above the cursor, so nothing in the heap is above it either.
    return {
      eventsCursor: captured.eventsCursor,
      eventCount: captured.eventsThroughCursor,
    };
  }
  const fed = captured.fedThroughSlot;
  if (fed === undefined) return undefined;
  // The tail must be the positions up to the heap's highest, one after the
  // other: an event above it is one the heap has not consumed, and a tail
  // that ends below it does not reach the heap.
  let previous: number | undefined;
  for (const event of tail.events) {
    const slot = eventIdToSlot(event.eventId);
    if (slot === null || slot > fed) return undefined;
    if (previous !== undefined && slot !== previous + 1) return undefined;
    previous = slot;
  }
  if (previous !== fed) return undefined;
  return {
    eventsCursor: tail.cursor,
    eventCount: fed - FIRST_EVENT_SLOT + 1,
  };
}
