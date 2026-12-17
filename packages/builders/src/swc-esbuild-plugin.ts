import { readFile } from 'node:fs/promises';
import { extname, relative } from 'node:path';
import { promisify } from 'node:util';
import enhancedResolveOrig from 'enhanced-resolve';
import type { BuildOptions, OnResolveArgs, Plugin } from 'esbuild';
import {
  applySwcTransform,
  type WorkflowManifest,
} from './apply-swc-transform.js';
import { ASSET_EXTENSIONS } from './asset-loaders.js';
import { importParents, jsTsRegex } from './discover-entries-esbuild-plugin.js';
import { type EntryReachability, entryReachability } from './import-graph.js';
import {
  hashManifestSource,
  type ManifestEntryLocation,
  mergeWorkflowManifest,
} from './manifest-ids.js';
import { resolveModuleSpecifier } from './module-specifier.js';
import {
  compileNodeContinuation,
  compileNodeContinuationModule,
  type NodeContinuationReport,
} from './node-continuation-compiler.js';
import { resolveWorkflowAliasRelativePath } from './workflow-alias.js';

export interface WorkflowTransformResult {
  readonly mode: 'step' | 'workflow';
  readonly filename: string;
  readonly absolutePath: string;
  readonly source: string;
  readonly code: string;
  readonly workflowManifest: WorkflowManifest;
}

export type WorkflowAfterTransformHook = (
  result: WorkflowTransformResult
) => void | Promise<void>;

export interface SwcPluginOptions {
  mode: 'step' | 'workflow';
  entriesToBundle?: string[];
  outdir?: string;
  projectRoot?: string;
  moduleSpecifierRoot?: string;
  workflowManifest?: WorkflowManifest;
  /** Skip manifest validation and collection for an isolated graph-discovery pass. */
  skipManifestCollection?: boolean;
  /** Preserve bare side-effect imports in instrumentation-owned modules. */
  preserveSideEffectImports?: (path: string) => boolean | Promise<boolean>;
  /**
   * Optional observer invoked after a transform's manifest entries have been
   * accepted. A file may be observed multiple times across modes, bundles, and
   * watch rebuilds. The observer is awaited, cannot replace the generated code,
   * and aborts the build if it throws.
   */
  onAfterTransform?: WorkflowAfterTransformHook;
  /**
   * Rewrite TypeScript extensions (.ts, .tsx, .mts, .cts) to their JS
   * equivalents (.js, .mjs, .cjs) in externalized import paths.
   *
   * Enable this when the output bundle is consumed directly by Node's native
   * ESM loader (e.g. vitest), which cannot resolve .ts extensions.
   *
   * Leave disabled (default) when a downstream bundler (webpack, Vite, etc.)
   * handles resolution: those tools resolve .ts natively and rewriting
   * breaks them because the .js file doesn't exist on disk.
   */
  rewriteTsExtensions?: boolean;
  /**
   * Bundle project-local files that are transitively imported by step entries.
   *
   * Keep this disabled when a downstream bundler consumes the generated step
   * bundle because that bundler can resolve the externalized local imports.
   * Enable it for direct runtime loading, where Node imports the generated step
   * bundle from disk without a later bundling pass.
   */
  bundleTransitiveLocalStepDependencies?: boolean;
  /**
   * Absolute paths whose imports must be treated as side-effectful: discovered
   * workflow/step/serde registrations and instrumentation-owned setup modules.
   * Without this override, esbuild honours `"sideEffects": false` from their
   * package.json and silently drops bare imports of these modules.
   */
  sideEffectEntries?: string[];
  /** Instrumentation-owned paths whose package side-effect metadata is overridden. */
  instrumentationSideEffectEntries?: string[];
  /**
   * Set for workflow-mode builds with `WORKFLOW_NODE_CONTINUATIONS=1`. Each
   * workflow in a project file is compiled with the Node continuation compiler
   * before SWC, and the outcome is recorded here, keyed by file and workflow.
   */
  nodeContinuations?: NodeContinuationReport;
}

