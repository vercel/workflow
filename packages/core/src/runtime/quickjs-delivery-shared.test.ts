import { RUN_ERROR_CODES } from '@workflow/errors';
import type { Event } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import { listRunLogFrom } from './quickjs-delivery-shared.js';
import type { getWorld } from './world.js';

type World = Awaited<ReturnType<typeof getWorld>>;
type Page = { ids: string[]; cursor: string | null; hasMore: boolean };

/**
 * A World that answers each read after `cursor` with the page stored for it.
 * The first read takes `first` when given, and the page stored for `''`
 * otherwise.
 */
function worldPaging(
  pages: Record<string, Page>,
  first?: Page
): {
  world: World;
  cursors: (string | undefined)[];
} {
  const cursors: (string | undefined)[] = [];
  const world = {
    events: {
      list: async ({ pagination }: { pagination?: { cursor?: string } }) => {
        cursors.push(pagination?.cursor);
        const page =
          pagination?.cursor === undefined && first
            ? first
            : pages[pagination?.cursor ?? ''];
        if (!page) throw new Error('read past the stored pages');
        return {
          data: page.ids.map((eventId) => ({ eventId }) as Event),
          cursor: page.cursor,
          hasMore: page.hasMore,
        };
      },
    },
  } as unknown as World;
  return { world, cursors };
}

// @lat: [[testing#Testing#Speculative decisions#QuickJS log read across an empty page]]
describe('listRunLogFrom', () => {
  it('follows a page that holds nothing and says more follows', async () => {
    const { world, cursors } = worldPaging({
      '': { ids: ['a'], cursor: 'a', hasMore: true },
      a: { ids: [], cursor: 'opaque', hasMore: true },
      opaque: { ids: ['b'], cursor: 'b', hasMore: false },
      b: { ids: [], cursor: null, hasMore: false },
    });
    const read = await listRunLogFrom(world, 'wrun_test', null);
    expect(read.events.map((e) => e.eventId)).toEqual(['a', 'b']);
    expect(read.cursor).toBe('b');
    expect(read.covered).toBe(true);
    expect(cursors).toEqual([undefined, 'a', 'opaque', 'b']);
  });

  it.each([
    ['has no cursor', null],
    ['repeats a cursor', 'a'],
  ])('fails when a page that says more follows %s', async (_, cursor) => {
    const { world } = worldPaging({
      '': { ids: ['a'], cursor: 'a', hasMore: true },
      a: { ids: [], cursor, hasMore: true },
    });
    await expect(
      listRunLogFrom(world, 'wrun_test', null)
    ).rejects.toMatchObject({ code: RUN_ERROR_CODES.WORLD_CONTRACT_ERROR });
  });

  it('asks with an empty-string cursor', async () => {
    const { world, cursors } = worldPaging(
      {
        '': { ids: [], cursor: 'b', hasMore: true },
        b: { ids: ['b'], cursor: null, hasMore: false },
      },
      { ids: ['a'], cursor: '', hasMore: true }
    );
    const read = await listRunLogFrom(world, 'wrun_test', null);
    expect(read.events.map((e) => e.eventId)).toEqual(['a', 'b']);
    expect(cursors).toEqual([undefined, '', 'b']);
  });

  it('ends at a page that holds nothing and says nothing follows', async () => {
    const { world, cursors } = worldPaging({
      a: { ids: [], cursor: null, hasMore: false },
    });
    const read = await listRunLogFrom(world, 'wrun_test', 'a');
    expect(read.events).toEqual([]);
    expect(read.cursor).toBe('a');
    expect(cursors).toEqual(['a']);
  });
});
