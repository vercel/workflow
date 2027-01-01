import type { WorkflowRun } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from './serialization.js';
import { WorkflowAbortSignal } from './workflow/abort-controller.js';
import { runWorkflow } from './workflow.js';

const marker = '__abort_signal_isolation_repro_6130__';
const date = new Date('2025-01-01T00:00:00.000Z');

async function runSession(body: string, runId: string) {
  // A standalone signal crosses the client -> workflow serialization boundary.
  const input = await dehydrateWorkflowArguments(
    [AbortSignal.abort('external')],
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
  const code = `async function workflow(revived) {
    const controller = new AbortController();
    const local = controller.signal;
    const aborted = AbortSignal.abort('static');
    const composite = AbortSignal.any([local]);
    ${body}
  }
  globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set('workflow', workflow);`;
  const output = await runWorkflow(code, run, [], undefined);
  return hydrateWorkflowReturnValue(output, runId, undefined, []);
}

describe('AbortSignal prototypes are isolated between node:vm workflow sessions', () => {
  it.each([
    ['global', 'AbortSignal.prototype'],
    ['controller signal', 'Object.getPrototypeOf(local)'],
    ['AbortSignal.abort()', 'Object.getPrototypeOf(aborted)'],
    ['AbortSignal.any()', 'Object.getPrototypeOf(composite)'],
    ['revived signal', 'Object.getPrototypeOf(revived)'],
  ])('does not share mutations made through %s', async (_name, target) => {
    try {
      const writer = await runSession(
        `Object.defineProperty(${target}, ${JSON.stringify(marker)}, {
          value: 'writer', configurable: true
        });
        return ${target}[${JSON.stringify(marker)}];`,
        'wrun_isolation_writer'
      );
      expect(writer).toBe('writer');

      const reader = await runSession(
        `return {
          local: [local instanceof AbortSignal, local[${JSON.stringify(marker)}] === undefined],
          aborted: [aborted instanceof AbortSignal, aborted[${JSON.stringify(marker)}] === undefined],
          composite: [composite instanceof AbortSignal, composite[${JSON.stringify(marker)}] === undefined],
          revived: [revived instanceof AbortSignal, revived[${JSON.stringify(marker)}] === undefined],
          global: AbortSignal.prototype[${JSON.stringify(marker)}] === undefined,
        };`,
        'wrun_isolation_reader'
      );
      expect(reader).toEqual({
        local: [true, true],
        aborted: [true, true],
        composite: [true, true],
        revived: [true, true],
        global: true,
      });
    } finally {
      // On the unfixed implementation the guest mutated this host prototype.
      // Remove only this test's unique, configurable marker even on failure.
      Reflect.deleteProperty(WorkflowAbortSignal.prototype, marker);
    }
  });
});
