import type { ScenarioSpec } from '@workflow/world-sim';

export const scenario: ScenarioSpec = {
  id: 'hook-concurrent-awaits',
  name: 'two pending awaits share one hook receipt, then reuse takes the next',
  workflow: 'concurrentHookAwaitsWorkflow',
  input: ['shared-receipt'],
  script: async (sim) => {
    const wf = sim.writer.orchestrator();
    // Both awaits are pending. Commit both receipts before either wake
    // can run, so the later await must still find the second payload.
    await wf.runToEventCommitted('hook_created', { token: 'shared-receipt' });
    await sim.deliverHook('shared-receipt', null);
    await sim.deliverHook('shared-receipt', 42);
    await wf.release();
  },
  expect: { status: 'completed', output: [null, null, 42] },
};
