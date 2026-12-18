// Build once, then run one variant per isolated Node process. Workers never
// overlap: the simulator controls a process-wide World and virtual Date.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAddon, buildWasm } from './bridge.mjs';
import { withBundle } from './scenario-book.mjs';

const check = process.argv.includes('--check');
const fullScan = process.argv.includes('--full-scan');
const hostCodec = !fullScan && !process.argv.includes('--guest-codec');
const options = {
  fullScan,
  hostCodec,
  quickHostCodec: hostCodec && !process.argv.includes('--quickjs-guest-codec'),
  quickBootstrap: !process.argv.includes('--fresh-quickjs'),
  inlinePayloads: fullScan || process.argv.includes('--inline-payloads'),
  sdkCodec: fullScan || process.argv.includes('--sdk-codec'),
  fresh: fullScan || process.argv.includes('--fresh'),
  namedFrames: fullScan || process.argv.includes('--named-frames'),
  allDecisions: fullScan || process.argv.includes('--all-decisions'),
};
function count(key, fallback) {
  const n = check ? 1 : Number(process.env[key] ?? fallback);
  assert.ok(Number.isSafeInteger(n) && n > 0, `invalid ${key}`);
  return n;
}
const processes = count('BENCH_PROCESSES', 3);
const iterations = count('BENCH_ITERATIONS', 20);
const warmups = count('BENCH_WARMUPS', 5);
const profiles = count('BENCH_PROFILES', 3);
function sweep(key, max = Number.MAX_SAFE_INTEGER) {
  const values = process.env[key]?.split(',').map(Number);
  if (values)
    assert.ok(
      values.every((n) => Number.isSafeInteger(n) && n > 0 && n <= max) &&
        new Set(values).size === values.length,
      `invalid ${key}`
    );
  return values;
}
const sizes = sweep('BENCH_LOG_SIZES');
const binarySizes = sweep('BENCH_BINARY_SIZES', 1024 * 1024);
assert.ok(!sizes || !binarySizes, 'choose one scaling sweep');
const settings = {
  PORT: '3000',
  WORKFLOW_TARGET_WORLD: 'local',
  WORKFLOW_MAX_INLINE_STEPS: '2',
  WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD: '0',
  WORKFLOW_RUN_AHEAD_DEPTH: '10',
  WORKFLOW_ALLOW_SPECULATIVE_DECISIONS: '0',
  WORKFLOW_TURBO: '1',
  WORKFLOW_OPTIMISTIC_INLINE_START: '0',
  WORKFLOW_OPTIMISTIC_BACKGROUND_START: '0',
  WORKFLOW_ORCHESTRATOR_LINGER_MS: '0',
  WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS: '0',
  WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS: '0',
  WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS: '0',
  WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES: '0',
};
const variants = ['node', 'quickjs'].flatMap((guest) =>
  ['sdk', 'wasm', 'napi'].map((binding) => ({ guest, binding }))
);
const worker = fileURLToPath(
  new URL('./end-to-end-worker.mjs', import.meta.url)
);
const digest = (path) =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}
function summary({ guest, binding }, runs) {
  const group = runs.filter((r) => r.binding === binding && r.guest === guest);
  const medianOf = (rows, key) => median(rows.map((row) => row[key]));
  const memory = {};
  for (const stage of ['loaded', 'finished']) {
    memory[stage] = Object.fromEntries(
      Object.keys(group[0][stage]).map((k) => [
        k,
        medianOf(
          group.map((r) => r[stage]),
          k
        ),
      ])
    );
  }
  const cases = {};
  for (const name of Object.keys(group[0].results)) {
    const rows = group.flatMap((r) => r.results[name].rows);
    const probes = group.flatMap((r) => r.results[name].probes ?? []);
    const latencies = rows.map((r) => r.ms).sort((a, b) => a - b);
    const stats = {
      p50: median(latencies),
      p95: latencies[Math.ceil(rows.length * 0.95) - 1],
      runsPerSecond:
        (1000 * rows.length) / latencies.reduce((a, b) => a + b, 0),
      cpuMs: medianOf(rows, 'cpuMs'),
    };
    if (name.startsWith('timer')) {
      stats.timerMs = medianOf(rows, 'timerMs');
      stats.timerToBodyMs = medianOf(rows, 'timerToBodyMs');
    }
    if (probes.length) {
      const fields = [
        'calls',
        'sessions',
        'reuses',
        'bytesIn',
        'bytesOut',
        'controlMs',
        'advanceMs',
        'setupMs',
        'releaseMs',
        'codecMs',
        'guests',
        'bootstrapRestores',
        'activations',
        'guestSetupMs',
        'guestRunMs',
        'guestDisposeMs',
      ];
      stats.bridge = Object.fromEntries(
        fields.map((k) => [k, medianOf(probes, k)])
      );
      if (probes[0].wake) {
        const wakes = probes.map((p) => p.wake);
        stats.wake = Object.fromEntries(
          Object.keys(wakes[0]).map((k) => [k, medianOf(wakes, k)])
        );
      }
    }
    cases[name] = stats;
    console.error(
      `${guest}/${binding} ${name}: ${stats.p50.toFixed(2)} ms p50, ${stats.p95.toFixed(2)} ms p95, ${stats.runsPerSecond.toFixed(1)} runs/s`
    );
  }
  return { guest, binding, memory, cases };
}

