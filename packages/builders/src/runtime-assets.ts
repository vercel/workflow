import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  type NodeFileTraceReasonType,
  type NodeFileTraceResult,
  nodeFileTrace,
} from '@vercel/nft';
import { buildLogger } from '@workflow/core/logger';
import chalk from 'chalk';
import { type Metafile, transform } from 'esbuild';

const GENERATED_FUNCTION_FILES = new Set([
  '.vc-config.json',
  '__step_registrations.mjs',
  '__step_registrations.mjs.map',
  'index.mjs',
  'index.mjs.map',
  'package.json',
]);

const SECRET_FILE_NAMES = new Set(['.env', '.npmrc']);
const SECRET_FILE_EXTENSIONS = new Set(['.key', '.pem']);

const TRANSPILE_LOADERS: Partial<Record<string, 'ts' | 'tsx' | 'jsx'>> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.jsx': 'jsx',
};

function isSecretFile(filePath: string): boolean {
  const name = basename(filePath);
  return (
    SECRET_FILE_NAMES.has(name) ||
    name.startsWith('.env.') ||
    SECRET_FILE_EXTENSIONS.has(extname(name))
  );
}

function isNativeLibrary(filePath: string): boolean {
  const name = basename(filePath);
  return (
    name.endsWith('.node') ||
    name.endsWith('.dylib') ||
    name.endsWith('.dll') ||
    /\.so(?:\.|$)/.test(name)
  );
}

function getPackageDir(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex === -1) return;

  const [name, nestedName] = normalized
    .slice(markerIndex + marker.length)
    .split('/');
  assert(name, `Invalid node_modules path: ${filePath}`);
  const packageDir = normalized.slice(0, markerIndex + marker.length);
  if (!name.startsWith('@') && !name.startsWith('.')) {
    return join(packageDir, name);
  }
  assert(nestedName, `Invalid scoped package path: ${filePath}`);
  return join(packageDir, name, nestedName);
}

function isLoadedAsset(reasonTypes: NodeFileTraceReasonType[]): boolean {
  return reasonTypes.some((type) => type === 'asset' || type === 'sharedlib');
}

/**
 * Whether a traced file is something bundled code loads from disk at
 * runtime, as opposed to JavaScript esbuild already inlined. Native addons
 * count even when nft traces them as a plain `dependency`, because its
 * `sharedlib` globs are platform-specific. So does every traced file of a
 * package that ships a native addon: the addon's loader resolves its
 * siblings (package.json exports, shared libraries) from disk.
 */
function isRuntimeAsset(
  file: string,
  reasonTypes: NodeFileTraceReasonType[],
  nativePackageDirs: Set<string>
): boolean {
  const packageDir = getPackageDir(file);
  return (
    isNativeLibrary(file) ||
    isLoadedAsset(reasonTypes) ||
    (packageDir !== undefined && nativePackageDirs.has(packageDir))
  );
}

function warn(message: string): void {
  console.warn(`${chalk.yellow('⚠')} ${message}`);
}

