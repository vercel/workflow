import {
  EntityConflictError,
  ThrottleError,
  WorkflowWorldError,
} from '@workflow/errors';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { getStepMetadata } from '../../step/get-step-metadata.js';
import {
  eventsOf,
  registerWorkflow,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';
import {
  START_REFUSED_WARNING,
  START_UNANSWERED_WARNING,
} from './step-executor.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/** A World status after which the writer sends an in-band write again. */
const UNAVAILABLE = 503;

let bodies = 0;
/** The step of each body that ran, in order. */
let bodySteps: string[] = [];
const bodyWaiters: Array<() => void> = [];
registerStepFunction('start_outcome_increment', async (n: number) => {
  bodies++;
  bodySteps.push(getStepMetadata().stepId);
  for (const wake of bodyWaiters.splice(0)) wake();
  return n + 1;
});
/** Resolves once `count` step bodies have started in the current test. */
async function bodiesStarted(count: number): Promise<void> {
  while (bodies < count) {
    await new Promise<void>((wake) => bodyWaiters.push(wake));
  }
}
const workflow = `const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('start_outcome_increment');
  async function workflow() {
    let n = 0;
    while (n < 3) n = await step(n);
    return n;
  }${registerWorkflow()}`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

/** The steps each start warning was logged for. */
function startWarnings(warn: { mock: { calls: unknown[][] } }) {
  const stepsOf = (message: string) =>
    warn.mock.calls
      .filter(([logged]) => logged === message)
      .map(([, fields]) => (fields as { stepId: string }).stepId);
  return {
    refused: stepsOf(START_REFUSED_WARNING),
    unanswered: stepsOf(START_UNANSWERED_WARNING),
  };
}

// @lat: [[testing#Testing#Speculative decisions#Start of a body that ran ahead]]
describe.each([
  'node',
  'quickjs',
] as const)('a step_started that fails after its body started (%s)', (engine) => {
  it.each([
    { fault: 'refused' },
    { fault: 'unanswered' },
    // The start commits and its answer is lost to an error the writer sends
    // the write again after. The World refuses the second attempt.
    { fault: 'unanswered, then refused when sent again' },
    // The World refuses the start at once, so the refusal can reach the
    // delivery while the body is still reading its input.
    { fault: 'refused at once' },
  ] as const)('is reported as $fault', async ({ fault }) => {
    vi.stubEnv('VERCEL_URL', 'start-outcome.example.test');
    vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
    bodies = 0;
    bodySteps = [];
    const warn = vi.spyOn(runtimeLogger, 'warn');
    const connectionReset = new Error('connection reset after commit');
    let faulted: string | undefined;
    /** The second attempt of a start whose first answer was lost. */
    let resent: 'due' | 'refused' | undefined;
    // The loop's second step is created ahead: its body starts with its
    // creation still in flight.
    const isSecondStart = (event: { eventType: string }) =>
      !faulted && event.eventType === 'step_started' && bodies >= 1;
    const { world, start } = await setupOrchestratorRun(
      workflow,
      [],
      {
        async beforeCreate(data: {
          eventType: string;
          correlationId?: string;
        }) {
          if (resent === 'due' && data.correlationId === faulted) {
            resent = 'refused';
            throw new ThrottleError('too many requests');
          }
          if (!isSecondStart(data)) return;
          if (fault !== 'refused at once') await bodiesStarted(2);
          if (fault !== 'refused' && fault !== 'refused at once') return;
          faulted = data.correlationId;
          throw new EntityConflictError('step is not startable');
        },
        async afterCommit(committed) {
          const started = committed.find(isSecondStart);
          if (fault.startsWith('refused') || !started) return;
          faulted = started.correlationId;
          if (fault === 'unanswered') throw connectionReset;
          resent = 'due';
          throw new WorkflowWorldError('unavailable after commit', {
            status: UNAVAILABLE,
          });
        },
      },
      engine
    );
    await world.deliver(start).catch(() => {});
    assert(faulted, 'the second start was faulted');
    if (fault === 'refused') {
      expect(startWarnings(warn)).toEqual({
        refused: [faulted],
        unanswered: [],
      });
    } else if (fault === 'refused at once') {
      // Whether the body entered user code under the refused start depends
      // on when the refusal arrived. Each time it did, one run of the body
      // has no start in the log, and each of those is reported.
      const ran = bodySteps.filter((id) => id === faulted).length;
      const started = eventsOf(world, 'step_started').filter(
        (e) => e.correlationId === faulted
      ).length;
      expect(startWarnings(warn)).toEqual({
        refused: Array.from({ length: ran - started }, () => faulted),
        unanswered: [],
      });
    } else {
      if (fault !== 'unanswered') expect(resent).toBe('refused');
      // The start committed; only its answer was lost.
      expect(
        eventsOf(world, 'step_started').map((e) => e.correlationId)
      ).toContain(faulted);
      expect(startWarnings(warn)).toEqual({
        refused: [],
        unanswered: [faulted],
      });
    }
  }, 15_000);
});
