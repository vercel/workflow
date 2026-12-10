import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import {
  _resetReplayTimeoutWarnCacheForTests,
  allowsSpeculativeDecisions,
  getMaxInlineSteps,
  getMaxQueueDeliveries,
  getReplayTimeoutMs,
  getRunAheadWaitWindowEndMs,
  isOptimisticBackgroundStartEnabled,
  isTurboFirstDeliveryAgeAdmitted,
  MAX_INLINE_STEPS,
  MAX_MAX_INLINE_STEPS,
  MAX_QUEUE_DELIVERIES,
  MAX_REPLAY_TIMEOUT_MS,
  MIN_MAX_INLINE_STEPS,
  MIN_REPLAY_TIMEOUT_MS,
  MIN_RUN_AHEAD_WAIT_ALLOWANCE_MS,
  neverAllowsSpeculativeDecisions,
  OPEN_WAIT_CLOCK_SKEW_MS,
  REPLAY_TIMEOUT_MS,
  SPECULATIVE_DECISIONS_CONTEXT_KEY,
  TURBO_FIRST_DELIVERY_MAX_AGE_MS,
} from './constants.js';
import { DEFAULT_WORKFLOW_VM } from './vm-mode.js';

describe('getReplayTimeoutMs', () => {
  const originalEnv = process.env.WORKFLOW_REPLAY_TIMEOUT_MS;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete process.env.WORKFLOW_REPLAY_TIMEOUT_MS;
    _resetReplayTimeoutWarnCacheForTests();
    warnSpy = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.WORKFLOW_REPLAY_TIMEOUT_MS;
    } else {
      process.env.WORKFLOW_REPLAY_TIMEOUT_MS = originalEnv;
    }
    warnSpy.mockRestore();
  });

  it('returns the default when the env var is unset', () => {
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns the default when the env var is empty', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '';
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns the default and warns when the env var is non-numeric', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = 'not-a-number';
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('not a positive finite number');
  });

  it('returns the default and warns when the env var is zero', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '0';
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('returns the default and warns when the env var is negative', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '-100';
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('clamps to MIN_REPLAY_TIMEOUT_MS and warns when below floor', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '5000';
    expect(getReplayTimeoutMs()).toBe(MIN_REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('below minimum');
  });

  it('clamps to MAX_REPLAY_TIMEOUT_MS and warns when above ceiling', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '9999999';
    expect(getReplayTimeoutMs()).toBe(MAX_REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('above maximum');
  });

  it('honors an in-range override without warning', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '600000';
    expect(getReplayTimeoutMs()).toBe(600_000);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('accepts the lower-bound value exactly without warning', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = String(MIN_REPLAY_TIMEOUT_MS);
    expect(getReplayTimeoutMs()).toBe(MIN_REPLAY_TIMEOUT_MS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('accepts the upper-bound value exactly without warning', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = String(MAX_REPLAY_TIMEOUT_MS);
    expect(getReplayTimeoutMs()).toBe(MAX_REPLAY_TIMEOUT_MS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('rejects Infinity and falls back to the default', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = 'Infinity';
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects NaN and falls back to the default', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = 'NaN';
    expect(getReplayTimeoutMs()).toBe(REPLAY_TIMEOUT_MS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('only warns once per distinct raw env var value', () => {
    process.env.WORKFLOW_REPLAY_TIMEOUT_MS = '5000';
    getReplayTimeoutMs();
    getReplayTimeoutMs();
    getReplayTimeoutMs();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

describe('getMaxInlineSteps', () => {
  const originalEnv = process.env.WORKFLOW_MAX_INLINE_STEPS;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete process.env.WORKFLOW_MAX_INLINE_STEPS;
    warnSpy = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.WORKFLOW_MAX_INLINE_STEPS;
    } else {
      process.env.WORKFLOW_MAX_INLINE_STEPS = originalEnv;
    }
    warnSpy.mockRestore();
  });

  it('returns the default when the env var is unset', () => {
    expect(getMaxInlineSteps()).toBe(MAX_INLINE_STEPS);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns a valid in-range override', () => {
    process.env.WORKFLOW_MAX_INLINE_STEPS = '5';
    expect(getMaxInlineSteps()).toBe(5);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('accepts the minimum (0 = every step is enqueued)', () => {
    process.env.WORKFLOW_MAX_INLINE_STEPS = String(MIN_MAX_INLINE_STEPS);
    expect(getMaxInlineSteps()).toBe(MIN_MAX_INLINE_STEPS);
  });

  it('clamps values above the maximum and warns', () => {
    process.env.WORKFLOW_MAX_INLINE_STEPS = String(MAX_MAX_INLINE_STEPS + 100);
    expect(getMaxInlineSteps()).toBe(MAX_MAX_INLINE_STEPS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default on a non-integer and warns', () => {
    process.env.WORKFLOW_MAX_INLINE_STEPS = '2.5';
    expect(getMaxInlineSteps()).toBe(MAX_INLINE_STEPS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default on a non-numeric value and warns', () => {
    process.env.WORKFLOW_MAX_INLINE_STEPS = 'lots';
    expect(getMaxInlineSteps()).toBe(MAX_INLINE_STEPS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default on a negative value', () => {
    process.env.WORKFLOW_MAX_INLINE_STEPS = '-1';
    expect(getMaxInlineSteps()).toBe(MAX_INLINE_STEPS);
  });
});

describe('getMaxQueueDeliveries', () => {
  const ENV = 'WORKFLOW_MAX_QUEUE_DELIVERIES';

  beforeEach(() => {
    delete process.env[ENV];
  });

  afterEach(() => {
    delete process.env[ENV];
  });

  it('returns the default when unset', () => {
    expect(getMaxQueueDeliveries()).toBe(MAX_QUEUE_DELIVERIES);
  });

  it('allows a stricter (lower) override', () => {
    process.env[ENV] = String(MAX_QUEUE_DELIVERIES - 1);
    expect(getMaxQueueDeliveries()).toBe(MAX_QUEUE_DELIVERIES - 1);
  });

  it('clamps an above-default override back to the retention-safe default', () => {
    // The delivery budget must stay within VQS message retention so the
    // handler-side failure path runs before the message expires; an override
    // may only lower it, never raise it.
    process.env[ENV] = String(MAX_QUEUE_DELIVERIES + 100);
    expect(getMaxQueueDeliveries()).toBe(MAX_QUEUE_DELIVERIES);
  });
});

describe('isOptimisticBackgroundStartEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is off unless set', () => {
    vi.stubEnv('WORKFLOW_OPTIMISTIC_BACKGROUND_START', '');
    expect(isOptimisticBackgroundStartEnabled()).toBe(false);
  });

  it.each(['1', 'true', 'TRUE'])('is on for %s', (value) => {
    vi.stubEnv('WORKFLOW_OPTIMISTIC_BACKGROUND_START', value);
    expect(isOptimisticBackgroundStartEnabled()).toBe(true);
  });

  it.each(['0', 'false', 'yes'])('is off for %s', (value) => {
    vi.stubEnv('WORKFLOW_OPTIMISTIC_BACKGROUND_START', value);
    expect(isOptimisticBackgroundStartEnabled()).toBe(false);
  });
});

describe('isTurboFirstDeliveryAgeAdmitted', () => {
  const now = 1_800_000_000_000;

  it('admits a message enqueued within the bound, including exactly at it', () => {
    expect(isTurboFirstDeliveryAgeAdmitted(new Date(now), now)).toBe(true);
    expect(
      isTurboFirstDeliveryAgeAdmitted(
        new Date(now - TURBO_FIRST_DELIVERY_MAX_AGE_MS),
        now
      )
    ).toBe(true);
  });

  it('refuses a message older than the bound', () => {
    expect(
      isTurboFirstDeliveryAgeAdmitted(
        new Date(now - TURBO_FIRST_DELIVERY_MAX_AGE_MS - 1),
        now
      )
    ).toBe(false);
  });

  it('admits a message whose enqueue time the queue does not report', () => {
    expect(isTurboFirstDeliveryAgeAdmitted(undefined, now)).toBe(true);
    expect(isTurboFirstDeliveryAgeAdmitted(new Date(Number.NaN), now)).toBe(
      true
    );
  });

  it('admits a message enqueued ahead of this clock', () => {
    expect(isTurboFirstDeliveryAgeAdmitted(new Date(now + 60_000), now)).toBe(
      true
    );
  });
});

describe('getRunAheadWaitWindowEndMs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('ends the allowance after now, or after the inline deadline once it passed', () => {
    expect(getRunAheadWaitWindowEndMs(1_000, 60_000)).toBe(
      1_000 + OPEN_WAIT_CLOCK_SKEW_MS
    );
    expect(getRunAheadWaitWindowEndMs(60_000, 1_000)).toBe(
      1_000 + OPEN_WAIT_CLOCK_SKEW_MS
    );
  });

  it('keeps the allowance at its floor when the skew setting is below it', () => {
    vi.stubEnv('WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS', '0');
    expect(getRunAheadWaitWindowEndMs(1_000, 60_000)).toBe(
      1_000 + MIN_RUN_AHEAD_WAIT_ALLOWANCE_MS
    );
    vi.stubEnv('WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS', '5000');
    expect(getRunAheadWaitWindowEndMs(1_000, 60_000)).toBe(6_000);
  });
});

describe('allowsSpeculativeDecisions', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const recorded = { workflowVm: DEFAULT_WORKFLOW_VM };

  it.each([
    { stamp: true, env: undefined, allowed: true },
    { stamp: true, env: '0', allowed: false },
    { stamp: false, env: '1', allowed: false },
    { stamp: undefined, env: '1', allowed: true },
    { stamp: undefined, env: undefined, allowed: false },
  ])('is $allowed for a run that records its engine, stamped $stamp, with env $env', ({
    stamp,
    env,
    allowed,
  }) => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', env);
    expect(
      allowsSpeculativeDecisions({
        ...recorded,
        ...(stamp !== undefined
          ? { [SPECULATIVE_DECISIONS_CONTEXT_KEY]: stamp }
          : {}),
      })
    ).toBe(allowed);
  });

  // A run with no recorded engine can change engines between deliveries,
  // and the engines read a marked log's clock differently.
  it.each([
    { stamp: true, env: undefined },
    { stamp: true, env: '1' },
    { stamp: undefined, env: '1' },
  ])('is false for a run that records no engine, stamped $stamp, with env $env', ({
    stamp,
    env,
  }) => {
    vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', env);
    expect(
      allowsSpeculativeDecisions(
        stamp !== undefined
          ? { [SPECULATIVE_DECISIONS_CONTEXT_KEY]: stamp }
          : undefined
      )
    ).toBe(false);
  });
});

describe('neverAllowsSpeculativeDecisions', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const recorded = { workflowVm: DEFAULT_WORKFLOW_VM };
  /** Whether the run decides ahead under each setting of the variable. */
  const allowedUnder = (context: Record<string, unknown> | undefined) =>
    [undefined, '0', '1'].map((env) => {
      vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', env);
      return allowsSpeculativeDecisions(context);
    });

  it.each([
    {
      run: 'started with them off',
      context: { ...recorded, [SPECULATIVE_DECISIONS_CONTEXT_KEY]: false },
    },
    {
      run: 'that records no engine',
      context: { [SPECULATIVE_DECISIONS_CONTEXT_KEY]: true },
    },
    { run: 'with no execution context', context: undefined },
  ])('is true for a run $run, which decides ahead under no setting of the variable', ({
    context,
  }) => {
    expect(neverAllowsSpeculativeDecisions(context)).toBe(true);
    expect(allowedUnder(context)).not.toContain(true);
  });

  it.each([
    {
      run: 'started with them on',
      context: { ...recorded, [SPECULATIVE_DECISIONS_CONTEXT_KEY]: true },
    },
    { run: 'that records an engine and no setting', context: recorded },
  ])('is false for a run $run, which decides ahead under some setting of the variable', ({
    context,
  }) => {
    expect(neverAllowsSpeculativeDecisions(context)).toBe(false);
    expect(allowedUnder(context)).toContain(true);
  });
});
