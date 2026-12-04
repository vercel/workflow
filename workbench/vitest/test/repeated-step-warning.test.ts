// A real run, under default settings, of the repeated-step warning the
// runtime logs when one step name is created many times one after another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from 'workflow/api';
import {
  fanOutWorkflow,
  pollingLoopWorkflow,
} from '../workflows/repeated-step.js';

function repeatedStepWarnings(warn: ReturnType<typeof vi.spyOn>): string[] {
  return warn.mock.calls
    .map((call) => call.map(String).join(' '))
    .filter((line) => line.includes('one after another in this workflow run'));
}

describe('repeated-step warning', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn');
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('warns once when a loop runs the same step 100 times', async () => {
    const run = await start(pollingLoopWorkflow, [120]);
    expect(await run.returnValue).toBe(120);

    const lines = repeatedStepWarnings(warn).filter((l) =>
      l.includes(run.runId)
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /Step "[^"]*checkStatus[^"]*" has run 1\d\d times/
    );
    expect(lines[0]).toContain(
      'https://workflow-sdk.dev/err/timeout-in-workflow'
    );
  }, 120_000);

  it('warns on a spec 8 run too', async () => {
    // No sleeps: spec 8 runs each sleep through the queue, which is slow here.
    const run = await start(pollingLoopWorkflow, [110, false], {
      specVersion: 8,
    });
    expect(await run.returnValue).toBe(110);

    const lines = repeatedStepWarnings(warn).filter((l) =>
      l.includes(run.runId)
    );
    expect(lines).toHaveLength(1);
  }, 120_000);

  it('does not warn for a Promise.all fan-out over one step', async () => {
    const run = await start(fanOutWorkflow, [150]);
    expect(await run.returnValue).toBe(150);

    const lines = repeatedStepWarnings(warn).filter((l) =>
      l.includes(run.runId)
    );
    expect(lines).toHaveLength(0);
  }, 120_000);
});
