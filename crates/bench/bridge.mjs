import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Frame, mapSlots, payloadOp, transfer } from './handles.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function build(name, args, env = process.env) {
  // Apple's loader can reject stripped Mach-O string tables. Keep the
  // native bridge loadable with the same workaround as the Python wheel.
  const keepSymbols =
    process.platform === 'darwin' &&
    name === 'workflow_core_bridge' &&
    !args.includes('wasm32-unknown-unknown');
  const messages = execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--profile',
      'workflow-bench',
      ...(keepSymbols
        ? [
            '--config',
            'profile.workflow-bench.package.workflow-core-bridge.strip="none"',
          ]
        : []),
      '--message-format=json-render-diagnostics',
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      env,
    }
  );
  const artifact = messages
    .trim()
    .split('\n')
    .map(JSON.parse)
    .find(
      (line) => line.reason === 'compiler-artifact' && line.target.name === name
    );
  return artifact.executable ?? artifact.filenames[0];
}

const bridge = ['-p', 'workflow-core-bridge'];

export function buildWasm({ shadow = false, simulator = false } = {}) {
  return build('workflow_core_bridge', [
    ...bridge,
    ...(shadow ? ['--features', 'shadow'] : []),
    ...(simulator ? ['--features', 'simulator'] : []),
    '--target',
    'wasm32-unknown-unknown',
  ]);
}

export function buildPython({ local = false } = {}) {
  return build(
    'workflow_core_bridge',
    [
      ...bridge,
      '--no-default-features',
      '--features',
      local ? 'python,local' : 'python',
      '--target-dir',
      local ? 'target/local-python' : 'target/python',
    ],
    { ...process.env, PYO3_BUILD_EXTENSION_MODULE: '1' }
  );
}

export function buildGo({ local = false } = {}) {
  return build('workflow_core_bridge', [
    ...bridge,
    '--no-default-features',
    '--features',
    local ? 'ffi,local' : 'ffi',
    '--target-dir',
    local ? 'target/local-go' : 'target/ffi',
  ]);
}

export function buildAddon(
  local,
  shadow = false,
  simulator = false,
  vercel = false
) {
  const native = build('workflow_core_bridge', [
    ...bridge,
    ...(local ? ['--features', 'local'] : []),
    ...(shadow ? ['--features', 'shadow'] : []),
    ...(simulator ? ['--features', 'simulator'] : []),
    ...(vercel ? ['--features', 'node-vercel'] : []),
  ]);
  const addon = `${native}${local ? '.local' : ''}${shadow ? '.shadow' : ''}${simulator ? '.simulator' : ''}${vercel ? '.vercel' : ''}.node`;
  // Other test workers may already have this file memory-mapped. Never
  // truncate a loaded addon when packaging or running concurrent probes.
  const staged = `${addon}.${process.pid}.tmp`;
  try {
    copyFileSync(native, staged);
    renameSync(staged, addon);
  } finally {
    rmSync(staged, { force: true });
  }
  return addon;
}

export function loadLocalWorld({
  binary = true,
  addon = buildAddon(true),
} = {}) {
  const { openLocalWorld } = createRequire(import.meta.url)(addon);
  return async (directory) => {
    const world = await openLocalWorld(directory);
    return {
      async request(command) {
        if (binary) {
          const message = mapSlots(
            command,
            (v) => (v instanceof Frame ? v.wire() : v),
            true
          );
          const response = await world.request(
            Buffer.concat([Buffer.from([87, 1]), transfer.encode(message)])
          );
          const result = transfer.decode(response);
          return mapSlots(result, (v) =>
            v?.$workflow === 'frame' ? new Frame(v.value) : v
          );
        }
        const response = await world.request(
          Buffer.from(JSON.stringify(command))
        );
        return JSON.parse(response, (_, value) =>
          value?.$workflow === 'frame'
            ? new Frame(Buffer.from(value.value, 'base64'))
            : value
        );
      },
      close: () => world.close(),
    };
  };
}

export function loadBindings(
  binary,
  { shadow = false, simulator = false } = {}
) {
  const compiled = new WebAssembly.Module(
    readFileSync(binary ?? buildWasm({ shadow, simulator }))
  );
  const { Session } = createRequire(import.meta.url)(
    buildAddon(false, shadow, simulator)
  );
  return {
    wasm: simulator ? wasmPool(compiled) : () => wasmSession(compiled),
    napi: () => new Session(),
  };
}

function exchange(api, bytes) {
  const ptr = api.reserve(bytes.length);
  new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
  const len = api.advance();
  return Buffer.from(api.memory.buffer, api.output(), len);
}

