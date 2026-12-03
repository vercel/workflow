import { createRequire } from 'node:module';
import { transform, version } from '@swc/core';
import { describe, expect, it } from 'vitest';
import {
  SWC_PLUGIN_BUILDS,
  swcPluginBuildFor,
  swcPluginSpecifierFor,
} from './swc-plugin-build.js';

const require = createRequire(import.meta.url);

describe('swcPluginBuildFor', () => {
  it.each([
    ['1.15.0', '1.15'],
    ['1.15.47', '1.15'],
    ['1.16.0', '1.16'],
    ['1.16.22', '1.16'],
    ['1.16.22-nightly-20261105.1', '1.16'],
  ])('maps @swc/core %s to the %s build', (swcVersion, line) => {
    expect(swcPluginBuildFor(swcVersion)?.line).toBe(line);
  });

  it.each([
    '1.14.0',
    '1.17.0',
    '2.15.0',
    '1.15',
    'not a version',
    '',
    undefined,
  ])('has no build for %j', (swcVersion) => {
    expect(swcPluginBuildFor(swcVersion)).toBeUndefined();
  });
});

describe('swcPluginSpecifierFor', () => {
  it('picks the export of the matching build', () => {
    expect(swcPluginSpecifierFor('1.15.3')).toBe('@workflow/swc-plugin');
    expect(swcPluginSpecifierFor('1.16.22')).toBe(
      '@workflow/swc-plugin/swc-1.16'
    );
  });

  it('falls back to the newest build for a version with none', () => {
    expect(swcPluginSpecifierFor('1.17.0')).toBe(
      '@workflow/swc-plugin/swc-1.16'
    );
    expect(swcPluginSpecifierFor(undefined)).toBe(
      '@workflow/swc-plugin/swc-1.16'
    );
  });

  it('names exports and wasm files @workflow/swc-plugin ships', () => {
    for (const build of SWC_PLUGIN_BUILDS) {
      expect(require.resolve(build.specifier).replace(/\\/g, '/')).toMatch(
        new RegExp(`/${build.wasm.replace('.', '\\.')}$`)
      );
    }
  });
});

describe('on the @swc/core this package depends on', () => {
  it('has a build', () => {
    expect(swcPluginBuildFor(version)).toBeDefined();
  });

  it('loads the build it picks', async () => {
    const { code } = await transform(
      `export async function add(a, b) { 'use step'; return a + b; }`,
      {
        filename: 'workflows/add.js',
        swcrc: false,
        jsc: {
          target: 'es2022',
          experimental: {
            plugins: [
              [
                require.resolve(swcPluginSpecifierFor(version)),
                { mode: 'step' },
              ],
            ],
          },
        },
      }
    );
    expect(code).toContain('__internal_workflows');
  });
});
