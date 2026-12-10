/**
 * Build-time check that a deployment bundles a single version of
 * `@workflow/core`.
 *
 * Every function in a deployment shares the deployment's Workflow runs: the
 * function that calls `start()` writes the run, and the flow and step routes
 * replay it. When two releases of core end up in the same build, a run
 * written by one is replayed by the other. They can disagree on step IDs,
 * event shapes or the default spec version, and the run fails with
 * `CORRUPTED_EVENT_LOG` or a replay divergence, long after the build
 * succeeded. Typical causes are a dependency that pins its own `workflow`
 * (installed as a nested copy) and a package that vendors core into its own
 * `dist`, such as eve, installed at more than one version.
 *
 * Copies are found two ways, and the results are merged:
 *
 * - **Bundle inputs.** Every input in an esbuild metafile is attributed to
 *   the nearest `package.json`; inputs whose package is `@workflow/core`
 *   contribute that package's version. This sees every release, including
 *   ones older than the copy marker, as long as it was bundled from its own
 *   package directory.
 * - **Copy markers in the output.** Each release carries a
 *   `__WORKFLOW_CORE_COPY__@<version>__` literal (see
 *   `@workflow/core/copy-marker`). Scanning written output for it also finds
 *   copies vendored into another package's `dist`, where there is no
 *   `@workflow/core` `package.json` to read.
 *
 * This only covers the bundles a workflow builder writes. Output another
 * bundler finishes (a Next.js route that calls `start()`, eve's agents) is
 * checked by `vercel build`, which scans the whole deployment output for the
 * same marker (vercel/vercel#17895).
 */

import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { findWorkflowCoreCopyVersions } from '@workflow/core/copy-marker';
import { WorkflowBuildError } from '@workflow/errors';
import chalk from 'chalk';
import type * as esbuild from 'esbuild';

/**
 * Set to `1` to downgrade a mixed `@workflow/core` failure to a warning.
 *
 * The deployment still risks `CORRUPTED_EVENT_LOG` failures; this only exists
 * as an escape hatch while the duplicate is being removed.
 */
export const ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV =
  'WORKFLOW_ALLOW_MIXED_CORE_VERSIONS';

const CORE_PACKAGE_NAME = '@workflow/core';

/** Accumulates the `@workflow/core` copies found across one build. */
export class WorkflowCoreCopyTracker {
  /** Version → where each copy came from (package dirs or output files). */
  private readonly copies = new Map<string, Set<string>>();
  /** Directory → nearest package (`null` when none). */
  private readonly packageCache = new Map<
    string,
    Promise<{ dir: string; name?: string; version?: string } | null>
  >();

  constructor(private readonly workingDir: string) {}

