import {
  DEFAULT_LOCK_LEASE_MS,
  SPEC_VERSION_LOCKS,
  validateLockCall,
} from '@workflow/world';
import ms from 'ms';
import type { LockOptions } from '../lock.js';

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
  const concurrency = options?.concurrency ?? 1;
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
        `experimental_lock(): invalid lease ${JSON.stringify(options.lease)}. Expected a duration like "10m" or "1h", or milliseconds.`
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
