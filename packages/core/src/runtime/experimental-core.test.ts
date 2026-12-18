import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimentalCore } from './experimental-core.js';

const key = Symbol.for('@workflow/core//experimentalCore/v1');

describe('experimental delivery core selection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    undefined,
    '',
    'typescript',
  ])('uses normal spec routing for %s even with a host installed', (name) => {
    vi.stubEnv('WORKFLOW_EXPERIMENTAL_CORE', name);
    const load = vi.fn();
    vi.stubGlobal(key, { name: 'rust-wasm', load });
    expect(experimentalCore()).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });

  it('rejects unknown names and missing or mismatched preloads', () => {
    vi.stubEnv('WORKFLOW_EXPERIMENTAL_CORE', 'rust');
    expect(experimentalCore).toThrow(/Invalid WORKFLOW_EXPERIMENTAL_CORE/);
    vi.stubEnv('WORKFLOW_EXPERIMENTAL_CORE', 'rust-native');
    expect(experimentalCore).toThrow(/Missing experimental core host/);
    vi.stubGlobal(key, { name: 'rust-wasm', load: vi.fn() });
    expect(experimentalCore).toThrow(/Missing experimental core host/);
  });

  it.each([
    'rust-wasm',
    'rust-native',
  ])('only loads %s on specs 9–11 and surfaces a failed load', async (name) => {
    vi.stubEnv('WORKFLOW_EXPERIMENTAL_CORE', name);
    const load = vi.fn().mockRejectedValueOnce(Error('missing binary'));
    vi.stubGlobal(key, { name, load });
    const select = experimentalCore();
    if (!select) throw Error('unexpected TypeScript fallback');
    for (const spec of [8, 12, NaN]) {
      await expect(select(spec)).rejects.toThrow(/only supports spec 9/);
    }
    expect(load).not.toHaveBeenCalled();
    await expect(select(9)).rejects.toThrow('missing binary');
    await select(10);
    await select(11);
    expect(load).toHaveBeenCalledTimes(3);
  });
});
