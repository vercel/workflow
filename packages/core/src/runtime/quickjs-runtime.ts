/**
 * QuickJS WebAssembly (WASM) workflow VM.
 *
 * An alternative engine for the event-replay execution model: the workflow
 * code runs inside a QuickJS WASM VM (via quickjs-wasi) instead of a
 * `node:vm` context. Every invocation creates a fresh VM, re-executes the
 * workflow function from the top, and replays the recorded event log to
 * resolve awaited primitives: the same replay semantics as the `node:vm`
 * engine.
 *
 * The workflow primitives (useStep, sleep, createHook) are implemented as
 * JavaScript code running inside the QuickJS VM. The host communicates with
 * the VM by evaluating small JS snippets to read pending operations and
 * resolve/reject promises.
 *
 * The VM bootstrap is deliberately split into two phases:
 *   1. Static initialization (`initWorkflowVM`): run-independent setup:
 *      VM creation and the workflow primitives. (Serialization lives on
 *      the host (see quickjs-serde.ts) so no serde code is evaluated
 *      in the VM.)
 *   2. Per-run initialization (inline in `runQuickJSWorkflow`): seeded
 *      PRNG/ULID host functions, workflow bundle evaluation, run metadata,
 *      workflow input, and start.
 * Keeping the phases separate is groundwork for VM-memory snapshotting:
 * a follow-up can persist/restore the VM at the phase boundary (e.g. a
 * build-time initial snapshot) without restructuring this module. Note
 * that bundle evaluation currently sits in the per-run phase so that
 * module-scope user code observes the seeded `Math.random`, matching the
 * `node:vm` engine's replay determinism.
 */

import { createHash } from 'node:crypto';
import { ReplayDivergenceError, SerializationError } from '@workflow/errors';
import { globalSingleton } from '@workflow/utils';
import {
  classifyEntityEvent,
  type Event,
  eventIdToSlot,
  isRunCreationEvent,
  isSealedNoopEvent,
  type RunInput,
  type SnapshotMetadata,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  TERMINAL_EVENT_CLASSES,
  type WorkflowRun,
  type WorldCapabilities,
} from '@workflow/world';
import {
  type AttributeChange,
  AttributeValidationError,
  validateAttributeEventDataSize,
} from '@workflow/world/attributes-validation';
import {
  type ExtensionDescriptor,
  Intrinsics,
  JSException,
  type JSValueHandle,
  QuickJS,
  type Snapshot,
  type WasiOptions,
} from 'quickjs-wasi';
import seedrandom from 'seedrandom';
import { monotonicFactory } from 'ulid';
import type { LockOptions } from '../lock.js';
import { runtimeLogger } from '../logger.js';
import type { RateLimitOptions } from '../rate-limit.js';
import { createSeededNanoid } from '../seeded-nanoid.js';
import { decompress } from '../serialization/compression.js';
import type { DecryptionKey } from '../serialization/encryption.js';
import { decrypt } from '../serialization/encryption.js';
import {
  formatSerializationError,
  LOCK_SLOT_NOT_SERIALIZABLE,
} from '../serialization/errors.js';
import { stripInlineSourceMap } from '../source-map.js';
import { unavailableGlobalMessage } from '../unavailable-global-error.js';
import { version as coreVersion } from '../version.js';
import {
  lockSpecVersionMessage,
  resolveLockCall,
} from '../workflow/lock-call.js';
import {
  rateLimitSpecVersionMessage,
  resolveRateLimitCall,
} from '../workflow/rate-limit-call.js';
import {
  getReplayTimeoutMs,
  isQuickJSBaselineSnapshotEnabled,
} from './constants.js';
import { QuickJSAssetError } from './quickjs-asset-error.js';
import {
  quickjsExtensions,
  quickjsWasiVersion,
} from './quickjs-assets.generated.js';
import { readQuickJSAssets } from './quickjs-assets.js';
import {
  type CompactRealmHandles,
  type ContinuationVM,
  GLOBAL_CHECKPOINT,
  prepareCompactCheckpoint,
} from './quickjs-compact-checkpoint.js';
import {
  type CompactImageOrigin,
  decodeCompactImage,
  encodeCompactImage,
} from './quickjs-compact-image.js';
import { QuickJSInlineState } from './quickjs-inline-state.js';
import {
  type CompactQuickJSEngine,
  getCompactWorkflowImage,
  getPrecompiledQuickJSModules,
} from './quickjs-precompiled.js';
import {
  adoptSerdeRoot,
  CAPTURE_ROOT,
  captureSerdeRoot,
  createQuickJSSerde,
  exportSerdeRoot,
  type QuickJSSerde,
} from './quickjs-serde.js';
import { runIdCreatedAt } from './run-id-time.js';
import {
  type RunStartHook,
  resolveRunStartHook,
} from './start-hook-binding.js';

// ---- Host -> VM payload preparation ----

/**
 * Prepare persisted payload bytes for consumption inside the VM: decrypt
 * (when an encryption key is configured) and decompress (specVersion >= 5
 * payloads may be gzip/zstd-compressed). The VM only understands plain
 * format-prefixed 'devl' bytes: it has neither the key material nor zlib.
 * The key is the run's full DecryptionKey capability (symmetric AES key +
 * X25519 keypair) so sealed `encp` hook payloads from cross-deployment
 * resumeHook() calls open here too, not just symmetric `encr` ones.
 * Both stages are format-prefix dispatched, so plaintext/uncompressed
 * data passes through unchanged. Mirrors `prepareReplayPayload` in
 * serialization.ts (the node:vm engine's equivalent host-side stage).
 */
async function prepareBytesForVM(
  data: Uint8Array,
  key?: DecryptionKey
): Promise<Uint8Array> {
  return (await decompress(await decrypt(data, key))) as Uint8Array;
}

// ---- Types ----

export interface PendingStep {
  type: 'step';
  correlationId: string;
  stepId: string;
  /**
   * Format-prefixed devalue-serialized step input (args + closureVars).
   * Absent when {@link serializationError} is set: the input is precisely
   * what refused to serialize.
   */
  input?: Uint8Array;
  /** Whether a step_created event already exists for this step */
  hasCreatedEvent: boolean;
  /**
   * Set when host-side serialization of the step's raw input failed while
   * dumping the VM's pending ops (see `dumpPendingOps`). The failure is
   * deterministic (replaying re-derives the same unserializable value), so
   * instead of failing the whole collection the op is surfaced with the
   * reframed error and no `input`; the entrypoint finalizes the step as
   * `step_created` (placeholder input) + `step_failed`, mirroring the
   * node:vm engine's `finalizeUnserializableStep`, so a try/catch around
   * the step call observes the SerializationError.
   */
  serializationError?: SerializationError;
}

export interface PendingWait {
  type: 'wait';
  correlationId: string;
  /** ISO string of when to resume */
  resumeAt: string;
  /** Whether a wait_created event already exists for this wait */
  hasCreatedEvent: boolean;
}

/** One `experimental_rateLimit()` call (`rate_<ulid>`). */
export interface PendingRate {
  type: 'rate';
  correlationId: string;
  key: string;
  limit: number;
  periodMs: number;
  /** How many calls may go at once on an idle key. Absent for no burst. */
  burst?: number;
  /** ISO string of the call's deadline. */
  expiresAt: string;
  /** The call opted in to a key in the reserved `$` namespace. */
  allowReservedKey?: true;
  /** Whether the call's `rate_created` is in the log. */
  hasCreatedEvent: boolean;
  /**
   * ISO string of the slot the World reserved, once the VM has read the
   * call's waiting `rate_created` (the newest one, for a call reserved
   * again): the call is then an open wait until its `rate_acquired`.
   */
  resumeAt?: string;
  /** The log slot of that `rate_created`, which its `rate_acquired` names. */
  createdSlot?: number;
}

/** One `experimental_lock()` call (`lock_<ulid>`). */
export interface PendingLock {
  type: 'lock';
  correlationId: string;
  key: string;
  concurrency: number;
  leaseTtlMs: number;
  /** The call opted in to a key in the reserved `$` namespace. */
  allowReservedKey?: true;
  /** Whether the call's `lock_created` (or what the World committed in its place) is in the log. */
  hasCreatedEvent: boolean;
  /**
   * ISO string of the call's backstop (`retryAt`), once the VM has read its
   * waiting `lock_created`, when the World set one. A call the World
   * answered without one has no timer: a handoff's wake, or the World's lock
   * tick, wakes it.
   */
  retryAt?: string;
  /**
   * The log slot of the call's waiting `lock_created`, which its
   * `lock_acquired` names, once the VM has read it: the call is then an open
   * wait until its `lock_acquired` or `lock_failed`.
   */
  createdSlot?: number;
}

/**
 * The release of a held `experimental_lock()` slot: `lock_released` under
 * the call's correlation id. Keyed apart from the call's own op and resolver
 * (`lock_release:<id>`, see `__pendingKey`).
 */
export interface PendingLockRelease {
  type: 'lock_release';
  correlationId: string;
  key: string;
  fencingToken: number;
  /** The log slot of the call's own `lock_acquired`, when known. */
  acquiredSlot?: number;
  /** Whether the `lock_released` is in the log. */
  hasCreatedEvent: boolean;
}

export interface PendingHook {
  type: 'hook';
  correlationId: string;
  token: string;
  /** Earliest token reuse time, as milliseconds since the Unix epoch. */
  tokenRetentionUntil?: number;
  isWebhook: boolean;
  /** `createHook({ experimental_force })`: take the token over if held. */
  force?: boolean;
  metadata?: unknown;
  hasCreatedEvent: boolean;
  /**
   * The run's start Hook, opened by `createHook({ token })` with the start
   * token. Created by the run's admission, so `hasCreatedEvent` is true from
   * the start and no `hook_created` is written for it.
   */
  startHook?: true;
  /**
   * True for SDK-internal hooks (the AbortController hook, the child-run
   * completion hook). Recorded on `hook_created`; such hooks are resumed by
   * writers outside this run, and need not be created at terminal drain.
   */
  isSystem?: boolean;
  /** True for an AbortController's hook (VM-only; not recorded). */
  isAbortSignal?: boolean;
  /**
   * Set when the workflow called AbortController.abort() during this
   * invocation. The host must record the abort: create a hook_received
   * event carrying `abortPayload` and write/close the abort stream.
   */
  abortRequested?: boolean;
  /** VM-serialized `{ aborted: true, reason }` payload for the abort. */
  abortPayload?: Uint8Array;
  /** Set by the completion drain when a system hook is implicitly disposed. */
  disposed?: boolean;
  /**
   * True when the workflow is awaiting hook.getConflict() for this hook.
   * The entrypoint re-invokes the workflow right after writing
   * hook_created so replay can confirm creation and resolve the awaiter.
   */
  hasGetConflictAwaiter?: boolean;
}

export interface PendingAttribute {
  type: 'attribute';
  correlationId: string;
  /** Normalized attribute changes (plain JSON-able objects) */
  changes: AttributeChange[];
  allowReservedAttributes?: boolean;
  /** Whether an attr_set event already exists for this write */
  hasCreatedEvent: boolean;
}

export interface PendingHookDispose {
  type: 'hook_dispose';
  correlationId: string;
  /**
   * Token of the hook being disposed. Used by the entrypoint to order
   * same-token hook operations sequentially in code order.
   */
  token?: string;
  hasCreatedEvent: boolean;
}

export type PendingOperation =
  | PendingStep
  | PendingWait
  | PendingRate
  | PendingLock
  | PendingLockRelease
  | PendingHook
  | PendingAttribute
  | PendingHookDispose;

export interface QuickJSRuntimeResult {
  /** The workflow completed: result is format-prefixed devalue bytes */
  completed?: {
    result: Uint8Array;
    /**
     * Leftover pending operations that still need durable side effects at
     * completion: abort recordings, fire-and-forget attribute/hook/step events,
     * and disposals needed by later hook registrations. Mirrors the node:vm engine's
     * drainPendingQueueItems. The entrypoint dispatches these WITHOUT
     * queueing steps or requeuing the run.
     */
    drainOperations?: PendingOperation[];
  };
  /** The workflow suspended with pending operations */
  suspended?: {
    pendingOperations: PendingOperation[];
  };
  /** The workflow failed */
  failed?: {
    message: string;
    stack?: string;
    name?: string;
    /** See completed.drainOperations: same semantics on failure. */
    drainOperations?: PendingOperation[];
    /**
     * Format-prefixed devalue bytes of the original thrown value
     * (Error subclass with cause chain, plain object, primitive, etc.).
     * Set when the VM-side rejection handler successfully serializes
     * the thrown value. The host uses these bytes to reconstruct the
     * original value through the standard error hydration pipeline,
     * preserving type identity (TypeError, FatalError) and non-Error
     * throws verbatim. Falls back to the message/stack/name fields
     * when this is undefined (e.g. extractError pseudo-failures).
     */
    valueBytes?: Uint8Array;
  };
}

export interface QuickJSRuntimeOptions {
  /**
   * Orchestrators feed complete replay batches. A low-level session can
   * instead be handed an arbitrary prefix, including an outcome before
   * the event that lets workflow code draw its id.
   */
  requireEventClaims?: boolean;
  /** Deployment-specific loader for the engine and its extensions. */
  loadAsset?: WorkflowAssetLoader;
  compactEngine?: CompactQuickJSEngine;
  /** The compiled workflow bundle code (workflow mode output from SWC) */
  workflowCode: string;
  /** The workflow ID (e.g. "workflow//./workflows/1_simple//simple") */
  workflowId: string;
  /** The workflow run entity */
  workflowRun: WorkflowRun;
  /** Features supported by the World executing this workflow. */
  worldCapabilities?: WorldCapabilities;
  /**
   * The event log to process. Without a snapshot this is the FULL log and
   * every invocation replays it from the start (same replay semantics as
   * the `node:vm` engine). With `existingSnapshot`, this is the delta of
   * events recorded at/after the snapshot's `eventsCursor` — feeding
   * already-consumed events is harmless (consumed resolvers are gone and
   * hook deliveries are deduped in the VM heap), so an imprecise cursor
   * only costs redundant scanning.
   */
  events: Event[];
  /**
   * A previously persisted VM-memory snapshot to restore from, or
   * null/undefined for a fresh boot + full replay. Restoring skips VM
   * bootstrap, bundle evaluation, and pre-snapshot re-execution entirely:
   * the WASM heap resumes at the exact suspension point it was captured
   * at, and only `events` are processed on top.
   */
  existingSnapshot?: {
    data: Uint8Array;
    metadata: SnapshotMetadata;
    inlineState?: QuickJSInlineState;
  } | null;
  /** Encryption key for decrypting event payloads (undefined if unencrypted) */
  encryptionKey?: DecryptionKey;
  /**
   * The local port the workflow server is listening on, used to populate
   * `workflowMetadata.url`. Resolved at call time on the host side so the
   * VM doesn't have to probe the filesystem. Ignored on Vercel, where
   * VERCEL_URL takes precedence.
   */
  port?: number;
  /**
   * Fallback workflow input from the queue message's resilient-start
   * payload. Used when the fetched event log lacks a `run_created` event
   * (eventually-consistent read after the parent's start() wrote it).
   */
  runInput?: RunInput;
  /**
   * The run's start Hook. Resolved from `events`, `runInput` and
   * `workflowRun` (see `resolveRunStartHook`) when omitted; `null` for none.
   * Fixed at the fresh boot: a restored heap keeps the value it booted with.
   */
  startHook?: RunStartHook | null;
}

// ---- VM Bootstrap Code ----

/**
 * JavaScript code that runs inside the QuickJS VM to set up the workflow
 * primitives. This sets up:
 * - globalThis.__private_workflows (Map) - workflow registry
 * - globalThis.__resolvers (Object) - pending promise resolve/reject functions
 * - globalThis.__pending (Map) - metadata about pending operations, released
 *   once settled
 * - globalThis[Symbol.for("WORKFLOW_USE_STEP")] - step proxy factory
 * - globalThis[Symbol.for("WORKFLOW_SLEEP")] - sleep function
 */
