/**
 * Common reducers and revivers for types shared across all serialization modes.
 *
 * Handles: ArrayBuffer, BigInt, typed arrays, Date, Error, Headers, Map, Set,
 * RegExp, Request, Response, URL, URLSearchParams.
 *
 * Note: Uses Node.js Buffer for base64 encoding/decoding. For environments
 * without Buffer (e.g. QuickJS VM), a polyfill or alternative base64
 * implementation will be needed.
 */

import { types } from 'node:util';
import {
  FatalError,
  HookConflictError,
  HookForceClaimedError,
  LockConcurrencyTooHighError,
  LockFailedError,
  LockLostError,
  LockWaitError,
  LockWaitlistFullError,
  RateLimitMaxWaitError,
  RetryableError,
  RuntimeDecryptionError,
  StreamError,
  WorkflowStartError,
} from '@workflow/errors';
import {
  arrayBufferByteLength,
  dateGetDate,
  dateGetTime,
  dateToISOString,
  hasProperty,
  headersToEntries,
  isInstanceOfPrototype,
  mapToEntries,
  readProperty,
  recordGuestCode,
  regExpFlags,
  regExpSource,
  setToValues,
  urlHref,
  urlSearchParamsToString,
  viewInfo,
} from '../hardened.js';
import type { Reducers, Revivers, SerializableSpecial } from '../types.js';

// ---- Base64 helpers ----

function arrayBufferToBase64(
  value: ArrayBufferLike,
  offset: number,
  length: number
): string {
  // Avoid returning falsy value for zero-length buffers
  if (length === 0) return '.';
  // Create a proper copy to avoid ArrayBuffer detachment issues
  const uint8 = new Uint8Array(value, offset, length);
  return Buffer.from(uint8).toString('base64');
}

function viewToBase64(value: ArrayBufferView): string {
  // Read the view's range through internal-slot getters (see hardened.ts):
  // own properties shadowing `buffer`/`byteOffset`/`byteLength` (or patched
  // prototype getters in the sandbox realm) cannot change which bytes are
  // serialized.
  const info = viewInfo(value);
  return arrayBufferToBase64(info.buffer, info.byteOffset, info.byteLength);
}

function reviveArrayBuffer(
  value: string,
  global: Record<string, any>
): ArrayBuffer {
  const base64 = value === '.' ? '' : value;
  const buffer = Buffer.from(base64, 'base64');
  const arrayBuffer = new global.ArrayBuffer(buffer.length);
  const uint8Array = new global.Uint8Array(arrayBuffer);
  uint8Array.set(buffer);
  return arrayBuffer;
}

function revive(str: string) {
  // devalue.stringify() always produces valid JSON: special values
  // (undefined, NaN, Infinity, -0) are encoded as negative integer
  // sentinels and the remaining structure is ordinary JSON. Parsing
  // with JSON.parse yields the flattened form that unflatten() expects.
  return JSON.parse(str);
}

// ---- Error subclass helpers ----

/**
 * The shared shape that every Error-subclass reducer in this module
 * produces. Some subclasses (e.g. `AggregateError`, `RetryableError`) extend
 * this with additional fields by spreading the base payload.
 */
type BaseErrorPayload = {
  message: string;
  stack?: string;
  cause?: unknown;
};

/**
 * Subset of `SerializableSpecial` keys whose payload shape is exactly the
 * `BaseErrorPayload`. `makeErrorSubclassReducer` is constrained to only
 * these keys so its return type is sound; subclasses that need extra
 * fields (like `AggregateError.errors` or `RetryableError.retryAfter`) use
 * `reduceErrorBase` directly and extend the result.
 */
type SimpleErrorSubclassKey = {
  [K in keyof SerializableSpecial]: SerializableSpecial[K] extends BaseErrorPayload
    ? BaseErrorPayload extends SerializableSpecial[K]
      ? K
      : never
    : never;
}[keyof SerializableSpecial];