const NODE_RESOLVE_OPTIONS = {
  dependencyType: 'commonjs',
  modules: ['node_modules'],
  exportsFields: ['exports'],
  importsFields: ['imports'],
  conditionNames: ['node', 'require'],
  descriptionFiles: ['package.json'],
  extensions: [
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.cjs',
    '.mjs',
    '.js',
    '.jsx',
    '.json',
    '.node',
  ],
  enforceExtensions: false,
  symlinks: true,
  mainFields: ['main'],
  mainFiles: ['index'],
  roots: [],
  fullySpecified: false,
  preferRelative: false,
  preferAbsolute: false,
  restrictions: [],
};

const NODE_ESM_RESOLVE_OPTIONS = {
  ...NODE_RESOLVE_OPTIONS,
  dependencyType: 'esm',
  conditionNames: ['node', 'import'],
};

// esbuild's default `resolveExtensions`.
const ESBUILD_DEFAULT_RESOLVE_EXTENSIONS = [
  '.tsx',
  '.ts',
  '.jsx',
  '.js',
  '.css',
  '.json',
];

/**
 * enhanced-resolve options for a `#` subpath import that esbuild could not
 * resolve: the Node options plus the extension and `index` lookup, with the
 * conditions esbuild applies for this build (the configured ones, or `module`
 * by default on browser/node; the platform's; `import`/`require` by kind) and
 * the build's `resolveExtensions`.
 */
