import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Encoder } from 'cbor-x';
import {
  build,
  buildGo,
  buildPython,
  buildWasm,
  deliver,
  loadBindings,
} from './bridge.mjs';
import { sharedFixtures } from './fixtures.mjs';
import { nodeGuest, quickGuest } from './guest.mjs';
import { measureHistory } from './history.mjs';

const golden = JSON.parse(
  readFileSync(
    new URL('../sdk/fixtures/reverse-join.json', import.meta.url),
    'utf8'
  )
);

const rust = build('bench', ['-p', 'workflow-sdk-rs', '--example', 'bench']);

function dispatch(record, ready) {
  let now = record.turn.now_ms + 10;
  for (const { Step: step, Arm: timer } of record.effects) {
    if (step) {
      const { id, name, input } = step;
      const value = name === 'lookup' ? input + 10 : input;
      ready.push({ Step: { id, value } });
    } else {
      now = timer.deadline_ms;
      ready.push({ Timer: { id: timer.id } });
    }
  }
  return { now_ms: now, jobs: [ready.pop()] };
}

// Match the native example's scripted World, including the commandless turn.
async function run(createGuest, createSession, restore) {
  const log = [];
  const ready = [];
  let session = createSession();
  let guest = await createGuest();
  let history = [];
  let turn = { now_ms: 0, jobs: [] };
  try {
    while (true) {
      const record = deliver(session, guest, history, turn);
      history = [];
      log.push(record);
      if (record.result !== null) return log;
      turn = dispatch(record, ready);
      if (restore && turn.jobs[0].Timer) {
        guest.dispose();
        guest = undefined;
        session = createSession();
        guest = await createGuest();
        history = log;
      }
    }
  } finally {
    guest?.dispose();
  }
}

const wasm = buildWasm();
const bindings = loadBindings(wasm);
const guests = { node: nodeGuest, quickjs: quickGuest };
const check = process.argv.includes('--check');
const history = process.argv.includes('--history');
const options = [
  ...(check ? ['--check'] : []),
  ...(history ? ['--history'] : []),
];

