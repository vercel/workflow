import { RUN_ERROR_CODES } from '@workflow/errors';
import { describe, expect, it, vi } from 'vitest';
import { hydrateRunError } from '../../serialization.js';
import {
  dataOf,
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { unavailableGlobalMessage } from '../../unavailable-global-error.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

// A workflow bundle that needs a Node.js global the sandbox lacks fails its
// run with a ReferenceError whose message says to move the code into a step,
// whether the global is needed at module load or by the workflow function.

async function run(engine: 'node' | 'quickjs', code: string) {
  const { world, runId, start } = await setupOrchestratorRun(
    code + registerWorkflow(),
    [],
    {},
    engine
  );
  await world.deliver(start);
  return { world, runId };
}

async function runError(engine: 'node' | 'quickjs', code: string) {
  const { world, runId } = await run(engine, code);
  const [failed] = eventsOf(world, 'run_failed');
  expect(dataOf(failed)?.errorCode).toBe(RUN_ERROR_CODES.USER_ERROR);
  return (await hydrateRunError(
    dataOf(failed)?.error as Uint8Array,
    runId,
    undefined
  )) as Error;
}

describe.each([
  'node',
  'quickjs',
] as const)('run failure for an unavailable global (%s engine)', (engine) => {
  it.each([
    {
      name: 'at module load',
      code: 'var Subscriber = class extends EventTarget {}; async function workflow() { return 1; }',
      missing: 'EventTarget',
    },
    {
      name: 'in the workflow function',
      code: 'async function workflow() { return Buffer.alloc(1); }',
      missing: 'Buffer',
    },
  ])('names the fix when the global is used $name', async ({
    code,
    missing,
  }) => {
    const error = await runError(engine, code);
    expect(error.name).toBe('ReferenceError');
    expect(error.message).toBe(
      unavailableGlobalMessage('ReferenceError', `${missing} is not defined`)
    );
  });

  it('keeps the message of a ReferenceError for any other name', async () => {
    const error = await runError(
      engine,
      'async function workflow() { return notDeclared; }'
    );
    expect(error.message).toBe('notDeclared is not defined');
  });

  it('leaves the error a workflow catches as the engine wrote it', async () => {
    const { world } = await run(
      engine,
      'async function workflow() { try { new EventTarget(); } catch (e) { return e.message; } }'
    );
    expect(await runResult(world)).toBe('EventTarget is not defined');
  });
});