async function readFileForTrace(
  filePath: string
): Promise<Buffer | string | null> {
  let contents: Buffer;
  try {
    contents = await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  const loader = TRANSPILE_LOADERS[extname(filePath)];
  if (!loader) return contents;
  return (await transform(contents.toString(), { loader })).code;
}

function isInside(directory: string, filePath: string): boolean {
  const path = relative(directory, filePath);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function getOutputPaths({
  functionDir,
  sourcePath,
  workingDir,
  parentDirs,
}: {
  functionDir: string;
  sourcePath: string;
  workingDir: string;
  parentDirs: string[];
}): string[] {
  const outputPaths = new Set<string>();
  const normalizedSource = sourcePath.replace(/\\/g, '/');
  const nodeModulesMarker = '/node_modules/';
  const nodeModulesIndex = normalizedSource.lastIndexOf(nodeModulesMarker);

  if (nodeModulesIndex !== -1) {
    outputPaths.add(
      join(
        functionDir,
        'node_modules',
        normalizedSource.slice(nodeModulesIndex + nodeModulesMarker.length)
      )
    );
  }

  if (isInside(workingDir, sourcePath)) {
    outputPaths.add(join(functionDir, relative(workingDir, sourcePath)));
  }

  for (const parentDir of parentDirs) {
    const outputPath = resolve(functionDir, relative(parentDir, sourcePath));
    if (isInside(functionDir, outputPath) && outputPath !== functionDir) {
      outputPaths.add(outputPath);
    }
  }

  return [...outputPaths];
}

type RuntimeFile = { sourcePath: string; parentDirs: string[] };

async function getRuntimeFiles(
  { fileList, reasons }: NodeFileTraceResult,
  traceBase: string
): Promise<RuntimeFile[]> {
  const absolutePath = (filePath: string) =>
    isAbsolute(filePath) ? filePath : join(traceBase, filePath);
  const nativePackageDirs = new Set(
    [...fileList]
      .map(absolutePath)
      .filter(isNativeLibrary)
      .map(getPackageDir)
      .filter((packageDir) => packageDir !== undefined)
  );
  const runtimeFiles: RuntimeFile[] = [];

  for (const file of fileList) {
    const reason = reasons.get(file);
    assert(reason, `Missing trace reason for ${file}`);

    const sourcePath = absolutePath(file);
    if (!isRuntimeAsset(sourcePath, reason.type, nativePackageDirs)) continue;
    if (isSecretFile(sourcePath)) {
      // e.g. `dotenv` reads `.env` from the working directory. Environment
      // variables come from the deployment, and the file must not ship.
      warn(
        `Not copying secret-like file into the workflow function: ${sourcePath}`
      );
      continue;
    }

    runtimeFiles.push({
      sourcePath,
      parentDirs:
        isNativeLibrary(sourcePath) || isLoadedAsset(reason.type)
          ? [...reason.parents].map((parent) => dirname(absolutePath(parent)))
          : [],
    });
  }

  for (const packageDir of nativePackageDirs) {
    const sourcePath = join(packageDir, 'package.json');
    if (existsSync(sourcePath)) {
      runtimeFiles.push({ sourcePath, parentDirs: [] });
    }
  }

  return runtimeFiles;
}

async function copyRuntimeFiles(
  runtimeFiles: RuntimeFile[],
  functionDir: string,
  workingDir: string
): Promise<void> {
  const copied = new Map<string, string>();

  for (const runtimeFile of runtimeFiles) {
    const sourcePath = await realpath(runtimeFile.sourcePath);
    // Build output, including the function being written.
    if (isInside(join(workingDir, '.vercel'), sourcePath)) continue;
    const outputPaths = getOutputPaths({
      functionDir,
      sourcePath,
      workingDir,
      parentDirs: await Promise.all(
        runtimeFile.parentDirs.map((parentDir) => realpath(parentDir))
      ),
    });
    if (outputPaths.length === 0) {
      buildLogger.debug(
        `Runtime asset is outside the app and node_modules, not copied: ${sourcePath}`
      );
      continue;
    }

    for (const outputPath of outputPaths) {
      const outputFile = relative(functionDir, outputPath).replace(/\\/g, '/');
      if (GENERATED_FUNCTION_FILES.has(outputFile)) {
        buildLogger.debug(
          `Runtime asset would overwrite generated ${outputFile}, not copied: ${sourcePath}`
        );
        continue;
      }

      const existingSource = copied.get(outputPath);
      if (existingSource && existingSource !== sourcePath) {
        warn(
          `Two runtime assets map to ${outputFile} in the workflow function; keeping ${existingSource}, skipping ${sourcePath}`
        );
        continue;
      }
      if (existingSource) continue;

      await mkdir(dirname(outputPath), { recursive: true });
      await copyFile(sourcePath, outputPath);
      copied.set(outputPath, sourcePath);
    }
  }
}

/**
 * Copy the files that modules inlined into a function bundle load from disk
 * at runtime (native addons, Prisma engines, WASM and data files) into the
 * function directory.
 *
 * The bundle's esbuild metafile lists every inlined module. Those modules are
 * traced with nft at their original location, where relative asset
 * references still resolve, and each runtime asset is copied to every path a
 * runtime lookup may probe: below the innermost `node_modules` (which also
 * flattens pnpm store layouts), at its path relative to the app (the function
 * root is `process.cwd()` at runtime), and relative to each module that
 * references it (whose `__dirname` is the function root once bundled).
 *
 * Copying is best effort: a file that can't be placed is skipped, and a
 * failed trace leaves the bundle as it is, so a build that worked without
 * tracing never fails because of it.
 */
export async function copyRuntimeAssets(options: {
  functionDir: string;
  workingDir: string;
  metafile: Metafile;
}): Promise<void> {
  const start = Date.now();
  try {
    await traceAndCopyRuntimeAssets(options);
  } catch (error) {
    warn(
      `Could not copy runtime assets into the workflow function: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  buildLogger.debug(`Traced runtime assets in ${Date.now() - start}ms`);
}

async function traceAndCopyRuntimeAssets({
  functionDir,
  workingDir,
  metafile,
}: {
  functionDir: string;
  workingDir: string;
  metafile: Metafile;
}): Promise<void> {
  const entries = Object.keys(metafile.inputs)
    .map((input) => resolve(workingDir, input))
    .filter(existsSync);
  if (entries.length === 0) return;

  const traceBase = parse(workingDir).root;
  const realWorkingDir = await realpath(workingDir);
  const trace = await nodeFileTrace(entries, {
    base: traceBase,
    processCwd: workingDir,
    mixedModules: true,
    readFile: readFileForTrace,
  });
  for (const warning of trace.warnings) {
    buildLogger.debug(`Runtime asset trace warning: ${warning.message}`);
  }
  const runtimeFiles = await getRuntimeFiles(trace, traceBase);
  await copyRuntimeFiles(runtimeFiles, functionDir, realWorkingDir);
}
