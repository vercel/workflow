import { afterEach, expect, it, vi } from 'vitest';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { loadCompactQuickJSEngine } from '../compact-quickjs.js';
import { setCompactQuickJSBuild } from '../quickjs-precompiled.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
vi.mock('../get-port-lazy.js', () => ({ getPortLazy: async () => 3000 }));

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
});

it('leaves a run alone on a deployment built without the compact engine', async () => {
  vi.stubEnv('WORKFLOW_VM', 'quickjs-compact');
  const code = `async function workflow(x) { return x + 1; }${registerWorkflow()}`;
  const { world, start } = await setupOrchestratorRun(
    code,
    [41],
    {},
    'quickjs'
  );

  await expect(world.deliver(start)).rejects.toThrow(
    'this deployment was built without it'
  );
  expect(eventsOf(world, 'run_failed')).toEqual([]);

  // The queue delivers the message again, to a deployment that has it.
  setCompactQuickJSBuild(code, { loadEngine: loadCompactQuickJSEngine });
  await world.deliver(start);
  expect(await runResult(world)).toBe(42);
});
