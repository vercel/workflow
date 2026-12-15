import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../test-support/orchestrator-harness.js';
import * as assets from './quickjs-assets.js';
import {
  __clearCompiledQuickJSAssetsForTests,
  getQuickJSBaselineDictionary,
} from './quickjs-runtime.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

afterEach(() => {
  __clearCompiledQuickJSAssetsForTests();
  setWorld(undefined);
  vi.restoreAllMocks();
});

const code = `async function workflow() { return 42; }${registerWorkflow()}`;

describe.each([8, 9])('QuickJS asset delivery (spec %i)', (runSpecVersion) => {
  it('does not read engine files for Node runs', async () => {
    const read = vi.spyOn(assets, 'readQuickJSAssets');
    const loadAsset = vi.fn(async () => {
      throw new Error('unexpected engine read');
    });
    const { world, start } = await setupOrchestratorRun(
      code,
      [],
      { runSpecVersion },
      'node',
      { loadAsset }
    );
    await world.deliver(start);
    expect(await runResult(world)).toBe(42);
    expect(loadAsset).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    'missing',
    'stale',
  ])('redelivers a %s engine without failing the run', async (failure) => {
    const read = assets.readQuickJSAssets;
    const files = await read();
    // Simulate a standalone function with no node_modules fallback.
    vi.spyOn(assets, 'readQuickJSAssets').mockImplementation(async (loader) => {
      if (!loader) throw new Error('quickjs-wasi not installed');
      return read(loader);
    });
    let repaired = false;
    const { world, start } = await setupOrchestratorRun(
      code,
      [],
      { runSpecVersion },
      'quickjs',
      {
        loadAsset: async (name) => {
          if (!repaired && name === 'quickjs.wasm') {
            if (failure === 'missing') throw new Error('ENOENT: quickjs.wasm');
            return files['headers.so'];
          }
          return files[name];
        },
      }
    );
    await expect(world.deliver(start)).rejects.toThrow(
      /quickjs\.wasm.*not installed/
    );
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(world.held).toMatchObject([
      { messageId: start.messageId, deliveryCount: 2 },
    ]);
    repaired = true;
    await world.deliver(world.held[0]);
    expect(await runResult(world)).toBe(42);
    expect(eventsOf(world, 'run_completed')).toHaveLength(1);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
  });

  it('still records workflow errors as terminal failures', async () => {
    const { world, start } = await setupOrchestratorRun(
      `async function workflow() { throw Object.assign(new Error("application failure"), { name: "QuickJSAssetError" }); }${registerWorkflow()}`,
      [],
      { runSpecVersion },
      'quickjs'
    );
    await world.deliver(start);
    expect(eventsOf(world, 'run_failed')).toHaveLength(1);
    expect(world.held).toHaveLength(0);
  });
});

it('uses the verified installed engine when the route files are stale', async () => {
  const warn = vi.spyOn(runtimeLogger, 'warn');
  const { world, start } = await setupOrchestratorRun(code, [], {}, 'quickjs', {
    loadAsset: async () => new Uint8Array(1),
  });
  await world.deliver(start);
  expect(await runResult(world)).toBe(42);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('installed quickjs-wasi'),
    expect.objectContaining({ routeError: expect.any(Error) })
  );
});

it('rejects stale engine files and shares one verified load across bundles', async () => {
  const files = await assets.readQuickJSAssets();
  const stale = async (name: string) =>
    name === 'headers.so' ? files['url.so'] : files[name];
  await expect(assets.readQuickJSAssets(stale)).rejects.toThrow('headers.so');

  const load = vi.fn(async (name: string) => files[name]);
  const dictionaries = await Promise.all([
    getQuickJSBaselineDictionary('var a = 1;', 'a', load),
    getQuickJSBaselineDictionary('var b = 1;', 'b', load),
  ]);
  for (const dictionary of dictionaries) expect(dictionary).toBeDefined();
  expect(load.mock.calls.map(([name]) => name).sort()).toEqual(
    Object.keys(files).sort()
  );
});
