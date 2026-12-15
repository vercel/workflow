import { describe, expect, it } from 'vitest';
import { hookListEmptyMessage, hookListWindowLabel } from './hooks-table';

const pageInfo = (currentLookbackDays: number) => ({
  currentLookbackDays,
  maxLookbackDays: 30,
  currentWindowStart: '2026-06-23T00:00:00.000Z',
  maxWindowStart: '2026-06-01T00:00:00.000Z',
  upgradeAvailable: true,
});

describe('hookListWindowLabel', () => {
  it('names the lookback window the backend bounded the listing by', () => {
    expect(hookListWindowLabel(pageInfo(7))).toBe('Last 7 days');
    expect(hookListWindowLabel(pageInfo(1))).toBe('Last 1 day');
  });

  it('is null when the listing is not bounded by a window', () => {
    expect(hookListWindowLabel(undefined)).toBeNull();
  });
});

describe('hookListEmptyMessage', () => {
  it('names the window when the listing has one', () => {
    expect(hookListEmptyMessage('Last 7 days')).toBe(
      'No hooks found in the last 7 days.'
    );
    expect(hookListEmptyMessage(null)).toBe('No hooks found.');
  });
});
