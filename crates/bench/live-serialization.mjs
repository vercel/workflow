// The live bridge handles portable devl trees. The SDK owns JS reducers,
// state bindings, compression and encryption, including all key access.
import { types } from 'node:util';
import { unserializableStepInputPlaceholder } from '../../packages/core/dist/runtime/unserializable-step.js';
import { compress, decrypt, encrypt } from './live-envelopes.mjs';
import { formatSerializationError } from '../../packages/core/dist/serialization/errors.js';
import { recoverStateContext } from '../../packages/core/dist/serialization/state-recovery.js';
import {
  bindReplayInputStateContext,
  bindStateContextData,
  STATE_REFS_FIELD,
  StateContext,
  stateContextForData,
  stateContextForGlobal,
} from '../../packages/core/dist/serialization/state-refs.js';
import * as sdk from '../../packages/core/dist/serialization.js';
import { SerializationError } from '../../packages/errors/dist/index.js';
import { transfer } from './handles.mjs';
import { singleArgument } from './live-payload.mjs';
import {
  needsState,
  stateReaders,
  storeInput,
  storeOutput,
} from './live-state.mjs';
import { currentDriver } from './live-workflow.mjs';
import { sdkValues } from './sdk-values.mjs';

const values = sdkValues();
export const isUnavailable = values.isUnavailable;

export function serializationFailure(context) {
  const { message, hint } = formatSerializationError(context, undefined);
  return new SerializationError(message, { hint });
}

export {
  cancelAbortReaders,
  dehydrateStepError,
} from '../../packages/core/dist/serialization.js';

// Inspect descriptors, never run a getter or proxy trap to decide whether
// to use the fast path. A repeated object can carry observable JS identity.
function portable(value, seen, depth = 0) {
  if (depth > 64) return false;
  if (value === undefined) {
    seen.needsProjection = true;
    return true;
  }
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return value.isWellFormed();
  if (typeof value === 'number')
    return Math.abs(value) <= Number.MAX_SAFE_INTEGER && !Object.is(value, -0);
  if (typeof value !== 'object' || types.isProxy(value)) return false;
  if (seen.has(value) || Object.hasOwn(value, 'constructor')) return false;
  seen.add(value);
  return container(value, seen, depth);
}

function mapEntries(value, seen, depth) {
  seen.needsProjection = true;
  for (const [key, entry] of Map.prototype.entries.call(value)) {
    if (!portable(key, seen, depth + 2) || !portable(entry, seen, depth + 2))
      return false;
  }
  return true;
}

function container(value, seen, depth) {
  const proto = Object.getPrototypeOf(value);
  if (proto === Map.prototype && types.isMap(value))
    return mapEntries(value, seen, depth);
  if (
    proto === DOMException.prototype ||
    types.isNativeError(value) ||
    types.isArrayBuffer(value) ||
    (types.isDate(value) && Number.isFinite(Date.prototype.getTime.call(value)))
  ) {
    seen.needsProjection = true;
    return true;
  }
  if (Object.getOwnPropertySymbols(value).length) return false;
  if (types.isUint8Array(value))
    return (
      (proto === Uint8Array.prototype || proto === Buffer.prototype) &&
      !['buffer', 'byteLength', 'byteOffset', 'length'].some((key) =>
        Object.hasOwn(value, key)
      )
    );
  const array = Array.isArray(value);
  if (proto !== (array ? Array.prototype : Object.prototype)) return false;
  if (Object.isFrozen(value)) return false;
  return members(value, seen, depth, array);
}

function members(value, seen, depth, array) {
  const keys = Object.keys(value);
  if (array && keys.length !== value.length) return false;
  for (const [i, key] of keys.entries()) {
    if (array && key !== String(i)) return false;
    if (
      !key.isWellFormed() ||
      key === '__proto__' ||
      (key === '$workflow' && !seen.projected)
    )
      return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!('value' in desc) || !portable(desc.value, seen, depth + 1))
      return false;
  }
  return true;
}

const maxPair = 1024 * 1024;

function request(driver, bytes) {
  // Stateless P commands can share the delivery's planner lease.
  driver.dispatch ??= driver.create();
  const frame = driver.dispatch.advance(bytes);
  if (frame[0] === 85) return; // Unsupported graph: defer to the SDK.
  if (frame[0] !== 86) throw Error(frame.subarray(1).toString());
  return frame.subarray(1);
}

// One private plaintext pair per shape. This avoids decoding a just-written
// input in both the inline step and its next replay. Never cache a mutable
// JS graph, an encrypted envelope, or merely an object's identity.
class DeliveryCodec {
  #driver;
  #stats;
  #pairs = new Map();

