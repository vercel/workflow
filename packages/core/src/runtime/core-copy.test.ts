import { resetGlobalSingletonForTest } from '@workflow/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workflowCoreCopyMarker } from '../copy-marker.js';
import { version } from '../version.js';

/** Load a fresh copy of the module against fresh process-wide state. */
async function loadCoreCopy() {
  resetGlobalSingletonForTest('@workflow/core//loadedCopies', 1);
  vi.resetModules();
  return import('./core-copy.js');
}

describe('loaded @workflow/core copies', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Leave the process registry as a normal single-copy load would.
    await loadCoreCopy();
  });

  it('registers this copy at load', async () => {
    const { getLoadedWorkflowCoreVersions, workflowCoreVersion } =
      await loadCoreCopy();
    expect(workflowCoreVersion).toBe(version);
    expect(getLoadedWorkflowCoreVersions()).toEqual([version]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('reports a second release in the same process once', async () => {
    const { getLoadedWorkflowCoreVersions, registerWorkflowCoreCopy } =
      await loadCoreCopy();

    // Another copy of this release (a second bundler layer) is fine.
    registerWorkflowCoreCopy(workflowCoreCopyMarker(version), version);
    expect(console.error).not.toHaveBeenCalled();

    registerWorkflowCoreCopy(workflowCoreCopyMarker('5.7.0'), '5.7.0');
    registerWorkflowCoreCopy(workflowCoreCopyMarker('5.8.0'), '5.8.0');

    expect(console.error).toHaveBeenCalledTimes(1);
    const [message] = vi.mocked(console.error).mock.calls[0];
    expect(message).toContain('loaded more than one version of @workflow/core');
    expect(message).toContain('5.7.0');
    expect(message).toContain('CORRUPTED_EVENT_LOG');
    expect(getLoadedWorkflowCoreVersions()).toEqual(
      [version, '5.7.0', '5.8.0'].sort()
    );
  });
});
