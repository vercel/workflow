/**
 * Hardened introspection for serializing values that may originate inside a
 * workflow VM (`node:vm`) sandbox realm.
 *
 * Serialization runs on the host, but the values it inspects were
 * constructed by workflow code, so a naive dynamic operation like
 * `value.toISOString()`, `Array.from(map)`, or `Object.prototype.toString`
 * dispatches into the sandbox realm and executes workflow code (patched
 * prototype methods, getters, proxy traps, `Symbol.toStringTag` accessors).
 * That is a determinism hazard: serialization happens exactly once per
 * payload (never again on replay), so any workflow-visible side effect it
 * triggers exists only on the live execution path and diverges from replay.
 *
 * This module makes serialization side-effect free wherever the data allows
 * it, and *observable* where it does not:
 *
 * - **Classification** uses engine-level brand checks (`node:util` `types`,
 *   internal-slot probes) instead of `instanceof` / `Object.prototype.toString`,
 *   which makes it immune to `Symbol.hasInstance`, `Symbol.toStringTag`, and
 *   reassigned globals.
 * - **Extraction** goes through intrinsics captured at module load (host
 *   boot, before any workflow code runs). Internal slots are realm-agnostic,
 *   so host intrinsics read VM-realm objects without touching the sandbox's
 *   (patchable) prototypes.
 * - **Property access** reads through descriptors, so plain data never
 *   invokes anything. Where workflow code *must* run because the data itself
 *   lives behind it (getters, proxies, custom `[WORKFLOW_SERIALIZE]`
 *   methods, `toString()` on toStringTag-branded objects such as Temporal
 *   polyfills), the execution is preserved for compatibility and recorded
 *   in the active {@link GuestCodeStats} sink, so callers (e.g. a retained-VM
 *   gate) can react.
 *
 * **Recording is not prevention.** For the recorded cases the determinism
 * hazard is still live: a getter that calls `Math.random()` advances the
 * run's seeded PRNG during serialization, and because serialization happens
 * exactly once and is never replayed, every subsequent draw (including the
 * correlation ids derived from that stream) shifts relative to replay. The
 * report is the only trace of that; acting on it (warning, demoting a
 * retained VM to replay) is left to the caller.
 *
 * The recorder is ambient module state, set for the duration of a
 * synchronous `stringify` call via {@link withGuestCodeStats}. devalue's
 * `stringify` is fully synchronous, so this is safe without async context.
 */

import { types } from 'node:util';
import { globalSingleton } from '@workflow/utils';
import type { StringifyOperations } from 'devalue';
import { defaultStringifyOperations } from 'devalue';

// ---- Guest code observation -------------------------------------------------

/**
 * A single instance of workflow (guest) code executing during serialization.
 */
export interface GuestCodeExecution {
  /**
   * What forced the execution:
   * - `getter`: an accessor property was invoked to read data
   * - `proxy`: a proxy was introspected, firing its traps. Note this also
   *   implies a **shape change**: brand checks answer "not that type" for a
   *   proxy, so a proxied `Map` serializes as a plain object rather than as a
   *   `Map`, and this report is the only evidence of it. (Such values were
   *   never serializable before, since the internal-slot reads in the previous
   *   implementation threw on them, so the shape change replaces a crash,
   *   but it is silent.)
   * - `method`: a workflow-defined function was invoked (e.g. a custom
   *   `[WORKFLOW_SERIALIZE]` serializer, `toString()` on a
   *   `Symbol.toStringTag`-branded object, a duck-typed `getTime()`, or a
   *   `__closureVarsFn` this package did not generate)
   */
  kind: 'getter' | 'proxy' | 'method';
  /** Best-effort context: the property key, method name, or tag involved. */
  detail?: string;
}

/**
 * Mutable sink recording workflow-code execution serialization could not
 * avoid. `executions` contains the first five samples and `totalExecutions`
 * is the exact count.
 */
export interface GuestCodeStats {
  executions: GuestCodeExecution[];
  totalExecutions?: number;
}

export const GUEST_CODE_EXECUTION_SAMPLE_LIMIT = 5;

// per-copy-ok: both are set and cleared by `withGuestCodeStats` around a single
// synchronous call, so the sink is only ever read by the same copy that armed
// it. A shared slot would let two copies recording concurrently clobber each
// other's sink.
let activeStats: GuestCodeStats | null = null;
// per-copy-ok: same scope as `activeStats` above, armed and cleared together.
let reportedProxies: WeakSet<object> | null = null;

