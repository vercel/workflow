import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

// A delivery waiting in process for an inline step sets a timer for the
// earliest open wait. Node runs a timer longer than 2^31 - 1 ms (about 24.8
// days) after 1 ms, so a run holding a 30-day `sleep()` must not pass that
// deadline to `setTimeout` as it is: the delivery would wake every millisecond
// and log a `TimeoutOverflowWarning` each time. A delivery that stops
// waiting must also clear that timer, or it holds the delivery in memory
// until it fires.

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
const hookCode = (
  token: string
) => `const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    const decision = createHook({ token: ${JSON.stringify(token)} });
    return await Promise.race([decision.then(() => "decided"), sleep("30d").then(() => "deadline")]);
  }${registerWorkflow()}`;
const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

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

  it('leaves no timer behind after lingering on a hook', async () => {
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS', '200');
    // Timers due a day or more ahead: only the wait for the 30-day deadline.
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const longTimers = new Set<ReturnType<typeof setTimeout>>();
    let longTimersSet = 0;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(callback, delay, ...args);
      if ((delay ?? 0) >= DAY_MS) {
        longTimers.add(handle);
        longTimersSet++;
      }
      return handle;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle?: ReturnType<typeof setTimeout>
    ) => {
      if (handle !== undefined) longTimers.delete(handle);
      realClearTimeout(handle);
    }) as typeof clearTimeout);

    const { world, start } = await setupOrchestratorRun(
      hookCode(`long-wait-hook-${engine}`),
      [],
      { subscribe: true },
      engine
    );
    await world.deliver(start);

    // The delivery waited in process for the deadline while it lingered on
    // the open hook, then suspended the run.
    expect(eventsOf(world, 'hook_created')).toHaveLength(1);
    expect(eventsOf(world, 'run_completed')).toHaveLength(0);
    expect(longTimersSet).toBeGreaterThan(0);
    expect(longTimers.size).toBe(0);
  }, 20_000);
});
