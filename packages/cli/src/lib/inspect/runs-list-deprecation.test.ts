import { RUNS_LIST_DEPRECATION_WARNING_CODE } from '@workflow/world-vercel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { muteVercelRunsListDeprecationWarning } from './runs-list-deprecation.js';

describe('muteVercelRunsListDeprecationWarning', () => {
  const original = process.emitWarning;
  afterEach(() => {
    process.emitWarning = original;
  });

  it('drops only the Vercel runs.list deprecation warning, once installed', () => {
    const emitted = vi.fn();
    process.emitWarning = emitted as unknown as typeof process.emitWarning;

    muteVercelRunsListDeprecationWarning();
    muteVercelRunsListDeprecationWarning();

    process.emitWarning('runs.list is deprecated', {
      type: 'DeprecationWarning',
      code: RUNS_LIST_DEPRECATION_WARNING_CODE,
    });
    process.emitWarning(
      'positional form',
      'DeprecationWarning',
      RUNS_LIST_DEPRECATION_WARNING_CODE
    );
    process.emitWarning('something else', {
      type: 'DeprecationWarning',
      code: 'OTHER_CODE',
    });
    process.emitWarning('plain warning');

    expect(emitted).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveBeenNthCalledWith(1, 'something else', {
      type: 'DeprecationWarning',
      code: 'OTHER_CODE',
    });
    expect(emitted).toHaveBeenNthCalledWith(2, 'plain warning');
  });
});