/**
 * Runs `fn` (synchronously) with `stats` as the active guest-code sink.
 * Nested calls stack correctly; a `null`/`undefined` sink disables
 * recording without disabling hardening.
 */
export function withGuestCodeStats<T>(
  stats: GuestCodeStats | undefined,
  fn: () => T
): T {
  const previousStats = activeStats;
  const previousProxies = reportedProxies;
  activeStats = stats ?? null;
  reportedProxies = stats ? new WeakSet() : null;
  try {
    return fn();
  } finally {
    activeStats = previousStats;
    reportedProxies = previousProxies;
  }
}

/**
 * Closure-variable functions that arrived through `useStep` when a step
 * proxy was built. The step-function reducer must invoke `__closureVarsFn`,
 * and the compiler-generated function is a pure sequence of lexical reads.
 * But the *property* is reachable from workflow code, which can replace it
 * with an arbitrary function. The reducer checks membership here instead of
 * assuming provenance, and reports anything it does not recognize.
 *
 * Membership proves the function was passed to `useStep`, not that the
 * compiler generated it: workflow code can call `useStep` directly and
 * launder a side-effectful function past the report. That costs a missing
 * report entry, never incorrect output; closing it means branding at the
 * compiler, which does not belong here.
 */
// On `globalThis` (see `globalSingleton`): functions cross module copies freely,
// so a closure marked by one copy would not be recognized by another, costing a
// report entry for no reason.
const useStepClosures = globalSingleton(
  '@workflow/core//useStepClosures.fns',
  1,
  () => ({ fns: new WeakSet<object>() })
);

/** Marks a function as having been passed to `useStep`. */
export function markUseStepClosureFn<T extends object>(fn: T): T {
  useStepClosures.fns.add(fn);
  return fn;
}

/** Whether `fn` was marked by {@link markUseStepClosureFn}. */
export function isUseStepClosureFn(fn: unknown): boolean {
  return typeof fn === 'function' && useStepClosures.fns.has(fn as object);
}

export function recordGuestCode(
  kind: GuestCodeExecution['kind'],
  detail?: string
): void {
  if (!activeStats) return;
  activeStats.totalExecutions =
    (activeStats.totalExecutions ?? activeStats.executions.length) + 1;
  if (activeStats.executions.length >= GUEST_CODE_EXECUTION_SAMPLE_LIMIT) {
    return;
  }
  const execution: GuestCodeExecution = { kind };
  if (detail !== undefined) execution.detail = detail;
  activeStats.executions.push(execution);
}

/** Records a proxy once per serialization pass (proxies fire many traps). */
function recordProxy(value: object): void {
  if (!activeStats || !reportedProxies) return;
  if (reportedProxies.has(value)) return;
  reportedProxies.add(value);
  recordGuestCode('proxy');
}

// ---- Captured intrinsics ----------------------------------------------------
//
// Captured at module load (host boot, before any workflow bundle can run)
// and invoked with explicit receivers, so no lookup ever resolves through a
// sandbox-reachable prototype. Every member below exists on every supported
// engine (Node 18+), so a missing one is a bug in this table: fail at import
// rather than serialize through a live (patchable) lookup later.

const uncurryThis = Function.prototype.bind.bind(Function.prototype.call) as <
  T,
  A extends unknown[],
  R,
>(
  fn: (this: T, ...args: A) => R
) => (thisArg: T, ...args: A) => R;

function protoGetter<T>(
  prototype: object,
  key: PropertyKey
): (value: unknown) => T {
  const getter = Object.getOwnPropertyDescriptor(prototype, key)?.get;
  if (!getter) {
    throw new Error(`Missing intrinsic getter: ${String(key)}`);
  }
  return uncurryThis(getter) as (value: unknown) => T;
}

// ECMAScript intrinsics. All read internal slots, so they work on values
// from any realm and are unaffected by prototype patching in any realm.