  /**
   * Record the `@workflow/core` packages a bundle's inputs came from. Only
   * inputs that contribute code to an output count: esbuild lists every
   * parsed file in `metafile.inputs`, including ones tree-shaking removed
   * entirely, and a copy that ships no code cannot replay a run.
   */
  async recordMetafileInputs(metafile: esbuild.Metafile | undefined) {
    if (!metafile) return;
    const dirs = new Set<string>();
    for (const output of Object.values(metafile.outputs)) {
      for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
        if (bytesInOutput === 0) continue;
        const path = inputPath(input);
        if (!path) continue;
        dirs.add(dirname(resolve(this.workingDir, path)));
      }
    }
    await Promise.all(
      [...dirs].map(async (dir) => {
        const pkg = await this.nearestPackage(dir);
        if (pkg?.name === CORE_PACKAGE_NAME && pkg.version) {
          this.add(pkg.version, this.display(pkg.dir));
        }
      })
    );
  }

  /** Record the copy markers in a bundle's written output files. */
  async recordMetafileOutputs(metafile: esbuild.Metafile | undefined) {
    if (!metafile) return;
    await Promise.all(
      Object.keys(metafile.outputs)
        .filter((output) => /\.[cm]?js$/.test(output))
        .map((output) =>
          this.recordOutputFile(resolve(this.workingDir, output))
        )
    );
  }

  /** Record the copy markers in one output file, read from disk if needed. */
  async recordOutputFile(path: string, contents?: string | Uint8Array) {
    let source = contents;
    if (source === undefined) {
      try {
        source = await readFile(path);
      } catch {
        return;
      }
    }
    for (const version of findWorkflowCoreCopyVersions(source)) {
      this.add(version, this.display(path));
    }
  }

  /** Distinct versions recorded so far, sorted. */
  versions(): string[] {
    return [...this.copies.keys()].sort();
  }

  /**
   * Throw a {@link WorkflowBuildError} when more than one version has been
   * recorded. With {@link ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV} set, or
   * when `warnOnly` is true, print a warning instead.
   */
  assertSingleVersion({ warnOnly = false }: { warnOnly?: boolean } = {}) {
    if (this.copies.size <= 1) return;
    const message = formatMixedVersionsMessage(this.copies);
    if (
      warnOnly ||
      process.env[ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV] === '1'
    ) {
      console.warn(chalk.yellow(`⚠ ${message}`));
      return;
    }
    throw new WorkflowBuildError(message, {
      hint: `A run started by one version and replayed by another can fail with CORRUPTED_EVENT_LOG. Install a single version of \`workflow\` for the project (\`npm ls @workflow/core\` or \`pnpm why @workflow/core\` shows which packages pull in each copy), including in packages that bundle it, such as eve. Set ${ALLOW_MIXED_WORKFLOW_CORE_VERSIONS_ENV}=1 to downgrade this error to a warning.`,
    });
  }

  private add(version: string, where: string) {
    let wheres = this.copies.get(version);
    if (!wheres) {
      wheres = new Set();
      this.copies.set(version, wheres);
    }
    wheres.add(where);
  }

  private display(path: string): string {
    const rel = relative(this.workingDir, path).replace(/\\/g, '/');
    return rel === '' ? '.' : rel.startsWith('..') ? path : rel;
  }

  private nearestPackage(
    dir: string
  ): Promise<{ dir: string; name?: string; version?: string } | null> {
    let cached = this.packageCache.get(dir);
    if (!cached) {
      cached = (async () => {
        try {
          const pkg = JSON.parse(
            await readFile(join(dir, 'package.json'), 'utf8')
          ) as { name?: unknown; version?: unknown };
          // `{"type": "module"}` stubs inside `dist` directories have no
          // name; keep walking up to the real package.
          if (typeof pkg.name === 'string') {
            return {
              dir,
              name: pkg.name,
              version:
                typeof pkg.version === 'string' ? pkg.version : undefined,
            };
          }
        } catch {
          // No readable package.json here; keep walking up.
        }
        const parent = dirname(dir);
        return parent === dir ? null : this.nearestPackage(parent);
      })();
      this.packageCache.set(dir, cached);
    }
    return cached;
  }
}

/**
 * The file path of a metafile input key, or `undefined` for inputs that are
 * not files. esbuild keys file inputs by path relative to `absWorkingDir` and
 * prefixes every other namespace (`virtual:...`); `<stdin>` is the entry.
 */
function inputPath(input: string): string | undefined {
  if (input.startsWith('<')) return undefined;
  if (input.startsWith('file:')) return input.slice('file:'.length);
  // A namespace prefix has at least two characters, so `C:\...` stays a path.
  if (/^[a-z][\w-]+:/i.test(input)) return undefined;
  return input;
}

function formatMixedVersionsMessage(copies: Map<string, Set<string>>): string {
  const lines = [...copies.keys()].sort().map((version) => {
    const wheres = [...(copies.get(version) ?? [])].sort();
    return `  - ${version}: ${wheres.join(', ')}`;
  });
  return `This build bundles more than one version of ${CORE_PACKAGE_NAME}:\n${lines.join('\n')}`;
}
