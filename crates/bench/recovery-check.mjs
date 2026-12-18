// Cold-start conformance: discard the entire runtime after every decision.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadBindings } from './bridge.mjs';
import { nodeAdapter } from './continuation.mjs';
import { compileGuest } from './guest.mjs';
import { transfer } from './handles.mjs';
import { recover } from './recovery.mjs';

const trace = JSON.parse(
  readFileSync(new URL('../sdk/fixtures/reverse-join.json', import.meta.url))
);
const bindings = loadBindings();
const plain = nodeAdapter(bindings.wasm);
const compiled = nodeAdapter(bindings.wasm, true);

// The test journal has an immutable prefix identity at each turn. A real
// World must additionally validate its physical cursor and ordering rules.
function journal(run = 'reverse-join') {
  const records = [];
  const positions = [{ turns: 0, token: run }];
  return {
    run,
    read(base = positions[0]) {
      assert.deepEqual(base, positions[base.turns], 'changed prefix');
      return { history: records.slice(base.turns), position: positions.at(-1) };
    },
    commit(position, record) {
      assert.deepEqual(position, positions.at(-1), 'stale fence');
      assert.deepEqual(record, trace[records.length]);
      const token = createHash('sha256')
        .update(position.token)
        .update(transfer.encode(record))
        .digest('hex');
      records.push(structuredClone(record));
      positions.push({ turns: records.length, token });
      return positions.at(-1);
    },
  };
}

function cache() {
  return {
    load() {
      return this.data;
    },
    save(_, data) {
      this.data = Buffer.from(data);
    },
    delete() {
      this.data = undefined;
    },
  };
}

async function cuts(name, adapter, restore = adapter) {
  const log = journal();
  const store = cache();
  const sizes = [];
  for (const [i, expected] of trace.entries()) {
    const result = await recover(
      log,
      i ? restore : adapter,
      store,
      expected.turn
    );
    const resumed = adapter.checkpoint ? i : 0;
    assert.equal(result.after, resumed);
    assert.equal(result.replayed, i - resumed);
    if (store.data) sizes.push(store.data.length);
  }
  assert.equal(store.data, undefined);
  console.log(
    `${name}: ${sizes.length ? `${sizes.join(', ')} bytes at the four cuts` : 'stock replay'}`
  );
}

async function earlierBoundary(adapter) {
  const log = journal();
  const store = cache();
  await recover(log, adapter, store, trace[0].turn);
  // Keep the checkpoint from before the partial join. The suffix contains
  // both an empty decision and a timer arm, neither of which may escape.
  const partial = {
    ...adapter,
    checkpoint: {
      ...adapter.checkpoint,
      async open(bytes) {
        const session = await adapter.checkpoint.open(bytes);
        return { ...session, capture: () => undefined };
      },
    },
  };
  for (const index of [1, 2]) {
    const blocked = await recover(log, partial, store, trace[index].turn);
    assert.equal(blocked.after, 1);
  }
  const timer = await recover(log, adapter, store, trace[3].turn);
  assert.equal(timer.after, 1);
  assert.equal(timer.replayed, 2);
  assert.deepEqual(timer.record.effects, trace[3].effects);
}

async function fallback(change) {
  const log = journal();
  const store = cache();
  await recover(log, compiled, store, trace[0].turn);
  const provider = { ...compiled.checkpoint };
  change(log, store, provider);
  const result = await recover(
    log,
    { ...compiled, checkpoint: provider },
    store,
    trace[1].turn
  );
  assert.equal(result.after, 0);
  assert.equal(result.replayed, 1);
  assert.equal(store.data, undefined);
}

function checkScheduler() {
  const source = compiled.checkpoint.open();
  source.deliver([], trace[0].turn);
  const { scheduler } = transfer.decode(source.capture());
  source.dispose();
  const saved = transfer.decode(scheduler);
  for (const changed of [
    { ...saved, version: saved.version + 1 },
    { ...saved, pending: [saved.pending[0], saved.pending[0]] },
    { ...saved, pending: [[saved.next_id, 'Step']] },
    { ...saved, pending: [] },
  ]) {
    const engine = bindings.wasm();
    const restore = (data) =>
      engine.advance(Buffer.concat([Buffer.from('KR'), data]));
    assert.match(
      restore(transfer.encode(changed)).toString(),
      /invalid scheduler checkpoint/
    );
    assert.equal(restore(scheduler).toString(), 'K');
    assert.match(restore(scheduler).toString(), /fresh engine/);
  }
}

async function failures() {
  await fallback((_, store) => {
    store.data[33] ^= 1;
  });
  await fallback((log) => {
    log.run = 'another-run';
  });
  await fallback((_, __, provider) => {
    provider.build = 'another-build';
  });
  await fallback((_, __, provider) => {
    provider.format = 'another-format';
  });
  await fallback((log) => {
    const read = log.read;
    log.read = (base) => read(base && { ...base, token: 'fork' });
  });
  await fallback((_, __, provider) => {
    provider.open = () => ({
      deliver() {
        throw Error('unsupported region');
      },
      dispose() {},
    });
  });
  const store = cache();
  const conflict = journal();
  let writes = 0;
  conflict.commit = () => {
    writes++;
    throw Error('competing decision');
  };
  await assert.rejects(
    recover(conflict, compiled, store, trace[0].turn),
    /competing decision/
  );
  assert.equal(writes, 1);
  assert.equal(store.data, undefined);
  const log = journal();
  store.save = () => {
    throw Error('cache unavailable');
  };
  await recover(log, compiled, store, trace[0].turn);
  assert.equal(
    (await recover(log, compiled, store, trace[1].turn)).replayed,
    1
  );
}

checkScheduler();
await cuts('node:vm', plain);
await cuts('node:vm companion (Wasm)', compiled);
await cuts(
  'node:vm companion (Wasm → native)',
  compiled,
  nodeAdapter(bindings.napi, true)
);
await earlierBoundary(compiled);
await failures();
if (process.argv.includes('--dylink')) {
  const { imageAdapter } = await import('../dylink/host.mjs');
  const image = imageAdapter(
    undefined,
    compileGuest(undefined, undefined, { handles: true })
  );
  await cuts('QuickJS-WASI image', image);
  await earlierBoundary(image);
}
console.log('Cold recovery, suffix replay and fallback checks passed.');