/** `Date.prototype.getDate`, for invalid-date checks. */
export const dateGetDate = uncurryThis(Date.prototype.getDate);
/** `Date.prototype.getTime`. */
export const dateGetTime = uncurryThis(Date.prototype.getTime);
/** `Date.prototype.toISOString`. */
export const dateToISOString = uncurryThis(Date.prototype.toISOString);
/** `RegExp.prototype.source` getter. */
export const regExpSource = protoGetter<string>(RegExp.prototype, 'source');
/** `RegExp.prototype.flags` getter. */
export const regExpFlags = protoGetter<string>(RegExp.prototype, 'flags');
/** `ArrayBuffer.prototype.byteLength` getter (internal slot read). */
export const arrayBufferByteLength = protoGetter<number>(
  ArrayBuffer.prototype,
  'byteLength'
);

const mapEntries = uncurryThis(Map.prototype.entries);
const setValues = uncurryThis(Set.prototype.values);
const numberValueOf = uncurryThis(Number.prototype.valueOf);
const stringValueOf = uncurryThis(String.prototype.valueOf);
const booleanValueOf = uncurryThis(Boolean.prototype.valueOf);
const bigIntValueOf = uncurryThis(
  BigInt.prototype.valueOf as (this: unknown) => bigint
);

const TypedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = protoGetter<string | undefined>(
  TypedArrayPrototype,
  Symbol.toStringTag
);
const typedArrayBuffer = protoGetter<ArrayBufferLike>(
  TypedArrayPrototype,
  'buffer'
);
const typedArrayByteOffset = protoGetter<number>(
  TypedArrayPrototype,
  'byteOffset'
);
const typedArrayByteLength = protoGetter<number>(
  TypedArrayPrototype,
  'byteLength'
);
const typedArrayLength = protoGetter<number>(TypedArrayPrototype, 'length');
// `%TypedArray%.prototype.set` copies by internal slots and, unlike `slice`,
// never consults a species constructor.
const typedArraySet = uncurryThis(
  (TypedArrayPrototype as Uint8Array).set as (
    this: Uint8Array,
    source: ArrayLike<number>
  ) => void
);
const HostArrayBuffer = ArrayBuffer;
const HostUint8Array = Uint8Array;
const dataViewBuffer = protoGetter<ArrayBufferLike>(
  DataView.prototype,
  'buffer'
);
const dataViewByteOffset = protoGetter<number>(
  DataView.prototype,
  'byteOffset'
);
const dataViewByteLength = protoGetter<number>(
  DataView.prototype,
  'byteLength'
);
const sharedArrayBufferByteLength = protoGetter<number>(
  SharedArrayBuffer.prototype,
  'byteLength'
);

// Host (WHATWG) classes. Injected into the sandbox by reference, so
// instances from any realm carry these prototypes, and the shared
// prototypes are reachable from workflow code, which makes the boot-time
// capture (rather than a live lookup) load-bearing.
const headersIterator = uncurryThis(Headers.prototype[Symbol.iterator]);
const urlHrefGetter = protoGetter<string>(URL.prototype, 'href');
const urlSearchParamsToStringMethod = uncurryThis(
  URLSearchParams.prototype.toString
);

// ---- Safe access primitives -------------------------------------------------

const { isProxy } = types;

const functionToString = uncurryThis(Function.prototype.toString);

/**
 * Native `Temporal.<Type>.prototype.toString`, keyed by the type's
 * `Symbol.toStringTag`, for the Temporal types devalue serializes. Like the
 * Date intrinsics they read internal slots: they serialize a value from any
 * realm, throw for any other brand, and ignore a prototype patched in the
 * sandbox. Unlike the table above they are optional, since only some engines
 * ship Temporal; without it the record is empty and values take the
 * `toString()` path in `toStringValue`.
 *
 * Only engine (native-code) methods are captured. A polyfill installed on the
 * host `globalThis` before this module loads is JavaScript whose behavior on a
 * foreign receiver is up to the polyfill (and older ones call user-defined
 * calendar and time zone protocol methods), so its values keep the recorded
 * `toString()` path.
 */
