/**
 * Shared types for the serialization system.
 */

import type {
  RuntimeDecryptionErrorContext,
  WorkflowStartStage,
} from '@workflow/errors';

// ---- Format Prefix ----

/**
 * A format prefix is exactly 4 lowercase alphanumeric characters [a-z0-9].
 *
 * This is a branded string type: use `isFormatPrefix()` to validate
 * at runtime. The `SerializationFormat` object provides well-known
 * constants, but codecs may define additional prefixes.
 */
export type FormatPrefix = string & { readonly __brand: 'FormatPrefix' };

/**
 * Runtime type guard for format prefix strings.
 *
 * Validates that a string is exactly 4 characters of [a-z0-9].
 */
export function isFormatPrefix(value: string): value is FormatPrefix {
  return value.length === 4 && /^[a-z0-9]{4}$/.test(value);
}

/**
 * Well-known format prefix constants. Codecs may define additional ones.
 */
export const SerializationFormat = {
  /** devalue stringify/parse with TextEncoder/TextDecoder */
  DEVALUE_V1: 'devl' as FormatPrefix,
  /** Encrypted payload (inner payload has its own format prefix) */
  ENCRYPTED: 'encr' as FormatPrefix,
  /**
   * Sealed payload: asymmetrically encrypted to a run's X25519 public key
   * (inner payload has its own format prefix).
   *
   * Used for *cross-run* writes (hook payloads, forwarded stream frames),
   * where the writer holds only the recipient run's public key and therefore
   * cannot decrypt. A run's own payloads continue to use {@link ENCRYPTED}.
   * See `sealed-box.ts` for the construction.
   */
  SEALED: 'encp' as FormatPrefix,
  /** Gzip-compressed payload (inner payload has its own format prefix) */
  GZIP: 'gzip' as FormatPrefix,
  /** Zstandard-compressed payload (inner payload has its own format prefix) */
  ZSTD: 'zstd' as FormatPrefix,
} as const;

// ---- Serializable Types ----

/**
 * Wire-framing format identifier carried in the serialized
 * `ReadableStream` ref's `framing` field.
 *
 * - absent / `'raw'`: chunks are written to the transport verbatim
 *   (legacy format, no auto-reconnect support).
 * - `'framed-v1'`: each chunk is wrapped in a 4-byte big-endian length
 *   prefix, allowing the reader to identify chunk boundaries and
 *   transparently reconnect on transient stream errors.
 */
export type ByteStreamFraming = 'raw' | 'framed-v1';

/**
 * Types that need specialized handling when serialized/deserialized.
 * If a type is added here, it MUST also be added to the `Serializable`
 * type in `schemas.ts`.
 */