const VM_BOOTSTRAP = `
// Symbol.dispose / Symbol.asyncDispose polyfills for QuickJS
if (typeof Symbol.dispose === "undefined") {
  Symbol.dispose = Symbol.for("Symbol.dispose");
}
if (typeof Symbol.asyncDispose === "undefined") {
  Symbol.asyncDispose = Symbol.for("Symbol.asyncDispose");
}

// QuickJS-NG supplies these Web APIs. The compact engine supplies the
// byte-array primitives, so build the binary-string adapters at boot.
if (typeof DOMException === "undefined") {
  const names = [
    "IndexSizeError", null, "HierarchyRequestError", "WrongDocumentError",
    "InvalidCharacterError", null, "NoModificationAllowedError", "NotFoundError",
    "NotSupportedError", "InUseAttributeError", "InvalidStateError", "SyntaxError",
    "InvalidModificationError", "NamespaceError", "InvalidAccessError", null,
    "TypeMismatchError", "SecurityError", "NetworkError", "AbortError",
    "URLMismatchError", "QuotaExceededError", "TimeoutError", "InvalidNodeTypeError",
    "DataCloneError",
  ];
  const constants = [
    "INDEX_SIZE_ERR", "DOMSTRING_SIZE_ERR", "HIERARCHY_REQUEST_ERR",
    "WRONG_DOCUMENT_ERR", "INVALID_CHARACTER_ERR", "NO_DATA_ALLOWED_ERR",
    "NO_MODIFICATION_ALLOWED_ERR", "NOT_FOUND_ERR", "NOT_SUPPORTED_ERR",
    "INUSE_ATTRIBUTE_ERR", "INVALID_STATE_ERR", "SYNTAX_ERR",
    "INVALID_MODIFICATION_ERR", "NAMESPACE_ERR", "INVALID_ACCESS_ERR",
    "VALIDATION_ERR", "TYPE_MISMATCH_ERR", "SECURITY_ERR", "NETWORK_ERR",
    "ABORT_ERR", "URL_MISMATCH_ERR", "QUOTA_EXCEEDED_ERR", "TIMEOUT_ERR",
    "INVALID_NODE_TYPE_ERR", "DATA_CLONE_ERR",
  ];
  const codes = Object.create(null);
  const text = String;
  class DOMException extends Error {
    #name;
    #message;
    constructor(message = "", name = "Error") {
      if (typeof message === "symbol" || typeof name === "symbol")
        throw new TypeError("Cannot convert a Symbol value to a string");
      const convertedMessage = text(message);
      const convertedName = text(name);
      super();
      this.#message = convertedMessage;
      this.#name = convertedName;
    }
    get name() { return this.#name; }
    get message() { return this.#message; }
    get code() { return codes[this.#name] || 0; }
  }
  for (let i = 0; i < constants.length; i++) {
    if (names[i]) codes[names[i]] = i + 1;
    const descriptor = { value: i + 1, enumerable: true };
    Object.defineProperty(DOMException, constants[i], descriptor);
    Object.defineProperty(DOMException.prototype, constants[i], descriptor);
  }
  Object.defineProperty(DOMException.prototype, Symbol.toStringTag,
    { value: "DOMException", configurable: true });
  Object.defineProperty(globalThis, "DOMException",
    { value: DOMException, writable: true, configurable: true });
}

if (typeof btoa !== "function" || typeof atob !== "function") {
  const { apply } = Reflect;
  const text = String;
  const codeAt = String.prototype.charCodeAt;
  const fromCharCode = String.fromCharCode;
  const Bytes = Uint8Array;
  const toBase64 = Bytes.prototype.toBase64;
  const fromBase64 = Bytes.fromBase64;
  const DOMError = DOMException;
  const Syntax = SyntaxError;

  function asString(value) {
    if (typeof value === "symbol")
      throw new TypeError("Cannot convert a Symbol value to a string");
    return text(value);
  }
  if (typeof btoa !== "function") {
    Object.defineProperty(globalThis, "btoa", {
      value: function btoa(value) {
        const input = asString(value);
        const bytes = new Bytes(input.length);
        for (let i = 0; i < input.length; i++) {
          const byte = apply(codeAt, input, [i]);
          if (byte > 255) throw new DOMError(
            "String contains an invalid character", "InvalidCharacterError");
          bytes[i] = byte;
        }
        return apply(toBase64, bytes, []);
      },
      writable: true, configurable: true,
    });
  }
  if (typeof atob !== "function") {
    Object.defineProperty(globalThis, "atob", {
      value: function atob(value) {
        const input = asString(value);
        let bytes;
        try {
          bytes = apply(fromBase64, Bytes, [input]);
        } catch (error) {
          if (!(error instanceof Syntax)) throw error;
          throw new DOMError(
            "The string to be decoded is not correctly encoded", "InvalidCharacterError");
        }
        let result = "";
        for (let i = 0; i < bytes.length; i++) result += fromCharCode(bytes[i]);
        return result;
      },
      writable: true, configurable: true,
    });
  }
}

// Both WASI clocks observe the run's event clock. The origin comes from the
// host, so an image of this realm can be shared by many runs. The host calls
// this once, before any workflow code.
if (typeof performance === "undefined") {
  globalThis.__installPerformance = function(timeOrigin) {
    const clock = Date.now;
    const timing = {};
    Object.defineProperties(timing, {
      now: { value: function now() { return clock() - timeOrigin(); }, enumerable: true },
      timeOrigin: { get: function() { return timeOrigin(); }, enumerable: true },
    });
    Object.defineProperty(globalThis, "performance", {
      value: timing, writable: true, enumerable: true, configurable: true,
    });
    delete globalThis.__installPerformance;
  };
}

globalThis.__private_workflows = new Map();
globalThis.__resolvers = {};
globalThis.__pending = new Map();

// ---- Pending-op bookkeeping ----
// Every primitive call (step, sleep, hook, attribute, AbortController)
// records an op in __pending, a Map keyed by __pendingKey and iterated in
// insertion (creation) order. Ops must not outlive their usefulness: a VM
// whose heap is persisted by snapshotting carries every retained op (and
// the raw step arguments it references) for the rest of the run, and event
// lookups used to scan every op the run ever created, making replay
// quadratic.
//
// An op is RELEASED (deleted) once nothing can ever read it again: a step,
// wait or attribute that is durably created and whose promise has settled,
// or a hook once this run's own disposal is durably recorded.
// __releasedCids lists released ids until the host drains it at the next
// collection, so it can evict their cached serialized bytes.
globalThis.__releasedCids = [];
// A hook and its hook_dispose op share a correlationId, as do a lock call
// and the release of its slot; every other op owns its id.
globalThis.__pendingKey = function(correlationId, type) {
  return type === "hook_dispose" || type === "lock_release" ? type + ":" + correlationId : correlationId;
};
// The key an op's resolver is registered under: its correlation id, but for
// a lock release, which has its own (the call's resolver is gone by then,
// and a lock_released must not read as a re-scan of the call's terminal).
globalThis.__resolverKey = function(correlationId, type) {
  return type === "lock_release" ? "lock_release:" + correlationId : correlationId;
};
globalThis.__pushPending = function(op) {
  globalThis.__pending.set(globalThis.__pendingKey(op.correlationId, op.type), op);
  return op;
};
globalThis.__pendingList = function() {
  return Array.from(globalThis.__pending.values());
};
globalThis.__findPending = function(correlationId, type) {
  var op = globalThis.__pending.get(globalThis.__pendingKey(correlationId, type));
  return op && (type === undefined || op.type === type) ? op : undefined;
};
globalThis.__releasePending = function(op) {
  if (!globalThis.__pending.delete(globalThis.__pendingKey(op.correlationId, op.type))) return;
  globalThis.__releasedCids.push(op.correlationId);
};
// Releases a step, wait or attribute op once it is durably created and its
// promise has settled: it is excluded from every collection from then on,
// and no later event can reach it (its resolver is gone, and re-scanned
// terminals are dropped: see isConsumedTerminal on the host).
globalThis.__releaseIfSettled = function(op) {
  if (
    op.hasCreatedEvent &&
    (op.type === "step" || op.type === "wait" || op.type === "rate" || op.type === "lock" || op.type === "lock_release" || op.type === "attribute") &&
    !globalThis.__resolvers[globalThis.__resolverKey(op.correlationId, op.type)]
  ) {
    globalThis.__releasePending(op);
  }
};
globalThis.__markCreated = function(correlationId, type) {
  var op = globalThis.__findPending(correlationId, type);
  if (!op) return false;
  op.hasCreatedEvent = true;
  globalThis.__releaseIfSettled(op);
  return true;
};
// This run's own disposal of a hook is durably recorded: the hook can no
// longer be awaited, created, or conflicted, so release both of its ops and
// its lifecycle state (the hook object's closures keep their own reference
// to it). Payloads buffered before the disposal stay in
// __hookPayloadBuffer, so the hook can still drain them.
globalThis.__releaseDisposedHook = function(correlationId) {
  var dispose = globalThis.__findPending(correlationId, "hook_dispose");
  if (dispose) globalThis.__releasePending(dispose);
  var hook = globalThis.__findPending(correlationId, "hook");
  // An AbortController's hook keeps its op: abort() finds it by
  // correlationId to request the abort later.
  if (
    hook &&
    !hook.isAbortSignal &&
    !hook.abortRequested &&
    !globalThis.__resolvers[correlationId]
  ) {
    globalThis.__releasePending(hook);
  }
  if (globalThis.__hooks) delete globalThis.__hooks[correlationId];
  var buf = globalThis.__hookPayloadBuffer[correlationId];
  if (buf && buf.length === 0) delete globalThis.__hookPayloadBuffer[correlationId];
};
globalThis.__workflowResult = undefined;
globalThis.__workflowError = undefined;
// Buffer for hook_received payloads that arrive before the hook is awaited.
// Keyed by correlationId → array of payloads (preserves delivery order).
// This mirrors the event-replay runtime's payloadsQueue in hook.ts.
globalThis.__hookPayloadBuffer = {};
// A buffered payload that failed to decrypt or deserialize: the failure is
// held at the payload's place in the buffer and only rejects the await that
// takes it, so a payload nothing reads (a start Hook the workflow never opens)
// cannot fail the run. Mirrors the node:vm engine's buffered outcome.
globalThis.__HydrationFailure = function(error) { this.error = error; };

// Buffer for step/wait/attr terminal outcomes that arrive before this VM
// has constructed the corresponding awaiting promise. In fresh-VM replay
// the multi-pass event scan makes this unreachable (awaits are
// reconstructed before their terminals are re-scanned), but the live
// continuation path (continueWithEvents) scans each delta exactly once —
// a concurrent invocation's terminal arriving before this VM reaches the
// await would otherwise be dropped on the floor and the await would
// never settle (the feed's seen-set means it is never re-delivered).
// Mirrors __hookPayloadBuffer, which exists for exactly this reason on
// the hook path. Keyed by correlationId → single terminal (steps, waits
// and attrs settle exactly once).
globalThis.__terminalBuffer = {};

// Registers a resolver for an awaited primitive, first draining any
// buffered terminal recorded for the correlationId. Entries are prepared
// host-side: bytes are decrypted AND deserialized into VM values by the
// host serde before buffering (the VM has no in-guest deserializer on
// the host-serde engine), so draining only forwards the stored value.
globalThis.__registerResolver = function(correlationId, resolve, reject) {
  var buffered = globalThis.__terminalBuffer[correlationId];
  if (buffered) {
    delete globalThis.__terminalBuffer[correlationId];
    if (buffered.at !== undefined) globalThis.__deliveryTime(buffered.at);
    if (buffered.kind === "resolve_value") {
      resolve(buffered.value);
    } else if (buffered.kind === "reject_value") {
      reject(buffered.value);
    } else if (buffered.kind === "reject_error") {
      var e = new Error(buffered.message);
      e.name = "FatalError";
      e.fatal = true;
      if (buffered.stack) e.stack = buffered.stack;
      reject(e);
    } else {
      resolve(undefined);
    }
    return;
  }
  globalThis.__resolvers[correlationId] = { resolve: resolve, reject: reject };
};

// Stubs for Web APIs that the workflow bundle may reference but are not
// available in QuickJS. Native C extensions (encoding, headers, url,
// structured-clone) provide the real implementations; these are minimal
// stubs for APIs that don't have native extensions yet. (btoa/atob and
// the Uint8Array base64/hex methods are built into quickjs-wasi >= 3.)

if (typeof ReadableStream === "undefined") {
  // Minimal ReadableStream that stores body data for Response.json()/text()
  globalThis.ReadableStream = function() {};
  globalThis.ReadableStream.prototype.__bodyData = null;
  // Reading a body as a stream is not supported in workflow functions; match
  // the node:vm engine's error instead of failing with "not a function".
  var streamNotSupported = function() {
    throw new Error("This API is not available inside a workflow function. Workflow functions run in a deterministic VM; move the call to a step function for full Node.js access.");
  };
  ["cancel", "getReader", "pipeThrough", "pipeTo", "tee", "values"].forEach(function(name) {
    globalThis.ReadableStream.prototype[name] = streamNotSupported;
  });
  globalThis.ReadableStream.prototype[Symbol.asyncIterator] = streamNotSupported;
}

if (typeof WritableStream === "undefined") {
  globalThis.WritableStream = function() {};
}

if (typeof TransformStream === "undefined") {
  globalThis.TransformStream = function() {};
}

if (typeof console === "undefined") {
  globalThis.console = { log: function(){}, error: function(){}, warn: function(){}, info: function(){} };
}
// Stub exports/module for CJS bundle format
globalThis.exports = {};
globalThis.module = { exports: globalThis.exports };
// NOTE: TextEncoder/TextDecoder are provided by the native encoding extension.

// ---- Deterministic \`crypto\` (parity with the node:vm engine) ----
// getRandomValues / randomUUID draw from Math.random, which the host
// replaces with the run's seeded PRNG before any user code runs — so the
// values replay deterministically and match the node engine, whose
// implementations draw from the same seeded sequence (see vm/index.ts).
// Every crypto.subtle method throws with the same guidance as the node
// engine's non-replayable methods; unlike node, \`digest\` is also
// unavailable here (no native hash in the VM yet).
(function() {
  function getRandomValues(array) {
    for (var i = 0; i < array.length; i++) {
      array[i] = Math.floor(Math.random() * 256);
    }
    return array;
  }
  // Mirrors vm/uuid.ts createRandomUUID: identical draw pattern from the
  // seeded PRNG, so both engines produce the same UUID at the same point
  // in a replay.
  function randomUUID() {
    var chars = "0123456789abcdef";
    var uuid = "";
    for (var i = 0; i < 36; i++) {
      if (i === 8 || i === 13 || i === 18 || i === 23) {
        uuid += "-";
      } else if (i === 14) {
        uuid += "4";
      } else if (i === 19) {
        uuid += chars[Math.floor(Math.random() * 4) + 8];
      } else {
        uuid += chars[Math.floor(Math.random() * 16)];
      }
    }
    return uuid;
  }
  function subtleThrow(name) {
    return function() {
      var err = new Error("\`crypto.subtle." + name + "()\` is not available inside a workflow function. Move it to a step function where full Node.js crypto is available.");
      err.name = "WorkflowRuntimeError";
      throw err;
    };
  }
  var subtle = {};
  ["encrypt","decrypt","sign","verify","digest","generateKey","deriveKey","deriveBits","importKey","exportKey","wrapKey","unwrapKey"].forEach(function(m) {
    subtle[m] = subtleThrow(m);
  });
  globalThis.crypto = {
    getRandomValues: getRandomValues,
    randomUUID: randomUUID,
    subtle: subtle,
  };
})();

// ---- Loud Intl / locale guards ----
// QuickJS has no ICU: \`Intl\` is absent and toLocaleString-family methods
// silently ignore their locale argument. Silent divergence from the node
// engine would write different values into a durable event log with no
// error anywhere — so make the gap loud instead: Intl constructors throw,
// and toLocale* methods throw ONLY when called with an explicit locale
// (the no-argument forms keep QuickJS's default behavior).
(function() {
  function intlThrow(name) {
    return function() {
      var err = new Error("\`Intl." + name + "\` is not available in the QuickJS workflow engine (no ICU). Perform locale-sensitive formatting in a step function, or use WORKFLOW_VM=node.");
      err.name = "WorkflowRuntimeError";
      throw err;
    };
  }
  if (typeof Intl === "undefined") {
    var intl = {};
    ["Collator","DateTimeFormat","DisplayNames","DurationFormat","ListFormat","Locale","NumberFormat","PluralRules","RelativeTimeFormat","Segmenter"].forEach(function(n) {
      intl[n] = intlThrow(n);
    });
    intl.getCanonicalLocales = intlThrow("getCanonicalLocales");
    globalThis.Intl = intl;
  }
  function guardLocale(proto, method) {
    var original = proto[method];
    if (typeof original !== "function") return;
    proto[method] = function(locales) {
      if (locales !== undefined) {
        var err = new Error("\`" + method + "(locales, ...)\` with an explicit locale is not supported in the QuickJS workflow engine (no ICU) — it would silently ignore the locale. Format in a step function, or call without arguments for the engine default.");
        err.name = "WorkflowRuntimeError";
        throw err;
      }
      return original.call(this);
    };
  }
  guardLocale(Number.prototype, "toLocaleString");
  guardLocale(Date.prototype, "toLocaleString");
  guardLocale(Date.prototype, "toLocaleDateString");
  guardLocale(Date.prototype, "toLocaleTimeString");
  guardLocale(String.prototype, "toLocaleLowerCase");
  guardLocale(String.prototype, "toLocaleUpperCase");
  // localeCompare's locales argument is the SECOND parameter.
  (function() {
    var original = String.prototype.localeCompare;
    String.prototype.localeCompare = function(that, locales) {
      if (locales !== undefined) {
        var err = new Error("\`localeCompare(that, locales, ...)\` with an explicit locale is not supported in the QuickJS workflow engine (no ICU). Compare in a step function, or call without a locale.");
        err.name = "WorkflowRuntimeError";
        throw err;
      }
      return original.call(this, that);
    };
  })();
})();

// ---- experimental_lock() lease rule (see workflow/lock-lease.ts) ----
// The slots the workflow holds, by lock call id, from the call's resolution
// with its slot until the workflow calls the slot's release(). Once the lease
// of one has passed on the workflow's clock, nothing more runs under it: a
// new step, a sleep, a hook (created or awaited), a rate limit call or
// another lock call rejects (or, for createHook, throws) LockLostError at its
// call site, before it draws an id, so it writes no event. The clock is the
// VM's own Date.now(), captured here before workflow code can replace it;
// the host moves it to the times of logged events, so every replay decides
// the same at the same point.
globalThis.__lockLeases = new Map();
var __lockLeaseNow = Date.now;
globalThis.__lockLeaseLost = function() {
  var leases = globalThis.__lockLeases;
  if (!leases || leases.size === 0) return undefined;
  var now = __lockLeaseNow();
  var found;
  leases.forEach(function(lease) {
    if (found === undefined && now >= lease.leaseExpiresAtMs) found = lease;
  });
  if (found === undefined) return undefined;
  var at = new Date(found.leaseExpiresAtMs);
  var LostCls = globalThis[Symbol.for('@workflow/errors//LockLostError')];
  if (typeof LostCls === 'function') return new LostCls(found.key, found.fencingToken, at);
  var err = new Error('Lock ' + JSON.stringify(found.key) + ': its lease expired at ' + at.toISOString() + ' while held. A step that was already running could finish, but nothing more can run under it');
  err.name = 'LockLostError';
  err.key = found.key;
  err.fencingToken = found.fencingToken;
  err.leaseExpiresAt = at;
  err.reason = 'lease_expired';
  return err;
};

globalThis[Symbol.for("WORKFLOW_USE_STEP")] = function(stepId, closureVarsFn) {
  var fn = function() {
    var lost = globalThis.__lockLeaseLost();
    if (lost) return Promise.reject(lost);
    var args = Array.prototype.slice.call(arguments);
    var correlationId = "step_" + globalThis.__generateUlid();
    // Capture 'this' for method invocations (e.g., MyClass.method())
    var thisVal = (this !== undefined && this !== null && this !== globalThis) ? this : undefined;
    // The RAW input value. Serialization happens on the host, which reads
    // this through a handle when it collects the pending op — no
    // serializer code runs inside the VM.
    var input = {
      args: args,
      closureVars: closureVarsFn ? closureVarsFn() : undefined,
      thisVal: thisVal,
    };
    globalThis.__pushPending({
      type: "step",
      correlationId: correlationId,
      stepId: stepId,
      input: input,
      hasCreatedEvent: false,
    });
    return new Promise(function(resolve, reject) {
      globalThis.__registerResolver(correlationId, resolve, reject);
    });
  };
  // Set stepId on the proxy so the StepFunction reducer can detect and
  // serialize step function references (e.g. when passed as arguments).
  fn.stepId = stepId;
  if (closureVarsFn) fn.__closureVarsFn = closureVarsFn;
  // Override .bind so a bound step proxy (e.g. the SWC plugin's
  // useStep(...).bind(this) for lexical-this arrow steps) keeps its
  // stepId and records the bound receiver / prefilled args — the native
  // bind drops own properties, which would make the StepFunction
  // reducer fail to recognize the proxy when it crosses a serialization
  // boundary. Mirrors the node:vm engine's override in step.ts.
  fn.bind = function(thisArg) {
    var partialArgs = Array.prototype.slice.call(arguments, 1);
    var bound = Function.prototype.bind.apply(this, [thisArg].concat(partialArgs));
    bound.stepId = stepId;
    if (closureVarsFn) bound.__closureVarsFn = closureVarsFn;
    bound.__boundThis = thisArg;
    if (partialArgs.length > 0) bound.__boundArgs = partialArgs;
    return bound;
  };
  return fn;
};

// Parses an "ms" library style duration string into milliseconds.
// Supports the same units as the replay runtime (which uses the "ms"
// package): ms / s / m / h / d / w / y, with verbose aliases
// (seconds, minutes, ...).
globalThis.__parseDurationMs = function(str) {
  str = String(str);
  if (str.length > 100) return undefined;
  var match = str.match(
    /^(-?(?:\\d+)?\\.?\\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$/i
  );
  if (!match) return undefined;
  var n = parseFloat(match[1]);
  var type = (match[2] || "ms").toLowerCase();
  var s = 1000, m = 60 * s, h = 60 * m, d = 24 * h, w = 7 * d, y = 365.25 * d;
  switch (type) {
    case "years": case "year": case "yrs": case "yr": case "y": return n * y;
    case "weeks": case "week": case "w": return n * w;
    case "days": case "day": case "d": return n * d;
    case "hours": case "hour": case "hrs": case "hr": case "h": return n * h;
    case "minutes": case "minute": case "mins": case "min": case "m": return n * m;
    case "seconds": case "second": case "secs": case "sec": case "s": return n * s;
    case "milliseconds": case "millisecond": case "msecs": case "msec": case "ms": return n;
    default: return undefined;
  }
};

globalThis[Symbol.for("WORKFLOW_SLEEP")] = function(param) {
  var lost = globalThis.__lockLeaseLost();
  if (lost) return Promise.reject(lost);
  var correlationId = "wait_" + globalThis.__generateUlid();
  var resumeAt;
  if (typeof param === "number") {
    resumeAt = new Date(Date.now() + param).toISOString();
  } else if (typeof param === "string") {
    var ms = globalThis.__parseDurationMs(param);
    if (typeof ms === "number" && isFinite(ms)) {
      resumeAt = new Date(Date.now() + ms).toISOString();
    } else {
      // Not a duration string — try as an absolute date string.
      var date = new Date(param);
      if (isNaN(date.getTime())) {
        throw new Error("Invalid sleep parameter: " + param);
      }
      resumeAt = date.toISOString();
    }
  } else if (param instanceof Date) {
    if (isNaN(param.getTime())) {
      throw new Error("Invalid sleep parameter: " + param);
    }
    resumeAt = param.toISOString();
  } else {
    throw new Error("Invalid sleep parameter: " + param);
  }
  globalThis.__pushPending({
    type: "wait",
    correlationId: correlationId,
    resumeAt: resumeAt,
    hasCreatedEvent: false,
  });
  return new Promise(function(resolve, reject) {
    globalThis.__registerResolver(correlationId, resolve, reject);
  });
};

// experimental_rateLimit(): one call is one rate_<ulid> id. The call is
// checked on the host (__resolveRateLimitCall), the same way the node:vm
// engine checks it, before an id is drawn, so a refused call leaves the run's
// id sequence as if it were never made. The deadline comes from the
// workflow's clock, so every replay asks for the same one. The call settles
// on the event the World committed for it (see processEvents): rate_acquired
// resolves, rate_failed rejects with RateLimitMaxWaitError, and a waiting
// rate_created leaves it pending until its slot.
globalThis.__resolveRateLimitCall = function() {
  return JSON.stringify({ error: { name: "Error", message: "experimental_rateLimit() cannot be called at module scope." } });
};
var __rateJsonParse = JSON.parse;
globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")] = function(options) {
  // The host reads the workflow clock for the deadline itself, so the call
  // is not a clock read of workflow code: the deadline is written once, on
  // the call's rate_created, and nothing the workflow decides depends on it.
  var call = __rateJsonParse(globalThis.__resolveRateLimitCall(options));
  if (call.error) {
    var Ctor = call.error.name === "TypeError" ? TypeError : call.error.name === "RangeError" ? RangeError : Error;
    return Promise.reject(new Ctor(call.error.message));
  }
  var lostLease = globalThis.__lockLeaseLost();
  if (lostLease) return Promise.reject(lostLease);
  var correlationId = "rate_" + globalThis.__generateUlid();
  var op = {
    type: "rate",
    correlationId: correlationId,
    key: call.key,
    limit: call.limit,
    periodMs: call.periodMs,
    expiresAt: call.expiresAt,
    hasCreatedEvent: false,
  };
  if (call.burst !== undefined) op.burst = call.burst;
  if (call.allowReservedKey === true) op.allowReservedKey = true;
  globalThis.__pushPending(op);
  return new Promise(function(resolve, reject) {
    globalThis.__registerResolver(correlationId, resolve, reject);
  });
};
// A logged rate event under a call's id names another key than the call the
// workflow is making: the code changed under the run. Fails the run, as a
// replay divergence does on the node:vm engine, rather than rejecting a
// promise the workflow could catch.
globalThis.__rateDivergence = function(message) {
  if (globalThis.__workflowError !== undefined || globalThis.__workflowDone) return;
  var err = new Error("Replay divergence: " + message);
  err.name = "ReplayDivergenceError";
  globalThis.__workflowError = { message: err.message, stack: err.stack || "", name: err.name, value: err };
};

// experimental_lock(): one call is one lock_<ulid> id. The call is checked on
// the host (__resolveLockCall) the way the node:vm engine checks it, before
// an id is drawn. It settles on the event the World committed for it (see
// processEvents): lock_acquired resolves with the held slot, lock_failed
// rejects, and a waiting lock_created leaves it pending until the slot is
// handed to it. The slot's release() writes lock_released under the same id,
// with its own op and resolver ("lock_release:<id>").
globalThis.__resolveLockCall = function() {
  return JSON.stringify({ error: { name: "Error", message: "experimental_lock() cannot be called at module scope." } });
};
// Calls holding a slot, from their lock_acquired until their lock_released
// is consumed: the call's terminal is the lock_released, so its id is not
// closed while it holds (see reflected() in REPLAY_HELPERS_JS).
globalThis.__locksHeld = {};
globalThis.__lockRelease = function(correlationId, key, fencingToken, acquiredSlot) {
  var op = {
    type: "lock_release",
    correlationId: correlationId,
    key: key,
    fencingToken: fencingToken,
    hasCreatedEvent: false,
  };
  if (typeof acquiredSlot === "number") op.acquiredSlot = acquiredSlot;
  globalThis.__pushPending(op);
  return new Promise(function(resolve, reject) {
    globalThis.__registerResolver(globalThis.__resolverKey(correlationId, "lock_release"), resolve, reject);
  });
};
globalThis.__lockSlot = function(correlationId, call, held) {
  var released;
  var releaseOnce = function() {
    // Released from here on: the lease rule no longer reads this slot.
    globalThis.__lockLeases.delete(correlationId);
    if (!released) released = globalThis.__lockRelease(correlationId, call.key, held.fencingToken, held.acquiredSlot);
    return released;
  };
  // Branded, so a slot that would leave the run fails with an error that
  // names it (see LOCK_SLOT_BRAND on the host).
  Object.defineProperty(releaseOnce, Symbol.for("@workflow/core//LockSlot"), { value: "release" });
  var slot = {
    key: call.key,
    concurrency: call.concurrency,
    fencingToken: held.fencingToken,
    leaseExpiresAt: new Date(held.leaseExpiresAt),
    release: releaseOnce,
  };
  // await using looks the disposer up on Symbol.asyncDispose, and code
  // compiled for runtimes without it on Symbol.for("Symbol.asyncDispose").
  var dispose = function() {
    return releaseOnce().then(function() {});
  };
  var forSymbol = Symbol.for("Symbol.asyncDispose");
  Object.defineProperty(slot, forSymbol, { value: dispose });
  if (typeof Symbol.asyncDispose === "symbol" && Symbol.asyncDispose !== forSymbol) {
    Object.defineProperty(slot, Symbol.asyncDispose, { value: dispose });
  }
  return slot;
};
globalThis[Symbol.for("WORKFLOW_LOCK")] = function(key, options) {
  var call = __rateJsonParse(globalThis.__resolveLockCall(key, options));
  if (call.error) {
    var Ctor = call.error.name === "TypeError" ? TypeError : call.error.name === "RangeError" ? RangeError : Error;
    return Promise.reject(new Ctor(call.error.message));
  }
  var lostLease = globalThis.__lockLeaseLost();
  if (lostLease) return Promise.reject(lostLease);
  var correlationId = "lock_" + globalThis.__generateUlid();
  var op = {
    type: "lock",
    correlationId: correlationId,
    key: call.key,
    concurrency: call.concurrency,
    leaseTtlMs: call.leaseTtlMs,
    hasCreatedEvent: false,
  };
  if (call.allowReservedKey === true) op.allowReservedKey = true;
  globalThis.__pushPending(op);
  return new Promise(function(resolve, reject) {
    globalThis.__registerResolver(
      correlationId,
      function(held) {
        // Held from the moment the workflow gets the slot.
        globalThis.__lockLeases.set(correlationId, {
          key: call.key,
          fencingToken: held.fencingToken,
          leaseExpiresAtMs: new Date(held.leaseExpiresAt).getTime(),
        });
        resolve(globalThis.__lockSlot(correlationId, call, held));
      },
      reject
    );
  });
};

// Response/Request polyfills — .json()/.text()/.arrayBuffer() are useStep
// proxies that execute on the host side. The proxies are assigned directly
// to the prototypes so that 'this' (the Response/Request instance) is
// serialized as thisVal by WORKFLOW_USE_STEP, matching the event-replay
// runtime's approach (commit dcb0761).
if (typeof Response === "undefined") {
  var __BODY_INIT = Symbol.for("BODY_INIT");

  globalThis.Response = function(body, init) {
    init = init || {};
    this.status = init.status || 200;
    this.statusText = init.statusText || "";
    this.headers = new globalThis.Headers(init.headers || []);
    this.type = "default";
    this.url = "";
    this.redirected = false;
    if (body !== null && body !== undefined) {
      this.body = Object.create(globalThis.ReadableStream.prototype);
      this.body[__BODY_INIT] = body;
    } else {
      this.body = null;
    }
  };
  Object.defineProperty(globalThis.Response.prototype, "ok", {
    get: function() { return this.status >= 200 && this.status < 300; }
  });
  Object.defineProperty(globalThis.Response.prototype, "bodyUsed", {
    get: function() { return false; }
  });
  // Assign useStep proxies directly — 'this' binding provides the
  // Response instance, which gets serialized as thisVal by the proxy.
  Object.defineProperties(globalThis.Response.prototype, {
    arrayBuffer: { value: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("__builtin_response_array_buffer"), writable: true, configurable: true },
    json: { value: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("__builtin_response_json"), writable: true, configurable: true },
    text: { value: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("__builtin_response_text"), writable: true, configurable: true },
  });
  globalThis.Response.prototype.bytes = function() {
    return this.arrayBuffer().then(function(buf) { return new Uint8Array(buf); });
  };
  globalThis.Response.prototype.clone = function() {
    var r = Object.create(globalThis.Response.prototype);
    r.status = this.status; r.statusText = this.statusText;
    r.headers = this.headers; r.type = this.type;
    r.url = this.url; r.redirected = this.redirected; r.body = this.body;
    return r;
  };
  globalThis.Response.json = function(data, init) {
    var body = JSON.stringify(data);
    var headers = new globalThis.Headers(init ? init.headers : []);
    if (!headers.has("content-type")) { headers.set("content-type", "application/json"); }
    return new globalThis.Response(body, { status: (init && init.status) || 200, statusText: (init && init.statusText) || "", headers: headers });
  };
}
if (typeof Request === "undefined") {
  globalThis.Request = function(input, init) {
    init = init || {};
    if (typeof input === "string") { this.url = input; }
    else if (input && typeof input === "object") {
      this.url = input.url || ""; this.method = input.method;
      this.headers = input.headers; this.body = input.body;
    }
    if (init.method) this.method = init.method.toUpperCase();
    if (!this.method) this.method = "GET";
    if (init.headers) this.headers = new globalThis.Headers(init.headers);
    if (!this.headers) this.headers = new globalThis.Headers();
    if (init.body !== undefined) this.body = init.body;
    if (!this.body) this.body = null;
    this.duplex = init.duplex || "half";
  };
  Object.defineProperty(globalThis.Request.prototype, "bodyUsed", {
    get: function() { return false; }
  });
  Object.defineProperties(globalThis.Request.prototype, {
    arrayBuffer: { value: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("__builtin_response_array_buffer"), writable: true, configurable: true },
    json: { value: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("__builtin_response_json"), writable: true, configurable: true },
    text: { value: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("__builtin_response_text"), writable: true, configurable: true },
  });
}

// The error createHook throws when it opens the start Hook with options only
// a write could apply. Same text as startHookOptionsError in workflow/hook.ts.
globalThis.__startHookOptionsError = function(rejected) {
  return "\`createHook()\` was called with this run's start token and " +
    rejected.map(function(name) { return "\`" + name + "\`"; }).join(", ") +
    ", but the start Hook was already created by \`start()\`, so they cannot apply. Set \`metadata\` and \`minRetention\` on \`start(workflow, args, { hook })\` instead; \`isWebhook\` and \`experimental_force\` are not available for a start Hook.";
};
// Resolves createHook's minRetention and its deprecated alias
// experimental_minRetention. Mirrors resolveMinRetention in
// min-retention-option.ts, message included.
globalThis.__resolveMinRetention = function(options) {
  var a = options.minRetention;
  var b = options.experimental_minRetention;
  if (a !== undefined && b !== undefined && a !== b) {
    var aTime = a && typeof a.getTime === "function" ? a.getTime() : undefined;
    var bTime = b && typeof b.getTime === "function" ? b.getTime() : undefined;
    if (aTime === undefined || aTime !== bTime) {
      throw new Error("\`createHook()\` was called with both \`minRetention\` and \`experimental_minRetention\` set to different values. \`experimental_minRetention\` is a deprecated alias for \`minRetention\`; pass only \`minRetention\`.");
    }
  }
  return {
    value: a !== undefined ? a : b,
    name: a === undefined && b !== undefined ? "experimental_minRetention" : "minRetention",
  };
};
// Hook correlation ids are minted from the run's ULID sequence, skipping the
// one id a run must never mint: its start Hook's (see __startHook). A redraw is
// a pure function of the sequence, so every replay makes it. Mirrors
// mintHookCorrelationId in start-hook-binding.ts.
globalThis.__mintHookCorrelationId = function() {
  var id = "hook_" + globalThis.__generateUlid();
  var startHook = globalThis.__startHook;
  while (startHook && id === startHook.hookId) {
    id = "hook_" + globalThis.__generateUlid();
  }
  return id;
};

// createHook — returns a Hook object that is both a Thenable and AsyncIterable.
// Each await/yield creates a new promise keyed by the same correlationId.
// The promise is resolved when a hook_received event arrives.
globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")] = function(options) {
  options = options || {};
  // The run's start Hook (start(workflow, args, { hook })), injected by the
  // host as __startHook, was created by the run's admission: the first
  // createHook with its token opens it (no hook_created, no suspension).
  // Mirrors workflow/hook.ts.
  var startHook = globalThis.__startHook;
  var bindsStartHook = !!startHook && !startHook.bound &&
    typeof options.token === "string" && options.token === startHook.token;
  if (bindsStartHook) {
    var rejectedStartHookOptions = [];
    if (options.metadata !== undefined) rejectedStartHookOptions.push("metadata");
    if (options.minRetention !== undefined) rejectedStartHookOptions.push("minRetention");
    if (options.experimental_minRetention !== undefined) rejectedStartHookOptions.push("experimental_minRetention");
    if (options.isWebhook === true) rejectedStartHookOptions.push("isWebhook");
    if (options.experimental_force === true) rejectedStartHookOptions.push("experimental_force");
    if (rejectedStartHookOptions.length > 0) {
      throw new Error(globalThis.__startHookOptionsError(rejectedStartHookOptions));
    }
  }
  var resolvedRetention = globalThis.__resolveMinRetention(options);
  if (options.isWebhook === true && resolvedRetention.value !== undefined) {
    throw new Error('Webhook hooks do not support \`' + resolvedRetention.name + '\`. Use a non-webhook \`createHook()\` with \`resumeHook()\`.');
  }
  if (resolvedRetention.value !== undefined && globalThis.__worldCapabilities?.hookRetention?.active !== true) {
    var unsupportedRetentionError = new Error('The configured World does not support \`' + resolvedRetention.name + '\` for Hooks.');
    unsupportedRetentionError.name = "FatalError";
    unsupportedRetentionError.fatal = true;
    throw unsupportedRetentionError;
  }
  if (options.experimental_force === true) {
    if (options.token === undefined || options.token === null) {
      throw new Error('\`createHook()\` was called with \`experimental_force: true\` but no \`token\`. Force-claiming only applies to an explicit token another run may hold.');
    }
    if (options.isWebhook === true) {
      throw new Error('Webhook hooks do not support \`experimental_force\`. Use a non-webhook \`createHook()\` with an explicit token.');
    }
    if (globalThis.__worldCapabilities?.hookForceClaim !== true) {
      var unsupportedForceError = new Error('The configured World does not support \`experimental_force\` for Hooks.');
      unsupportedForceError.name = "FatalError";
      unsupportedForceError.fatal = true;
      throw unsupportedForceError;
    }
  }
  // The SDK's own hooks (an AbortController's, a child run's completion)
  // are not the workflow's protected work (see workflow/hook.ts).
  var systemHook = options.isSystem === true;
  if (!systemHook) {
    var lostLease = globalThis.__lockLeaseLost();
    if (lostLease) throw lostLease;
  }
  var token = options.token || globalThis.__generateNanoid();
  var correlationId;
  if (bindsStartHook) {
    // Still draw one ULID, so later ids do not depend on whether this bound.
    globalThis.__generateUlid();
    correlationId = startHook.hookId;
    startHook.bound = true;
  } else {
    correlationId = globalThis.__mintHookCorrelationId();
  }
  var isDisposed = false;
  var hasCreatedEvent = false;
  var tokenRetentionUntil;
  if (resolvedRetention.value !== undefined) {
    var minRetention = resolvedRetention.value;
    if (typeof minRetention === "number") {
      if (minRetention < 0 || !isFinite(minRetention)) {
        throw new Error("Invalid duration: " + minRetention + ". Expected a non-negative finite number of milliseconds.");
      }
      tokenRetentionUntil = Date.now() + minRetention;
    } else if (typeof minRetention === "string") {
      var retentionMs = globalThis.__parseDurationMs(minRetention);
      if (typeof retentionMs !== "number" || retentionMs < 0 || !isFinite(retentionMs)) {
        throw new Error('Invalid duration: "' + minRetention + '". Expected a valid duration string like "1s", "1m", "1h", etc.');
      }
      tokenRetentionUntil = Date.now() + retentionMs;
    } else if (minRetention instanceof Date || (minRetention && typeof minRetention.getTime === "function")) {
      // Accept Date-like objects (anything with getTime), matching
      // parseDurationToDate: values that crossed the serde boundary may
      // not be realm-native Date instances.
      tokenRetentionUntil = minRetention.getTime();
    } else {
      throw new Error("Invalid duration parameter. Expected a duration string, number (milliseconds), or Date object.");
    }
  }

  // Register in pending operations. Metadata stays a RAW value; the host
  // serializes it through a handle when it collects the pending op.
  // The start Hook's creation is run_created itself, so its op is created
  // from the start and nothing writes hook_created for it.
  var pendingOp = bindsStartHook ? {
    type: "hook",
    correlationId: correlationId,
    token: token,
    tokenRetentionUntil: startHook.tokenRetentionUntil,
    isWebhook: false,
    force: false,
    metadata: undefined,
    hasCreatedEvent: true,
    startHook: true,
  } : {
    type: "hook",
    correlationId: correlationId,
    token: token,
    tokenRetentionUntil: tokenRetentionUntil,
    isWebhook: !!options.isWebhook,
    force: options.experimental_force === true,
    metadata: options.metadata,
    hasCreatedEvent: false,
  };
  // SDK-internal hooks (e.g. the child-run completion hook); see
  // SystemHookOptions on the host.
  if (options.isSystem === true && !options.isWebhook) pendingOp.isSystem = true;
  globalThis.__pushPending(pendingOp);

  // Per-hook lifecycle state backing hook.getConflict(): resolves null
  // once creation is confirmed (hook_created), or resolves with the
  // conflicting Run handle / rejects with HookConflictError on
  // hook_conflict. State transitions are driven by the host during event
  // processing (see processEvents).
  // The hook's own closures hold this object directly: the host releases
  // the __hooks entry once the hook's disposal is durably recorded (see
  // __releaseDisposedHook), and a later getConflict() must still answer.
  globalThis.__hooks = globalThis.__hooks || {};
  var hookState = globalThis.__hooks[correlationId] = {
    token: token,
    created: bindsStartHook,
    conflict: null,
    // Set by the host on a hook_disposed{forceClaimedBy}: another run took
    // the token. Buffered payloads (delivered before the takeover) are still
    // drained; every await after them rejects with this error. For the start
    // Hook the takeover may precede this call (__startHookForceClaimed).
    forceClaimed: bindsStartHook ? (globalThis.__startHookForceClaimed || null) : null,
    force: options.experimental_force === true,
    getConflictResolvers: [],
  };

  // Each await creates a new promise for the next payload.
  // The correlationId stays the same — the resolver is replaced each time.
  function createHookPromise() {
    // Check the payload buffer first — if a hook_received event arrived
    // before this hook was awaited, the payload was buffered in the VM
    // heap. Drain it immediately (matching event-replay payloadsQueue).
    var buf = globalThis.__hookPayloadBuffer[correlationId];
    if (buf && buf.length > 0) {
      var next = buf.shift();
      if (globalThis.__deliveryTime) {
        globalThis.__deliveryTime(next.at);
        next = next.value;
      }
      return next instanceof globalThis.__HydrationFailure
        ? Promise.reject(next.error)
        : Promise.resolve(next);
    }
    if (hookState.forceClaimed) {
      return Promise.reject(hookState.forceClaimed);
    }
    return new Promise(function(resolve, reject) {
      globalThis.__resolvers[correlationId] = { resolve: resolve, reject: reject };
    });
  }

  function disposeHook() {
    if (isDisposed) return;
    isDisposed = true;
    // A conflicted hook was never created (the world rejected its claim
    // — the token belongs to another run), so there is no entity to
    // dispose. Mirrors the node:vm engine, where hook_conflict removes
    // the invocation-queue item before dispose can mark it. Emitting a
    // hook_disposed here would be rejected by the world's
    // hook-existence validation.
    // A force-claimed hook is already disposed — the takeover journaled
    // its hook_disposed — so there is nothing left to dispose either.
    if (!hookState.conflict && !hookState.forceClaimed) {
      // Signal to the entrypoint to create a hook_disposed event. The
      // token is carried so the entrypoint can order same-token hook
      // operations sequentially (a dispose must release the token before
      // a later same-token hook's creation is validated).
      globalThis.__pushPending({
        type: "hook_dispose",
        correlationId: correlationId,
        token: token,
        hasCreatedEvent: false,
      });
    }
    // If there's a pending resolver, resolve it with undefined to break the iterator
    if (globalThis.__resolvers[correlationId]) {
      globalThis.__resolvers[correlationId].resolve(undefined);
      delete globalThis.__resolvers[correlationId];
    }
  }

  function getConflict() {
    var state = hookState;
    if (state.conflict) {
      return state.conflict.run
        ? Promise.resolve(state.conflict.run)
        : Promise.reject(state.conflict.error);
    }
    if (state.created) {
      return Promise.resolve(null);
    }
    // Creation not yet confirmed by the event log — park the awaiter and
    // flag the pending op so the entrypoint re-invokes the workflow right
    // after writing hook_created (nothing external resumes a getConflict
    // awaiter; confirmation only comes from replaying the new event).
    pendingOp.hasGetConflictAwaiter = true;
    return new Promise(function(resolve, reject) {
      state.getConflictResolvers.push({ resolve: resolve, reject: reject });
    });
  }

  var hook = {
    token: token,
    then: function(onFulfilled, onRejected) {
      if (!systemHook) {
        var lost = globalThis.__lockLeaseLost();
        if (lost) return Promise.reject(lost).then(onFulfilled, onRejected);
      }
      return createHookPromise().then(onFulfilled, onRejected);
    },
    getConflict: getConflict,
    dispose: disposeHook,
  };

  // Symbol.dispose for explicit resource management
  hook[Symbol.dispose] = disposeHook;

  // SDK-internal (the child-run completion dispatcher): stop waiting for the
  // next payload without disposing the hook, so one landing later is
  // buffered for the next then() instead. See workflow/hook.ts.
  hook[Symbol.for("WORKFLOW_HOOK_RELEASE_AWAITER")] = function() {
    delete globalThis.__resolvers[correlationId];
  };

  // AsyncIterable — yields payloads until disposed
  hook[Symbol.asyncIterator] = function() {
    return {
      next: function() {
        if (isDisposed) {
          return Promise.resolve({ done: true, value: undefined });
        }
        if (!systemHook) {
          var lost = globalThis.__lockLeaseLost();
          if (lost) return Promise.reject(lost);
        }
        return createHookPromise().then(function(value) {
          // If disposed while waiting, signal done
          if (isDisposed) return { done: true, value: undefined };
          return { done: false, value: value };
        });
      },
      return: function() {
        disposeHook();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  };

  return hook;
};

// setAttributes — attaches plaintext metadata to the current run.
// Per-change validation happens in library code (normalizeAttributeChanges) before
// this dispatcher is invoked, so "changes" is already normalized. The
// returned promise resolves when the matching attr_set event is
// observed during event processing — mirroring the node:vm engine's
// createSetAttributes (attribute-dispatcher.ts).
// Baseline hydrate placeholder; module-scope calls draw a ULID and disable snapshots.
globalThis.__validateAttributeWrite = function() {};
globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")] = function(changes, options) {
  var correlationId = "attr_" + globalThis.__generateUlid();
  var allowReservedAttributes = !!(options && options.allowReservedAttributes);
  var validationError = globalThis.__validateAttributeWrite(correlationId, changes, allowReservedAttributes);
  if (validationError !== undefined) {
    var error = new Error(validationError);
    error.name = "FatalError";
    error.fatal = true;
    return Promise.reject(error);
  }
  globalThis.__pushPending({
    type: "attribute",
    correlationId: correlationId,
    changes: changes,
    allowReservedAttributes: allowReservedAttributes,
    hasCreatedEvent: false,
  });
  return new Promise(function(resolve, reject) {
    globalThis.__registerResolver(correlationId, resolve, reject);
  });
};

// ---- AbortController / AbortSignal (hook-backed) ----
// Port of workflow/abort-controller.ts to the VM pending-op model:
// the controller registers a system hook; abort() flips the signal
// synchronously and marks the pending op so the host records the abort
// (hook_received event + stream packet). On replay, the recorded
// hook_received event calls _setAborted during event processing and the
// workflow's own abort() call becomes a no-op.
var __ABORT_STREAM_NAME = Symbol.for("WORKFLOW_ABORT_STREAM_NAME");
var __ABORT_HOOK_TOKEN = Symbol.for("WORKFLOW_ABORT_HOOK_TOKEN");
var __ABORT_HOOK_CID = Symbol.for("WORKFLOW_ABORT_HOOK_CID");

function __makeAbortError() {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  var e = new Error("The operation was aborted.");
  e.name = "AbortError";
  return e;
}

function WorkflowAbortSignal(streamName, hookToken) {
  this.aborted = false;
  this.reason = undefined;
  this[__ABORT_STREAM_NAME] = streamName;
  this[__ABORT_HOOK_TOKEN] = hookToken;
  this.__listeners = [];
  this.__onabort = null;
}
Object.defineProperty(WorkflowAbortSignal.prototype, "onabort", {
  get: function() { return this.__onabort; },
  set: function(handler) {
    this.__onabort = handler;
    if (handler && this.aborted) handler.call(this);
  },
});
WorkflowAbortSignal.prototype._setAborted = function(reason) {
  if (this.aborted) return;
  this.aborted = true;
  this.reason = reason;
  if (this.__onabort) this.__onabort.call(this);
  var listeners = this.__listeners;
  this.__listeners = [];
  for (var i = 0; i < listeners.length; i++) listeners[i]();
};
WorkflowAbortSignal.prototype.addEventListener = function(type, listener) {
  if (type !== "abort") return;
  if (this.aborted) {
    // Fire synchronously (not on a microtask) for deterministic replay —
    // matches the node:vm engine's WorkflowAbortSignal.
    listener();
    return;
  }
  this.__listeners.push(listener);
};
WorkflowAbortSignal.prototype.removeEventListener = function(type, listener) {
  if (type !== "abort") return;
  this.__listeners = this.__listeners.filter(function(l) { return l !== listener; });
};
WorkflowAbortSignal.prototype.throwIfAborted = function() {
  if (this.aborted) {
    throw this.reason !== undefined && this.reason !== null
      ? this.reason
      : __makeAbortError();
  }
};
// Expose for the host serde's revivers (they look the class up lazily,
// through a handle, at revive time).
globalThis.__WorkflowAbortSignal = WorkflowAbortSignal;

// Registry of live abort signals keyed by their hook correlationId. The
// host delivers hook_received events for these ids as _setAborted calls.
globalThis.__abortSignals = {};

globalThis.AbortController = function WorkflowAbortController() {
  var id = globalThis.__generateUlid();
  var streamName = "strm_" + id + "_system_abort";
  var hookToken = "abrt_" + id;
  this[__ABORT_STREAM_NAME] = streamName;
  this[__ABORT_HOOK_TOKEN] = hookToken;
  this.signal = new WorkflowAbortSignal(streamName, hookToken);
  var correlationId = globalThis.__mintHookCorrelationId();
  this[__ABORT_HOOK_CID] = correlationId;
  // Register an internal system hook. Its token is unique by construction.
  globalThis.__pushPending({
    type: "hook",
    correlationId: correlationId,
    token: hookToken,
    isWebhook: false,
    isSystem: true,
    isAbortSignal: true,
    hasCreatedEvent: false,
  });
  globalThis.__abortSignals[correlationId] = this.signal;
};
globalThis.AbortController.prototype.abort = function(reason) {
  if (this.signal.aborted) return; // already aborted (e.g. from replay)
  this.signal._setAborted(reason);
  // Mark the pending hook op so the host records the abort. The payload
  // stays a RAW value; the host serializes it through a handle with full
  // type fidelity (Errors, DOMException, custom values).
  var item = globalThis.__findPending(this[__ABORT_HOOK_CID], "hook");
  if (item) {
    item.abortRequested = true;
    item.abortPayload = {
      aborted: true,
      reason: reason,
    };
  }
};

var __abortSignalStatics = {
  abort: function(reason) {
    var s = new WorkflowAbortSignal("", "");
    s._setAborted(reason !== undefined ? reason : __makeAbortError());
    return s;
  },
  any: function(signals) {
    var composite = new WorkflowAbortSignal("", "");
    var arr = Array.from(signals);
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].aborted) {
        composite._setAborted(arr[i].reason);
        return composite;
      }
    }
    var listeners = [];
    var cleanup = function() {
      for (var j = 0; j < listeners.length; j++) {
        if (listeners[j].signal.removeEventListener) {
          listeners[j].signal.removeEventListener("abort", listeners[j].listener);
        }
      }
      listeners.length = 0;
    };
    arr.forEach(function(signal) {
      if (!signal.addEventListener) return;
      var listener = function() {
        if (!composite.aborted) {
          composite._setAborted(signal.reason);
          cleanup();
        }
      };
      listeners.push({ signal: signal, listener: listener });
      signal.addEventListener("abort", listener);
    });
    return composite;
  },
  timeout: function() {
    throw new Error(
      "AbortSignal.timeout() is not supported in workflow functions. " +
        "Use sleep() with an AbortController instead. " +
        "See: /docs/errors/abort-signal-timeout-in-workflow"
    );
  },
};
// Like the native AbortSignal (and the node:vm engine's), the global is a
// function that throws when called or constructed, whose prototype is the
// prototype of every signal the VM hands out, so \`instanceof AbortSignal\`
// works for workflow signals and is false for any other value.
globalThis.AbortSignal = function AbortSignal() {
  throw new TypeError("Illegal constructor");
};
Object.defineProperty(globalThis.AbortSignal, "prototype", {
  value: WorkflowAbortSignal.prototype,
  writable: false,
  enumerable: false,
  configurable: false,
});
globalThis.AbortSignal.abort = __abortSignalStatics.abort;
globalThis.AbortSignal.any = __abortSignalStatics.any;
globalThis.AbortSignal.timeout = __abortSignalStatics.timeout;

// WORKFLOW_GET_STREAM_ID — generates a stream ID for a workflow run.
// Replicates getWorkflowRunStreamId() from util.ts inside the QuickJS VM.
// Uses the built-in btoa() for base64url encoding.
globalThis[Symbol.for("WORKFLOW_GET_STREAM_ID")] = function(namespace) {
  var runId = globalThis[Symbol.for("WORKFLOW_CONTEXT")]
    ? globalThis[Symbol.for("WORKFLOW_CONTEXT")].workflowRunId
    : "";
  var streamId = runId.replace("wrun_", "strm_") + "_user";
  if (!namespace) return streamId;
  // base64url: btoa then replace + with -, / with _, strip =
  var b64 = btoa(namespace).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  return streamId + "_" + b64;
};
`;

