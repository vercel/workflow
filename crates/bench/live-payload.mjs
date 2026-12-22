// Private to one Rust replay engine. Neither guest code nor World storage
// sees a reference. Cache only exact binding snapshots, never object identity.
import assert from 'node:assert/strict';
import { Decoder } from 'cbor-x';
import { transfer } from './handles.mjs';

// Views into the host's private snapshot never go to a caller. A step
// may return a binary leaf unchanged, even under a different JS identity.
const views = new Decoder({ useRecords: false, copyBuffers: false });
const threshold = 4096;
const maxRoots = 32;
const maxWire = 4 * 1024 * 1024;
let namespace = 0;

// A single binary argument has no other fields to compare. The array
// shape is still part of the identity: it cannot match a bare leaf.
export function singleArgument(value) {
  if (
    Array.isArray(value) &&
    value.length === 1 &&
    value[0] instanceof Uint8Array &&
    value[0].length >= threshold
  )
    return value[0];
}

function indexLeaves(leaves, value, ref, path = []) {
  if (value instanceof Uint8Array) {
    if (value.length < threshold) return;
    if (path.length) {
      const token = Buffer.allocUnsafe(12 + 4 * path.length);
      token.set(ref.value);
      for (const [depth, i] of path.entries())
        token.writeUInt32BE(i, 12 + 4 * depth);
      ref = { $workflow: 'frame', value: token };
    }
    leaves.push({ bytes: value, ref });
  } else if (value && typeof value === 'object') {
    // CBOR binding maps preserve insertion order, unlike durable CBOR.
    let index = 0;
    for (const child of Object.values(value)) {
      path.push(index++);
      indexLeaves(leaves, child, ref, path);
      path.pop();
    }
  }
}

// Inspect an already projected tree. Count strings across the entire
// object (e.g. a conversation), not just individual large leaves. This
// estimate avoids encoding small values twice; the actual wire length
// controls admission. Descriptors must follow the normal revival path.
function plain(value, shape) {
  if (typeof value === 'string') {
    shape.size += value.length;
    return true;
  }
  if (value === null || typeof value !== 'object')
    return (
      value === null || typeof value === 'boolean' || typeof value === 'number'
    );
  if (value instanceof Uint8Array) {
    shape.size += value.byteLength;
    shape.binary = true;
    return true;
  }
  if (Object.hasOwn(value, '$workflow')) return false;
  for (const key of Object.keys(value)) {
    if (!plain(value[key], shape)) return false;
  }
  return true;
}

const slots = {
  step_created: 'input',
  step_started: 'input',
  step_completed: 'result',
  step_failed: 'error',
  hook_received: 'payload',
  attr_set: 'changes',
  run_completed: 'output',
};

export class LivePayloads {
  #roots = [];
  #leaves = [];
  #references = new WeakSet();
  #bytes = 0;
  #namespace;
  #engine;

  constructor(engine) {
    this.#engine = engine;
  }

