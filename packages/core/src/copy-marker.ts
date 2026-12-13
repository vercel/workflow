/**
 * Recognizes the `@workflow/core` copy marker in build output.
 *
 * Every release of `@workflow/core` carries a string literal of the form
 * `__WORKFLOW_CORE_COPY__@<version>__` (written into `src/version.ts` by
 * `scripts/write-version.mjs` and kept alive by `src/runtime/core-copy.ts`).
 * Bundlers and minifiers rename bindings but keep string literals, so the
 * marker survives any bundler, including packages that vendor core into their
 * own `dist` (eve does).
 *
 * Two different versions in one deployment are a correctness bug, not a size
 * problem: a run started by one release and replayed by another can disagree
 * on step IDs, event shapes or the spec version, and fails with
 * `CORRUPTED_EVENT_LOG` or a replay divergence. Build tooling scans its output
 * with {@link findWorkflowCoreCopyVersions} and fails the build when it finds
 * more than one version.
 *
 * This module has no dependencies so build tools can import it cheaply.
 */

const MARKER_PREFIX = '__WORKFLOW_CORE_COPY__@';
const MARKER_SUFFIX = '__';

/**
 * Build the marker for `version`. Exposed for tests and for tools that need
 * to recognize a specific release.
 */
export function workflowCoreCopyMarker(version: string): string {
  return `${MARKER_PREFIX}${version}${MARKER_SUFFIX}`;
}

/**
 * Matches one marker. A version never contains `_`, quotes or whitespace, so
 * the character class cannot run past the closing `__`. Built from parts so
 * this file does not itself look like a marker to a scanner.
 */
function markerPattern(): RegExp {
  return new RegExp(
    `${MARKER_PREFIX.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}([^_\\s"'\`\\\\]+)${MARKER_SUFFIX}`,
    'g'
  );
}

/**
 * Return the distinct `@workflow/core` versions whose copy marker appears in
 * `source`, sorted. Accepts a string or a `Buffer`/`Uint8Array` of UTF-8.
 */
export function findWorkflowCoreCopyVersions(
  source: string | Uint8Array
): string[] {
  const text =
    typeof source === 'string' ? source : new TextDecoder().decode(source);
  if (!text.includes(MARKER_PREFIX)) return [];
  const versions = new Set<string>();
  for (const match of text.matchAll(markerPattern())) {
    versions.add(match[1]);
  }
  return [...versions].sort();
}
