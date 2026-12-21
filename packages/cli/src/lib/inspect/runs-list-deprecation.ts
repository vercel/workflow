import { RUNS_LIST_DEPRECATION_WARNING_CODE } from '@workflow/world-vercel';

const MUTED = Symbol.for('@workflow/cli//mutedRunsListDeprecation');

type EmitWarning = typeof process.emitWarning & { [MUTED]?: true };

/**
 * Drop the Vercel World's one-time `world.runs.list()` deprecation warning
 * for the rest of this CLI process.
 *
 * `workflow inspect runs --withData` is the one listing that still reads
 * runs from storage, and it already prints its own deprecation warning for
 * the flag. Without this, the World's SDK-level warning would follow it
 * straight away and say the same thing about an API the user never called.
 * Every other warning passes through. Calling it again is a no-op.
 */
export function muteVercelRunsListDeprecationWarning(): void {
  const original = process.emitWarning as EmitWarning;
  if (original[MUTED]) return;
  const muted = function (
    this: typeof process,
    warning: string | Error,
    ...rest: unknown[]
  ) {
    const [options, code] = rest;
    const warningCode =
      typeof options === 'object' && options !== null
        ? (options as { code?: unknown }).code
        : code;
    if (warningCode === RUNS_LIST_DEPRECATION_WARNING_CODE) return;
    return (original as (...args: unknown[]) => void).call(
      this,
      warning,
      ...rest
    );
  } as EmitWarning;
  muted[MUTED] = true;
  process.emitWarning = muted;
}
