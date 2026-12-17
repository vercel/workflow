/**
 * Tests that the spec 9 QuickJS orchestrator records its consumed position on
 * clean suspensions so duplicate wakes and leftover timers with nothing new
 * acknowledge after one tail read instead of loading and replaying the log.
 */

import { trace as otelTrace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import * as Attribute from '../../telemetry/semantic-conventions.js';
import type { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { ReplayBudget } from '../replay-budget.js';
import { getWorld, setWorld } from '../world.js';
import {
  __resetConsumedPositionsForTests,
  hasConsumedPosition,
} from './consumed-position.js';

const spanExporter = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spanExporter)],
});

beforeAll(() => {
  otelTrace.setGlobalTracerProvider(tracerProvider);
});

afterAll(async () => {
  await tracerProvider.shutdown();
  otelTrace.disable();
});

const stepCalls: string[] = [];
registerStepFunction('qjs_consumed_step', async (label: string) => {
  stepCalls.push(label);
  return `ok:${label}`;
});

const HOOK_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const step = useStep("qjs_consumed_step");
  async function workflow(token) {
    const a = await step("before");
    const payload = await createHook({ token });
    const b = await step("after");
    return { a, payload, b };
  }${registerWorkflow()}
`;

const SLEEP_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const step = useStep("qjs_consumed_step");
  async function workflow(duration) {
    const a = await step("before-sleep");
    await sleep(duration);
    const b = await step("after-sleep");
    return { a, b };
  }${registerWorkflow()}
`;

function fullLoadsOf(world: AppendOnlyWorld): number {
  return world.listCalls.filter((call) => {
    const pagination = call.pagination as
      | { cursor?: string; sortOrder?: string; limit?: number }
      | undefined;
    return pagination?.cursor === undefined && pagination?.sortOrder !== 'desc';
  }).length;
}

function tailReadsOf(world: AppendOnlyWorld): number {
  return world.listCalls.filter(
    (call) =>
      (call.pagination as { sortOrder?: string } | undefined)?.sortOrder ===
      'desc'
  ).length;
}

function deliverySpans(): ReadableSpan[] {
  return spanExporter
    .getFinishedSpans()
    .filter((s) => s.name.startsWith('workflow.execute'));
}

beforeEach(() => {
  stepCalls.length = 0;
  spanExporter.reset();
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS', '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setWorld(undefined);
});

