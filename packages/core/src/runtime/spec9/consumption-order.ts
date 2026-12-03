import { type Event, eventIdToSlot } from '@workflow/world';

/**
 * The order a workflow consumes a run's events in.
 *
 * That is slot order, with one exception. While the orchestrator runs ahead,
 * the workflow consumes an event of its own before the write commits, and
 * another writer (a `resumeHook()` caller, a background step) can commit an
 * event below it in the meantime. The workflow sees that event only
 * afterwards, so a replay that fed it at its slot would hand it to the
 * workflow earlier than the live run did, and could decide differently from
 * what the run already wrote.
 *
 * Each run-ahead write therefore carries `consumedThrough`: the highest slot
 * the orchestrator's log held a committed event at when the workflow
 * consumed that write (`consumedThroughNow` in `./delivery.ts`). An event
 * with no `consumedThrough` is consumed before the first marked event whose
 * mark is at or above its slot, and after every marked event before that
 * one:
 *
 * ```
 * slot             1  2  3  4  5  6  7
 * consumedThrough  -  -  -  3  -  3  -
 * consumed as      1  2  3  4  6  5  7
 * ```
 *
 * Slot 5 committed while the write that took slot 6 was in flight; the
 * workflow had consumed slot 6's event by then. Slot 7 has no marked event
 * above it and stays where it is.
 *
 * Marked events keep slot order among themselves (they are one writer's, in
 * decision order), and so do unmarked ones. An event at the tail with no
 * marked event above it is consumed last, which is where the live run
 * consumes it too if it has not yet.
 *
 * What the writer guarantees of its marks, and this order rests on:
 *
 * - a mark is below its event's slot, and marks never decrease along the
 *   log, so whether an unmarked event precedes a marked one depends on
 *   those two events alone. Adding events to a log therefore never changes
 *   the relative order of two it already held;
 * - a mark names only events the log held, so an event that reaches the
 *   orchestrator later sits after every marked event the workflow already
 *   consumed;
 * - a step's outcome names at least the step's own creation.
 *
 * The result is a pure function of the committed log, so every replay of it
 * agrees, and it only ever grows at its end for the orchestrator that
 * writes it. For another orchestrator, a marked event that commits later
 * can sit before unmarked events its session already consumed; the session
 * detects a log that does not extend its own and replays from cold
 * (`WorkflowSession.resume`), and its writes are fenced.
 *
 * Returns `events` itself when nothing is reordered.
 */
export function consumptionOrder(events: Event[]): Event[] {
  let lastMarked = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.consumedThrough !== undefined) {
      lastMarked = i;
      break;
    }
  }
  // Nothing below the last marked event can be moved by a mark it lacks.
  if (lastMarked < 0) return events;

  const slots: number[] = new Array(lastMarked + 1);
  for (let i = 0; i <= lastMarked; i++) {
    const slot = eventIdToSlot(events[i]!.eventId);
    // Marks only exist on slot-numbered runs.
    if (slot === null) return events;
    slots[i] = slot;
  }

  // For each event below the last marked one: whether the nearest marked
  // event above it was consumed before it.
  const deferred: boolean[] = new Array(lastMarked + 1).fill(false);
  let moved = false;
  let nextMark: number | undefined;
  for (let i = lastMarked; i >= 0; i--) {
    const mark = events[i]!.consumedThrough;
    if (mark !== undefined) {
      nextMark = mark;
    } else if (nextMark !== undefined && nextMark < slots[i]!) {
      deferred[i] = true;
      moved = true;
    }
  }
  if (!moved) return events;

  const ordered: Event[] = [];
  /** Deferred events not yet placed, in slot order. */
  let pending: Event[] = [];
  let pendingSlots: number[] = [];
  for (let i = 0; i <= lastMarked; i++) {
    const event = events[i]!;
    const mark = event.consumedThrough;
    if (mark !== undefined) {
      // What this event's mark covers was consumed before it.
      let covered = 0;
      while (covered < pending.length && pendingSlots[covered]! <= mark) {
        ordered.push(pending[covered]!);
        covered++;
      }
      if (covered > 0) {
        pending = pending.slice(covered);
        pendingSlots = pendingSlots.slice(covered);
      }
      ordered.push(event);
    } else if (deferred[i]) {
      pending.push(event);
      pendingSlots.push(slots[i]!);
    } else {
      // Not deferred: the next marked event's mark covers this slot, and so
      // every lower one still pending.
      for (const held of pending) ordered.push(held);
      pending = [];
      pendingSlots = [];
      ordered.push(event);
    }
  }
  for (const held of pending) ordered.push(held);
  for (let i = lastMarked + 1; i < events.length; i++) {
    ordered.push(events[i]!);
  }
  return ordered;
}

