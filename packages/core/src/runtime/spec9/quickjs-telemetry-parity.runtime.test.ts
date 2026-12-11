/**
 * Verifies observability and latency telemetry parity between the spec 9
 * `node:vm` and QuickJS orchestrator engines:
 * - `workflow.vm` tagged on both `node` and `quickjs` delivery spans
 * - QuickJS startup phase attributes (`wasm_compile_ms`, `baseline`,
 *   `baseline_ms`, `vm_boot_ms`, `replay_ms`, `events_replayed`)
 * - Step latency telemetry (`ttfs`, `rsfs`, `stso`) on QuickJS inline steps
 * - Hook-resume TTR (`workflow.resume.*`) on QuickJS hook resumes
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
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { getMaxInlineSteps } from '../constants.js';
import { setWorld } from '../world.js';

const spanExporter = new InMemorySpanExporter();
const tracerProvider = new BasicTracerProvider();

beforeAll(() => {
  tracerProvider.addSpanProcessor(new SimpleSpanProcessor(spanExporter));
  otelTrace.setGlobalTracerProvider(tracerProvider);
});

afterAll(async () => {
  await tracerProvider.shutdown();
  otelTrace.disable();
});

registerStepFunction('qjs_telemetry_step', async (label: string) => label);

const TWO_STEPS_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const step = useStep("qjs_telemetry_step");
  async function workflow() {
    const a = await step("first");
    const b = await step("second");
    return { a, b };
  }${registerWorkflow()}
`;

const HOOK_RESUME_WORKFLOW = `
  const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const step = useStep("qjs_telemetry_step");
  async function workflow(token) {
    const payload = await createHook({ token });
    const after = await step("after-hook:" + payload);
    return { payload, after };
  }${registerWorkflow()}
`;

function finishedSpans(prefix: string): ReadableSpan[] {
  return spanExporter
    .getFinishedSpans()
    .filter((s) => s.name.startsWith(prefix));
}

beforeEach(() => {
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

describe('spec 9 QuickJS & node:vm telemetry parity', () => {
  it('tags workflow.vm on both node:vm and QuickJS delivery spans', async () => {
    const nodeRun = await setupOrchestratorRun(
      TWO_STEPS_WORKFLOW,
      [],
      {},
      'node'
    );
    await nodeRun.world.deliver(nodeRun.start);
    expect(await runResult(nodeRun.world)).toEqual({
      a: 'first',
      b: 'second',
    });
    const nodeSpan = finishedSpans('workflow.execute').at(-1);
    expect(nodeSpan?.attributes).toMatchObject(Attribute.WorkflowVm('node'));

    spanExporter.reset();

    const qjsRun = await setupOrchestratorRun(
      TWO_STEPS_WORKFLOW,
      [],
      {},
      'quickjs'
    );
    await qjsRun.world.deliver(qjsRun.start);
    expect(await runResult(qjsRun.world)).toEqual({
      a: 'first',
      b: 'second',
    });
    const qjsSpan = finishedSpans('workflow.execute').at(-1);
    expect(qjsSpan?.attributes).toMatchObject(Attribute.WorkflowVm('quickjs'));
  });

  it('emits QuickJS startup phase attributes on delivery spans', async () => {
    const uniqueCode = `// unique-telemetry-bundle-${Math.random()}\n${TWO_STEPS_WORKFLOW}`;

    // First delivery with this bundle hydrates the baseline snapshot.
    const first = await setupOrchestratorRun(uniqueCode, [], {}, 'quickjs');
    await first.world.deliver(first.start);
    const firstSpan = finishedSpans('workflow.execute').at(-1);
    expect(firstSpan?.attributes['workflow.quickjs.baseline']).toBe('hydrated');
    expect(
      typeof firstSpan?.attributes['workflow.quickjs.wasm_compile_ms']
    ).toBe('number');
    expect(typeof firstSpan?.attributes['workflow.quickjs.baseline_ms']).toBe(
      'number'
    );
    expect(typeof firstSpan?.attributes['workflow.quickjs.vm_boot_ms']).toBe(
      'number'
    );
    expect(typeof firstSpan?.attributes['workflow.quickjs.replay_ms']).toBe(
      'number'
    );
    expect(
      typeof firstSpan?.attributes['workflow.quickjs.events_replayed']
    ).toBe('number');

    // Second delivery with the same bundle uses the cached baseline snapshot.
    spanExporter.reset();
    const second = await setupOrchestratorRun(uniqueCode, [], {}, 'quickjs');
    await second.world.deliver(second.start);
    const secondSpan = finishedSpans('workflow.execute').at(-1);
    expect(secondSpan?.attributes['workflow.quickjs.baseline']).toBe('cached');
    expect(secondSpan?.attributes['workflow.quickjs.baseline_ms']).toBe(0);
  });

  it('records TTFS, RSFS, and STSO latency telemetry on QuickJS inline steps', async () => {
    const { world, start } = await setupOrchestratorRun(
      TWO_STEPS_WORKFLOW,
      [],
      {},
      'quickjs'
    );
    await world.deliver(start);
    expect(await runResult(world)).toEqual({ a: 'first', b: 'second' });

    const stepSpans = finishedSpans('step.execute ');
    expect(stepSpans).toHaveLength(2);
    expect(typeof stepSpans[0]?.attributes['step.ttfs_ms']).toBe('number');
    expect(typeof stepSpans[0]?.attributes['step.rsfs_ms']).toBe('number');
    expect(stepSpans[1]?.attributes).toMatchObject({
      'step.stso_ms': expect.any(Number),
    });

    const completed = eventsOf(world, 'step_completed');
    expect(completed).toHaveLength(2);
    const firstData = completed[0]?.eventData as Record<string, unknown>;
    const secondData = completed[1]?.eventData as Record<string, unknown>;
    expect(typeof firstData?.ttfs).toBe('number');
    expect(typeof firstData?.rsfs).toBe('number');
    expect(typeof secondData?.stso).toBe('number');
  });

  it('records TTFS on a QuickJS first fan-out wider than the inline cap', async () => {
    // The steps past the cap go to the background, and their step_created
    // events are fed back before the inline ones start: they must not
    // disqualify the batch's TTFS, as they don't on the node engine.
    const width = getMaxInlineSteps() + 2;
    const code = `
      const useStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
      const step = useStep("qjs_telemetry_step");
      async function workflow() {
        return await Promise.all(
          Array.from({ length: ${width} }, (_, i) => step("s" + i))
        );
      }${registerWorkflow()}
    `;
    for (const engine of ['node', 'quickjs'] as const) {
      const { world, start } = await setupOrchestratorRun(code, [], {}, engine);
      await world.deliver(start);
      await world.runUntilIdle();
      expect(await runResult(world)).toHaveLength(width);
      const samples = eventsOf(world, 'step_completed').filter(
        (event) =>
          (event.eventData as Record<string, unknown> | undefined)?.ttfs !==
          undefined
      );
      expect({ engine, samples: samples.length }).toEqual({
        engine,
        samples: 1,
      });
    }
  });

  it('threads resumeTracking into QuickJS inline steps on hook resumes', async () => {
    const { world, runId, start } = await setupOrchestratorRun(
      HOOK_RESUME_WORKFLOW,
      ['telemetry-hook-token'],
      {},
      'quickjs'
    );
    await world.deliver(start);

    const hookCreated = eventsOf(world, 'hook_created')[0];
    expect(hookCreated?.correlationId).toBeDefined();
    const now = Date.now();
    const hookEvent = world.appendOutOfBand({
      runId,
      eventType: 'hook_received',
      correlationId: hookCreated?.correlationId,
      eventData: {
        token: 'telemetry-hook-token',
        payload: await dehydrateStepReturnValue('ping', runId, undefined),
      },
    });
    spanExporter.reset();

    const wake = world.enqueue(ORCHESTRATOR_QUEUE, {
      runId,
      wakeEventId: hookEvent.eventId,
      requestedAt: new Date(now),
      hookResumeTiming: {
        strategy: 'sequential',
        resumeRequestedAtMs: now - 20,
        queuePublishRequestedAtMs: now - 10,
      },
    });
    await world.deliver(wake);

    expect(await runResult(world)).toEqual({
      payload: 'ping',
      after: 'after-hook:ping',
    });
    const stepSpan = finishedSpans('step.execute ').at(-1);
    expect(stepSpan?.attributes['workflow.resume.trigger']).toBe('hook');
    expect(stepSpan?.attributes['workflow.resume.step_execution']).toBe(
      'inline'
    );
    expect(typeof stepSpan?.attributes['workflow.resume.total_ms']).toBe(
      'number'
    );
    expect(typeof stepSpan?.attributes['workflow.resume.phase.replay_ms']).toBe(
      'number'
    );
  });
});
