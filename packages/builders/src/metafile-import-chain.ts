import type * as esbuild from 'esbuild';

/**
 * Import chains through an esbuild metafile, used to tell users which workflow
 * file pulled a problem module into the workflow bundle.
 */

/** Paths esbuild makes up itself, such as `<stdin>` and `<runtime>`. */
export function isSyntheticPath(path: string): boolean {
  return path.startsWith('<') && path.endsWith('>');
}

/** Inputs nobody imports — the entry points, when the metafile omits them. */
function findRootInputs(metafile: esbuild.Metafile): string[] {
  const imported = new Set<string>();
  for (const input of Object.values(metafile.inputs)) {
    for (const imp of input.imports) {
      if (!imp.external) imported.add(imp.path);
    }
  }
  return Object.keys(metafile.inputs).filter((input) => !imported.has(input));
}

export interface ImportChainIndex {
  /** First module (in breadth-first order from an entry) to import each input. */
  parents: Map<string, string>;
  /** Every module importing each input, for finding other roots. */
  importers: Map<string, string[]>;
  /** The bundle entry points. */
  entries: Set<string>;
}

/**
 * Visits every module reachable from `start` once, breadth-first, calling
 * `onVisit` with the module it was first reached from.
 */
function breadthFirst(
  start: Iterable<string>,
  neighbours: (module: string) => readonly string[],
  onVisit: (module: string, from: string) => void = () => {}
): void {
  const queue = [...start];
  const seen = new Set(queue);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    for (const next of neighbours(current)) {
      if (seen.has(next)) continue;
      seen.add(next);
      onVisit(next, current);
      queue.push(next);
    }
  }
}

function collectEntries(metafile: esbuild.Metafile): Set<string> {
  const entries = new Set<string>();
  for (const output of Object.values(metafile.outputs)) {
    if (output.entryPoint) entries.add(output.entryPoint);
  }
  return entries.size > 0 ? entries : new Set(findRootInputs(metafile));
}

/** The bundled (non-external) modules each input imports. */
function internalImports(metafile: esbuild.Metafile, input: string): string[] {
  return (metafile.inputs[input]?.imports ?? [])
    .filter((imp) => !imp.external)
    .map((imp) => imp.path);
}

/**
 * Walks the metafile input graph breadth-first from the bundle entries, so a
 * chain built from it is a shortest import path from an entry.
 */
export function buildImportChainIndex(
  metafile: esbuild.Metafile
): ImportChainIndex {
  const entries = collectEntries(metafile);

  const importers = new Map<string, string[]>();
  for (const input of Object.keys(metafile.inputs)) {
    for (const path of new Set(internalImports(metafile, input))) {
      const list = importers.get(path) ?? [];
      list.push(input);
      importers.set(path, list);
    }
  }

  const parents = new Map<string, string>();
  breadthFirst(
    entries,
    (input) => internalImports(metafile, input),
    (input, parent) => parents.set(input, parent)
  );
  return { parents, importers, entries };
}

/**
 * The import chain from a bundle entry down to `module`, inclusive. The
 * entries themselves are dropped when they are synthetic (the builder's
 * virtual entry that imports every workflow file), so the chain starts at the
 * first file the user wrote.
 */
export function importChainTo(
  index: ImportChainIndex,
  module: string
): string[] {
  const chain = [module];
  const seen = new Set(chain);
  let current = module;
  while (!index.entries.has(current)) {
    const parent = index.parents.get(current);
    if (parent === undefined || seen.has(parent)) break;
    seen.add(parent);
    chain.unshift(parent);
    current = parent;
  }
  return chain.filter((link) => !isVirtualEntry(index, link));
}

function isVirtualEntry(index: ImportChainIndex, module: string): boolean {
  return (
    index.entries.has(module) &&
    (isSyntheticPath(module) || /(^|\/)virtual-entry\.js$/.test(module))
  );
}

/**
 * The modules directly below the bundle entries (the workflow files, for the
 * workflow bundle) that import `module`, directly or transitively. `module`
 * itself is included when it is one of them.
 */
export function rootsReaching(
  index: ImportChainIndex,
  module: string
): string[] {
  const roots = new Set<string>();
  const isRealEntry = (input: string) =>
    index.entries.has(input) && !isVirtualEntry(index, input);
  if (isRealEntry(module)) roots.add(module);

  breadthFirst(
    [module],
    (current) => {
      const importers = index.importers.get(current) ?? [];
      // A module the virtual entry imports is itself a workflow file.
      if (importers.some((importer) => isVirtualEntry(index, importer))) {
        roots.add(current);
      }
      return index.entries.has(current)
        ? []
        : importers.filter((importer) => !isVirtualEntry(index, importer));
    },
    (importer) => {
      if (isRealEntry(importer)) roots.add(importer);
    }
  );
  return [...roots].sort();
}

/** Chains longer than this many modules are shortened in the middle. */
export const MAX_CHAIN_MODULES = 8;

/**
 * Formats an import chain one module per line:
 *
 * ```
 *   workflows/order.ts
 *   → lib/index.ts
 *   → lib/crypto.ts
 * ```
 *
 * Chains longer than `maxModules` keep their first two and last
 * `maxModules - 3` modules, with a line counting the ones left out, so the
 * workflow file and the module closest to the problem are always shown.
 */
export function formatImportChain(
  chain: readonly string[],
  {
    indent = '  ',
    maxModules = MAX_CHAIN_MODULES,
  }: { indent?: string; maxModules?: number } = {}
): string {
  const limit = Math.max(maxModules, 4);
  let shown: (string | number)[] = [...chain];
  if (chain.length > limit) {
    const head = chain.slice(0, 2);
    const tail = chain.slice(chain.length - (limit - 3));
    shown = [...head, chain.length - head.length - tail.length, ...tail];
  }
  return shown
    .map((link, i) => {
      const arrow = i === 0 ? '' : '→ ';
      if (typeof link === 'number') {
        return `${indent}${arrow}… ${link} more ${link === 1 ? 'module' : 'modules'}`;
      }
      return `${indent}${arrow}${link}`;
    })
    .join('\n');
}
