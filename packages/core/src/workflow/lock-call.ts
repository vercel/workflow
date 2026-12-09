import {
  DEFAULT_LOCK_LEASE_MS,
  SPEC_VERSION_LOCKS,
  validateLockCall,
} from '@workflow/world';
import ms from 'ms';
import type { LockOptions } from '../lock.js';

/**
 * The options `experimental_lock()` accepts. A call with any other option is
 * refused, so a misspelled or not yet supported one can't seem to take
 * effect. Add a new option here when it is supported.
 */
export const LOCK_OPTION_NAMES = [
  'concurrency',
  'lease',
] as const satisfies readonly (keyof LockOptions)[];

/** A refused value as a message shows it: `NaN` and `Infinity` as themselves. */
function describeValue(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

/**
 * The call as its `lock_created` carries it, checked the way the World checks
 * it.
 */
export function resolveLockCall(
  key: string,
  options: LockOptions | undefined
): { key: string; concurrency: number; leaseTtlMs: number } {
  if (
    options !== undefined &&
    (options === null || typeof options !== 'object')
  ) {
    throw new TypeError(
      'experimental_lock() expects an options object: { concurrency, lease }'
    );
  }
  if (options !== undefined) {
    for (const name of Object.keys(options)) {
      if (!(LOCK_OPTION_NAMES as readonly string[]).includes(name)) {
        throw new RangeError(
          `experimental_lock(): unknown option ${JSON.stringify(name)}. The options are ${LOCK_OPTION_NAMES.join(' and ')}.`
        );
      }
    }
  }
  // Only an absent option takes the default: `null` is refused like any
  // other value that is not a whole number.
  const concurrency =
    options?.concurrency === undefined ? 1 : options.concurrency;
  let leaseTtlMs = DEFAULT_LOCK_LEASE_MS;
  if (options?.lease !== undefined) {
    let parsed: unknown;
    try {
      parsed =
        typeof options.lease === 'number' ? options.lease : ms(options.lease);
    } catch {
      // `ms` throws on an empty string and on anything but a string or a
      // number: the same invalid lease.
      parsed = undefined;
    }
    if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
      throw new RangeError(
        `experimental_lock(): invalid lease ${describeValue(options.lease)}. Expected a duration like "10m" or "1h", or milliseconds.`
      );
    }
    leaseTtlMs = Math.round(parsed);
  }
  const call = { key, concurrency, leaseTtlMs };
  try {
    validateLockCall(call);
  } catch (error) {
    throw new RangeError(`experimental_lock(): ${(error as Error).message}`);
  }
  return call;
}

/** Why a run below spec 11 can't call `experimental_lock()`. */
export function lockSpecVersionMessage(
  runSpecVersion: number | undefined
): string {
  return (
    `experimental_lock() needs a run at spec version ${SPEC_VERSION_LOCKS} or later, ` +
    `and this run is at ${runSpecVersion ?? 'an unknown version'}. ` +
    `A World that keeps locks creates spec ${SPEC_VERSION_LOCKS} runs by default, unless WORKFLOW_SPEC_VERSION selects an earlier version.`
  );
}
