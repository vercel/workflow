import { createRequire } from 'node:module';
import { transform, version } from '@swc/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('picks the export of the matching build', () => {
    expect(swcPluginSpecifierFor('1.15.3')).toBe('@workflow/swc-plugin');
    expect(swcPluginSpecifierFor('1.16.22')).toBe(
      '@workflow/swc-plugin/swc-1.16'
    );
  });

  it('falls back to the newest build for a version with none', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const newest = SWC_PLUGIN_BUILDS[SWC_PLUGIN_BUILDS.length - 1].specifier;
    expect(swcPluginSpecifierFor('1.17.0')).toBe(newest);
    expect(swcPluginSpecifierFor(undefined)).toBe(newest);
  });

  it('warns once per version with no build, naming the supported lines', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    swcPluginSpecifierFor('1.18.0');
    swcPluginSpecifierFor('1.18.0');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      '[workflow] @swc/core 1.18.0 has no Workflow SWC plugin build ' +
        '(supported: 1.15.x or 1.16.x). Loading the 1.16.x build; if swc ' +
        'fails with "failed to invoke plugin", install @swc/core 1.15.x or ' +
        '1.16.x.'
    );
  });

  it('does not warn for a version with a build', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    swcPluginSpecifierFor('1.15.3');
    swcPluginSpecifierFor('1.16.22');
    expect(warn).not.toHaveBeenCalled();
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