  // A large workflow input can seed the table while Rust hydrates it,
  // without a second transfer of the argument list via LB.
  initial(frame) {
    this.#namespace ??= ++namespace;
    const header = Buffer.from([76, 73, 1, 0, 0, 0, 0]);
    header.writeUInt32BE(this.#namespace, 3);
    const response = this.#engine.advance(Buffer.concat([header, frame]));
    if (response[0] === 85) return;
    if (response[0] === 86) return response.subarray(1);
    if (response[0] === 69) throw Error(response.subarray(1).toString());
    const bytes = Buffer.from(response.subarray(13));
    // An initial root can contain state or extension descriptors alongside
    // its byte leaves. It is not a plain step replay shortcut.
    this.#remember(response.subarray(0, 13), bytes, true, false);
    return bytes;
  }

  #find(value, encoded) {
    if (value instanceof Uint8Array) {
      for (const leaf of this.#leaves)
        if (leaf.bytes.equals(value)) return leaf.ref;
      return;
    }
    const single = singleArgument(value);
    if (single) {
      for (const root of this.#roots)
        if (root.single?.equals(single)) return root.ref;
      return;
    }
    // A step's input or result is usually the most recent registration.
    for (let i = this.#roots.length - 1; i >= 0; i--) {
      const root = this.#roots[i];
      if (root.bytes.equals(encoded)) return root.ref;
    }
  }

  // Only references issued by this session may skip replay preparation.
  // A guest-supplied object with the same fields is never trusted.
  owns(value) {
    return this.#references.has(value);
  }

  // The caller must still hold the current logical snapshot. A changed
  // step result, even in the same buffer, requires a normal encode.
  serialize(value, encoded, invocation) {
    const ref = this.#find(value, encoded);
    if (!ref) {
      if (!encoded || !this.#fits(encoded)) return;
      const shape = { size: 0, binary: false };
      if (!plain(value, shape) || shape.size < threshold) return;
      return this.#register(encoded, shape.binary, invocation);
    }
    const response = this.#engine.advance(
      Buffer.concat([Buffer.from([76, 88, 1, Number(invocation)]), ref.value])
    );
    if (response[0] !== 86) throw Error(response.subarray(1).toString());
    return { ref, data: response.subarray(1), reused: true };
  }

  pack(value) {
    if (value?.$workflow === 'frame') throw Error('unexpected guest frame');
    const shape = { size: 0, binary: false };
    if (!plain(value, shape) || shape.size < threshold) return value;
    let encoded =
      value instanceof Uint8Array || singleArgument(value)
        ? undefined
        : transfer.encode(value);
    const existing = this.#find(value, encoded);
    if (existing) return existing;
    encoded ??= transfer.encode(value);
    if (!this.#fits(encoded)) return value;
    return this.#register(encoded, shape.binary).ref;
  }

  #fits(encoded) {
    return (
      this.#roots.length < maxRoots && this.#bytes + encoded.length <= maxWire
    );
  }

  #register(encoded, binary, invocation) {
    this.#namespace ??= ++namespace;
    const write = invocation !== undefined;
    const offset = write ? 8 : 7;
    const input = Buffer.allocUnsafe(offset + encoded.length);
    input.write('LB');
    input[2] = write ? 2 : 1;
    input.writeUInt32BE(this.#namespace, 3);
    if (write) input[7] = Number(invocation);
    input.set(encoded, offset);
    const response = this.#engine.advance(input);
    if (response[0] === 69) throw Error(response.subarray(1).toString());
    if (write && response[0] === 85) return { data: undefined };
    const ref = this.#remember(
      response.subarray(0, 13),
      input.subarray(offset),
      binary
    );
    return { ref, data: write ? response.subarray(13) : undefined };
  }

  #remember(response, bytes, binary, replay = true) {
    assert.equal(response.length, 13);
    assert.equal(response.toString('ascii', 0, 5), 'Bref1');
    assert.equal(response.readUInt32BE(5), this.#namespace);
    assert.equal(response.readUInt32BE(9), this.#roots.length + 1);
    // The unpooled Wasm control lends its response until the next call.
    const ref = {
      $workflow: 'frame',
      value: Buffer.from(response.subarray(1)),
    };
    if (replay) this.#references.add(ref);
    const projected = binary ? views.decode(bytes) : undefined;
    this.#roots.push({ ref, bytes, single: singleArgument(projected) });
    if (binary) indexLeaves(this.#leaves, projected, ref);
    this.#bytes += bytes.length;
    return ref;
  }

  unpack(value) {
    if (value?.$workflow !== 'frame') return value;
    const token = Buffer.from(value.value);
    if (token.length > 12) {
      const leaf = this.#leaves.find((item) => item.ref.value.equals(token));
      if (!leaf) throw Error('unknown live binary leaf');
      return Buffer.from(leaf.bytes);
    }
    const root = this.#roots[token.readUInt32BE(8) - 1];
    if (!root || !root.ref.value.equals(token))
      throw Error('unknown live payload reference');
    // transfer.copyBuffers gives each use its own mutable bytes.
    return transfer.decode(root.bytes);
  }

  events(rows) {
    for (const { eventType, eventData } of rows) {
      const key = slots[eventType];
      if (key && eventData?.[key] !== undefined && !this.owns(eventData[key]))
        eventData[key] = this.pack(eventData[key]);
    }
  }

  #activate(guest, frame) {
    // The guest-codec control normally relays CBOR directly.
    // Only re-encode an activation when it actually contains a reference.
    if (!guest.runValue && !this.#roots.length) return frame;
    const activation = transfer.decode(frame);
    let changed = false;
    for (const job of activation.Activate.turn.jobs) {
      if (job.value?.$workflow !== 'frame') continue;
      job.value = this.unpack(job.value);
      changed = true;
    }
    if (guest.runValue) return activation;
    return changed ? transfer.encode(activation) : frame;
  }

  #hookValues(entries) {
    if (entries) for (const entry of entries) entry[1] = this.pack(entry[1]);
  }

  // Make space for another input/result pair in long chains. Rust can
  // decline if it could still emit a reference from this generation.
  #rotate() {
    if (this.#roots.length < maxRoots - 1 && this.#bytes < maxWire / 2) return;
    const input = Buffer.from([76, 85, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    input.writeUInt32BE(this.#namespace, 3);
    input.writeUInt32BE(namespace + 1, 7);
    const response = this.#engine.advance(input);
    if (response[0] === 85) return;
    if (response[0] === 69) throw Error(response.subarray(1).toString());
    assert.equal(response[0], 66);
    this.#namespace = ++namespace;
    this.#roots = [];
    this.#leaves = [];
    this.#references = new WeakSet();
    this.#bytes = 0;
  }

  reply(guest, frame) {
    const activation = this.#activate(guest, frame);
    let message;
    if (guest.runValue) {
      message = guest.runValue(activation);
      if (message instanceof Promise)
        return message.then((value) => this.#packReply(value));
    } else {
      const bytes = guest.runBinary(activation);
      if (bytes.length < threshold) return bytes;
      message = transfer.decode(bytes);
    }
    return this.#packReply(message);
  }

  #packReply(message) {
    this.#rotate();
    const { Reply: reply, Hooks: hooks } = message[1];
    this.#hookValues(hooks?.metadata);
    this.#hookValues(hooks?.aborts);
    for (const call of reply.calls) {
      const step = call.Step ?? call.RetryingStep;
      if (step) step.input = this.pack(step.input);
      if (call.SetAttributes)
        call.SetAttributes.changes = this.pack(call.SetAttributes.changes);
      // Guest CBOR encodes long sleeps as integer milliseconds.
      if (call.Sleep?.delay_ms > 0xffffffff)
        call.Sleep.delay_ms = BigInt(call.Sleep.delay_ms);
    }
    if (reply.result != null) reply.result = this.pack(reply.result);
    return transfer.encode(message);
  }

  decision(value) {
    if (!this.#roots.length || value === 'Replay' || value.RequiresSpec)
      return value;
    const complete = value.Complete;
    if (complete) complete.output = this.unpack(complete.output);
    for (const item of complete?.drain ?? value.Suspend) {
      if (item.type === 'step') item.args = this.unpack(item.args);
      if (item.type === 'attribute') item.changes = this.unpack(item.changes);
      if (item.type === 'hook' && item.metadata !== undefined)
        item.metadata = this.unpack(item.metadata);
      if (item.abortRequested) item.abortReason = this.unpack(item.abortReason);
    }
    return value;
  }
}
