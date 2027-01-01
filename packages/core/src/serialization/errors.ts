/**
 * Shared error formatting utility for serialization failures.
 *
 * Used by the mode-specific serializers (workflow, step, client) to
 * produce consistent error messages with devalue path information.
 *
 * Returns a `{ message, hint }` pair so callers can throw a
 * `SerializationError(message, { hint, cause })` and have the hint flow
 * through the standard friendly-errors framing instead of being baked
 * into the message string.
 */

import { RuntimeDecryptionError } from '@workflow/errors';
import { DevalueError } from 'devalue';
import { runtimeLogger } from '../logger.js';

/**
 * Rethrow SDK runtime errors that must not be reframed as
 * `SerializationError`.
 *
 * The serialize/dehydrate wrappers catch every throw and reframe it as a
 * `SerializationError` (which classifies as `USER_ERROR`). That's correct
 * for genuine serialization failures, but a `RuntimeDecryptionError` from
 * the AES-GCM layer is an SDK-internal failure that must keep its identity
 * so the run-failure classifier routes it to `RUNTIME_ERROR`. Call this at
 * the top of each serialize catch block to let those errors propagate
 * unchanged.
 */
export function rethrowIfRuntimeError(error: unknown): void {
  if (RuntimeDecryptionError.is(error)) {
    throw error;
  }
}

/**
 * The brand on an `experimental_lock()` slot's `release` function, on both
 * engines (`slotOf` in `workflow/lock.ts`, `__lockSlot` in
 * `quickjs-runtime.ts`), so a serialization failure on a slot can say what
 * the value was. A registered symbol, the same in every realm.
 */
export const LOCK_SLOT_BRAND = '@workflow/core//LockSlot';

/** The name of the error the QuickJS codec throws on a slot. */
export const LOCK_SLOT_NOT_SERIALIZABLE = 'LockSlotNotSerializableError';

/** What a slot that would leave its run is told. */
export const LOCK_SLOT_SERIALIZATION_MESSAGE =
  'a lock slot from experimental_lock() cannot leave its workflow run';

/** Why a slot cannot be serialized, and what to do instead. */
export const LOCK_SLOT_SERIALIZATION_HINT =
  'Keep the slot in the workflow and release it there. Return or pass its fencingToken, key or leaseExpiresAt instead.';

/** Whether a serialization failure was on a lock slot. */
function isLockSlotFailure(error: unknown): boolean {
  if (error instanceof Error && error.name === LOCK_SLOT_NOT_SERIALIZABLE) {
    return true;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause !== undefined && cause !== error && isLockSlotFailure(cause)) {
    return true;
  }
  return (
    error instanceof DevalueError &&
    typeof error.value === 'function' &&
    Object.hasOwn(error.value, Symbol.for(LOCK_SLOT_BRAND))
  );
}

/**
 * Format a serialization error with context about what failed.
 * Extracts path, value, and reason from devalue's DevalueError when available.
 * Logs the problematic value to the console for better debugging.
 */
export function formatSerializationError(
  context: string,
  error: unknown
): { message: string; hint: string } {
  // `returning` for outputs, `passing` for everything that crosses the
  // boundary the other way (arguments, stream messages, etc.).
  const verb = context.includes('return value') ? 'returning' : 'passing';
  let message = `Failed to serialize ${context}`;
  if (error instanceof DevalueError && error.path) {
    message += ` at path "${error.path}"`;
  }
  if (isLockSlotFailure(error)) {
    return {
      message: `${message}: ${LOCK_SLOT_SERIALIZATION_MESSAGE}`,
      hint: LOCK_SLOT_SERIALIZATION_HINT,
    };
  }
  // Workflow can serialize a much richer set than the devalue defaults:
  // classes registered via `WORKFLOW_SERIALIZE`, FatalError / RetryableError
  // subclasses, AbortSignal, etc. Pointing at the foundations doc keeps
  // this hint accurate as the supported set grows, instead of repeating
  // a hardcoded list that drifts out of sync.
  const hint = `Ensure you're ${verb} workflow serializable types. Check the serialization docs to see what's serializable: https://workflow-sdk.dev/docs/foundations/serialization`;
  if (error instanceof DevalueError && error.value !== undefined) {
    runtimeLogger.error('Serialization failed', {
      context,
      problematicValue: error.value,
    });
  }
  return { message, hint };
}
