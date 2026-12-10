import {
  SPEC_VERSION_LEGACY,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type World,
} from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import {
  forceClaimWakeKey,
  publishForceClaimVictimWake,
  republishOwedForceClaimVictimWakes,
} from './hook-wake.js';

vi.mock('../logger.js', () => ({
  runtimeLogger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

function worldWithQueue(queue: World['queue']): World {
  return { queue } as unknown as World;
}

describe('publishForceClaimVictimWake', () => {
  const hook = {
    hookId: 'hook_claimer',
    claimedFrom: {
      runId: 'wrun_victim',
      hookId: 'hook_victim',
      workflowName: 'victimWorkflow',
      deploymentId: 'dpl_victim',
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    },
  };

  it("publishes a plain invoke to the victim's queue, on its deployment, keyed by the claimer's hook", async () => {
    const queue = vi.fn().mockResolvedValue(undefined);
    const outcome = await publishForceClaimVictimWake(
      worldWithQueue(queue),
      'wrun_claimer',
      hook
    );
    expect(outcome).toBe('published');
    expect(queue).toHaveBeenCalledTimes(1);
    const [queueName, message, options] = queue.mock.calls[0];
    expect(queueName).toContain('victimWorkflow');
    expect(message).toEqual({
      runId: 'wrun_victim',
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    expect(options).toMatchObject({
      deploymentId: 'dpl_victim',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    // A wake carries no idempotency key.
    expect(options).not.toHaveProperty('idempotencyKey');
  });

  it("keys the wake by the claimer's hook when the victim is an older run", async () => {
    const queue = vi.fn().mockResolvedValue(undefined);
    await publishForceClaimVictimWake(worldWithQueue(queue), 'wrun_claimer', {
      ...hook,
      claimedFrom: {
        ...hook.claimedFrom,
        runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
      },
    });
    const [, message, options] = queue.mock.calls[0];
    expect(message).toEqual({
      runId: 'wrun_victim',
      runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
    });
    // An older run replays in full on every delivery, so the claimer's
    // republishes collapse into one wake.
    expect(options).toMatchObject({
      idempotencyKey: 'hook-force-claim-hook_claimer',
    });
  });

  it("leaves the routing hint off when the victim's version is unknown", async () => {
    const queue = vi.fn().mockResolvedValue(undefined);
    const { runSpecVersion: _unknown, ...claimedFrom } = hook.claimedFrom;
    await publishForceClaimVictimWake(worldWithQueue(queue), 'wrun_claimer', {
      ...hook,
      claimedFrom,
    });
    const [, message, options] = queue.mock.calls[0];
    // Routing reads the run instead of trusting a guessed version.
    expect(message).toEqual({ runId: 'wrun_victim' });
    // The transport still takes the legacy format every deployment reads.
    expect(options).toMatchObject({
      specVersion: SPEC_VERSION_LEGACY,
      idempotencyKey: 'hook-force-claim-hook_claimer',
    });
  });

  it('skips a hook that took nothing over, and a run taking over its own hook', async () => {
    const queue = vi.fn();
    expect(
      await publishForceClaimVictimWake(worldWithQueue(queue), 'wrun_x', {
        hookId: 'hook_x',
      })
    ).toBe('skipped');
    expect(
      await publishForceClaimVictimWake(
        worldWithQueue(queue),
        'wrun_victim',
        hook
      )
    ).toBe('skipped');
    expect(queue).not.toHaveBeenCalled();
  });

  it('retries a transport-shaped failure, then reports failure without throwing', async () => {
    const transient = Object.assign(new Error('boom'), { status: 503 });
    const queue = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce(undefined);
    expect(
      await publishForceClaimVictimWake(
        worldWithQueue(queue),
        'wrun_claimer',
        hook
      )
    ).toBe('published');
    expect(queue).toHaveBeenCalledTimes(2);

    const always = vi.fn().mockRejectedValue(transient);
    expect(
      await publishForceClaimVictimWake(
        worldWithQueue(always),
        'wrun_claimer',
        hook
      )
    ).toBe('failed');
    // Initial attempt + two retries.
    expect(always).toHaveBeenCalledTimes(3);
  });

  it('does not retry a definitive rejection', async () => {
    const definitive = Object.assign(new Error('nope'), {
      name: 'BadRequestError',
    });
    const queue = vi.fn().mockRejectedValue(definitive);
    expect(
      await publishForceClaimVictimWake(
        worldWithQueue(queue),
        'wrun_claimer',
        hook
      )
    ).toBe('failed');
    expect(queue).toHaveBeenCalledTimes(1);
  });
});

describe('forceClaimWakeKey', () => {
  it('keys one hook on its id, and a set on its members whatever their order', async () => {
    expect(await forceClaimWakeKey(['hook_a'])).toBe('hook-force-claim-hook_a');
    const set = await forceClaimWakeKey(['hook_a', 'hook_b', 'hook_c']);
    expect(await forceClaimWakeKey(['hook_c', 'hook_a', 'hook_b'])).toBe(set);
    // A subset or a superset is another key: a wake for one is never dropped
    // as a duplicate of a wake for the other.
    expect(await forceClaimWakeKey(['hook_a', 'hook_b'])).not.toBe(set);
    expect(
      await forceClaimWakeKey(['hook_a', 'hook_b', 'hook_c', 'hook_d'])
    ).not.toBe(set);
  });

  it('stays short for a set of long ids', async () => {
    const ids = Array.from(
      { length: 25 },
      (_, i) => `hook_${'x'.repeat(40)}${i}`
    );
    const key = await forceClaimWakeKey(ids);
    expect(key.length).toBeLessThan(100);
  });
});

describe('republishOwedForceClaimVictimWakes', () => {
  const created = (
    correlationId: string,
    victimRunId: string,
    runSpecVersion: number
  ) =>
    ({
      eventId: `evnt_${correlationId}`,
      runId: 'wrun_claimer',
      eventType: 'hook_created',
      correlationId,
      createdAt: new Date(),
      eventData: {
        token: `token_${correlationId}`,
        forceClaimedFrom: {
          runId: victimRunId,
          hookId: `victim_${correlationId}`,
          workflowName: 'victimWorkflow',
          runSpecVersion,
        },
      },
    }) as never;

  it('wakes each victim once for all the hooks taken from it', async () => {
    const queue = vi.fn().mockResolvedValue(undefined);
    const alreadyWoken = new Set<string>();
    await republishOwedForceClaimVictimWakes(
      worldWithQueue(queue),
      'wrun_claimer',
      [
        created('hook_a', 'wrun_old', SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM),
        created('hook_b', 'wrun_old', SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM),
        created('hook_c', 'wrun_new', SPEC_VERSION_SINGLE_ORCHESTRATOR),
        created('hook_d', 'wrun_new', SPEC_VERSION_SINGLE_ORCHESTRATOR),
        created('hook_e', 'wrun_lone', SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM),
      ],
      { alreadyWoken }
    );

    const wakes = new Map(
      queue.mock.calls.map(([, message, options]) => [
        (message as { runId: string }).runId,
        options as { idempotencyKey?: string },
      ])
    );
    expect(queue).toHaveBeenCalledTimes(3);
    // An older victim's wake is keyed on the set, as a transfer's live wake.
    expect(wakes.get('wrun_old')?.idempotencyKey).toBe(
      await forceClaimWakeKey(['hook_a', 'hook_b'])
    );
    expect(wakes.get('wrun_new')).not.toHaveProperty('idempotencyKey');
    expect(wakes.get('wrun_lone')?.idempotencyKey).toBe(
      await forceClaimWakeKey(['hook_e'])
    );
    expect([...alreadyWoken].sort()).toEqual([
      'hook_a',
      'hook_b',
      'hook_c',
      'hook_d',
      'hook_e',
    ]);

    // The same invocation does not wake them again.
    await republishOwedForceClaimVictimWakes(
      worldWithQueue(queue),
      'wrun_claimer',
      [created('hook_a', 'wrun_old', SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM)],
      { alreadyWoken }
    );
    expect(queue).toHaveBeenCalledTimes(3);
  });
});