describe('spec 9 QuickJS consumed position', () => {
  it('acknowledges a plain wake with nothing new after one tail read', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      HOOK_WORKFLOW,
      ['qjs-noop-token'],
      {},
      'quickjs'
    );
    await world.deliver(start);
    expect(hasConsumedPosition(await getWorld(), runId)).toBe(true);

    const fullBefore = fullLoadsOf(world);
    const tailBefore = tailReadsOf(world);
    spanExporter.reset();

    const wake = world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
    });
    await world.deliver(wake);

    expect(fullLoadsOf(world) - fullBefore).toBe(0);
    expect(tailReadsOf(world) - tailBefore).toBe(1);
    const span = deliverySpans().at(-1);
    expect(span?.attributes).toMatchObject({
      ...Attribute.WorkflowNoopDelivery(true),
      ...Attribute.WorkflowNoopDeliveryReason('tail'),
    });

    // Once a new event lands, a subsequent plain wake detects the higher tail
    // slot and resumes the workflow to completion.
    const hookCreated = eventsOf(world, 'hook_created')[0];
    expect(hookCreated?.correlationId).toBeDefined();
    world.appendOutOfBand({
      runId,
      eventType: 'hook_received',
      correlationId: hookCreated?.correlationId,
      eventData: {
        token: 'qjs-noop-token',
        payload: await dehydrateStepReturnValue('resumed', runId, undefined),
      },
    });
    const resumeWake = world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
    });
    await world.deliver(resumeWake);

    expect(await runResult(world)).toEqual({
      a: 'ok:before',
      payload: 'resumed',
      b: 'ok:after',
    });
  });

  it('records nextTimerAtMs so wakes before the sleep deadline are no-ops and wakes after it resume', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      SLEEP_WORKFLOW,
      ['180ms'],
      {},
      'quickjs'
    );
    await world.deliver(start);
    expect(hasConsumedPosition(await getWorld(), runId)).toBe(true);

    // Plain wake before the sleep elapses: acknowledged after one tail read.
    const fullBefore = fullLoadsOf(world);
    const tailBefore = tailReadsOf(world);
    const earlyWake = world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
    });
    await world.deliver(earlyWake);
    expect(fullLoadsOf(world) - fullBefore).toBe(0);
    expect(tailReadsOf(world) - tailBefore).toBe(1);

    // Wait past the sleep deadline: a plain wake sees nextTimerAtMs <= nowMs
    // and replays to complete the sleep and finish the run.
    await new Promise((r) => setTimeout(r, 220));
    const dueWake = world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      requestedAt: new Date(),
    });
    await world.deliver(dueWake);

    expect(await runResult(world)).toEqual({
      a: 'ok:before-sleep',
      b: 'ok:after-sleep',
    });
    __resetConsumedPositionsForTests(await getWorld());
  });

  it('replays a re-run that may hold the coalesced timer of a sleep about to end, and keeps the no-op for one far from it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { world, runId, start } = await setupOrchestratorRun(
        SLEEP_WORKFLOW,
        ['60s'],
        {},
        'quickjs'
      );
      await world.deliver(start);
      expect(hasConsumedPosition(await getWorld(), runId)).toBe(true);
      const isTimer = (message: unknown) =>
        (message as { waitContinuation?: unknown }).waitContinuation !==
        undefined;
      const timer = world.held.find((held) => isTimer(held.message));
      expect(timer).toBeDefined();
      const deadlineMs = timer!.dueAtMs!;
      const wasNoop = () =>
        deliverySpans().at(-1)?.attributes[
          Object.keys(Attribute.WorkflowNoopDelivery(true))[0]!
        ] === true;

      // A wake that keeps the run's delivery busy, and its re-runs: the
      // first replays (it runs the re-send pass), the later ones may take
      // the no-op exit.
      const holder = world.enqueue(ORCHESTRATOR_QUEUE, {
        runId,
        requestedAt: new Date(),
      });
      world.tombstone(holder);
      const invocationStartedAt = Date.now();
      const rerun = (coalescedRerun: number) =>
        world.deliver({ ...holder, coalescedRerun, invocationStartedAt });
      vi.setSystemTime(Date.now() + 1_000);
      await rerun(1);
      expect(wasNoop()).toBe(false);

      // Nothing new and the sleep a minute out: its timer cannot have come
      // due, so it is still in the queue and the re-run is one tail read.
      vi.setSystemTime(Date.now() + 1_000);
      const fullBefore = fullLoadsOf(world);
      const tailBefore = tailReadsOf(world);
      await rerun(2);
      expect(wasNoop()).toBe(true);
      expect(fullLoadsOf(world) - fullBefore).toBe(0);
      expect(tailReadsOf(world) - tailBefore).toBe(1);
      expect(world.held).toEqual([timer]);

      // The timer comes due a little before the sleep ends while the
      // delivery still holds the run: the queue coalesces it, and the next
      // re-run's acknowledgment covers it. Nothing is new, the sleep is not
      // due, and no message is left: the re-run must arm the wait again.
      vi.setSystemTime(deadlineMs - 300);
      world.tombstone(timer!);
      await rerun(3);
      expect(wasNoop()).toBe(false);
      const rearmed = world.held.filter((held) => isTimer(held.message));
      expect(rearmed).toHaveLength(1);
      expect(rearmed[0]!.opts?.idempotencyKey).not.toBe(
        timer!.opts?.idempotencyKey
      );

      await world.runOnClock();
      expect(await runResult(world)).toEqual({
        a: 'ok:before-sleep',
        b: 'ok:after-sleep',
      });
    } finally {
      vi.useRealTimers();
      __resetConsumedPositionsForTests(await getWorld());
    }
  });

  it('does not record consumed position on a budget-exhausted requeue exit', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      HOOK_WORKFLOW,
      ['qjs-budget-token'],
      {},
      'quickjs'
    );
    // The replay budget runs out right after the pass that created the hook,
    // so the delivery hands its message off instead of suspending cleanly.
    let exhaustAfterHook = true;
    const exhausted = vi
      .spyOn(ReplayBudget.prototype, 'isExhausted')
      .mockImplementation(
        () => exhaustAfterHook && eventsOf(world, 'hook_created').length > 0
      );
    try {
      expect(await world.deliver(start)).toEqual({ timeoutSeconds: 0 });
      expect(hasConsumedPosition(await getWorld(), runId)).toBe(false);
    } finally {
      exhaustAfterHook = false;
      exhausted.mockRestore();
    }

    // The handed-off delivery suspends cleanly and records it.
    await world.runUntilIdle();
    expect(eventsOf(world, 'hook_created')).toHaveLength(1);
    expect(hasConsumedPosition(await getWorld(), runId)).toBe(true);
  });
});
