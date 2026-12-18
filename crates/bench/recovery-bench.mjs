// End-to-end cold timer delivery on two copies of one checkpointed database.
// Capture the preceding suspension separately; no refresh in either timed arm.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hrtime } from 'node:process';
import { buildWasm, loadLocalWorld, wasmSession } from './bridge.mjs';
import { nodeAdapter } from './continuation.mjs';
import { compileGuest, workflow } from './guest.mjs';
import { configure, deliverCold } from './recovery-native.mjs';

const check = process.argv.includes('--check');
const rounds = check ? 1 : Number(process.env.BENCH_ITERATIONS ?? 10);
const sizes = check
  ? [0, 5]
  : (process.env.BENCH_LOG_SIZES ?? '0,10,100,1000').split(',').map(Number);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
assert.ok(sizes.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 100000));
const open = loadLocalWorld();
const wasm = new WebAssembly.Module(readFileSync(buildWasm()));
const create = () => wasmSession(wasm);
const adapters = [
  {
    name: 'node',
    make: (n) => ({
      replay: nodeAdapter(create, false, n),
      restore: nodeAdapter(create, true, n),
    }),
  },
];
if (process.argv.includes('--dylink')) {
  const { imageAdapter } = await import('../dylink/host.mjs');
  const program = compileGuest(workflow, undefined, { handles: true });
  adapters.push({
    name: 'quickjs',
    make(n) {
      const adapter = imageAdapter(n, program);
      return { replay: adapter, restore: adapter };
    },
  });
}

async function usingWorld(directory, key, fn) {
  const world = await open(directory);
  try {
    await configure(world, key);
    return await fn(world);
  } finally {
    world.close();
  }
}

function copy(source, target) {
  assert.equal(
    statSync(join(source, 'world.db-wal'), { throwIfNoEntry: false })?.size ??
      0,
    0
  );
  mkdirSync(target);
  copyFileSync(join(source, 'world.db'), join(target, 'world.db'));
}

const name = 'sequence';
async function fixture(root, n) {
  const directory = join(root, `seed-${n}`);
  const key = randomBytes(32);
  return usingWorld(directory, key, async (world) => {
    const { run_id } = await world.request({
      op: 'start',
      workflow_name: name,
      input: n,
    });
    let { now_ms, seq } = await world.request({ op: 'load', run_id });
    const turn = (i) => ({
      now_ms,
      jobs: i ? [{ Step: { id: i - 1, value: i } }] : [],
    });
    for (let i = 0; i < n; i++) {
      const record = {
        turn: turn(i),
        effects: [{ Step: { id: i, name: 'next', input: i } }],
        result: null,
      };
      ({ seq } = await world.request({
        op: 'commit',
        run_id,
        expected_seq: seq,
        record,
      }));
    }
    return {
      directory,
      key,
      run: run_id,
      n,
      prime: turn(n),
      timer: { now_ms: now_ms + 1000, jobs: [{ Timer: { id: n } }] },
    };
  });
}

async function pair(root, fixture, adapter, index) {
  const { key, run, n, prime, timer } = fixture;
  const tmp = mkdtempSync(join(root, 'pair-'));
  const paths = { restore: join(tmp, 'restore'), replay: join(tmp, 'replay') };
  try {
    copy(fixture.directory, paths.restore);
    const primed = await usingWorld(paths.restore, key, (world) =>
      deliverCold(world, run, name, adapter.restore, prime, 'capture')
    );
    assert.deepEqual(primed.record, {
      turn: prime,
      effects: [{ Arm: { id: n, deadline_ms: timer.now_ms } }],
      result: null,
    });
    assert.equal(primed.cursor.turns, n + 1);
    assert.ok(primed.saved, 'the capture must have reached SQLite');
    copy(paths.restore, paths.replay);
    const row = { n, index, save: primed.saved };
    const order = index % 2 ? ['restore', 'replay'] : ['replay', 'restore'];
    for (const mode of order) {
      await usingWorld(paths[mode], key, async (world) => {
        const start = hrtime.bigint();
        const result = await deliverCold(
          world,
          run,
          name,
          adapter[mode],
          timer,
          mode
        );
        row[mode] = Number(hrtime.bigint() - start);
        assert.equal(result.after, mode === 'restore' ? n + 1 : 0);
        assert.equal(result.replayed, mode === 'restore' ? 0 : n + 1);
        assert.deepEqual(result.record, {
          turn: timer,
          effects: [{ Step: { name: 'save', id: n + 1, input: n } }],
          result: null,
        });
        const seq = primed.cursor.seq + 2;
        assert.deepEqual(result.cursor, { seq, seq_in_band: seq });
        const state = await world.request({
          op: 'load_after',
          run_id: run,
          after: primed.cursor,
        });
        assert.deepEqual(state.history, [result.record]);
      });
    }
    return row;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function report(name, n, rows) {
  function median(fn) {
    const values = rows.map(fn).sort((a, b) => a - b);
    return (
      (values[Math.floor((rows.length - 1) / 2)] +
        values[Math.floor(rows.length / 2)]) /
      2
    );
  }
  const replay = median((row) => row.replay) / 1000;
  const restore = median((row) => row.restore) / 1000;
  const save = median((row) => row.save.ns) / 1000;
  const bytes = median((row) => row.save.bytes);
  const stored = median((row) => row.save.stored);
  const saved = (row) => row.replay - row.restore - row.save.ns;
  const net = median(saved) / 1000;
  const wins = rows.filter((row) => saved(row) > 0).length;
  console.error(
    `${name} ${n} steps: replay ${replay.toFixed(1)} µs, restore ${restore.toFixed(1)} µs, capture ${save.toFixed(1)} µs, ${bytes} → ${stored} B, paired saving ${net.toFixed(1)} µs (${wins}/${rows.length} wins)`
  );
}

const root = mkdtempSync(join(tmpdir(), 'workflow-recovery-bench-'));
try {
  const samples = [];
  for (const n of sizes) {
    const seed = await fixture(root, n);
    for (const { name, make } of adapters) {
      const adapter = make(n);
      const rows = [];
      for (let i = check ? 0 : -2; i < rounds; i++) {
        const row = await pair(root, seed, adapter, i);
        if (i >= 0) rows.push({ ...row, name });
      }
      if (!check) report(name, n, rows);
      samples.push(...rows);
    }
  }
  if (check)
    console.log(
      'Encrypted recovery: all replay and restored decisions, cursors and persisted suffixes matched.'
    );
  else console.log(JSON.stringify({ rounds, samples }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
