import { createRequire } from 'node:module';
import { transformSync } from '@swc/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySwcTransform } from './apply-swc-transform.js';
import {
  hasBrokenSwcUsingHelper,
  hasNonHookUsing,
  warnIfSwcUsingHelperIsBroken,
} from './swc-using-check.js';

const USING_STEP = `export async function closeAfter() {
  'use step';
  using resource = { [Symbol.dispose]() {} };
  return 1;
}
`;

const require = createRequire(import.meta.url);

function lower(source: string, swc = { transformSync }): string {
  return swc.transformSync(source, {
    filename: 'input.ts',
    swcrc: false,
    jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
  }).code;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hasBrokenSwcUsingHelper', () => {
  it('matches what this @swc/core prints for `using` (swc-project/swc#12531)', () => {
    // When a fixed @swc/core lands, this fails: drop the check and its
    // callers, and the e2e test `usingDisposalErrorWorkflow` passes.
    expect(hasBrokenSwcUsingHelper(lower(USING_STEP))).toBe(true);
  });

  it('does not match what @swc/core 1.15.3 prints for `using`', () => {
    const swc115 = require('swc-core-1-15') as typeof import('@swc/core');
    expect(swc115.version).toBe('1.15.3');
    expect(hasBrokenSwcUsingHelper(lower(USING_STEP, swc115))).toBe(false);
  });

  it('does not match code without `using`', () => {
    expect(
      hasBrokenSwcUsingHelper(lower('export const a = () => new Error("x");'))
    ).toBe(false);
  });

  it('does not match a helper whose binding and call agree', () => {
    expect(
      hasBrokenSwcUsingHelper(
        'var _SuppressedError = typeof SuppressedError === "function" ? SuppressedError : f;\n' +
          'env.error = new _SuppressedError(e, env.error, "m");'
      )
    ).toBe(false);
  });
});

describe('warnIfSwcUsingHelperIsBroken', () => {
  it('warns once per file, naming the file and the swc issue', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const code = lower(USING_STEP);
    expect(
      warnIfSwcUsingHelperIsBroken(code, 'workflows/once.ts', USING_STEP)
    ).toBe(true);
    expect(
      warnIfSwcUsingHelperIsBroken(code, 'workflows/once.ts', USING_STEP)
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      '[workflow] workflows/once.ts uses `using`. @swc/core has a bug ' +
        '(https://github.com/swc-project/swc/issues/12531): if a cleanup ' +
        'throws while the block is already failing, it throws a ' +
        'ReferenceError (_SuppressedError is not defined) instead of the ' +
        'real errors.'
    );
  });

  it('keeps "Error:" out of the warning, which build log checks treat as a failure', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warnIfSwcUsingHelperIsBroken(
      lower(USING_STEP),
      'workflows/log-check.ts',
      USING_STEP
    );
    expect(warn.mock.calls[0][0]).not.toContain('Error:');
  });
});

describe('hasNonHookUsing', () => {
  it.each([
    ['createHook', 'using hook = createHook({ token });'],
    ['createWebhook', 'using webhook = createWebhook();'],
    [
      'a hook from defineHook in the same file',
      'const approval = defineHook();\nasync function f() { using h = approval.create({ token }); }',
    ],
    [
      'a hook defined elsewhere, named like the docs',
      'using hook = approvalHook.create({ token });',
    ],
    ['an awaited hook', 'await using hook = await createWebhook();'],
    [
      'a hook from a namespace import',
      'using hook = wf.createHook({ token });',
    ],
  ])('is false for %s', (_, body) => {
    expect(
      hasNonHookUsing(`async function w() { ${body} }`, 'workflows/w.ts')
    ).toBe(false);
  });

  it.each([
    ['an object with a disposer', 'using r = { [Symbol.dispose]() {} };'],
    ['a resource from a function', 'await using db = await openDb();'],
    ['a create() on something other than a hook', 'using c = pool.create();'],
    [
      'a hook next to another resource',
      'using hook = createHook(); using db = openDb();',
    ],
  ])('is true for %s', (_, body) => {
    expect(
      hasNonHookUsing(`async function w() { ${body} }`, 'workflows/w.ts')
    ).toBe(true);
  });

  it('is true when the source cannot be parsed, so the warning still shows', () => {
    expect(hasNonHookUsing('using = = =', 'workflows/broken.ts')).toBe(true);
  });
});

describe('the parse cache', () => {
  it('parses a hook-only file once until its source changes', async () => {
    const swc = await import('@swc/core');
    const hookOnly = `export async function w(token: string) {
  'use workflow';
  using hook = createHook({ token });
}
`;
    const code = lower(hookOnly);
    const parse = vi.spyOn(swc, 'parseSync');
    warnIfSwcUsingHelperIsBroken(code, 'workflows/cached.ts', hookOnly);
    warnIfSwcUsingHelperIsBroken(code, 'workflows/cached.ts', hookOnly);
    expect(parse).toHaveBeenCalledTimes(1);
    warnIfSwcUsingHelperIsBroken(code, 'workflows/cached.ts', `${hookOnly}\n`);
    expect(parse).toHaveBeenCalledTimes(2);
  });
});

describe('applySwcTransform', () => {
  it('warns for a workflow file that uses `using`', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await applySwcTransform('workflows/using-step.ts', USING_STEP, 'step');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[workflow] workflows/using-step.ts uses `using`')
    );
  });

  it('stays quiet for a workflow that only uses hooks', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { code } = await applySwcTransform(
      'workflows/hook-only.ts',
      `import { createHook } from 'workflow';
export async function waitForApproval(token: string) {
  'use workflow';
  using hook = createHook<{ ok: boolean }>({ token });
  return await hook;
}
`,
      'workflow'
    );
    // The broken helper is there; the hook is what keeps it quiet.
    expect(hasBrokenSwcUsingHelper(code)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stays quiet for a workflow file without `using`', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await applySwcTransform(
      'workflows/plain-step.ts',
      `export async function add(a: number, b: number) {
  'use step';
  return a + b;
}
`,
      'step'
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