const temporalToString: Record<string, (value: unknown) => string> =
  Object.create(null);
{
  const temporal = (globalThis as { Temporal?: Record<string, unknown> })
    .Temporal;
  for (const name of [
    'Duration',
    'Instant',
    'PlainDate',
    'PlainDateTime',
    'PlainMonthDay',
    'PlainTime',
    'PlainYearMonth',
    'ZonedDateTime',
  ]) {
    const prototype = (temporal?.[name] as { prototype?: object } | undefined)
      ?.prototype;
    const intrinsicToString = prototype
      ? Object.getOwnPropertyDescriptor(prototype, 'toString')?.value
      : undefined;
    if (
      typeof intrinsicToString === 'function' &&
      !isProxy(intrinsicToString) &&
      // A bound function also stringifies as native code; its name gives it
      // away (`bound toString`).
      Object.getOwnPropertyDescriptor(intrinsicToString, 'name')?.value ===
        'toString' &&
      functionToString(intrinsicToString).endsWith('{ [native code] }')
    ) {
      temporalToString[`Temporal.${name}`] = uncurryThis(
        intrinsicToString as (this: unknown) => string
      );
    }
  }
}

/**
 * Whether an accessor is provided by the engine or the host, rather than
 * defined by workflow code. Serialization must read some properties that are
 * accessors by construction (V8 defines `stack` as an own accessor on every
 * Error instance; Node implements `DOMException.prototype.message` in
 * JavaScript), and reporting those would drown the signal in noise.
 *
 * - Engine accessors are native code, detected via the captured host
 *   `Function.prototype.toString` (cross-realm, uninterceptable). Bound
 *   functions and callable Proxies also present as native code but run
 *   workflow code, so both are excluded first.
 * - Host builtins implemented in JavaScript are ordinary functions, but they
 *   belong to the host realm, detected by comparing the function's
 *   prototype against the host `Function.prototype`. Workflow code that
 *   reaches a host function can `setPrototypeOf` its own getter to
 *   impersonate this; that costs a missing report entry, never incorrect
 *   output.
 *
 * V8's native `stack` getter can itself invoke a workflow-defined
 * `Error.prepareStackTrace`; that indirection is not detected here.
 */
function isEngineAccessor(getter: object): boolean {
  if (isProxy(getter)) return false;
  // A bound function stringifies as native code but runs its target. The
  // one passive distinguisher V8 exposes is the `name` own property
  // (`"bound fn"`). Workflow code can redefine the name to hide it; that
  // costs a missing report entry, like the other impersonation caveats.
  const name = Object.getOwnPropertyDescriptor(getter, 'name')?.value;
  if (typeof name === 'string' && name.startsWith('bound ')) return false;
  return (
    functionToString(getter as () => unknown).endsWith('{ [native code] }') ||
    Reflect.getPrototypeOf(getter) === Function.prototype
  );
}

/**
 * Reads `value[key]` with `[[Get]]` semantics, but through descriptors:
 * plain data properties never invoke anything; accessor properties are
 * invoked (the data lives behind them) and recorded; proxies fall back to
 * a plain read (their traps are the only access path) and are recorded.
 */
export function readProperty(value: unknown, key: PropertyKey): unknown {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return undefined;
  }
  if (isProxy(value)) {
    recordProxy(value);
    return (value as Record<PropertyKey, unknown>)[key];
  }

  let current: object | null = value;
  while (current !== null) {
    if (isProxy(current)) {
      // a proxy in the prototype chain: its traps answer the lookup
      recordProxy(current);
      return (value as Record<PropertyKey, unknown>)[key];
    }
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      if ('value' in descriptor) return descriptor.value;
      if (descriptor.get) {
        if (!isEngineAccessor(descriptor.get)) {
          recordGuestCode('getter', String(key));
        }
        return descriptor.get.call(value);
      }
      return undefined; // setter-only property
    }
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

/**
 * `key in value` semantics without firing proxy traps for ordinary
 * objects. Proxies fall back to the `in` operator and are recorded.
 */
export function hasProperty(value: unknown, key: PropertyKey): boolean {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return false;
  }
  if (isProxy(value)) {
    recordProxy(value);
    return key in (value as object);
  }

  let current: object | null = value;
  while (current !== null) {
    if (isProxy(current)) {
      recordProxy(current);
      return key in (value as object);
    }
    if (Object.getOwnPropertyDescriptor(current, key)) return true;
    current = Reflect.getPrototypeOf(current);
  }
  return false;
}

/**
 * `value instanceof C` semantics for a known `C.prototype`, without
 * consulting `Symbol.hasInstance` (which workflow code can define). Used
 * for host classes that are injected into the sandbox (Headers, URL,
 * URLSearchParams, DOMException), where the instances (from any realm the
 * host handed the class to) carry the host prototype in their chain.
 *
 * Proxies are walked rather than rejected: `Reflect.getPrototypeOf` fires
 * the proxy's `getPrototypeOf` trap, matching `instanceof` semantics, and
 * real values depend on that: Next.js hands the runtime a proxied
 * `NextRequest`, and answering "not a Request" for it would silently break
 * webhooks. The traps are guest-observable, so the proxy is recorded.
 */