function subpathImportResolveOptions(
  initialOptions: BuildOptions,
  kind: 'import' | 'require'
) {
  const { conditions, platform = 'browser' } = initialOptions;
  const platformConditions = platform === 'neutral' ? [] : [platform];
  const defaultConditions = platform === 'neutral' ? [] : ['module'];
  return {
    ...(kind === 'import' ? NODE_ESM_RESOLVE_OPTIONS : NODE_RESOLVE_OPTIONS),
    conditionNames: [
      ...(conditions ?? defaultConditions),
      ...platformConditions,
      kind,
      'default',
    ],
    extensions:
      initialOptions.resolveExtensions ?? ESBUILD_DEFAULT_RESOLVE_EXTENSIONS,
  };
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

function sideEffectPathKey(path: string): string {
  const normalized = normalizePath(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function createSwcPlugin(options: SwcPluginOptions): Plugin {
  return {
    name: 'swc-workflow-plugin',
    setup(build) {
      let stepIdsForCurrentBuild = new Map<string, ManifestEntryLocation>();
      let workflowIdsForCurrentBuild = new Map<string, ManifestEntryLocation>();
      let reachability: (EntryReachability & { version: number }) | undefined;

      build.onStart(() => {
        stepIdsForCurrentBuild = new Map();
        workflowIdsForCurrentBuild = new Map();
        reachability = undefined;
        if (options.workflowManifest) {
          delete options.workflowManifest.steps;
          delete options.workflowManifest.workflows;
          delete options.workflowManifest.classes;
        }
      });

      // everything is external unless explicitly configured
      // to be bundled
      const cjsResolver = promisify(
        enhancedResolveOrig.create(NODE_RESOLVE_OPTIONS)
      );
      const esmResolver = promisify(
        enhancedResolveOrig.create(NODE_ESM_RESOLVE_OPTIONS)
      );

      const enhancedResolve = async (context: string, path: string) => {
        try {
          return await esmResolver(context, path);
        } catch (_) {
          return cjsResolver(context, path);
        }
      };

      // Pre-compute the normalized side-effect entries set for O(1) lookups.
      const normalizedSideEffectEntries = new Set(
        options.sideEffectEntries?.map(sideEffectPathKey)
      );
      const instrumentationSideEffectEntries = new Set(
        options.instrumentationSideEffectEntries?.map(sideEffectPathKey)
      );

      // Resolvers for `resolveSubpathImportFallback`, one per import kind,
      // created on first use with this build's conditions and extensions.
      const subpathImportResolvers = new Map<
        'import' | 'require',
        (context: string, path: string) => Promise<string | false | undefined>
      >();

      // Resolves a `#` subpath import that esbuild itself cannot resolve,
      // adding the extension and `index` lookup Node and esbuild skip.
      // Returns undefined when esbuild resolves the import, so esbuild's own
      // result (conditions, `sideEffects`, ...) stays in charge, and for
      // importers under node_modules, which must already be valid for Node.
      const resolveSubpathImportFallback = async (
        args: OnResolveArgs
      ): Promise<string | undefined> => {
        const esbuildResult = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          importer: args.importer,
          kind: args.kind,
          pluginData: { skipSwcPlugin: true },
        });
        if (esbuildResult.path && !esbuildResult.errors.length) return;
        if (normalizePath(args.importer).includes('/node_modules/')) return;

        const kind =
          args.kind === 'require-call' || args.kind === 'require-resolve'
            ? 'require'
            : 'import';
        let resolver = subpathImportResolvers.get(kind);
        if (!resolver) {
          resolver = promisify(
            enhancedResolveOrig.create(
              subpathImportResolveOptions(build.initialOptions, kind)
            )
          );
          subpathImportResolvers.set(kind, resolver);
        }
        return (
          (await resolver(args.resolveDir, args.path).catch(() => undefined)) ||
          undefined
        );
      };

      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.skipSwcPlugin) return null;

        // esbuild applies Node's rule to package.json subpath imports
        // (`#lib/server/emails`): their targets get no extension or `index`
        // lookup. Vite does both, and SvelteKit 3 apps use `#lib` the way
        // they used `$lib`. When esbuild cannot resolve such an import from a
        // project file, retry it with that lookup, against the importer's own
        // package.json. Step bundles (`entriesToBundle`) keep the handling
        // below, which leaves them to the framework when they are external.
        if (!options.entriesToBundle && args.path.startsWith('#')) {
          const resolvedPath = await resolveSubpathImportFallback(args);
          if (resolvedPath) {
            return {
              path: resolvedPath,
              sideEffects:
                normalizedSideEffectEntries.has(normalizePath(resolvedPath)) ||
                undefined,
            };
          }
        }

        if (
          !options.entriesToBundle &&
          normalizedSideEffectEntries.size === 0 &&
          instrumentationSideEffectEntries.size === 0
        ) {
          return null;
        }

        // When only sideEffectEntries is set (no entriesToBundle), we only
        // need to override sideEffects for top-level bare imports, typically
        // from the virtual entry. Skip resolution for transitive imports
        // (dynamic imports, requires, etc.) to avoid unnecessary overhead.
        if (!options.entriesToBundle && args.kind !== 'import-statement') {
          return null;
        }

        try {
          const specifier = args.path;
          const resolveWithEsbuild = () =>
            build.resolve(specifier, {
              importer: args.importer,
              namespace: args.namespace,
              resolveDir: args.resolveDir,
              kind: args.kind,
              pluginData: { skipSwcPlugin: true },
              with: args.with,
            });
          const preserveIfEntry = (
            result: Awaited<ReturnType<typeof resolveWithEsbuild>>
          ) => {
            if (
              !result.external &&
              !result.errors.length &&
              result.namespace === 'file' &&
              instrumentationSideEffectEntries.has(
                sideEffectPathKey(result.path)
              )
            ) {
              return { ...result, sideEffects: true };
            }
            return null;
          };
          // Only instrumentation-owned entries use esbuild's resolved path.
          // Other registrations retain their existing resolution behavior.
          if (instrumentationSideEffectEntries.size > 0) {
            const preserved = preserveIfEntry(await resolveWithEsbuild());
            if (preserved) return preserved;
          }
          const specifierIsPath =
            specifier.startsWith('.') || specifier.startsWith('/');

          let resolvedPath: string | false | undefined;
          // Path-style specifiers (./foo, ../foo, /abs/path) externalize as
          // relative paths from `outdir`. Bare specifiers (npm packages)
          // externalize as-is so Node can resolve them at runtime.
          const shouldMakeRelative = specifierIsPath;

          if (specifierIsPath) {
            resolvedPath = await enhancedResolve(args.resolveDir, specifier);
          } else {
            // Resolve from the importer first, as Node does, so a dependency
            // gets the copy it declares. Fall back to the project root for
            // importers that can't see the package themselves, e.g. a
            // workspace package outside the project whose dependency is only
            // installed in the app.
            resolvedPath =
              (await enhancedResolve(args.resolveDir, specifier).catch(
                () => undefined
              )) ||
              (await enhancedResolve(
                build.initialOptions.absWorkingDir || process.cwd(),
                specifier
              ).catch(() => undefined)); // swallow so esbuild fallback below can try

            // Fall back to esbuild for aliases/tsconfig paths.
            //
            // If the specifier resolves to a project-local file via an
            // alias/path mapping (e.g. tsconfig `paths`, esbuild `alias`,
            // self-referencing package names like `@my-pkg/lib/foo`), we
            // bundle it inline rather than externalizing.
            //
            // Externalizing such files is unsafe: we'd emit a relative
            // import to the original source on disk, but that source can
            // contain further alias imports. At runtime, Node's ESM loader
            // doesn't know about tsconfig paths or build-time aliases, so
            // those transitive imports throw `ERR_MODULE_NOT_FOUND` /
            // `Package subpath ... is not defined by "exports"`.
            //
            // Bundling inline ensures alias-based imports are resolved at
            // build time (where the alias map is known) and the runtime
            // never sees an unresolvable specifier.
            if (!resolvedPath) {
              const esbuildResult = await build.resolve(specifier, {
                resolveDir: args.resolveDir,
                kind: args.kind,
                pluginData: { skipSwcPlugin: true },
              });
              const didResolve =
                !!esbuildResult.path && !esbuildResult.errors.length;
              const isProjectLocalFile =
                didResolve &&
                !esbuildResult.external &&
                !esbuildResult.path
                  .replace(/\\/g, '/')
                  .includes('/node_modules/');
              if (isProjectLocalFile) {
                // Let esbuild bundle this aliased project-local file inline
                // (return null to defer to esbuild's normal pipeline). The
                // SWC `onLoad` handler will still process it.
                return null;
              } else if (
                options.entriesToBundle &&
                esbuildResult.path?.endsWith('.node')
              ) {
                return {
                  external: true,
                  path: specifier,
                };
              }
            }
          }

          if (!resolvedPath) return null;

          // Normalize to forward slashes for cross-platform comparison
          const normalizedResolvedPath = normalizePath(resolvedPath);
          const workingDir =
            build.initialOptions.absWorkingDir || process.cwd();
          const projectRoot = options.projectRoot || workingDir;
          const moduleSpecifierRoot =
            options.moduleSpecifierRoot || projectRoot;

          if (
            options.entriesToBundle &&
            normalizedResolvedPath.endsWith('.node')
          ) {
            return {
              external: true,
              path: specifier,
            };
          }

          // Check if this module is a discovered entry whose SWC-transformed
          // code contains side effects (workflow/step/class registration).
          // Override the package.json "sideEffects": false so esbuild does not
          // drop bare imports of these modules.
          const hasSideEffects = normalizedSideEffectEntries.has(
            sideEffectPathKey(resolvedPath)
          );

          if (
            options.entriesToBundle &&
            ASSET_EXTENSIONS.has(extname(normalizedResolvedPath))
          ) {
            // Text assets are inlined by esbuild's loader, wherever they
            // live. Externalized, they would reach a runtime or downstream
            // bundler that has no loader for them.
            return { path: resolvedPath };
          }

          if (options.entriesToBundle) {
            // Reachability is computed once per build and recomputed only
            // when discovery mutates `importParents` (its `version` changes),
            // so each resolve is a few set lookups instead of one graph walk
            // per entry.
            if (reachability?.version !== importParents.version) {
              reachability = {
                version: importParents.version,
                ...entryReachability(
                  importParents,
                  options.entriesToBundle.map(normalizePath)
                ),
              };
            }
            const shouldBundle =
              reachability.entries.has(normalizedResolvedPath) ||
              // A file that imports an entry (directly or transitively) is
              // bundled so that the entry can have our transform applied.
              reachability.leadsToEntry.has(normalizedResolvedPath) ||
              // Project-local source files imported by a step/serde entry are
              // bundled so direct runtime loaders do not see raw TS
              // extensionless imports. Package dependencies stay external
              // unless they are entries or lead to one (checked above).
              (!!options.bundleTransitiveLocalStepDependencies &&
                isProjectLocalFile(
                  normalizedResolvedPath,
                  moduleSpecifierRoot
                ) &&
                reachability.reachedFromEntry.has(normalizedResolvedPath));

            if (shouldBundle) {
              // Let esbuild bundle this entry, but override sideEffects if needed.
              // We must return the resolved `path` alongside `sideEffects` because
              // returning only `{ sideEffects: true }` without a path causes esbuild
              // to fall through to its own resolver, which re-reads the package.json
              // and applies `"sideEffects": false` from there.
              return hasSideEffects
                ? { path: resolvedPath, sideEffects: true }
                : null;
            }

            let externalPath: string;
            if (shouldMakeRelative) {
              // When the resolved file lives inside node_modules, let
              // esbuild bundle it rather than externalizing with a deeply
              // nested relative path. Downstream bundlers (Rollup/Vite)
              // can't rewrite opaque `__require()` calls in CJS shims, so
              // relative paths computed for `outdir` break once the output
              // is rebundled to a different directory.
              if (normalizedResolvedPath.includes('/node_modules/')) {
                return null; // let esbuild bundle it
              }

              externalPath = relative(
                options.outdir || process.cwd(),
                resolvedPath
              ).replace(/\\/g, '/');

              if (options.rewriteTsExtensions) {
                // Rewrite TypeScript extensions to their JS equivalents so the
                // externalized import is loadable by Node's native ESM loader.
                externalPath = externalPath
                  .replace(/\.tsx?$/, '.js')
                  .replace(/\.mts$/, '.mjs')
                  .replace(/\.cts$/, '.cjs');
              }
            } else {
              const runtimePath = await enhancedResolve(
                workingDir,
                specifier
              ).catch(() => undefined);
              if (runtimePath !== resolvedPath) {
                return null;
              }
              externalPath = specifier;
            }

            return {
              external: true,
              path: externalPath,
              sideEffects: hasSideEffects || undefined,
            };
          }

          // No entriesToBundle, so only override sideEffects when needed.
          // We must return the resolved `path` alongside `sideEffects` because
          // returning only `{ sideEffects: true }` without a path causes esbuild
          // to fall through to its own resolver, which re-reads the package.json
          // and applies `"sideEffects": false` from there.
          return hasSideEffects
            ? { path: resolvedPath, sideEffects: true }
            : null;
        } catch (_) {}
        return null;
      });

      // Handle TypeScript and JavaScript files
      build.onLoad({ filter: jsTsRegex }, async (args) => {
        // Determine if this is a TypeScript file
        try {
          // Determine the loader based on the output
          let loader: 'js' | 'jsx' | 'tsx' = 'js';
          if (args.path.endsWith('.jsx')) {
            loader = 'jsx';
          } else if (args.path.endsWith('.tsx')) {
            loader = 'tsx';
          }
          const source = await readFile(args.path, 'utf8');
          const normalizedSource = source
            .replace(/require\(\s*(['"])server-only\1\s*\)/g, 'void 0')
            .replace(/require\(\s*(['"])client-only\1\s*\)/g, 'void 0');

          // Calculate relative path for SWC plugin
          // The filename parameter is used to generate workflowId/stepId, so it must be relative
          const workingDir =
            build.initialOptions.absWorkingDir || process.cwd();
          const projectRoot = options.projectRoot || workingDir;
          const moduleSpecifierRoot =
            options.moduleSpecifierRoot || projectRoot;
          // Normalize paths: convert backslashes to forward slashes and remove trailing slashes
          const normalizedWorkingDir = workingDir
            .replace(/\\/g, '/')
            .replace(/\/$/, '');
          const normalizedPath = args.path.replace(/\\/g, '/');

          // Windows fix: Always do case-insensitive path comparison as the PRIMARY logic
          // to work around node:path.relative() not recognizing paths with different drive
          // letter casing (e.g., D: vs d:) as being in the same tree
          const lowerWd = normalizedWorkingDir.toLowerCase();
          const lowerPath = normalizedPath.toLowerCase();

          let relativeFilepath: string;
          if (lowerPath.startsWith(`${lowerWd}/`)) {
            // File is under working directory - manually calculate relative path
            // This ensures we get a relative path even with drive letter casing issues
            relativeFilepath = normalizedPath.substring(
              normalizedWorkingDir.length + 1
            );
          } else if (lowerPath === lowerWd) {
            // File IS the working directory
            relativeFilepath = '.';
          } else {
            // File is outside working directory - use relative() and strip ../ prefixes if needed
            relativeFilepath = relative(
              normalizedWorkingDir,
              normalizedPath
            ).replace(/\\/g, '/');

            // Handle files discovered outside the working directory
            // These come back as ../path/to/file, but we want path/to/file
            if (relativeFilepath.startsWith('../')) {
              const aliasedRelativePath =
                await resolveWorkflowAliasRelativePath(args.path, workingDir);
              if (aliasedRelativePath) {
                relativeFilepath = aliasedRelativePath;
              } else {
                relativeFilepath = relativeFilepath
                  .split('/')
                  .filter((part) => part !== '..')
                  .join('/');
              }
            }
          }

          // Final safety check - ensure we never pass an absolute path to SWC
          if (
            relativeFilepath.includes(':') ||
            relativeFilepath.startsWith('/')
          ) {
            // This should never happen, but if it does, use the filename as a last resort
            console.error(
              `[ERROR] relativeFilepath is still absolute: ${relativeFilepath}`
            );
            relativeFilepath = normalizedPath.split('/').pop() || 'unknown.ts';
          }

          const preserveInstrumentationSideEffects =
            (await options.preserveSideEffectImports?.(args.path)) ?? false;
          const swcOptions = {
            // esbuild combines the map with its own only when it emits one.
            sourceMaps: Boolean(build.initialOptions.sourcemap),
            preserveSideEffectImports: preserveInstrumentationSideEffects,
            preserveModuleSideEffects: preserveInstrumentationSideEffects,
          };
          let {
            code: transformedCode,
            map,
            workflowManifest,
          } = await applySwcTransform(
            relativeFilepath,
            normalizedSource,
            options.mode,
            args.path, // Pass absolute path for module specifier resolution
            projectRoot,
            moduleSpecifierRoot,
            swcOptions
          );

          if (
            options.mode === 'workflow' &&
            options.nodeContinuations &&
            shouldCompileNodeContinuations(
              args.path,
              projectRoot,
              relativeFilepath,
              workflowManifest,
              normalizedSource
            )
          ) {
            const companionSource = await attachNodeContinuations(
              relativeFilepath,
              normalizedSource,
              workflowManifest,
              options.nodeContinuations
            );
            if (companionSource !== normalizedSource) {
              ({ code: transformedCode, map } = await applySwcTransform(
                relativeFilepath,
                companionSource,
                options.mode,
                args.path,
                projectRoot,
                moduleSpecifierRoot,
                swcOptions
              ));
            }
          }

          if (
            options.mode === 'workflow' &&
            options.nodeContinuations &&
            normalizePath(args.path).endsWith('/zod/v4/classic/external.js')
          ) {
            transformedCode += `\nimport { fromJSONSchema as __wfZodFromJSONSchema } from "./from-json-schema.js";\nif (typeof __wfZodFromJSONSchema === "function") globalThis[Symbol.for("workflow.experimental.zodFromJSONSchema")] = __wfZodFromJSONSchema;\n`;
          }

          if (!options.skipManifestCollection) {
            if (!options.workflowManifest) {
              options.workflowManifest = {};
            }

            // Equivalent duplicate copies can be deduplicated by source hash.
            const contentHash =
              workflowManifest.steps || workflowManifest.workflows
                ? hashManifestSource(normalizedSource)
                : undefined;

            mergeWorkflowManifest(
              options.workflowManifest,
              workflowManifest,
              stepIdsForCurrentBuild,
              workflowIdsForCurrentBuild,
              contentHash
            );
          }

          await options.onAfterTransform?.({
            mode: options.mode,
            filename: relativeFilepath,
            absolutePath: args.path,
            source: normalizedSource,
            code: transformedCode,
            workflowManifest,
          });

          return {
            contents: map
              ? `${transformedCode}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}`
              : transformedCode,
            loader,
          };
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          console.error(
            `❌ SWC transform error in ${args.path}:`,
            errorMessage
          );
          return {
            errors: [
              {
                text: `SWC transform failed: ${errorMessage}`,
                location: { file: args.path, line: 0, column: 0 },
              },
            ],
          };
        }
      });
    },
  };
}

/**
 * Run the Node continuation compiler on each workflow of one file, chaining
 * the output so every supported workflow carries its companion. Steps of the
 * same file are passed by SWC step ID. Steps imported from other files are not
 * resolved: the compiler leaves calls to them as ordinary code, which the
 * runtime runs as a native region.
 */
async function attachNodeContinuations(
  filename: string,
  source: string,
  manifest: WorkflowManifest,
  report: NodeContinuationReport
): Promise<string> {
  const workflows = Object.keys(manifest.workflows?.[filename] ?? {});
  const stepIds = Object.fromEntries(
    Object.entries(manifest.steps?.[filename] ?? {}).map(([name, step]) => [
      name,
      step.stepId,
    ])
  );
  let current = source;
  for (const workflow of workflows) {
    const result = await compileNodeContinuation({
      source: current,
      filename,
      workflow,
      stepIds,
    });
    if (result.ok) {
      current = result.code;
      report.set(`${filename}#${workflow}`, { filename, workflow });
    } else {
      report.set(`${filename}#${workflow}`, {
        filename,
        workflow,
        reason: result.reason,
      });
    }
  }
  // Also compile reusable async helpers, async class methods, async generators,
  // and class registrations in workflow-aware helper/library modules (including
  // external packages like `@ai-sdk/workflow` and published workflow libraries).
  if (workflows.length === 0) {
    const modResult = await compileNodeContinuationModule({
      source: current,
      filename,
      stepIds,
    });
    if (modResult.ok) {
      current = modResult.code;
      if (
        process.env.WORKFLOW_NODE_CONTINUATIONS_VERBOSE === '1' &&
        modResult.skipped.length > 0
      ) {
        for (const item of modResult.skipped) {
          console.warn(
            `⚠ Node continuations (module): "${item.name}" in ${filename} skipped: ${item.reason}`
          );
        }
      }
    } else if (process.env.WORKFLOW_NODE_CONTINUATIONS_VERBOSE === '1') {
      console.warn(
        `⚠ Node continuations (module): ${filename} failed: ${modResult.reason}`
      );
    }
  }
  return current;
}

function shouldCompileNodeContinuations(
  filePath: string,
  projectRoot: string,
  relativeFilepath: string,
  manifest: WorkflowManifest,
  source: string
): boolean {
  const normalized = normalizePath(filePath);
  // Never transform internal @workflow/* or workflow runtime packages.
  if (
    normalized.includes('/node_modules/@workflow/') ||
    normalized.includes('/node_modules/workflow/') ||
    normalized.includes('/packages/core/') ||
    normalized.includes('/packages/workflow/')
  ) {
    return false;
  }
  if (isProjectLocalFile(filePath, projectRoot)) {
    return true;
  }
  // External library files (e.g. `@ai-sdk/workflow`, published workflow libs):
  // compile if they declare workflows/steps, or if they live in a workflow
  // library package (`@ai-sdk/workflow`) or reference `'workflow'`.
  const hasWorkflows =
    Object.keys(manifest.workflows?.[relativeFilepath] ?? {}).length > 0;
  const hasSteps =
    Object.keys(manifest.steps?.[relativeFilepath] ?? {}).length > 0;
  if (hasWorkflows || hasSteps) return true;
  if (
    normalized.includes('/@ai-sdk/workflow/') ||
    normalized.includes('/node_modules/ai/dist/internal/')
  ) {
    return true;
  }
  if (
    /from\s+['"]workflow['"]|require\(\s*['"]workflow['"]\s*\)/.test(source)
  ) {
    return true;
  }
  return false;
}

function isProjectLocalFile(filePath: string, projectRoot: string): boolean {
  if (normalizePath(filePath).includes('/node_modules/')) {
    return false;
  }

  return (
    resolveModuleSpecifier(filePath, projectRoot).moduleSpecifier === undefined
  );
}
