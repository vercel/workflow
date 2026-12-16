import type { WorkflowRun } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import { runQuickJSWorkflow } from './runtime/quickjs-runtime.js';
import { deserialize } from './serialization/workflow-vm.js';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from './serialization.js';
import { runWorkflow } from './workflow.js';

const date = new Date('2025-01-01T00:00:00Z');
const makeRun = (input: WorkflowRun['input']): WorkflowRun => ({
  runId: 'wrun_123',
  workflowName: 'workflow',
  status: 'running' as const,
  input,
  attributes: {},
  createdAt: date,
  updatedAt: date,
  startedAt: date,
  deploymentId: 'dpl_test',
  specVersion: 2,
});
const body = `async function workflow(signal) {
  const local = new AbortController();
  return { revived: signal instanceof AbortSignal, aborted: signal.aborted, reason: signal.reason, local: local.signal instanceof AbortSignal, plain: ({}) instanceof AbortSignal, pre: AbortSignal.abort() instanceof AbortSignal, any: AbortSignal.any([local.signal]) instanceof AbortSignal };
}`;

describe('standalone AbortSignal across workflow VMs', () => {
  it('revives a standalone signal in node:vm', async () => {
    const input = await dehydrateWorkflowArguments(
      [AbortSignal.abort('external')],
      'wrun_123',
      undefined,
      []
    );
    const run = makeRun(input);
    const code = `${body}; globalThis.__private_workflows = new Map(); globalThis.__private_workflows.set('workflow', workflow);`;
    const result = await runWorkflow(code, run, [], undefined);
    expect(
      await hydrateWorkflowReturnValue(result, 'wrun_123', undefined, [])
    ).toEqual({
      revived: true,
      aborted: true,
      reason: 'external',
      local: true,
      plain: false,
      pre: true,
      any: true,
    });
  });
  it('revives a standalone signal in QuickJS', async () => {
    const input = await dehydrateWorkflowArguments(
      [AbortSignal.abort('external')],
      'wrun_123',
      undefined,
      []
    );
    const run = makeRun(input);
    const code = `${body}; workflow.workflowId = 'workflow'; globalThis.__private_workflows.set('workflow', workflow);`;
    const result = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow',
      workflowRun: run,
      events: [
        {
          eventId: 'evt_1',
          runId: 'wrun_123',
          eventType: 'run_created',
          eventData: {
            input,
            deploymentId: 'dpl_test',
            workflowName: 'workflow',
          },
          createdAt: date,
        },
      ],
    });
    expect(result.completed).toBeDefined();
    if (!result.completed) throw new Error('Workflow did not complete');
    expect(deserialize(result.completed.result)).toEqual({
      revived: true,
      aborted: true,
      reason: 'external',
      local: true,
      plain: false,
      pre: true,
      any: true,
    });
  });
});