function runPython() {
  const script = fileURLToPath(new URL('../python/bench.py', import.meta.url));
  const output = execFileSync(
    'uv',
    [
      'run',
      '--no-project',
      '--script',
      script,
      wasm,
      '--native',
      buildPython(),
      ...options,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const result = JSON.parse(output);
  console.error(
    `Python ${result.python}: asyncio conformance passed via Wasmtime ${result.wasmtime}, PyO3 CBOR and typed callbacks.`
  );
  return result;
}

function runGo() {
  buildGo();
  const output = execFileSync(
    'go',
    ['run', '-tags', 'native', '.', '-wasm', wasm, ...options],
    {
      cwd: fileURLToPath(new URL('../go/', import.meta.url)),
      env: { ...process.env, CGO_ENABLED: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  );
  const result = JSON.parse(output);
  assert.ok(result.cgo, 'native Go binding missing');
  console.error(
    `${result.go}: conformance passed via wazero, cgo CBOR, typed callbacks and pull.`
  );
  return result;
}

async function compareBindings(warmup, rounds, measure) {
  const samples = [];
  for (const [vm, createGuest] of Object.entries(guests)) {
    const cases = Object.entries(bindings);
    for (let round = -warmup; round < rounds; round++) {
      cases.reverse();
      for (const [binding, createSession] of cases) {
        const times = await measure({ createGuest, createSession, deliver });
        if (round >= 0) samples.push({ name: `${vm}-${binding}`, ...times });
      }
    }
  }
  return samples;
}

async function verifyCuts(trace, createGuest, createSession, program) {
  for (let cut = 0; cut < trace.length; cut++) {
    const guest = await createGuest(undefined, program);
    const session = createSession();
    try {
      let history = trace.slice(0, cut);
      for (const record of trace.slice(cut)) {
        assert.deepEqual(deliver(session, guest, history, record.turn), record);
        history = [];
      }
    } finally {
      guest.dispose();
    }
  }
}

function verifyProtocol() {
  const encoder = new Encoder({ useRecords: false, variableMapSize: true });
  const empty = { Deliver: { history: [], turn: { now_ms: 0, jobs: [] } } };
  for (const createSession of Object.values(bindings)) {
    for (const invalid of [
      encoder.encode([1, empty]),
      Buffer.concat([encoder.encode([2, empty]), Buffer.from([0])]),
      Buffer.from(JSON.stringify(empty)),
    ]) {
      const response = createSession().advance(invalid);
      assert.equal(response[0], 'E'.charCodeAt(0));
    }
  }
}

async function verifyFixtures() {
  verifyProtocol();
  const { program, traces, control, controls, store, payloads } =
    sharedFixtures();
  const mismatched = structuredClone(golden.slice(0, 3));
  mismatched[0].effects[0].Step.input++;
  const changed = structuredClone(payloads.document.slice(0, 2));
  changed[1].effects[0].Step.input.lines[0].price += 1;
  for (const createGuest of Object.values(guests)) {
    for (const createSession of Object.values(bindings)) {
      for (const trace of Object.values(traces)) {
        await verifyCuts(trace, createGuest, createSession, program);
      }
      for (const trace of Object.values(controls)) {
        await verifyCuts(trace, createGuest, createSession, control);
      }
      for (const trace of Object.values(payloads)) {
        await verifyCuts(trace, createGuest, createSession, store);
      }
      const changedGuest = await createGuest(undefined, store);
      try {
        assert.throws(
          () =>
            deliver(
              createSession(),
              changedGuest,
              changed,
              payloads.document[2].turn
            ),
          /turn 1: replay diverged/
        );
      } finally {
        changedGuest.dispose();
      }
      const guest = await createGuest();
      try {
        assert.throws(
          () => deliver(createSession(), guest, mismatched, golden[3].turn),
          /turn 0: replay diverged/
        );
      } finally {
        guest.dispose();
      }
    }
  }
}

async function measureTrace(extraSamples) {
  await verifyFixtures();
  const samples = execFileSync(rust, check ? ['--check'] : [], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse);
  samples.push(...extraSamples);
  for (const restore of [false, true]) {
    const rows = await compareBindings(
      check ? 1 : 6,
      check ? 0 : 30,
      async ({ createGuest, createSession }) => {
        const start = process.hrtime.bigint();
        const trace = await run(createGuest, createSession, restore);
        const ns = Number(process.hrtime.bigint() - start);
        assert.deepEqual(trace, golden);
        return { restore, ns };
      }
    );
    samples.push(...rows);
  }
  console.error(
    'All adapters matched the retained and replayed reference trace.'
  );
  if (!check) {
    for (const name of new Set(samples.map((s) => s.name))) {
      const medians = [false, true].map((restore) => {
        const times = samples
          .filter((s) => s.name === name && s.restore === restore)
          .map((s) => s.ns)
          .sort((a, b) => a - b);
        const mid = times.length / 2;
        return ((times[mid - 1] + times[mid]) / 2000).toFixed(3);
      });
      console.error(
        `${name}: retained ${medians[0]} µs, replay ${medians[1]} µs`
      );
    }
  }
  return samples;
}

const extraSamples = [];
const versions = {};
for (const [flag, runHost] of [
  ['--python', runPython],
  ['--go', runGo],
]) {
  if (!process.argv.includes(flag)) continue;
  const { samples, ...metadata } = runHost();
  extraSamples.push(...samples);
  Object.assign(versions, metadata);
}
const samples = history
  ? await measureHistory({ compareBindings, rust, check, extraSamples })
  : await measureTrace(extraSamples);
if (!check) {
  console.log(
    JSON.stringify({
      scenario: history ? 'history' : 'reverse-join',
      node: process.version,
      arch: process.arch,
      platform: process.platform,
      rustc: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(),
      ...versions,
      samples,
    })
  );
}
