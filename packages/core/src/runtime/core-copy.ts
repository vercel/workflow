import { globalSingleton } from '@workflow/utils';
import { version, WORKFLOW_CORE_COPY_MARKER } from '../version.js';

/**
 * Every copy of `@workflow/core` loaded in this process, by copy marker.
 *
 * Two copies of the same release are normal (Next.js compiles a bundled
 * package once per layer). Two different releases are not: runs started by
 * one and replayed by the other can fail with `CORRUPTED_EVENT_LOG`. The
 * build-time check in `@workflow/builders` is what prevents that; this is the
 * runtime backstop for output no workflow builder produced, and the reference
 * that keeps {@link WORKFLOW_CORE_COPY_MARKER} in every bundle that includes
 * the runtime, so build output can be scanned for it.
 */
const loadedCopies = globalSingleton('@workflow/core//loadedCopies', 1, () => ({
  markers: new Set<string>(),
  versions: new Set<string>(),
  reported: false,
}));

/**
 * Record a loaded copy of `@workflow/core` and report, once per process, when
 * copies of different versions are loaded together. Returns `copyVersion`.
 */
export function registerWorkflowCoreCopy(
  marker: string,
  copyVersion: string
): string {
  loadedCopies.markers.add(marker);
  loadedCopies.versions.add(copyVersion);
  if (loadedCopies.versions.size > 1 && !loadedCopies.reported) {
    loadedCopies.reported = true;
    console.error(
      `[workflow] This process loaded more than one version of @workflow/core (${[
        ...loadedCopies.versions,
      ]
        .sort()
        .join(
          ', '
        )}). Runs started by one version and replayed by another can fail with CORRUPTED_EVENT_LOG. Install a single version of \`workflow\` (and of any package that bundles it, such as eve) for the deployment.`
    );
  }
  return copyVersion;
}

/** Versions of every `@workflow/core` copy loaded in this process, sorted. */
export function getLoadedWorkflowCoreVersions(): string[] {
  return [...loadedCopies.versions].sort();
}

/** The version of this copy of `@workflow/core`. */
export const workflowCoreVersion = registerWorkflowCoreCopy(
  WORKFLOW_CORE_COPY_MARKER,
  version
);
