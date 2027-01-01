import { existsSync } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { loadConfig } from '@sveltejs/load-config';
import { createBuildQueue } from '@workflow/builders';
import { workflowTransformPlugin } from '@workflow/rollup';
import {
  workflowFlowAssetsPlugin,
  workflowHotUpdatePlugin,
} from '@workflow/vite';
import type { Plugin, PluginOption } from 'vite';
import { SvelteKitBuilder } from './builder.js';
import { vercelOutputPlugin } from './vc-config.js';

export interface WorkflowPluginOptions {
  /**
   * Controls how source maps are emitted for workflow bundles. Accepts the
   * same values as esbuild's `sourcemap` option: `true`/`'inline'` (default),
   * `'linked'`, `'external'`, `'both'`, or `false` to omit source maps. Can
   * also be set via the `WORKFLOW_SOURCEMAP` environment variable.
   */
  sourcemap?: boolean | 'inline' | 'linked' | 'external' | 'both';
}

const builders = new Map<string, Promise<SvelteKitBuilder>>();
// SvelteKit starts secondary Vite builds in worker threads. Those workers
// reevaluate vite.config with a fresh module cache, so they cannot see the
// builder above. Persist the resolved routes directory in the dependency cache
// to avoid loading the config and rebuilding routes again.
const BUILD_CACHE_PATH = 'node_modules/.cache/workflow/sveltekit-build.json';

type KitOptions = { files?: { routes?: unknown }; adapter?: { name?: string } };
type SvelteConfig = KitOptions & { kit?: KitOptions };

export function workflowPlugin(
  options: WorkflowPluginOptions = {}
): PluginOption[] {
  const workingDir = process.cwd();
  let builder: SvelteKitBuilder | undefined;

  return [
    {
      name: 'workflow:sveltekit-routes',
      // SvelteKit scans routes in its own config hook, so ours must run first.
      enforce: 'pre',
      config: {
        order: 'pre',
        async handler(config) {
          builder = await getBuilder(workingDir, options, config.plugins);
        },
      },
    },
    ...createWorkflowPlugins(() => builder),
    vercelOutputPlugin(workingDir),
  ];
}