const COMPLETED = 1;
const FAILED = 2;
const SUSPENDED = 3;

/**
 * Compiled guest helper functions for workflow state and event replay (`processEvents`,
 * `beginTerminalInertBatch`, `endTerminalInertBatch`). Installed into
 * `VM_BOOTSTRAP` (so fresh boots and new baseline/per-run snapshots pay zero
 * parse/compile cost per delivery) and lazily installed on restored snapshots
 * that predate this table. Calling these via `vm.callFunction` eliminates
 * per-event `vm.evalCode` string compilation on the replay hot path.
 *
 * `reflected(cid, lastUlid)`: whether the VM's own state already shows that
 * the entity's terminal event was processed, without a record per entity.
 * `lastUlid` is the last id this VM drew, or null.
 *
 * - Step, wait and attribute ids are drawn from the run's monotonic ULID
 *   sequence by the call that registers their resolver, and only a
 *   terminal event removes that resolver. A drawn id with no resolver has
 *   had its terminal; an undrawn id has had it exactly when it sits in
 *   `__terminalBuffer` (an undrawn id's terminal is always buffered).
 * - A hook id is drawn the same way, but the hook object can register a
 *   new resolver after its disposal, so resolver absence says nothing.
 *   Instead: a drawn user hook keeps its `__hooks` entry until this run's
 *   own disposal is matched (`__releaseDisposedHook`), and a disposal by
 *   another run's takeover sets `forceClaimed` on it. The run's start Hook
 *   id is derived from the run's id, not drawn: it sorts before every id
 *   the VM draws, so "drawn and no state" says nothing about it until the
 *   body has opened it.
 *
 * Everything else (an AbortController's system hook, a hook disposed in
 * the log before this VM reached `dispose()` or created it, an id outside
 * the ULID scheme) is not reflected, and its terminal is recorded in
 * `__unreflectedTerminals` until it is (see endTerminalInertBatch).
 */
const REPLAY_HELPERS_SOURCE = `
globalThis.__replayHelpers = (function() {
  // Captured at install (before any workflow code on a fresh VM), so a
  // workflow that patches JSON.parse cannot change how replay reads values.
  var parse = JSON.parse;
  ${pendingHelpersSource()}
  var reTerminal = /^(step|wait|rate|lock|attr|hook)_([0-9A-HJKMNP-TV-Z]{26})$/;
  function reflected(cid, lastUlid) {
    var m = reTerminal.exec(cid);
    if (!m) return false;
    var drawn = lastUlid !== null && m[2] <= lastUlid;
    if (m[1] === "lock") {
      // A lock call's terminal is its lock_released (or lock_failed): a call
      // holding a slot is not closed, though its own resolver is gone.
      if (globalThis.__locksHeld && globalThis.__locksHeld[cid]) return false;
      if (drawn) {
        return !globalThis.__resolvers[cid] &&
          !globalThis.__resolvers["lock_release:" + cid];
      }
      var buffered = globalThis.__terminalBuffer[cid];
      return !!buffered && !buffered.held;
    }
    if (m[1] !== "hook") {
      return drawn ? !globalThis.__resolvers[cid] : !!globalThis.__terminalBuffer[cid];
    }
    if (!drawn || (globalThis.__abortSignals && globalThis.__abortSignals[cid])) return false;
    var startHook = globalThis.__startHook;
    if (startHook && cid === startHook.hookId && !startHook.bound) return false;
    var state = globalThis.__hooks && globalThis.__hooks[cid];
    return !state || !!state.forceClaimed;
  }
  return {
    projectPending: projectPending,
    state: function() {
      if (globalThis.__workflowDone === true) return ${COMPLETED};
      if (globalThis.__workflowError !== undefined) return ${FAILED};
      if (Object.keys(globalThis.__resolvers).length > 0 ||
          globalThis.__pendingList().some(function(p){ return !p.hasCreatedEvent; })) return ${SUSPENDED};
      return 0;
    },
    errorInfo: function(e) {
      return {message: e.message, stack: e.stack, name: e.name};
    },
    openHooks: function() {
      var list = globalThis.__pendingList();
      var disposed = {};
      list.forEach(function(p){
        if (p.type === "hook_dispose") disposed[p.correlationId] = true;
      });
      return list.filter(function(p){ return p.type === "hook"; }).map(function(p){
        return {
          correlationId: p.correlationId,
          token: String(p.token),
          isSystem: p.isSystem === true,
          disposed: disposed[p.correlationId] === true,
          observed: !!globalThis.__resolvers[p.correlationId]
        };
      });
    },
    isSettled: function() {
      return globalThis.__workflowDone === true || globalThis.__workflowError !== undefined;
    },
    hasResolver: function(cid) {
      return !!globalThis.__resolvers[cid];
    },
    // A step's creation, attempts and outcome all claim one resolver.
    // Only a live resolver can take this path: otherwise marking the op
    // created could release it before an early event is checked.
    claimLiveStep: function(cid, stepName) {
      var op = globalThis.__findPending(cid, "step");
      if (!op || !globalThis.__resolvers[cid]) return false;
      if (stepName !== undefined && op.stepId !== stepName) return false;
      op.hasCreatedEvent = true;
      return true;
    },
    // Check while the op still exists: a terminal can release it as soon
    // as it resolves. A missing op can still be drawn later in this batch.
    claim: function(cid, family, identity, creation) {
      var op = globalThis.__findPending(cid);
      if (!op && family === "hook" && globalThis.__startHook && globalThis.__startHook.hookId === cid) {
        op = { type: "hook", token: globalThis.__startHook.token };
      }
      if (!op) return false;
      if (op.type !== family) return "operation is a " + op.type;
      if (identity !== undefined) {
        if (family === "step" && op.stepId !== identity) return "stepName mismatch";
        if (family === "hook" && op.token !== identity) return "hook token mismatch";
        if (family === "wait") {
          // The recorded wait wins over a duration recomputed on replay.
          if (creation) op.resumeAt = identity;
          else if (op.resumeAt !== identity) return "resumeAt mismatch";
        }
      }
      return true;
    },
    markCreated: function(cid, opType) {
      return globalThis.__markCreated(cid, opType);
    },
    resolveAndMark: function(cid, value) {
      var r = globalThis.__resolvers[cid];
      if (r) {
        delete globalThis.__resolvers[cid];
        r.resolve(value);
      }
      return globalThis.__markCreated(cid);
    },
    resolveJsonAndMark: function(cid, jsonStr) {
      var r = globalThis.__resolvers[cid];
      if (r) {
        delete globalThis.__resolvers[cid];
        r.resolve(parse(jsonStr));
      }
      return globalThis.__markCreated(cid);
    },
    rejectAndMark: function(cid, err) {
      var r = globalThis.__resolvers[cid];
      if (r) {
        delete globalThis.__resolvers[cid];
        r.reject(err);
      }
      return globalThis.__markCreated(cid);
    },
    rejectLegacyErrorAndMark: function(cid, msg, stack) {
      var e = new Error(msg);
      e.name = "FatalError";
      e.fatal = true;
      if (stack) e.stack = stack;
      var r = globalThis.__resolvers[cid];
      if (r) {
        delete globalThis.__resolvers[cid];
        r.reject(e);
      }
      return globalThis.__markCreated(cid);
    },
    bufferValueAndMark: function(cid, kind, value) {
      globalThis.__terminalBuffer[cid] = { kind: kind, value: value, at: globalThis.__deliveryTime?.() };
      return globalThis.__markCreated(cid);
    },
    bufferJsonAndMark: function(cid, jsonStr) {
      globalThis.__terminalBuffer[cid] = { kind: "resolve_value", value: parse(jsonStr), at: globalThis.__deliveryTime?.() };
      return globalThis.__markCreated(cid);
    },
    bufferLegacyErrorAndMark: function(cid, msg, stack) {
      globalThis.__terminalBuffer[cid] = { kind: "reject_error", message: msg, stack: stack, at: globalThis.__deliveryTime?.() };
      return globalThis.__markCreated(cid);
    },
    resolveUndefinedOrBuffer: function(cid, shouldBuffer, timed) {
      var r = globalThis.__resolvers[cid];
      if (r) {
        delete globalThis.__resolvers[cid];
        r.resolve();
        return 1 | (globalThis.__markCreated(cid) ? 2 : 0);
      }
      if (shouldBuffer) {
        globalThis.__terminalBuffer[cid] = { kind: "resolve_undefined", at: timed ? globalThis.__deliveryTime?.() : undefined };
      }
      return globalThis.__markCreated(cid) ? 2 : 0;
    },
    // 1 = abort delivery, 2 = has resolver, 3 = no resolver (buffer).
    // A skipped event returns 4 (already processed) or 5 (duplicate resume
    // attempt), plus 8 when its op was marked created: until then a re-scan
    // must still reach it.
    hookCheckState: function(cid, eventId, resumeId) {
      var buf = globalThis.__hookPayloadBuffer;
      if (eventId && buf.__processedEventIds && buf.__processedEventIds[eventId]) {
        return 4 | (globalThis.__markCreated(cid) ? 8 : 0);
      }
      if (resumeId !== undefined) {
        var seen = (globalThis.__hookSeenResumeIds = globalThis.__hookSeenResumeIds || {});
        if (seen[resumeId] === true) {
          if (eventId) {
            (buf.__processedEventIds = buf.__processedEventIds || {})[eventId] = true;
          }
          return 5 | (globalThis.__markCreated(cid) ? 8 : 0);
        }
        seen[resumeId] = true;
      }
      if (globalThis.__abortSignals && globalThis.__abortSignals[cid]) {
        return 1;
      }
      return globalThis.__resolvers[cid] ? 2 : 3;
    },
    deliverAbort: function(cid, eventId, hasPayload, payload) {
      globalThis.__abortSignals[cid]._setAborted(
        hasPayload && payload && typeof payload === "object" ? payload.reason : undefined
      );
      var p = globalThis.__findPending(cid, "hook");
      if (p) p.abortRequested = false;
      if (eventId) {
        var buf = globalThis.__hookPayloadBuffer;
        (buf.__processedEventIds = buf.__processedEventIds || {})[eventId] = true;
      }
      return globalThis.__markCreated(cid);
    },
    deliverHook: function(cid, eventId, hasResolver, mode, payload, errName, errMsg) {
      var val;
      var err;
      if (mode === 0) {
        val = payload;
      } else if (mode === 1) {
        val = parse(payload);
      } else if (mode === 3) {
        err = new Error(errMsg);
        err.name = errName;
      }
      var buf = globalThis.__hookPayloadBuffer;
      if (hasResolver) {
        var r = globalThis.__resolvers[cid];
        if (r) {
          delete globalThis.__resolvers[cid];
          if (mode === 3) r.reject(err); else r.resolve(val);
        }
        if (eventId) {
          (buf.__processedEventIds = buf.__processedEventIds || {})[eventId] = true;
        }
      } else {
        var value = mode === 3 ? new globalThis.__HydrationFailure(err) : val;
        (buf[cid] = buf[cid] || []).push(globalThis.__deliveryTime
          ? { at: globalThis.__deliveryTime(), value: value } : value);
        if (eventId) {
          (buf.__processedEventIds = buf.__processedEventIds || {})[eventId] = true;
        }
      }
      return globalThis.__markCreated(cid);
    },
    deliverRate: function(cid, type, key, acquireAtIso, createdSlot, shouldBuffer) {
      var op = globalThis.__findPending(cid, "rate");
      if (op && key !== undefined && op.key !== key) {
        globalThis.__rateDivergence(
          type + " for " + cid + " is for rate limit key " + JSON.stringify(key) +
          ", but the current call is for " + JSON.stringify(op.key)
        );
        return 1 | (globalThis.__markCreated(cid, "rate") ? 2 : 0);
      }
      if (type === "rate_created") {
        if (op && acquireAtIso !== undefined) {
          op.resumeAt = acquireAtIso;
          op.createdSlot = createdSlot;
        }
        return globalThis.__markCreated(cid, "rate") ? 2 : 0;
      }
      var settle;
      if (type === "rate_acquired") {
        settle = { kind: "resolve_undefined" };
      } else {
        var ErrCls = globalThis[Symbol.for('@workflow/errors//RateLimitMaxWaitError')];
        var callKey = key !== undefined ? key : (op ? op.key : "");
        var err;
        if (typeof ErrCls === 'function') {
          err = new ErrCls(callKey, acquireAtIso !== undefined ? new Date(acquireAtIso) : undefined);
        } else {
          err = new Error('Rate limit ' + JSON.stringify(callKey) + " has no slot within the call's maxWait");
          err.name = 'RateLimitMaxWaitError';
          err.key = callKey;
          if (acquireAtIso !== undefined) err.wouldAcquireAt = new Date(acquireAtIso);
        }
        settle = { kind: "reject_value", value: err };
      }
      var resolver = globalThis.__resolvers[cid];
      if (resolver) {
        delete globalThis.__resolvers[cid];
        if (settle.kind === "resolve_undefined") resolver.resolve(); else resolver.reject(settle.value);
        return 1 | (globalThis.__markCreated(cid, "rate") ? 2 : 0);
      }
      if (shouldBuffer) {
        settle.at = globalThis.__deliveryTime?.();
        globalThis.__terminalBuffer[cid] = settle;
      }
      return globalThis.__markCreated(cid, "rate") ? 2 : 0;
    },
    // experimental_lock(): settles a lock call on its lock_created,
    // lock_acquired or lock_failed. dataJson is the event's fields as JSON.
    // 1 = settled or diverged (drain), plus 2 when its op was marked created.
    deliverLock: function(cid, type, dataJson, shouldBuffer) {
      var d = parse(dataJson);
      var key = d.key;
      var op = globalThis.__findPending(cid, "lock");
      if (op && key !== null && op.key !== key) {
        globalThis.__rateDivergence(type + " for " + cid + " is for lock key " + JSON.stringify(key) + ", but the current call is for " + JSON.stringify(op.key));
        return 1 | (globalThis.__markCreated(cid, "lock") ? 2 : 0);
      }
      if (type === "lock_created") {
        if (op) {
          if (d.retryAt !== null) op.retryAt = d.retryAt;
          op.createdSlot = d.createdSlot;
        }
        return globalThis.__markCreated(cid, "lock") ? 2 : 0;
      }
      var callKey = key !== null ? key : (op ? op.key : "");
      var settle;
      if (type === "lock_acquired") {
        if (d.fencingToken === null || d.leaseExpiresAt === null) {
          globalThis.__rateDivergence("lock_acquired for " + cid + " carries no fencing token or lease");
          return 1 | (globalThis.__markCreated(cid, "lock") ? 2 : 0);
        }
        settle = { kind: "resolve_value", value: { fencingToken: d.fencingToken, leaseExpiresAt: d.leaseExpiresAt, acquiredSlot: d.acquiredSlot }, held: true };
      } else {
        var reason = d.reason;
        var err;
        if (reason === "waitlist_full") {
          var FullCls = globalThis[Symbol.for('@workflow/errors//LockWaitlistFullError')];
          if (typeof FullCls === 'function') {
            err = new FullCls(callKey);
          } else {
            err = new Error('Lock ' + JSON.stringify(callKey) + ' has too many calls waiting for it already');
            err.name = 'LockWaitlistFullError';
            err.key = callKey;
          }
        } else if (reason === "concurrency_too_high") {
          // The concurrency the call asked for, and the World's maximum.
          var asked = op ? op.concurrency : d.concurrency;
          var most = d.maxConcurrency;
          var HighCls = globalThis[Symbol.for('@workflow/errors//LockConcurrencyTooHighError')];
          if (typeof HighCls === 'function') {
            err = most === null ? new HighCls(callKey, asked) : new HighCls(callKey, asked, most);
          } else {
            err = new Error(most === null
              ? 'Lock ' + JSON.stringify(callKey) + ' asked for concurrency ' + asked + ', which is more than this World accepts'
              : 'Lock ' + JSON.stringify(callKey) + ' asked for concurrency ' + asked + ', but this World accepts at most ' + most);
            err.name = 'LockConcurrencyTooHighError';
            err.key = callKey;
            err.concurrency = asked;
            if (most !== null) err.maxConcurrency = most;
          }
        } else {
          // Every other reason the call ended before it held a slot
          // (expired, reclaimed, released, withdrawn, or one this SDK does
          // not know): the World's own, carried on a LockFailedError (see
          // lockFailedError on the host).
          var FailedCls = globalThis[Symbol.for('@workflow/errors//LockFailedError')];
          if (typeof FailedCls === 'function') {
            err = new FailedCls(callKey, reason);
          } else {
            err = new Error('Lock ' + JSON.stringify(callKey) + ' failed before it was held (' + reason + ')');
            err.name = 'LockFailedError';
            err.key = callKey;
            err.reason = reason;
          }
        }
        settle = { kind: "reject_value", value: err };
      }
      var resolver = globalThis.__resolvers[cid];
      if (resolver) {
        delete globalThis.__resolvers[cid];
        if (settle.held) globalThis.__locksHeld[cid] = true;
        if (settle.kind === "resolve_value") resolver.resolve(settle.value); else resolver.reject(settle.value);
        return 1 | (globalThis.__markCreated(cid, "lock") ? 2 : 0);
      }
      if (shouldBuffer) {
        // No resolver yet, so buffer (see step_completed on the host).
        if (settle.held) globalThis.__locksHeld[cid] = true;
        settle.at = globalThis.__deliveryTime?.();
        globalThis.__terminalBuffer[cid] = settle;
      }
      return globalThis.__markCreated(cid, "lock") ? 2 : 0;
    },
    // The release of a held slot, on its own resolver ("lock_release:<id>").
    // 1 = settled or diverged (drain), plus 2 when its op was marked created.
    deliverLockReleased: function(cid, token, released, leaseExpired) {
      var rkey = "lock_release:" + cid;
      var op = globalThis.__findPending(cid, "lock_release");
      var bits = 0;
      if (op && op.fencingToken !== token) {
        globalThis.__rateDivergence("lock_released for " + cid + " gives back token " + token + ", but the call holds " + op.fencingToken);
        bits = 1;
      } else if (globalThis.__resolvers[cid]) {
        globalThis.__rateDivergence("Unexpected event type for lock call " + cid + ' "lock_released"');
        bits = 1;
      } else {
        var resolver = globalThis.__resolvers[rkey];
        if (resolver) {
          delete globalThis.__resolvers[rkey];
          delete globalThis.__locksHeld[cid];
          resolver.resolve({ released: released, leaseExpired: leaseExpired });
          bits = 1;
        }
      }
      return bits | (globalThis.__markCreated(cid, "lock_release") ? 2 : 0);
    },
    deliverHookConflict: function(cid, token, conflictingRunId, forceRefused) {
      var ErrCls = globalThis[Symbol.for('@workflow/errors//HookConflictError')];
      var err;
      var hookState = globalThis.__hooks && globalThis.__hooks[cid];
      var forced = !!(hookState && hookState.force) && !forceRefused;
      if (forced) {
        var FatalCls = globalThis[Symbol.for('@workflow/errors//FatalError')];
        var forcedMessage = 'createHook({ experimental_force: true }) for token "' + token + '" was answered with a hook_conflict: the configured World does not support force-claiming hook tokens' + (conflictingRunId ? ' (run "' + conflictingRunId + '" holds it)' : '') + '.';
        if (typeof FatalCls === 'function') {
          err = new FatalCls(forcedMessage);
        } else {
          err = new Error(forcedMessage);
          err.name = 'FatalError';
          err.fatal = true;
        }
      } else if (typeof ErrCls === 'function') {
        err = new ErrCls(token, conflictingRunId || undefined);
      } else {
        err = new Error('Hook token "' + token + '" is already in use by another workflow');
        err.name = 'HookConflictError';
        err.token = token;
        if (conflictingRunId) err.conflictingRunId = conflictingRunId;
      }
      var run = null;
      if (conflictingRunId && !forced) {
        var reg = globalThis[Symbol.for('workflow-class-registry')];
        var RunCls = reg && reg.get('class//workflow//Run');
        var des = RunCls && RunCls[Symbol.for('workflow-deserialize')];
        if (typeof des === 'function') {
          run = des.call(RunCls, { runId: conflictingRunId });
        }
      }
      var settled = false;
      var state = globalThis.__hooks && globalThis.__hooks[cid];
      if (state && !state.conflict) {
        state.conflict = { error: err, run: run };
        var gc = state.getConflictResolvers;
        state.getConflictResolvers = [];
        for (var i = 0; i < gc.length; i++) {
          if (run) { gc[i].resolve(run); } else { gc[i].reject(err); }
          settled = true;
        }
      }
      if (globalThis.__resolvers[cid]) {
        globalThis.__resolvers[cid].reject(err);
        delete globalThis.__resolvers[cid];
        settled = true;
      }
      globalThis.__markCreated(cid);
      return settled;
    },
    deliverHookCreated: function(cid, hasRetention, retentionMs) {
      var hook = globalThis.__findPending(cid, "hook");
      if (hook) hook.tokenRetentionUntil = hasRetention ? retentionMs : undefined;
      var state = globalThis.__hooks && globalThis.__hooks[cid];
      var settled = false;
      if (state) {
        state.created = true;
        var gc = state.getConflictResolvers;
        state.getConflictResolvers = [];
        for (var i = 0; i < gc.length; i++) gc[i].resolve(null);
        settled = gc.length > 0;
      }
      var marked = globalThis.__markCreated(cid);
      return (settled ? 1 : 0) | (state && marked ? 2 : 0);
    },
    deliverHookForceClaimed: function(cid, fallbackToken, claimedByRunId, claimedByHookId) {
      var state = globalThis.__hooks && globalThis.__hooks[cid];
      var token = state ? state.token : fallbackToken;
      var ErrCls = globalThis[Symbol.for('@workflow/errors//HookForceClaimedError')];
      var err;
      if (typeof ErrCls === 'function') {
        err = new ErrCls(token, claimedByRunId, claimedByHookId || undefined);
      } else {
        err = new Error('Hook token "' + token + '" was force-claimed by another workflow (run "' + claimedByRunId + '")');
        err.name = 'HookForceClaimedError';
        err.token = token;
        err.claimedByRunId = claimedByRunId;
        if (claimedByHookId) err.claimedByHookId = claimedByHookId;
      }
      var settled = false;
      if (state) {
        state.forceClaimed = err;
        var gc = state.getConflictResolvers;
        state.getConflictResolvers = [];
        for (var i = 0; i < gc.length; i++) { gc[i].resolve(null); settled = true; }
      } else if (
        globalThis.__startHook &&
        globalThis.__startHook.hookId === cid &&
        !globalThis.__startHook.bound
      ) {
        globalThis.__startHookForceClaimed = err;
      }
      if (globalThis.__resolvers[cid]) {
        globalThis.__resolvers[cid].reject(err);
        delete globalThis.__resolvers[cid];
        settled = true;
      }
      globalThis.__markCreated(cid);
      globalThis.__markCreated(cid, "hook_dispose");
      return settled;
    },
    deliverHookDisposedOwn: function(cid) {
      if (globalThis.__markCreated(cid, "hook_dispose")) {
        globalThis.__releaseDisposedHook(cid);
        return true;
      }
      return false;
    },
    beginTerminalInert: function(cidsJson, lastUlid) {
      var cids = parse(cidsJson);
      var record = globalThis.__unreflectedTerminals;
      if (record) for (var k in record) if (reflected(k, lastUlid)) delete record[k];
      var out = [];
      for (var i = 0; i < cids.length; i++) {
        if ((record && record[cids[i]]) || reflected(cids[i], lastUlid)) out.push(cids[i]);
      }
      return out;
    },
    endTerminalInert: function(cidsJson, lastUlid) {
      var cids = parse(cidsJson);
      for (var i = 0; i < cids.length; i++) {
        if (reflected(cids[i], lastUlid)) continue;
        (globalThis.__unreflectedTerminals = globalThis.__unreflectedTerminals || {})[cids[i]] = true;
      }
    }
  };
})();
`;

