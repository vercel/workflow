import { version as swcVersion } from '@swc/core';

/**
 * The `@workflow/swc-plugin` export that runs on the `@swc/core` this package
 * transforms with: each build only loads on its own `@swc/core` line. The
 * same choice as `swcPluginSpecifierFor` in `@workflow/builders`, which this
 * CommonJS package can't `require` (it's ESM); `swc-plugin-build.test.ts`
 * checks they agree.
 */
export function workflowSwcPluginSpecifier(version = swcVersion): string {
  return version.startsWith('1.15.')
    ? '@workflow/swc-plugin'
    : '@workflow/swc-plugin/swc-1.16';
}
