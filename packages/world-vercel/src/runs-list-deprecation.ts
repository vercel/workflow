import { globalSingleton } from '@workflow/utils';

/**
 * Warning code on the `world.runs.list()` deprecation warning, so
 * `process.on('warning')` listeners can filter on it.
 */
export const RUNS_LIST_DEPRECATION_WARNING_CODE =
  'WORKFLOW_VERCEL_RUNS_LIST_DEPRECATED';

const RUNS_LIST_DEPRECATION_DOCS_URL =
  'https://workflow-sdk.dev/docs/api-reference/workflow-runtime/world/storage#runslist';

export const RUNS_LIST_DEPRECATION_MESSAGE = `\`world.runs.list()\` is deprecated on the Vercel World: it reads a fixed 30-day window and can fail with a scan-limit error on large projects. Use \`world.analytics.runs.list()\` with a \`startTime\`/\`endTime\` window, or \`world.runs.get(runId)\` for a single run. See ${RUNS_LIST_DEPRECATION_DOCS_URL}`;

// Process-wide, so every bundled copy of this module shares one latch and the
// warning prints once per process rather than once per bundler layer.
const state = globalSingleton(
  '@workflow/world-vercel//runsListDeprecation',
  1,
  () => ({ warned: false })
);

/**
 * Warn once per process that `world.runs.list()` is deprecated on the Vercel
 * World.
 *
 * Uses `process.emitWarning` with type `DeprecationWarning` where it exists,
 * so Node's `--no-deprecation`, `--throw-deprecation` and
 * `--trace-deprecation` flags apply. Falls back to `console.warn` elsewhere.
 */
export function warnRunsListDeprecated(): void {
  if (state.warned) return;
  state.warned = true;

  const proc = (
    globalThis as {
      process?: {
        emitWarning?: (
          message: string,
          options: { type: string; code: string }
        ) => void;
      };
    }
  ).process;
  if (typeof proc?.emitWarning === 'function') {
    proc.emitWarning(RUNS_LIST_DEPRECATION_MESSAGE, {
      type: 'DeprecationWarning',
      code: RUNS_LIST_DEPRECATION_WARNING_CODE,
    });
    return;
  }
  console.warn(`DeprecationWarning: ${RUNS_LIST_DEPRECATION_MESSAGE}`);
}

/**
 * Treat the warning as already emitted for this process, so
 * {@link warnRunsListDeprecated} stays silent.
 *
 * For a caller that has already told the user about the deprecation in its
 * own words, such as the Workflow CLI's `--withData` warning.
 */
export function markRunsListDeprecationWarned(): void {
  state.warned = true;
}

/**
 * Forget that the warning was emitted, so the next
 * {@link warnRunsListDeprecated} call warns again.
 *
 * @internal Test seam.
 */
export function resetRunsListDeprecationWarningForTest(): void {
  state.warned = false;
}
