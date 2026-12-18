// Compare deliveries on copies of the same committed SQLite file. The
// incremental pair also commits the preceding turn on each connection.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGo, buildPython, loadLocalWorld } from './bridge.mjs';
import { portableValue, registry, transfer } from './handles.mjs';
import { configure, lines } from './invoice.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const check = process.argv.includes('--check');
const incremental = process.argv.includes('--incremental');
const comparisons = check ? [false, true] : [incremental];
const rounds = check ? 1 : Number(process.env.BENCH_ITERATIONS ?? 10);
const processes = check ? 1 : Number(process.env.BENCH_PROCESSES ?? 3);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
assert.ok(Number.isSafeInteger(processes) && processes > 0);
const open = loadLocalWorld();
const native = buildPython({ local: true });
buildGo({ local: true });
const hosts = {
  python: [
    'uv',
    'run',
    '--no-project',
    '--script',
    'crates/python/direct.py',
    native,
  ],
  go: ['go', 'run', '-C', 'crates/go', '-tags', 'native,local', '.', '-direct'],
};

function invoke(host, key, trials, receipt) {
  const [cmd, ...args] = hosts[host];
  const input = transfer.encode({
    key,
    trials,
    ...(receipt ? { receipt } : {}),
  });
  const data = execFileSync(cmd, args, {
    cwd: root,
    env: { ...process.env, CGO_ENABLED: '1' },
    input,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const results = transfer.decode(data);
  assert.equal(results.length, trials.length);
  return results;
}

async function withWorld(directory, key, fn) {
  const world = await open(directory);
  try {
    await world.request({
      op: 'configure',
      compression: 'zstd',
      format: 'cbor',
      key: Array.from(key),
    });
    return await fn((op, fields) => world.request({ op, ...fields }));
  } finally {
    world.close();
  }
}

function copy(source, destination) {
  // Copy only closed files. Never ignore uncheckpointed SQLite pages.
  assert.equal(
    statSync(join(source, 'world.db-wal'), { throwIfNoEntry: false })?.size ??
      0,
    0
  );
  mkdirSync(destination);
  copyFileSync(join(source, 'world.db'), join(destination, 'world.db'));
}

async function handoff(base) {
  const directory = join(base, 'archive');
  const key = randomBytes(32);
  const [{ run_id, outcome }] = invoke('python', key, [
    { directory, start: true, request: {} },
  ]);
  assert.deepEqual(outcome, {
    cursor: { seq: 3, seq_in_band: 3 },
    effects: [{ Listen: { id: 0, token: 'document' } }],
    result: null,
  });
  const extensions = registry(portableValue);
  const { Invoice } = configure(extensions);
  const file = randomBytes(65536);
  const invoice = extensions.reduce(
    new Invoice(1200, [...lines, { filename: 'invoice.pdf', contents: file }])
  );
  const request = {
    workflow_name: 'archive',
    run_id,
    expected_seq: 4,
    jobs: [{ receipt: 0 }],
  };
  const seed = join(base, 'invoice-seed');
  if (check || incremental) {
    copy(directory, seed);
    await withWorld(seed, key, async (call) => {
      const { seq } = await call('resume', {
        run_id,
        token: 'document',
        resume_id: 'approval',
        value: invoice,
      });
      assert.equal(seq, request.expected_seq);
    });
  }
  const [receipt] = invoke(
    'go',
    key,
    [{ directory, direct: true, request }],
    invoice
  );
  const expected = transfer.decode(transfer.encode(invoice));
  assert.deepEqual(receipt.outcome, {
    cursor: { seq: 6, seq_in_band: 5 },
    effects: [{ Step: { id: 1, name: 'store', input: expected } }],
    result: null,
  });
  const finish = {
    ...request,
    expected_seq: 6,
    jobs: [{ Step: { id: 1, value: 42 } }],
  };
  const saved = join(base, 'invoice-64KiB');
  copy(directory, saved);
  const [done] = invoke('python', key, [
    { directory, request: finish, finish: true },
  ]);
  assert.deepEqual(done.outcome, {
    cursor: { seq: 8, seq_in_band: 7 },
    result: 42,
    effects: [],
  });
  await withWorld(directory, key, async (call) => {
    const state = await call('load', { run_id });
    assert.equal(state.status, 'completed');
    assert.equal(state.history.length, 3);
    assert.deepEqual(state.history[1].turn.jobs[0].Hook.value, expected);
    assert.deepEqual(state.history[1].effects, receipt.outcome.effects);
    assert.equal(state.history[2].result, 42);
    assert.deepEqual(state.receipts, []);
  });
  console.error(
    'Encrypted SQLite: Python start → Go opaque receipt → Python class revival and completion passed.'
  );
  return {
    name: 'invoice-64KiB',
    directory: saved,
    seed,
    prime: request,
    key,
    request: finish,
    expected: done.outcome,
  };
}

async function timer(base, n) {
  const name = `timer-${n}`;
  const directory = join(base, name);
  const key = randomBytes(32);
  const seed = join(base, `${name}-seed`);
  const { run_id, seq, now_ms } = await withWorld(
    directory,
    key,
    async (call) => {
      const { run_id } = await call('start', {
        workflow_name: 'sequential',
        input: n,
      });
      let { seq, now_ms } = await call('load', { run_id });
      for (let i = 0; i < n; i++) {
        const jobs = i ? [{ Step: { id: i - 1, value: i } }] : [];
        const effect = { Step: { id: i, name: 'next', input: i } };
        const cursor = await call('commit', {
          run_id,
          expected_seq: seq,
          record: { turn: { jobs, now_ms }, effects: [effect], result: null },
        });
        seq = cursor.seq;
      }
      return { run_id, seq, now_ms };
    }
  );
  if (check || incremental) copy(directory, seed);
  const jobs = n ? [{ Step: { id: n - 1, value: n } }] : [];
  return withWorld(directory, key, async (call) => {
    const cursor = await call('commit', {
      run_id,
      expected_seq: seq,
      record: {
        turn: { jobs, now_ms },
        effects: [{ Arm: { id: n, deadline_ms: now_ms } }],
        result: null,
      },
    });
    return {
      name,
      directory,
      seed,
      prime: { run_id, workflow_name: 'sequential', expected_seq: seq, jobs },
      key,
      request: {
        run_id,
        workflow_name: 'sequential',
        expected_seq: cursor.seq,
        jobs: [{ Timer: { id: n } }],
      },
      expected: {
        cursor: { seq: cursor.seq + 2, seq_in_band: cursor.seq + 2 },
        effects: [{ Step: { id: n + 1, name: 'save', input: n } }],
        result: null,
      },
    };
  });
}

function median(rows) {
  const sorted = rows.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor((rows.length - 1) / 2)] +
      sorted[Math.floor(rows.length / 2)]) /
    2
  );
}

