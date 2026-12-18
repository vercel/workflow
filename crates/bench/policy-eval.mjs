// Offline counterfactual for the paired encrypted QuickJS measurements.
// One independent process calibrates the policy. The others score its choices.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildWasm, wasmSession } from './bridge.mjs';
import { checkpointPolicy } from './policy.mjs';

const paths = process.argv.slice(2);
assert.ok(
  new Set(paths).size === paths.length && paths.length >= 2,
  'Supply a calibration file and separate evaluation files from recovery-bench.mjs --dylink'
);
const [training, ...evaluation] = paths.map((path) => {
  const rows = JSON.parse(readFileSync(path)).samples.filter(
    (row) => row.name === 'quickjs'
  );
  assert.ok(rows.length, `No QuickJS samples in ${path}`);
  return rows;
});
const groups = Object.groupBy(training, (row) => row.n);
assert.ok(
  Object.keys(groups).length >= 2,
  'Calibration needs multiple prefix lengths'
);
const samples = Object.entries(groups).flatMap(([count, rows]) => {
  function median(field) {
    const sorted = rows.map(field).sort((a, b) => a - b);
    return Math.round(
      (sorted[Math.floor((sorted.length - 1) / 2)] +
        sorted[Math.floor(sorted.length / 2)]) /
        2
    );
  }
  return [
    { Replay: { turns: Number(count) + 1, ns: median((r) => r.replay) } },
    { Restore: { ns: median((r) => r.restore) } },
    {
      Capture: {
        ns: median((r) => r.save.ns),
        packed_bytes: median((r) => r.save.bytes),
      },
    },
  ];
});
const binding = wasmSession(new WebAssembly.Module(readFileSync(buildWasm())));
// No runtime provider is opened. Only estimates from the training set enter
// Rust; neither evaluation timings nor workflow state inform the decisions.
const policy = checkpointPolicy(binding, {
  samples,
  maxBytes: 16 * 1024 * 1024 - 32,
});
const rows = evaluation.flat();
for (const hitBps of [10_000, 5_000, 2_500]) {
  let always = 0,
    chosen = 0,
    captures = 0;
  const sizes = new Set();
  for (const row of rows) {
    const gain = ((row.replay - row.restore) * hitBps) / 10_000 - row.save.ns;
    always += gain;
    if (policy.advise(row.n + 1, 0, hitBps) === 'Capture') {
      sizes.add(row.n);
      chosen += gain;
      captures++;
    }
  }
  console.log(
    JSON.stringify({
      hitBps,
      pairs: rows.length,
      captures,
      atSteps: [...sizes],
      meanSavingUsOverReplay: {
        always: Math.round(always / rows.length / 1000),
        policy: Math.round(chosen / rows.length / 1000),
      },
    })
  );
}
