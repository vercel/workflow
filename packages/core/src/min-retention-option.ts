import type { StringValue } from 'ms';

/** A Hook retention as `createHook()` and `start({ hook })` accept it. */
export type MinRetentionValue = StringValue | Date | number;

/** The options that carry a Hook retention under either name. */
export interface MinRetentionOptions {
  minRetention?: MinRetentionValue;
  /** @deprecated Use `minRetention`. */
  experimental_minRetention?: MinRetentionValue;
}

function sameRetention(a: MinRetentionValue, b: MinRetentionValue): boolean {
  if (a === b) return true;
  const time = (value: MinRetentionValue) =>
    value instanceof Date ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as Date).getTime === 'function')
      ? (value as Date).getTime()
      : undefined;
  const at = time(a);
  return at !== undefined && at === time(b);
}

/**
 * The option name the caller used for the retention, for error messages that
 * name what was actually passed.
 */
export function minRetentionOptionName(
  options: MinRetentionOptions
): 'minRetention' | 'experimental_minRetention' {
  return options.minRetention === undefined &&
    options.experimental_minRetention !== undefined
    ? 'experimental_minRetention'
    : 'minRetention';
}

/**
 * Resolves `minRetention` and its deprecated alias `experimental_minRetention`.
 * Both may be passed only when they agree. `callSite` names the call in the
 * error, for example `createHook()`. The QuickJS guest's
 * `__resolveMinRetention` mirrors this, message included.
 */
export function resolveMinRetention(
  options: MinRetentionOptions,
  callSite: string
): MinRetentionValue | undefined {
  const { minRetention, experimental_minRetention } = options;
  if (
    minRetention !== undefined &&
    experimental_minRetention !== undefined &&
    !sameRetention(minRetention, experimental_minRetention)
  ) {
    throw new Error(
      `\`${callSite}\` was called with both \`minRetention\` and \`experimental_minRetention\` set to different values. \`experimental_minRetention\` is a deprecated alias for \`minRetention\`; pass only \`minRetention\`.`
    );
  }
  return minRetention ?? experimental_minRetention;
}
