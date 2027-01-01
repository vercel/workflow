/**
 * A spec 9 fan-out on world-local, end to end: each background step's outcome
 * sends the run's orchestrator a wake, and the wakes that queue behind the
 * run's running delivery are coalesced into it (a re-run of that delivery)
 * instead of each being delivered in turn.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowInvokePayload,
  type World,
} from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateWorkflowArguments } from '../../serialization.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const STEP_NAME = 'coalesceSlowAdd';
registerStepFunction(STEP_NAME, async (i: number) => {
  // Staggered, so the outcomes' wakes land while the orchestrator runs.
  await new Promise((resolve) => setTimeout(resolve, 20 + i * 5));
  return i;
});

const BRANCHES = 12;
const WORKFLOW_CODE = `
  const add = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(STEP_NAME)});
  async function workflow() {
    const values = await Promise.all(
      Array.from({ length: ${BRANCHES} }, (_, i) => add(i))
    );
    return values.reduce((sum, value) => sum + value, 0);
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);`;

describe('coalescing a spec 9 fan-out’s wakes on world-local', () => {
  let dataDir: string;
  let world: LocalWorld | undefined;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'wf-local-coalesce-'));
    // Every step runs from its own message, so each outcome sends a wake.
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    setWorld(undefined);
    await world?.close();
    world = undefined;
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('delivers fewer orchestrator messages than the wakes it was sent, and completes', async () => {
    const local = createWorld({ dataDir });
    world = local;
    const entrypoint = workflowEntrypoint(WORKFLOW_CODE);
    /** Orchestrator deliveries that reached the handler, by message id. */
    const delivered = new Map<string, number[]>();
    local.registerHandler('__wkf_workflow_', async (request) => {
      const body = (await request.clone().json()) as WorkflowInvokePayload;
      if (body.stepId === undefined) {
        const id = request.headers.get('x-vqs-message-id') ?? '';
        const count = Number(
          request.headers.get('x-vqs-message-delivery-count')
        );
        delivered.set(id, [...(delivered.get(id) ?? []), count]);
      }
      return entrypoint(request);
    });
    /** Orchestrator wakes the run's step outcomes sent. */
    let wakes = 0;
    const queue = local.queue.bind(local);
    local.queue = ((queueName, payload, opts) => {
      const message = payload as WorkflowInvokePayload;
      if (
        queueName.startsWith('__wkf_workflow_') &&
        message.stepId === undefined &&
        !message.waitContinuation
      ) {
        wakes++;
      }
      return queue(queueName, payload, opts);
    }) as typeof local.queue;
    setWorld(local as unknown as World);
    await local.start();
    const created = await local.events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      eventData: {
        deploymentId: 'dpl_local_coalesce',
        workflowName: 'workflow',
        input: await dehydrateWorkflowArguments([], 'wrun_', undefined, []),
      },
    });
    const runId = created.run?.runId as string;
    await queue('__wkf_workflow_workflow', {
      runId,
      runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
    });
    await vi.waitFor(
      async () => {
        const run = await local.runs.get(runId);
        expect(run.status).toBe('completed');
      },
      { timeout: 30_000, interval: 50 }
    );
    expect((await local.runs.get(runId)).output).toBeDefined();
    // Let every wake still queued be delivered (or coalesced) before counting.
    let settled = -1;
    while (settled !== delivered.size) {
      settled = delivered.size;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    // One wake per background step's outcome.
    expect(wakes).toBeGreaterThanOrEqual(BRANCHES);
    // Without coalescing every wake is its own delivery (wakes + the start).
    expect(delivered.size).toBeLessThan(wakes + 1);
    // Some delivery covered queued wakes with a re-run: the same message,
    // delivered again with the next delivery count.
    const reruns = [...delivered.values()].filter(
      (counts) => counts.length > 1
    );
    expect(reruns.length).toBeGreaterThan(0);
    for (const counts of reruns) {
      expect(counts).toEqual(counts.map((_, i) => counts[0]! + i));
    }
  }, 60_000);
});

const QUICK_STEP = 'coalesceQuickStep';
registerStepFunction(QUICK_STEP, async () => 'stepped');

/**
 * A step, then a wait the delivery that consumes the step's outcome opens.
 * `rate`: a rate limit call 4s behind the key's first, with a 2s in-process
 * window, so its timer is sent to arrive 2s early. `sleep`: a 3s sleep.
 */
const stepThenWait = (wait: 'rate' | 'sleep') => `
  const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")](${JSON.stringify(QUICK_STEP)});
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const rateLimit = globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")];
  const options = { key: "coalesced-timer", limit: 1, period: "4s" };
  async function workflow() {
    ${wait === 'rate' ? 'await rateLimit(options);' : ''}
    await step();
    ${wait === 'rate' ? 'await rateLimit(options);' : 'await sleep("3s");'}
    return "done";
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);`;

