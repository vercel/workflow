// Matched host-native experiments. Both drivers start with the same decoded
// records and time a complete delivery through the Rust commit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGo, buildPython, buildWasm } from './bridge.mjs';
import { portableValue, registry, transfer } from './handles.mjs';
import { expectedPrefix } from './history.mjs';
import { configure, lines } from './invoice.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const check = process.argv.includes('--check');
const rounds = check ? 1 : Number(process.env.BENCH_ITERATIONS ?? 30);
const processes = check ? 1 : Number(process.env.BENCH_PROCESSES ?? 3);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
assert.ok(Number.isSafeInteger(processes) && processes > 0);

function timer(steps) {
  const turn = { now_ms: steps + 1000, jobs: [{ Timer: { id: steps } }] };
  const expected = {
    turn,
    effects: [{ Step: { id: steps + 1, name: 'save', input: steps } }],
    result: null,
  };
  return {
    name: `timer-${steps}`,
    steps,
    history: expectedPrefix(steps),
    expected,
  };
}

// The workflow passes a hook result into a step, then returns the step
// result. Opaque variants explicitly opt into forwarding both values.
function document(name, value) {
  const start = {
    turn: { now_ms: 0, jobs: [] },
    effects: [{ Listen: { id: 0, token: 'document' } }],
    result: null,
  };
  const store = {
    turn: { now_ms: 1, jobs: [{ Hook: { id: 0, value } }] },
    effects: [{ Step: { id: 1, name: 'store', input: value } }],
    result: null,
  };
  const result = { stored: true };
  return {
    name,
    history: [start, store],
    expected: {
      turn: { now_ms: 2, jobs: [{ Step: { id: 1, value: result } }] },
      effects: [],
      result,
    },
  };
}

const types = registry(portableValue);
const { Invoice } = configure(types);
const cases = [
  timer(0),
  timer(100),
  timer(1000),
  document('bytes-64KiB', Buffer.alloc(65536, 0xa5)),
  document('invoice', types.reduce(new Invoice(1200, lines))),
  document(
    'invoice-64KiB',
    types.reduce(
      new Invoice(1200, [...lines, { contents: Buffer.alloc(65536, 0xa5) }])
    )
  ),
];
const input = transfer.encode(cases);
const python = buildPython();
const wasm = buildWasm();
buildGo();
const hosts = [
  [
    'python',
    'uv',
    [
      'run',
      '--no-project',
      '--script',
      'crates/python/bench.py',
      wasm,
      '--native',
      python,
      '--native-cases',
    ],
  ],
  [
    'go',
    'go',
    ['run', '-C', 'crates/go', '-tags', 'native', '.', '-native-cases'],
  ],
];
const samples = [];
for (let processIndex = 0; processIndex < processes; processIndex++) {
  hosts.reverse();
  for (const [host, cmd, args] of hosts) {
    const rows = JSON.parse(
      execFileSync(cmd, [...args, ...(check ? ['--check'] : [])], {
        cwd: root,
        env: {
          ...process.env,
          CGO_ENABLED: '1',
          BENCH_ITERATIONS: String(rounds),
        },
        input,
        stdio: ['pipe', 'pipe', 'inherit'],
      })
    );
    const width = host === 'go' ? [3, 5] : [2, 3];
    assert.equal(
      rows.length,
      rounds *
        cases.reduce((n, c) => n + width[Number(c.steps === undefined)], 0)
    );
    for (const row of rows) samples.push({ host, processIndex, ...row });
  }
}
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor(sorted.length / 2)] +
      sorted[Math.floor((sorted.length - 1) / 2)]) /
    2
  );
}
if (check) {
  console.log(
    'Python and Go native transports matched the timer and forwarding records.'
  );
} else {
  for (const [host] of hosts) {
    for (const { name } of cases) {
      const group = samples.filter((x) => x.host === host && x.name === name);
      const us = {};
      for (const binding of new Set(group.map((row) => row.binding))) {
        const medians = Array.from({ length: processes }, (_, i) => {
          const times = group
            .filter((row) => row.binding === binding && row.processIndex === i)
            .map((row) => row.ns);
          assert.equal(times.length, rounds);
          return median(times);
        });
        us[binding] = Number((median(medians) / 1000).toFixed(2));
      }
      console.error(host, name, 'µs', us);
    }
  }
  console.log(JSON.stringify({ rounds, processes, samples }));
}
