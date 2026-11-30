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
 * of a committed event the workflow had consumed when it consumed that write
 * (`consumedThroughNow` in `./delivery.ts`). An event that has no `consumedThrough`,
 * and sits above the mark of an event at a higher slot, was not consumed
 * before that event, so it is moved behind it:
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
 * The result is a pure function of the committed log, so every replay of it
 * agrees. It is also stable for the orchestrator that writes the marks: an
 * event it appends lands at the end of this order, because the mark it sends
 * names every committed event the order already holds. A log another
 * orchestrator extends can reorder what a session consumed, which the
 * session detects as a log that does not extend its own and replays from
 * cold (`WorkflowSession.resume`).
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
