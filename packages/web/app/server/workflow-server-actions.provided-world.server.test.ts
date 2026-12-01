// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@workflow/world-local', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@workflow/world-local')>();
  return { ...actual, createWorld: vi.fn(actual.createWorld) };
});

// The key `handler.js` registers `createWorkflowWebHandler({ world })` under.
const PROVIDED_WORLD_KEY = Symbol.for('@workflow/web//world');
const globals = globalThis as Record<symbol, unknown>;

describe('a World provided by the embedding application', () => {
  let actions: typeof import('./workflow-server-actions.server');
  let createWorld: typeof import('@workflow/world-local').createWorld;

  // Loading the server actions module takes seconds; see the queue-auth test.
  beforeAll(async () => {
    vi.stubEnv('WORKFLOW_TARGET_WORLD', 'local');
    ({ createWorld } = await import('@workflow/world-local'));
    actions = await import('./workflow-server-actions.server');
  }, 120_000);

  afterAll(() => {
    delete globals[PROVIDED_WORLD_KEY];
    vi.unstubAllEnvs();
  });

  it('replaces the World built from env vars, through a factory called once', async () => {
    const run = { runId: 'wrun_provided', status: 'running' };
    const world = {
      runs: { get: vi.fn(async () => run) },
    };
    const factory = vi.fn(async () => world);
    globals[PROVIDED_WORLD_KEY] = factory;

    const first = await actions.fetchRun({}, 'wrun_provided', 'none');
    const second = await actions.fetchRun({}, 'wrun_provided', 'none');

    expect(first).toMatchObject({ success: true, data: run });
    expect(second).toMatchObject({ success: true });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(world.runs.get).toHaveBeenCalledTimes(2);
    expect(createWorld).not.toHaveBeenCalled();
  });

  it('retries a factory that failed (async rejection or synchronous throw)', async () => {
    const world = { runs: { get: vi.fn(async () => ({ runId: 'r' })) } };
    const factory = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('sync init failure');
      })
      .mockRejectedValueOnce(new Error('pool not ready'))
      .mockResolvedValue(world);
    globals[PROVIDED_WORLD_KEY] = factory;

    expect(await actions.fetchRun({}, 'r', 'none')).toMatchObject({
      success: false,
    });
    expect(await actions.fetchRun({}, 'r', 'none')).toMatchObject({
      success: false,
    });
    expect(await actions.fetchRun({}, 'r', 'none')).toMatchObject({
      success: true,
    });
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('reports a custom backend in getPublicServerConfig when WORKFLOW_TARGET_WORLD is unset', async () => {
    vi.stubEnv('WORKFLOW_TARGET_WORLD', '');
    globals[PROVIDED_WORLD_KEY] = { runs: { get: vi.fn() } };
    try {
      const cfg = await actions.getPublicServerConfig();
      expect(cfg).toEqual({
        backendDisplayName: 'Custom',
        backendId: 'custom',
        publicEnv: {},
        sensitiveEnvKeys: [],
      });
    } finally {
      vi.stubEnv('WORKFLOW_TARGET_WORLD', 'local');
    }
  });
});
