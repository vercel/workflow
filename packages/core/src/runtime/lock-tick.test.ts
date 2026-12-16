import { WorkflowWorldError } from '@workflow/errors';
import {
  LOCK_TICK_GRID_MS,
  type LockTickResult,
  SPEC_VERSION_LOCKS,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import { workflowEntrypoint } from '../runtime.js';
import {
  armLockTick,
  handleLockTick,
  sendLockTick,
  worldRunsLockTicks,
} from './lock-tick.js';
import { setWorld } from './world.js';

const T = 1_900_000_000_000; // on the grid
const TICK_QUEUE = '__wkf_workflow_$lock-ticks';

function tickWorld(answer: () => Promise<LockTickResult>) {
  const tick = vi.fn(answer);
  const queue = vi.fn(
    async (_name: string, _message: unknown, _opts?: unknown) => ({
      messageId: null,
    })
  );
  const world = {
    specVersion: SPEC_VERSION_LOCKS,
    capabilities: { lockTicks: true },
    locks: { tick },
    queue,
    getDeploymentId: async () => 'dpl_current',
  } as unknown as World;
  /** The lock tick sends, as (grid point, delay) from their options. */
  const rearms = () =>
    queue.mock.calls
      .filter(([name]) => name === TICK_QUEUE)
      .map(([, message, opts]) => ({ message, opts }));
  return { world, tick, queue, rearms };
}

const message = {
  __lockTick: true as const,
  id: 'lt:1',
  deploymentId: 'dpl_current',
};
const meta = { messageId: 'msg_1' };

beforeEach(() => {
  vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe('sendLockTick', () => {
  it('sends to this deployment’s lock tick queue, keyed by id and grid point', async () => {
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    await sendLockTick(world, { id: 'lt:1', at: T + 11_200 }, { now: () => T });
    expect(queue).toHaveBeenCalledWith(TICK_QUEUE, message, {
      deploymentId: 'dpl_current',
      idempotencyKey: `lock-tick:lt:1:${T + 15_000}`,
      delaySeconds: 15,
      specVersion: SPEC_VERSION_LOCKS,
    });
  });

  it('gives sends within one grid step one key, and a due tick no delay', async () => {
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    for (const at of [T + 100, T + 2_500, T + 5_000]) {
      await sendLockTick(world, { id: 'lt:1', at }, { now: () => T });
    }
    const keys = queue.mock.calls.map(
      ([, , opts]) => (opts as { idempotencyKey: string }).idempotencyKey
    );
    expect(new Set(keys)).toEqual(new Set([`lock-tick:lt:1:${T + 5_000}`]));
    await sendLockTick(world, { id: 'lt:1', at: T }, { now: () => T + 60_000 });
    expect(queue.mock.calls.at(-1)?.[2]).not.toHaveProperty('delaySeconds');
  });

  it('falls back to WORKFLOW_QUEUE_NAMESPACE when it is given no namespace', async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'custom');
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    await sendLockTick(world, { id: 'lt:1', at: T }, { now: () => T });
    expect(queue.mock.calls[0]?.[0]).toBe('__custom_wkf_workflow_$lock-ticks');
  });

  it('sends on the namespace it is given, with none or another in the env', async () => {
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    await sendLockTick(
      world,
      { id: 'lt:1', at: T },
      { namespace: 'app', now: () => T }
    );
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'other');
    await sendLockTick(
      world,
      { id: 'lt:1', at: T },
      { namespace: 'app', now: () => T }
    );
    expect(queue.mock.calls.map(([name]) => name)).toEqual([
      '__app_wkf_workflow_$lock-ticks',
      '__app_wkf_workflow_$lock-ticks',
    ]);
  });
});