function trialSet(base, sample, host, index, prime) {
  const temp = mkdtempSync(join(base, 'pair-'));
  try {
    const trials = [];
    for (let i = 0; i < rounds + 2; i++) {
      for (const treatment of [Boolean(i % 2), !(i % 2)]) {
        const directory = join(temp, String(trials.length));
        copy(prime ? sample.seed : sample.directory, directory);
        trials.push({
          directory,
          request: sample.request,
          direct: prime || treatment,
          ...(prime ? { prime: sample.prime, retained: treatment } : {}),
        });
      }
    }
    const results = invoke(host, sample.key, trials);
    return results
      .map(({ outcome, ns }, i) => {
        assert.deepEqual(outcome, sample.expected);
        const { direct, retained } = trials[i];
        return { host, name: sample.name, index, direct, retained, ns };
      })
      .slice(4);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function compare(base, fixture, size, host, prime) {
  const rows = Array.from({ length: processes }, (_, i) =>
    trialSet(base, fixture, host, i, prime)
  );
  const us = (treatment) =>
    median(
      rows.map((set) =>
        median(
          set
            .filter((v) => (v.retained ?? v.direct) === treatment)
            .map((v) => v.ns)
        )
      )
    ) / 1000;
  const [a, b] = prime ? ['cold', 'retained'] : ['explicit', 'direct'];
  if (!check)
    console.error(
      `${host} ${fixture.name}, history ${size} B: ${a} ${us(false).toFixed(1)} µs, ${b} ${us(true).toFixed(1)} µs`
    );
  return rows.flat();
}

async function main(base) {
  const samples = [];
  if (check)
    invoke('python', randomBytes(32), [
      { directory: join(base, 'recovery'), request: {}, recovery: true },
    ]);
  const invoice = await handoff(base);
  const fixtures = [invoice];
  for (const n of check ? [0, 10] : [0, 100, 1000])
    fixtures.push(await timer(base, n));
  for (const fixture of fixtures) {
    const { key, directory, request } = fixture;
    const size = await withWorld(directory, key, async (call) => {
      const state = await call('load', { run_id: request.run_id });
      assert.equal(state.seq, request.expected_seq);
      return transfer.encode(state.history).length;
    });
    for (const host of Object.keys(hosts)) {
      for (const prime of comparisons) {
        samples.push(...compare(base, fixture, size, host, prime));
      }
    }
  }
  if (check)
    console.log(
      'Explicit, cold direct and retained deliveries matched every cursor, effect and result.'
    );
  else console.log(JSON.stringify({ rounds, processes, samples }));
}

const base = mkdtempSync(join(tmpdir(), 'workflow-direct-'));
try {
  await main(base);
} finally {
  rmSync(base, { recursive: true, force: true });
}
