import { type Event, FIRST_EVENT_SLOT, slotToEventId } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import type { getWorld } from '../world.js';
import {
  type CapturedLogPosition,
  positionCoveringHeap,
} from './snapshot-position.js';

type World = Awaited<ReturnType<typeof getWorld>>;

function event(eventId: string): Event {
  return {
    eventId,
    eventType: 'noop',
    runId: 'wrun_test',
    createdAt: new Date(0),
  } as unknown as Event;
}

/**
 * A World whose log holds `slots`, read in one page. Its cursors are the id
 * of the last event of a page, or `cursor` for every page when given.
 */
function worldHolding(slots: number[], options: { cursor?: null } = {}): World {
  return {
    events: {
      list: async ({ pagination }: { pagination?: { cursor?: string } }) => {
        const after = pagination?.cursor;
        const data = slots
          .map(slotToEventId)
          .filter((id) => after === undefined || id > after)
          .map(event);
        return {
          data,
          cursor:
            options.cursor === null ? null : (data.at(-1)?.eventId ?? null),
          hasMore: false,
        };
      },
    },
  } as unknown as World;
}

/** A heap captured with its cursor at `cursorSlot` after consuming `fed`. */
function captured(
  cursorSlot: number,
  fed: number | undefined
): CapturedLogPosition {
  return {
    eventsCursor: slotToEventId(cursorSlot),
    eventsThroughCursor: cursorSlot - FIRST_EVENT_SLOT + 1,
    slotTracked: true,
    fedThroughSlot: fed,
  };
}

const range = (first: number, last: number): number[] =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);

describe('positionCoveringHeap', () => {
  const first = FIRST_EVENT_SLOT;
  const cursorSlot = first + 3;
  const fed = cursorSlot + 4;

  it('keeps the captured position when the log ends at its cursor', async () => {
    const position = captured(cursorSlot, cursorSlot);
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, cursorSlot)),
        'wrun_test',
        position
      )
    ).toEqual({
      eventsCursor: position.eventsCursor,
      eventCount: position.eventsThroughCursor,
    });
  });

  it('moves the position up to the events the heap consumed above its cursor', async () => {
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, fed)),
        'wrun_test',
        captured(cursorSlot, fed)
      )
    ).toEqual({
      eventsCursor: slotToEventId(fed),
      eventCount: fed - first + 1,
    });
  });

  it('gives no position when the log holds an event the heap has not consumed', async () => {
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, fed + 1)),
        'wrun_test',
        captured(cursorSlot, fed)
      )
    ).toBeUndefined();
    // The heap consumed nothing this invocation, and the log moved on.
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, fed)),
        'wrun_test',
        captured(cursorSlot, undefined)
      )
    ).toBeUndefined();
  });

  it('gives no position when the read stops short of the heap', async () => {
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, fed - 1)),
        'wrun_test',
        captured(cursorSlot, fed)
      )
    ).toBeUndefined();
  });

  it('gives no position when the read skips a position', async () => {
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, fed).filter((slot) => slot !== fed - 1)),
        'wrun_test',
        captured(cursorSlot, fed)
      )
    ).toBeUndefined();
  });

  it('gives no position when the read returns no cursor for its events', async () => {
    expect(
      await positionCoveringHeap(
        worldHolding(range(first, fed), { cursor: null }),
        'wrun_test',
        captured(cursorSlot, fed)
      )
    ).toBeUndefined();
  });

  it('keeps the captured position of a log whose ids are not positions, without a read', async () => {
    const position: CapturedLogPosition = {
      eventsCursor: 'evnt_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      eventsThroughCursor: 7,
      slotTracked: false,
      fedThroughSlot: undefined,
    };
    const unread = {
      events: {
        list: async () => {
          throw new Error('read');
        },
      },
    } as unknown as World;
    expect(await positionCoveringHeap(unread, 'wrun_test', position)).toEqual({
      eventsCursor: position.eventsCursor,
      eventCount: position.eventsThroughCursor,
    });
  });
});
