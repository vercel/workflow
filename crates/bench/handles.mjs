import { Encoder } from 'cbor-x';

// A codec owns the whole frame, including its four-byte format identifier.
// Snapshot once; callers cannot mutate the bytes used for replay equality.
export class Frame {
  #bytes;

  constructor(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 4) {
      throw new TypeError('Expected a format-prefixed frame');
    }
    this.#bytes = Buffer.from(bytes);
  }

  bytes() {
    return Buffer.from(this.#bytes);
  }

  wire() {
    return { $workflow: 'frame', value: this.bytes() };
  }

  // Only the Local World JSON binding uses this escape.
  toJSON() {
    return { $workflow: 'frame', value: this.#bytes.toString('base64') };
  }
}

// Also compiled into the portable VM guest. Reject class instances *before*
// JSON can lose their private state or invoke a user-defined toJSON method.
export function portableValue(value, depth = 0, extensions) {
  if (depth > 64) throw new RangeError('Payload nested too deeply');
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (
    typeof value === 'number' &&
    !(Math.abs(value) <= Number.MAX_SAFE_INTEGER)
  ) {
    throw new TypeError('Expected a portable number');
  }
  if (Array.isArray(value)) {
    return Array.from(value, (v) => portableValue(v, depth + 1, extensions));
  }
  if (value && typeof value === 'object') {
    const extension = extensions?.(value, depth);
    if (extension) return extension;
    if (
      Object.getPrototypeOf(value) !== Object.prototype ||
      Object.hasOwn(value, '__proto__') ||
      value.$workflow === 'frame'
    ) {
      throw new TypeError('Opaque frame or class requires its owning codec');
    }
    const copy = {};
    for (const key of Object.keys(value)) {
      copy[key] = portableValue(value[key], depth + 1, extensions);
    }
    return copy;
  }
  if (['undefined', 'function', 'symbol', 'bigint'].includes(typeof value)) {
    throw new TypeError('Expected a portable value');
  }
  return value;
}

// The only places where the protocol contains a payload. Never traverse
// those values as control messages, even if user data contains "input", etc.
const slots = new Set(['input', 'value', 'result', 'changes']);

function controlNumber(message) {
  // cbor-x otherwise uses a float for e.g. Unix milliseconds.
  if (!Number.isSafeInteger(message)) throw new RangeError('Invalid clock');
  return message > 0xffffffff ? BigInt(message) : message;
}

export function mapSlots(message, convert, encoding = false) {
  if (encoding && typeof message === 'number') return controlNumber(message);
  if (Array.isArray(message))
    return message.map((v) => mapSlots(v, convert, encoding));
  if (!message || typeof message !== 'object') return message;
  const out = {};
  for (const key of Object.keys(message)) {
    const value = message[key];
    if (slots.has(key)) {
      const absent = value === null && (key === 'result' || !encoding);
      out[key] = absent ? null : convert(value);
    } else {
      out[key] = mapSlots(value, convert, encoding);
    }
  }
  return out;
}

// Registries in the same realm can forward one another's unknown values.
// Only the binding has access to the descriptor, including nested extensions.
export function extensionTypes() {
  const unknown = new WeakMap();
  class UnknownExtension {
    constructor(key, descriptor) {
      if (key !== unknown) throw new TypeError('Expected a decoded extension');
      this.type = descriptor.type;
      this.version = descriptor.version;
      unknown.set(this, descriptor);
      Object.freeze(this);
    }
  }
  return { UnknownExtension, unknown };
}

const hostTypes = extensionTypes();
export const { UnknownExtension } = hostTypes;

// Also compiled into the portable guest with its own realm-local types.
export function registry(snapshot, types = hostTypes) {
  const writers = new Map();
  const readers = new Map();

  function reduceExtension(value, depth) {
    // Don't expose a mutable alias or run reducers below an unknown parent.
    const original = types.unknown.get(value);
    if (original) return snapshot(original, depth);
    const entry = writers.get(Object.getPrototypeOf(value)?.constructor);
    if (!entry) return;
    return {
      $workflow: 'extension',
      type: entry.type,
      version: entry.version,
      data: snapshot(entry.reduce(value), depth + 1, reduceExtension),
    };
  }

  function revive(value) {
    if (!value || typeof value !== 'object') return value;
    if (value instanceof Uint8Array) return value;
    if (value.$workflow === 'extension') {
      const read = readers.get(`${value.type}:${value.version}`);
      return read
        ? read(revive(value.data))
        : new types.UnknownExtension(types.unknown, snapshot(value));
    }
    return reviveChildren(value);
  }

  function reviveChildren(value) {
    // Most objects contain no extensions. Share the parsed subtree unless
    // replacing one of its descendants with a native instance.
    let result = value;
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (!child || typeof child !== 'object') continue;
      const revived = revive(child);
      if (revived === child) continue;
      if (result === value) result = clone(value);
      result[key] = revived;
    }
    return result;
  }
  function clone(value) {
    return Array.isArray(value) ? value.slice() : { ...value };
  }
  return {
    register(
      type,
      version,
      cls,
      reduce = cls[Symbol.for('workflow-serialize')],
      read = cls[Symbol.for('workflow-deserialize')]
    ) {
      if (typeof reduce !== 'function' || typeof read !== 'function') {
        throw new TypeError('Extension needs a reducer and reviver');
      }
      const key = `${type}:${version}`;
      if (writers.has(cls) || readers.has(key))
        throw new Error('Duplicate extension');
      writers.set(cls, { type, version, reduce: reduce.bind(cls) });
      readers.set(key, read.bind(cls));
    },
    reduce: (value) => snapshot(value, 0, reduceExtension),
    revive,
  };
}

export function payloadOp(session, op, data = Buffer.alloc(0)) {
  const response = session.advance(
    Buffer.concat([Buffer.from(`P${op}`), data])
  );
  if (response[0] !== 86) throw new Error(response.subarray(1).toString());
  // WASM and cgo may reuse the buffer on the next operation.
  return response.subarray(1);
}

export function payloadCodec(
  session,
  extensions = registry(portableValue),
  { binary = true } = {}
) {
  return {
    encode(value, format = 'cbor') {
      if (format !== 'cbor' && format !== 'devl')
        throw new Error('Unknown payload format');
      const reduced = extensions.reduce(value);
      const bytes = binary
        ? transfer.encode(reduced)
        : Buffer.from(
            JSON.stringify(reduced, (_, item) =>
              item instanceof Uint8Array
                ? {
                    $workflow: 'bytes',
                    value: Buffer.from(item).toString('base64'),
                  }
                : item
            )
          );
      const op = format === 'cbor' ? 'c' : 'l';
      return Buffer.from(
        payloadOp(session, binary ? op : op.toUpperCase(), bytes)
      );
    },
    decode(bytes) {
      const response = payloadOp(session, binary ? 'd' : 'D', bytes);
      const value = binary ? transfer.decode(response) : JSON.parse(response);
      return value?.$workflow === 'null' ? null : extensions.revive(value);
    },
    encodeBytes: (bytes) => Buffer.from(payloadOp(session, 'B', bytes)),
    decodeBytes: (bytes) => Buffer.from(payloadOp(session, 'Y', bytes)),
  };
}

// Intermediate binding values only. Rust owns durable format tags and
// canonical encoding. A decoded view must survive reuse of WASM memory.
export const transfer = new Encoder({
  useRecords: false,
  variableMapSize: true,
  mapsAsObjects: true,
  int64AsNumber: true,
  tagUint8Array: false,
  copyBuffers: true,
});
