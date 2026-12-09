import { LOCK_REFUSAL_CODES, WorkflowWorldError } from '@workflow/errors';
import type { World } from '@workflow/world';
import { describe, expect, it, vi } from 'vitest';
import { isReleaseAfterRunEnded } from './lock-wake.js';

const notHeld = new WorkflowWorldError('lock_1 does not hold fencing token 3', {
  status: 422,
  code: LOCK_REFUSAL_CODES.NOT_HELD,
});

const worldWithRun = (get: () => Promise<unknown>) =>
  ({ runs: { get: vi.fn(get) } }) as unknown as World;

describe('isReleaseAfterRunEnded', () => {
  it.each([
    'cancelled',
    'completed',
    'failed',
  ])('is true for a NOT_HELD release on a %s run', async (status) => {
    const world = worldWithRun(async () => ({ status }));
    expect(await isReleaseAfterRunEnded(world, 'wrun_1', notHeld)).toBe(true);
  });

  it('is false while the run is still running', async () => {
    const world = worldWithRun(async () => ({ status: 'running' }));
    expect(await isReleaseAfterRunEnded(world, 'wrun_1', notHeld)).toBe(false);
  });

  it('is false when the run cannot be read, so the refusal stands', async () => {
    const world = worldWithRun(async () => {
      throw new Error('unavailable');
    });
    expect(await isReleaseAfterRunEnded(world, 'wrun_1', notHeld)).toBe(false);
  });

  it('reads no run for any other refusal', async () => {
    const world = worldWithRun(async () => ({ status: 'cancelled' }));
    const unknown = new WorkflowWorldError('no lock_created', {
      status: 422,
      code: LOCK_REFUSAL_CODES.CALL_UNKNOWN,
    });
    expect(await isReleaseAfterRunEnded(world, 'wrun_1', unknown)).toBe(false);
    expect(await isReleaseAfterRunEnded(world, 'wrun_1', new Error('x'))).toBe(
      false
    );
    expect(world.runs.get).not.toHaveBeenCalled();
  });
});
