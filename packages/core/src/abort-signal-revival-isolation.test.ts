import type { Event, WorkflowRun } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from './serialization.js';
import { runWorkflow } from './workflow.js';

const date = new Date('2024-01-01T00:00:00.000Z');
const marker = '__abort_revival_isolation_6130__';

async function replayPayload(kind: 'step' | 'hook', markPrototype: boolean) {
  // These are distinct, live native signals. The step-side serializer stamps
  // their handles before the recorded event is delivered into the workflow VM.
  const direct = new AbortController();
  const controller = new AbortController();
  const runId = kind === 'step' ? 'wrun_123' : 'test-run-123';
  const input = await dehydrateWorkflowArguments([], runId, undefined, []);
  const payload = await dehydrateStepReturnValue(
    { direct: direct.signal, controller },
    runId,
    undefined,
    []
  );
  const run: WorkflowRun = {
    runId,
    workflowName: 'workflow',
    status: 'running',
    input,
    attributes: {},
    createdAt: date,
    updatedAt: date,
    startedAt: date,
    deploymentId: 'test-deployment',
  };
  const events: Event[] =
    kind === 'step'
      ? [
          {
            eventId: 'event-0',
            runId,
            eventType: 'step_started',
            correlationId: 'step_01HK153X00SFW49DWMQP3J810S',
            eventData: { stepName: 'readSignal' },
            createdAt: date,
          },
          {
            eventId: 'event-1',
            runId,
            eventType: 'step_completed',
            correlationId: 'step_01HK153X00SFW49DWMQP3J810S',
            eventData: { stepName: 'readSignal', result: payload },
            createdAt: date,
          },
        ]
      : [
          {
            eventId: 'event-0',
            runId,
            eventType: 'hook_received',
            correlationId: 'hook_01HK153X00VFKAJV9XFN9JXXRS',
            eventData: { token: 'test-token', payload },
            createdAt: date,
          },
        ];
  const getPayload =
    kind === 'step'
      ? 'globalThis[Symbol.for("WORKFLOW_USE_STEP")]("readSignal")()'
      : 'globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "test-token" })';
  const code = `
    async function workflow() {
      const OriginalAbortSignal = AbortSignal;
      ${markPrototype ? `OriginalAbortSignal.prototype[${JSON.stringify(marker)}] = 'first';` : ''}
      globalThis.AbortSignal = function ReplacedAbortSignal() {};
      const value = await ${getPayload};
      const beforeRestore = {
        direct: Object.getPrototypeOf(value.direct) === OriginalAbortSignal.prototype,
        controller: Object.getPrototypeOf(value.controller.signal) === OriginalAbortSignal.prototype,
        fakeDirect: value.direct instanceof AbortSignal,
        fakeController: value.controller.signal instanceof AbortSignal,
      };
      globalThis.AbortSignal = OriginalAbortSignal;
      const identity = {
        direct: value.direct instanceof AbortSignal,
        controller: value.controller.signal instanceof AbortSignal,
        directMarker: value.direct[${JSON.stringify(marker)}] ?? null,
        controllerMarker: value.controller.signal[${JSON.stringify(marker)}] ?? null,
      };
      let directCalls = 0;
      let controllerCalls = 0;
      value.direct.addEventListener('abort', () => directCalls++);
      value.controller.signal.onabort = () => controllerCalls++;
      // Exercise the revived instance's own private listener state. This is the
      // method replay uses to deliver aborts, not the revived controller's no-op.
      value.direct._setAborted('direct reason');
      value.controller.signal._setAborted('controller reason');
      return { beforeRestore, identity, directCalls, controllerCalls, value };
    }
    globalThis.__private_workflows = new Map();
    globalThis.__private_workflows.set('workflow', workflow);
  `;
  const output = await runWorkflow(code, run, events, undefined);
  return hydrateWorkflowReturnValue(output, runId, undefined, []);
}

describe('abort signal revival isolation through workflow replay', () => {
  it.each([
    'step',
    'hook',
  ] as const)('uses the session signal class for %s payloads even after rebinding AbortSignal', async (kind) => {
    // A second run exercises a fresh VM while the first session's prototype
    // has been modified; both payload kinds must revive into their own VM.
    const first = await replayPayload(kind, true);
    const second = await replayPayload(kind, false);
    for (const [result, expectedMarker] of [
      [first, 'first'],
      [second, null],
    ] as const) {
      expect(result.beforeRestore).toEqual({
        direct: true,
        controller: true,
        fakeDirect: false,
        fakeController: false,
      });
      expect(result.identity).toEqual({
        direct: true,
        controller: true,
        directMarker: expectedMarker,
        controllerMarker: expectedMarker,
      });
      expect(result.directCalls).toBe(1);
      expect(result.controllerCalls).toBe(1);
      // A workflow -> client round trip must preserve the abort data too.
      expect(result.value.direct.aborted).toBe(true);
      expect(result.value.direct.reason).toBe('direct reason');
      expect(result.value.controller.signal.aborted).toBe(true);
      expect(result.value.controller.signal.reason).toBe('controller reason');
    }
  });
});
