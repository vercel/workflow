import { afterEach, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

registerStepFunction('__builtin_response_text', async function (this: Body) {
  return this.text();
});
registerStepFunction('__builtin_response_json', async function (this: Body) {
  return this.json();
});
registerStepFunction(
  '__builtin_response_array_buffer',
  async function (this: Body) {
    return this.arrayBuffer();
  }
);

afterEach(() => setWorld(undefined));

it.each([
  [
    'Request',
    `new Request('https://example.test/', { method: 'POST', body: '42' })`,
  ],
  ['Response', `new Response('42')`],
])('reads a %s constructed inside a Node workflow through durable steps', async (_, expression) => {
  const { world } = await setupOrchestratorRun(
    `async function workflow() {
      const make = () => ${expression};
      return [
        await make().text(),
        await make().json(),
        Array.from(new Uint8Array(await make().arrayBuffer())),
        Array.from(await make().bytes()),
      ];
    }${registerWorkflow()}`,
    [],
    {},
    'node'
  );
  await world.runUntilIdle();
  expect(await runResult(world)).toEqual(['42', 42, [52, 50], [52, 50]]);
  expect(eventsOf(world, 'step_completed')).toHaveLength(4);
});
