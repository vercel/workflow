import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { version as swcVersion, transform, type WasmPlugin } from '@swc/core';
import { buildLogger } from '@workflow/core/logger';
import { getDecoratorOptionsForDirectory } from './config-helpers.js';
import { resolveModuleSpecifier } from './module-specifier.js';
import { swcPluginSpecifierFor } from './swc-plugin-build.js';

const require = createRequire(import.meta.url);

const decoratorOptionsCache = new Map<
  string,
  ReturnType<typeof getDecoratorOptionsForDirectory>
>();

export function getCachedDecoratorOptions(projectRoot?: string) {
  const cwd = projectRoot ?? process.cwd();
  let cached = decoratorOptionsCache.get(cwd);
  if (!cached) {
    cached = getDecoratorOptionsForDirectory(cwd);
    decoratorOptionsCache.set(cwd, cached);
  }
  return cached;
}

async function readInputSourceMap(
  source: string,
  absoluteFilename: string
): Promise<string | boolean> {
  const url = source.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
  if (!url) return false;
  if (url.startsWith('data:')) return true;
  try {
    const mapUrl = new URL(url, pathToFileURL(absoluteFilename));
    return resolveMapSources(
      JSON.parse(await readFile(mapUrl, 'utf8')),
      mapUrl
    );
  } catch (error) {
    buildLogger.debug(
      `Ignoring source map "${url}" for ${absoluteFilename}: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

function resolveMapSources(
  map: { sources?: (string | null)[]; sourceRoot?: string },
  mapUrl: URL
): string {
  const root = map.sourceRoot ? map.sourceRoot.replace(/\/?$/, '/') : '';
  map.sources = map.sources?.map((source) => {
    if (source === null) return null;
    const joined = root + source;
    return URL.canParse(joined) ? joined : new URL(joined, mapUrl).href;
  });
  delete map.sourceRoot;
  return JSON.stringify(map);
}

export type WorkflowManifest = {
  steps?: {
    [relativeFileName: string]: {
      [functionName: string]: {
        stepId: string;
      };
    };
  };
  workflows?: {
    [relativeFileName: string]: {
      [functionName: string]: {
        workflowId: string;
      };
    };
  };
  classes?: {
    [relativeFileName: string]: {
      [className: string]: {
        classId: string;
      };
    };
  };
};

export async function applySwcTransform(
  filename: string,
  source: string,
  mode: 'workflow' | 'step' | 'detect' | false,
  /**
   * Optional absolute path to the file being transformed.
   * Used for module specifier resolution when filename is relative.
   * If not provided, filename is joined with process.cwd().
   */
  absolutePath?: string,
  /**
   * Optional project root used for transform context such as tsconfig lookup.
   * Defaults to process.cwd() for backwards compatibility.
   */
  projectRoot?: string,
  /**
   * Optional project root used for package/workspace module-specifier
   * resolution. Defaults to projectRoot for backwards compatibility.
   */
  moduleSpecifierRoot?: string,
  {
    sourceMaps = false,
    preserveSideEffectImports = false,
    preserveModuleSideEffects = false,
  }: {
    /**
     * Return a source map from the original file to `code`, combined with the
     * map the file already references. Off by default: only a bundle that
     * emits source maps reads it, and generating it slows the transform.
     */
    sourceMaps?: boolean;
    /** Preserve module initialization in explicitly configured host modules. */
    preserveSideEffectImports?: boolean;
    preserveModuleSideEffects?: boolean;
  } = {}
): Promise<{
  code: string;
  /** Set when `sourceMaps` is on. */
  map?: string;
  workflowManifest: WorkflowManifest;
}> {
  const resolvedProjectRoot = projectRoot ?? process.cwd();
  const resolvedModuleSpecifierRoot =
    moduleSpecifierRoot ?? resolvedProjectRoot;
  const decoratorOptions = await getCachedDecoratorOptions(resolvedProjectRoot);

  const swcPluginPath = require.resolve(swcPluginSpecifierFor(swcVersion), {
    paths: [dirname(fileURLToPath(import.meta.url))],
  });

  // Determine if this is a TypeScript file
  const isTypeScript =
    filename.endsWith('.ts') ||
    filename.endsWith('.tsx') ||
    filename.endsWith('.mts') ||
    filename.endsWith('.cts');

  // Resolve module specifier for packages (node_modules or workspace packages)
  const absoluteFilename = absolutePath
    ? absolutePath
    : isAbsolute(filename)
      ? filename
      : join(resolvedProjectRoot, filename);
  const { moduleSpecifier } = resolveModuleSpecifier(
    absoluteFilename,
    resolvedModuleSpecifierRoot
  );

  const plugins: WasmPlugin[] | undefined = mode
    ? [
        [
          swcPluginPath,
          {
            mode,
            moduleSpecifier,
            ...(preserveSideEffectImports
              ? { preserveSideEffectImports: true }
              : {}),
            ...(preserveModuleSideEffects
              ? { preserveModuleSideEffects: true }
              : {}),
          },
        ],
      ]
    : undefined;

  // Transform with SWC to support syntax esbuild doesn't
  const result = await transform(source, {
    filename,
    swcrc: false,
    jsc: {
      parser: {
        ...(isTypeScript
          ? {
              syntax: 'typescript',
              tsx: filename.endsWith('.tsx'),
              decorators: decoratorOptions.decorators,
            }
          : {
              syntax: 'ecmascript',
              jsx: filename.endsWith('.jsx'),
              decorators: decoratorOptions.decorators,
            }),
      },
      target: 'es2022',
      experimental: {
        // SWC drops import attributes (`with { type: 'json' }`) by default.
        // Imports that stay external in the emitted bundle are then rejected
        // by Node's ESM loader with ERR_IMPORT_ATTRIBUTE_MISSING.
        keepImportAttributes: true,
        plugins,
      },
      transform: {
        react: {
          runtime: 'preserve',
        },
        legacyDecorator: decoratorOptions.legacyDecorator,
        decoratorMetadata: decoratorOptions.decoratorMetadata,
      },
    },
    sourceMaps,
    ...(sourceMaps && {
      sourceFileName: basename(absoluteFilename),
      inputSourceMap: await readInputSourceMap(source, absoluteFilename),
    }),
    minify: false,
  });

  const workflowCommentMatch = result.code.match(
    /\/\*\*__internal_workflows({.*?})\*\//s
  );

  const parsedWorkflows = JSON.parse(
    workflowCommentMatch?.[1] || '{}'
  ) as WorkflowManifest;

  return {
    code: result.code,
    map: result.map,
    workflowManifest: parsedWorkflows || {},
  };
}
