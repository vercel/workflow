import { RUN_ERROR_CODES } from '@workflow/errors';
import { describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { hydrateRunError } from '../../serialization.js';
import {
  dataOf,
  eventsOf,
  registerWorkflow,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

// A workflow that throws a thenable, or an error that cannot be serialized,
// still fails its run: the delivery records `run_failed` instead of waiting
// on the thenable forever or rejecting on the serializer and being redelivered.

const SETTLE_LIMIT_MS = 50;
registerStepFunction('thrown_thenable_step', async () => 'ok');

const notSettled = `Promise rejection: thrown thenable did not settle within ${SETTLE_LIMIT_MS}ms`;
const cases = [
  {
    name: 'a pending sleep',
    body: 'throw sleep("1h");',
    thenable: true,
    message: notSettled,
  },
  {
    name: 'an unawaited step',
    body: 'throw step();',
    thenable: true,
    message: notSettled,
  },
  {
    name: 'a thenable that never settles',
    body: 'throw { then() {} };',
    thenable: true,
    message: notSettled,
  },
  {
    name: 'a rejected promise',
    body: `const thrown = Promise.reject(new Error("outer", { cause: new Error("inner") }));
      thrown.catch(() => {});
      throw thrown;`,
    thenable: true,
    message: 'outer',
    cause: 'inner',
  },
  {
    name: 'an error whose cause cannot be serialized',
    body: `class ApiResponse { status = 503 }
      throw new Error("upstream returned 503", { cause: new ApiResponse() });`,
    message: 'upstream returned 503',
    cause: 'ApiResponse { status: 503 }',
  },
];

describe.each([
  'node',
  'quickjs',
] as const)('run failure for a thrown thenable (%s engine)', (engine) => {
  it.each(cases)('records run_failed for $name', async ({
    body,
    thenable,
    message,
    cause,
  }) => {
    vi.stubEnv('WORKFLOW_THROWN_THENABLE_TIMEOUT_MS', String(SETTLE_LIMIT_MS));
    try {
      const code = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("thrown_thenable_step");
        const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
        async function workflow() { ${body} }${registerWorkflow()}`;
      const { world, runId, start } = await setupOrchestratorRun(
        code,
        [],
        {},
        engine
      );

      await world.deliver(start);

      const [failed] = eventsOf(world, 'run_failed');
      expect(dataOf(failed)?.errorCode).toBe(RUN_ERROR_CODES.USER_ERROR);
      // QuickJS hands the host a description of a thrown non-Error, so only
      // the node engine sees the thenable itself.
      if (engine === 'quickjs' && thenable) return;
      const error = (await hydrateRunError(
        dataOf(failed)?.error as Uint8Array,
        runId,
        undefined
      )) as Error;
      expect(error.message).toBe(message);
      // QuickJS records its own copy of the error, without the cause.
      if (engine === 'node' && cause !== undefined) {
        expect((error.cause as Error).message).toBe(cause);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