/**
 * Reads `error.stack` for serialization. A natural V8 error carries `stack`
 * as an own *accessor* whose first invocation formats and caches the trace.
 * That read is not passive: it executes `Error.prepareStackTrace` when the
 * realm has one installed, and the format-and-cache itself is
 * workflow-visible (a formatter installed later never runs for an
 * already-materialized error). A cold replay repeats neither (it skips
 * dehydration entirely), so the read is recorded as guest code. A
 * data-property `stack` (rehydrated errors, workflow-assigned strings)
 * reads passively.
 */
function readErrorStack(value: unknown): string | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value as object, 'stack');
  if (descriptor && 'value' in descriptor) {
    return descriptor.value as string | undefined;
  }
  recordGuestCode('getter', 'stack');
  if (descriptor?.get) {
    return descriptor.get.call(value) as string | undefined;
  }
  return readProperty(value, 'stack') as string | undefined;
}

/**
 * Reduces any native Error instance to the shared `BaseErrorPayload` shape,
 * preserving `cause` only when present (to distinguish "no cause" from
 * "cause is undefined"). Used directly by reducers for subclasses that need
 * to extend the shape with additional fields.
 *
 * `types.isNativeError()` is used instead of `instanceof` for cross-VM safety:
 * errors may originate from a different VM context, and `instanceof` fails
 * across VM boundaries since each context has its own Error constructor.
 */
function reduceErrorBase(value: unknown): BaseErrorPayload | false {
  if (!types.isNativeError(value)) return false;
  // `message`/`cause` are own data properties on natural errors, so the
  // descriptor-based reads cost nothing; a sandbox-defined accessor
  // (e.g. a getter on an Error subclass) is still invoked but recorded.
  const reduced: BaseErrorPayload = {
    message: readProperty(value, 'message') as string,
    stack: readErrorStack(value),
  };
  if (hasProperty(value, 'cause')) reduced.cause = readProperty(value, 'cause');
  return reduced;
}

/**
 * Reduces a native error to the shared `BaseErrorPayload`, but only when its
 * `name` instance property matches `subclassName`. Used by:
 *   - `makeErrorSubclassReducer`, for subclasses whose serialized shape is
 *     exactly `BaseErrorPayload`.
 *   - Inline reducers for subclasses that extend the shape with additional
 *     fields (e.g. `AggregateError.errors`, `RetryableError.retryAfter`).
 *
 * Matching by `value.name` (instead of `value.constructor?.name`) works with
 * bundlers that emit the class as an anonymous expression. E.g. Turbopack
 * compiles `export class FatalError extends Error {…}` to a registration call
 * like `e.s(["FatalError", 0, class extends Error {…}])`, and the resulting
 * constructor has `name === ''`. Since every Error subclass we care about
 * sets `this.name` explicitly in its constructor (built-in subclasses do this
 * automatically; `FatalError`/`RetryableError` do it in user code), the
 * instance property is the reliable identity marker across realms and
 * bundlers.
 */
function reduceNamedErrorSubclassBase(
  subclassName: string,
  value: unknown
): BaseErrorPayload | false {
  if (!types.isNativeError(value)) return false;
  if (readProperty(value, 'name') !== subclassName) return false;
  return reduceErrorBase(value);
}

/**
 * Creates a reducer for a built-in Error subclass whose serialized shape is
 * exactly `BaseErrorPayload` (no extra fields). The reducer matches by
 * constructor name (after the isNativeError gate), since `instanceof` may
 * fail across VM boundaries.
 */
function makeErrorSubclassReducer<K extends SimpleErrorSubclassKey>(
  subclassName: K
) {
  return (value: unknown): SerializableSpecial[K] | false => {
    const base = reduceNamedErrorSubclassBase(subclassName, value);
    if (!base) return false;
    return base as SerializableSpecial[K];
  };
}

/**
 * Creates a reviver for a built-in Error subclass. Reconstructs the correct
 * built-in Error type using the context's constructor. The `cause` option is
 * only passed when the serialized data includes it, preserving the distinction
 * between "no cause" and "cause is undefined".
 */
function makeErrorSubclassReviver<K extends keyof SerializableSpecial>(
  global: Record<string, any>,
  ctorName: string
) {
  return (value: SerializableSpecial[K]) => {
    const v = value as BaseErrorPayload;
    const opts = 'cause' in v ? { cause: v.cause } : undefined;
    const Ctor = global[ctorName];
    const error: Error = new Ctor(v.message, opts);
    if (v.stack !== undefined) error.stack = v.stack;
    return error;
  };
}