describe('handleLockTick', () => {
  it('asks the World for the current deployment and wakes the runs it owes', async () => {
    const { world, tick, queue, rearms } = tickWorld(async () => ({
      lockHandoffs: [
        {
          runId: 'wrun_a',
          correlationId: 'lock_a',
          fencingToken: 3,
          deploymentId: 'dpl_old',
          workflowName: 'wf',
        },
        // Two calls of one run: one wake.
        {
          runId: 'wrun_a',
          correlationId: 'lock_b',
          fencingToken: 4,
          deploymentId: 'dpl_old',
          workflowName: 'wf',
        },
        { runId: 'wrun_c', correlationId: 'lock_c', fencingToken: 5 },
      ],
    }));
    await handleLockTick(world, message, meta, { now: () => T });
    expect(tick).toHaveBeenCalledWith({
      id: 'lt:1',
      deploymentId: 'dpl_current',
    });
    // Woken on their own deployment, as any handoff; the one whose workflow
    // name is unknown claims at its backstop.
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue).toHaveBeenCalledWith(
      '__wkf_workflow_wf',
      { runId: 'wrun_a', runSpecVersion: SPEC_VERSION_LOCKS },
      { deploymentId: 'dpl_old', specVersion: SPEC_VERSION_LOCKS }
    );
    // No `next`: the chain ends here.
    expect(rearms()).toEqual([]);
  });

  it('re-arms at the World’s next time when that is past the clock', async () => {
    const { world, rearms } = tickWorld(async () => ({
      lockHandoffs: [],
      next: { at: T + 12_000 },
    }));
    await handleLockTick(world, message, meta, { now: () => T });
    expect(rearms()).toEqual([
      {
        message,
        opts: expect.objectContaining({
          idempotencyKey: `lock-tick:lt:1:${T + 15_000}`,
          delaySeconds: 15,
        }),
      },
    ]);
  });

  it('re-arms from the clock, past a tick already coalesced into this delivery', async () => {
    // This delivery is the tick for T. The tick for T + grid became visible
    // while it ran and was coalesced into it: the re-run happens past it. A
    // re-arm at "own point + grid" would repeat that tick's key and be
    // dropped; the clock puts it past.
    const { world, rearms } = tickWorld(async () => ({
      lockHandoffs: [],
      next: { at: T + LOCK_TICK_GRID_MS },
    }));
    await handleLockTick(world, message, meta, {
      now: () => T + LOCK_TICK_GRID_MS + 300,
    });
    expect(rearms()[0]?.opts).toMatchObject({
      idempotencyKey: `lock-tick:lt:1:${T + 2 * LOCK_TICK_GRID_MS}`,
    });
  });

  it('never re-arms its own grid point when delivered just before it', async () => {
    const { world, rearms } = tickWorld(async () => ({
      lockHandoffs: [],
      next: { at: T },
    }));
    // The receiving clock is a few ms behind the sender's.
    await handleLockTick(world, message, meta, { now: () => T - 5 });
    expect(rearms()[0]?.opts).toMatchObject({
      idempotencyKey: `lock-tick:lt:1:${T + LOCK_TICK_GRID_MS}`,
    });
  });

  it('acknowledges a tick the World refuses with a 400, and logs it', async () => {
    const error = vi.spyOn(runtimeLogger, 'error').mockImplementation(() => {});
    const { world, rearms } = tickWorld(async () => {
      throw new WorkflowWorldError('bad lock tick id', { status: 400 });
    });
    await expect(
      handleLockTick(world, message, meta, { now: () => T })
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('refused a lock tick'),
      expect.objectContaining({ lockTickId: 'lt:1' })
    );
    expect(rearms()).toEqual([]);
  });

  it('throws a transient failure so the queue delivers the tick again', async () => {
    const { world, rearms } = tickWorld(async () => {
      throw new WorkflowWorldError('busy', { status: 503 });
    });
    await expect(
      handleLockTick(world, message, meta, { now: () => T })
    ).rejects.toThrow('busy');
    expect(rearms()).toEqual([]);

    const network = tickWorld(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(
      handleLockTick(network.world, message, meta, { now: () => T })
    ).rejects.toThrow('fetch failed');
  });

  it('throws when the re-arm fails, before the message is acknowledged', async () => {
    const { world, queue } = tickWorld(async () => ({
      lockHandoffs: [],
      next: { at: T + 5_000 },
    }));
    queue.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(
      handleLockTick(world, message, meta, { now: () => T })
    ).rejects.toThrow('queue unavailable');
  });

  it('re-arms and wakes on the namespace it is given, not the env’s', async () => {
    const { world, queue } = tickWorld(async () => ({
      lockHandoffs: [
        {
          runId: 'wrun_a',
          correlationId: 'lock_a',
          fencingToken: 3,
          deploymentId: 'dpl_old',
          workflowName: 'wf',
        },
      ],
      next: { at: T + 5_000 },
    }));
    await handleLockTick(world, message, meta, {
      namespace: 'app',
      now: () => T,
    });
    expect(queue.mock.calls.map(([name]) => name).sort()).toEqual([
      '__app_wkf_workflow_$lock-ticks',
      '__app_wkf_workflow_wf',
    ]);
  });

  it('acknowledges a tick on a World that runs none', async () => {
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { world, tick } = tickWorld(async () => ({ lockHandoffs: [] }));
    await handleLockTick(
      { ...world, capabilities: {} } as World,
      message,
      meta
    );
    expect(tick).not.toHaveBeenCalled();
  });
});