export function isInstanceOfPrototype(
  value: unknown,
  prototype: object | undefined
): boolean {
  if (!prototype) return false;
  if (value === null || typeof value !== 'object') return false;
  if (isProxy(value)) recordProxy(value);
  let current: object | null = Reflect.getPrototypeOf(value);
  while (current !== null) {
    if (current === prototype) return true;
    if (isProxy(current)) recordProxy(current);
    current = Reflect.getPrototypeOf(current);
  }
  return false;
}

/**
 * The prototype of the base class `ctor` was derived from: the end of its
 * constructor chain (`class B extends A` gives `A.prototype`, and a
 * `Object.setPrototypeOf(B, A)` subclass resolves the same way), or
 * `ctor.prototype` when it derives from nothing.
 *
 * Hosts replace globals with subclasses of the native class: Nitro's
 * `fast-response` polyfill sets `globalThis.Response` to srvx's
 * `FastResponse`, whose prototype extends the native `Response.prototype`.
 * The response `fetch()` returns is still a native `Response`, which does
 * not carry `FastResponse.prototype`, so a chain walk against the patched
 * global's prototype answers "not a Response" for it. Walking to the base
 * class matches both: native instances and the subclass's own instances
 * carry the base prototype.
 *
 * Proxies in the constructor chain are walked and recorded, like
 * {@link isInstanceOfPrototype} does for instances.
 */
export function getBaseClassPrototype(ctor: unknown): object | undefined {
  if (typeof ctor !== 'function') return undefined;
  let base: object = ctor;
  for (;;) {
    if (isProxy(base)) recordProxy(base);
    const parent = Reflect.getPrototypeOf(base);
    // `Function.prototype` ends every constructor chain; anything that
    // is not itself a constructor with a prototype object ends it too.
    if (typeof parent !== 'function' || parent === Function.prototype) break;
    const parentPrototype = readProperty(parent, 'prototype');
    if (parentPrototype === null || typeof parentPrototype !== 'object') break;
    base = parent;
  }
  const prototype = readProperty(base, 'prototype');
  return prototype !== null && typeof prototype === 'object'
    ? prototype
    : undefined;
}

// ---- Intrinsic-backed extraction helpers (used by the reducers) -------------
//
// Intrinsics read internal slots, which a Proxy does not have: invoking one
// with a proxy receiver throws, where the pre-existing dynamic read forwarded
// through the trap. For the (rare) proxy case, fall back to the dynamic read
// so behavior is unchanged, and record that the traps ran.

/** `URL.prototype.href` getter. */
export function urlHref(value: URL): string {
  if (isProxy(value)) {
    recordProxy(value);
    return value.href;
  }
  return urlHrefGetter(value);
}

/** `URLSearchParams.prototype.toString`: returns `''` iff empty. */
export function urlSearchParamsToString(value: URLSearchParams): string {
  if (isProxy(value)) {
    recordProxy(value);
    return String(value);
  }
  return urlSearchParamsToStringMethod(value);
}

/**
 * Iterates a Headers instance through the captured host iterator, so the
 * iterator object, and its `next`, are host-realm.
 *
 * Some server runtimes hand out Headers look-alikes: objects that inherit
 * from `Headers.prototype` and forward every method to a wrapped native
 * instance (srvx, used by Nitro, does this for incoming request headers).
 * They carry no native header state, so the host iterator rejects them with
 * a TypeError on runtimes whose undici keeps that state in private fields
 * (Node 24+). Those fall back to the object's own iterator, which runs
 * non-intrinsic code and is recorded as such.
 */
export function headersToEntries(value: Headers): [string, string][] {
  if (isProxy(value)) {
    recordProxy(value);
    return Array.from(value) as [string, string][];
  }
  try {
    return [...headersIterator(value)] as [string, string][];
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    recordGuestCode('method', 'Headers[Symbol.iterator]');
    return Array.from(value) as [string, string][];
  }
}