/**
 * The queue contract a no-op exit depends on, on world-local's gate: a
 * timer that comes due while a delivery of its run is running is never
 * delivered. The holder takes it when its handler answers and runs again,
 * and that re-run's answer is all the timer gets.
 *
 * The run's first delivery is held until the step's wake waits behind it, so
 * its re-run (which replays: its invocation has not run the re-send pass)
 * consumes the outcome, opens the wait, sends its timer and suspends
 * cleanly. That re-run is held in turn until the timer has come due, before
 * the wait is, and waits on the gate. The second re-run then finds nothing
 * new in the log and the wait still ahead, and the queue holds nothing else
 * for the run.
 */
describe('a wait timer world-local coalesces into a re-run with nothing new', () => {
  let dataDir: string;
  let world: LocalWorld | undefined;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'wf-local-coalesced-timer-'));
    vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', '0');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_RATE_WAIT_MS', '2000');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    setWorld(undefined);
    await world?.close();
    world = undefined;
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it.each([
    // Its timer is sent to arrive an in-process window before its slot.
    ['rate limit call, whose timer wakes it a window early', 'rate'],
    // Its last timer is delivered a second early, as by a queue whose
    // clock runs ahead of the host's.
    ['sleep, whose last timer is delivered a little early', 'sleep'],
  ] as const)(
    'still ends a %s',
    async (_name, wait) => {
      const local = createWorld({ dataDir });
      world = local;
      const entrypoint = workflowEntrypoint(stepThenWait(wait));
      const until = async (condition: () => boolean) => {
        const giveUpAt = Date.now() + 10_000;
        while (!condition() && Date.now() < giveUpAt) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      /** Wakes sent to the orchestrator (the step's outcome). */
      let wakes = 0;
      /** When each timer the run sent comes due on the queue (epoch ms). */
      const timersDueAt: number[] = [];
      /** Delivery counts of the orchestrator handler runs, in order. */
      const handlerRuns: number[] = [];
      local.registerHandler('__wkf_workflow_', async (request) => {
        const body = (await request.clone().json()) as WorkflowInvokePayload;
        const response = await entrypoint(request);
        if (body.stepId !== undefined) return response;
        const count = Number(
          request.headers.get('x-vqs-message-delivery-count')
        );
        handlerRuns.push(count);
        if (handlerRuns.length === 1) {
          // Answer once the step's wake waits behind this delivery.
          await until(() => wakes > 0);
          await new Promise((resolve) => setTimeout(resolve, 100));
        } else if (handlerRuns.length === 2) {
          // Answer once the wait's timer has come due and waits behind it.
          await until(
            () => timersDueAt.length > 0 && Date.now() >= timersDueAt[0]! + 150
          );
        }
        return response;
      });
      const queue = local.queue.bind(local);
      local.queue = ((queueName, payload, opts) => {
        const message = payload as WorkflowInvokePayload;
        if (
          !queueName.startsWith('__wkf_workflow_') ||
          message.stepId !== undefined
        ) {
          return queue(queueName, payload, opts);
        }
        if (!message.waitContinuation) {
          wakes++;
          return queue(queueName, payload, opts);
        }
        // The sleep's last timer is delivered a second early.
        const early = wait === 'sleep' && timersDueAt.length === 0 ? 1 : 0;
        const delaySeconds = Math.max(early, (opts?.delaySeconds ?? 0) - early);
        timersDueAt.push(Date.now() + delaySeconds * 1000);
        return queue(queueName, payload, { ...opts, delaySeconds });
      }) as typeof local.queue;
      setWorld(local as unknown as World);
      await local.start();
      const specVersion =
        wait === 'rate'
          ? SPEC_VERSION_RATE_LIMITS
          : SPEC_VERSION_SINGLE_ORCHESTRATOR;
      const created = await local.events.create(null, {
        eventType: 'run_created',
        specVersion,
        eventData: {
          deploymentId: 'dpl_local_coalesced_timer',
          workflowName: 'workflow',
          input: await dehydrateWorkflowArguments([], 'wrun_', undefined, []),
        },
      });
      const runId = created.run?.runId as string;
      await queue('__wkf_workflow_workflow', {
        runId,
        runSpecVersion: specVersion,
      });
      wakes = 0;

      await vi.waitFor(
        async () => {
          const run = await local.runs.get(runId);
          expect(run.status).toBe('completed');
        },
        { timeout: 15_000, interval: 50 }
      );
      // The first delivery and two re-runs of it at least: the second re-run
      // is the one that covered the coalesced timer.
      expect(handlerRuns.slice(0, 3)).toEqual([1, 2, 3]);
      const events = await local.events.list({
        runId,
        pagination: { sortOrder: 'asc', limit: 100 },
        resolveData: 'none',
      });
      const ends = events.data.filter(
        (event) =>
          event.eventType ===
          (wait === 'rate' ? 'rate_acquired' : 'wait_completed')
      );
      // Both rate calls went ahead (the first at once), or the one sleep ended.
      expect(ends).toHaveLength(wait === 'rate' ? 2 : 1);
    },
    60_000
  );
});
