import {
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import type { getWorld } from '../world.js';

/** Events per page of the read that checks a captured heap's position. */
const TAIL_PAGE_LIMIT = 1000;

/** Where a captured QuickJS heap stood in the run's log. */
export interface CapturedLogPosition {
  /** The read cursor when the heap was captured. */
  eventsCursor: string;
  /** How many events that cursor covers. */
  eventsThroughCursor: number;
  /** Whether the log's event ids are positions. */
  slotTracked: boolean;
  /**
   * Whether the run's log can never hold a `consumedThrough` mark
   * (`neverAllowsSpeculativeDecisions`).
   */
  neverMarked: boolean;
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
 * from the captured cursor to its end, following every continuation, without
 * payloads. When that returns the events up to the heap's highest position
 * and nothing else, the cursor after them is the position. It is not when the
 * log holds an event the heap has not consumed (another writer's, since the
 * capture) or the read stops short of the heap, and the read ends at the
 * first event that shows either.
 *
 * A log whose ids are not positions carries no `consumedThrough`, and its
 * heap is delivered nothing between reads, so the captured position stands.
 * It also stands, without the read, for a run whose log can never hold a
 * mark (`neverMarked`): every replay of that log is in slot order, and
 * giving the heap an event it already consumed changes nothing.
 */
export async function positionCoveringHeap(
  world: Awaited<ReturnType<typeof getWorld>>,
  runId: string,
  captured: CapturedLogPosition
): Promise<{ eventsCursor: string; eventCount: number } | undefined> {
  if (!captured.slotTracked || captured.neverMarked) {
    return {
      eventsCursor: captured.eventsCursor,
      eventCount: captured.eventsThroughCursor,
    };
  }
  const fed = captured.fedThroughSlot;
  // The tail must be the positions up to the heap's highest, one after the
  // other: an event above it is one the heap has not consumed, and a tail
  // that ends below it does not reach the heap. Each page is checked as it
  // arrives, so a log that moved on costs one page of ids.
  let cursor = captured.eventsCursor;
  let previous: number | undefined;
  const requested = new Set<string>();
  for (;;) {
    requested.add(cursor);
    const page = await world.events.list({
      runId,
      pagination: {
        sortOrder: 'asc',
        cursor,
        // With nothing delivered above the cursor, one event settles it.
        limit: fed === undefined ? 1 : TAIL_PAGE_LIMIT,
      },
      resolveData: 'none',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    for (const event of page.data) {
      const slot = eventIdToSlot(event.eventId);
      if (fed === undefined || slot === null || slot > fed) return undefined;
      if (previous !== undefined && slot !== previous + 1) return undefined;
      previous = slot;
    }
    // Events without a cursor after them have no position to store.
    if (page.cursor == null && page.data.length > 0) return undefined;
    if (!page.hasMore) {
      cursor = page.cursor ?? cursor;
      break;
    }
    // The log goes on, on a page that may hold nothing (`EventListResponse`):
    // its end is the page that says so. A continuation that does not move
    // cannot show that end.
    if (page.cursor == null || requested.has(page.cursor)) return undefined;
    cursor = page.cursor;
  }
  if (previous === undefined) {
    // Nothing above the cursor, so nothing in the heap is above it either.
    return {
      eventsCursor: captured.eventsCursor,
      eventCount: captured.eventsThroughCursor,
    };
  }
  if (previous !== fed) return undefined;
  return {
    eventsCursor: cursor,
    eventCount: previous - FIRST_EVENT_SLOT + 1,
  };
}
