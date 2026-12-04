import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { workflowTransformPlugin } from './index.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workflowTransformPlugin with the real @swc/core', () => {
  it('loads the Workflow SWC plugin build that runs on it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workflow-rollup-real-swc-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const transform = workflowTransformPlugin().transform;
    if (typeof transform !== 'function') {
      throw new Error('expected transform to be a function');
    }

    const result = await transform.call(
      {} as never,
      `export async function add(a: number, b: number) {
  'use step';
  return a + b;
}
`,
      join(dir, 'workflows/add.ts')
    );

    expect(result).toMatchObject({
      code: expect.stringContaining(
        '"add":{"stepId":"step//./workflows/add//add"}'
      ),
    });
  });

  it('warns when swc lowers `using` with its broken helper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workflow-rollup-real-swc-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const transform = workflowTransformPlugin().transform;
    if (typeof transform !== 'function') {
      throw new Error('expected transform to be a function');
    }

    await transform.call(
      {} as never,
      `export async function close() {
  'use step';
  using resource = { [Symbol.dispose]() {} };
  return 1;
}
`,
      join(dir, 'workflows/close.ts')
    );

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[workflow] workflows/close.ts uses `using`')
    );
  });
});