/**
 * {@link consumptionOrder} for one log read again as it grows: a delivery
 * orders its log on every pass, and reading each event's slot is most of what
 * an ordering costs. The returned function folds in only the events past the
 * ones it ordered last time, and starts over when the array it is handed is
 * not the last one with events added at its end (a reload, or a repair that
 * placed an event in the middle).
 *
 * Folding is possible because an ordering only changes at its end as the log
 * grows: everything up to the last marked event is settled, and only the
 * unmarked events behind it can still be consumed after a marked event that
 * commits later.
 *
 * Returns the array it was handed when nothing is reordered, like
 * {@link consumptionOrder}, and otherwise an array it keeps and extends on
 * the next call: a caller that holds on to an ordering copies it.
 */
export function createConsumptionOrderer(): (events: Event[]) => Event[] {
  /** The events folded so far, as the last array held them. */
  let folded: Event[] = [];
  /** The ordering, once an event moved; the folded events are it before. */
  let ordered: Event[] | undefined;
  /** How many events at the head of the ordering no later mark can move. */
  let settled = 0;
  /** Slots of the events behind the settled ones. */
  let unsettledSlots: number[] = [];
  /** Set on an event with no slot: such a log has no marks to order by. */
  let unordered = false;

  const extendsFolded = (events: Event[]): boolean => {
    if (events.length < folded.length) return false;
    for (let i = 0; i < folded.length; i++) {
      if (events[i] !== folded[i]) return false;
    }
    return true;
  };

  return (events) => {
    if (!extendsFolded(events)) {
      folded = [];
      ordered = undefined;
      settled = 0;
      unsettledSlots = [];
      unordered = false;
    }
    for (let i = folded.length; i < events.length; i++) {
      const event = events[i]!;
      folded.push(event);
      if (unordered) continue;
      const mark = event.consumedThrough;
      if (mark === undefined) {
        const slot = eventIdToSlot(event.eventId);
        if (slot === null) {
          unordered = true;
          ordered = undefined;
          continue;
        }
        unsettledSlots.push(slot);
        ordered?.push(event);
        continue;
      }
      // What the mark covers was consumed before this event, and the rest of
      // the unsettled events after it.
      let covered = 0;
      while (
        covered < unsettledSlots.length &&
        unsettledSlots[covered]! <= mark
      ) {
        covered++;
      }
      if (covered < unsettledSlots.length) {
        ordered ??= events.slice(0, i);
        ordered.splice(settled + covered, 0, event);
        unsettledSlots = unsettledSlots.slice(covered);
      } else {
        ordered?.push(event);
        unsettledSlots = [];
      }
      settled += covered + 1;
    }
    return ordered ?? events;
  };
}

/**
 * The position below the first of `events`, a contiguous run of a log in
 * slot order, or `undefined` when it is empty or not slot-numbered.
 */
export function slotBelowFirst(events: readonly Event[]): number | undefined {
  const first = events[0];
  const slot = first ? eventIdToSlot(first.eventId) : null;
  return slot === null ? undefined : slot - 1;
}

/**
 * Whether one of `events`, the run of a log above some position, carries a
 * `consumedThrough` below that position: it was consumed before an event at
 * or below it could have been, so a reader that consumed the log up to that
 * position in slot order did not consume it in consumption order. Marks never
 * decrease along a log, so the first marked event decides. Conservative: the
 * positions between the mark and the first event may all hold marked events
 * of the same writer, whose order the mark does not change.
 */
export function markReachesBelowFirst(events: readonly Event[]): boolean {
  const below = slotBelowFirst(events);
  if (below === undefined) return false;
  for (const event of events) {
    if (event.consumedThrough !== undefined) {
      return event.consumedThrough < below;
    }
  }
  return false;
}
