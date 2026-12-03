import { version } from '@swc/core';
import { swcPluginSpecifierFor } from '@workflow/builders';
import { describe, expect, it } from 'vitest';
import { workflowSwcPluginSpecifier } from './swc-plugin-build.js';

describe('workflowSwcPluginSpecifier', () => {
  it.each([
    '1.15.0',
    '1.15.3',
    '1.15.47',
    '1.16.0',
    '1.16.22',
    '1.14.0',
    '1.17.0',
  ])('picks what @workflow/builders picks for @swc/core %s', (swcVersion) => {
    expect(workflowSwcPluginSpecifier(swcVersion)).toBe(
      swcPluginSpecifierFor(swcVersion)
    );
  });

  it('picks the 1.16 build for the @swc/core this package depends on', () => {
    expect(version).toMatch(/^1\.16\./);
    expect(workflowSwcPluginSpecifier()).toBe('@workflow/swc-plugin/swc-1.16');
  });
});