export function wasmSession(compiled) {
  const api = new WebAssembly.Instance(compiled).exports;
  return { advance: (bytes) => exchange(api, bytes) };
}

// Only pool the Rust module. Every caller gets an exclusive lease and a
// fresh engine; no guest realm or view into linear memory crosses leases.
export function wasmPool(compiled) {
  const idle = [];
  const maxIdle = 4;
  const maxBytes = 2 * 1024 * 1024;
  let instances = 0;
  let leases = 0;
  function create() {
    const reused = idle.length > 0;
    let api = idle.pop();
    if (!api) {
      api = new WebAssembly.Instance(compiled).exports;
      instances++;
    }
    leases++;
    return {
      reused,
      advance(bytes) {
        if (!api) throw Error('closed simulator session');
        try {
          const frame = exchange(api, bytes);
          // A guest can keep a reference to its activation's backing store.
          // Give it a dedicated buffer, not Wasm memory or a Node slab.
          if (frame[0] === 71) {
            const copy = Buffer.allocUnsafeSlow(frame.length);
            copy.set(frame);
            return copy;
          }
          return Buffer.from(frame);
        } catch (error) {
          // A trap can leave Rust in the middle of a mutation or borrow.
          api = undefined;
          throw error;
        }
      },
      close() {
        const instance = api;
        api = undefined;
        if (!instance || idle.length >= maxIdle) return;
        // Linear memory can grow but never shrink.
        if (instance.memory.buffer.byteLength > maxBytes) return;
        instance.reset();
        idle.push(instance);
      },
    };
  }
  create.snapshot = () => ({
    leases,
    instances,
    idle: idle.length,
    bytes: idle.reduce((n, api) => n + api.memory.buffer.byteLength, 0),
  });
  return create;
}

function delivery(history, turn, after) {
  return after === undefined
    ? { Deliver: { history, turn } }
    : { Resume: { after, history, turn } };
}

export function encodeDelivery(history, turn, after) {
  const message = mapSlots(
    delivery(history, turn, after),
    (value) => value,
    true
  );
  return transfer.encode([2, message]);
}

export function deliver(session, guest, history, turn, after) {
  if (guest.frames && after !== undefined)
    throw new Error('Frame arena requires its own restore adapter');
  if (guest.frames) return deliverFrames(session, guest, history, turn);
  if (guest.runBinary) {
    let input = encodeDelivery(history, turn, after);
    while (true) {
      const frame = session.advance(input);
      const body = frame.subarray(1);
      switch (String.fromCharCode(frame[0])) {
        case 'G':
          input = guest.runBinary(body);
          break;
        case 'H':
          return transfer.decode(body);
        case 'E':
          throw new Error(body.toString());
        default:
          throw new Error('Unknown binary Workflow Core frame');
      }
    }
  }
  // The VM already produces JSON. Relay it directly without building a
  // second object graph or interning individual values in JavaScript.
  let input = JSON.stringify(delivery(history, turn, after));
  while (true) {
    const frame = session.advance(Buffer.from(`J[2,${input}]`));
    const body = frame.toString('utf8', 1);
    switch (String.fromCharCode(frame[0])) {
      case 'G':
        input = guest.runJSON(body);
        break;
      case 'H':
        return JSON.parse(body);
      case 'E':
        throw new Error(body);
      default:
        throw new Error('Unknown Workflow Core frame');
    }
  }
}

async function deliverFrames(session, guest, history, turn) {
  // Avoid bouncing already resident buffers back through WASM. These aliases
  // live only for this call; Rust owns identity and lifetime across retries.
  const sent = new WeakMap();
  const resident = new Map();
  const put = (value) => {
    if (sent.has(value)) return sent.get(value);
    const id = payloadOp(session, '+', value.bytes()).readUInt32BE();
    sent.set(value, id);
    resident.set(id, value);
    return id;
  };
  const get = (id) => {
    if (resident.has(id)) return resident.get(id);
    const buf = Buffer.allocUnsafe(4);
    buf.writeUInt32BE(id);
    return new Frame(payloadOp(session, '?', buf));
  };
  let input = { Deliver: { history, turn } };
  while (true) {
    const message = transfer.encode([2, mapSlots(input, put, true)]);
    const frame = session.advance(Buffer.concat([Buffer.from('F'), message]));
    const body = frame.subarray(1);
    switch (String.fromCharCode(frame[0])) {
      case 'G':
        input = await guest.run(mapSlots(transfer.decode(body), get));
        break;
      case 'H': {
        const result = mapSlots(transfer.decode(body), get);
        payloadOp(session, '-');
        return result;
      }
      case 'E':
        throw new Error(body.toString());
      default:
        throw new Error('Unknown Workflow Core frame');
    }
  }
}