// ---- Reducers ----

export function getCommonReducers(
  // The `global` parameter is retained for API compatibility, but the
  // reducers no longer perform `instanceof global.X` checks: classification
  // is done with engine-level brand checks (realm-agnostic, immune to
  // reassigned sandbox globals and `Symbol.hasInstance`), and extraction
  // goes through intrinsics captured at host boot. See ../hardened.ts.
  _global: Record<string, any> = globalThis
): Partial<Reducers> {
  return {
    ArrayBuffer: (value) =>
      types.isArrayBuffer(value) &&
      arrayBufferToBase64(value, 0, arrayBufferByteLength(value)),
    BigInt: (value) =>
      // String(bigint) is a spec-internal numeric conversion: unlike
      // `value.toString()`, it never consults BigInt.prototype.
      typeof value === 'bigint' && String(value),
    BigInt64Array: (value) =>
      types.isBigInt64Array(value) && viewToBase64(value),
    BigUint64Array: (value) =>
      types.isBigUint64Array(value) && viewToBase64(value),
    // Claims `DataView` for the same reason every typed array is claimed:
    // devalue's built-in `DataView` encoding emits the *whole* backing
    // ArrayBuffer plus the view's offset and length. For a view onto Node's
    // shared `Buffer` pool (`Buffer.allocUnsafe`, and `Buffer.from` below
    // `Buffer.poolSize >>> 1`) that whole buffer is 8 KiB of unrelated
    // allocations, so a four-byte view would persist bytes the workflow
    // never handed us into the run's event log. Base64 of the viewed range
    // keeps the payload to the bytes the view actually spans.
    //
    // The tag deliberately is *not* `DataView`. devalue skips its built-in
    // branch for any tag that has a custom reviver, so registering one under
    // that name would strip the bounds off `["DataView", buf, offset, length]`
    // tuples already in event logs — the o11y UI and CLI read those with
    // current code, and would render the whole pooled slab this reducer
    // exists to keep out. Under a distinct tag the built-in branch stays
    // reachable and those payloads still revive with their bounds.
    DataViewBytes: (value) => types.isDataView(value) && viewToBase64(value),
    Date: (value) => {
      // Brand check + captured intrinsics: a sandbox-side patch of
      // `Date.prototype.toISOString` (e.g. a Temporal polyfill wrapping it)
      // is never executed, and cannot perturb VM state during serialization.
      if (!types.isDate(value)) return false;
      const valid = !Number.isNaN(dateGetDate(value));
      return valid ? dateToISOString(value) : '.';
    },
    // DOMException is a special case: it `instanceof Error` is true in Node,
    // but `types.isNativeError()` returns FALSE for it, so the generic Error
    // reducer (which gates on isNativeError) won't match. Check it explicitly
    // by constructor name + Error inheritance so we catch DOMExceptions from
    // any realm (cross-VM safety: instanceof global.DOMException would fail
    // for instances minted in another context).
    DOMException: (value) => {
      if (value === null || typeof value !== 'object') return false;
      const ctor = readProperty(value, 'constructor');
      if (!ctor || readProperty(ctor, 'name') !== 'DOMException') return false;
      const reduced: SerializableSpecial['DOMException'] = {
        message: readProperty(value, 'message') as string,
        name: readProperty(value, 'name') as string,
        stack: readErrorStack(value),
      };
      if (hasProperty(value, 'cause')) {
        reduced.cause = readProperty(value, 'cause');
      }
      return reduced;
    },
    // Error subclass reducers are intentionally placed before the base Error
    // reducer because devalue uses first-match-wins. Subclass-specific reducers
    // must be checked first so that e.g. a TypeError is serialized as "TypeError"
    // rather than falling through to the generic "Error" reducer.
    // See `makeErrorSubclassReducer` for implementation details.
    EvalError: makeErrorSubclassReducer('EvalError'),
    FatalError: makeErrorSubclassReducer('FatalError'),
    HookConflictError: (value) => {
      const base = reduceNamedErrorSubclassBase('HookConflictError', value);
      if (!base) return false;
      const reduced: SerializableSpecial['HookConflictError'] = {
        ...base,
        token: readProperty(value, 'token') as HookConflictError['token'],
      };
      const conflictingRunId = readProperty(value, 'conflictingRunId') as
        | HookConflictError['conflictingRunId']
        | undefined;
      if (conflictingRunId !== undefined) {
        reduced.conflictingRunId = conflictingRunId;
      }
      if (readProperty(value, 'kind') === 'start') reduced.kind = 'start';
      return reduced;
    },
    HookForceClaimedError: (value) => {
      const base = reduceNamedErrorSubclassBase('HookForceClaimedError', value);
      if (!base) return false;
      const reduced: SerializableSpecial['HookForceClaimedError'] = {
        ...base,
        token: readProperty(value, 'token') as HookForceClaimedError['token'],
        claimedByRunId: readProperty(
          value,
          'claimedByRunId'
        ) as HookForceClaimedError['claimedByRunId'],
      };
      const claimedByHookId = readProperty(value, 'claimedByHookId') as
        | HookForceClaimedError['claimedByHookId']
        | undefined;
      if (claimedByHookId !== undefined) {
        reduced.claimedByHookId = claimedByHookId;
      }
      return reduced;
    },
    // RateLimitMaxWaitError carries the key and the slot it would have had;
    // a workflow may pass a caught one to a step.
    RateLimitMaxWaitError: (value) => {
      const base = reduceNamedErrorSubclassBase('RateLimitMaxWaitError', value);
      if (!base) return false;
      const reduced: SerializableSpecial['RateLimitMaxWaitError'] = {
        ...base,
        key: readProperty(value, 'key') as RateLimitMaxWaitError['key'],
      };
      const wouldAcquireAt = readProperty(value, 'wouldAcquireAt') as
        | RateLimitMaxWaitError['wouldAcquireAt']
        | undefined;
      if (wouldAcquireAt !== undefined) reduced.wouldAcquireAt = wouldAcquireAt;
      return reduced;
    },
    // The lock errors carry their key (and why the call ended, or the slot
    // whose lease ran out); a workflow
    // may pass a caught one to a step.
    LockWaitlistFullError: (value) => {
      const base = reduceNamedErrorSubclassBase('LockWaitlistFullError', value);
      if (!base) return false;
      return {
        ...base,
        key: readProperty(value, 'key') as LockWaitlistFullError['key'],
      } satisfies SerializableSpecial['LockWaitlistFullError'];
    },
    LockLostError: (value) => {
      const base = reduceNamedErrorSubclassBase('LockLostError', value);
      if (!base) return false;
      return {
        ...base,
        key: readProperty(value, 'key') as LockLostError['key'],
        fencingToken: readProperty(
          value,
          'fencingToken'
        ) as LockLostError['fencingToken'],
        leaseExpiresAt: readProperty(
          value,
          'leaseExpiresAt'
        ) as LockLostError['leaseExpiresAt'],
      } satisfies SerializableSpecial['LockLostError'];
    },
    LockConcurrencyTooHighError: (value) => {
      const base = reduceNamedErrorSubclassBase(
        'LockConcurrencyTooHighError',
        value
      );
      if (!base) return false;
      const reduced: SerializableSpecial['LockConcurrencyTooHighError'] = {
        ...base,
        key: readProperty(value, 'key') as LockConcurrencyTooHighError['key'],
        concurrency: readProperty(
          value,
          'concurrency'
        ) as LockConcurrencyTooHighError['concurrency'],
      };
      const maxConcurrency = readProperty(value, 'maxConcurrency') as
        | LockConcurrencyTooHighError['maxConcurrency']
        | undefined;
      if (maxConcurrency !== undefined) reduced.maxConcurrency = maxConcurrency;
      return reduced;
    },
    LockFailedError: (value) => {
      const base = reduceNamedErrorSubclassBase('LockFailedError', value);
      if (!base) return false;
      return {
        ...base,
        key: readProperty(value, 'key') as LockFailedError['key'],
        reason: readProperty(value, 'reason') as LockFailedError['reason'],
      } satisfies SerializableSpecial['LockFailedError'];
    },
    LockWaitError: (value) => {
      const base = reduceNamedErrorSubclassBase('LockWaitError', value);
      if (!base) return false;
      return {
        ...base,
        key: readProperty(value, 'key') as LockWaitError['key'],
      } satisfies SerializableSpecial['LockWaitError'];
    },
    // WorkflowStartError carries the candidate run and the stage that could
    // not be confirmed; `start()` is a step, so it crosses into workflows.
    WorkflowStartError: (value) => {
      const base = reduceNamedErrorSubclassBase('WorkflowStartError', value);
      if (!base) return false;
      const reduced: SerializableSpecial['WorkflowStartError'] = {
        ...base,
        runId: readProperty(value, 'runId') as WorkflowStartError['runId'],
        stage: readProperty(value, 'stage') as WorkflowStartError['stage'],
      };
      return reduced;
    },
    RangeError: makeErrorSubclassReducer('RangeError'),
    ReferenceError: makeErrorSubclassReducer('ReferenceError'),
    // RetryableError carries an extra `retryAfter` Date that we serialize as
    // a numeric epoch timestamp. The Date reducer uses `instanceof global.Date`,
    // which fails for Dates from a different VM realm; serializing as a
    // number sidesteps that issue.
    RetryableError: (value) => {
      const base = reduceNamedErrorSubclassBase('RetryableError', value);
      if (!base) return false;
      const retryAfterRaw = readProperty(value, 'retryAfter');
      let retryAfter: number;
      if (types.isDate(retryAfterRaw)) {
        // Genuine Date (any realm): read the epoch through the intrinsic.
        const t = dateGetTime(retryAfterRaw);
        retryAfter = Number.isNaN(t) ? Date.now() + 1000 : t;
      } else if (retryAfterRaw && typeof retryAfterRaw === 'object') {
        // Duck-typed date-like: invoking its getTime() runs workflow code.
        const getTime = readProperty(retryAfterRaw, 'getTime');
        if (typeof getTime === 'function') {
          recordGuestCode('method', 'getTime');
          const t = (getTime as (this: unknown) => number).call(retryAfterRaw);
          retryAfter = Number.isNaN(t) ? Date.now() + 1000 : t;
        } else {
          retryAfter = Date.now() + 1000;
        }
      } else if (
        typeof retryAfterRaw === 'string' ||
        typeof retryAfterRaw === 'number'
      ) {
        const t = new Date(retryAfterRaw).getTime();
        retryAfter = Number.isNaN(t) ? Date.now() + 1000 : t;
      } else {
        retryAfter = Date.now() + 1000;
      }
      return {
        ...base,
        retryAfter,
      } satisfies SerializableSpecial['RetryableError'];
    },
    // RuntimeDecryptionError carries an extra `context` object (operation,
    // byteLength, formatPrefix) that the generic Error reducer would drop.
    // Preserve it so the diagnostic data survives the run-error round trip.
    RuntimeDecryptionError: (value) => {
      const base = reduceNamedErrorSubclassBase(
        'RuntimeDecryptionError',
        value
      );
      if (!base) return false;
      const reduced: SerializableSpecial['RuntimeDecryptionError'] = {
        ...base,
      };
      const context = readProperty(value, 'context') as
        | RuntimeDecryptionError['context']
        | undefined;
      if (context !== undefined) {
        reduced.context = context;
      }
      return reduced;
    },
    StreamError: (value) => {
      const base = reduceNamedErrorSubclassBase('StreamError', value);
      if (!base) return false;
      const reduced: SerializableSpecial['StreamError'] = { ...base };
      const status = readProperty(value, 'status');
      const url = readProperty(value, 'url');
      if (typeof status === 'number') reduced.status = status;
      if (typeof url === 'string') reduced.url = url;
      return reduced;
    },
    SyntaxError: makeErrorSubclassReducer('SyntaxError'),
    TypeError: makeErrorSubclassReducer('TypeError'),
    URIError: makeErrorSubclassReducer('URIError'),
    // AggregateError is similar to other subclasses but also preserves the
    // `errors` array. We extend the base helper's output here.
    AggregateError: (value) => {
      const base = reduceNamedErrorSubclassBase('AggregateError', value);
      if (!base) return false;
      return {
        ...base,
        errors: readProperty(value, 'errors') as AggregateError['errors'],
      } satisfies SerializableSpecial['AggregateError'];
    },
    // Base Error reducer: catch-all for any Error instance not matched by a
    // specific subclass reducer above (including user Error subclasses without
    // WORKFLOW_SERIALIZE). Preserves `name` so the error's identity is retained
    // even though the exact class cannot be reconstructed.
    Error: (value) => {
      if (!types.isNativeError(value)) return false;
      const reduced: SerializableSpecial['Error'] = {
        name: readProperty(value, 'name') as string,
        message: readProperty(value, 'message') as string,
        stack: readErrorStack(value),
      };
      if (hasProperty(value, 'cause')) {
        reduced.cause = readProperty(value, 'cause');
      }
      return reduced;
    },
    Float32Array: (value) => types.isFloat32Array(value) && viewToBase64(value),
    Float64Array: (value) => types.isFloat64Array(value) && viewToBase64(value),
    // Headers is a host class injected into the sandbox, so its (shared)
    // prototype is reachable from workflow code; iterate through the
    // boot-captured iterator instead of a live Symbol.iterator lookup.
    Headers: (value) =>
      isInstanceOfPrototype(value, Headers.prototype) &&
      headersToEntries(value as Headers),
    Int8Array: (value) => types.isInt8Array(value) && viewToBase64(value),
    Int16Array: (value) => types.isInt16Array(value) && viewToBase64(value),
    Int32Array: (value) => types.isInt32Array(value) && viewToBase64(value),
    // Engine brand check + host-realm iteration: a patched
    // `Map.prototype[Symbol.iterator]` in the sandbox is never consulted.
    Map: (value) =>
      types.isMap(value) && mapToEntries(value as Map<unknown, unknown>),
    RegExp: (value) =>
      types.isRegExp(value) && {
        source: regExpSource(value),
        flags: regExpFlags(value),
      },
    // Request and Response are intentionally NOT in common reducers.
    // They require mode-specific revivers (stream handling, etc.) and
    // including them here without matching revivers would cause them
    // to deserialize as plain objects.
    Set: (value) => types.isSet(value) && setToValues(value as Set<unknown>),
    URL: (value) =>
      isInstanceOfPrototype(value, URL.prototype) && urlHref(value as URL),
    WorkflowFunction: (value) => {
      // Only match function references with a workflowId property (set by
      // the SWC compiler on workflow functions). Plain { workflowId } objects
      // are NOT matched; this prevents infinite recursion since the reduced
      // form { workflowId } is a plain object, not a function.
      if (typeof value !== 'function') return false;
      const workflowId = readProperty(value, 'workflowId');
      if (typeof workflowId !== 'string') return false;
      return { workflowId };
    },
    URLSearchParams: (value) => {
      if (!isInstanceOfPrototype(value, URLSearchParams.prototype)) {
        return false;
      }
      const text = urlSearchParamsToString(value as URLSearchParams);
      return text === '' ? '.' : text;
    },
    Uint8Array: (value) => types.isUint8Array(value) && viewToBase64(value),
    Uint8ClampedArray: (value) =>
      types.isUint8ClampedArray(value) && viewToBase64(value),
    Uint16Array: (value) => types.isUint16Array(value) && viewToBase64(value),
    Uint32Array: (value) => types.isUint32Array(value) && viewToBase64(value),
  };
}