describe('armLockTick', () => {
  it('arms on the namespace it is given', async () => {
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    await armLockTick(world, { id: 'lt:1', at: T }, {}, 'app');
    expect(queue.mock.calls[0]?.[0]).toBe('__app_wkf_workflow_$lock-ticks');
  });

  it('logs and throws a failed arm, so the delivery is retried', async () => {
    const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    queue.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(
      armLockTick(world, { id: 'lt:1', at: T }, { workflowRunId: 'wrun_1' })
    ).rejects.toThrow('queue unavailable');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('the delivery will be retried'),
      expect.objectContaining({ lockTickId: 'lt:1', workflowRunId: 'wrun_1' })
    );
    warn.mockRestore();
  });

  it('does nothing on a World without the capability', async () => {
    const { world, queue } = tickWorld(async () => ({ lockHandoffs: [] }));
    const without = { ...world, capabilities: {} } as World;
    expect(worldRunsLockTicks(without)).toBe(false);
    expect(worldRunsLockTicks({ capabilities: { lockTicks: true } })).toBe(
      false
    );
    await armLockTick(without, { id: 'lt:1', at: T });
    expect(queue).not.toHaveBeenCalled();
  });
});

describe('the flow route', () => {
  it('runs a delivery on the lock tick queue as a tick, and nothing of a run', async () => {
    const { world, tick } = tickWorld(async () => ({ lockHandoffs: [] }));
    const runsGet = vi.fn();
    let deliver:
      | ((message: unknown, meta: Record<string, unknown>) => Promise<unknown>)
      | undefined;
    Object.assign(world, {
      runs: { get: runsGet },
      createQueueHandler: (
        _prefix: string,
        handler: (
          message: unknown,
          meta: Record<string, unknown>
        ) => Promise<unknown>
      ) => {
        deliver = handler;
        return async () => new Response(null, { status: 204 });
      },
    });
    setWorld(world);
    await workflowEntrypoint('')(
      new Request('https://app/.well-known/workflow/v1/flow', {
        method: 'POST',
      })
    );
    await deliver?.(message, {
      queueName: TICK_QUEUE,
      messageId: 'msg_1',
      attempt: 1,
    });
    expect(tick).toHaveBeenCalledWith({
      id: 'lt:1',
      deploymentId: 'dpl_current',
    });
    expect(runsGet).not.toHaveBeenCalled();

    // A malformed one is dropped, and still reads no run.
    const error = vi.spyOn(runtimeLogger, 'error').mockImplementation(() => {});
    await deliver?.(
      { __lockTick: true, id: 'a b' },
      { queueName: TICK_QUEUE, messageId: 'msg_2', attempt: 1 }
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('malformed lock tick'),
      expect.anything()
    );
    expect(tick).toHaveBeenCalledTimes(1);
    expect(runsGet).not.toHaveBeenCalled();
  });

  it('re-arms a tick and wakes on the namespace it was built with, with none in the env', async () => {
    const { world, queue } = tickWorld(async () => ({
      lockHandoffs: [
        {
          runId: 'wrun_a',
          correlationId: 'lock_a',
          fencingToken: 3,
          deploymentId: 'dpl_old',
          workflowName: 'wf',
        },
      ],
      next: { at: T + 5_000 },
    }));
    let deliver:
      | ((message: unknown, meta: Record<string, unknown>) => Promise<unknown>)
      | undefined;
    let consumed: string | undefined;
    Object.assign(world, {
      createQueueHandler: (
        prefix: string,
        handler: (
          message: unknown,
          meta: Record<string, unknown>
        ) => Promise<unknown>
      ) => {
        consumed = prefix;
        deliver = handler;
        return async () => new Response(null, { status: 204 });
      },
    });
    setWorld(world);
    // As a generated route passes it: resolved at build time.
    await workflowEntrypoint('', { namespace: 'app' })(
      new Request('https://app/.well-known/workflow/v1/flow', {
        method: 'POST',
      })
    );
    expect(consumed).toBe('__app_wkf_workflow_');
    await deliver?.(message, {
      queueName: '__app_wkf_workflow_$lock-ticks',
      messageId: 'msg_1',
      attempt: 1,
    });
    expect(queue.mock.calls.map(([name]) => name).sort()).toEqual([
      '__app_wkf_workflow_$lock-ticks',
      '__app_wkf_workflow_wf',
    ]);
  });
});