  constructor(driver) {
    this.#driver = driver;
    this.#stats = driver.stats.codec ??= {
      encoded: 0,
      decoded: 0,
      resident: 0,
      registeredWrites: 0,
      replayRefs: 0,
      writeHits: 0,
      readHits: 0,
      compressedHits: 0,
      fallback: 0,
    };
  }

  fallback(fn) {
    this.#stats.fallback++;
    return fn();
  }

  async write(
    value,
    invocation,
    compression,
    key,
    fallback,
    projected = false
  ) {
    const profile = this.#driver.stats.profile;
    const started = profile && performance.now();
    const seen = new Set();
    seen.projected = projected;
    if (!portable(value, seen)) return this.fallback(fallback);
    if (seen.needsProjection) value = values.project(value);
    // Store a byte snapshot directly for the two binary shapes Rust can
    // write from a handle. A cache miss still uses the ordinary PE frame.
    const leaf = invocation ? singleArgument(value) : value;
    const binary = leaf instanceof Uint8Array && leaf.length >= 4096;
    const packed = binary
      ? Buffer.from(leaf)
      : transfer.encode([1, invocation, value]);
    const pair = this.#pairs.get(invocation);
    if (pair?.binary === binary && pair.packed.equals(packed)) {
      this.#stats.writeHits++;
      if (profile) profile.encodeMs += performance.now() - started;
      return this.wrap(pair.raw, invocation, compression, key);
    }
    if (binary) value = invocation ? [packed] : packed;
    const { data, ref } = this.encode(value, invocation, packed, binary);
    if (!data) return this.fallback(fallback);
    this.#stats.encoded++;
    const raw = Buffer.from(data); // unpooled Wasm lends its output
    if (raw.length + packed.length <= maxPair)
      this.#pairs.set(invocation, {
        packed: binary ? packed : Buffer.from(packed),
        raw,
        binary,
        ref,
      });
    if (profile) profile.encodeMs += performance.now() - started;
    return this.wrap(raw, invocation, compression, key);
  }

  encode(value, invocation, packed, binary) {
    // CBOR [1, bool, value] has a three-byte header. Bare byte snapshots
    // instead match the resident leaf or one-element argument directly.
    if (packed.length >= 4096) {
      const resident = this.payloads?.serialize(
        value,
        binary ? undefined : packed.subarray(3),
        invocation
      );
      if (resident) {
        if (resident.reused) this.#stats.resident++;
        else if (resident.ref) this.#stats.registeredWrites++;
        return resident;
      }
    }
    const frame = binary ? transfer.encode([1, invocation, value]) : packed;
    return {
      data: request(this.#driver, Buffer.concat([Buffer.from('PE'), frame])),
    };
  }

  async wrap(raw, invocation, compression, key) {
    const compressed = await compress(raw, compression);
    // An inline argument can be read twice (body and replay). Keep an
    // exact copy of a compressed plaintext only within the same byte cap.
    // The pair may have been replaced while compression was in flight.
    if (compressed !== raw) {
      const pair = this.#pairs.get(invocation);
      if (
        pair?.raw === raw &&
        raw.length + pair.packed.length + compressed.length <= maxPair
      )
        pair.compressed = Buffer.from(compressed);
    }
    // The World receives its own bytes even when both wrappers are no-ops.
    return encrypt(
      !key && compressed === raw ? new Uint8Array(raw) : compressed,
      key
    );
  }

  #hit(pair, invocation, mode) {
    this.#stats.readHits++;
    if (mode === 'replay' && this.payloads?.owns(pair.ref)) {
      this.#stats.replayRefs++;
      return pair.ref;
    }
    return unpack(pair.packed, pair.binary, invocation);
  }

  async read(data, invocation, key, fallback, mode = 'value') {
    if (!(data instanceof Uint8Array)) return this.fallback(fallback);
    const pair = this.#pairs.get(invocation);
    // Never trust an envelope or mutable buffer identity. Encrypted reads
    // still go through the SDK's authentication before any cache lookup.
    const plaintext = await decrypt(data, key);
    if (mode !== 'initial' && pair?.compressed?.equals(plaintext)) {
      this.#stats.compressedHits++;
      return this.#hit(pair, invocation, mode);
    }
    if (mode !== 'initial' && pair?.raw.equals(plaintext))
      return this.#hit(pair, invocation, mode);
    const { data: raw } = await sdk.prepareDecryptedReplayPayload(plaintext);
    if (mode === 'initial' && this.payloads && raw.length >= 4096) {
      const root = this.payloads.initial(raw);
      if (!root) return this.fallback(fallback);
      this.#stats.decoded++;
      return transfer.decode(root);
    }
    if (pair?.raw.equals(raw)) {
      return this.#hit(pair, invocation, mode);
    }
    const packed = request(
      this.#driver,
      Buffer.concat([Buffer.from([80, 72, 1, Number(invocation)]), raw])
    );
    if (!packed) return this.fallback(fallback);
    this.#stats.decoded++;
    return unpack(packed);
  }
}

// Decode from a Uint8Array so nested byte strings revive as SDK
// Uint8Arrays rather than Buffers. transfer copies all binary fields.
function unpack(packed, binary, invocation) {
  if (binary) {
    const bytes = new Uint8Array(packed);
    return invocation ? [bytes] : bytes;
  }
  const [, , value] = transfer.decode(
    new Uint8Array(packed.buffer, packed.byteOffset, packed.length)
  );
  return value;
}

