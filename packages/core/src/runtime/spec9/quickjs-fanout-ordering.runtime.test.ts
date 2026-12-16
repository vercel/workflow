/**
 * Verifies spec 9 QuickJS fan-out ordering and inline creation batching:
 * 1. On a fan-out wider than `MAX_IN_BAND_CREATION_BATCH_EVENTS` (64), inline
 *    steps lead batch 0 alongside background `step_created` events, and inline
 *    bodies start BEFORE later background batches finish.
 * 2. On a non-inert multi-step inline boundary (e.g. steps alongside a sleep),
 *    inline `step_started` events are written in a single `createBatch` call
 *    rather than N serialized single writes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

const bodyOrderLog: string[] = [];
let onBodyEntered: ((label: string) => void) | undefined;

registerStepFunction('qjs_fanout_step', async (label: string) => {
  bodyOrderLog.push(label);
  onBodyEntered?.(label);
  return `done:${label}`;
});

const FANOUT_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const step = useStep("qjs_fanout_step");
  async function workflow(width) {
    const promises = [];
    for (let i = 0; i < width; i++) {
      promises.push(step("branch-" + i));
    }
    return await Promise.all(promises);
  }${registerWorkflow()}
`;

const NON_INERT_INLINE_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const step = useStep("qjs_fanout_step");
  async function workflow() {
    const results = await Promise.all([
      step("s0"),
      step("s1"),
      step("s2"),
      step("s3"),
      sleep("20ms"),
    ]);
    return results.slice(0, 4);
  }${registerWorkflow()}
`;

beforeEach(() => {
  bodyOrderLog.length = 0;
  onBodyEntered = undefined;
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
});

afterEach(() => {
  onBodyEntered = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe('spec 9 QuickJS fan-out ordering', () => {
  it('commits inline starts in the first batch and starts inline bodies before later background batches finish', async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '4');
    const width = 80;
    let resolveBodyStarted!: () => void;
    const bodyStarted = new Promise<void>((resolve) => {
      resolveBodyStarted = resolve;
    });
    let currentWorld:
      | Awaited<ReturnType<typeof setupOrchestratorRun>>['world']
      | undefined;
    let secondBatchWaitedForBody = false;
    const { world, start } = await setupOrchestratorRun(
      FANOUT_WORKFLOW,
      [width],
      {
        queueBatch: true,
        async beforeCreate(_data, _params, source) {
          if (
            !secondBatchWaitedForBody &&
            source?.batch &&
            (currentWorld?.batches.length ?? 0) >= 2
          ) {
            // Hold batch 1 until an inline body has actually entered user code.
            const entered = await Promise.race([
              bodyStarted.then(() => true),
              new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
            ]);
            secondBatchWaitedForBody = entered;
          }
        },
      },
      'quickjs'
    );
    currentWorld = world;

    let bgCreatedWhenFirstBodyRan: number | undefined;
    onBodyEntered = () => {
      if (bgCreatedWhenFirstBodyRan === undefined) {
        bgCreatedWhenFirstBodyRan = eventsOf(world, 'step_created').length;
      }
      resolveBodyStarted();
    };

    await world.deliver(start);
    await world.runUntilIdle(4 * width);

    // The first inline body must have entered before batch 1 committed.
    expect(secondBatchWaitedForBody).toBe(true);
    expect(bgCreatedWhenFirstBodyRan).toBe(60);

    // Inline creation-bearing `step_started` events lead batch 0, followed
    // immediately by background `step_created` events filling the 64-event
    // batch cap.
    expect(world.batches[0]?.slice(0, 4)).toEqual([
      'step_started',
      'step_started',
      'step_started',
      'step_started',
    ]);
    expect(world.batches[0]).toHaveLength(64);
    expect(world.batches[1]).toHaveLength(16);
    // Background step messages go out in batched queueBatch calls.
    expect(world.queueBatches.length).toBeGreaterThan(0);

    const expected = Array.from(
      { length: width },
      (_, i) => `done:branch-${i}`
    );
    expect(await runResult(world)).toEqual(expected);
  });

  it('batches inline starts on a non-inert multi-step boundary into one createBatch write', async () => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '4');
    const { world, start } = await setupOrchestratorRun(
      NON_INERT_INLINE_WORKFLOW,
      [],
      {},
      'quickjs'
    );

    await world.deliver(start);
    await new Promise((r) => setTimeout(r, 40));
    await world.runUntilIdle();

    // All 4 inline step_started events should have been committed in a single
    // createBatch request (1 batch of 4, not 4 individual events.create calls).
    const inlineStartBatches = world.batches.filter((batch) =>
      batch.includes('step_started')
    );
    expect(inlineStartBatches).toHaveLength(1);
    expect(inlineStartBatches[0]).toEqual([
      'step_started',
      'step_started',
      'step_started',
      'step_started',
    ]);

    expect(await runResult(world)).toEqual([
      'done:s0',
      'done:s1',
      'done:s2',
      'done:s3',
    ]);
  });

  // A batch item's refusal is a string on the wire. The executor reads a
  // throttle as a deferred replay and anything else as a failed delivery that
  // the queue redelivers, so a refused inline start never fails the run.
  it.each([
    429, 503,
  ])('redelivers a non-inert boundary whose batched inline start was refused with %i', async (status) => {
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '4');
    let refused = false;
    const { world, start } = await setupOrchestratorRun(
      NON_INERT_INLINE_WORKFLOW,
      [],
      {
        refuseBatched: (event) => {
          if (refused || event.eventType !== 'step_started') return undefined;
          refused = true;
          return {
            status: status as 409 | 503,
            error: 'refused',
            message: 'refused',
          };
        },
      },
      'quickjs'
    );

    await world.deliver(start).catch(() => {});
    await new Promise((r) => setTimeout(r, 40));
    await world.runUntilIdle();

    expect(refused).toBe(true);
    expect(eventsOf(world, 'run_failed')).toHaveLength(0);
    expect(await runResult(world)).toEqual([
      'done:s0',
      'done:s1',
      'done:s2',
      'done:s3',
    ]);
  });
});