// ---- Revivers ----

export function getCommonRevivers(
  global: Record<string, any> = globalThis
): Partial<Revivers> {
  return {
    ArrayBuffer: (value: string) => reviveArrayBuffer(value, global),
    BigInt: (value: string) => global.BigInt(value),
    BigInt64Array: (value: string) =>
      new global.BigInt64Array(reviveArrayBuffer(value, global)),
    BigUint64Array: (value: string) =>
      new global.BigUint64Array(reviveArrayBuffer(value, global)),
    // No `DataView` reviver: see the `DataViewBytes` reducer. Older payloads
    // tagged `DataView` must keep reaching devalue's built-in branch.
    DataViewBytes: (value: string) =>
      new global.DataView(reviveArrayBuffer(value, global)),
    Date: (value) => new global.Date(value),
    DOMException: (value) => {
      const error = new global.DOMException(value.message, value.name);
      if (value.stack !== undefined) error.stack = value.stack;
      // DOMException's constructor doesn't accept a cause option, so
      // we set it manually when present in the serialized data.
      if ('cause' in value) error.cause = value.cause;
      return error;
    },
    // Error subclass revivers reconstruct the correct built-in Error type.
    // See `makeErrorSubclassReviver` for implementation details.
    EvalError: makeErrorSubclassReviver(global, 'EvalError'),
    // `FatalError` and `RetryableError` are not built-ins, so we resolve them
    // from the consumer's `globalThis` via a `Symbol.for(...)` key registered
    // by `@workflow/errors` on load. This makes `instanceof FatalError` work
    // in user code that lives in a different realm than this reducer module
    // (e.g. when the host hydrates a value destined for a workflow VM
    // context). See the registration block at the bottom of
    // `packages/errors/src/index.ts` for details. Falls back to the imported
    // class for environments where no bundled `@workflow/errors` has loaded
    // in the consumer realm.
    FatalError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//FatalError')
        ] as typeof FatalError | undefined) ?? FatalError;
      const error = new Ctor(value.message);
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) error.cause = value.cause;
      return error;
    },
    HookConflictError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//HookConflictError')
        ] as typeof HookConflictError | undefined) ?? HookConflictError;
      const error = new Ctor(
        value.token,
        value.conflictingRunId,
        value.kind === 'start' ? { kind: 'start' } : undefined
      );
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    HookForceClaimedError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//HookForceClaimedError')
        ] as typeof HookForceClaimedError | undefined) ?? HookForceClaimedError;
      const error = new Ctor(
        value.token,
        value.claimedByRunId,
        value.claimedByHookId
      );
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    RateLimitMaxWaitError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//RateLimitMaxWaitError')
        ] as typeof RateLimitMaxWaitError | undefined) ?? RateLimitMaxWaitError;
      const error = new Ctor(value.key, value.wouldAcquireAt);
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    LockWaitlistFullError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//LockWaitlistFullError')
        ] as typeof LockWaitlistFullError | undefined) ?? LockWaitlistFullError;
      const error = new Ctor(value.key);
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    LockLostError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//LockLostError')
        ] as typeof LockLostError | undefined) ?? LockLostError;
      const error = new Ctor(
        value.key,
        value.fencingToken,
        value.leaseExpiresAt
      );
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    LockConcurrencyTooHighError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//LockConcurrencyTooHighError')
        ] as typeof LockConcurrencyTooHighError | undefined) ??
        LockConcurrencyTooHighError;
      const error = new Ctor(
        value.key,
        value.concurrency,
        value.maxConcurrency
      );
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    LockFailedError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//LockFailedError')
        ] as typeof LockFailedError | undefined) ?? LockFailedError;
      const error = new Ctor(value.key, value.reason);
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    LockWaitError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//LockWaitError')
        ] as typeof LockWaitError | undefined) ?? LockWaitError;
      const error = new Ctor(value.key);
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) {
        (error as Error & { cause?: unknown }).cause = value.cause;
      }
      return error;
    },
    WorkflowStartError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//WorkflowStartError')
        ] as typeof WorkflowStartError | undefined) ?? WorkflowStartError;
      const error = new Ctor(value.runId, value.stage, value.cause);
      error.message = value.message;
      if (value.stack !== undefined) error.stack = value.stack;
      return error;
    },
    RangeError: makeErrorSubclassReviver(global, 'RangeError'),
    ReferenceError: makeErrorSubclassReviver(global, 'ReferenceError'),
    RetryableError: (value) => {
      // Use the context's `Date` constructor (matching the rest of this
      // module) so the resulting `retryAfter` Date passes `instanceof
      // global.Date` checks in the target realm. See the FatalError reviver
      // above for why we resolve `RetryableError` from the consumer's
      // globalThis instead of the imported class.
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//RetryableError')
        ] as typeof RetryableError | undefined) ?? RetryableError;
      const error = new Ctor(value.message, {
        retryAfter: new global.Date(value.retryAfter),
      });
      if (value.stack !== undefined) error.stack = value.stack;
      if ('cause' in value) error.cause = value.cause;
      return error;
    },
    RuntimeDecryptionError: (value) => {
      // Resolve from the consumer's globalThis (see the FatalError reviver
      // above) so `instanceof RuntimeDecryptionError` holds across realms.
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//RuntimeDecryptionError')
        ] as typeof RuntimeDecryptionError | undefined) ??
        RuntimeDecryptionError;
      const opts: ConstructorParameters<typeof RuntimeDecryptionError>[1] = {};
      if ('cause' in value) opts.cause = value.cause;
      if (value.context !== undefined) opts.context = value.context;
      const error = new Ctor(value.message, opts);
      if (value.stack !== undefined) error.stack = value.stack;
      return error;
    },
    StreamError: (value) => {
      const Ctor =
        ((global as Record<symbol, unknown>)[
          Symbol.for('@workflow/errors//StreamError')
        ] as typeof StreamError | undefined) ?? StreamError;
      const error = new Ctor(value.message, {
        ...('cause' in value ? { cause: value.cause } : {}),
        status: value.status,
        url: value.url,
      });
      if (value.stack !== undefined) error.stack = value.stack;
      return error;
    },
    SyntaxError: makeErrorSubclassReviver(global, 'SyntaxError'),
    TypeError: makeErrorSubclassReviver(global, 'TypeError'),
    URIError: makeErrorSubclassReviver(global, 'URIError'),
    AggregateError: (value) => {
      const opts = 'cause' in value ? { cause: value.cause } : undefined;
      // An error renamed to `AggregateError` without an `errors` array
      // reduces with `errors: undefined`, which the constructor cannot iterate.
      const error = new global.AggregateError(
        value.errors ?? [],
        value.message,
        opts
      );
      if (value.stack !== undefined) error.stack = value.stack;
      return error;
    },
    // Base Error reviver: used for plain Error instances and unrecognized
    // Error subclasses. Preserves `name` so the error's identity is retained.
    Error: (value) => {
      const opts = 'cause' in value ? { cause: value.cause } : undefined;
      const error = new global.Error(value.message, opts);
      error.name = value.name;
      if (value.stack !== undefined) error.stack = value.stack;
      return error;
    },
    Float32Array: (value: string) =>
      new global.Float32Array(reviveArrayBuffer(value, global)),
    Float64Array: (value: string) =>
      new global.Float64Array(reviveArrayBuffer(value, global)),
    Headers: (value) => new global.Headers(value),
    Int8Array: (value: string) =>
      new global.Int8Array(reviveArrayBuffer(value, global)),
    Int16Array: (value: string) =>
      new global.Int16Array(reviveArrayBuffer(value, global)),
    Int32Array: (value: string) =>
      new global.Int32Array(reviveArrayBuffer(value, global)),
    Map: (value) => new global.Map(value),
    RegExp: (value) => new global.RegExp(value.source, value.flags),
    Set: (value) => new global.Set(value),
    URL: (value) => new global.URL(value),
    WorkflowFunction: (value) =>
      Object.assign(
        () => {
          throw new Error(
            'Workflow functions cannot be called directly. Use start() to invoke them.'
          );
        },
        { workflowId: value.workflowId }
      ),
    URLSearchParams: (value) =>
      new global.URLSearchParams(value === '.' ? '' : value),
    Uint8Array: (value: string) =>
      new global.Uint8Array(reviveArrayBuffer(value, global)),
    Uint8ClampedArray: (value: string) =>
      new global.Uint8ClampedArray(reviveArrayBuffer(value, global)),
    Uint16Array: (value: string) =>
      new global.Uint16Array(reviveArrayBuffer(value, global)),
    Uint32Array: (value: string) =>
      new global.Uint32Array(reviveArrayBuffer(value, global)),
  };
}

// Re-export for use in legacy compat
export { revive };
