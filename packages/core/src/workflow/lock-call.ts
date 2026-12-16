import {
  DEFAULT_LOCK_LEASE_MS,
  describeRefusedValue,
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
  'allowReservedKey',
] as const satisfies readonly (keyof LockOptions)[];

/**
 * The options an unknown-option error names: `allowReservedKey` is accepted
 * but not advertised, since application code must not set it.
 */
const LOCK_OPTION_NAMES_SHOWN = ['concurrency', 'lease'] as const;

/**
 * The call as its `lock_created` carries it, checked the way the World checks
 * it.
 */
export function resolveLockCall(
  key: string,
  options: LockOptions | undefined
): {
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  allowReservedKey?: true;
} {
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
        // The option's name is not shown: it is the caller's data too, and
        // may come from the workflow's encrypted input.
        throw new RangeError(
          `experimental_lock(): unknown option. The options are ${LOCK_OPTION_NAMES_SHOWN.join(' and ')}.`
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
      // number, with the value in its message: the same invalid lease.
      parsed = undefined;
    }
    if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
      throw new RangeError(
        `experimental_lock(): invalid lease, got ${describeRefusedValue(options.lease)}. Expected a duration like "10m" or "1h", or milliseconds.`
      );
    }
    leaseTtlMs = Math.round(parsed);
  }
  if (
    options?.allowReservedKey !== undefined &&
    typeof options.allowReservedKey !== 'boolean'
  ) {
    throw new TypeError(
      `experimental_lock(): allowReservedKey must be true or false, got ${describeRefusedValue(options.allowReservedKey)}`
    );
  }
  const call = { key, concurrency, leaseTtlMs };
  try {
    validateLockCall({ ...call, allowReservedKey: options?.allowReservedKey });
  } catch (error) {
    throw new RangeError(`experimental_lock(): ${(error as Error).message}`);
  }
  return {
    ...call,
    // Sent, so the World checks the key the same way.
    ...(options?.allowReservedKey === true && { allowReservedKey: true }),
  };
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
