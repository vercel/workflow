import {
  EntityConflictError,
  FatalError,
  ThrottleError,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  type CreateEventRequest,
  type EventBatchResult,
  HOOK_TRANSFER_MAX_HOOKS,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type World,
} from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import { hookTransferSets, transferHookSet } from './hook-transfer.js';
import { forceClaimWakeKey } from './hook-wake.js';

vi.mock('../logger.js', () => ({
  runtimeLogger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('hookTransferSets', () => {
  interface Item {
    id: string;
    token: string;
    fromRunId?: string;
  }
  const item = (id: string, fromRunId?: string): Item => ({
    id,
    token: `token_${id}`,
    fromRunId,
  });
  const sets = (groups: Item[][]) =>
    hookTransferSets('wrun_self', groups, (it) => it).map((set) =>
      set.map((it) => it.id)
    );

  it('groups the creations that name the same other run, two or more', () => {
    expect(
      sets([
        [item('a', 'wrun_source')],
        [item('b', 'wrun_source')],
        [item('c', 'wrun_other')],
        [item('d')],
        [item('e', 'wrun_source')],
      ])
    ).toEqual([['a', 'b', 'e']]);
  });

  it('leaves out a token with more than one operation, and the run itself', () => {
    expect(
      sets([
        [item('a', 'wrun_source'), item('a2', 'wrun_source')],
        [item('b', 'wrun_source')],
        [item('c', 'wrun_self')],
        [item('d', 'wrun_self')],
      ])
    ).toEqual([]);
  });

  it('does not split a set larger than one transfer holds', () => {
    const groups = Array.from(
      { length: HOOK_TRANSFER_MAX_HOOKS + 1 },
      (_, i) => [item(`h${i}`, 'wrun_source')]
    );
    expect(sets(groups)).toEqual([]);
    expect(sets(groups.slice(0, HOOK_TRANSFER_MAX_HOOKS))).toHaveLength(1);
  });
});

describe('transferHookSet', () => {
  const victim = {
    runId: 'wrun_source',
    hookId: 'hook_victim',
    workflowName: 'source',
    runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  };
  const events: CreateEventRequest[] = ['a', 'b'].map((id) => ({
    eventType: 'hook_created',
    specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
    correlationId: `hook_${id}`,
    eventData: { token: `token_${id}`, force: { fromRunId: victim.runId } },
  }));
  const taken: EventBatchResult = {
    results: events.map((event) => ({
      status: 200,
      event: {
        ...event,
        runId: 'wrun_claimer',
        eventId: `evnt_${event.correlationId}`,
        createdAt: new Date(),
      } as never,
      hook: {
        hookId: event.correlationId!,
        claimedFrom: victim,
      } as never,
    })),
  };

  it('wakes the run the tokens were taken from once, keyed on the set', async () => {
    const queue = vi.fn().mockResolvedValue(undefined);
    const woken = new Set<string>();

    const outcomes = await transferHookSet({
      runId: 'wrun_claimer',
      events,
      write: async () => taken,
      world: { queue } as unknown as World,
      forceClaimVictimWakes: woken,
    });

    expect(outcomes).toEqual(['created', 'created']);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0]![1]).toMatchObject({ runId: victim.runId });
    expect(queue.mock.calls[0]![2]).toMatchObject({
      idempotencyKey: await forceClaimWakeKey(['hook_a', 'hook_b']),
    });
    expect([...woken]).toEqual(['hook_a', 'hook_b']);
  });

  it('wakes nobody when the transfer was refused', async () => {
    const queue = vi.fn();
    const refused: EventBatchResult = {
      results: taken.results.map((item) => ({
        status: 200,
        event: { ...item.event!, eventType: 'hook_conflict' } as never,
      })),
    };
    expect(
      await transferHookSet({
        runId: 'wrun_claimer',
        events,
        write: async () => refused,
        world: { queue } as unknown as World,
      })
    ).toEqual(['conflict', 'conflict']);
    expect(queue).not.toHaveBeenCalled();
  });

  it('reads a duplicate of a committed transfer as every hook existing', async () => {
    expect(
      await transferHookSet({
        runId: 'wrun_claimer',
        events,
        write: async () => {
          throw new EntityConflictError('already created');
        },
        world: {} as World,
      })
    ).toEqual(['exists', 'exists']);
  });

  it('rejects with a throttled write, so the whole set is retried', async () => {
    const throttled = new ThrottleError('slow down', { retryAfter: 1 });
    await expect(
      transferHookSet({
        runId: 'wrun_claimer',
        events,
        write: async () => {
          throw throttled;
        },
        world: {} as World,
      })
    ).rejects.toBe(throttled);
  });

  it('fails the run on a World validation failure', async () => {
    const error = await transferHookSet({
      runId: 'wrun_claimer',
      events,
      write: async () => {
        throw new WorkflowWorldError('Invalid hook transfer', { status: 400 });
      },
      world: {} as World,
    }).catch((err: unknown) => err);
    expect(FatalError.is(error)).toBe(true);
  });
});
