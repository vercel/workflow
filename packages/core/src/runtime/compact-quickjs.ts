/**
 * The compact QuickJS engine, embedded like the stock one (see
 * `scripts/build-quickjs-assets.js`).
 *
 * A module of its own, so that only a deployment built with
 * `WORKFLOW_VM=quickjs-compact` carries the engine: the generated workflow
 * route imports it, and nothing else in the runtime does.
 */

import { stripInlineSourceMap } from '../source-map.js';
import { loadCompactAssets } from './quickjs-compact-assets.generated.js';
import type { CompactQuickJSEngine } from './quickjs-precompiled.js';

const wasm = (
  globalThis as unknown as {
    WebAssembly: { compile(bytes: Uint8Array): Promise<object> };
  }
).WebAssembly;

/**
 * Compile the embedded compact engine. Its version is a digest of the engine,
 * so a rolling deploy never restores a checkpoint under different native code.
 */
export async function loadCompactQuickJSEngine(): Promise<CompactQuickJSEngine> {
  const assets = loadCompactAssets();
  const [quickjs, ...extensions] = await Promise.all(
    [assets.quickjs, ...assets.extensions.map(({ bytes }) => bytes)].map(
      (bytes) => wasm.compile(bytes)
    )
  );
  return {
    version: assets.version,
    modules: {
      quickjs,
      extensions: Object.fromEntries(
        assets.extensions.map(({ name }, index) => [name, extensions[index]])
      ),
    },
  };
}

/**
 * Compile a workflow bundle at build time, for the `compact.image` option of
 * `workflowEntrypoint`. A new process then loads the result instead of
 * compiling the bundle. The builders call this.
 *
 * The image only fits this `@workflow/core` version and `engine`. A process
 * that runs others compiles the bundle itself. Pass `engine` if the deployment
 * calls `setCompactQuickJSEngine` with an engine of its own.
 */
export async function createCompactWorkflowImage(
  workflowCode: string,
  engine?: CompactQuickJSEngine
): Promise<string> {
  const { createCompactImage } = await import('./quickjs-runtime.js');
  return createCompactImage(
    engine ?? (await loadCompactQuickJSEngine()),
    stripInlineSourceMap(workflowCode)
  );
}
