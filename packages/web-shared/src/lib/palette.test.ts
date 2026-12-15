import { describe, expect, it } from 'vitest';
import { getSpanColors } from './palette';

describe('getSpanColors', () => {
  it('lets an exceptional state override the resource', () => {
    expect(getSpanColors('step', 'failed')).toBe(
      getSpanColors('run', 'failed')
    );
    expect(getSpanColors('run', 'cancelled')).toBe(
      getSpanColors('step', 'cancelled')
    );
  });

  it('keeps the resource colour for ordinary states', () => {
    expect(getSpanColors('step', 'succeeded')).toBe(getSpanColors('step'));
    expect(getSpanColors('run', 'running')).toBe(getSpanColors('run'));
    expect(getSpanColors('sleep', 'sleeping')).toBe(getSpanColors('sleep'));
    expect(getSpanColors('rate', 'waiting')).toBe(getSpanColors('rate'));
    expect(getSpanColors('rate', 'failed')).toBe(
      getSpanColors('step', 'failed')
    );
    expect(getSpanColors('lock', 'running')).toBe(getSpanColors('lock'));
    expect(getSpanColors('lock', 'failed')).toBe(
      getSpanColors('step', 'failed')
    );
    // A hold past its lease is a warning.
    expect(getSpanColors('lock', 'expired')).toBe(
      getSpanColors('step', 'retrying')
    );
  });

  it('draws a pending span and an unknown resource like a hook', () => {
    expect(getSpanColors('run', 'pending')).toBe(getSpanColors('hook'));
    expect(getSpanColors('event')).toBe(getSpanColors('hook'));
  });
});
