import { transformSync } from '@swc/core';
import { describe, expect, it } from 'vitest';

// swc 1.15.46 to 1.16.29 lowered `using` with a helper that declared
// `_SuppressedError1` but called `new _SuppressedError(...)`, so a disposer
// throwing during an error became a ReferenceError and both errors were lost
// (swc-project/swc#12531). This runs what our @swc/core prints, with the
// target the transforms use, so a bump back onto a broken release fails here
// before the e2e test `usingDisposalErrorWorkflow` does.
const SOURCE = `export function run() {
  try {
    using resource = {
      [Symbol.dispose]() {
        throw new Error('dispose failed');
      },
    };
    throw new Error('body failed');
  } catch (error) {
    return error;
  }
}
`;

describe('the @swc/core this package depends on', () => {
  it.each([
    ['ecmascript', 'input.js'],
    ['typescript', 'input.ts'],
  ] as const)('lowers `using` in %s so a throwing disposer gives a SuppressedError', async (syntax, filename) => {
    const { code } = transformSync(SOURCE, {
      filename,
      swcrc: false,
      jsc: {
        parser:
          syntax === 'typescript'
            ? { syntax }
            : { syntax, explicitResourceManagement: true },
        target: 'es2022',
      },
      module: { type: 'es6' },
    });
    expect(code).not.toContain('using resource');
    const { run } = await import(
      `data:text/javascript,${encodeURIComponent(code)}`
    );
    const error = run();
    expect(error.name).toBe('SuppressedError');
    expect(error.error.message).toBe('dispose failed');
    expect(error.suppressed.message).toBe('body failed');
  });
});
