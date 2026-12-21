// Shared Rust codec through real binding boundaries. The application supplies
// two methods and a stable identity; all formats are selected outside the VM.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSerializationClass } from '../../packages/core/dist/class-serialization.js';
import {
  dehydrateStepReturnValue,
  hydrateStepReturnValue,
} from '../../packages/core/dist/serialization.js';
import {
  buildGo,
  buildPython,
  buildWasm,
  deliver,
  loadBindings,
  loadLocalWorld,
} from './bridge.mjs';
import { compileGuest, nodeGuest, quickGuest } from './guest.mjs';
import {
  payloadCodec,
  portableValue,
  registry,
  UnknownExtension,
} from './handles.mjs';
import { archive, configure, lines, replayFixture } from './invoice.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const binary = buildWasm();
const { napi, wasm } = loadBindings(binary);
const extensions = registry(portableValue);
const { Invoice } = configure(extensions);
registerSerializationClass(
  'workflow/extension/v1/1/com.example.Invoice',
  Invoice
);
const native = payloadCodec(napi(), extensions);
const portable = payloadCodec(wasm(), extensions);
const id = 'extension-check';
const order = new Invoice(1200, lines);
// The handoff exercises nested binary, not just the standalone byte fast path.
const attachment = randomBytes(64 * 1024);
const withFile = [...lines, { filename: 'receipt.pdf', contents: attachment }];
const attached = new Invoice(1200, withFile);
const program = compileGuest(archive, configure);

function check(value, cents, expected = lines) {
  assert.ok(value instanceof Invoice);
  assert.equal(value.total(), cents);
  assert.deepEqual(value.lines, expected);
}

function peers(frame) {
  const python = buildPython();
  const updated = execFileSync(
    'uv',
    [
      'run',
      '--no-project',
      '--script',
      'crates/python/extensions.py',
      python,
      binary,
    ],
    { cwd: root, input: frame }
  );
  check(native.decode(updated), 1230, withFile);
  buildGo();
  const forwarded = execFileSync(
    'go',
    ['run', '-tags', 'native', '.', '-wasm', binary, '-forward'],
    {
      cwd: join(root, 'crates/go'),
      env: { ...process.env, CGO_ENABLED: '1' },
      input: updated,
    }
  );
  assert.deepEqual(forwarded, updated);
  return portable.decode(forwarded);
}

async function checkUnknown() {
  const relay = payloadCodec(napi());
  const future = {
    ...extensions.reduce(attached),
    version: 2,
    // Even a known type below an unknown parent must stay untouched.
    data: { nested: extensions.reduce(attached) },
  };
  for (const format of ['devl', 'cbor']) {
    const frame = native.encode(attached, format);
    const unknown = relay.decode(frame);
    assert.ok(unknown instanceof UnknownExtension);
    assert.equal(unknown.type, 'com.example.Invoice');
    assert.equal(unknown.version, 1);
    assert.ok(Object.isFrozen(unknown));
    assert.deepEqual(Object.keys(unknown), ['type', 'version']);
    const forwarded = portable.encode(unknown, format);
    assert.deepEqual(forwarded, frame);
    check(native.decode(forwarded), 1200, withFile);

    const next = native.decode(relay.encode([future], format))[0];
    assert.ok(next instanceof UnknownExtension);
    assert.equal(next.version, 2);
    const copy = extensions.reduce(next);
    assert.deepEqual(copy, future);
    copy.data.nested.data.lines.at(-1).contents[0] ^= 1;
    assert.deepEqual(extensions.reduce(next), future);
  }

  const forward = compileGuest(async function forward(
    input,
    { hook, UnknownExtension }
  ) {
    const other = await hook('approval');
    for (const value of [input, other]) {
      if (
        !(value instanceof UnknownExtension) ||
        'data' in value ||
        'value' in value
      )
        throw Error('Expected an opaque extension');
    }
    return [input, other];
  });
  const known = extensions.reduce(order);
  for (const create of [nodeGuest, quickGuest]) {
    const guest = await create(relay.decode(native.encode(order)), forward);
    const session = wasm();
    try {
      deliver(session, guest, [], { now_ms: 0, jobs: [] });
      const done = deliver(session, guest, [], {
        now_ms: 1,
        jobs: [{ Hook: { id: 0, value: future } }],
      });
      // The host bridge can return Node Buffers for nested byte strings.
      assert.deepEqual(portableValue(done.result), [known, future]);
    } finally {
      guest.dispose();
    }
  }
}