function createWorkflowPlugins(
  builder: () => SvelteKitBuilder | undefined
): Plugin[] {
  const enqueue = createBuildQueue();

  return [
    workflowTransformPlugin() as Plugin,
    {
      name: 'workflow:sveltekit',
      // Keep the SDK inside the server bundle. SvelteKit 3 adapters bundle the
      // server with Vite and leave every package in the app's `dependencies`
      // external unless `ssr.noExternal` names it, so `workflow` would be
      // loaded from `node_modules` at runtime, past the transform plugin above.
      // That transform is what registers the SDK's serializable classes (it
      // gives `Run` its `classId`), so a step returning the `Run` from
      // `start()` would fail with `Class "Run" ... must have a static "classId"
      // property`. Build only: the dev server does not externalize this way.
      config(_config, env) {
        if (env.command !== 'build') {
          return;
        }
        return { ssr: { noExternal: ['workflow', /^@workflow\//] } };
      },
      // SvelteKit bundles the server (including undici, via the world adapter)
      // into ESM output. undici loads most node: builtins as ESM imports, but
      // pulls in `node:http2` lazily via a bare `require('node:http2')` inside a
      // try/catch, which the bundler leaves un-wired, so in the ESM bundle the
      // require throws and undici silently falls back to a stub whose
      // `http2.connect` is undefined. That breaks any HTTP/2 request (observed
      // as the workflow flow-route callback failing with "fetch failed" ->
      // runs never start). Provide a working CJS `require` for the *server*
      // build so the real `node:http2` resolves.
      //
      // Detection runs in `configResolved` (not the `config` hook): SvelteKit
      // does not set `env.isSsrBuild` for its server pass, but `build.ssr` is
      // set on the resolved config. We gate to the SSR build because a
      // `node:module` import in the client/browser bundle would break it.
      //
      // This is a Node-server-runtime-only shim. Note the deliberate global
      // side effect: defining `globalThis.require` makes `typeof require` truthy
      // for *every* bundled dependency in this ESM server output, so any library
      // that feature-detects `require` will take its CJS path here. That is safe
      // because (a) it never touches the client bundle, (b) the `typeof require
      // === 'undefined'` guard makes it a no-op in CJS chunks where a real
      // `require` already exists, and (c) the `require` we install is a working
      // `createRequire`, so a library that switches to the require path gets a
      // functional `require`, not a broken stub. The behavior to watch for is a
      // bundled lib that, on seeing `require`, does `require()` of an ESM-only
      // dependency on a Node version without `require(ESM)` support.
      configResolved(config) {
        if (!config.build?.ssr) {
          return;
        }

        const banner =
          "import { createRequire as __wkfCreateRequire } from 'node:module'; if (typeof require === 'undefined') { globalThis.require = __wkfCreateRequire(import.meta.url); }";
        const rollupOptions = config.build.rollupOptions;
        rollupOptions.output ??= {};
        const output = rollupOptions.output;
        const outputs = Array.isArray(output) ? output : [output];
        for (const output of outputs) {
          const existing = output.banner;
          if (existing == null) {
            output.banner = banner;
            continue;
          }
          output.banner =
            typeof existing === 'function'
              ? async (chunk) => `${banner}\n${await existing(chunk)}`
              : `${banner}\n${existing}`;
        }
      },
    },
    workflowHotUpdatePlugin({
      builder,
      enqueue,
    }),
    // Emitted outside SvelteKit's `appDir`, which SvelteKit never copies to
    // its public client output.
    workflowFlowAssetsPlugin({ assetsDir: () => builder()?.flowAssetsDir }),
  ];
}

function getBuilder(
  workingDir: string,
  options: WorkflowPluginOptions,
  plugins: PluginOption
): Promise<SvelteKitBuilder> {
  const existing = builders.get(workingDir);
  if (existing) {
    return existing;
  }

  const builder = loadBuilder(workingDir, options, plugins).catch((error) => {
    builders.delete(workingDir);
    throw error;
  });
  builders.set(workingDir, builder);
  return builder;
}

async function loadBuilder(
  workingDir: string,
  options: WorkflowPluginOptions,
  plugins: PluginOption
): Promise<SvelteKitBuilder> {
  const cachedRoutesDir = await readCachedRoutesDir(workingDir);
  if (cachedRoutesDir) {
    return new SvelteKitBuilder({
      routesDir: cachedRoutesDir,
      workingDir,
      ...options,
    });
  }

  const config =
    (await findKitOptions(plugins)) ?? (await loadSvelteConfig(workingDir));
  const kit = config.kit ?? config;
  const routesDir = kit.files?.routes;
  if (routesDir !== undefined && typeof routesDir !== 'string') {
    throw new Error('Expected kit.files.routes to be a string.');
  }

  const resolvedRoutesDir = resolve(workingDir, routesDir ?? 'src/routes');
  const builder = new SvelteKitBuilder({
    routesDir: resolvedRoutesDir,
    workingDir,
    ...(isAdapterNode5(kit, workingDir) && { inlineFlowAssets: true }),
    ...options,
  });
  await builder.build();
  await writeBuildCache(workingDir, resolvedRoutesDir);
  return builder;
}

function isAdapterNode5(kit: KitOptions, workingDir: string): boolean {
  if (kit.adapter?.name !== '@sveltejs/adapter-node') return false;
  try {
    const require = createRequire(join(workingDir, 'package.json'));
    const { version } = require('@sveltejs/adapter-node/package.json');
    return version.startsWith('5.');
  } catch {
    // A shared config can provide an adapter the app cannot resolve directly.
    return false;
  }
}

async function findKitOptions(
  option: PluginOption
): Promise<SvelteConfig | undefined> {
  const value = await option;
  if (Array.isArray(value)) {
    for (const item of value) {
      const kitOptions = await findKitOptions(item);
      if (kitOptions) {
        return kitOptions;
      }
    }
    return;
  }
  if (value && value.name === 'vite-plugin-sveltekit-setup') {
    return value.api?.options;
  }
}

async function loadSvelteConfig(workingDir: string): Promise<SvelteConfig> {
  const configPath = ['svelte.config.js', 'svelte.config.ts']
    .map((file) => join(workingDir, file))
    .find((path) => existsSync(path));
  if (!configPath) {
    return {};
  }

  const result = await loadConfig(configPath, { traverse: false });
  if (result == null) {
    throw new Error(`Could not find a Svelte config in ${workingDir}.`);
  }
  if ('error' in result) {
    throw new Error(
      `Failed to load Svelte config from ${result.configFilePath}.`,
      {
        cause: result.error,
      }
    );
  }
  return result.config as SvelteConfig;
}

async function readCachedRoutesDir(
  workingDir: string
): Promise<string | undefined> {
  try {
    const cache = JSON.parse(
      await readFile(join(workingDir, BUILD_CACHE_PATH), 'utf8')
    ) as { pid?: unknown; routesDir?: unknown };
    // Worker threads have isolated module state but share the parent process's
    // PID. A later Vite command has a new PID and must perform a fresh build.
    if (cache.pid !== process.pid || typeof cache.routesDir !== 'string') {
      return;
    }

    await access(
      join(cache.routesDir, '.well-known/workflow/v1/flow/+server.js')
    );
    return cache.routesDir;
  } catch {
    return;
  }
}

async function writeBuildCache(
  workingDir: string,
  routesDir: string
): Promise<void> {
  // Bail if node_modules not available; it's fine since this is more of a perf/correctness optimization
  if (!existsSync(join(workingDir, 'node_modules'))) return;

  const cacheDir = join(workingDir, 'node_modules/.cache/workflow');
  await mkdir(cacheDir, { recursive: true });
  await writeFile(
    join(workingDir, BUILD_CACHE_PATH),
    JSON.stringify({ pid: process.pid, routesDir })
  );
}
