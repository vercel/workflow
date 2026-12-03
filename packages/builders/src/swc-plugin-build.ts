/**
 * The `@swc/core` minor lines the Workflow SWC plugin has a build for: the
 * `@workflow/swc-plugin` export to load on each, and the wasm file that export
 * points at. A build only runs on its own line; on any other, swc fails every
 * file with "failed to invoke plugin ... Failed to deserialize program
 * received from host".
 */
export const SWC_PLUGIN_BUILDS = [
  {
    line: '1.15',
    specifier: '@workflow/swc-plugin',
    wasm: 'swc_plugin_workflow.wasm',
  },
  {
    line: '1.16',
    specifier: '@workflow/swc-plugin/swc-1.16',
    wasm: 'swc_plugin_workflow_swc116.wasm',
  },
] as const;

export type SwcPluginBuild = (typeof SWC_PLUGIN_BUILDS)[number];

/** The build for an `@swc/core` version, or `undefined` if it has none. */
export function swcPluginBuildFor(
  version: string | undefined
): SwcPluginBuild | undefined {
  const match = version?.match(/^(\d+)\.(\d+)\./);
  if (!match) return undefined;
  const line = `${Number(match[1])}.${Number(match[2])}`;
  return SWC_PLUGIN_BUILDS.find((build) => build.line === line);
}

/**
 * The `@workflow/swc-plugin` export to load on the `@swc/core` whose
 * `version` is given; callers pass the `version` export of the `@swc/core`
 * they transform with. A version with no build gets the newest build, the one
 * for the `@swc/core` this package depends on, and swc rejects it with
 * "failed to invoke plugin".
 */
export function swcPluginSpecifierFor(version: string | undefined): string {
  return (
    swcPluginBuildFor(version) ??
    SWC_PLUGIN_BUILDS[SWC_PLUGIN_BUILDS.length - 1]
  ).specifier;
}
