import { version } from '@swc/core';
import { swcPluginSpecifierFor } from '@workflow/builders';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workflowSwcPluginSpecifier } from './swc-plugin-build.js';

describe('workflowSwcPluginSpecifier', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    '1.15.0',
    '1.15.3',
    '1.15.47',
    '1.16.0',
    '1.16.22',
    '1.14.0',
    '1.17.0',
  ])('picks and warns what @workflow/builders does for @swc/core %s', (swcVersion) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const picked = workflowSwcPluginSpecifier(swcVersion);
    const nextWarnings = warn.mock.calls.map((call) => call[0]);
    warn.mockClear();
    expect(picked).toBe(swcPluginSpecifierFor(swcVersion));
    expect(nextWarnings).toEqual(warn.mock.calls.map((call) => call[0]));
  });

  it('picks the 1.16 build for the @swc/core this package depends on', () => {
    expect(version).toMatch(/^1\.16\./);
    expect(workflowSwcPluginSpecifier()).toBe('@workflow/swc-plugin/swc-1.16');
  });
});
