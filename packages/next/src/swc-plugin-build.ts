import { version as swcVersion } from '@swc/core';

let warnedVersion: string | undefined;

/**
 * The `@workflow/swc-plugin` export that runs on the `@swc/core` this package
 * transforms with: each build only loads on its own `@swc/core` line. The
 * same choice, and the same warning for a version with no build, as
 * `swcPluginSpecifierFor` in `@workflow/builders`, which this CommonJS package
 * can't `require` (it's ESM); `swc-plugin-build.test.ts` checks they agree.
 */
export function workflowSwcPluginSpecifier(version = swcVersion): string {
  if (version.startsWith('1.15.')) return '@workflow/swc-plugin';
  if (!version.startsWith('1.16.') && warnedVersion !== version) {
    warnedVersion = version;
    console.warn(
      `[workflow] @swc/core ${version} has no Workflow SWC plugin build ` +
        '(supported: 1.15.x or 1.16.x). Loading the 1.16.x build; if swc ' +
        'fails with "failed to invoke plugin", install @swc/core 1.15.x or ' +
        '1.16.x.'
    );
  }
  return '@workflow/swc-plugin/swc-1.16';
}