export function deliveryCodec(driver) {
  if (!driver || driver.sdkCodec) return;
  driver.codec ??= new DeliveryCodec(driver);
  return driver.codec;
}

export async function dehydrateStepArguments(...params) {
  const codec = deliveryCodec(currentDriver());
  const [input, , key, global, legacy, compression] = params;
  const context = stateContextForGlobal(global);
  if (!codec || !context || legacy || !Object.hasOwn(input, 'args'))
    return sdk.dehydrateStepArguments(...params);
  // Rust suspensions already carry the projected invocation. Direct SDK
  // callers can still supply the environment in separate fields.
  const args =
    input.closureVars !== undefined || input.thisVal !== undefined
      ? values.invocation(input.args, input.thisVal, input.closureVars)
      : input.args;
  if (isUnavailable(args)) throw serializationFailure('step arguments');
  const result = await codec.write(
    storeInput(args, context),
    true,
    compression,
    key,
    () => sdk.dehydrateStepArguments(...params),
    true
  );
  bindReplayInputStateContext(result, context);
  return result;
}

export async function hydrateStepArguments(...params) {
  const codec = deliveryCodec(currentDriver());
  const [
    data,
    runId,
    key,
    ops,
    global,
    revivers,
    deploymentId,
    streamStates,
    runReadyBarrier,
    context,
  ] = params;
  if (!codec || global !== globalThis || Object.keys(revivers ?? {}).length)
    return sdk.hydrateStepArguments(...params);
  const args = await codec.read(data, true, key, () => undefined);
  if (args === undefined) return sdk.hydrateStepArguments(...params);
  if (isUnavailable(args)) return unserializableStepInputPlaceholder();
  let parent = context ?? stateContextForData(data);
  if (!parent && needsState(args)) {
    const prepared = await sdk.prepareReplayPayload(data, key);
    if (
      prepared.data instanceof Uint8Array &&
      new StateContext().needsRecovery(prepared.data.subarray(4))
    ) {
      parent = await recoverStateContext(runId, key, prepared.data);
      currentDriver().stats.stateRecoveries++;
    }
  }
  // Keep the identities read from an input and the versions made by the
  // step private until its output is actually consumed by replay.
  const stepState = (parent ?? new StateContext()).forStep();
  let bindings;
  const invocation = {
    closureVars: undefined,
    thisVal: undefined,
    ...values.hydrate(
      args,
      () =>
        (bindings ??= {
          ...sdk.getStepRevivers(
            global,
            ops,
            runId,
            key,
            deploymentId,
            streamStates,
            runReadyBarrier
          ),
          ...stateReaders(stepState, true),
        })
    ),
    [STATE_REFS_FIELD]: 1,
  };
  bindStateContextData(invocation, stepState);
  return invocation;
}

// The native step owns the pipe. Register it once, with the same flush and
// run-ready barriers as the SDK. Only its descriptor enters the Rust codec.
function stepWebValue(value, params) {
  const [, runId, key, ops, global, , framed, , ready, readback, framedAbort] =
    params;
  const reducers = sdk.getStepReducers(
    global,
    ops,
    runId,
    key,
    framed,
    ready,
    readback,
    framedAbort
  );
  const encode = (type, input) => values.tag(type, reducers[type](input));
  if (value instanceof ReadableStream) return encode('ReadableStream', value);
  if (value instanceof WritableStream) return encode('WritableStream', value);
  if (value instanceof Headers) return encode('Headers', value);
  const result = encode(
    value instanceof Request ? 'Request' : 'Response',
    value
  );
  const fields = result.data;
  fields.headers = encode('Headers', fields.headers);
  if (fields.body) fields.body = encode('ReadableStream', fields.body);
  if (fields.responseWritable)
    fields.responseWritable = encode('WritableStream', fields.responseWritable);
  if (fields.signal)
    fields.signal = values.tag(
      'AbortSignal',
      values.project(reducers.AbortSignal(fields.signal))
    );
  return result;
}

function reduceResult(value, params) {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return value;
  if (
    value instanceof ReadableStream ||
    value instanceof WritableStream ||
    value instanceof Request ||
    value instanceof Response ||
    value instanceof Headers
  )
    return stepWebValue(value, params);
  return values.reduce(value);
}

export function dehydrateStepReturnValue(...params) {
  const codec = deliveryCodec(currentDriver());
  const [value, , key, , global, legacy, , compression] = params;
  if (!codec || global !== globalThis || legacy)
    return sdk.dehydrateStepReturnValue(...params);
  // Leave the original Map intact until the codec has ruled out aliases
  // between its entries and the rest of the graph.
  const reduced =
    storeOutput(value, params[11]) ??
    (types.isMap(value) ? value : reduceResult(value, params));
  if (value === reduced && !types.isProxy(value) && values.unregistered(value))
    throw serializationFailure('step return value');
  return codec.write(
    reduced,
    false,
    compression,
    key,
    () => sdk.dehydrateStepReturnValue(...params),
    reduced !== value
  );
}
