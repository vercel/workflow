import { type Event, slotToEventId } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import {
  consumptionOrder,
  createConsumptionOrderer,
} from './consumption-order.js';

/** A log from `[slot, consumedThrough?]` pairs, in the order given. */
function log(...entries: [slot: number, consumedThrough?: number][]): Event[] {
  return entries.map(
    ([slot, consumedThrough]) =>
      ({
        eventId: slotToEventId(slot),
        eventType: 'noop',
        runId: 'wrun_test',
        createdAt: new Date(0),
        ...(consumedThrough !== undefined ? { consumedThrough } : {}),
      }) as unknown as Event
  );
}

const slots = (events: Event[]): number[] =>
  events.map((event) => Number(event.eventId.slice('evnt_'.length)));

describe('consumptionOrder', () => {
  it('returns the log itself when no event carries a mark', () => {
    const events = log([1], [2], [3]);
    expect(consumptionOrder(events)).toBe(events);
  });

  it('returns the log itself when every mark covers what is below it', () => {
    const events = log([1], [2], [3, 2], [4, 3], [5]);
    expect(consumptionOrder(events)).toBe(events);
  });

  it('moves an unmarked event behind the marked events decided without it', () => {
    // Slot 5 committed while the writes that took 6 and 7 were in flight.
    expect(
      slots(consumptionOrder(log([1], [2], [3], [4, 3], [5], [6, 3], [7, 3])))
    ).toEqual([1, 2, 3, 4, 6, 7, 5]);
  });

  it('places it before the first marked event that had consumed it', () => {
    expect(
      slots(
        consumptionOrder(log([1], [2], [3, 2], [4], [5, 2], [6, 4], [7, 6]))
      )
    ).toEqual([1, 2, 3, 5, 4, 6, 7]);
  });

  it('keeps moved events in slot order among themselves', () => {
    expect(
      slots(consumptionOrder(log([1], [2, 1], [3], [4], [5, 1], [6], [7, 1])))
    ).toEqual([1, 2, 5, 7, 3, 4, 6]);
  });

  it('releases moved events in steps as later marks cover them', () => {
    expect(
      slots(
        consumptionOrder(
          log([1], [2, 1], [3], [4, 1], [5], [6, 3], [7], [8, 7])
        )
      )
    ).toEqual([1, 2, 4, 3, 6, 5, 7, 8]);
  });

  it('puts a moved event before an unmarked one above every mark', () => {
    // Slot 6 is above the last marked event's mark too, but nothing marked
    // follows it: it is consumed at its slot, after the moved slot 3.
    expect(
      slots(consumptionOrder(log([1], [2, 1], [3], [4, 1], [5, 4], [6])))
    ).toEqual([1, 2, 4, 3, 5, 6]);
  });

  it('leaves the tail above the last marked event alone', () => {
    expect(slots(consumptionOrder(log([1], [2], [3, 1], [4], [5])))).toEqual([
      1, 3, 2, 4, 5,
    ]);
  });

  it('orders every unmarked event against every marked one by its mark', () => {
    // A small deterministic generator: the property is checked on many
    // logs, each with marks that never decrease, as one writer sends them.
    let seed = 0x2f6e2b1;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < 500; round++) {
      const length = 1 + Math.floor(random() * 24);
      const entries: [number, number?][] = [];
      let mark = 0;
      for (let slot = 1; slot <= length; slot++) {
        if (slot > 1 && random() < 0.4) {
          mark += Math.floor(random() * (slot - mark));
          entries.push([slot, mark]);
        } else {
          entries.push([slot]);
        }
      }
      const marks = new Map(entries.map(([slot, m]) => [slot, m]));
      const order = slots(consumptionOrder(log(...entries)));
      const at = new Map(order.map((slot, index) => [slot, index]));
      // Nothing lost or repeated.
      expect([...order].sort((a, b) => a - b)).toEqual(
        entries.map(([slot]) => slot)
      );
      const marked = order.filter((slot) => marks.get(slot) !== undefined);
      const unmarked = order.filter((slot) => marks.get(slot) === undefined);
      // Each kind keeps slot order.
      expect(marked).toEqual([...marked].sort((a, b) => a - b));
      expect(unmarked).toEqual([...unmarked].sort((a, b) => a - b));
      // An unmarked event precedes a marked one exactly when that event's
      // mark covers it.
      for (const m of marked) {
        for (const u of unmarked) {
          expect(at.get(u)! < at.get(m)!, `${u} before ${m} in ${order}`).toBe(
            u <= marks.get(m)!
          );
        }
      }
    }
  });

  it('leaves a log without slot ids alone', () => {
    const events = [
      { eventId: 'evnt_01HZZZZZZZZZZZZZZZZZZZZZZZ', eventType: 'noop' },
      {
        eventId: 'evnt_01HZZZZZZZZZZZZZZZZZZZZZZA',
        eventType: 'noop',
        consumedThrough: 0,
      },
    ] as unknown as Event[];
    expect(consumptionOrder(events)).toBe(events);
  });

  it('does not lose or repeat an event when marks are not monotonic', () => {
    const events = log([1], [2, 1], [3], [4, 3], [5], [6, 1], [7], [8, 2]);
    expect(slots(consumptionOrder(events)).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });
});

