import { describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import {
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

// A delivery waiting in process for an inline step sets a timer for the
// earliest open wait. Node runs a timer longer than 2^31 - 1 ms (about 24.8
// days) after 1 ms, so a run holding a 30-day `sleep()` must not pass that
// deadline to `setTimeout` as it is: the delivery would wake every millisecond
// and log a `TimeoutOverflowWarning` each time.

const STEP_MS = 300;
registerStepFunction('long_wait_timer_step', async () => {
  await new Promise((resolve) => setTimeout(resolve, STEP_MS));
  return 'step finished';
});
const code = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("long_wait_timer_step");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    return await Promise.race([step(), sleep("30d").then(() => "deadline")]);
  }${registerWorkflow()}`;

describe.each([
  'node',
  'quickjs',
] as const)('a run holding a 30-day wait (%s engine)', (engine) => {
  it('waits for an inline step without waking every millisecond', async () => {
    const overflows: string[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === 'TimeoutOverflowWarning') {
        overflows.push(warning.message);
      }
    };
    process.on('warning', onWarning);
    try {
      const { world, start } = await setupOrchestratorRun(code, [], {}, engine);
      await world.deliver(start);
      await world.runUntilIdle(20);
      expect(await runResult(world)).toBe('step finished');
    } finally {
      process.off('warning', onWarning);
    }
    expect(overflows).toEqual([]);
  }, 20_000);
});