async function roundTrip() {
  // Use the shipping SDK on each side of the devl boundary.
  check(await hydrateStepReturnValue(native.encode(order, 'devl'), id), 1200);
  check(portable.decode(await dehydrateStepReturnValue(order, id)), 1200);
  await checkUnknown();
  assert.throws(() => configure(extensions), /Duplicate extension/);
  assert.deepEqual(native.encode(order), portable.encode(order));
  const encoded = portable.encode(attached);
  assert.deepEqual(encoded, native.encode(attached));
  assert.ok(encoded.length < attachment.length + 8_000);
  const restored = portable.decode(encoded);
  // The next call overwrites WASM scratch memory. The returned nested view
  // must not refer to that memory, or to the caller's input.
  portable.encodeBytes(randomBytes(128 * 1024));
  check(restored, 1200, withFile);
  assert.notEqual(restored.lines.at(-1).contents, attachment);
  const open = loadLocalWorld();
  const dir = mkdtempSync(join(tmpdir(), 'workflow-extensions-'));
  const options = {
    op: 'configure',
    format: 'cbor',
    compression: 'zstd',
    key: Array.from(randomBytes(32)),
  };
  let world = await open(dir);
  try {
    await world.request(options);
    const { run_id } = await world.request({
      op: 'start',
      workflow_name: 'archive',
      input: extensions.reduce(attached),
    });
    const load = () => world.request({ op: 'load', run_id });
    const initial = await load();
    const guest = nodeGuest(initial.input, program);
    const first = deliver(wasm(), guest, [], {
      now_ms: initial.now_ms,
      jobs: [],
    });
    guest.dispose();
    await world.request({
      op: 'commit',
      run_id,
      record: first,
      expected_seq: initial.seq,
    });
    world.close();
    world = await open(dir);
    await world.request({ ...options, format: 'devl' });
    await assert.rejects(load, /codec mismatch/);
    await world.request(options);
    const pending = await load();
    const input = extensions.revive(pending.pending[0].Step.input);
    check(input, 1225, withFile);
    const result = peers(portable.encode(input));
    const replayGuest = await quickGuest(pending.input, program);
    try {
      const turn = {
        now_ms: pending.now_ms,
        jobs: [{ Step: { id: 0, value: extensions.reduce(result) } }],
      };
      let record = deliver(napi(), replayGuest, pending.history, turn);
      if (process.argv.includes('--dylink')) {
        const { linkedGuest } = await import('../dylink/host.mjs');
        const typed = await linkedGuest(
          pending.input,
          compileGuest(archive, configure, { handles: true })
        );
        try {
          const viaHandles = typed.deliver(pending.history, turn);
          assert.deepEqual(viaHandles, record);
          record = viaHandles;
        } finally {
          typed.dispose();
        }
      }
      await world.request({
        op: 'commit',
        run_id,
        record,
        expected_seq: pending.seq,
      });
    } finally {
      replayGuest.dispose();
    }
    const done = await load();
    assert.equal(done.status, 'completed');
    check(extensions.revive(done.history.at(-1).result), 1231, withFile);
    console.log(
      'Invoice: JS → Python → Go (unknown type) → QuickJS replay passed'
    );
  } finally {
    world.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function sample(name, value, binding, codec) {
  const bulk = name === 'binary' && codec.encodeBytes;
  const start = process.hrtime.bigint();
  const frame = await (bulk ? codec.encodeBytes(value) : codec.encode(value));
  const encoded = process.hrtime.bigint();
  const result = await (bulk ? codec.decodeBytes(frame) : codec.decode(frame));
  const decoded = process.hrtime.bigint();
  if (name === 'invoice') check(result, 1200);
  else assert.deepEqual(Buffer.from(result), Buffer.from(value));
  return {
    binding,
    bytes: frame.byteLength,
    encode: Number(encoded - start) / 1000,
    decode: Number(decoded - encoded) / 1000,
  };
}

function median(samples, field) {
  const times = samples.map((row) => row[field]).sort((a, b) => a - b);
  const mid = times.length / 2;
  return (times[mid - 1] + times[mid]) / 2;
}

async function measureReplay(name, jsonInput, binaryInput) {
  const previous = compileGuest(archive, configure, { binary: false });
  const cases = {
    json: replayFixture(jsonInput, extensions),
    binary: replayFixture(binaryInput, extensions),
  };
  for (const [vm, create] of [
    ['node', nodeGuest],
    ['quickjs', quickGuest],
  ]) {
    const rows = { json: [], binary: [] };
    const programs = [
      ['json', previous],
      ['binary', program],
    ];
    for (let i = -6; i < 30; i++) {
      programs.reverse();
      for (const [mode, compiled] of programs) {
        const { input, history, turn, expected } = cases[mode];
        const start = process.hrtime.bigint();
        const session = wasm();
        const guest = await create(input, compiled);
        try {
          const ready = process.hrtime.bigint();
          const record = deliver(session, guest, history, turn);
          const end = process.hrtime.bigint();
          check(extensions.revive(record.result), 1231, expected);
          if (i >= 0)
            rows[mode].push({
              setup: Number(ready - start) / 1000,
              replay: Number(end - ready) / 1000,
            });
        } finally {
          guest.dispose();
        }
      }
    }
    for (const [mode, samples] of Object.entries(rows)) {
      console.log(
        JSON.stringify({
          name,
          binding: `${vm}/${mode}`,
          setupUs: median(samples, 'setup'),
          replayUs: median(samples, 'replay'),
        })
      );
    }
  }
}

async function measure() {
  const bytes = new Uint8Array(randomBytes(65536));
  const cases = {
    'TS/devl': {
      encode: (v) => dehydrateStepReturnValue(v, id),
      decode: (v) => hydrateStepReturnValue(v, id),
    },
    'WASM/cbor': portable,
    'native/cbor': native,
  };
  for (const [name, value] of [
    ['invoice', order],
    ['binary', bytes],
  ]) {
    const rows = [];
    const entries = Object.entries(cases);
    if (name === 'invoice') {
      entries.push(
        [
          'WASM/json-bridge',
          payloadCodec(wasm(), extensions, { binary: false }),
        ],
        [
          'native/json-bridge',
          payloadCodec(napi(), extensions, { binary: false }),
        ]
      );
    }
    for (let round = -6; round < 30; round++) {
      entries.push(entries.shift());
      for (const [binding, codec] of entries) {
        const row = await sample(name, value, binding, codec);
        if (round >= 0) rows.push(row);
      }
    }
    for (const [binding] of entries) {
      const samples = rows.filter((row) => row.binding === binding);
      console.log(
        JSON.stringify({
          name,
          binding,
          bytes: median(samples, 'bytes'),
          encodeUs: median(samples, 'encode'),
          decodeUs: median(samples, 'decode'),
        })
      );
    }
  }
  await measureReplay('replay', order, order);
  // The legacy host uses its original base64 escape. Both sides start with
  // prebuilt histories. No conversion or fixture creation is timed here.
  const escaped = new Invoice(1200, [
    ...lines,
    {
      filename: 'receipt.pdf',
      contents: { $workflow: 'bytes', value: attachment.toString('base64') },
    },
  ]);
  await measureReplay('replay+file', escaped, attached);
}

if (!process.argv.includes('--bench-only')) await roundTrip();
if (!process.argv.includes('--check')) await measure();
