import { globalSingleton } from '@workflow/utils';

/**
 * Warning code attached to every `@workflow/ai` deprecation warning, so
 * `process.on('warning')` listeners can filter on it.
 */
export const DEPRECATION_WARNING_CODE = 'WORKFLOW_AI_DEPRECATED';

export const DEPRECATION_DOCS_URL =
  'https://workflow-sdk.dev/docs/api-reference/workflow-ai';

/**
 * Deprecated APIs and the `@ai-sdk/workflow` export that replaces each one.
 */
export const DEPRECATED_APIS = {
  DurableAgent: 'WorkflowAgent',
  WorkflowChatTransport: 'WorkflowChatTransport',
} as const;

export type DeprecatedApi = keyof typeof DEPRECATED_APIS;

const SINGLETON_NAME = '@workflow/ai//deprecationWarnings';
const SINGLETON_SHAPE_VERSION = 1;

// Process-wide so that every bundled copy of this module shares one latch.
const state = globalSingleton(SINGLETON_NAME, SINGLETON_SHAPE_VERSION, () => ({
  warned: new Set<DeprecatedApi>(),
}));

export function deprecationMessage(api: DeprecatedApi): string {
  return `\`${api}\` from \`@workflow/ai\` is deprecated. Use \`${DEPRECATED_APIS[api]}\` from \`@ai-sdk/workflow\` instead. See ${DEPRECATION_DOCS_URL}`;
}

/**
 * Warn once per process (or browser page) that `api` is deprecated.
 *
 * Uses `process.emitWarning` with type `DeprecationWarning` where it exists, so
 * Node's `--no-deprecation`, `--throw-deprecation` and `--trace-deprecation`
 * flags apply. Falls back to `console.warn` elsewhere (browsers).
 *
 * Do not call this from workflow (`"use workflow"`) code. The workflow sandbox
 * builds a fresh global scope for every invocation and has no
 * `process.emitWarning`, so the warning would print on every replay.
 */
export function warnDeprecated(api: DeprecatedApi): void {
  if (state.warned.has(api)) return;
  state.warned.add(api);

  const message = deprecationMessage(api);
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
    proc.emitWarning(message, {
      type: 'DeprecationWarning',
      code: DEPRECATION_WARNING_CODE,
    });
    return;
  }
  console.warn(`DeprecationWarning: ${message}`);
}

/**
 * Forget which warnings were emitted, so the next {@link warnDeprecated} call
 * for each API warns again.
 *
 * @internal Test seam.
 */
export function resetDeprecationWarningsForTest(): void {
  state.warned.clear();
}
