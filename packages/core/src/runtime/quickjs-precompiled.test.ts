import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompactQuickJSEngine } from './quickjs-precompiled.js';

const engine = (version = 'compact:test'): CompactQuickJSEngine => ({
  version,
  modules: { quickjs: {}, extensions: {} },
});

describe('compact QuickJS selection', () => {
  let runtime: typeof import('./quickjs-precompiled.js');

  // The registrations live on `globalThis`, so drop them for each test.
  beforeEach(async () => {
    for (const key of Object.getOwnPropertySymbols(globalThis)) {
      if (/compactQuickJSEngine|PrecompiledModules/i.test(String(key))) {
        delete (globalThis as Record<symbol, unknown>)[key];
      }
    }
    vi.resetModules();
    runtime = await import('./quickjs-precompiled.js');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is off unless WORKFLOW_VM=quickjs-compact, whatever the build has', async () => {
    const loadEngine = vi.fn(async () => engine());
    runtime.setCompactQuickJSBuild('code', { loadEngine });
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    expect(await runtime.getCompactQuickJSEngine()).toBeUndefined();
    vi.stubEnv('WORKFLOW_VM', '');
    expect(await runtime.getCompactQuickJSEngine()).toBeUndefined();
    expect(loadEngine).not.toHaveBeenCalled();
  });

  it('loads the engine of the build once', async () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
    const loadEngine = vi.fn(async () => engine());
    runtime.setCompactQuickJSBuild('a', { loadEngine, image: 'image of a' });
    runtime.setCompactQuickJSBuild('b', { loadEngine });
    const [first, second] = await Promise.all([
      runtime.getCompactQuickJSEngine(),
      runtime.getCompactQuickJSEngine(),
    ]);
    expect(first?.version).toBe('compact:test');
    expect(second).toBe(first);
    expect(loadEngine).toHaveBeenCalledTimes(1);
    expect(runtime.getCompactWorkflowImage('a')).toBe('image of a');
    expect(runtime.getCompactWorkflowImage('b')).toBeUndefined();
  });

  it('tries again after the engine failed to load', async () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
    const loadEngine = vi
      .fn(async () => engine())
      .mockRejectedValueOnce(new Error('out of memory'));
    runtime.setCompactQuickJSBuild('code', { loadEngine });
    await expect(runtime.getCompactQuickJSEngine()).rejects.toThrow(
      'out of memory'
    );
    expect((await runtime.getCompactQuickJSEngine())?.version).toBe(
      'compact:test'
    );
  });

  it('throws when the deployment was built without it', async () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
    await expect(runtime.getCompactQuickJSEngine()).rejects.toThrow(
      'this deployment was built without it'
    );
  });

  it('throws when the host only has the stock engine', async () => {
    vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
    runtime.setPrecompiledQuickJSModules({ quickjs: {}, extensions: {} });
    runtime.setCompactQuickJSBuild('code', {
      loadEngine: async () => engine(),
    });
    await expect(runtime.getCompactQuickJSEngine()).rejects.toThrow(
      'only supplies the stock QuickJS modules'
    );
  });

  it('prefers an engine of the host, which needs no setting', async () => {
    runtime.setCompactQuickJSEngine(engine('compact:host'));
    expect((await runtime.getCompactQuickJSEngine())?.version).toBe(
      'compact:host'
    );
    expect(() => runtime.setCompactQuickJSEngine(engine('3.8.0'))).toThrow(
      'must start with compact:'
    );
  });

  it('warns once when the build has it and the process does not use it', () => {
    const warn = vi.fn();
    vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
    runtime.warnIfCompactQuickJSIsUnused(warn);
    expect(warn).not.toHaveBeenCalled();
    vi.stubEnv('WORKFLOW_VM', 'quickjs');
    runtime.warnIfCompactQuickJSIsUnused(warn);
    runtime.warnIfCompactQuickJSIsUnused(warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('WORKFLOW_VM is "quickjs"');
  });
});
