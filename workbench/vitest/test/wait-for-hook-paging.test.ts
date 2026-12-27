import { waitForHook } from '@workflow/vitest';
import { describe, expect, it } from 'vitest';
import { resumeHook, start } from 'workflow/api';
import {
  parallelHooksWorkflow,
  sequentialHooksWorkflow,
} from '../workflows/many-hooks.js';

const indexes = Array.from({ length: 25 }, (_, i) => i);

describe('waitForHook on a run with more hooks than one default page', () => {
  it('finds every pending hook by token', async () => {
    const prefix = `parallel-${crypto.randomUUID()}`;
    const run = await start(parallelHooksWorkflow, [prefix, indexes.length]);

    const hooks = await Promise.all(
      indexes.map((i) =>
        waitForHook(run, { token: `${prefix}:${i}`, timeout: 10_000 })
      )
    );
    expect(hooks.map((hook) => hook.token)).toEqual(
      indexes.map((i) => `${prefix}:${i}`)
    );

    for (const i of indexes) await resumeHook(`${prefix}:${i}`, i);
    await expect(run.returnValue).resolves.toEqual(indexes);
  }, 60_000);

  it('finds the next pending hook after earlier hooks were received', async () => {
    const prefix = `sequential-${crypto.randomUUID()}`;
    const run = await start(sequentialHooksWorkflow, [prefix, indexes.length]);

    let notHookId: string | undefined;
    for (const i of indexes) {
      const hook = await waitForHook(run, { notHookId, timeout: 10_000 });
      expect(hook.token).toBe(`${prefix}:${i}`);
      notHookId = hook.hookId;
      await resumeHook(hook.token, i);
    }

    await expect(run.returnValue).resolves.toEqual(indexes);
  }, 60_000);
});
