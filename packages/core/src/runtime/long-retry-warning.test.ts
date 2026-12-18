import { afterEach, describe, expect, it, vi } from 'vitest';
import { stepLogger } from '../logger.js';
import {
  LONG_RETRY_AFTER_WARNING_MS,
  warnIfLongRetryAfter,
} from './long-retry-warning.js';

const NOW = Date.UTC(2026, 0, 1);
const params = (delayMs: number) => ({
  workflowRunId: 'wrun_1',
  stepName: 'step//./src/workflows//poll',
  attempt: 2,
  retryAt: new Date(NOW + delayMs),
  nowMs: NOW,
});

describe('warnIfLongRetryAfter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns for a retry further out than the threshold', () => {
    const warn = vi.spyOn(stepLogger, 'warn').mockImplementation(() => {});
    expect(warnIfLongRetryAfter(params(LONG_RETRY_AFTER_WARNING_MS + 1))).toBe(
      true
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      workflowRunId: 'wrun_1',
      stepName: 'step//./src/workflows//poll',
      attempt: 2,
      retryAt: new Date(NOW + LONG_RETRY_AFTER_WARNING_MS + 1).toISOString(),
      retryAfterSeconds: Math.ceil((LONG_RETRY_AFTER_WARNING_MS + 1) / 1000),
    });
  });

  it.each([
    ['exactly the threshold', LONG_RETRY_AFTER_WARNING_MS],
    ['a short retry', 1000],
    ['a retry already due', -1000],
  ])('does not warn for %s', (_, delayMs) => {
    const warn = vi.spyOn(stepLogger, 'warn').mockImplementation(() => {});
    expect(warnIfLongRetryAfter(params(delayMs))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn for an invalid date', () => {
    const warn = vi.spyOn(stepLogger, 'warn').mockImplementation(() => {});
    expect(
      warnIfLongRetryAfter({ ...params(0), retryAt: new Date(Number.NaN) })
    ).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
