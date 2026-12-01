import { workflowEntrypoint } from '@workflow/core/runtime';
import { describe, expect, it } from 'vitest';
import { createVirtualClock } from './clock.js';
import { runScenario } from './scenario.js';

const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
const WORKFLOW = 'sim_request_context_hook';
const TOKEN = 'sim-request-context-hook';
const code = `
const createHook = globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')];
async function workflow() {
  return await createHook({ token: ${JSON.stringify(TOKEN)} });
}
globalThis.__private_workflows = new Map([[${JSON.stringify(WORKFLOW)}, workflow]]);
`;

function requestContext() {
  return (
    (globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT] as
      | { get(): object | undefined }
      | undefined
  )?.get();
}

describe('scenario originating request boundaries', () => {
  it.each([
    'deliverHook',
    'beginHookDelivery',
  ] as const)('gives the start and an external %s separate inline attempts', async (method) => {
    const previous = Object.getOwnPropertyDescriptor(
      globalThis,
      REQUEST_CONTEXT
    );
    const attempts: (object | undefined)[] = [];
    const result = await runScenario(
      {
        workflow: { workflowId: WORKFLOW },
        queueHold: true,
        startOptions: { specVersion: 9 },
        env: {
          WORKFLOW_INLINE_DELIVERY: '1',
          WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS: '0',
        },
        holdAnswer: () => {
          attempts.push(requestContext());
          return undefined;
        },
        script: async (sim) => {
          await sim.until({ eventType: 'hook_created' });
          if (method === 'deliverHook') {
            await sim.deliverHook(TOKEN, { n: 5 });
          } else {
            const delivery = await sim.beginHookDelivery(TOKEN, { n: 5 });
            await delivery.commit();
          }
        },
        expect: { status: 'completed', output: { n: 5 } },
      },
      { handler: workflowEntrypoint(code) }
    );

    expect(result.problems).toEqual([]);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBeDefined();
    expect(attempts[1]).toBeDefined();
    expect(attempts[0]).not.toBe(attempts[1]);
    expect(
      Object.getOwnPropertyDescriptor(globalThis, REQUEST_CONTEXT)
    ).toEqual(previous);
  });

  it('leaves the host provider untouched when the scenario clock cannot install', async () => {
    const previous = Object.getOwnPropertyDescriptor(
      globalThis,
      REQUEST_CONTEXT
    );
    const uninstall = createVirtualClock().install();
    try {
      await expect(
        runScenario(
          { workflow: { workflowId: WORKFLOW } },
          { handler: async () => Response.json({ ok: true }) }
        )
      ).rejects.toThrow('A virtual clock is already installed');
      expect(
        Object.getOwnPropertyDescriptor(globalThis, REQUEST_CONTEXT)
      ).toEqual(previous);
    } finally {
      uninstall();
    }
  });
});
