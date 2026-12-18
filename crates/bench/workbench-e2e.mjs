// Use the existing Next workbench and E2E assertions. Only the server loads
// the experiment. The client, CLI and SQLite World are the ordinary SDK.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAddon, buildWasm } from './bridge.mjs';

const name = process.env.WORKFLOW_EXPERIMENTAL_CORE;
assert.ok(name === 'rust-wasm' || name === 'rust-native', 'select a Rust core');
assert.ok(process.env.WORKBENCH_APP_PATH, 'stage the Next workbench first');
const app = resolve(process.env.WORKBENCH_APP_PATH);
const out = resolve('target/workflow-ci', name);
mkdirSync(out, { recursive: true });
const evidence = join(out, 'deliveries.jsonl');
const log = join(out, 'server.log');
const binary =
  name === 'rust-wasm'
    ? buildWasm({ simulator: true })
    : buildAddon(false, false, true);
const port = process.env.PORT || '3109';
const origin = `http://localhost:${port}`;
const env = {
  ...process.env,
  WORKFLOW_TARGET_WORLD: 'local',
  WORKFLOW_LOCAL_DATA_DIR: join(app, '.next/workflow-data'),
  WORKFLOW_LOCAL_BASE_URL: origin,
  WORKFLOW_SPEC_VERSION: '9',
  WORKFLOW_VM: 'node',
  WORKFLOW_PUBLIC_MANIFEST: '1',
  WORKFLOW_MAX_INLINE_STEPS: '2',
  WORKFLOW_OPTIMISTIC_INLINE_START: '0',
  WORKFLOW_OPTIMISTIC_BACKGROUND_START: '0',
  WORKFLOW_ORCHESTRATOR_LINGER_MS: '0',
  WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS: '0',
  NEXT_TELEMETRY_DISABLED: '1',
};
delete env.WORKFLOW_EXPERIMENTAL_CORE;

// Exact names, including both addTenWorkflow fixtures. Growing the
// baseline requires a real run with Rust evidence for every added case.
const expected = [
  'addTenWorkflow',
  'addTenWorkflow',
  'promiseAllWorkflow',
  'sleepingWorkflow',
  'parallelSleepWorkflow',
  'sleepWinsRaceWorkflow',
  'stepWinsRaceWorkflow',
];
const pattern = `(?:^| )(?:${[...new Set(expected)].join('|')})$`;

async function checkRuns() {
  const report = JSON.parse(readFileSync(join(out, 'vitest.json'), 'utf8'));
  const passed = report.testResults.flatMap((suite) =>
    suite.assertionResults
      .filter((t) => t.status === 'passed')
      .map((t) => t.title)
  );
  assert.deepEqual(passed.sort(), expected.toSorted(), 'E2E baseline changed');
  const sidecar = 'e2e-diagnostics-nextjs-turbopack-local.json';
  copyFileSync(sidecar, join(out, 'runs.json'));
  const runs = JSON.parse(readFileSync(sidecar, 'utf8'));
  assert.deepEqual(runs.map((r) => r.testName).sort(), expected.toSorted());
  assert.equal(new Set(runs.map((r) => r.runId)).size, expected.length);
  // A race winner can publish run_completed while the handler is still
  // draining a losing inline body. Wait for the actual delivery records.
  const deadline = Date.now() + 30_000;
  let deliveries;
  for (;;) {
    deliveries = readFileSync(evidence, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map(JSON.parse);
    const completed = new Set(
      deliveries.filter((d) => d.stats.completions).map((d) => d.runId)
    );
    if (runs.every((r) => completed.has(r.runId)) || Date.now() >= deadline)
      break;
    await delay(100);
  }
  for (const { runId, testName } of runs) {
    const rows = deliveries.filter((d) => d.runId === runId);
    assert.ok(rows.length, `${testName}: no Rust deliveries for ${runId}`);
    for (const row of rows) {
      assert.equal(row.name, name);
      assert.equal(row.stats.writerError, undefined);
      assert.equal(row.stats.dispatchError, undefined);
      assert.equal(
        row.stats.codec?.fallback ?? 0,
        0,
        `${runId}: codec fallback`
      );
    }
    const count = (key) => rows.reduce((n, d) => n + d.stats[key], 0);
    assert.ok(
      count('starts') && count('writePlans'),
      `${runId}: missing Rust plans`
    );
    assert.equal(count('completions'), 1, `${runId}: missing Rust completion`);
    if (testName === 'promiseAllWorkflow')
      assert.ok(count('stepDecisions') > 0, `${runId}: no queued Rust step`);
    console.log(
      `${name} ${testName} ${runId}: ${rows.length} deliveries, ${count('writePlans')} write plans`
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### ${name} · Next.js / Local World\n\n${runs.length} verified Rust runs; ${report.numPendingTests} tests outside this baseline.\n\n${[...new Set(passed)].map((test) => `- ${test}`).join('\n')}\n`
    );
}

async function ready(server) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    assert.equal(server.exitCode, null, `Next exited; see ${log}`);
    try {
      const response = await fetch(
        `${origin}/.well-known/workflow/v1/manifest.json`,
        {
          signal: AbortSignal.timeout(5000),
        }
      );
      if (response.ok && (await response.text()).includes('addTenWorkflow'))
        return;
    } catch {
      // Next may not yet be listening or may still be compiling the route.
    }
    await delay(500);
  }
  throw Error(`Workflow manifest unavailable; see ${log}`);
}

execFileSync(process.execPath, ['../scripts/generate-workflows-registry.js'], {
  cwd: app,
  env,
  stdio: 'inherit',
});
writeFileSync(evidence, '');
const fd = openSync(log, 'w');
const preload = new URL('./workbench-preload.mjs', import.meta.url).href;
const server = spawn(
  process.execPath,
  ['node_modules/next/dist/bin/next', 'dev', '--turbopack', '--port', port],
  {
    cwd: app,
    stdio: ['ignore', fd, fd],
    env: {
      ...env,
      WORKFLOW_CORE_BINARY: binary,
      WORKFLOW_CORE_EVIDENCE: evidence,
      WORKFLOW_EXPERIMENTAL_CORE: name,
      NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${preload}`,
    },
  }
);
closeSync(fd);
console.log(`Starting ${name} on ${origin}; server log: ${log}`);
try {
  await ready(server);
  execFileSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      'packages/core/e2e/e2e.test.ts',
      '-t',
      pattern,
      '--hideSkippedTests',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${join(out, 'vitest.json')}`,
    ],
    {
      stdio: 'inherit',
      timeout: 300_000,
      env: { ...env, APP_NAME: 'nextjs-turbopack', DEPLOYMENT_URL: origin },
    }
  );
  await checkRuns();
} finally {
  server.kill('SIGTERM');
}
