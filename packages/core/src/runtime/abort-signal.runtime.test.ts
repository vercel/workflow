import { afterEach, expect, it, vi } from 'vitest';
import {
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../test-support/orchestrator-harness.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
afterEach(() => setWorld(undefined));

it.each([
  'node',
  'quickjs',
] as const)('supports instanceof AbortSignal in %s workflows', async (engine) => {
  const code = `async function workflow() {
    const controller = new AbortController();
    const combined = AbortSignal.any([controller.signal]);
    controller.abort("stop");
    let illegal = false;
    try { new AbortSignal(); } catch (e) { illegal = e instanceof TypeError; }
    return [controller.signal instanceof AbortSignal, AbortSignal.abort() instanceof AbortSignal,
      combined instanceof AbortSignal, combined.reason, ({}) instanceof AbortSignal, illegal];
  }${registerWorkflow()}`;
  const { world } = await setupOrchestratorRun(code, [], {}, engine);
  await world.runUntilIdle();
  expect(await runResult(world)).toEqual([
    true,
    true,
    true,
    'stop',
    false,
    true,
  ]);
});