export interface SerializableSpecial {
  ArrayBuffer: string; // base64 string
  BigInt: string; // string representation of bigint
  BigInt64Array: string; // base64 string
  BigUint64Array: string; // base64 string
  // A `DataView`, as base64 of the bytes it views. Not tagged `DataView`:
  // that tag belongs to devalue's built-in encoding, which payloads written
  // before this one still use. See `reducers/common.ts`.
  DataViewBytes: string; // base64 string of the viewed bytes only
  Date: string; // ISO string
  DOMException: {
    message: string;
    name: string;
    stack?: string;
    cause?: unknown;
  };
  FatalError: { message: string; stack?: string; cause?: unknown };
  Float32Array: string; // base64 string
  Float64Array: string; // base64 string
  Error: { name: string; message: string; stack?: string; cause?: unknown };
  EvalError: { message: string; stack?: string; cause?: unknown };
  Headers: [string, string][];
  HookConflictError: {
    message: string;
    stack?: string;
    cause?: unknown;
    token: string;
    // TODO: Make this required when HookConflictError.conflictingRunId is required.
    conflictingRunId?: string;
    /** `'start'` for a refused `start({ hook })`; rebuilds its wording. */
    kind?: 'start';
  };
  HookForceClaimedError: {
    message: string;
    stack?: string;
    cause?: unknown;
    token: string;
    claimedByRunId: string;
    claimedByHookId?: string;
  };
  RateLimitMaxWaitError: {
    message: string;
    stack?: string;
    cause?: unknown;
    key: string;
    wouldAcquireAt?: Date;
  };
  LockWaitlistFullError: {
    message: string;
    stack?: string;
    cause?: unknown;
    key: string;
  };
  LockLostError: {
    message: string;
    stack?: string;
    cause?: unknown;
    key: string;
    fencingToken: number;
    leaseExpiresAt: Date;
  };
  LockConcurrencyTooHighError: {
    message: string;
    stack?: string;
    cause?: unknown;
    key: string;
    concurrency: number;
    maxConcurrency?: number;
  };
  LockFailedError: {
    message: string;
    stack?: string;
    cause?: unknown;
    key: string;
    reason: string;
  };
  LockWaitError: {
    message: string;
    stack?: string;
    cause?: unknown;
    key: string;
  };
  WorkflowStartError: {
    message: string;
    stack?: string;
    cause?: unknown;
    runId: string;
    stage: WorkflowStartStage;
  };
  Int8Array: string; // base64 string
  Int16Array: string; // base64 string
  Int32Array: string; // base64 string
  Map: [any, any][];
  RangeError: { message: string; stack?: string; cause?: unknown };
  ReadableStream:
    | {
        name: string;
        type?: 'bytes';
        startIndex?: number;
        /**
         * Wire-framing format for byte streams. See {@link ByteStreamFraming}
         * and `getByteFramingStream` / `getByteUnframingStream`.
         *
         * Only meaningful when `type === 'bytes'`. Absent on object streams
         * (which always use length-prefixed devalue framing) and on legacy
         * byte streams written by SDKs that predate framing support; those
         * are interpreted as `'raw'` by the consumer.
         */
        framing?: ByteStreamFraming;
      }
    | { bodyInit: any };
  ReferenceError: { message: string; stack?: string; cause?: unknown };
  RegExp: { source: string; flags: string };
  /**
   * `retryAfter` is serialized as a numeric epoch timestamp rather than a
   * `Date` to be realm-safe. The Date reducer uses `instanceof global.Date`,
   * which fails for Dates from a different VM realm.
   */
  RetryableError: {
    message: string;
    stack?: string;
    cause?: unknown;
    retryAfter: number;
  };
  RuntimeDecryptionError: {
    message: string;
    stack?: string;
    cause?: unknown;
    context?: RuntimeDecryptionErrorContext;
  };
  StreamError: {
    message: string;
    stack?: string;
    cause?: unknown;
    status?: number;
    url?: string;
  };
  Request: {
    method: string;
    url: string;
    headers: Headers;
    body: Request['body'];
    duplex: Request['duplex'];
    responseWritable?: WritableStream<Response>;
    signal?: AbortSignal;
  };
  Response: {
    type: Response['type'];
    url: string;
    status: number;
    statusText: string;
    headers: Headers;
    body: Response['body'];
    redirected: boolean;
  };
  Class: {
    classId: string;
  };
  Instance: {
    classId: string;
    data: unknown;
  };
  Set: any[];
  SyntaxError: { message: string; stack?: string; cause?: unknown };
  StepFunction: {
    stepId: string;
    closureVars?: Record<string, any>;
    /**
     * Captured lexical `this` for step proxies that were created via
     * `useStep(...).bind(thisArg)` (the SWC plugin emits this for nested
     * arrow steps that close over their enclosing function's `this`).
     * The reviver re-binds the freshly-created proxy to this value so the
     * binding survives serialization round-trips.
     */
    boundThis?: unknown;
    /**
     * Prefilled arguments captured when the user (rather than the SWC
     * plugin) called `useStep(...).bind(thisArg, x, y)`. The reviver
     * re-applies these alongside `boundThis` so partial application
     * survives serialization. The SWC plugin only ever emits
     * `.bind(this)` with no extra args today; this slot exists so a
     * hand-written `.bind(thisArg, x)` doesn't silently lose `x` after
     * round-tripping through the reducer/reviver.
     */
    boundArgs?: unknown[];
  };
  TypeError: { message: string; stack?: string; cause?: unknown };
  URIError: { message: string; stack?: string; cause?: unknown };
  URL: string;
  WorkflowFunction: {
    workflowId: string;
  };
  URLSearchParams: string;
  Uint8Array: string; // base64 string
  Uint8ClampedArray: string; // base64 string
  Uint16Array: string; // base64 string
  Uint32Array: string; // base64 string
  AggregateError: {
    message: string;
    stack?: string;
    cause?: unknown;
    errors: unknown[];
  };
  WritableStream: {
    name: string;
    /**
     * The runId of the workflow run that owns the underlying server
     * stream. Present only when the writable was forwarded across a
     * `start()` boundary (parent → child). When omitted, the writable
     * belongs to the receiving run (the normal in-run case).
     */
    runId?: string;
    /**
     * The deployment that owns the server stream. Carried with `runId`
     * so a child running on a newer deployment can encrypt chunks with
     * the parent's key without fetching the parent run first.
     */
    deploymentId?: string;
    /**
     * The owning run's X25519 public key (base64), when it has one.
     *
     * Lets the receiving run seal frames to the stream's owner with no
     * lookup at all: neither a run fetch nor a key-API round trip. The
     * owner derives this locally when it creates the stream, so including
     * it here is free. Absent for runs created by older SDKs, in which
     * case the receiver falls back to resolving the owner's symmetric key.
     */
    encryptionPublicKey?: string;
  };
  AbortController: {
    streamName: string;
    hookToken: string;
    aborted: boolean;
    reason?: unknown;
  };
  AbortSignal: {
    streamName: string;
    hookToken: string;
    aborted: boolean;
    reason?: unknown;
  };
}

export type Reducers = {
  [K in keyof SerializableSpecial]: (
    value: any
  ) => SerializableSpecial[K] | false;
};

export type Revivers = {
  [K in keyof SerializableSpecial]: (value: SerializableSpecial[K]) => any;
};