function verify(reference, run) {
  for (const [name, expected] of Object.entries(reference.results)) {
    const { work } = run.results[name];
    const label = `${name} ${run.guest}/${run.binding}`;
    for (const key of ['events', 'bodies', 'deliveries', 'elapsed', 'work']) {
      assert.equal(work[key], expected.work[key], `${label} differs on ${key}`);
    }
    if (run.guest === 'node' || run.binding !== 'sdk') {
      assert.equal(work.order, expected.work.order, `${label} physical order`);
      assert.equal(work.output, expected.work.output, `${label} output bytes`);
      assert.equal(work.calls, expected.work.calls, `${label} World calls`);
    }
  }
}

async function benchmark({ workflowIds, flowBundlePath }) {
  const directory = dirname(flowBundlePath);
  const binary = {
    wasm: join(directory, 'bridge.wasm'),
    napi: join(directory, 'bridge.node'),
  };
  copyFileSync(buildWasm({ simulator: true }), binary.wasm);
  copyFileSync(buildAddon(false, false, true), binary.napi);
  const runs = [];
  for (let round = 0; round < processes; round++) {
    // Rotate by four to put each binding first once in three rounds.
    for (let i = 0; i < variants.length; i++) {
      const { guest, binding } = variants[(i + 4 * round) % variants.length];
      console.error(`Process ${round + 1}/${processes}: ${guest}/${binding}`);
      const config = {
        guest,
        binding,
        ...options,
        binary: binary[binding],
        iterations,
        warmups,
        profiles,
        sizes,
        binarySizes,
        workflowIds,
        flowBundlePath,
      };
      const output = execFileSync(
        process.execPath,
        ['--expose-gc', worker, JSON.stringify(config)],
        {
          encoding: 'utf8',
          timeout: 300_000,
          maxBuffer: 32 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'inherit'],
          env: {
            ...process.env,
            ...settings,
            WORKFLOW_VM: binding === 'sdk' ? guest : 'node',
          },
        }
      );
      const run = JSON.parse(output);
      if (runs.length) verify(runs[0], run);
      runs.push(run);
    }
  }
  const system = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    release: release(),
    cpu: cpus()[0].model,
    rust: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(),
  };
  const hashes = {
    bundle: digest(flowBundlePath),
    wasm: digest(binary.wasm),
    napi: digest(binary.napi),
  };
  const report = {
    system,
    hashes,
    settings,
    ...options,
    iterations,
    warmups,
    profiles,
    sizes,
    binarySizes,
    processes,
    runs,
  };
  if (check) console.error('All six variants matched the reference.');
  else {
    report.summary = variants.map((v) => summary(v, runs));
    console.log(JSON.stringify(report, null, 2));
  }
}

await withBundle(
  new URL('./end-to-end-workflows.ts', import.meta.url),
  benchmark
);
