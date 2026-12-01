/**
 * Codec interface for serialization formats.
 *
 * A codec handles the core serialize/deserialize logic for a specific
 * wire format (devalue, CBOR, JSON, etc.). Each codec is responsible
 * for handling all supported data types internally; the caller only
 * specifies which serialization mode to use.
 *
 * - **devalue**: Uses custom reducers/revivers for Date, Error, Map, Set,
 *   typed arrays, class instances, etc.
 * - **cbor**: Would handle Date, typed arrays, Map, Set natively via the
 *   CBOR type system. Class instances would still need custom handling.
 * - **json**: Would only support standard JSON types (primitives, arrays,
 *   plain objects). No Date, Map, Set, typed arrays, etc.
 */

import type { CompressionMode, CompressionStats } from './compression.js';
import type { GuestCodeStats } from './hardened.js';
import type { FormatPrefix } from './types.js';

/**
 * The serialization mode determines which types are supported and how
 * they're handled. Different modes compose different sets of type handlers.
 *
 * - `workflow`: Runs inside the workflow VM. Includes class serialization,
 *   step function serialization. No stream handling.
 * - `step`: Runs in the step executor (Node.js). Includes class serialization.
 *   No step function serialization. Stream handling at call sites.
 * - `client`: Runs on the client side. Includes class serialization.
 *   No step function serialization. Stream handling at call sites.
 */
export type SerializationMode = 'workflow' | 'step' | 'client';

/**
 * Options passed to codec serialize/deserialize to support VM-context
 * serialization and mode-specific type handling.
 */
export interface CodecOptions {
  /**
   * The global object to use for `instanceof` checks and constructors.
   * Defaults to `globalThis`. Must be set to the VM's global when
   * serializing/deserializing data that crosses VM boundaries.
   */
  global?: Record<string, any>;

  /**
   * The context that resolves frozen state references (see
   * `state-refs.ts`). Defaults to the one bound to `global`.
   */
  stateContext?: import('./state-refs.js').StateContext;

  /**
   * The payload is a step input. Its frozen state versions are written and
   * read without being remembered, because replay does not read step inputs
   * back; except those of `stateInputRoots`.
   */
  stateInput?: boolean;

  /**
   * The frozen values passed directly as the step's arguments, and the
   * version each is written under (see `stepArgumentVersions`).
   */
  stateInputRoots?: ReadonlyMap<object, string>;

  /**
   * Rebuilds a state context from the run's log when a step input refers to
   * versions this invocation did not replay.
   */
  recoverStateContext?: (
    data: unknown
  ) => Promise<import('./state-refs.js').StateContext | undefined>;

  /**
   * Additional reducers to merge into the mode's default reducers.
   * Used by dehydrate/hydrate functions that need stream handling
   * or other mode-specific type reducers.
   */
  extraReducers?: Record<string, (value: any) => any>;

  /**
   * Additional revivers to merge into the mode's default revivers.
   * Used by dehydrate/hydrate functions that need stream handling
   * or other mode-specific type revivers.
   */
  extraRevivers?: Record<string, (value: any) => any>;

  /**
   * Whether to compress the serialized payload (write side only; zstd is
   * preferred and gzip is the portable fallback), and which codecs are
   * allowed (see `CompressionMode`). Reads dispatch compressed payloads by
   * format prefix; zstd decoding still requires runtime or registered
   * decoder support. Must only be enabled when the target run supports
   * compressed payloads: run specVersion >= SPEC_VERSION_SUPPORTS_COMPRESSION,
   * and for cross-deployment writes the target deployment's capabilities (see
   * `getRunCapabilities` in capabilities.ts). Defaults to `false`.
   */
  compression?: CompressionMode;

  /**
   * Optional telemetry sink populated by the compression layer with what
   * it did to the payload (whether it compressed, logical vs stored size).
   * Used by the dehydrate/hydrate wrappers to emit OTel span attributes.
   */
  compressionStats?: CompressionStats;

  /**
   * Optional sink populated by the hardened serializer with every
   * workflow (guest) code execution that serialization could not avoid:
   * getters, proxies, and custom `[WORKFLOW_SERIALIZE]` methods. A non-empty
   * `executions` array means serialization may have perturbed VM state
   * (it runs exactly once per payload and is never replayed, so any side
   * effect it triggers diverges from replay).
   *
   * Every dehydrate path already reports this as span attributes. Passing a
   * sink is for callers that need the executions *programmatically*, such
   * as a retained-VM gate deciding whether the VM is still reusable. No caller
   * does that yet, so nothing in the runtime currently passes one.
   *
   * Serialize side only.
   */
  guestCodeStats?: GuestCodeStats;
}

export interface Codec {
  /** The 4-character format prefix identifier (e.g. "devl", "cbor", "json") */
  readonly formatPrefix: FormatPrefix;

  /**
   * Serialize a value to bytes.
   *
   * The codec handles all supported types internally based on the mode.
   *
   * @param value - The value to serialize
   * @param mode - The serialization mode
   * @param options - Optional global, extra reducers/revivers
   * @returns The serialized payload (without format prefix)
   */
  serialize(
    value: unknown,
    mode: SerializationMode,
    options?: CodecOptions
  ): Uint8Array;

  /**
   * Deserialize bytes back to a value.
   *
   * The codec handles all supported types internally based on the mode.
   *
   * @param data - The serialized payload (without format prefix)
   * @param mode - The serialization mode
   * @param options - Optional global, extra revivers
   * @returns The deserialized value
   */
  deserialize(
    data: Uint8Array,
    mode: SerializationMode,
    options?: CodecOptions
  ): unknown;

  /**
   * Deserialize legacy (pre-format-prefix) data.
   * Used for backwards compatibility with specVersion 1 runs that stored
   * data as plain JSON arrays instead of binary.
   *
   * @param data - The legacy data
   * @param mode - The serialization mode
   * @param options - Optional global, extra revivers
   * @returns The deserialized value
   */
  deserializeLegacy?(
    data: unknown,
    mode: SerializationMode,
    options?: CodecOptions
  ): unknown;
}
