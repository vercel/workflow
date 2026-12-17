import { WorkflowRuntimeError } from '@workflow/errors';
import { globalSingleton } from '@workflow/utils';
import { COMPACT_QUICKJS, isCompactQuickJSEnabled } from './vm-mode.js';

/**
 * Precompiled QuickJS WebAssembly modules supplied by the host.
 *
 * Some runtimes forbid compiling WebAssembly from bytes at runtime (Cloudflare
 * Workers among them): there, `WebAssembly.compile(bytes)` throws, and the
 * platform compiles `.wasm` imports at deploy time instead, handing the program
 * ready `WebAssembly.Module`s. A host on such a runtime passes those modules
 * here before the first workflow invocation, and the QuickJS engine uses them
 * instead of reading and compiling the engine files.
 *
 * The modules must be compiled from the same `quickjs-wasi` release that this
 * version of `@workflow/core` depends on.
 */
export interface PrecompiledQuickJSModules {
  /** The main QuickJS runtime (`quickjs.wasm`). */
  quickjs: object;
  /**
   * Native extensions, keyed by extension name: `encoding`, `headers`, `url`
   * and `structured-clone`. Every extension the engine loads must be present.
   */
  extensions: Record<string, object>;
}

// On `globalThis` (see `globalSingleton`): the QuickJS engine is loaded lazily
// and may live in another bundler layer than the host's setup code.
const provided = globalSingleton(
  '@workflow/core//quickjsPrecompiledModules',
  1,
  () => ({ modules: undefined as PrecompiledQuickJSModules | undefined })
);

/**
 * Supply precompiled QuickJS modules (see {@link PrecompiledQuickJSModules}).
 * Call once, at startup, before any workflow runs. Has no effect on a QuickJS
 * engine that has already compiled its modules in this process.
 */
export function setPrecompiledQuickJSModules(
  modules: PrecompiledQuickJSModules
): void {
  provided.modules = modules;
}

/** The modules supplied by {@link setPrecompiledQuickJSModules}, if any. */
export function getPrecompiledQuickJSModules():
  | PrecompiledQuickJSModules
  | undefined {
  return provided.modules;
}

export interface CompactQuickJSEngine {
  modules: PrecompiledQuickJSModules;
  /** Unique build identity, shared by every worker with the same artifacts. */
  version: string;
}

const compact = globalSingleton(
  '@workflow/core//compactQuickJSEngine',
  2,
  () => ({
    /** Supplied by the host. */
    engine: undefined as CompactQuickJSEngine | undefined,
    /** Supplied by the workflow route, when the build embedded the engine. */
    load: undefined as (() => Promise<CompactQuickJSEngine>) | undefined,
    loading: undefined as Promise<CompactQuickJSEngine> | undefined,
    /** Compiled bundles made by the build, by bundle source. */
    images: new Map<string, string>(),
    warned: false,
  })
);

function checkCompactEngine(engine: CompactQuickJSEngine) {
  if (!/^compact:[a-zA-Z0-9._-]+$/.test(engine.version)) {
    throw new Error('Compact QuickJS engine version must start with compact:');
  }
  return engine;
}

/**
 * Use compact snapshots for every QuickJS run in this process, with an engine
 * the host compiled itself. Call it before any workflow runs. Deployments built
 * with `WORKFLOW_VM=quickjs-compact` have the engine already and do not need
 * this.
 */
export function setCompactQuickJSEngine(
  engine: CompactQuickJSEngine | undefined
): void {
  compact.engine = engine && checkCompactEngine(engine);
}

/** What a build with `WORKFLOW_VM=quickjs-compact` puts in the workflow route. */
export interface CompactQuickJSBuild {
  loadEngine: () => Promise<CompactQuickJSEngine>;
  /**
   * The workflow bundle, compiled (see `createCompactWorkflowImage`).
   * Development builds have none, and compile the bundle in the process.
   */
  image?: string;
}

/**
 * Register what the build embedded. `workflowCode` is the bundle as the VM
 * runs it, without its inline source map.
 */
export function setCompactQuickJSBuild(
  workflowCode: string,
  build: CompactQuickJSBuild
): void {
  compact.load ??= build.loadEngine;
  if (build.image !== undefined) {
    compact.images.set(workflowCode, build.image);
  }
}

/**
 * Say so when a build embedded the engine and the process does not use it: the
 * setting was there for the build and is missing, or different, at run time.
 */
export function warnIfCompactQuickJSIsUnused(
  warn: (message: string) => void
): void {
  if (compact.warned || compact.engine || isCompactQuickJSEnabled()) return;
  compact.warned = true;
  warn(
    `This deployment was built with WORKFLOW_VM=${COMPACT_QUICKJS}, but WORKFLOW_VM is ${process.env.WORKFLOW_VM ? `"${process.env.WORKFLOW_VM}"` : 'not set'} at run time, so compact snapshots are off. ` +
      `Set WORKFLOW_VM=${COMPACT_QUICKJS} at run time too, or build without it for a smaller deployment.`
  );
}

export function getCompactWorkflowImage(
  workflowCode: string
): string | undefined {
  return compact.images.get(workflowCode);
}

/**
 * The compact engine, if this process uses compact snapshots: the host supplied
 * one, or `WORKFLOW_VM=quickjs-compact`. Compiled once per process.
 *
 * Throws {@link WorkflowRuntimeError} if the setting is on and the process has
 * no engine for it. Runs would otherwise use heap snapshots without a word.
 */
export async function getCompactQuickJSEngine(): Promise<
  CompactQuickJSEngine | undefined
> {
  if (compact.engine) return compact.engine;
  if (!isCompactQuickJSEnabled()) return undefined;
  if (provided.modules) {
    throw new WorkflowRuntimeError(
      `WORKFLOW_VM=${COMPACT_QUICKJS} is set, but this host only supplies the stock QuickJS modules. ` +
        'Pass compiled compact modules to setCompactQuickJSEngine(), or use WORKFLOW_VM=quickjs.'
    );
  }
  if (!compact.load) {
    throw new WorkflowRuntimeError(
      `WORKFLOW_VM=${COMPACT_QUICKJS} is set, but this deployment was built without it, so it does not contain the compact QuickJS engine. ` +
        `Set WORKFLOW_VM=${COMPACT_QUICKJS} when building too, or use WORKFLOW_VM=quickjs.`
    );
  }
  if (!compact.loading) {
    const loading = compact.load().then(checkCompactEngine);
    compact.loading = loading;
    // Let a later delivery try again.
    loading.catch(() => {
      if (compact.loading === loading) compact.loading = undefined;
    });
  }
  return compact.loading;
}
