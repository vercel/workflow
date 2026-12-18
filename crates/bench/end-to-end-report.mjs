// Render the same measurements locally and in the opt-in CI job. Keep
// primary samples separate from the extra, instrumented delivery passes.
import { readFileSync } from 'node:fs';

const { system, summary, iterations, processes, profiles } = JSON.parse(
  readFileSync(process.argv[2], 'utf8')
);
const cases = Object.keys(summary[0].cases);
const stack = (row) => `${row.guest} / ${row.binding}`;
const ms = (n) => n.toFixed(2);
function table(columns, rows) {
  console.log(`\n| Stack | ${columns.join(' | ')} |`);
  console.log(`| --- |${' ---: |'.repeat(columns.length)}`);
  for (const row of summary)
    console.log(`| ${stack(row)} | ${rows(row).join(' | ')} |`);
}

console.log(`### End-to-end delivery: median / p95 (ms)

${system.cpu}, ${system.platform} ${system.arch}, Node ${system.node}, ${system.rust}.
${processes * iterations} samples per cell (${iterations} per process). Peak RSS covers all workloads in a worker.
Compare stacks within this run; timings do not gate CI.`);
table([...cases, 'Peak RSS (MiB)'], ({ cases: results, memory }) => [
  ...cases.map((id) => `${ms(results[id].p50)} / ${ms(results[id].p95)}`),
  (memory.finished.peakRss / 2 ** 20).toFixed(1),
]);

for (const id of cases.filter((key) => key.startsWith('timer'))) {
  console.log(`\n### ${id}: cold wake to step entry (ms)

Wake is the primary median. Other columns are medians from ${profiles * processes}
separate Rust probes and exclude the final step body.`);
  table(
    [
      'Wake',
      'VM setup',
      'Guest turns',
      'Rust calls',
      'Host CBOR',
      'Boot restores / VMs',
    ],
    (row) => {
      const { timerToBodyMs, wake } = row.cases[id];
      return [
        ms(timerToBodyMs),
        ...['guestSetupMs', 'guestRunMs', 'advanceMs', 'codecMs'].map((key) =>
          wake ? ms(wake[key]) : '—'
        ),
        wake?.bootstrapRestores === undefined
          ? '—'
          : `${wake.bootstrapRestores} / ${wake.guests}`,
      ];
    }
  );
}

console.log(`\n### Process memory after GC (MiB)

Medians across workers, before the separate probes. V8's physical heap includes its young generation. Categories overlap.`);
const mib = (bytes) =>
  bytes === undefined ? '—' : (bytes / 2 ** 20).toFixed(1);
table(
  [
    'Loaded RSS',
    'Final RSS',
    'JS heap used',
    'V8 physical',
    'Young generation',
    'External',
  ],
  ({ memory: { loaded, finished } }) =>
    [
      loaded.rss,
      finished.rss,
      finished.heapUsed,
      finished.heapPhysical,
      finished.newSpacePhysical,
      finished.external,
    ].map(mib)
);