// Per-run snapshots can cross SDK upgrades. Stamp the whole table so
// independently added helpers cannot accidentally stand in for each other.
const REPLAY_HELPERS_HASH = sha256Hex(REPLAY_HELPERS_SOURCE);
const REPLAY_HELPERS_JS = `${REPLAY_HELPERS_SOURCE}
globalThis.__replayHelpers.sourceHash = "${REPLAY_HELPERS_HASH}";`;

const debugTextDecoder = new TextDecoder();

// ---- Runtime ----

/** Memory limit of every workflow VM (`JS_SetMemoryLimit`). */
const QUICKJS_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/**
 * Phase 1: static (run-independent) VM initialization.
 *
 * Creates a QuickJS VM and loads everything that does not depend on a
 * specific workflow run: the workflow-primitive bootstrap (useStep /
 * sleep / createHook / Response-Request polyfills). Serialization is
 * host-side (quickjs-serde.ts) and captures its intrinsics from the VM
 * right after this returns.
 *
 * `getNowMs` backs the VM's WASI clock (`Date.now()` / `new Date()`
 * inside the VM). The callback itself is static: the per-run state it
 * reads lives on the host and is advanced as events are consumed,
 * matching the node:vm engine's deterministic replay clock.
 *
 * This phase is the future boundary for VM-memory snapshotting: a
 * build-time snapshot can capture the VM right after this function and
 * new runs can restore from it instead of paying VM creation + eval cost
 * (`QuickJS.restore` accepts the same wasi override).
 */
/**
 * Loosely-typed accessor for the `WebAssembly` global. The package
 * tsconfig's `lib: ["es2022"]` does not include the DOM lib where the
 * `WebAssembly` namespace types live; the runtime global is available on
 * every WASM-capable platform this engine targets.
 */
const WebAssemblyGlobal = (globalThis as any).WebAssembly as {
  compile(bytes: Uint8Array): Promise<object>;
};

type CompiledExtension = Omit<ExtensionDescriptor, 'wasm'> & {
  wasm: ExtensionDescriptor['wasm'];
};

/**
 * Process-wide cache of the compiled `WebAssembly.Module`s for the main
 * QuickJS runtime and its native extensions. `WebAssembly.compile` of the
 * ~600 KB runtime binary is the most expensive part of VM creation and is
 * pure (no per-VM state: instantiation binds the per-VM memory), so it
 * only needs to happen once per process. The promise is cached (not the
 * result) so concurrent first invocations share a single compilation.
 */
// On `globalThis` (see `globalSingleton`): the comment above says once per
// process, and module scope would make it once per bundler layer, recompiling
// the ~600 KB runtime binary for each.
const quickjsAssets = globalSingleton(
  `@workflow/core//quickjsCompiledAssets@${quickjsWasiVersion}`,
  1,
  () => ({
    promise: undefined as
      | Promise<{
          wasm: object;
          extensions: CompiledExtension[];
        }>
      | undefined,
  })
);

/** Test-only: simulate a cold worker on the next delivery. */
export function __clearCompiledQuickJSAssetsForTests(): void {
  quickjsAssets.promise = undefined;
}

async function loadEngineFiles(loadAsset?: WorkflowAssetLoader) {
  if (!loadAsset) return readQuickJSAssets();
  try {
    return await readQuickJSAssets(loadAsset);
  } catch (routeError) {
    // Self-hosted deployments may still have the runtime's own dependency.
    // Verify the entire set against the same digests, never mix sources.
    try {
      const files = await readQuickJSAssets();
      runtimeLogger.warn(
        'QuickJS route assets unavailable; using verified files from installed quickjs-wasi',
        { routeError }
      );
      return files;
    } catch (installedError) {
      throw new AggregateError(
        [routeError, installedError],
        `Could not load QuickJS from the flow route (${String(routeError)}) or installed quickjs-wasi (${String(installedError)})`
      );
    }
  }
}

function getCompiledAssets(loadAsset?: WorkflowAssetLoader) {
  if (!quickjsAssets.promise) {
    const precompiled = getPrecompiledQuickJSModules();
    if (precompiled) {
      // The host compiled the modules at deploy time (runtimes that forbid
      // compiling WebAssembly from bytes). See `quickjs-precompiled.ts`.
      quickjsAssets.promise = Promise.resolve({
        wasm: precompiled.quickjs,
        extensions: quickjsExtensions.map((ext) => {
          const wasm = precompiled.extensions[ext.name];
          if (!wasm) {
            throw new Error(
              `setPrecompiledQuickJSModules() is missing the "${ext.name}" QuickJS extension`
            );
          }
          return { ...ext, wasm: wasm as ExtensionDescriptor['wasm'] };
        }),
      });
      return quickjsAssets.promise;
    }
    quickjsAssets.promise = (async () => {
      const binaries = await loadEngineFiles(loadAsset);
      const [wasm, ...extensionModules] = await Promise.all([
        WebAssemblyGlobal.compile(binaries['quickjs.wasm']),
        ...quickjsExtensions.map((ext) =>
          WebAssemblyGlobal.compile(binaries[`${ext.name}.so`])
        ),
      ]);
      return {
        wasm,
        extensions: quickjsExtensions.map((ext, i) => ({
          ...ext,
          wasm: extensionModules[i] as ExtensionDescriptor['wasm'],
        })),
      };
    })().catch((error) => {
      // Only host-side file loading and compilation are retryable here.
      // A VM failure while evaluating a workflow still belongs to the run.
      quickjsAssets.promise = undefined;
      throw new QuickJSAssetError(error);
    });
  }
  return quickjsAssets.promise;
}

/**
 * WASI clock override reading the given accessor — shared between fresh
 * boots (initWorkflowVM), baseline-snapshot restores, and per-run
 * VM-memory snapshot restores (restoreWorkflowVM), so the paths cannot
 * drift on rounding/encoding.
 *
 * Deterministic replay clock: Date.now() / new Date() inside the VM
 * read the host-controlled clock instead of wall time. Replay
 * re-executes the workflow from the top (or resumes a restored heap)
 * against the event log, so the clock must be derived from the log —
 * not real time — for the workflow to observe stable timestamps across
 * invocations.
 */
function makeDeterministicClockWasi(getNowMs: () => number): WasiOptions {
  return (memory) => ({
    clock_time_get(_clockId: number, _precision: bigint, resultPtr: number) {
      const timeNs = BigInt(Math.round(getNowMs())) * 1_000_000n;
      new DataView(memory.buffer).setBigUint64(resultPtr, timeNs, true);
      return 0;
    },
  });
}

/**
 * Guest functions, by source, that a VM's memory image already holds compiled
 * (as `exportHandle` tokens). Only compact realms have them.
 */
// per-copy-ok: keyed on the VM instance, which one copy creates and drives.
const compiledGuestFunctions = new WeakMap<
  QuickJS,
  ReadonlyMap<string, number>
>();

/**
 * Call a guest function given as a parenthesized function expression. The
 * host runs a few of these on every delivery, so a compact realm keeps them
 * compiled. Elsewhere the source is evaluated per call.
 */
function callGuest(
  vm: QuickJS,
  source: string,
  ...args: (string | null | string[])[]
): JSValueHandle {
  const token = compiledGuestFunctions.get(vm)?.get(source);
  if (token === undefined) {
    return vm.evalCode(
      `${source}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`
    );
  }
  using fn = vm.importHandle(token);
  const handles = args.map((arg) => vm.hostToHandle(arg));
  try {
    return vm.callFunction(fn, vm.undefined, ...handles);
  } finally {
    // The VM owns its null handle.
    for (const handle of handles) if (handle !== vm.null) handle.dispose();
  }
}

const IS_SUSPENDED = `(function(){
  return Object.keys(globalThis.__resolvers).length > 0 ||
    globalThis.__pendingList().some(function(p){return!p.hasCreatedEvent;});
})`;

const OPEN_HOOKS = `(function(){
        var list = globalThis.__pendingList();
        var disposed = {};
        list.forEach(function(p){
          if (p.type === "hook_dispose") disposed[p.correlationId] = true;
        });
        return list.filter(function(p){ return p.type === "hook"; }).map(function(p){
          return {
            correlationId: p.correlationId,
            token: String(p.token),
            isSystem: p.isSystem === true,
            disposed: disposed[p.correlationId] === true,
            observed: !!globalThis.__resolvers[p.correlationId]
          };
        });
      })`;

function compactVMOptions(
  engine: CompactQuickJSEngine,
  getNowMs: () => number,
  interruptBudget: InterruptBudget
) {
  return {
    wasm: engine.modules.quickjs as never,
    memoryLimit: 256 * 1024 * 1024,
    interruptHandler: createInterruptHandler(interruptBudget),
    extensions: quickjsExtensions.map((ext) => {
      const wasm = engine.modules.extensions[ext.name];
      if (!wasm)
        throw new Error(`Missing compact QuickJS extension ${ext.name}`);
      return { ...ext, wasm: wasm as ExtensionDescriptor['wasm'] };
    }),
    wasi: makeDeterministicClockWasi(getNowMs),
  };
}

async function initCompactWorkflowVM(
  engine: CompactQuickJSEngine,
  getNowMs: () => number,
  interruptBudget: InterruptBudget
) {
  const options = compactVMOptions(engine, getNowMs, interruptBudget);
  const vm = await QuickJS.create({
    ...options,
    // Omit quickjs-ng's static-timeOrigin `performance` so VM_BOOTSTRAP +
    // HOST_BINDINGS.__performanceTimeOrigin install a per-run `performance`
    // whose origin tracks each run's event clock across shared realm images.
    intrinsics: Intrinsics.ALL & ~Intrinsics.PERFORMANCE,
    wasi: ((memory) => ({
      ...options.wasi(memory),
      // libc draws a few bytes when it starts. Guest code cannot reach them,
      // and an image made at build time must not depend on them.
      random_get(bufPtr: number, bufLen: number) {
        new Uint8Array(memory.buffer, bufPtr, bufLen).fill(0x42);
        return 0;
      },
    })) satisfies WasiOptions,
  });
  try {
    const checkpoint = prepareCompactCheckpoint(vm);
    vm.evalCode(VM_BOOTSTRAP, 'bootstrap.js').dispose();
    return { vm, checkpoint };
  } catch (error) {
    vm.dispose();
    throw error;
  }
}

/** A memory image of a compact VM, taken before any state of a run. */
interface CompactRealmImage {
  guestFunctions: ReadonlyMap<string, number>;
  handles: CompactRealmHandles;
  serdeRootPtr: number;
  snapshot: Snapshot;
  /**
   * How far the workflow bundle got in this image. `none` also covers a bundle
   * that does not compile: the caller evaluates the source and reports the
   * error.
   */
  bundle: 'none' | 'compiled' | 'evaluated';
}

/** The images of one workflow bundle. */
interface CompactBundleImages {
  /**
   * The bundle compiled and not run. Checkpoint restores start here: the
   * checkpoint carries the state and refers to this code. So does a run whose
   * bundle cannot be shared once evaluated.
   */
  compiled: Promise<CompactRealmImage>;
  /**
   * The bundle run to the end of its module scope, where new runs and full
   * replays start. Undefined when module scope depends on the run. Module
   * scope can read the environment, so the image belongs to one environment.
   */
  evaluated?: {
    environment: string;
    image: Promise<CompactRealmImage | undefined>;
  };
}

interface CompactEngineImages {
  /** Built when a bundle has to be compiled in this process. */
  realm?: Promise<CompactRealmImage>;
  byBundle: Map<string, CompactBundleImages>;
}

// per-copy-ok: keyed on the engine object the caller loaded, which this copy
// was handed. Another copy that loads its own engine needs its own images.
const compactImages = new WeakMap<CompactQuickJSEngine, CompactEngineImages>();

/** Test-only: whether runs of a bundle start from its evaluated image. */
export async function __peekCompactBundleForTests(
  engine: CompactQuickJSEngine,
  workflowCode: string
): Promise<CompactRealmImage['bundle'] | undefined> {
  const images = compactImages.get(engine)?.byBundle.get(workflowCode);
  if (!images) return undefined;
  return ((await images.evaluated?.image) ?? (await images.compiled)).bundle;
}

type InstallHostCallback = (
  vm: QuickJS,
  fnHandle: ReturnType<QuickJS['newFunction']>
) => void;

function installGlobal(name: string): InstallHostCallback {
  return (vm, fnHandle) => vm.setProp(vm.global, name, fnHandle);
}

/**
 * The guest binding of every host callback, in installation order. They read
 * no state of a run, so an image can hold them. The functions behind them
 * belong to a run (see `hostCallbacks` in `startQuickJSWorkflow`).
 */
const HOST_BINDINGS = {
  random: (vm, fnHandle) => {
    using math = vm.global.getProp('Math');
    math.setProp('random', fnHandle);
  },
  __generateNanoid: installGlobal('__generateNanoid'),
  __generateUlid: installGlobal('__generateUlid'),
  __validateAttributeWrite: installGlobal('__validateAttributeWrite'),
  __resolveRateLimitCall: installGlobal('__resolveRateLimitCall'),
  /** Compact only. The stock engine has its own `performance`. */
  __performanceTimeOrigin: (vm, fnHandle) => {
    using install = vm.global.getProp('__installPerformance');
    vm.callFunction(install, vm.undefined, fnHandle).dispose();
  },
} satisfies Record<string, InstallHostCallback>;

interface HostCallback {
  name: keyof typeof HOST_BINDINGS;
  fn: (vm: QuickJS) => Parameters<QuickJS['newFunction']>[1];
}

function installHostCallbacks(vm: QuickJS, callbacks: HostCallback[]): void {
  for (const { name, fn } of callbacks) {
    using fnHandle = vm.newFunction(name, fn(vm));
    HOST_BINDINGS[name](vm, fnHandle);
  }
}

/** Guest functions every compact realm keeps compiled (see `callGuest`). */
const compactGuestFunctions = (): string[] => [];

/** Compile the bundle where checkpoints can refer to it. */
function compileCompactBundle(vm: QuickJS, workflowCode: string): void {
  // The images are shared by every workflow in the bundle. See
  // BASELINE_BUNDLE_FILENAME.
  (vm as ContinuationVM).loadContinuationCode(
    workflowCode,
    BASELINE_BUNDLE_FILENAME
  );
}

function loadCompactBundle(
  vm: QuickJS,
  workflowCode: string
): 'none' | 'compiled' {
  try {
    compileCompactBundle(vm, workflowCode);
    return 'compiled';
  } catch (error) {
    if (!(error instanceof JSException)) throw error;
    return 'none';
  }
}

/** The environment as `installProcessEnv` would show it to the workflow. */
function environmentKey(env: Record<string, string | undefined>): string {
  return JSON.stringify(Object.entries(env));
}

/**
 * Clone an image into a VM of its own. The caller owns the VM and binds the
 * host callbacks, which live outside the image.
 */
async function cloneCompactImage(
  engine: CompactQuickJSEngine,
  image: CompactRealmImage,
  getNowMs: () => number,
  interruptBudget: InterruptBudget,
  bindCallbacks: (vm: QuickJS) => void
): Promise<QuickJS> {
  const vm = await QuickJS.restore(
    image.snapshot,
    compactVMOptions(engine, getNowMs, interruptBudget)
  );
  try {
    bindCallbacks(vm);
    compiledGuestFunctions.set(vm, image.guestFunctions);
    return vm;
  } catch (error) {
    vm.dispose();
    throw error;
  }
}

/** The bootstrap, host callbacks, serde captures and checkpoint baseline. */
async function buildCompactRealm(
  engine: CompactQuickJSEngine
): Promise<CompactRealmImage> {
  const { vm, checkpoint } = await initCompactWorkflowVM(engine, () => 0, {
    start: Date.now(),
  });
  try {
    using serdeRoot = captureSerdeRoot(vm);
    for (const [name, install] of Object.entries(HOST_BINDINGS)) {
      using handle = vm.newFunction(name, () => {
        throw new Error('Compact realm callback has not been bound');
      });
      install(vm, handle);
    }
    checkpoint.seal();
    const guestFunctions = new Map<string, number>();
    for (const source of compactGuestFunctions()) {
      guestFunctions.set(source, vm.exportHandle(vm.evalCode(source)));
    }
    return {
      guestFunctions,
      handles: checkpoint.exportBaseline(),
      serdeRootPtr: exportSerdeRoot(vm, serdeRoot),
      snapshot: vm.snapshot(),
      bundle: 'none',
    };
  } finally {
    vm.dispose();
  }
}

async function buildCompiledBundle(
  engine: CompactQuickJSEngine,
  realm: CompactRealmImage,
  workflowCode: string
): Promise<CompactRealmImage> {
  const vm = await cloneCompactImage(
    engine,
    realm,
    () => 0,
    { start: Date.now() },
    () => {}
  );
  try {
    if (loadCompactBundle(vm, workflowCode) === 'none') return realm;
    return { ...realm, snapshot: vm.snapshot(), bundle: 'compiled' };
  } finally {
    vm.dispose();
  }
}

/** Everything an image's memory and tokens depend on. */
function compactImageOrigin(
  engine: CompactQuickJSEngine,
  workflowCode: string
): CompactImageOrigin {
  return {
    runtimeSources: [
      engine.version,
      VM_BOOTSTRAP,
      GLOBAL_CHECKPOINT,
      CAPTURE_ROOT,
      ...compactGuestFunctions(),
      ...Object.keys(HOST_BINDINGS),
      BASELINE_BUNDLE_FILENAME,
    ],
    workflowCode,
  };
}

/**
 * The compiled image of a bundle, encoded for a build to ship with it (see
 * quickjs-compact-image.ts). It holds no state of the building process.
 * Throws if the bundle does not compile.
 */
export async function createCompactImage(
  engine: CompactQuickJSEngine,
  workflowCode: string
): Promise<string> {
  const realm = await buildCompactRealm(engine);
  const vm = await cloneCompactImage(
    engine,
    realm,
    () => 0,
    { start: Date.now() },
    () => {}
  );
  try {
    compileCompactBundle(vm, workflowCode);
    return await encodeCompactImage(
      compactImageOrigin(engine, workflowCode),
      {
        handles: realm.handles,
        serdeRootPtr: realm.serdeRootPtr,
        guestFunctions: [...realm.guestFunctions.values()],
      },
      vm.snapshot()
    );
  } finally {
    vm.dispose();
  }
}

/** The compiled image from the build if it fits, and otherwise made here. */
async function openCompiledBundle(
  engine: CompactQuickJSEngine,
  images: CompactEngineImages,
  workflowCode: string
): Promise<CompactRealmImage> {
  const built = getCompactWorkflowImage(workflowCode);
  if (built !== undefined) {
    try {
      const { state, snapshot } = await decodeCompactImage(
        compactImageOrigin(engine, workflowCode),
        built
      );
      return {
        guestFunctions: new Map(
          compactGuestFunctions().map((source, i) => [
            source,
            state.guestFunctions[i],
          ])
        ),
        handles: state.handles,
        serdeRootPtr: state.serdeRootPtr,
        snapshot,
        bundle: 'compiled',
      };
    } catch (error) {
      runtimeLogger.warn(
        'QuickJS compact image from the build cannot be used; compiling the workflow bundle in this process',
        { message: (error as Error)?.message }
      );
    }
  }
  images.realm ??= buildCompactRealm(engine);
  return buildCompiledBundle(engine, await images.realm, workflowCode);
}

/**
 * Run module scope once for every run. That is only sound when it consumed
 * nothing a run provides. See the baseline snapshot section below, which
 * applies the same rule to the stock engine.
 */
async function buildEvaluatedBundle(
  engine: CompactQuickJSEngine,
  compiled: CompactRealmImage,
  env: Record<string, string | undefined>,
  workflowId: string
): Promise<CompactRealmImage | undefined> {
  if (compiled.bundle !== 'compiled') return undefined;
  const buildStart = Date.now();
  const used = new Set<string>();
  const vm = await cloneCompactImage(
    engine,
    compiled,
    () => {
      used.add('clock');
      return buildStart;
    },
    { start: buildStart },
    (clone) => {
      for (const name of Object.keys(HOST_BINDINGS)) {
        clone.registerHostCallback(name, () => {
          used.add(name);
          throw new Error(`${name} is not available outside a run`);
        });
      }
    }
  );
  try {
    const serde = createQuickJSSerde(
      vm,
      adoptSerdeRoot(vm, compiled.serdeRootPtr)
    );
    serde.installProcessEnv(env);
    serde.dispose();
    used.clear();
    try {
      (vm as ContinuationVM).runContinuationCode().dispose();
    } catch (error) {
      if (!(error instanceof JSException)) throw error;
      used.add('exception');
    }
    if (used.size > 0) {
      runtimeLogger.info(
        'QuickJS bundle image disabled: module scope depends on the run, so every run will evaluate the bundle',
        { workflowId, used: [...used] }
      );
      return undefined;
    }
    return { ...compiled, snapshot: vm.snapshot(), bundle: 'evaluated' };
  } finally {
    vm.dispose();
  }
}

interface CompactRealmOptions {
  engine: CompactQuickJSEngine;
  getNowMs: () => number;
  interruptBudget: InterruptBudget;
  hostCallbacks: HostCallback[];
  workflowCode: string;
  workflowId: string;
  /** Start after module scope in this environment, if the bundle allows it. */
  evaluatedIn?: Record<string, string | undefined>;
}

/** The furthest image a run can start from, building what is missing. */
async function getCompactImage({
  engine,
  workflowCode,
  workflowId,
  evaluatedIn,
}: CompactRealmOptions): Promise<CompactRealmImage> {
  let images = compactImages.get(engine);
  if (!images) {
    images = { byBundle: new Map() };
    compactImages.set(engine, images);
  }
  let bundle = images.byBundle.get(workflowCode);
  if (!bundle) {
    const oldest = images.byBundle.keys().next().value;
    if (
      oldest !== undefined &&
      images.byBundle.size >= BASELINE_CACHE_MAX_ENTRIES
    ) {
      images.byBundle.delete(oldest);
    }
    bundle = { compiled: openCompiledBundle(engine, images, workflowCode) };
    images.byBundle.set(workflowCode, bundle);
  }
  if (evaluatedIn) {
    const environment = environmentKey(evaluatedIn);
    if (bundle.evaluated?.environment !== environment) {
      bundle.evaluated = {
        environment,
        image: bundle.compiled.then((compiled) =>
          buildEvaluatedBundle(engine, compiled, evaluatedIn, workflowId)
        ),
      };
    }
    const evaluated = await bundle.evaluated.image;
    if (evaluated) return evaluated;
  }
  return bundle.compiled;
}

/**
 * A compact VM ready for a run: the bootstrap, this run's host callbacks and
 * clock, the serde captures, the sealed checkpoint baseline, and the workflow
 * bundle as far as `bundle` says. Every run and every checkpoint restore
 * starts from one.
 *
 * The images are built on first use in a process. Each call clones one.
 */
async function openCompactRealm(options: CompactRealmOptions) {
  const { engine, getNowMs, interruptBudget, hostCallbacks } = options;
  try {
    const image = await getCompactImage(options);
    const vm = await cloneCompactImage(
      engine,
      image,
      getNowMs,
      interruptBudget,
      (clone) => {
        for (const callback of hostCallbacks) {
          clone.registerHostCallback(callback.name, callback.fn(clone));
        }
      }
    );
    try {
      return {
        vm,
        checkpoint: prepareCompactCheckpoint(vm, image.handles),
        serdeRoot: adoptSerdeRoot(vm, image.serdeRootPtr),
        bundle: image.bundle,
      };
    } catch (error) {
      vm.dispose();
      throw error;
    }
  } catch (error) {
    // Building or cloning failed, which says nothing about the workflow: an
    // error in the bundle is an image without it. Let a later call retry.
    compactImages.delete(engine);
    runtimeLogger.warn('QuickJS compact realm hydrate failed; booting fresh', {
      error,
    });
  }

  const { vm, checkpoint } = await initCompactWorkflowVM(
    engine,
    getNowMs,
    interruptBudget
  );
  try {
    const serdeRoot = captureSerdeRoot(vm);
    installHostCallbacks(vm, hostCallbacks);
    checkpoint.seal();
    const bundle = loadCompactBundle(vm, options.workflowCode);
    return { vm, checkpoint, serdeRoot, bundle };
  } catch (error) {
    vm.dispose();
    throw error;
  }
}

async function initWorkflowVM(
  getNowMs: () => number,
  interruptBudget: InterruptBudget
): Promise<QuickJS> {
  const assets = await getCompiledAssets();
  const vm = await QuickJS.create({
    wasm: assets.wasm as never,
    memoryLimit: QUICKJS_MEMORY_LIMIT_BYTES,
    interruptHandler: createInterruptHandler(interruptBudget),
    extensions: assets.extensions,
    wasi: makeDeterministicClockWasi(getNowMs),
  });

  // Bootstrap workflow primitives
  vm.evalCode(VM_BOOTSTRAP, 'bootstrap.js').dispose();
  vm.evalCode(REPLAY_HELPERS_JS, 'replay-helpers.js').dispose();

  return vm;
}

// ---- Baseline snapshot (startup optimization) --------------------------
//
// Evaluating the workflow bundle dominates VM startup (~74ms of a ~77ms
// boot for a 1.3MB bundle), and full event replay pays it on EVERY
// invocation. The bundle is identical across all runs of a deployment, so
// the engine hydrates one VM per function instance (bootstrap + bundle
// eval), snapshots its memory, and starts every invocation by restoring
// the snapshot (~3ms) instead of re-evaluating.
//
// Determinism: replay requires module-scope user code to observe the
// run-seeded PRNG and the run's deterministic clock. A restored heap
// carries whatever module scope computed at HYDRATE time, so the
// optimization is only sound when module scope consumed neither
// randomness, time, nor the host's timezone (local-date operations such
// as `new Date(2024, 0, 1)` or `getHours()` read it without reading the
// clock, and a prebuilt baseline would bake the build machine's offset).
// All three are detected during hydrate (the placeholder host fns count
// draws, the hydrate clock counts reads, the hydrate timezone hook counts
// lookups) and a bundle that used any of them is marked ineligible: every
// invocation falls back to fresh evaluation, preserving exact
// node:vm-parity semantics. When the
// gate passes, restore is byte-equivalent to fresh eval (verified by the
// parity tests): the per-run host fns are re-registered by name on the
// restored VM (quickjs-wasi restore semantics) before the workflow body
// runs, so the seeded draw sequence (and every correlationId) is
// identical.
//
// The cache is per function instance and keyed on the bundle string
// (reference-stable: the generated flow route holds it in a module-level
// const). Capped at a few entries so tests with many distinct bundles
// don't accumulate 16MB snapshots.
//
// Reproducibility: the hydrate runs against a constant clock and constant
// entropy, so the heap is a pure function of the engine fingerprint
// (quickjsBaselineEngineId) and the bundle. Two consequences:
// - The build can produce it ahead of time (createPrebuiltQuickJSBaseline)
//   and ship it with the deployment, sparing each instance the hydrate.
// - Every instance of a deployment derives the same bytes, so the baseline
//   doubles as the zstd dictionary for per-run snapshots
//   (getQuickJSBaselineDictionary): a run's heap mostly repeats it.

/**
 * Eval filename used when hydrating the baseline VM. The baseline is
 * shared by EVERY workflow in the bundle, so the filename baked into
 * its compiled code (and therefore into snapshot-path stack frames)
 * must be workflow-independent: hydrating under the first caller's
 * workflowId would break `remapErrorStack`'s filename matching for
 * every other workflow in the bundle. Remap call sites match this
 * constant IN ADDITION to the run's module specifier (which covers
 * fresh-path frames).
 */
