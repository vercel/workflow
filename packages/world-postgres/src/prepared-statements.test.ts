import { describe, expect, it, vi } from 'vitest';
import type { Drizzle } from './drizzle/index.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
} from './storage.js';

function createTrackingDrizzle() {
  const prepareCalls: string[] = [];
  const limitCalls: number[] = [];

  const makeChain = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      limit: (n: number) => {
        limitCalls.push(n);
        return Object.assign(Promise.resolve([] as unknown[]), {
          prepare: (name: string) => {
            prepareCalls.push(name);
            return { execute: vi.fn(async () => []) };
          },
        });
      },
    };
    return chain;
  };

  const drizzle = {
    select: () => makeChain(),
    transaction: async <T>(fn: (tx: Drizzle) => Promise<T>) => fn(drizzle),
  } as unknown as Drizzle;

  return { drizzle, prepareCalls, limitCalls };
}

describe('storage preparedStatements option', () => {
  it('registers named prepared statements by default', () => {
    const { drizzle, prepareCalls } = createTrackingDrizzle();
    createRunsStorage(drizzle);
    createEventsStorage(drizzle);
    createHooksStorage(drizzle);

    expect(prepareCalls).toEqual([
      'workflow_runs_get',
      'events_get_run_for_validation',
      'events_get_step_for_validation',
      'events_get_hook_by_token',
      'events_get_hook_created_for_run_correlation',
      'workflow_hooks_get_by_token',
    ]);
  });

  it('skips named prepared statements and executes plain queries when preparedStatements is false', async () => {
    const { drizzle, prepareCalls, limitCalls } = createTrackingDrizzle();
    const runs = createRunsStorage(drizzle, undefined, {
      preparedStatements: false,
    });
    const events = createEventsStorage(drizzle, { preparedStatements: false });
    const hooks = createHooksStorage(drizzle, { preparedStatements: false });

    expect(prepareCalls).toEqual([]);

    await expect(runs.get('wrun_missing')).rejects.toThrow();
    await expect(hooks.getByToken('tok_missing')).rejects.toThrow();
    // Exercise events.create validation lookup (unfenced and fenced
    // transactional `createUnfencedEventsStorage(tx, ...)` paths).
    await expect(
      events.create('wrun_missing', {
        eventType: 'step_created',
        specVersion: 2,
        correlationId: 'step_1',
        eventData: { stepName: 'test', input: new Uint8Array() },
      })
    ).rejects.toThrow();
    await expect(
      events.create(
        'wrun_missing',
        {
          eventType: 'step_created',
          specVersion: 2,
          correlationId: 'step_2',
          eventData: { stepName: 'test', input: new Uint8Array() },
        },
        { expectedSeqInBand: 0 }
      )
    ).rejects.toThrow();

    expect(prepareCalls).toEqual([]);
    expect(limitCalls.length).toBeGreaterThanOrEqual(4);
  });
});