/**
 * Iterates a genuine Map's entries entirely through host intrinsics: the
 * iterator object is created by the host `Map.prototype.entries`, so its
 * realm, and therefore its `next`, is the host's, not the sandbox's.
 */
export function mapToEntries(
  value: Map<unknown, unknown>
): [unknown, unknown][] {
  return [...mapEntries(value)];
}

/** See {@link mapToEntries}. */
export function setToValues(value: Set<unknown>): unknown[] {
  return [...setValues(value)];
}

/**
 * The bytes of an `ArrayBufferView`, read via internal-slot getters, so
 * own-property shadowing and prototype patches cannot change which bytes
 * are serialized.
 */
export function viewInfo(value: ArrayBufferView): {
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
} {
  if (types.isDataView(value)) {
    return {
      buffer: dataViewBuffer(value),
      byteOffset: dataViewByteOffset(value),
      byteLength: dataViewByteLength(value),
    };
  }
  return {
    buffer: typedArrayBuffer(value),
    byteOffset: typedArrayByteOffset(value),
    byteLength: typedArrayByteLength(value),
  };
}

// ---- Hardened devalue operations ---------------------------------------------
//
// The workflow reducers claim most special types before devalue's built-in
// handling runs, so these operations mainly govern plain objects, arrays,
// boxed primitives, thenable probes, and classification (`tagOf`), which
// runs for every object the reducers did not claim.

const KNOWN_VIEW_TAGS = new Set([
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Float16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
]);

/**
 * Tags that {@link brandOf} decides authoritatively. If the brand check said
 * "not one of these" then a `Symbol.toStringTag` claiming one is a spoof, and
 * honouring it would route the value into an extractor that requires the real
 * internal slot (`Object.prototype.toString` semantics let any object claim
 * `[object Date]`). Unbranded values that claim one of these are classified
 * as plain objects instead.
 */
const BRAND_DECIDED_TAGS = new Set([
  'Date',
  'RegExp',
  'Map',
  'Set',
  'Array',
  'DataView',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'Number',
  'String',
  'Boolean',
  'BigInt',
  'URL',
  'URLSearchParams',
  ...KNOWN_VIEW_TAGS,
]);

/**
 * Classifies a value by engine brand. Returns undefined when no brand
 * matches (the caller falls back to `Symbol.toStringTag` semantics).
 */
function brandOf(value: object): string | undefined {
  if (types.isDate(value)) return 'Date';
  if (types.isRegExp(value)) return 'RegExp';
  if (types.isMap(value)) return 'Map';
  if (types.isSet(value)) return 'Set';
  if (Array.isArray(value)) return 'Array';
  if (types.isTypedArray(value)) {
    const tag = typedArrayTag(value);
    return tag !== undefined && KNOWN_VIEW_TAGS.has(tag) ? tag : undefined;
  }
  if (types.isDataView(value)) return 'DataView';
  if (types.isArrayBuffer(value)) return 'ArrayBuffer';
  if (types.isSharedArrayBuffer(value)) return 'SharedArrayBuffer';
  if (types.isNumberObject(value)) return 'Number';
  if (types.isStringObject(value)) return 'String';
  if (types.isBooleanObject(value)) return 'Boolean';
  if (types.isBigIntObject(value)) return 'BigInt';
  if (isInstanceOfPrototype(value, URL.prototype)) return 'URL';
  if (isInstanceOfPrototype(value, URLSearchParams.prototype)) {
    return 'URLSearchParams';
  }
  return undefined;
}

/**
 * Reads `Symbol.toStringTag` the way `Object.prototype.toString` would,
 * but through descriptors: a data-property tag (the common case, e.g.
 * Temporal polyfills) costs no workflow-code execution; an accessor tag is
 * invoked (compat) and recorded.
 */
function readToStringTag(value: object): string | undefined {
  const tag = readProperty(value, Symbol.toStringTag);
  return typeof tag === 'string' ? tag : undefined;
}

/**
 * The string form of a native Temporal value read through the host
 * intrinsic for its tag, so no workflow code runs. `undefined` when the tag
 * names no native Temporal type here, or the value is not a native value of
 * that type (e.g. a polyfill using the same tag).
 */
function nativeTemporalString(
  value: object,
  tag: string | undefined
): string | undefined {
  const intrinsicToString =
    tag === undefined ? undefined : temporalToString[tag];
  if (!intrinsicToString) return undefined;
  try {
    return intrinsicToString(value);
  } catch {
    return undefined;
  }
}

