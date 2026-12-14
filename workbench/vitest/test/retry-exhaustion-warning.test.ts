// A real run, under default settings, whose step keeps running out of
// retries logs one warning naming the step; a step that fails with
// FatalError, on its first attempt or after a retry, does not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { start } from 'workflow/api';
import { retryExhaustionWorkflow } from '../workflows/retry-exhaustion.js';

describe('repeated retry exhaustion warning', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn');
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const warningsFor = (runId: string) =>
    warn.mock.calls
      .map((args) => args.map(String).join(' '))
      .filter(
        (line) =>
          line.includes('has run out of retries') && line.includes(runId)
      );

  it('warns once when one step runs out of retries 10 times', async () => {
    const run = await start(retryExhaustionWorkflow, [11, 'exhaust']);
    expect(await run.returnValue).toBe(11);
    const lines = warningsFor(run.runId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('alwaysFailingCheck');
    expect(lines[0]).toContain('run out of retries 10 times');
    expect(lines[0]).toContain('FatalError');
  }, 120_000);

  it('does not warn for steps that fail with FatalError', async () => {
    const run = await start(retryExhaustionWorkflow, [12, 'fatal']);
    expect(await run.returnValue).toBe(12);
    expect(warningsFor(run.runId)).toHaveLength(0);
  }, 120_000);

  it('does not warn for steps that retried and then failed with FatalError', async () => {
    const run = await start(retryExhaustionWorkflow, [12, 'retryThenFatal']);
    expect(await run.returnValue).toBe(12);
    expect(warningsFor(run.runId)).toHaveLength(0);
  }, 120_000);
});
