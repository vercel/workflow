import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('@workflow/core/private export', () => {
  it('declares ./private in package.json exports', () => {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      exports: Record<string, unknown>;
    };
    expect(pkg.exports['./private']).toEqual({
      types: './dist/private.d.ts',
      default: './dist/private.js',
    });
  });

  it('resolves and loads @workflow/core/private via package exports', async () => {
    const require = createRequire(import.meta.url);
    const resolved = require.resolve('@workflow/core/private');
    const expected = path.resolve(
      fileURLToPath(new URL('../dist/private.js', import.meta.url))
    );
    expect(resolved).toBe(expected);

    const mod = await import('@workflow/core/private');
    const stepId = `step//./private-export-test//${Date.now()}`;
    const stepFn = async () => 'ok';
    mod.registerStepFunction(stepId, stepFn);
    expect(mod.getStepFunction(stepId)).toBe(stepFn);
  });
});