export const hardenedStringifyOperations: Partial<StringifyOperations> = {
  tagOf: (value: object) => {
    if (isProxy(value)) {
      // A proxy's classification is answered by its traps, which is the
      // only access path there is. Record it and preserve today's
      // behavior for everything downstream.
      recordProxy(value);
      return defaultStringifyOperations.tagOf(value);
    }
    const brand = brandOf(value);
    if (brand !== undefined) return brand;
    // No engine brand matched. A `Symbol.toStringTag` is still meaningful for
    // types devalue identifies that way (`Temporal.*`), but one naming a
    // brand-decided type is a spoof and is ignored.
    const tag = readToStringTag(value);
    if (tag === undefined || BRAND_DECIDED_TAGS.has(tag)) return 'Object';
    return tag;
  },

  isThenable: (value: { then?: unknown }) => {
    if (types.isPromise(value)) return true;
    return typeof readProperty(value, 'then') === 'function';
  },

  unbox: (boxed: object) => {
    if (types.isNumberObject(boxed)) return numberValueOf(boxed);
    if (types.isStringObject(boxed)) return stringValueOf(boxed);
    if (types.isBooleanObject(boxed)) return booleanValueOf(boxed);
    return bigIntValueOf(boxed);
  },

  toISOString: (date: Date) =>
    Number.isNaN(dateGetDate(date)) ? '' : dateToISOString(date),

  toStringValue: (value: object) => {
    // Reached for URL / URLSearchParams (when the reducers did not claim
    // them, e.g. instances of a different realm's classes) and for
    // toStringTag-branded objects. Native Temporal values are read through
    // the captured engine intrinsics; anything else carrying a Temporal tag
    // (e.g. a polyfill) has a string form only its own toString() can
    // produce.
    if (isInstanceOfPrototype(value, URL.prototype)) {
      return urlHref(value as URL);
    }
    if (isInstanceOfPrototype(value, URLSearchParams.prototype)) {
      return urlSearchParamsToString(value as URLSearchParams);
    }
    const tag = readToStringTag(value);
    const native = nativeTemporalString(value, tag);
    if (native !== undefined) return native;
    recordGuestCode('method', `toString (${tag ?? 'unknown'})`);
    return (value as { toString(): string }).toString();
  },

  regExpInfo: (regexp: RegExp) => ({
    source: regExpSource(regexp),
    flags: regExpFlags(regexp),
  }),

  valuesOf: (set: Set<unknown>) => setToValues(set),
  entriesOf: (map: Map<unknown, unknown>) =>
    mapToEntries(map) as [unknown, unknown][],

  viewInfo: (view: ArrayBufferView) => {
    const info = viewInfo(view);
    // devalue only reads `length` for typed-array subviews; DataView
    // subviews are encoded from `byteLength`.
    const length = types.isDataView(view) ? 0 : typedArrayLength(view);
    const bufferByteLength = types.isSharedArrayBuffer(info.buffer)
      ? sharedArrayBufferByteLength(info.buffer)
      : arrayBufferByteLength(info.buffer);
    if (info.byteLength === bufferByteLength) {
      return { ...info, length, bufferByteLength };
    }
    // Reached only for views the reducers did not claim (e.g. `Float16Array`,
    // which no reducer set handles). devalue's built-in encoding emits the
    // view's *whole* backing buffer plus offset/length, and a view onto
    // Node's shared `Buffer` pool (`Buffer.allocUnsafe`, small `Buffer.from`)
    // would put 8 KiB of unrelated, possibly sensitive allocations into the
    // event log. Copy just the viewed bytes into a fresh buffer, so devalue
    // encodes the compact `[tag, buffer]` form, which every reader accepts.
    const copy = new HostArrayBuffer(info.byteLength);
    typedArraySet(
      new HostUint8Array(copy),
      new HostUint8Array(info.buffer, info.byteOffset, info.byteLength)
    );
    return {
      buffer: copy,
      byteOffset: 0,
      byteLength: info.byteLength,
      length,
      bufferByteLength: info.byteLength,
    };
  },

  shapeOf: (value: object) => {
    if (isProxy(value)) recordProxy(value);
    return defaultStringifyOperations.shapeOf(value);
  },

  get: (value: object, key: string | number) => readProperty(value, key),
};