export const BASELINE_BUNDLE_FILENAME = 'workflow-bundle.js';

type BaselineEntry =
  | {
      state: 'ready';
      /** The snapshot's memory is a read-only view into these serialized bytes. */
      bytes: Uint8Array;
      snapshot: Snapshot;
      /**
       * Raw box pointer of the serde capture root created BEFORE the
       * bundle evaluated (see captureSerdeRoot). The box lives in the
       * snapshot's memory image at this offset; every restored VM
       * re-adopts it so serde initialization executes no guest code
       * after user code has run: capture-before-user-code semantics,
       * identical to the fresh path.
       */
      serdeRootPtr: number;
      /** Supplied by the build or computed on first use as a dictionary. */
      digest?: string;
    }
  | {
      state: 'ineligible';
      reason: string;
      /** What module scope threw, when that is the reason. */
      error?: { name?: string; message: string; stack?: string };
    };

// On `globalThis` (see `globalSingleton`): a snapshot is expensive to build and
// is keyed by bundle, so per-copy caches would build the same baseline once per
// bundler layer while each enforcing its own bound.
const baselines = globalSingleton(
  `@workflow/core//quickjsBaselines@${quickjsWasiVersion}`,
  4,
  () => ({
    byKey: new Map<string, Promise<BaselineEntry>>(),
    /** Prebuilt baselines shipped with the deployment, by code digest. */
    prebuilt: new Map<
      string,
      { header: PrebuiltQuickJSBaseline; loadAsset?: WorkflowAssetLoader }
    >(),
  })
);
const BASELINE_CACHE_MAX_ENTRIES = 4;
const PREBUILT_BASELINE_MAX_ENTRIES = 4;

/** Test-only: reset the baseline cache between test cases. */
export function __clearBaselineSnapshotCacheForTests(): void {
  baselines.byKey.clear();
  baselines.prebuilt.clear();
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Identity of everything other than the bundle that shapes a baseline heap:
 * the engine build, this package's version, and the bootstrap source (which
 * changes between versions during development). A prebuilt baseline is only
 * used when it matches, since restoring a heap built by different code would
 * run that code instead.
 */
export function quickjsBaselineEngineId(): string {
  // Joined, not a template with `\0` separators: a bundler that inlines the
  // version constants would turn `\0` followed by a digit into an octal
  // escape, which is a syntax error in a template literal.
  return sha256Hex(
    [quickjsWasiVersion, coreVersion, VM_BOOTSTRAP, REPLAY_HELPERS_JS].join(
      '\n'
    )
  ).slice(0, 32);
}

/**
 * File name of the prebuilt baseline heap among the flow route's assets
 * (see {@link WorkflowAssetLoader}): the serialized heap, zstd-compressed.
 */
export const QUICKJS_BASELINE_ASSET = 'quickjs-baseline.bin';

/**
 * Reads a file the workflow builder shipped with the flow route, by name.
 * Each framework integration ships the files and supplies the loader that
 * finds them in its deployment output (see `workflowEntrypoint`'s
 * `loadAsset` option).
 */
export type WorkflowAssetLoader = (name: string) => Promise<Uint8Array>;

/**
 * The header of a baseline heap built ahead of time by the workflow
 * builder. It is emitted inline in the generated flow route, so a mismatch
 * (different engine, different code) never costs a file read; the heap
 * itself is the {@link QUICKJS_BASELINE_ASSET} file. Plain JSON.
 */
export type PrebuiltQuickJSBaseline = {
  /** Format of this object. */
  v: 2;
  /** {@link quickjsBaselineEngineId} of the code that built it. */
  engineId: string;
  /** SHA-256 of the workflow code it was built from, source map stripped. */
  codeDigest: string;
} & (
  | {
      ineligible: string;
      serdeRootPtr?: never;
      digest?: never;
      assetDigest?: never;
    }
  | {
      ineligible?: never;
      serdeRootPtr: number;
      /** SHA-256 of the serialized heap used as a dictionary. */
      digest: string;
      /** SHA-256 of the compressed file, checked before decompression. */
      assetDigest: string;
    }
);

/**
 * What {@link createPrebuiltQuickJSBaseline} produces: the header for the
 * route, and the asset file to ship next to it.
 */
export interface PrebuiltQuickJSBaselineBuild {
  header: PrebuiltQuickJSBaseline;
  /** Contents of {@link QUICKJS_BASELINE_ASSET}; absent when ineligible. */
  asset?: Uint8Array;
  /**
   * The error the bundle's module scope threw in the QuickJS VM, when that
   * is why it is ineligible. QuickJS runs of this bundle would fail with it.
   */
  error?: { name?: string; message: string; stack?: string };
}

/**
 * Make a prebuilt baseline available to this process. Matched against a
 * bundle by code digest the first time that bundle needs a baseline; a
 * baseline built by different engine code is ignored, and one whose asset
 * cannot be read falls back to building it in memory.
 */
export function registerPrebuiltQuickJSBaseline(
  header: PrebuiltQuickJSBaseline | undefined,
  loadAsset?: WorkflowAssetLoader
): void {
  if (!header || header.v !== 2) return;
  if (baselines.prebuilt.has(header.codeDigest)) return;
  if (baselines.prebuilt.size >= PREBUILT_BASELINE_MAX_ENTRIES) {
    const oldest = baselines.prebuilt.keys().next().value;
    if (oldest !== undefined) baselines.prebuilt.delete(oldest);
  }
  baselines.prebuilt.set(header.codeDigest, { header, loadAsset });
}

/**
 * quickjs-wasi extracts linear memory with slice(). Give it a Buffer view
 * so that slice shares the serialized bytes rather than copying a full
 * heap. QuickJS.restore copies the view into the VM's own linear memory.
 */
function snapshotFromBytes(bytes: Uint8Array): Snapshot {
  return QuickJS.deserializeSnapshot(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  );
}

function getNodeZlib(): typeof import('node:zlib') | undefined {
  return (
    globalThis as {
      process?: {
        getBuiltinModule?: (id: string) => typeof import('node:zlib');
      };
    }
  ).process?.getBuiltinModule?.('node:zlib');
}

/** Load a prebuilt baseline, or undefined when it can't be used here. */
async function loadPrebuiltBaseline(prebuilt: {
  header: PrebuiltQuickJSBaseline;
  loadAsset?: WorkflowAssetLoader;
}): Promise<BaselineEntry | undefined> {
  const { header, loadAsset } = prebuilt;
  if (header.engineId !== quickjsBaselineEngineId()) {
    runtimeLogger.debug(
      'QuickJS prebuilt baseline was built by a different engine; hydrating instead',
      { prebuiltEngineId: header.engineId }
    );
    return undefined;
  }
  if (header.ineligible !== undefined) {
    return { state: 'ineligible', reason: header.ineligible };
  }
  if (
    !loadAsset ||
    header.digest === undefined ||
    header.serdeRootPtr === undefined
  ) {
    return undefined;
  }
  const zlib = getNodeZlib();
  if (typeof zlib?.zstdDecompressSync !== 'function') return undefined;
  const loadStart = Date.now();
  const compressed = await loadAsset(QUICKJS_BASELINE_ASSET);
  if (sha256Hex(compressed) !== header.assetDigest) {
    runtimeLogger.warn(
      'QuickJS prebuilt baseline is corrupt (digest mismatch); hydrating instead'
    );
    return undefined;
  }
  const bytes = zlib.zstdDecompressSync(compressed, {
    maxOutputLength: QUICKJS_MEMORY_LIMIT_BYTES * 2,
  });
  runtimeLogger.debug('QuickJS prebuilt baseline loaded', {
    loadMs: Date.now() - loadStart,
    storedBytes: compressed.byteLength,
    heapBytes: bytes.byteLength,
  });
  return {
    state: 'ready',
    bytes,
    snapshot: snapshotFromBytes(bytes),
    serdeRootPtr: header.serdeRootPtr,
    digest: header.digest,
  };
}

/**
 * Build the prebuilt baseline for a workflow bundle. Called by the workflow
 * builder at build time; produces the same heap an instance would hydrate
 * (see prepareBaselineSnapshot). Returns undefined where the build runtime
 * lacks zstd.
 */
export async function createPrebuiltQuickJSBaseline(
  workflowCode: string
): Promise<PrebuiltQuickJSBaselineBuild | undefined> {
  const zlib = getNodeZlib();
  if (typeof zlib?.zstdCompressSync !== 'function') return undefined;
  const code = stripInlineSourceMap(workflowCode);
  const header = {
    v: 2 as const,
    engineId: quickjsBaselineEngineId(),
    codeDigest: sha256Hex(code),
  };
  const entry = await prepareBaselineSnapshot(code, 'build');
  if (entry.state === 'ineligible') {
    return {
      header: { ...header, ineligible: entry.reason },
      ...(entry.error ? { error: entry.error } : {}),
    };
  }
  const { bytes } = entry;
  // Level 9 with zstd's default window: on a 13 MB heap it decompresses
  // about 10 ms faster per cold instance than level 12 with a 128 MB window,
  // and builds about 0.5 s faster, for a file about 7% larger. The checksum
  // makes a damaged frame fail to decode rather than decode to garbage.
  const asset = new Uint8Array(
    zlib.zstdCompressSync(bytes, {
      params: {
        [zlib.constants.ZSTD_c_compressionLevel]: 9,
        [zlib.constants.ZSTD_c_checksumFlag]: 1,
      },
    })
  );
  return {
    header: {
      ...header,
      serdeRootPtr: entry.serdeRootPtr,
      digest: sha256Hex(bytes),
      assetDigest: sha256Hex(asset),
    },
    asset,
  };
}

/**
 * The baseline heap of a bundle as a snapshot compression dictionary, or
 * undefined when the bundle has none (ineligible, or the hydrate failed).
 * Prepares the baseline when this process has not yet.
 */
export async function getQuickJSBaselineDictionary(
  workflowCode: string,
  workflowId: string,
  loadAsset?: WorkflowAssetLoader
): Promise<{ bytes: Uint8Array; digest: string } | undefined> {
  const entry = await getBaselineEntry(workflowCode, workflowId, loadAsset);
  if (entry.state !== 'ready') return undefined;
  entry.digest ??= sha256Hex(entry.bytes);
  return { bytes: entry.bytes, digest: entry.digest };
}

/** The name, message and stack of an error thrown out of guest code. */
function describeHydrateError(
  vm: QuickJS,
  err: unknown
): { name?: string; message: string; stack?: string } {
  if (err instanceof JSException) {
    try {
      const dumped = vm.dump(err.handle) as Record<string, unknown> | null;
      if (dumped && typeof dumped === 'object') {
        return {
          name: typeof dumped.name === 'string' ? dumped.name : undefined,
          message: String(dumped.message ?? err.message),
          stack: typeof dumped.stack === 'string' ? dumped.stack : undefined,
        };
      }
      return { message: String(dumped ?? err.message) };
    } finally {
      err.handle.dispose();
    }
  }
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { message: String(err) };
}

/** Test-only: observe how a bundle was classified. */
export async function __peekBaselineEntryForTests(
  workflowCode: string
): Promise<BaselineEntry | undefined> {
  return baselines.byKey.get(workflowCode);
}

/**
 * Hydrate a VM with the workflow bundle and snapshot it, gating on
 * module-scope nondeterminism (see the section comment above). Returns an
 * `ineligible` entry instead of throwing on eval failure: the fresh path
 * re-evaluates and produces the real, source-mapped error.
 */
async function prepareBaselineSnapshot(
  workflowCode: string,
  workflowId: string,
  loadAsset?: WorkflowAssetLoader
): Promise<BaselineEntry> {
  const hydrateStart = Date.now();
  let clockReads = 0;
  let timezoneReads = 0;
  const budget: InterruptBudget = { start: Date.now() };
  const assets = await getCompiledAssets(loadAsset);
  const vm = await QuickJS.create({
    wasm: assets.wasm as never,
    memoryLimit: QUICKJS_MEMORY_LIMIT_BYTES,
    interruptHandler: createInterruptHandler(budget),
    extensions: assets.extensions,
    // Constant clock and entropy: the hydrated heap must be a pure function
    // of (engine, bootstrap, bundle), so every process (and the build,
    // which can prebuild it) produces byte-identical bytes. That is what
    // lets the baseline double as the per-run snapshots' compression
    // dictionary (see getQuickJSBaselineDictionary). The engine reads both
    // while booting (its own PRNG seed); module scope reading the clock
    // makes the bundle ineligible below anyway. The timezone is held at UTC
    // for the same reason, and any module-scope lookup of it (a local-date
    // operation) makes the bundle ineligible: a heap restored on a host in
    // another timezone would otherwise carry the hydrating host's values.
    timezoneOffset: () => {
      timezoneReads++;
      return 0;
    },
    wasi: ((memory) => ({
      clock_time_get(_clockId: number, _precision: bigint, resultPtr: number) {
        clockReads++;
        new DataView(memory.buffer).setBigUint64(resultPtr, 0n, true);
        return 0;
      },
      random_get(bufPtr: number, bufLen: number) {
        new Uint8Array(memory.buffer, bufPtr, bufLen).fill(0x5a);
        return 0;
      },
    })) satisfies WasiOptions,
  });
  try {
    vm.evalCode(VM_BOOTSTRAP, 'bootstrap.js').dispose();
    vm.evalCode(REPLAY_HELPERS_JS, 'replay-helpers.js').dispose();

    // Placeholder host fns under the SAME NAMES the per-run phase uses.
    // They exist so module-scope code can execute at hydrate time, and to
    // detect that it did: any draw means the heap would bake
    // hydrate-seeded values that per-run fresh eval would compute
    // differently. runWorkflowInVM re-registers all three names with the
    // run-seeded closures after restore.
    let draws = 0;
    {
      using randomFn = vm.newFunction('random', () => {
        draws++;
        return vm.newNumber(Math.random());
      });
      using math = vm.global.getProp('Math');
      math.setProp('random', randomFn);
      using nanoidFn = vm.newFunction('__generateNanoid', () => {
        draws++;
        return vm.newString('baseline-placeholder');
      });
      vm.setProp(vm.global, '__generateNanoid', nanoidFn);
      using ulidFn = vm.newFunction('__generateUlid', () => {
        draws++;
        return vm.newString('00000000000000000000000000');
      });
      vm.setProp(vm.global, '__generateUlid', ulidFn);
    }

    // Serde capture root: created BEFORE the bundle evaluates, exactly
    // like the fresh path's capture. Its box pointer rides the
    // BaselineEntry and each restored VM re-adopts it, so serde
    // initialization never executes guest code after user code has run.
    // This is what makes module-scope intrinsic patching (polyfills,
    // stateful wrappers around Object.getOwnPropertyDescriptor, …)
    // HARMLESS on the snapshot path rather than merely detectable: the
    // serde uses the pristine pre-eval captures on both paths, and no
    // post-eval probe exists whose side effects could bake into the
    // snapshot. The handle is deliberately NOT disposed before the
    // snapshot: the box must stay live in the memory image (the
    // baseline VM's dispose below tears down the whole instance without
    // freeing individual boxes).
    const serdeRoot = captureSerdeRoot(vm);

    // Only count reads made by the bundle itself.
    clockReads = 0;
    timezoneReads = 0;
    try {
      // Workflow-independent filename. See BASELINE_BUNDLE_FILENAME.
      vm.evalCode(workflowCode, BASELINE_BUNDLE_FILENAME).dispose();
    } catch (err) {
      // Let the fresh path re-evaluate and surface the real error with
      // proper filename / source-map handling. The error is kept for the
      // build, which reports it (see createPrebuiltQuickJSBaseline).
      const error = describeHydrateError(vm, err);
      return {
        state: 'ineligible',
        reason: `module scope threw during hydrate: ${error.message}`,
        error,
      };
    }

    if (draws > 0 || clockReads > 0 || timezoneReads > 0) {
      runtimeLogger.info(
        'QuickJS baseline snapshot disabled for this bundle: module scope consumed nondeterministic inputs; every invocation will evaluate the bundle fresh',
        { workflowId, draws, clockReads, timezoneReads }
      );
      return {
        state: 'ineligible',
        reason: `module scope consumed ${draws} PRNG draw(s), ${clockReads} clock read(s) and ${timezoneReads} timezone lookup(s)`,
      };
    }

    const serdeRootPtr = exportSerdeRoot(vm, serdeRoot);
    const bytes = vm.snapshotBytes();
    runtimeLogger.debug('QuickJS baseline snapshot prepared', {
      workflowId,
      hydrateMs: Date.now() - hydrateStart,
    });
    return {
      state: 'ready',
      bytes,
      snapshot: snapshotFromBytes(bytes),
      serdeRootPtr,
    };
  } finally {
    vm.dispose();
  }
}

/**
 * Cached baseline entry for a bundle, preparing it on first access.
 * Concurrent first invocations share one hydrate via the cached promise;
 * a hydrate that REJECTS (infrastructure failure, not bundle eval, which
 * returns `ineligible`) is evicted so a later invocation can retry.
 */
function getBaselineEntry(
  workflowCode: string,
  workflowId: string,
  loadAsset?: WorkflowAssetLoader
): Promise<BaselineEntry> {
  let entry = baselines.byKey.get(workflowCode);
  if (!entry) {
    if (baselines.byKey.size >= BASELINE_CACHE_MAX_ENTRIES) {
      const oldest = baselines.byKey.keys().next().value;
      if (oldest !== undefined) baselines.byKey.delete(oldest);
    }
    entry = (async () => {
      if (baselines.prebuilt.size > 0) {
        const prebuilt = baselines.prebuilt.get(sha256Hex(workflowCode));
        if (prebuilt) {
          try {
            const loaded = await loadPrebuiltBaseline(prebuilt);
            if (loaded) return loaded;
          } catch (err) {
            runtimeLogger.warn(
              'QuickJS prebuilt baseline could not be loaded; hydrating instead',
              { workflowId, error: err }
            );
          }
        }
      }
      return prepareBaselineSnapshot(workflowCode, workflowId, loadAsset);
    })().then((baseline) => {
      runtimeLogger.info('QuickJS baseline source', {
        source:
          baseline.state === 'ineligible'
            ? 'ineligible'
            : baseline.digest
              ? 'prebuilt'
              : 'hydrated',
      });
      return baseline;
    });
    baselines.byKey.set(workflowCode, entry);
    entry.catch(() => baselines.byKey.delete(workflowCode));
  }
  return entry;
}

/**
 * Continue a monotonic ULID sequence from a persisted last value:
 * re-implements the `ulid` package's same-timestamp step (Crockford
 * base32 +1 on the 16-char random part, carrying left; the 10-char time
 * prefix is preserved — the run's seed timestamp is constant, so the
 * package would never re-encode it). Byte-for-byte equivalent to what
 * `monotonicFactory` returns for the same draw position, which is what
 * keeps correlation ids identical between a snapshot-restored invocation
 * and a full replay. Exported for tests (equivalence is asserted against
 * the package itself).
 */
export function incrementUlidRandom(prev: string): string {
  const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const TIME_LEN = 10;
  const time = prev.slice(0, TIME_LEN);
  const chars = prev.slice(TIME_LEN).split('');
  for (let i = chars.length - 1; i >= 0; i--) {
    const index = ENCODING.indexOf(chars[i]);
    if (index === -1) {
      throw new Error(`Incorrectly encoded ULID: ${prev}`);
    }
    if (index === ENCODING.length - 1) {
      chars[i] = ENCODING[0];
      continue;
    }
    chars[i] = ENCODING[index + 1];
    return time + chars.join('');
  }
  // 80 bits of randomness all at max — unreachable in practice, and the
  // ulid package throws here too.
  throw new Error(`Cannot increment ULID random part beyond maximum: ${prev}`);
}

/**
 * Restore a VM from persisted snapshot bytes. The restored WASM heap
 * resumes at the exact suspension point it was captured at — the serde
 * bundle, workflow bundle, and all workflow state are already inside it,
 * so no bootstrap or bundle evaluation happens here. Host callbacks are
 * name-registered by the caller (they live host-side and do not survive
 * serialization).
 */
async function restoreWorkflowVM(
  data: Uint8Array,
  getNowMs: () => number,
  interruptBudget: InterruptBudget
): Promise<QuickJS> {
  const assets = await getCompiledAssets();
  const snapshot = snapshotFromBytes(data);
  return QuickJS.restore(snapshot, {
    wasm: assets.wasm as never,
    memoryLimit: QUICKJS_MEMORY_LIMIT_BYTES,
    interruptHandler: createInterruptHandler(interruptBudget),
    extensions: assets.extensions,
    wasi: makeDeterministicClockWasi(getNowMs),
  });
}

/**
 * How a QuickJS VM obtained its bundle-initialized heap: a baseline snapshot
 * already in this instance's cache (`cached`) or hydrated by this call
 * (`hydrated`), a fresh boot because no baseline is usable (`ineligible`:
 * the bundle cannot take one, or hydrating it failed) or baselines are off
 * (`disabled`), or a restored per-run snapshot (`snapshot`).
 */
export type QuickJSBaselineMode =
  | 'cached'
  | 'hydrated'
  | 'ineligible'
  | 'disabled'
  | 'snapshot';

/** Startup phase timings captured by {@link startQuickJSWorkflow}. */
export interface QuickJSStartupPhases {
  wasmCompileMs: number;
  baseline: QuickJSBaselineMode;
  baselineMs: number;
  vmBootMs: number;
  replayMs: number;
  eventsReplayed: number;
}

/**
 * A live QuickJS workflow invocation. When the initial `result` is
 * `suspended`, the VM is kept alive so the caller can feed newly recorded
 * events (e.g. terminal events of inline-executed steps) into the SAME VM
 * via `continueWithEvents`, resuming execution exactly where it left off
 * without a fresh-VM re-replay. Terminal results dispose the VM
 * automatically; `dispose()` must be called when abandoning a suspended
 * session (idempotent).
 */
export interface QuickJSWorkflowSession {
  readonly inlineState?: QuickJSSerde['inlineState'];
  /** Only suspended sessions can transfer ownership to the live cache. */
  parkLive?(): Omit<
    ReturnType<QuickJSWorkflowSession['snapshot']>,
    'data' | 'serdeRootPtr'
  >;
  resumeLive?(key: DecryptionKey | undefined, events: Event[]): Promise<void>;
  /** Lower bound on the serialized snapshot length, excluding its header. */
  readonly linearMemoryBytes: number;
  result: QuickJSRuntimeResult;
  /** Startup phase timings for delivery-span telemetry. */
  phases?: QuickJSStartupPhases;
  /**
   * Process newly recorded events in the live VM and re-evaluate the
   * workflow state. Only valid while the last result was `suspended`.
   * Resets the VM's interrupt budget for the new execution burst.
   */
  continueWithEvents(newEvents: Event[]): Promise<QuickJSRuntimeResult>;
  /**
   * Capture and serialize the live VM's memory. Only valid while the
   * last result was `suspended`. The returned bytes restore via
   * `existingSnapshot` on a later invocation (pair them with the events
   * cursor at capture time). `rngDraws` is the seeded PRNG's draw count
   * at capture — persisted in the snapshot metadata so a restore
   * fast-forwards the base seed to the same position. `lastUlid` is the
   * monotonic correlation-id factory's last output (undefined if the
   * run has drawn none) — persisted so a restore continues the exact
   * ULID sequence instead of drawing fresh randomness. `serdeRootPtr`
   * is the host-serde capture root's snapshot-portable token — the
   * restore path re-adopts it so serde initialization executes no guest
   * code after user code has run.
   */
  snapshot(): {
    data: Uint8Array;
    rngDraws: number;
    lastUlid: string | undefined;
    serdeRootPtr: number;
    /** Deterministic clock high-water mark at capture (ms since epoch). */
    clockMs: number;
    /** Exact engine build (quickjs-wasi version) that captured the heap. */
    engineVersion: string;
  };
  /**
   * The live QuickJS heap's allocation counters. Only valid while the last
   * result was `suspended`. Unlike a snapshot's byte length (the WASM linear
   * memory, a high-water mark that never shrinks), `memoryUsedSize` falls
   * when the VM frees memory, so it is the signal for heap growth.
   */
  memoryUsage(): QuickJSMemoryUsage;
  /**
   * The VM's open hooks, and whether workflow code is waiting on each one's
   * next payload right now. Only valid while the last result was
   * `suspended`. The suspension's `pendingOperations` leave out a created
   * hook nothing awaits, so a run-ahead classification reads its hooks from
   * here (see `runtime/out-of-band-observation.ts`).
   */
  openHooks(): QuickJSOpenHook[];
  /**
   * How many times code in the VM has read the clock so far (the WASI
   * clock behind `Date.now()` and `new Date()`; QuickJS may read it on its
   * own too, which only over-counts). This engine advances the clock to
   * every event it reads, an unread hook payload included, so a run-ahead
   * delivery uses this to tell whether a decision may depend on where
   * another writer's event landed (see `spec9/quickjs-entrypoint.ts`).
   */
  clockReads(): number;
  /** Dispose the VM if it is still alive. Safe to call multiple times. */
  dispose(): void;
}

/** See {@link QuickJSWorkflowSession.memoryUsage}. */
export type QuickJSMemoryUsage = ReturnType<QuickJS['getMemoryUsage']>;

/** One open hook of a suspended VM (see {@link QuickJSWorkflowSession.openHooks}). */
export interface QuickJSOpenHook {
  correlationId: string;
  token: string;
  isSystem?: boolean;
  /** A disposal of the hook is pending in this suspension. */
  disposed?: boolean;
  /**
   * Workflow code is waiting on the hook's next payload: a resolver is
   * registered for it. Over-reports for an awaiter a lost `Promise.race`
   * abandoned, which only costs run-ahead; a payload landing for a hook with
   * no resolver is buffered and changes nothing until something awaits.
   */
  observed: boolean;
}

/**
 * Run a workflow invocation to its first settled state and dispose the
 * VM. Convenience wrapper over {@link startQuickJSWorkflow} for callers
 * (and tests) that don't use live-VM continuation.
 */
export async function runQuickJSWorkflow(
  options: QuickJSRuntimeOptions
): Promise<QuickJSRuntimeResult> {
  const session = await startQuickJSWorkflow({
    requireEventClaims: true,
    ...options,
  });
  session.dispose();
  return session.result;
}

