import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FLOW_ASSETS_DIR,
  replaceFlowAssetsPlaceholder,
} from '@workflow/builders';
import type { Plugin } from 'vite';

export interface WorkflowFlowAssetsPluginOptions {
  /**
   * Where the workflow builder wrote the flow route's assets (its
   * `__workflow_assets` directory). Accepts a thunk when the builder is
   * initialized lazily during Vite's `config` hook (e.g. SvelteKit).
   */
  assetsDir: string | (() => string | undefined);
}

/**
 * Ships the files the workflow builder writes next to the flow route (the
 * QuickJS engine's prebuilt baseline heap) with a framework's Vite server
 * build, for frameworks that re-bundle the generated route.
 *
 * The files are emitted into the server build at `__workflow_assets/<name>`,
 * which keeps them out of the frameworks' client (public) asset directories,
 * and every chunk's asset loader placeholder is rewritten to the chunk's path
 * to them, so the route reads them relative to wherever it was bundled.
 *
 * Production builds only: in development there are no prebuilt assets, and
 * the runtime computes the same data in memory.
 */
export function workflowFlowAssetsPlugin(
  options: WorkflowFlowAssetsPluginOptions
): Plugin {
  const { assetsDir } = options;
  let ssrBuild = false;

  // `this.environment` exists from Vite 6 on; older Vite builds the server
  // in a separate `build.ssr` pass.
  const isServerBuild = (context: { environment?: unknown }): boolean => {
    const environment = context.environment as
      | { config?: { consumer?: string } }
      | undefined;
    return environment?.config?.consumer
      ? environment.config.consumer === 'server'
      : ssrBuild;
  };

  return {
    name: 'workflow:flow-assets',
    apply: 'build',
    configResolved(config) {
      ssrBuild = !!config.build?.ssr;
    },
    buildStart() {
      const dir = typeof assetsDir === 'function' ? assetsDir() : assetsDir;
      if (!isServerBuild(this) || !dir || !existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        this.emitFile({
          type: 'asset',
          fileName: `${FLOW_ASSETS_DIR}/${name}`,
          source: readFileSync(join(dir, name)),
        });
      }
    },
    renderChunk(code, chunk) {
      if (!isServerBuild(this)) return null;
      const replaced = replaceFlowAssetsPlaceholder(code, chunk.fileName);
      return replaced === undefined ? null : { code: replaced, map: null };
    },
  };
}