describe('createConsumptionOrderer', () => {
  /** Logs with marks that never decrease, as one writer sends them. */
  function* randomLogs(rounds: number): Generator<{
    entries: [number, number?][];
    random: () => number;
  }> {
    let seed = 0x51f15e;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let round = 0; round < rounds; round++) {
      const length = 1 + Math.floor(random() * 40);
      const entries: [number, number?][] = [];
      let mark = 0;
      for (let slot = 1; slot <= length; slot++) {
        if (slot > 1 && random() < 0.4) {
          mark += Math.floor(random() * (slot - mark));
          entries.push([slot, mark]);
        } else {
          entries.push([slot]);
        }
      }
      yield { entries, random };
    }
  }

  it('agrees with a fresh ordering at every length of a growing log', () => {
    for (const { entries, random } of randomLogs(500)) {
      const all = log(...entries);
      const order = createConsumptionOrderer();
      const held: Event[] = [];
      while (held.length < all.length) {
        const grow = 1 + Math.floor(random() * 5);
        held.push(...all.slice(held.length, held.length + grow));
        const fresh = consumptionOrder(held);
        const folded = order(held);
        expect(slots(folded)).toEqual(slots(fresh));
        expect(folded === held).toBe(fresh === held);
      }
    }
  });

  it('starts over when the log it is handed changed below its end', () => {
    for (const { entries, random } of randomLogs(200)) {
      const all = log(...entries);
      const order = createConsumptionOrderer();
      const cut = Math.floor(random() * all.length);
      const held = all.filter((_, index) => index !== cut);
      order(held);
      // The missing event arrives at its slot, in the same array.
      held.splice(cut, 0, all[cut]!);
      expect(slots(order(held))).toEqual(slots(consumptionOrder(all)));
      // And a different array holding the same events is ordered alike.
      expect(slots(order([...all]))).toEqual(slots(consumptionOrder(all)));
    }
  });

  it('leaves a log without slot ids alone', () => {
    const events = [
      { eventId: 'evnt_01HZZZZZZZZZZZZZZZZZZZZZZZ', eventType: 'noop' },
      { eventId: 'evnt_01HZZZZZZZZZZZZZZZZZZZZZZA', eventType: 'noop' },
    ] as unknown as Event[];
    const order = createConsumptionOrderer();
    expect(order(events)).toBe(events);
    events.push({
      eventId: 'evnt_01HZZZZZZZZZZZZZZZZZZZZZZB',
      eventType: 'noop',
    } as unknown as Event);
    expect(order(events)).toBe(events);
  });
});