export async function startQuickJSWorkflow(
  options: QuickJSRuntimeOptions
): Promise<QuickJSWorkflowSession> {
  const { workflowCode, workflowId, workflowRun, events } = options;

  const startedAt = workflowRun.startedAt ? +workflowRun.startedAt : Date.now();

  // Deterministic PRNG seed, identical for EVERY invocation of the same
  // run. Full event replay requires this: each invocation re-executes the
  // workflow from the top and must regenerate the exact same correlationId
  // sequence so that pending operations re-created by replay match the
  // events recorded by earlier invocations. Sequential operations within
  // one execution still get distinct ids because the PRNG advances as the
  // workflow draws from it. Identical seeding across CONCURRENT invocations
  // of the same run is also load-bearing: both produce the same ids, and
  // the world's per-(runId, correlationId) uniqueness turns the duplicate
  // `events.create` into an EntityConflictError that the entrypoint
  // swallows.
  //
  // The seed inputs MUST be stable across invocations. Notably
  // `startedAt` is NOT: under turbo the first invocation runs against a
  // synthesized run object whose timestamps differ from the durably
  // stored ones that later invocations load. Matches the node:vm
  // engine's seed (workflow.ts).
  //
  // When restoring from a snapshot, the restored heap already consumed
  // some number of PRNG draws. The seed stays the BASE seed and the
  // runtime fast-forwards the recorded draw count (metadata.rngDraws)
  // instead of mixing the snapshot cursor into the seed: a cursor-mixed
  // seed made ids depend on WHICH snapshot generation an invocation
  // restored from, so two overlapping invocations straddling a snapshot
  // save (queue redelivery of an in-flight invocation) generated
  // DIFFERENT ids for the same logical step and both step_created writes
  // landed — the exact double-execution the seeding exists to prevent.
  // Position-based fast-forward keeps ids identical across snapshot
  // generations and identical to a no-snapshot run.
  const seed = [
    workflowRun.runId,
    workflowRun.workflowName,
    workflowRun.deploymentId,
  ].join(':');
  const baseRng = seedrandom(seed);
  const restoredDraws = options.existingSnapshot?.metadata.rngDraws ?? 0;
  for (let i = 0; i < restoredDraws; i++) baseRng();
  // Every consumer (Math.random, nanoid, the VM ULID factory via
  // Math.random) draws through this counter so the total is exact.
  let rngDraws = restoredDraws;
  const rng = () => {
    rngDraws++;
    return baseRng();
  };

  // Seeded nanoid generator: uses the same generator and seeded PRNG
  // as the node:vm engine for consistent token generation.
  const generateNanoid = createSeededNanoid(rng);

  // Deterministic replay clock, mirroring the node:vm engine (see
  // workflow.ts): the initial value is the run's creation time recovered
  // from the ULID embedded in `runId` (falling back to `createdAt`), and
  // it advances to each processed event's `createdAt` as the event log is
  // replayed. Monotonic (Math.max) so the outer processEvents re-scan
  // loop can't move the clock backwards mid-execution.
  let vmNowMs =
    runIdCreatedAt(workflowRun.runId) ?? (+workflowRun.createdAt || startedAt);
  const deliveryClock =
    workflowRun.executionContext?.quickjsClock === 'delivery';
  let eventTime = vmNowMs;
  const advanceClock = (ms: number, phase?: 'read' | 'deliver') => {
    if (phase === 'read') {
      eventTime = ms;
      if (deliveryClock) return;
    }
    if (Number.isFinite(ms)) vmNowMs = Math.max(vmNowMs, ms);
  };
  // Every read of the clock by code in the VM (`Date.now()`, `new Date()`,
  // a `sleep()` computing its deadline): see
  // `QuickJSWorkflowSession.clockReads`.
  let clockReads = 0;
  const readClock = (): number => {
    clockReads++;
    return vmNowMs;
  };

  const interruptBudget: InterruptBudget = { start: Date.now() };

  // The run's start Hook (start(workflow, args, { hook })), or undefined.
  // Keep delivery inputs out of the lexical environment shared with the
  // long-lived clock, PRNG and snapshot callbacks. A nested initializer
  // closing over `options` or `events` pins the log and restore bytes.
  const runStartHook: RunStartHook | undefined =
    options.startHook === undefined
      ? resolveRunStartHook({
          events,
          workflowRun,
          runInput: options.runInput,
        })
      : (options.startHook ?? undefined);

  // ---- Correlation-id ULID machinery ----
  // Hoisted out of the per-run phase so BOTH the fresh-boot path and the
  // snapshot-restore path share it (the `__generateUlid` host callback
  // closes over it; see hostCallbacks below). Uses the same `ulid`
  // package and monotonic factory as the node:vm engine, drawing from
  // the SAME seeded PRNG instance as the VM's Math.random — so the
  // interleaved draw sequence (and therefore every correlationId) is
  // byte-identical to what the node:vm engine produces for the same
  // run. The time prefix is derived from the runId's embedded ULID
  // (stable across invocations by construction — unlike `startedAt`,
  // which differs between turbo's synthesized run object and the
  // durably stored run), so two concurrent invocations of the same run
  // produce IDENTICAL correlationIds and the world's
  // EntityConflictError on `events.create` dedups one of each pair.
  //
  // Snapshot interplay: the factory's monotonic state (the last ULID it
  // returned) lives HOST-side and does not survive into a snapshot's
  // memory image, so it is persisted in the snapshot metadata
  // (`lastUlid`) and the restore path continues from it by re-applying
  // the package's own same-timestamp increment step
  // (incrementUlidRandom). The timestamp seed is constant for the run,
  // so every post-first draw takes the increment path — a restored
  // invocation therefore emits the exact ULID sequence a full replay
  // would have reached. Without this, a restored invocation's first new
  // correlation id would draw FRESH randomness while a concurrent
  // full-replay invocation of the same run increments — different ids
  // for the same logical operation, and both step_created writes land.
  const ulidTimestamp =
    runIdCreatedAt(workflowRun.runId) ?? (+workflowRun.createdAt || startedAt);
  const ulidFactory = monotonicFactory(() => rng());
  let lastUlid: string | undefined =
    options.existingSnapshot?.metadata.lastUlid;
  const generateUlid =
    lastUlid !== undefined
      ? () => {
          // Restored with prior draws: continue the monotonic sequence
          // exactly where the snapshot left off. Zero PRNG draws — same
          // as the same-timestamp increment path in full replay.
          lastUlid = incrementUlidRandom(lastUlid as string);
          return lastUlid;
        }
      : () => {
          lastUlid = ulidFactory(ulidTimestamp);
          return lastUlid;
        };

  // Attribute-write validation: validate before enqueueing so promise
  // races observe the same rejection order on replay. Existing attr_set
  // IDs retain their original semantics. Seeded from the events this
  // invocation replays (the full log on a fresh boot, the delta on a
  // snapshot restore: pre-snapshot writes were validated before the
  // snapshot and are never re-enqueued) and extended by makeLiveSession
  // as events are fed.
  const runSpecVersion = workflowRun.specVersion;
  const historicalAttributeIds = new Set<string>();
  for (const event of events) {
    if (event.eventType === 'attr_set' && event.correlationId !== undefined) {
      historicalAttributeIds.add(event.correlationId);
    }
  }

  // ---- Host callbacks ----
  // ONE list drives both the fresh-boot path (newFunction + install) and
  // the snapshot-restore path (registerHostCallback): host functions are
  // referenced from the WASM heap by name and the host-side registry is
  // empty in a fresh process, so a callback added to the boot path but
  // not re-registered on restore resolves to nothing after a restore.
  // Add new host callbacks HERE, never inline at either site.
  const hostCallbacks: HostCallback[] = [
    {
      name: 'random',
      fn: (vm) => () => vm.newNumber(rng()),
    },
    {
      name: '__generateNanoid',
      fn: (vm) => () => vm.newString(generateNanoid()) as never,
    },
    {
      name: '__generateUlid',
      fn: (vm) => () => vm.newString(generateUlid()) as never,
    },
    {
      name: '__validateAttributeWrite',
      fn: (vm) => (correlationId, changes, allowReservedAttributes) => {
        if (historicalAttributeIds.has(correlationId.toString())) {
          return vm.undefined;
        }
        try {
          validateAttributeEventDataSize({
            changes: vm.dump(changes) as AttributeChange[],
            writer: { type: 'workflow' },
            ...(allowReservedAttributes.toBoolean()
              ? { allowReservedAttributes: true }
              : {}),
          });
        } catch (err) {
          if (!(err instanceof AttributeValidationError)) throw err;
          return vm.newString(err.message);
        }
        return vm.undefined;
      },
    },
    {
      // experimental_rateLimit(): checks the call exactly as the node:vm
      // engine does (`resolveRateLimitCall`), and answers with the call as
      // its `rate_created` carries it, or the error to reject with. Only
      // the single orchestrator drives rate limit calls; whether the run is
      // at spec 10 is the World's to say (see `createRateLimit`).
      name: '__resolveRateLimitCall',
      fn: (vm) => (optionsHandle) => {
        const answer = (value: unknown) =>
          vm.newString(JSON.stringify(value)) as never;
        if ((runSpecVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR) {
          return answer({
            error: {
              name: 'Error',
              message: rateLimitSpecVersionMessage(runSpecVersion),
            },
          });
        }
        try {
          // `vmNowMs`, not `readClock()`: the deadline is written once, on
          // the call's `rate_created`, and settles nothing (the World decides
          // from it, and a replay settles the call from the committed
          // event), so it does not gate run-ahead as a clock read of
          // workflow code does (`clockReadOnSpeculation`).
          const call = resolveRateLimitCall(
            vm.dump(optionsHandle) as RateLimitOptions,
            vmNowMs
          );
          return answer({ ...call, expiresAt: call.expiresAt.toISOString() });
        } catch (err) {
          const error = err as Error;
          return answer({
            error: { name: error.name, message: error.message },
          });
        }
      },
    },
    {
      // experimental_lock(): checks the call exactly as the node:vm engine
      // does (`resolveLockCall`), and answers with the call as its
      // `lock_created` carries it, or the error to reject with. Only the
      // single orchestrator drives lock calls; whether the run is at spec 11
      // is the World's to say (see `createLock`).
      name: '__resolveLockCall',
      fn: (vm) => (keyHandle, optionsHandle) => {
        const answer = (value: unknown) =>
          vm.newString(JSON.stringify(value)) as never;
        if ((runSpecVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR) {
          return answer({
            error: {
              name: 'Error',
              message: lockSpecVersionMessage(runSpecVersion),
            },
          });
        }
        try {
          const call = resolveLockCall(
            vm.dump(keyHandle) as string,
            vm.dump(optionsHandle) as LockOptions | undefined
          );
          return answer(call);
        } catch (err) {
          const error = err as Error;
          return answer({
            error: { name: error.name, message: error.message },
          });
        }
      },
      install: (vm, fnHandle) => {
        vm.setProp(vm.global, '__resolveLockCall', fnHandle);
      },
    },
  ];
  if (options.compactEngine) {
    const timeOrigin = vmNowMs;
    hostCallbacks.push({
      name: '__performanceTimeOrigin',
      fn: (vm) => () => vm.newNumber(timeOrigin),
    });
  }

  if (deliveryClock) {
    // Keep timestamps with buffered values in the guest heap so they
    // survive snapshots. Only a consumer taking a value advances time.
    hostCallbacks.push({
      name: '__deliveryTime',
      fn: (vm) => (at) => {
        if (!at) return vm.newNumber(eventTime);
        advanceClock(vm.dump(at) as number);
        return vm.undefined;
      },
      install: (vm, fn) => vm.setProp(vm.global, '__deliveryTime', fn),
    });
  }
  if (options.existingSnapshot) {
    // ---- RESTORE from a persisted per-run VM snapshot ----
    const restoredMeta = options.existingSnapshot.metadata;
    // The entrypoint's format gate guarantees this; guard anyway so a
    // caller skipping the gate gets a loud failure it can fall back on
    // rather than a serde built from post-user-code captures.
    if (!options.compactEngine && restoredMeta.serdeRootPtr === undefined) {
      throw new Error(
        'QuickJS snapshot restore requires metadata.serdeRootPtr (snapshot predates host-side serde)'
      );
    }
    // Restore the deterministic clock's high-water mark: the clock lives
    // host-side, so without this the restored heap observes Date.now()
    // regressed to the run-creation time until the first delta event
    // advances it. advanceClock is monotonic (max), so a missing value
    // (older metadata) degrades to the derived initial clock.
    if (restoredMeta.clockMs !== undefined) {
      advanceClock(restoredMeta.clockMs);
    }
    const compact = options.compactEngine;
    if (compact && restoredMeta.engineVersion !== compact.version) {
      throw new Error('Compact QuickJS checkpoint engine version mismatch');
    }
    const wasmStart = performance.now();
    if (!compact) {
      await getCompiledAssets(options.loadAsset);
    }
    const wasmCompileMs = Math.round(performance.now() - wasmStart);
    const vmBootStart = performance.now();
    const compactRealm = compact
      ? await openCompactRealm({
          engine: compact,
          getNowMs: readClock,
          interruptBudget,
          hostCallbacks,
          workflowCode,
          workflowId,
        })
      : undefined;
    const vm =
      compactRealm?.vm ??
      (await restoreWorkflowVM(
        options.existingSnapshot.data,
        readClock,
        interruptBudget
      ));
    try {
      // Host-side serde for the restored heap: re-adopt the capture
      // root the ORIGINAL boot created before any user code ran — its
      // box rides inside the memory image (same mechanism as the
      // baseline-snapshot path; the per-run save re-exports the token,
      // so this works across snapshot generations). The handle is kept
      // so a follow-up save can export it again (see makeLiveSession's
      // snapshot()).
      const serdeRoot =
        compactRealm?.serdeRoot ??
        adoptSerdeRoot(vm, restoredMeta.serdeRootPtr!);
      // Re-register every host callback from the shared list — host
      // functions are referenced from the WASM heap by name and the
      // host-side registry is empty in a fresh process. A compact realm
      // arrives with them bound.
      if (compactRealm) {
        compactRealm.checkpoint.restore(
          options.existingSnapshot.data,
          serdeRoot
        );
      } else {
        for (const callback of hostCallbacks) {
          vm.registerHostCallback(callback.name, callback.fn(vm));
        }
      }
      const serde = createQuickJSSerde(
        vm,
        serdeRoot,
        options.existingSnapshot.inlineState ?? new QuickJSInlineState(true)
      );

      // A start({ hook }) run's heap must have booted with the start Hook
      // binding (and the run's __startHook). One captured by an older engine
      // build would mint a fresh id for the start token, so it is refused
      // here and the entrypoint falls back to a full replay. Checked only for
      // such runs: every other snapshot restores exactly as before.
      if (
        runStartHook &&
        !vm.dump(
          vm.evalCode(
            'typeof globalThis.__mintHookCorrelationId === "function" && !!globalThis.__startHook'
          )
        )
      ) {
        throw new Error(
          'QuickJS snapshot predates start Hook binding for this run'
        );
      }

      // `process.env` is a per-invocation copy of the host env (see the
      // fresh-boot install), so replace the one the snapshot carried: a
      // restored run must see the env of THIS invocation, the same as a
      // full replay or the node:vm engine, not the one from whichever
      // invocation started the snapshot chain (rotated secrets, changed
      // config).
      serde.installProcessEnv(process.env);
      const vmBootMs = Math.round(performance.now() - vmBootStart);

      // Process the delta events and drain jobs.
      const replayStart = performance.now();
      {
        using helpers = openReplayHelpers(vm);
        const inert = beginTerminalInertBatch(
          vm,
          helpers,
          events,
          lastUlid,
          false
        );
        const doneEvents = new Uint8Array(events.length);
        let maxIterations = 100;
        let madeProgress: boolean;
        do {
          madeProgress = await processEvents(
            vm,
            serde,
            helpers,
            events,
            doneEvents,
            advanceClock,
            () => lastUlid,
            inert,
            options.encryptionKey
          );
          let batch: number;
          do {
            batch = vm.executePendingJobs();
            if (batch > 0) madeProgress = true;
          } while (batch > 0);
        } while (madeProgress && --maxIterations > 0);
        endTerminalInertBatch(
          vm,
          helpers,
          inert,
          lastUlid,
          options.requireEventClaims
        );
      }
      const replayMs = Math.round(performance.now() - replayStart);

      return makeLiveSession(
        vm,
        serde,
        interruptBudget,
        advanceClock,
        () => ({
          rngDraws,
          lastUlid,
          clockMs: vmNowMs,
          engineVersion: compact?.version ?? quickjsWasiVersion,
        }),
        () => (compactRealm ? 0 : exportSerdeRoot(vm, serdeRoot)),
        historicalAttributeIds,
        () => lastUlid,
        () => clockReads,
        options.requireEventClaims,
        options.encryptionKey,
        {
          wasmCompileMs,
          baseline: 'snapshot',
          baselineMs: 0,
          vmBootMs,
          replayMs,
          eventsReplayed: events.length,
        },
        compactRealm && (() => compactRealm.checkpoint.write(serdeRoot))
      );
    } catch (err) {
      // Any throw before the session takes ownership would leak the
      // restored VM (and its WASM linear memory) for the lifetime of
      // the reused compute instance. The entrypoint catches this and
      // falls back to a fresh boot + full event replay.
      try {
        vm.dispose();
      } catch {
        // Already disposed — ignore.
      }
      throw err;
    }
  }

  // ---- Phase 1: static initialization ----
  //
  // Baseline-snapshot fast path (default ON; see the section comment at
  // prepareBaselineSnapshot): restore a bundle-hydrated VM instead of
  // booting fresh and re-evaluating the bundle. `ineligible` bundles
  // (module-scope nondeterminism, eval failure) take the fresh path with
  // identical semantics.
  const wasmStart = performance.now();
  await getCompiledAssets(options.loadAsset);
  const wasmCompileMs = Math.round(performance.now() - wasmStart);

  let baselineSnapshot: Snapshot | undefined;
  let baselineSerdeRootPtr: number | undefined;
  let baselineMode: QuickJSBaselineMode = 'disabled';
  let baselineMs = 0;
  if (!options.compactEngine && isQuickJSBaselineSnapshotEnabled()) {
    const hadBaseline = baselines.byKey.has(workflowCode);
    const baselineStart = performance.now();
    try {
      const entry = await getBaselineEntry(workflowCode, workflowId);
      baselineMs = Math.round(performance.now() - baselineStart);
      if (entry.state === 'ready') {
        baselineSnapshot = entry.snapshot;
        baselineSerdeRootPtr = entry.serdeRootPtr;
        baselineMode = hadBaseline ? 'cached' : 'hydrated';
      } else {
        baselineMode = 'ineligible';
      }
    } catch (err) {
      baselineMs = Math.round(performance.now() - baselineStart);
      baselineMode = 'ineligible';
      // A rejection here is an infrastructure failure during hydrate
      // (e.g. vm.snapshotBytes() under memory pressure, QuickJS.create or
      // getCompiledAssets() failing), NOT bundle eval, which returns
      // an ineligible entry. getBaselineEntry has already evicted the
      // cached promise so a later invocation can retry. This invocation
      // must fall back to fresh evaluation (which would have succeeded)
      // rather than fail the whole run for a snapshot-only failure mode.
      runtimeLogger.warn(
        'QuickJS baseline snapshot hydrate failed; falling back to fresh evaluation for this invocation',
        { workflowId, error: err }
      );
    }
  }
  const vmBootStart = performance.now();
  const compactRealm = options.compactEngine
    ? await openCompactRealm({
        engine: options.compactEngine,
        getNowMs: readClock,
        interruptBudget,
        hostCallbacks,
        workflowCode,
        workflowId,
        evaluatedIn: isQuickJSBaselineSnapshotEnabled()
          ? { ...process.env }
          : undefined,
      })
    : undefined;
  let vm: QuickJS;
  if (baselineSnapshot) {
    const assets = await getCompiledAssets();
    vm = await QuickJS.restore(baselineSnapshot, {
      wasm: assets.wasm as never,
      memoryLimit: QUICKJS_MEMORY_LIMIT_BYTES,
      interruptHandler: createInterruptHandler(interruptBudget),
      extensions: assets.extensions,
      wasi: makeDeterministicClockWasi(readClock),
    });
  } else {
    vm = compactRealm?.vm ?? (await initWorkflowVM(readClock, interruptBudget));
  }

  // Host-side serde: captures the VM's intrinsics (bootstrap included)
  // before any user code runs. All serialization now happens on the host
  // through handles: no serializer code is evaluated inside the VM.
  // Fresh path: capture now (no user code has run, as the bundle evaluates
  // later in the per-run phase). Snapshot path: re-adopt the capture root
  // the baseline hydrate created BEFORE the bundle evaluated, since the box
  // lives in the restored memory image at the recorded offset. Both give
  // the serde pristine capture-before-user-code intrinsics; neither
  // executes guest code here.
  // The root handle is kept (createQuickJSSerde owns it for the VM's
  // lifetime) so a per-run snapshot save can export its token into the
  // snapshot metadata — the restore path above re-adopts it by pointer.
  const serdeRoot =
    compactRealm?.serdeRoot ??
    (baselineSnapshot && baselineSerdeRootPtr !== undefined
      ? adoptSerdeRoot(vm, baselineSerdeRootPtr)
      : captureSerdeRoot(vm));
  const serde = createQuickJSSerde(vm, serdeRoot);

  // Any throw between here and the terminal paths (which dispose the VM
  // inside checkWorkflowState / extractError before RETURNING) would leak
  // a live QuickJS instance and its WASM linear memory for the lifetime
  // of the compute instance, which is reused. Dispose on the way out of
  // an exceptional exit and rethrow.
  // ---- Phase 2: per-run initialization ----
  try {
    vm.evalCode(
      `globalThis.__worldCapabilities = ${JSON.stringify(options.worldCapabilities)};`
    ).dispose();

    // The run's start Hook (start(workflow, args, { hook })), for the guest's
    // createHook binding. Not set at all for a run without one, which boots
    // exactly as before.
    const startHook = runStartHook;
    if (startHook) {
      vm.evalCode(
        `globalThis.__startHook = ${JSON.stringify({
          token: startHook.token,
          hookId: startHook.hookId,
          tokenRetentionUntil: startHook.tokenRetentionUntil?.getTime(),
          bound: false,
        })};`
      ).dispose();
    }

    // Install every host callback from the shared list (see
    // hostCallbacks above — the restore path re-registers from the same
    // list, so the two can't drift). Covers the seeded Math.random, the
    // seeded nanoid generator, the deterministic ULID generator for
    // correlationIds (see the ULID machinery in the enclosing scope), and
    // the attribute-write validator. A compact realm has them already.
    if (!compactRealm) {
      installHostCallbacks(vm, hostCallbacks);
    }

    // `process.env`: parity with the node:vm engine, which exposes a frozen
    // copy of the host env (vm/index.ts). Injected per run so the snapshot of
    // the env is taken at invocation time, same as node. Handle-based (no
    // guest source evaluated): on the baseline-snapshot path this runs
    // after user code, and a guest-source injection would execute through
    // potentially patched globals (JSON.parse, Object.freeze), visible
    // to module-scope wrappers only on the restore path, diverging
    // replays. An evaluated compact image was built in this environment, and
    // module scope may hold a reference to it.
    if (compactRealm?.bundle !== 'evaluated') {
      serde.installProcessEnv(process.env);
    }

    // Execute the workflow bundle: use the workflowId as the eval filename
    // so QuickJS stack traces reference the workflow name, enabling source map
    // remapping by remapErrorStack (which matches frames by filename).
    // Evaluated in the per-run phase (after Math.random seeding) so that
    // module-scope user code draws from the seeded PRNG, matching the
    // node:vm engine's replay determinism. Skipped on the
    // baseline-snapshot path: the restored heap already carries the
    // evaluated bundle, and the baseline gate guarantees module scope
    // consumed no PRNG draws or clock reads, so skipping the eval is
    // observationally identical to re-running it (the run-seeded host
    // fns registered above rebind the SAME names the restored heap's
    // function objects dispatch through).
    if (!baselineSnapshot && compactRealm?.bundle !== 'evaluated') {
      try {
        if (compactRealm?.bundle === 'compiled') {
          (vm as ContinuationVM).runContinuationCode().dispose();
        } else {
          vm.evalCode(workflowCode, workflowId || 'workflow.js').dispose();
        }
      } catch (err) {
        return makeSettledSession(
          extractError(vm, err, 'Workflow evaluation failed')
        );
      }
    }

    // Extract workflow arguments. Prefer the run's creation event (its
    // `run_created`, or on spec >= 9 the `run_started` that created it and
    // holds the first slot: `isRunCreationEvent`); fall back to the queue
    // message's runInput if the event log is incomplete
    // (eventually-consistent read after start()). Failing to find input
    // for a first invocation is fatal: running the workflow function
    // with no args would silently turn typed arguments into `undefined`
    // and, for recursive workflows, produce exponential fan-out.
    const runCreatedEvent = events.find(isRunCreationEvent);
    const runCreatedInput =
      runCreatedEvent && 'eventData' in runCreatedEvent
        ? (runCreatedEvent.eventData as Record<string, unknown>)?.input
        : undefined;
    const runInput: unknown =
      runCreatedInput ?? (options.runInput?.input as unknown);

    if (runInput instanceof Uint8Array) {
      const decryptedInput = await prepareBytesForVM(
        runInput,
        options.encryptionKey
      );
      runtimeLogger.debug('QuickJS runtime: run input format', {
        prefix: new TextDecoder().decode(decryptedInput.subarray(0, 4)),
        byteLength: decryptedInput.byteLength,
        source: runCreatedInput
          ? runCreatedEvent?.eventType
          : 'queueMessage.runInput',
      });
      // Build the argument value directly in the VM via the host-side
      // serde (guest code never sees the wire bytes).
      const inputHandle = serde.deserialize(decryptedInput, 'run');
      vm.setProp(vm.global, '__wdk_input', inputHandle);
      inputHandle.dispose();
    } else if (runInput === undefined && events.length > 0) {
      // The event log is non-empty (we got run_started or similar) but
      // no creation event was found and no queue-provided runInput is
      // available. This is the race condition observed during the fib
      // incident: silently dropping arguments would turn `n` into
      // `undefined` and, for recursive workflows, cause exponential
      // fan-out. Fail loud: the throw escapes the entrypoint into the
      // replay loop's catch in runtime.ts (the QuickJS dispatch runs
      // inside that loop's try), which records run_failed. A visible
      // terminal failure is
      // preferred over silently executing with undefined arguments. The
      // queue-provided runInput fallback above makes this path rare.
      // Empty `events` is allowed because tests that bootstrap a workflow
      // with no arguments rely on the old permissive behavior.
      throw new Error(
        `Cannot start workflow run "${workflowRun.runId}": no run_created event found and no runInput in the queue payload, but other events are present (likely a read-after-write race during start()).`
      );
    }

    // Set workflow context metadata (for getWorkflowMetadata()).
    // Must match the shape that the node:vm engine produces (see
    // packages/core/src/workflow.ts: runWorkflow → ctx) so user code
    // that compares `getWorkflowMetadata()` values between a step
    // (server-side) and the workflow (VM-side) sees identical objects.
    {
      const metadata = {
        workflowName: workflowRun.workflowName,
        workflowRunId: workflowRun.runId,
        workflowStartedAt: workflowRun.startedAt
          ? new Date(+workflowRun.startedAt)
          : new Date(),
        url: process.env.VERCEL_URL
          ? `https://${process.env.VERCEL_URL}`
          : `http://localhost:${options.port ?? 3000}`,
        features: { encryption: !!options.encryptionKey },
      };
      vm.evalCode(
        `globalThis[Symbol.for("WORKFLOW_CONTEXT")] = ${JSON.stringify(metadata)};` +
          `globalThis[Symbol.for("WORKFLOW_CONTEXT")].workflowStartedAt = new Date(${JSON.stringify(metadata.workflowStartedAt.toISOString())});`
      ).dispose();
    }

    // Start the workflow function. If the workflow isn't registered,
    // throw an error tagged with `name = "WorkflowNotRegisteredError"`
    // so the host-side entrypoint can reconstruct a real
    // WorkflowNotRegisteredError (a WorkflowRuntimeError subclass that
    // classifies as WORKFLOW_NOT_REGISTERED) rather than a generic user error.
    // See quickjs-entrypoint.ts's run_failed branch.
    try {
      vm.evalCode(`
      var __wfn = globalThis.__private_workflows.get(${JSON.stringify(workflowId)});
      if (!__wfn) {
        var __wfnErr = new Error("Workflow \\"" + ${JSON.stringify(workflowId)} + "\\" is not registered in the current deployment.");
        __wfnErr.name = "WorkflowNotRegisteredError";
        throw __wfnErr;
      }
      var __args = globalThis.__wdk_input !== undefined
        ? globalThis.__wdk_input
        : [];
      delete globalThis.__wdk_input;
      if (!Array.isArray(__args)) __args = [__args];
      __wfn.apply(null, __args).then(
        function(result) {
          // Store the RAW result; the host serializes it through a handle.
          // A separate done flag distinguishes "completed with undefined"
          // from "not completed".
          globalThis.__workflowDone = true;
          globalThis.__workflowResult = result;
        },
        function(error) {
          // Preserve display info on the host-side failed object
          // (matches the legacy host-visible shape) AND keep the RAW
          // thrown value so the host can serialize the original
          // type-identity, cause chain, or non-Error throws verbatim
          // through the standard error pipeline.
          globalThis.__workflowError = {
            message: error && error.message != null ? String(error.message) : String(error),
            stack: error && error.stack ? error.stack : "",
            name: error && error.name ? error.name : (error instanceof Error ? "Error" : typeof error),
            value: error,
          };
        }
      );
    `).dispose();
    } catch (err) {
      return makeSettledSession(
        extractError(vm, err, 'Failed to start workflow')
      );
    }

    const vmBootMs = Math.round(performance.now() - vmBootStart);

    // Process events and drain jobs in a loop. Events may resolve promises
    // that unblock workflow code, which then creates NEW resolvers for
    // subsequent events. Re-processing events matches these new resolvers
    // against events that were already delivered.
    const replayStart = performance.now();
    {
      using helpers = openReplayHelpers(vm);
      const inert = beginTerminalInertBatch(
        vm,
        helpers,
        events,
        lastUlid,
        true
      );
      const doneEvents = new Uint8Array(events.length);
      let maxIterations = 100;
      let madeProgress: boolean;
      do {
        // Propagate local rejections through async wrappers before replay can
        // resolve a competing promise from history.
        let batch: number;
        do {
          batch = vm.executePendingJobs();
        } while (batch > 0);
        madeProgress = await processEvents(
          vm,
          serde,
          helpers,
          events,
          doneEvents,
          advanceClock,
          () => lastUlid,
          inert,
          options.encryptionKey
        );
        do {
          batch = vm.executePendingJobs();
          if (batch > 0) madeProgress = true;
        } while (batch > 0);
      } while (madeProgress && --maxIterations > 0);
      endTerminalInertBatch(
        vm,
        helpers,
        inert,
        lastUlid,
        options.requireEventClaims
      );
      if (madeProgress && maxIterations === 0) {
        // The drain loop hit its bound while still making progress:
        // proceeding as if it converged would present as a mysterious
        // suspension or replay divergence. Make the giving-up visible so
        // a wedge is attributable to this bound rather than a mystery.
        runtimeLogger.warn(
          'QuickJS runtime: event drain loop hit its iteration bound before reaching a fixed point',
          {
            workflowRunId: workflowRun.runId,
            eventCount: events.length,
          }
        );
      }
    }
    const replayMs = Math.round(performance.now() - replayStart);

    // ---- Check result ----
    return makeLiveSession(
      vm,
      serde,
      interruptBudget,
      advanceClock,
      () => ({
        rngDraws,
        lastUlid,
        clockMs: vmNowMs,
        engineVersion: options.compactEngine?.version ?? quickjsWasiVersion,
      }),
      () => (compactRealm ? 0 : exportSerdeRoot(vm, serdeRoot)),
      historicalAttributeIds,
      () => lastUlid,
      () => clockReads,
      options.requireEventClaims,
      options.encryptionKey,
      {
        wasmCompileMs,
        baseline: baselineMode,
        baselineMs,
        vmBootMs,
        replayMs,
        eventsReplayed: events.length,
      },
      compactRealm && (() => compactRealm.checkpoint.write(serdeRoot))
    );
  } catch (err) {
    try {
      vm.dispose();
    } catch {
      // Already disposed by a terminal path, so ignore.
    }
    throw err;
  }
}

/** Session wrapper for a result whose VM is already settled/disposed. */
function makeSettledSession(
  result: QuickJSRuntimeResult
): QuickJSWorkflowSession {
  return {
    linearMemoryBytes: 0,
    result,
    continueWithEvents: () => {
      throw new Error(
        'QuickJS workflow session is settled — continueWithEvents is only valid while suspended'
      );
    },
    snapshot: () => {
      throw new Error(
        'QuickJS workflow session is settled — snapshot is only valid while suspended'
      );
    },
    memoryUsage: () => {
      throw new Error(
        'QuickJS workflow session is settled — memoryUsage is only valid while suspended'
      );
    },
    clockReads: () => 0,
    openHooks: () => {
      throw new Error(
        'QuickJS workflow session is settled — openHooks is only valid while suspended'
      );
    },
    dispose: () => {},
  };
}

/**
 * Evaluate the VM's state and wrap it in a live session. While suspended,
 * the VM stays alive so `continueWithEvents` can resume it in place;
 * terminal states dispose the VM immediately (inside checkWorkflowState).
 */
function makeLiveSession(
  vm: QuickJS,
  serde: QuickJSSerde,
  interruptBudget: InterruptBudget,
  advanceClock: (ms: number, phase?: 'read' | 'deliver') => void,
  /**
   * Deterministic-state accessor for snapshot saves: the PRNG draw
   * count, the monotonic ULID factory's last output, and the serde
   * capture root's export token (exported lazily — only snapshot saves
   * pay for it). See {@link QuickJSWorkflowSession.snapshot}.
   */
  getSnapshotState: () => {
    rngDraws: number;
    lastUlid: string | undefined;
    clockMs: number;
    engineVersion: string;
  },
  pinSerdeRoot: () => number,
  historicalAttributeIds: Set<string>,
  /** The last correlation-id ULID the VM drew (see isConsumedTerminal). */
  getLastUlid: () => string | undefined,
  /** See {@link QuickJSWorkflowSession.clockReads}. */
  getClockReads: () => number,
  requireEventClaims?: boolean,
  encryptionKey?: DecryptionKey,
  phases?: QuickJSStartupPhases,
  writeCompactCheckpoint?: () => Uint8Array
): QuickJSWorkflowSession {
  const result = checkWorkflowState(vm, serde, { keepAliveOnSuspend: true });
  let alive = !!result.suspended;

  const session: QuickJSWorkflowSession = {
    inlineState: serde.inlineState,
    parkLive() {
      if (!alive) throw new Error('Cannot park a settled QuickJS session');
      encryptionKey = undefined;
      return getSnapshotState();
    },
    async resumeLive(key, delta) {
      if (!alive) throw new Error('Cannot resume a settled QuickJS session');
      interruptBudget.start = Date.now();
      encryptionKey = key;
      serde.installProcessEnv(process.env);
      // The first delivery's startup timings do not describe this delivery.
      session.phases = undefined;
      await session.continueWithEvents(delta);
    },
    get linearMemoryBytes() {
      // Allocator counters can shrink; snapshots include all WASM pages.
      return alive ? vm.getLinearMemorySize() : 0;
    },
    result,
    ...(phases ? { phases } : {}),
    async continueWithEvents(
      newEvents: Event[]
    ): Promise<QuickJSRuntimeResult> {
      if (!alive) {
        throw new Error(
          'QuickJS workflow session is not alive — continueWithEvents is only valid while suspended'
        );
      }
      // Fresh execution burst: the interrupt budget bounds VM compute,
      // not wall time spent waiting on inline steps between bursts.
      interruptBudget.start = Date.now();
      for (const event of newEvents) {
        if (
          event.eventType === 'attr_set' &&
          event.correlationId !== undefined
        ) {
          historicalAttributeIds.add(event.correlationId);
        }
      }

      {
        using helpers = openReplayHelpers(vm);
        const inert = beginTerminalInertBatch(
          vm,
          helpers,
          newEvents,
          getLastUlid(),
          false
        );
        const doneEvents = new Uint8Array(newEvents.length);
        let maxIterations = 100;
        let madeProgress: boolean;
        do {
          // Match initial replay: already-queued jobs precede event delivery.
          let batch: number;
          do {
            batch = vm.executePendingJobs();
          } while (batch > 0);
          madeProgress = await processEvents(
            vm,
            serde,
            helpers,
            newEvents,
            doneEvents,
            advanceClock,
            getLastUlid,
            inert,
            encryptionKey
          );
          do {
            batch = vm.executePendingJobs();
            if (batch > 0) madeProgress = true;
          } while (batch > 0);
        } while (madeProgress && --maxIterations > 0);
        endTerminalInertBatch(
          vm,
          helpers,
          inert,
          getLastUlid(),
          requireEventClaims
        );
      }

      const next = checkWorkflowState(vm, serde, {
        keepAliveOnSuspend: true,
      });
      if (!next.suspended) alive = false;
      session.result = next;
      return next;
    },
    snapshot(): {
      data: Uint8Array;
      rngDraws: number;
      lastUlid: string | undefined;
      serdeRootPtr: number;
      clockMs: number;
      engineVersion: string;
    } {
      if (!alive) {
        throw new Error(
          'QuickJS workflow session is not alive — snapshot is only valid while suspended'
        );
      }
      // Export the serde root BEFORE capturing memory: exporting pins
      // the handle's box in a survival table that must be part of the
      // image for a restore's adoptSerdeRoot to find it.
      const state = {
        ...getSnapshotState(),
        serdeRootPtr: writeCompactCheckpoint ? 0 : pinSerdeRoot(),
      };
      const data = writeCompactCheckpoint
        ? writeCompactCheckpoint()
        : vm.snapshotBytes();
      return { data, ...state };
    },
    memoryUsage(): QuickJSMemoryUsage {
      if (!alive) {
        throw new Error(
          'QuickJS workflow session is not alive — memoryUsage is only valid while suspended'
        );
      }
      return vm.getMemoryUsage();
    },
    clockReads(): number {
      return getClockReads();
    },
    openHooks(): QuickJSOpenHook[] {
      if (!alive) {
        throw new Error(
          'QuickJS workflow session is not alive — openHooks is only valid while suspended'
        );
      }
      using table = vm.global.getProp('__replayHelpers');
      using open = table.getProp('openHooks');
      using h = vm.callFunction(open, vm.undefined);
      return vm.dump(h) as QuickJSOpenHook[];
    },
    dispose(): void {
      if (alive) {
        alive = false;
        try {
          vm.dispose();
        } catch {
          // Already disposed, so ignore.
        }
      }
    },
  };
  return session;
}

// ---- Event Processing ----

interface ReplayHelpers extends Disposable {
  claimLiveStep: JSValueHandle;
  claim: JSValueHandle;
  isSettled: JSValueHandle;
  hasResolver: JSValueHandle;
  markCreated: JSValueHandle;
  resolveAndMark: JSValueHandle;
  resolveJsonAndMark: JSValueHandle;
  rejectAndMark: JSValueHandle;
  rejectLegacyErrorAndMark: JSValueHandle;
  bufferValueAndMark: JSValueHandle;
  bufferJsonAndMark: JSValueHandle;
  bufferLegacyErrorAndMark: JSValueHandle;
  resolveUndefinedOrBuffer: JSValueHandle;
  hookCheckState: JSValueHandle;
  deliverAbort: JSValueHandle;
  deliverHook: JSValueHandle;
  deliverRate: JSValueHandle;
  deliverLock: JSValueHandle;
  deliverLockReleased: JSValueHandle;
  deliverHookConflict: JSValueHandle;
  deliverHookCreated: JSValueHandle;
  deliverHookForceClaimed: JSValueHandle;
  deliverHookDisposedOwn: JSValueHandle;
  beginTerminalInert: JSValueHandle;
  endTerminalInert: JSValueHandle;
  // Reusable constant string handles across the entire batch.
  /**
   * `hook` and `hook_dispose` pending ops share a correlationId, so a
   * `hook_disposed` event passes this type to `markCreated` to mark the
   * dispose op rather than the hook op.
   */
  hookDisposeStr: JSValueHandle;
  resolveValueStr: JSValueHandle;
  rejectValueStr: JSValueHandle;
  modeValueHandle: JSValueHandle;
  modeJsonHandle: JSValueHandle;
  modeUndefinedHandle: JSValueHandle;
  modeErrorHandle: JSValueHandle;
}

function hasCurrentReplayHelpers(table: JSValueHandle): boolean {
  if (table.isUndefined) return false;
  using hash = table.getProp('sourceHash');
  return hash.isString && hash.toString() === REPLAY_HELPERS_HASH;
}

/**
 * Borrow handles to the VM's precompiled `globalThis.__replayHelpers` table
 * for one event-drain batch. Disposed deterministically via `using` before
 * `vm.snapshotBytes()` or `vm.dispose()` is ever called. Lazily installs the
 * helpers when restoring an older snapshot that predates them.
 */
function openReplayHelpers(vm: QuickJS): ReplayHelpers {
  let table = vm.global.getProp('__replayHelpers');
  if (!hasCurrentReplayHelpers(table)) {
    table.dispose();
    vm.evalCode(REPLAY_HELPERS_JS, 'replay-helpers.js').dispose();
    table = vm.global.getProp('__replayHelpers');
  }
  const handles: JSValueHandle[] = [table];
  const get = (name: string): JSValueHandle => {
    const h = table.getProp(name);
    handles.push(h);
    return h;
  };
  const str = (value: string): JSValueHandle => {
    const h = vm.newString(value);
    handles.push(h);
    return h;
  };
  const num = (value: number): JSValueHandle => {
    const h = vm.newNumber(value);
    handles.push(h);
    return h;
  };
  try {
    return {
      claim: get('claim'),
      claimLiveStep: get('claimLiveStep'),
      isSettled: get('isSettled'),
      hasResolver: get('hasResolver'),
      markCreated: get('markCreated'),
      resolveAndMark: get('resolveAndMark'),
      resolveJsonAndMark: get('resolveJsonAndMark'),
      rejectAndMark: get('rejectAndMark'),
      rejectLegacyErrorAndMark: get('rejectLegacyErrorAndMark'),
      bufferValueAndMark: get('bufferValueAndMark'),
      bufferJsonAndMark: get('bufferJsonAndMark'),
      bufferLegacyErrorAndMark: get('bufferLegacyErrorAndMark'),
      resolveUndefinedOrBuffer: get('resolveUndefinedOrBuffer'),
      hookCheckState: get('hookCheckState'),
      deliverAbort: get('deliverAbort'),
      deliverHook: get('deliverHook'),
      deliverRate: get('deliverRate'),
      deliverLock: get('deliverLock'),
      deliverLockReleased: get('deliverLockReleased'),
      deliverHookConflict: get('deliverHookConflict'),
      deliverHookCreated: get('deliverHookCreated'),
      deliverHookForceClaimed: get('deliverHookForceClaimed'),
      deliverHookDisposedOwn: get('deliverHookDisposedOwn'),
      beginTerminalInert: get('beginTerminalInert'),
      endTerminalInert: get('endTerminalInert'),
      hookDisposeStr: str('hook_dispose'),
      resolveValueStr: str('resolve_value'),
      rejectValueStr: str('reject_value'),
      modeValueHandle: num(0),
      modeJsonHandle: num(1),
      modeUndefinedHandle: num(2),
      modeErrorHandle: num(3),
      [Symbol.dispose]() {
        for (let i = handles.length - 1; i >= 0; i--) {
          handles[i].dispose();
        }
      },
    };
  } catch (err) {
    for (let i = handles.length - 1; i >= 0; i--) {
      handles[i].dispose();
    }
    throw err;
  }
}

function callBool(
  vm: QuickJS,
  fn: JSValueHandle,
  ...args: JSValueHandle[]
): boolean {
  using res = vm.callFunction(fn, vm.undefined, ...args);
  return res.toBoolean();
}

function callNumber(
  vm: QuickJS,
  fn: JSValueHandle,
  ...args: JSValueHandle[]
): number {
  using res = vm.callFunction(fn, vm.undefined, ...args);
  return vm.dump(res) as number;
}

/** Whether the workflow function has returned or thrown. */
function workflowSettled(vm: QuickJS, helpers: ReplayHelpers): boolean {
  return callBool(vm, helpers.isSettled);
}

function drainMicrotasks(vm: QuickJS): void {
  let b: number;
  do {
    b = vm.executePendingJobs();
  } while (b > 0);
}

async function processEvents(
  vm: QuickJS,
  serde: QuickJSSerde,
  helpers: ReplayHelpers,
  events: Event[],
  doneEvents: Uint8Array,
  advanceClock: (ms: number, phase?: 'read' | 'deliver') => void,
  /** The last correlation-id ULID this VM drew (see isConsumedTerminal). */
  getLastUlid: () => string | undefined,
  /** This batch's terminal-inert facts (see beginTerminalInertBatch). */
  inert: TerminalInertBatch,
  encryptionKey?: DecryptionKey
): Promise<boolean> {
  // Whether the event before this one resolved something in the VM, and
  // whether any event of this pass did.
  let resolved = false;
  let anyResolved = false;
  // Once the workflow function has returned or thrown, the run consumes
  // nothing more: the rule the node:vm engine follows, whose replay ends
  // there. Work the function left running (an unawaited loop over a hook)
  // must not take a later event, or it could change the returned value,
  // which the host reads by reference after the pass. Only a delivery can
  // settle the function, so it is checked after each one, and on entry for
  // a pass that scans the batch again.
  let settled = workflowSettled(vm, helpers);
  const debugOn = Boolean(process.env.DEBUG);
  const firstPass = !inert.scanned;
  inert.scanned = true;
  let liveStep: string | undefined;
  let stepName: string | undefined;

  for (let index = 0; index < events.length; index++) {
    if (doneEvents[index] === 1) continue;
    const event = events[index];
    if (resolved) {
      anyResolved = true;
      resolved = false;
      settled = workflowSettled(vm, helpers);
    }
    const cid = event.correlationId;
    using cidHandle = cid ? vm.newString(cid) : undefined;
    // A rescan may release an op as soon as it marks its creation. Check
    // all early events for that id first, while its identity is still live.
    if (cid && inert.unclaimed) {
      const early = inert.unclaimed.get(cid);
      if (early?.every((e) => checkReplayClaim(vm, helpers, e, cidHandle))) {
        inert.unclaimed.delete(cid);
      }
    }
    if (settled) {
      // Inert for the workflow. The pending-op bookkeeping still applies,
      // as for an entity's events after its terminal one below.
      if (cidHandle && !isSealedNoopEvent(event)) {
        const marked = callBool(vm, helpers.markCreated, cidHandle);
        if (event.eventType === 'hook_disposed') {
          const markedDispose = callBool(
            vm,
            helpers.markCreated,
            cidHandle,
            helpers.hookDisposeStr
          );
          if (marked && markedDispose) doneEvents[index] = 1;
        } else if (marked) {
          doneEvents[index] = 1;
        }
      } else {
        doneEvents[index] = 1;
      }
      continue;
    }
    // A sealed-log noop occupies a slot whose writer died; the run never
    // observed it. Step over it BEFORE the clock line below, not at the
    // switch: its `createdAt` is the sealer's wall clock and can postdate
    // every real event around it, so advancing to it would leak the sealer's
    // schedule into replay. Because the clock is monotonic, every later
    // Date.now() in the run with it. That would make a log whose hole was
    // sealed replay differently from the same log whose hole its own writer
    // filled, and differently from this log on the node:vm engine, whose
    // `EventsConsumer` skips noops without ever delivering them. Same rule,
    // both engines, one predicate.
    if (isSealedNoopEvent(event)) {
      doneEvents[index] = 1;
      continue;
    }

    // Legacy runs advance on read. Delivery-clock runs only remember the
    // timestamp here, for a possible buffered outcome.
    advanceClock(+event.createdAt, 'read');

    if (!cid || !cidHandle) {
      if (!checkReplayClaim(vm, helpers, event, undefined)) {
        throw unclaimedEvent(event);
      }
      doneEvents[index] = 1;
      continue;
    }

    // Terminal-inert, the rule `EventsConsumer` applies on the node:vm
    // engine: once an entity's terminal event (step outcome, wait
    // completion, hook disposal, workflow attribute write) is in the log,
    // every event AFTER it under the same correlation id is inert. The test
    // is a log position, not "this VM has seen the terminal": the fixed-point
    // loop re-scans the same batch, and the entity's earlier events must
    // still reach `markCreated` on a re-scan (a terminal buffered before the
    // VM called the step leaves the step's pending op to be marked then).
    // That is also why an event joins `doneEvents` only once its op is
    // marked created.
    const terminalIndex = inert.firstTerminalIndex.get(cid);
    if (
      inert.closedBefore.has(cid) ||
      (terminalIndex !== undefined && index > terminalIndex)
    ) {
      // Inert for the workflow, but the pending-op bookkeeping still
      // applies: an op under this id has its creation in the log either
      // way.
      const marked = callBool(vm, helpers.markCreated, cidHandle);
      if (event.eventType === 'hook_disposed') {
        const markedDispose = callBool(
          vm,
          helpers.markCreated,
          cidHandle,
          helpers.hookDisposeStr
        );
        if (marked && markedDispose) doneEvents[index] = 1;
      } else if (marked) {
        doneEvents[index] = 1;
      }
      continue;
    }

    const eventData =
      'eventData' in event
        ? (event.eventData as Record<string, unknown>)
        : undefined;
    // Adjacent records for one live step need one guest call. Do not
    // coalesce across a delivery, a name change, or a buffered claim.
    const step = firstPass && event.eventType.startsWith('step_');
    const name =
      typeof eventData?.stepName === 'string' ? eventData.stepName : undefined;
    if (
      !step ||
      cid !== liveStep ||
      (name !== undefined && name !== stepName)
    ) {
      liveStep = undefined;
      if (step && !inert.unclaimed?.has(cid)) {
        using expected = name !== undefined ? vm.newString(name) : undefined;
        if (
          callBool(
            vm,
            helpers.claimLiveStep,
            cidHandle,
            expected ?? vm.undefined
          )
        ) {
          liveStep = cid;
          stepName = name;
        }
      }
    }
    if (
      firstPass &&
      liveStep === undefined &&
      !checkReplayClaim(vm, helpers, event, cidHandle)
    ) {
      inert.unclaimed ??= new Map();
      const group = inert.unclaimed.get(cid);
      if (group) group.push(event);
      else inert.unclaimed.set(cid, [event]);
    }
    switch (event.eventType) {
      case 'step_completed': {
        const hasResolver =
          liveStep !== undefined ||
          callBool(vm, helpers.hasResolver, cidHandle);
        liveStep = undefined;
        const rawOutput = eventData?.result ?? eventData?.output;
        if (hasResolver) {
          advanceClock(+event.createdAt, 'deliver');
          let marked: boolean;
          if (rawOutput instanceof Uint8Array) {
            if (debugOn) {
              runtimeLogger.debug('QuickJS runtime: step result raw', {
                correlationId: cid,
                rawPrefix: debugTextDecoder.decode(rawOutput.subarray(0, 4)),
                rawByteLength: rawOutput.byteLength,
                isBuffer: Buffer.isBuffer(rawOutput),
              });
            }
            const decryptedOutput = await prepareBytesForVM(
              rawOutput,
              encryptionKey
            );
            if (debugOn) {
              runtimeLogger.debug('QuickJS runtime: step result decrypted', {
                correlationId: cid,
                prefix: debugTextDecoder.decode(decryptedOutput.subarray(0, 4)),
                byteLength: decryptedOutput.byteLength,
              });
            }
            using valueHandle = serde.deserialize(decryptedOutput);
            marked = callBool(
              vm,
              helpers.resolveAndMark,
              cidHandle,
              valueHandle
            );
          } else {
            if (debugOn) {
              runtimeLogger.debug('QuickJS runtime: step result non-binary', {
                correlationId: cid,
                type: typeof rawOutput,
                isNull: rawOutput === null,
                isUndefined: rawOutput === undefined,
                constructor: rawOutput?.constructor?.name,
              });
            }
            if (rawOutput === undefined) {
              marked = callBool(
                vm,
                helpers.resolveAndMark,
                cidHandle,
                vm.undefined
              );
            } else {
              using jsonHandle = vm.newString(JSON.stringify(rawOutput));
              marked = callBool(
                vm,
                helpers.resolveJsonAndMark,
                cidHandle,
                jsonHandle
              );
            }
          }
          resolved = true;
          drainMicrotasks(vm);
          if (marked) doneEvents[index] = 1;
        } else if (!isConsumedTerminal(cid, getLastUlid())) {
          // No resolver yet, so buffer the prepared outcome so the promise
          // settles the moment the VM constructs it (see __terminalBuffer
          // in the bootstrap). Without this, the live-continuation path
          // (which scans each delta exactly once) drops the terminal and
          // the await never settles. Bytes are deserialized into a VM value
          // NOW by the host serde, the same path as the resolver branch.
          let marked: boolean;
          if (rawOutput instanceof Uint8Array) {
            const decryptedOutput = await prepareBytesForVM(
              rawOutput,
              encryptionKey
            );
            using valueHandle = serde.deserialize(decryptedOutput);
            marked = callBool(
              vm,
              helpers.bufferValueAndMark,
              cidHandle,
              helpers.resolveValueStr,
              valueHandle
            );
          } else if (rawOutput === undefined) {
            marked = callBool(
              vm,
              helpers.bufferValueAndMark,
              cidHandle,
              helpers.resolveValueStr,
              vm.undefined
            );
          } else {
            using jsonHandle = vm.newString(JSON.stringify(rawOutput));
            marked = callBool(
              vm,
              helpers.bufferJsonAndMark,
              cidHandle,
              jsonHandle
            );
          }
          if (marked) doneEvents[index] = 1;
        } else {
          callBool(vm, helpers.markCreated, cidHandle);
          doneEvents[index] = 1;
        }
        break;
      }
      case 'step_failed': {
        const hasResolver =
          liveStep !== undefined ||
          callBool(vm, helpers.hasResolver, cidHandle);
        liveStep = undefined;
        if (hasResolver) {
          advanceClock(+event.createdAt, 'deliver');
          let marked: boolean;
          const errorData = eventData?.error;
          if (errorData instanceof Uint8Array) {
            // Modern path (post-#1851): the step handler dehydrated the
            // thrown value through the first-class error pipeline, so the
            // workflow catch sees a properly typed Error subclass with the
            // original message, stack and cause chain.
            const decrypted = await prepareBytesForVM(errorData, encryptionKey);
            using errorHandle = serde.deserialize(decrypted);
            marked = callBool(
              vm,
              helpers.rejectAndMark,
              cidHandle,
              errorHandle
            );
          } else {
            // Legacy path: pre-pipeline events stored error as
            // `{ message, stack, code }`. Reconstruct a FatalError so
            // workflow catch can detect it via FatalError.is(), matching
            // the original V1 step handler behavior.
            const isErrorObject =
              typeof errorData === 'object' && errorData !== null;
            const msg = isErrorObject
              ? (((errorData as Record<string, unknown>).message as string) ??
                'Step failed')
              : typeof errorData === 'string'
                ? errorData
                : 'Step failed';
            const errorStack =
              (isErrorObject
                ? (errorData as Record<string, unknown>).stack
                : undefined) ?? (eventData?.stack as string | undefined);
            using msgHandle = vm.newString(msg);
            using stackHandle = errorStack
              ? vm.newString(String(errorStack))
              : undefined;
            marked = callBool(
              vm,
              helpers.rejectLegacyErrorAndMark,
              cidHandle,
              msgHandle,
              stackHandle ?? vm.undefined
            );
          }
          resolved = true;
          drainMicrotasks(vm);
          if (marked) doneEvents[index] = 1;
        } else if (!isConsumedTerminal(cid, getLastUlid())) {
          let marked: boolean;
          const errorData = eventData?.error;
          if (errorData instanceof Uint8Array) {
            const decrypted = await prepareBytesForVM(errorData, encryptionKey);
            using errorHandle = serde.deserialize(decrypted);
            marked = callBool(
              vm,
              helpers.bufferValueAndMark,
              cidHandle,
              helpers.rejectValueStr,
              errorHandle
            );
          } else {
            const isErrorObject =
              typeof errorData === 'object' && errorData !== null;
            const msg = isErrorObject
              ? (((errorData as Record<string, unknown>).message as string) ??
                'Step failed')
              : typeof errorData === 'string'
                ? errorData
                : 'Step failed';
            const errorStack =
              (isErrorObject
                ? (errorData as Record<string, unknown>).stack
                : undefined) ?? (eventData?.stack as string | undefined);
            using msgHandle = vm.newString(msg);
            using stackHandle = errorStack
              ? vm.newString(String(errorStack))
              : undefined;
            marked = callBool(
              vm,
              helpers.bufferLegacyErrorAndMark,
              cidHandle,
              msgHandle,
              stackHandle ?? vm.undefined
            );
          }
          if (marked) doneEvents[index] = 1;
        } else {
          callBool(vm, helpers.markCreated, cidHandle);
          doneEvents[index] = 1;
        }
        break;
      }
      case 'wait_completed': {
        const consumed = isConsumedTerminal(cid, getLastUlid());
        const bits = callNumber(
          vm,
          helpers.resolveUndefinedOrBuffer,
          cidHandle,
          consumed ? vm.false : vm.true,
          vm.true
        );
        if ((bits & 1) !== 0) {
          advanceClock(+event.createdAt, 'deliver');
          resolved = true;
          drainMicrotasks(vm);
          if ((bits & 2) !== 0) doneEvents[index] = 1;
        } else if ((bits & 2) !== 0 || consumed) {
          doneEvents[index] = 1;
        }
        break;
      }
      case 'rate_created':
      case 'rate_acquired':
      case 'rate_failed': {
        // experimental_rateLimit(): the call settles on the event the World
        // committed for it, in log order (this engine drains the VM after
        // each event, which orders it as the node:vm engine's step-kind
        // delivery barrier does). A waiting rate_created records the slot
        // on the call's op, so the entrypoint treats it as an open wait;
        // a call reserved again past its grace gets the newest one.
        const key = eventData?.key as string | undefined;
        const acquireAt = eventData?.acquireAt as Date | string | undefined;
        const acquireAtIso =
          acquireAt === undefined
            ? undefined
            : new Date(acquireAt).toISOString();
        const createdSlot =
          event.eventType === 'rate_created' && event.eventId
            ? eventIdToSlot(event.eventId)
            : null;
        const consumed = isConsumedTerminal(cid, getLastUlid());
        using typeHandle = vm.newString(event.eventType);
        using keyHandle = key !== undefined ? vm.newString(key) : undefined;
        using acquireAtHandle =
          acquireAtIso !== undefined ? vm.newString(acquireAtIso) : undefined;
        using slotHandle =
          createdSlot !== null ? vm.newNumber(createdSlot) : undefined;
        const bits = callNumber(
          vm,
          helpers.deliverRate,
          cidHandle,
          typeHandle,
          keyHandle ?? vm.undefined,
          acquireAtHandle ?? vm.undefined,
          slotHandle ?? vm.null,
          consumed ? vm.false : vm.true
        );
        if ((bits & 1) !== 0) {
          advanceClock(+event.createdAt, 'deliver');
          resolved = true;
          drainMicrotasks(vm);
          if ((bits & 2) !== 0) doneEvents[index] = 1;
        } else if (
          event.eventType !== 'rate_created' &&
          ((bits & 2) !== 0 || consumed)
        ) {
          doneEvents[index] = 1;
        }
        break;
      }
      case 'lock_created':
      case 'lock_acquired':
      case 'lock_failed': {
        // experimental_lock(): the call settles on the event the World
        // committed for it, in log order, as a rate limit call does. A
        // waiting lock_created records its backstop and slot on the call's
        // op, so the entrypoint treats it as an open wait; lock_acquired
        // resolves the call with its slot, lock_failed rejects it (see
        // `deliverLock` in REPLAY_HELPERS_JS).
        const retryAt = eventData?.retryAt as Date | string | undefined;
        const leaseExpiresAt = eventData?.leaseExpiresAt as
          | Date
          | string
          | undefined;
        const consumed = isConsumedTerminal(cid, getLastUlid());
        using typeHandle = vm.newString(event.eventType);
        using dataHandle = vm.newString(
          JSON.stringify({
            key: (eventData?.key as string | undefined) ?? null,
            retryAt:
              retryAt === undefined ? null : new Date(retryAt).toISOString(),
            createdSlot:
              event.eventType === 'lock_created' && event.eventId
                ? eventIdToSlot(event.eventId)
                : null,
            fencingToken: eventData?.fencingToken ?? null,
            leaseExpiresAt:
              leaseExpiresAt === undefined
                ? null
                : new Date(leaseExpiresAt).toISOString(),
            // The release of a held slot names its lock_acquired by log slot.
            acquiredSlot:
              event.eventType === 'lock_acquired' && event.eventId
                ? eventIdToSlot(event.eventId)
                : null,
            reason: (eventData?.reason as string | undefined) ?? null,
            concurrency: eventData?.concurrency ?? null,
            maxConcurrency:
              (eventData?.maxConcurrency as number | undefined) ?? null,
          })
        );
        const bits = callNumber(
          vm,
          helpers.deliverLock,
          cidHandle,
          typeHandle,
          dataHandle,
          consumed ? vm.false : vm.true
        );
        if ((bits & 1) !== 0) {
          advanceClock(+event.createdAt, 'deliver');
          resolved = true;
          drainMicrotasks(vm);
          if ((bits & 2) !== 0) doneEvents[index] = 1;
        } else if (
          event.eventType !== 'lock_created' &&
          ((bits & 2) !== 0 || consumed)
        ) {
          doneEvents[index] = 1;
        }
        break;
      }
      case 'lock_released': {
        // The release of a held slot settles on its own resolver
        // (`lock_release:<id>`), with what the World recorded (see
        // `deliverLockReleased` in REPLAY_HELPERS_JS).
        using tokenHandle =
          typeof eventData?.fencingToken === 'number'
            ? vm.newNumber(eventData.fencingToken)
            : undefined;
        const bits = callNumber(
          vm,
          helpers.deliverLockReleased,
          cidHandle,
          tokenHandle ?? vm.null,
          (eventData?.released as boolean | undefined) === false
            ? vm.false
            : vm.true,
          (eventData?.leaseExpired as boolean | undefined) === true
            ? vm.true
            : vm.false
        );
        if ((bits & 1) !== 0) {
          advanceClock(+event.createdAt, 'deliver');
          resolved = true;
          drainMicrotasks(vm);
        }
        if ((bits & 2) !== 0) doneEvents[index] = 1;
        break;
      }
      case 'attr_set': {
        // Only workflow-written attribute events resolve a pending
        // setAttributes() promise; step/system writers share no
        // correlationIds with VM resolvers, so the guard is defensive.
        const writer = (eventData?.writer as { type?: string } | undefined)
          ?.type;
        if (writer !== 'workflow') {
          doneEvents[index] = 1;
          break;
        }
        const consumed = isConsumedTerminal(cid, getLastUlid());
        const bits = callNumber(
          vm,
          helpers.resolveUndefinedOrBuffer,
          cidHandle,
          consumed ? vm.false : vm.true
        );
        if ((bits & 1) !== 0) {
          resolved = true;
          drainMicrotasks(vm);
          if ((bits & 2) !== 0) doneEvents[index] = 1;
        } else if ((bits & 2) !== 0 || consumed) {
          doneEvents[index] = 1;
        }
        break;
      }
      case 'hook_received': {
        // `hookCheckState` first skips an event already processed (delivered
        // or buffered) within this invocation, which prevents double
        // delivery when the outer loop re-scans events.
        //
        // Then resilient-resume dedup (parity with the node engine's
        // EventsConsumer in workflow/hook.ts): two hook_received rows for
        // ONE resume attempt share a client-minted `resumeId` (a duplicate
        // can be committed when the materialization fallback races a
        // delayed direct write, since hook_received has no storage
        // uniqueness constraint). Only the first-in-log occurrence is
        // delivered. The seen set lives in the VM heap so it is
        // deterministic per replay and survives event re-scans within the
        // invocation. Events without a resumeId (older SDKs) are never
        // deduped. Top-level event.resumeId is the canonical location (the
        // backend hoists it to a first-class column); the nested
        // eventData.resumeId form is a deprecated legacy fallback.
        const resumeId =
          (event as { resumeId?: unknown }).resumeId ??
          (eventData as { resumeId?: unknown } | undefined)?.resumeId;
        using eventIdHandle = event.eventId
          ? vm.newString(event.eventId)
          : undefined;
        using resumeIdHandle =
          typeof resumeId === 'string' ? vm.newString(resumeId) : undefined;
        const state = callNumber(
          vm,
          helpers.hookCheckState,
          cidHandle,
          eventIdHandle ?? vm.undefined,
          resumeIdHandle ?? vm.undefined
        );
        if (state >= 4) {
          if (debugOn) {
            if ((state & 7) === 5) {
              runtimeLogger.debug(
                'QuickJS runtime: duplicate hook_received for the same resume attempt, dropping',
                { correlationId: cid, eventId: event.eventId, resumeId }
              );
            } else {
              runtimeLogger.debug(
                'QuickJS runtime: hook_received already processed',
                { correlationId: cid, eventId: event.eventId }
              );
            }
          }
          if (event.eventId && (state & 8) !== 0) doneEvents[index] = 1;
          break;
        }
        if (state === 1 || state === 2)
          advanceClock(+event.createdAt, 'deliver');
        if (state === 1) {
          // Abort delivery: hook_received for an AbortController's system
          // hook flips the registered signal instead of resolving a promise.
          // The payload is the dehydrated `{ aborted: true, reason }` object.
          // `deliverAbort` also clears the pending op's abortRequested
          // marker, as the abort is durably recorded (the workflow's own
          // abort() call can set the flag before this event is processed
          // when it happens later in replay order, and hook_received events
          // are not unique per correlationId).
          const rawAbortPayload = eventData?.payload;
          let marked: boolean;
          if (rawAbortPayload instanceof Uint8Array) {
            const decrypted = await prepareBytesForVM(
              rawAbortPayload,
              encryptionKey
            );
            using payloadHandle = serde.deserialize(decrypted);
            marked = callBool(
              vm,
              helpers.deliverAbort,
              cidHandle,
              eventIdHandle ?? vm.undefined,
              vm.true,
              payloadHandle
            );
          } else {
            marked = callBool(
              vm,
              helpers.deliverAbort,
              cidHandle,
              eventIdHandle ?? vm.undefined,
              vm.false,
              vm.undefined
            );
          }
          resolved = true;
          drainMicrotasks(vm);
          if (event.eventId && marked) doneEvents[index] = 1;
          break;
        }
        const hasResolver = state === 2;
        const rawPayload = eventData?.payload ?? eventData?.result;
        if (debugOn) {
          runtimeLogger.debug('QuickJS runtime: processing hook_received', {
            correlationId: cid,
            eventId: event.eventId,
            hasResolver,
            payloadType: typeof rawPayload,
            payloadIsUint8Array: rawPayload instanceof Uint8Array,
            payloadKeys:
              rawPayload && typeof rawPayload === 'object'
                ? Object.keys(rawPayload)
                : undefined,
          });
        }
        // With a resolver the payload settles the parked await; without one
        // it is buffered in the VM heap, and createHookPromise() drains the
        // buffer first (matching the node:vm engine's payloadsQueue). A
        // payload that cannot be decrypted or deserialized becomes an error
        // in the VM for the await that takes it, never an exception out of
        // replay.
        let marked: boolean;
        if (rawPayload instanceof Uint8Array) {
          let payloadHandle: JSValueHandle | undefined;
          let errName: string | undefined;
          let errMsg: string | undefined;
          try {
            const decryptedPayload = await prepareBytesForVM(
              rawPayload,
              encryptionKey
            );
            payloadHandle = serde.deserialize(
              decryptedPayload,
              event.eventId ? `hook:${event.eventId}` : undefined
            );
          } catch (error) {
            errName = error instanceof Error ? error.name : 'Error';
            errMsg = error instanceof Error ? error.message : String(error);
          }
          if (payloadHandle) {
            try {
              marked = callBool(
                vm,
                helpers.deliverHook,
                cidHandle,
                eventIdHandle ?? vm.undefined,
                hasResolver ? vm.true : vm.false,
                helpers.modeValueHandle,
                payloadHandle,
                vm.undefined,
                vm.undefined
              );
            } finally {
              payloadHandle.dispose();
            }
          } else {
            using nameHandle = vm.newString(errName ?? 'Error');
            using msgHandle = vm.newString(errMsg ?? 'Hydration error');
            marked = callBool(
              vm,
              helpers.deliverHook,
              cidHandle,
              eventIdHandle ?? vm.undefined,
              hasResolver ? vm.true : vm.false,
              helpers.modeErrorHandle,
              vm.undefined,
              nameHandle,
              msgHandle
            );
          }
        } else if (rawPayload === undefined) {
          marked = callBool(
            vm,
            helpers.deliverHook,
            cidHandle,
            eventIdHandle ?? vm.undefined,
            hasResolver ? vm.true : vm.false,
            helpers.modeUndefinedHandle,
            vm.undefined,
            vm.undefined,
            vm.undefined
          );
        } else {
          using jsonHandle = vm.newString(JSON.stringify(rawPayload));
          marked = callBool(
            vm,
            helpers.deliverHook,
            cidHandle,
            eventIdHandle ?? vm.undefined,
            hasResolver ? vm.true : vm.false,
            helpers.modeJsonHandle,
            jsonHandle,
            vm.undefined,
            vm.undefined
          );
        }
        if (hasResolver) {
          resolved = true;
          drainMicrotasks(vm);
        }
        if (event.eventId && marked) doneEvents[index] = 1;
        break;
      }
      case 'hook_conflict': {
        advanceClock(+event.createdAt, 'deliver');
        // Another workflow owns this hook token. Payload awaiters reject
        // with HookConflictError; getConflict() awaiters resolve with a
        // Run handle for the conflicting run (revived through the VM's
        // class registry so its methods are durable step proxies) or
        // reject with the error when no handle can be constructed,
        // mirroring the node:vm engine's hook.ts hook_conflict handling.
        const conflictToken = (eventData?.token as string) ?? 'unknown';
        const conflictingRunId = eventData?.conflictingRunId as
          | string
          | undefined;
        // A World that declined a forced creation ON PURPOSE (the run holding
        // the token predates involuntary disposal) marks the conflict; that
        // is the ordinary, catchable conflict. Unmarked, a conflict on a
        // forced hook means the World does not implement forcing at all.
        // Mirrors hook.ts.
        const forceRefusedReason = eventData?.forceRefusedReason as
          | string
          | undefined;
        using tokenHandle = vm.newString(conflictToken);
        using conflictRunHandle = conflictingRunId
          ? vm.newString(conflictingRunId)
          : undefined;
        const didSettle = callBool(
          vm,
          helpers.deliverHookConflict,
          cidHandle,
          tokenHandle,
          conflictRunHandle ?? vm.null,
          forceRefusedReason !== undefined ? vm.true : vm.false
        );
        if (didSettle) {
          resolved = true;
          drainMicrotasks(vm);
        }
        break;
      }
      case 'step_created':
      case 'step_started':
      case 'step_retrying':
      case 'wait_created': {
        if (
          liveStep !== undefined ||
          callBool(vm, helpers.markCreated, cidHandle)
        ) {
          doneEvents[index] = 1;
        }
        break;
      }
      case 'hook_created': {
        advanceClock(+event.createdAt, 'deliver');
        // Confirm creation for getConflict() awaiters: resolve them with
        // null (no conflict) once the event log proves the hook exists.
        const retentionRaw = eventData?.tokenRetentionUntil?.valueOf();
        const hasRetention = retentionRaw !== undefined;
        using retentionHandle =
          typeof retentionRaw === 'number'
            ? vm.newNumber(retentionRaw)
            : typeof retentionRaw === 'string'
              ? vm.newString(retentionRaw)
              : undefined;
        const bits = callNumber(
          vm,
          helpers.deliverHookCreated,
          cidHandle,
          hasRetention ? vm.true : vm.false,
          retentionHandle ?? vm.undefined
        );
        if ((bits & 1) !== 0) {
          resolved = true;
          drainMicrotasks(vm);
        }
        if ((bits & 2) !== 0) doneEvents[index] = 1;
        break;
      }
      case 'hook_disposed': {
        const claimedBy = eventData?.forceClaimedBy as
          | { runId?: string; hookId?: string }
          | undefined;
        if (claimedBy && typeof claimedBy.runId === 'string') {
          // Not this run's disposal: another run took the token
          // (experimental_force). Reject the parked awaiter, settle any
          // getConflict awaiters (the hook was registered; it just no longer
          // holds the token), and remember the error so every later await
          // rejects too, after the buffered payloads, which landed before
          // the takeover. Mirrors hook.ts. The takeover may have beaten a
          // cross-region creation's journal, so `deliverHookForceClaimed`
          // marks the `hook` op created too (a re-post would only be refused
          // by the World), along with the `hook_dispose` op.
          using fallbackTokenHandle = vm.newString(
            (eventData?.token as string) ?? ''
          );
          using claimedRunHandle = vm.newString(claimedBy.runId);
          using claimedHookHandle = claimedBy.hookId
            ? vm.newString(claimedBy.hookId)
            : undefined;
          const settledHook = callBool(
            vm,
            helpers.deliverHookForceClaimed,
            cidHandle,
            fallbackTokenHandle,
            claimedRunHandle,
            claimedHookHandle ?? vm.null
          );
          if (settledHook) {
            resolved = true;
            drainMicrotasks(vm);
          }
        } else if (callBool(vm, helpers.deliverHookDisposedOwn, cidHandle)) {
          // This run's own disposal is durable: once the VM's dispose op
          // is matched, nothing can await, create, or conflict the hook
          // again, so its ops and lifecycle state are released (an unmatched
          // event, where the VM has not reached dispose() yet, leaves them
          // for the re-scan that matches it).
          doneEvents[index] = 1;
        }
        break;
      }
    }
  }
  return anyResolved || resolved;
}

/**
 * The terminal-inert facts for one batch of events, which every scan of that
 * batch shares (the fixed-point loop re-scans a batch while it makes
 * progress, and must reach the same verdicts each time).
 *
 * - `firstTerminalIndex`: the position of the first terminal event per
 *   correlation id in this batch. An event after it is inert; an event
 *   before it is not, even on a re-scan that runs after the terminal settled
 *   the entity.
 * - `closedBefore`: the correlation ids whose terminal is in an EARLIER
 *   batch, so every event of this batch under them is inert. This is read
 *   from the VM heap when the batch begins (see `reflected` in
 *   REPLAY_HELPERS_JS), so it travels with a VM snapshot: a restored VM is
 *   fed only the events after the snapshot, and a straggler among them is
 *   recognized against a terminal it saw before.
 *
 * - `unclaimed`: events for operations the workflow has not reached yet.
 *   A later event can unblock the code that draws their id.
 *
 * These are host-side and live for one batch only. Nothing here grows with
 * the run's length.
 */
interface TerminalInertBatch {
  firstTerminalIndex: Map<string, number>;
  closedBefore: Set<string>;
  scanned?: boolean;
  unclaimed?: Map<string, Event[]>;
}

function unclaimedEvent(event: Event): ReplayDivergenceError {
  return new ReplayDivergenceError(
    `Replay could not consume event: eventType=${event.eventType}, correlationId=${event.correlationId}, eventId=${event.eventId}.`,
    { eventId: event.eventId }
  );
}

/** False means not drawn yet; a known but incompatible op cannot recover in this VM. */
function checkReplayClaim(
  vm: QuickJS,
  helpers: ReplayHelpers,
  event: Event,
  id: JSValueHandle | undefined
): boolean {
  const cid = event.correlationId;
  const type = event.eventType;
  const data =
    'eventData' in event
      ? (event.eventData as Record<string, unknown>)
      : undefined;
  let family: string;
  let identity: unknown;
  if (type.startsWith('step_')) {
    family = 'step';
    identity = data?.stepName;
  } else if (type.startsWith('hook_')) {
    family = 'hook';
    identity = data?.token;
  } else if (type.startsWith('wait_')) {
    family = 'wait';
    if (data?.resumeAt !== undefined) {
      const date = new Date(data.resumeAt as string);
      identity = Number.isFinite(+date) ? date.toISOString() : 'invalid date';
    }
  } else if (
    type === 'attr_set' &&
    event.eventData?.writer?.type === 'workflow'
  ) {
    family = 'attribute';
  } else return true;
  if (!id) return false;
  using kind = vm.newString(family);
  using expected =
    typeof identity === 'string' ? vm.newString(identity) : undefined;
  using result = vm.callFunction(
    helpers.claim,
    vm.undefined,
    id,
    kind,
    expected ?? vm.undefined,
    type === 'wait_created' ? vm.true : vm.false
  );
  if (result.isString) {
    throw new ReplayDivergenceError(
      `Replay divergence: ${type} for ${cid}: ${result.toString()}`,
      { eventId: event.eventId }
    );
  }
  return result.toBoolean();
}

const BEGIN_TERMINAL_BATCH = `(function(cids, lastUlid){${TERMINAL_STATE_JS}
        var record = globalThis.__unreflectedTerminals;
        if (record) for (var k in record) if (reflected(k)) delete record[k];
        var out = [];
        for (var i = 0; i < cids.length; i++) {
          if ((record && record[cids[i]]) || reflected(cids[i])) out.push(cids[i]);
        }
        return out;
      })`;

const END_TERMINAL_BATCH = `(function(cids, lastUlid){${TERMINAL_STATE_JS}
      for (var i = 0; i < cids.length; i++) {
        if (reflected(cids[i])) continue;
        (globalThis.__unreflectedTerminals = globalThis.__unreflectedTerminals || {})[cids[i]] = true;
      }
    })`;

/**
 * Starts a batch: finds each correlation id's first terminal event in it,
 * and asks the VM which ids were already closed by an earlier batch. Also
 * drops record entries the VM state reflects by now, which keeps the record
 * at the handful of entities whose terminal outran this VM. On a
 * fresh boot (`isFreshBoot === true`), no earlier batch exists so
 * `closedBefore` is guaranteed empty without crossing into WASM.
 */
function beginTerminalInertBatch(
  vm: QuickJS,
  helpers: ReplayHelpers,
  events: Event[],
  lastUlid: string | undefined,
  isFreshBoot: boolean
): TerminalInertBatch {
  const firstTerminalIndex = new Map<string, number>();
  const cids = isFreshBoot ? undefined : new Set<string>();
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const cid = event.correlationId;
    if (!cid || isSealedNoopEvent(event)) continue;
    cids?.add(cid);
    if (firstTerminalIndex.has(cid)) continue;
    const entityClass = classifyEntityEvent(event);
    if (
      entityClass !== undefined &&
      TERMINAL_EVENT_CLASSES.has(entityClass.eventClass)
    ) {
      firstTerminalIndex.set(cid, index);
    }
  }
  if (!cids || cids.size === 0) {
    return { firstTerminalIndex, closedBefore: new Set() };
  }
  using cidsJsonHandle = vm.newString(JSON.stringify([...cids]));
  using lastUlidHandle =
    lastUlid !== undefined ? vm.newString(lastUlid) : undefined;
  using closedHandle = vm.callFunction(
    helpers.beginTerminalInert,
    vm.undefined,
    cidsJsonHandle,
    lastUlidHandle ?? vm.null
  );
  const closed = vm.dump(closedHandle) as string[];
  return { firstTerminalIndex, closedBefore: new Set(closed) };
}

/**
 * Ends a batch: records each terminal it held that the VM state does not
 * reflect, so the next batch, or a VM restored from a snapshot taken now,
 * still treats its entity as closed.
 */
function endTerminalInertBatch(
  vm: QuickJS,
  helpers: ReplayHelpers,
  inert: TerminalInertBatch,
  lastUlid: string | undefined,
  requireEventClaims?: boolean
): void {
  if (requireEventClaims && inert.unclaimed?.size) {
    using failure = vm.global.getProp('__workflowError');
    if (failure.isUndefined) {
      for (const [cid, group] of inert.unclaimed) {
        using id = vm.newString(cid);
        for (const event of group) {
          if (!checkReplayClaim(vm, helpers, event, id))
            throw unclaimedEvent(event);
        }
      }
    }
  }
  if (inert.firstTerminalIndex.size === 0) return;
  using cidsJsonHandle = vm.newString(
    JSON.stringify([...inert.firstTerminalIndex.keys()])
  );
  using lastUlidHandle =
    lastUlid !== undefined ? vm.newString(lastUlid) : undefined;
  vm.callFunction(
    helpers.endTerminalInert,
    vm.undefined,
    cidsJsonHandle,
    lastUlidHandle ?? vm.null
  ).dispose();
}

/**
 * The ULID part of a step, wait or attribute correlation id. These are the
 * ids whose promise the VM constructs (via __registerResolver) in the same
 * synchronous call that draws the id.
 */
const AWAITED_CORRELATION_ID =
  /^(?:step|wait|rate|lock|attr)_([0-9A-HJKMNP-TV-Z]{26})$/;

/**
 * Whether the VM already consumed the terminal for this correlation id.
 *
 * Every step, wait and attribute id is drawn from the run's monotonic ULID
 * sequence by the call that also constructs its awaiting promise, and a
 * resolver is only removed by settling it. So a terminal that finds no
 * resolver for an id this VM has already drawn (at or before `lastUlid`;
 * the sequence shares one timestamp prefix, so it orders lexically) is a
 * re-scan of one already consumed (continueWithEvents re-scans a batch
 * while it makes progress, and a restore re-feeds events past its cursor),
 * not an early arrival. Such terminals must NOT be buffered: nothing would
 * ever drain them, and a snapshotted heap would carry every one of them for
 * the rest of the run. A watermark answers this in constant memory, where a
 * set of consumed ids grew with every step of the run.
 */
function isConsumedTerminal(
  correlationId: string,
  lastUlid: string | undefined
): boolean {
  if (lastUlid === undefined) return false;
  const match = AWAITED_CORRELATION_ID.exec(correlationId);
  return match !== null && match[1] <= lastUlid;
}

// ---- State Checking ----

/**
 * Per-VM cache of serialized pending-op field bytes, keyed
 * `correlationId:field`. A step's raw input is immutable once pushed, so
 * its bytes are computed once even though the op is re-collected on every
 * suspension it stays pending through.
 */
// per-copy-ok: keyed on the VM instance, and a VM is created and driven by one
// copy. Another copy holds no reference to the key, so a shared map could never
// be read from it.
const pendingByteCache = new WeakMap<QuickJS, Map<string, Uint8Array>>();

function ensurePendingByteCache(vm: QuickJS): Map<string, Uint8Array> {
  let cache = pendingByteCache.get(vm);
  if (!cache) {
    cache = new Map();
    pendingByteCache.set(vm, cache);
  }
  return cache;
}

/**
 * The pending-op fields that hold RAW guest values (the bootstrap no longer
 * serializes them in the VM). Collection projects them out of the dumped
 * plain metadata and serializes each through a handle with the host serde.
 */
const RAW_PENDING_FIELDS = ['input', 'metadata', 'abortPayload'] as const;

/** Guest code installed with the replay table, including on old snapshots. */
function pendingHelpersSource(): string {
  return `
  function hasResolver(p) {
    var key = p.type === "lock_release" ? "lock_release:" + p.correlationId : p.correlationId;
    return !!globalThis.__resolvers[key];
  }
  function projectPending(terminal) {
    var ops = terminal ? drainOperations() : globalThis.__pendingList().filter(function(p){
      return hasResolver(p) || !p.hasCreatedEvent || p.abortRequested;
    });
    var rawFields = [];
    // Ops whose cached bytes are dead weight: released ops (already gone
    // from __pending; their ids come from __releasedCids, drained here),
    // and ops still in __pending that are never collected again by either
    // the suspension or the drain filter: created hooks that are not
    // currently awaited and have no abort in flight. Surface their cids
    // so the host can evict them (see the byte-cache eviction below).
    // (Map#forEach visits values.)
    var settled = globalThis.__releasedCids;
    globalThis.__releasedCids = [];
    globalThis.__pending.forEach(function(p){
      if (p.hasCreatedEvent && !hasResolver(p) && !p.abortRequested) {
        settled.push(p.correlationId);
      }
    });
    var projected = ops.map(function(p){
      var q = {};
      for (var k in p) {
        if (k === 'input' || k === 'metadata' || k === 'abortPayload') continue;
        q[k] = p[k];
      }
      var raw = {};
      ['input', 'metadata', 'abortPayload'].forEach(function(f){
        if (p[f] !== undefined) {
          raw[f] = rawFields.length;
          rawFields.push(p[f]);
        }
      });
      q.__rawIndices = raw;
      return q;
    });
    return { rawFields: rawFields, metadata: { settled: settled, ops: projected } };
  }
  ${drainOperationsSource()}`;
}

/** Never dump raw guest values. Serialize each via its handle on the host. */
function dumpPendingOps(
  vm: QuickJS,
  serde: QuickJSSerde,
  table: JSValueHandle,
  terminal: boolean
): PendingOperation[] {
  // Both paths must reuse serialized bytes: a getter may change on a second read.
  const byteCache = ensurePendingByteCache(vm);
  using project = table.getProp('projectPending');
  using result = vm.callFunction(
    project,
    vm.undefined,
    terminal ? vm.true : vm.false
  );
  using projected = result.getProp('metadata');
  const dumped = vm.dump(projected) as {
    settled: string[];
    ops: (PendingOperation & {
      __rawIndices?: Record<string, number>;
    })[];
  };
  const plainOps = dumped.ops;
  // Byte-cache eviction: entries for settled ops can never be read again
  // (neither collection filter matches a settled op), so dropping them
  // bounds the cache by the LIVE pending set instead of growing
  // monotonically for the VM's lifetime, which matters for the inline
  // loop's long-lived sessions and snapshot-restored VMs.
  if (dumped.settled.length > 0) {
    for (const cid of dumped.settled) {
      for (const field of RAW_PENDING_FIELDS) {
        byteCache.delete(`${cid}:${field}`);
      }
    }
  }
  using rawFields = result.getProp('rawFields');
  for (const op of plainOps) {
    const rawIndices = op.__rawIndices ?? {};
    delete op.__rawIndices;
    for (const field of RAW_PENDING_FIELDS) {
      const index = rawIndices[field];
      if (index === undefined) continue;
      const cacheKey = `${op.correlationId}:${field}`;
      let bytes = byteCache.get(cacheKey);
      if (!bytes) {
        using valueHandle = rawFields.getProp(String(index));
        try {
          bytes = serde.serialize(
            valueHandle,
            op.type === 'step' && field === 'input'
          );
        } catch (err) {
          // A step input that refuses to serialize is a deterministic user
          // error: failing the whole collection here would fail the run
          // from the outside, where no workflow code can observe it (and
          // with a bare DevalueError instead of the framed message the
          // node:vm engine produces). Reframe it exactly like
          // `dehydrateStepArguments` does and surface it on the op: the
          // entrypoint finalizes the step as step_created + step_failed so
          // the failure rejects into the workflow, catchable. Other raw
          // fields (hook metadata, abort payloads) keep the throwing
          // behavior, matching the node:vm engine's scope.
          if (op.type === 'step' && field === 'input') {
            const { message, hint } = formatSerializationError(
              'step arguments',
              err
            );
            (op as PendingStep).serializationError = new SerializationError(
              message,
              { hint, cause: err }
            );
            continue;
          }
          throw err;
        }
        byteCache.set(cacheKey, bytes);
      }
      (op as unknown as Record<string, unknown>)[field] = bytes;
    }
  }
  return plainOps;
}

/**
 * Collect terminal side effects, including abort recordings and uncommitted
 * operations. Run termination cleans up hooks, so retain disposals only when
 * they release a retained token early or allow a later pending registration.
 */
function drainOperationsSource(): string {
  return `function drainOperations(){
    var pending = globalThis.__pendingList();
    var lastHookCreation = new Map();
    var retainedHooks = new Set();
    pending.forEach(function(p, index){
      if (p.type === "hook" && p.tokenRetentionUntil !== undefined) {
        retainedHooks.add(p.correlationId);
      }
      if (p.type === "hook" && p.isSystem && !p.abortRequested && !p.disposed) {
        p.disposed = true;
      }
      if (p.type === "hook" && !p.hasCreatedEvent && !p.disposed) {
        lastHookCreation.set(p.token, index);
      }
    });
    return pending.filter(function(p, index){
      if (p.type === "hook_dispose") {
        var last = lastHookCreation.get(p.token);
        return !p.hasCreatedEvent && (retainedHooks.has(p.correlationId) ||
          (last !== undefined && index < last));
      }
      if (p.abortRequested) return true;
      if (p.hasCreatedEvent) return false;
      // A finished run has nobody to wait for a slot, so the drain reserves
      // none (as the node:vm engine's terminal drain does).
      if (p.type === "rate") return false;
      // Likewise no lock slot: the World reclaims a finished run's lock
      // calls, so the drain asks for none and gives none back.
      if (p.type === "lock" || p.type === "lock_release") return false;
      // Skip system hooks that were disposed before ever being created.
      if (p.type === "hook" && p.disposed) return false;
      return true;
    });
  }`;
}

function checkWorkflowState(
  vm: QuickJS,
  serde: QuickJSSerde,
  opts: { keepAliveOnSuspend?: boolean } = {}
): QuickJSRuntimeResult {
  using table = vm.global.getProp('__replayHelpers');
  using stateFn = table.getProp('state');
  const state = callNumber(vm, stateFn);
  // Check completed: __workflowResult holds the RAW return value (with a
  // separate done flag so `undefined` results are distinguishable); the
  // host serializes it through a handle.
  if (state === COMPLETED) {
    using h = vm.global.getProp('__workflowResult');
    let resultBytes: Uint8Array;
    try {
      resultBytes = serde.serialize(h);
    } catch (err) {
      // A returned lock slot, framed as the node:vm engine frames it.
      if (err instanceof Error && err.name === LOCK_SLOT_NOT_SERIALIZABLE) {
        const { message, hint } = formatSerializationError(
          'workflow return value',
          err
        );
        throw new SerializationError(message, { hint, cause: err });
      }
      throw err;
    }
    const drainOperations = dumpPendingOps(vm, serde, table, true);
    vm.dispose();
    return {
      completed: {
        result: resultBytes,
        ...(drainOperations.length > 0 ? { drainOperations } : {}),
      },
    };
  }

  // Check failed
  if (state === FAILED) {
    using h = vm.global.getProp('__workflowError');
    // The display fields are plain strings; the thrown value itself is
    // RAW and serialized host-side through a handle.
    const errorObj = h.isString
      ? (h.toString() as string)
      : (() => {
          using info = table.getProp('errorInfo');
          using plain = vm.callFunction(info, vm.undefined, h);
          return vm.dump(plain) as {
            message: string;
            stack?: string;
            name?: string;
          };
        })();
    let valueBytes: Uint8Array | undefined;
    if (!h.isString) {
      using rawValue = h.getProp('value');
      if (typeof errorObj !== 'string') {
        annotateUnavailableGlobal(vm, rawValue, errorObj);
      }
      try {
        valueBytes = serde.serialize(rawValue);
      } catch (serializeErr) {
        // A thrown value the codec cannot serialize must not mask the
        // workflow failure itself, so fall back to the display fields.
        runtimeLogger.warn(
          'QuickJS runtime: failed to serialize thrown workflow error',
          {
            message:
              serializeErr instanceof Error
                ? serializeErr.message
                : String(serializeErr),
          }
        );
      }
    }
    const failed =
      typeof errorObj === 'string'
        ? { message: errorObj }
        : {
            message: errorObj.message,
            stack: errorObj.stack || undefined,
            name: errorObj.name || undefined,
            valueBytes,
          };
    runtimeLogger.error('QuickJS runtime: workflow failed in VM', {
      errorMessage: failed.message,
      errorName: failed.name,
      errorStack: failed.stack,
    });
    const drainOperations = dumpPendingOps(vm, serde, table, true);
    vm.dispose();
    return {
      failed: {
        ...failed,
        ...(drainOperations.length > 0 ? { drainOperations } : {}),
      },
    };
  }

  // Check suspended: the workflow is suspended if there are active resolvers
  // OR pending operations that haven't been created yet (e.g. hooks created
  // upfront but not yet awaited)
  if (state === SUSPENDED) {
    // Ops with an active resolver or without a created event are
    // pending; abort-requested hooks are also surfaced (even when
    // already created and unawaited) so the host records the abort.
    const pendingOps = dumpPendingOps(vm, serde, table, false);
    if (!opts.keepAliveOnSuspend) vm.dispose();

    return {
      suspended: {
        pendingOperations: pendingOps,
      },
    };
  }

  vm.dispose();
  return { failed: { message: 'Workflow ended in unknown state' } };
}

// ---- Helpers ----

/**
 * Rewrites the message of a thrown `ReferenceError` that names a Node.js
 * global the sandbox lacks, as the node:vm engine does. Applied to the thrown
 * value itself, so the serialized error carries it, and to its display copy.
 */
function annotateUnavailableGlobal(
  vm: QuickJS,
  thrown: JSValueHandle,
  display: { message: string; name?: string }
): void {
  const rewritten = unavailableGlobalMessage(display.name, display.message);
  if (rewritten === undefined) return;
  try {
    using message = vm.newString(rewritten);
    vm.setProp(thrown, 'message', message);
    using written = thrown.getProp('message');
    // A frozen error keeps the engine's message.
    if (written.isString && written.toString() === rewritten) {
      display.message = rewritten;
    }
  } catch {
    // The thrown value keeps the engine's message.
  }
}

function extractError(
  vm: QuickJS,
  err: unknown,
  fallbackMessage: string
): QuickJSRuntimeResult {
  let message = fallbackMessage;
  let stack: string | undefined;
  let name: string | undefined;

  if (err instanceof JSException) {
    const error = vm.dump(err.handle) as Record<string, unknown> | null;
    err.handle.dispose();
    message = (error?.message as string) ?? err.message ?? fallbackMessage;
    stack = (error?.stack as string) ?? err.stack;
    name = (error?.name as string) ?? err.name;
  } else if (err instanceof Error) {
    message = err.message ?? fallbackMessage;
    stack = err.stack;
    name = err.name;
  }

  vm.dispose();
  return {
    failed: {
      message: unavailableGlobalMessage(name, message) ?? message,
      stack,
      name,
    },
  };
}

/**
 * Mutable interrupt budget for a VM. QuickJS polls the interrupt handler
 * during JS execution; when it returns true, execution aborts. The budget
 * bounds a single host->VM execution burst (bundle eval + event
 * processing), not total VM lifetime: the inline-step loop keeps a VM
 * alive across step executions that can legitimately take minutes, so the
 * host resets the budget before each re-entry (see resetBudget calls).
 *
 * The per-burst ceiling is the same configurable budget as the node
 * engine's ReplayBudget (REPLAY_TIMEOUT_MS, default 240s): a workflow
 * whose replay the node engine handles fine must not be interrupted here
 * by a lower hardcoded ceiling. The interrupt error escapes
 * runQuickJSWorkflow and reaches the replay loop's catch in runtime.ts,
 * which records run_failed.
 */
interface InterruptBudget {
  start: number;
}

function createInterruptHandler(budget: InterruptBudget): () => boolean {
  const timeout = getReplayTimeoutMs();
  return () => Date.now() - budget.start > timeout;
}
