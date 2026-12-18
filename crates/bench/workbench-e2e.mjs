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
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAddon, buildWasm } from './bridge.mjs';
import {
  cases as baseCases,
  lockCases,
  spec10Cases,
} from './workbench-cases.mjs';
import { inspectState } from './workbench-state.mjs';

const name = process.env.WORKFLOW_EXPERIMENTAL_CORE;
assert.ok(name === 'rust-wasm' || name === 'rust-native', 'select a Rust core');
assert.ok(process.env.WORKBENCH_APP_PATH, 'stage the Next workbench first');
const app = resolve(process.env.WORKBENCH_APP_PATH);
const spec = Number(process.env.WORKFLOW_CORE_SPEC ?? 9);
const cases = { 9: baseCases, 10: spec10Cases, 11: lockCases }[spec];
assert.ok(cases, 'expected WORKFLOW_CORE_SPEC=9, 10 or 11');
const out = resolve(
  'target/workflow-ci',
  name,
  spec === 9 ? '.' : `spec-${spec}`
);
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
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --enable-source-maps`,
  WORKFLOW_TARGET_WORLD: 'local',
  WORKFLOW_LOCAL_DATA_DIR: join(app, '.next/workflow-data'),
  WORKFLOW_LOCAL_BASE_URL: origin,
  WORKFLOW_SPEC_VERSION: String(spec),
  WORKFLOW_VM: 'node',
  WORKFLOW_E2E_EXPECT_START_HOOK: '1',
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
const baseline = new Map(cases.map((c) => [c.title, c]));
assert.equal(baseline.size, cases.length, 'duplicate E2E case');
const pattern = `(?:^| )(?:${cases.map(({ title }) => RegExp.escape(title)).join('|')})$`;

function reached(run, deliveries) {
  const { outcome } = run;
  return deliveries.some(({ runId, stats }) => {
    if (runId !== run.runId) return false;
    if (outcome === 'cancelled') return stats.suspensions && stats.writePlans;
    if (outcome === 'failed')
      return baseline.get(run.testName)?.missingWorkflow
        ? stats.registrationFailures
        : stats.userFailures;
    return stats.completions;
  });
}

async function awaitTerminal(tracked, status) {
  // Some SDK tests finish as soon as they read the first stream packet.
  // The workflow still has to close its writers and commit its outcome.
  const deadline = Date.now() + 30_000;
  let pending = tracked;
  while (Date.now() < deadline) {
    pending = pending.filter(({ runId }) =>
      ['pending', 'running'].includes(status.get(runId)?.status)
    );
    if (!pending.length) break;
    await delay(100);
  }
}

async function trackedRuns(db) {
  const sidecar = 'e2e-diagnostics-nextjs-turbopack-local.json';
  copyFileSync(sidecar, join(out, 'runs.json'));
  const tracked = JSON.parse(readFileSync(sidecar, 'utf8'));
  const runs = [];
  const status = db.prepare(
    `SELECT status, json_extract(doc, '$.specVersion') AS version,
     json_extract(doc, '$.executionContext.workflowVm') AS guest FROM runs WHERE run_id = ?`
  );
  await awaitTerminal(tracked, status);
  // The first concurrent force case to reach the shared capability probe
  // owns both starts in the sidecar. Its cleanup races resume with cancel.
  const probe =
    db.prepare(`SELECT json_extract(doc, '$.eventData.token') AS token
    FROM events WHERE run_id = ? AND event_type = 'hook_created'
    AND json_extract(doc, '$.eventData.token') GLOB 'force-probe-*'`);
  const probes = [];
  const children = db.prepare(`SELECT run_id AS runId, status FROM runs
    WHERE json_extract(doc, '$.attributes.$rootRunId') = ?`);
  // The diagnostics sidecar records each test's starts in order, even
  // when the other tests' starts interleave with them.
  const outcomes = new Map();
  for (const {
    title,
    copies = 1,
    runs = 1,
    outcome = 'completed',
    outcomes: ordered,
  } of cases) {
    outcomes.set(title, ordered?.slice() ?? Array(copies * runs).fill(outcome));
  }
  const byId = new Map();
  for (const run of tracked) {
    const prior = byId.get(run.runId);
    if (prior) {
      assert.equal(prior.testName, run.testName);
      prior.tracks++;
      continue;
    }
    run.tracks = 1;
    byId.set(run.runId, run);
    const { status: actual } = status.get(run.runId);
    runs.push(run);
    const match = probe.get(run.runId);
    if (match) {
      probes.push(match.token);
      assert.ok(['completed', 'cancelled'].includes(actual));
      run.outcome = actual;
      run.testName = 'force-claim capability probe';
      continue;
    }
    run.outcome = outcomes.get(run.testName)?.shift();
    assert.ok(run.outcome, `unexpected run for ${run.testName}`);
    assert.equal(actual, run.outcome, run.testName);
    const { descendants, state } = baseline.get(run.testName);
    if (state) run.state = await inspectState(db, run.runId);
    if (descendants) runs.push(...childRuns(children, run, descendants));
  }
  assert.equal(probes.length, spec === 9 ? 2 : 0, 'force-claim probe count');
  assert.equal(probes[0], probes[1]);
  checkTracks(byId);
  for (const [title, remaining] of outcomes)
    assert.equal(remaining.length, 0, `missing run for ${title}`);
  if (spec === 9)
    runs.push(JSON.parse(readFileSync(join(out, 'retention.json'), 'utf8')));
  assert.equal(new Set(runs.map((r) => r.runId)).size, runs.length);
  checkEngines(runs, status);
  return runs;
}

function childRuns(children, run, expected) {
  const spawned = children.all(run.runId);
  assert.equal(spawned.length, expected, run.testName);
  return spawned.map((child) => {
    assert.equal(child.status, 'completed', child.runId);
    return {
      runId: child.runId,
      testName: `${run.testName} (child)`,
      outcome: child.status,
    };
  });
}

function checkEngines(runs, status) {
  for (const run of runs) {
    const { version, guest } = status.get(run.runId);
    assert.equal(version, spec, run.runId);
    assert.equal(guest, baseline.get(run.testName)?.guest ?? 'node', run.runId);
    run.guest = guest;
  }
}

function checkTracks(byId) {
  // Some child tests both startTracked() and explicitly trackRun() the
  // same parent. Check every expected occurrence without counting it twice.
  for (const [title, group] of Object.entries(
    Object.groupBy(byId.values(), (r) => r.testName)
  )) {
    const tracks = baseline.get(title)?.tracks ?? 1;
    assert.deepEqual(
      group.map((r) => r.tracks),
      Array.isArray(tracks) ? tracks : group.map(() => tracks),
      title
    );
  }
}

function checkDelivery(row, guest, runId) {
  assert.equal(row.name, name);
  assert.equal(row.runSpecVersion, spec);
  assert.equal(row.guest, guest, `${runId}: wrong guest selection`);
  if (row.stats.starts)
    assert.equal(row.stats.engine, guest, `${runId}: wrong guest execution`);
  assert.equal(row.stats.writerError, undefined);
  assert.equal(row.stats.dispatchError, undefined);
  assert.equal(row.stats.codec?.fallback ?? 0, 0, `${runId}: codec fallback`);
}

async function checkRuns() {
  const report = JSON.parse(readFileSync(join(out, 'vitest.json'), 'utf8'));
  const passed = report.testResults.flatMap((suite) =>
    suite.assertionResults
      .filter((t) => t.status === 'passed')
      .map((t) => t.title)
  );
  const expected = cases.flatMap(({ title, copies = 1 }) =>
    Array(copies).fill(title)
  );
  assert.deepEqual(passed.sort(), expected.toSorted(), 'E2E baseline changed');
  const db = new DatabaseSync(join(env.WORKFLOW_LOCAL_DATA_DIR, 'world.db'), {
    readOnly: true,
  });
  let runs;
  try {
    runs = await trackedRuns(db);
    writeFileSync(
      join(out, 'verified-runs.json'),
      JSON.stringify(runs, null, 2)
    );
  } finally {
    db.close();
  }
  // A race winner can publish run_completed while the handler is still
  // draining a losing inline body. Wait for the actual delivery records.
  const deadline = Date.now() + 30_000;
  let deliveries;
  for (;;) {
    deliveries = readFileSync(evidence, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map(JSON.parse);
    if (runs.every((r) => reached(r, deliveries)) || Date.now() >= deadline)
      break;
    await delay(100);
  }
  for (const run of runs) {
    const { runId, testName, outcome, guest } = run;
    const rows = deliveries.filter((d) => d.runId === runId);
    assert.ok(rows.length, `${testName}: no Rust deliveries for ${runId}`);
    for (const row of rows) checkDelivery(row, guest, runId);
    const count = (key) => rows.reduce((n, d) => n + d.stats[key], 0);
    assert.ok(
      count('starts') && count('writePlans'),
      `${runId}: missing Rust plans`
    );
    checkOutcome(run, count);
    console.log(
      `${name} ${testName} ${runId}: ${outcome}, ${rows.length} deliveries, ${count('writePlans')} write plans`
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### ${name} · Next.js / Local World · spec ${spec}\n\n${passed.length} SDK tests passed${spec === 9 ? ' plus Local World zero retention' : ''}, ${runs.length} verified Rust runs; ${report.numPendingTests} tests outside this baseline.\n\n${[...new Set(passed)].map((test) => `- ${test}`).join('\n')}\n`
    );
}

function checkOutcome({ runId, testName, outcome, state }, count) {
  const { queued, missingWorkflow, resourceRefusal } =
    baseline.get(testName) ?? {};
  assert.equal(
    count('completions'),
    Number(outcome === 'completed'),
    `${runId}: completion count`
  );
  assert.equal(
    count('userFailures'),
    Number(outcome === 'failed' && !missingWorkflow),
    `${runId}: failed write count`
  );
  assert.equal(
    count('registrationFailures'),
    Number(!!missingWorkflow),
    `${runId}: registration failure count`
  );
  assert.equal(
    count('workflowErrors'),
    Number(outcome === 'failed' && !resourceRefusal),
    `${runId}: guest throw count`
  );
  assert.equal(
    count('resourceRefusals'),
    Number(!!resourceRefusal),
    `${runId}: spec refusal count`
  );
  // The CLI cancels out of band after the test sees wait_created. Rust
  // must have suspended this run, never completed or failed it.
  if (outcome === 'cancelled') assert.ok(count('suspensions') > 0);
  if (queued)
    assert.ok(count('stepDecisions') > 0, `${runId}: no queued Rust step`);
  if (state)
    assert.ok(count('stateRecoveries') > 0, `${runId}: no cold state recovery`);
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
      env: {
        ...env,
        APP_NAME: 'nextjs-turbopack',
        DEV_TEST_CONFIG: JSON.stringify({
          name: 'nextjs-turbopack',
          vm: 'node',
        }),
        DEPLOYMENT_URL: origin,
      },
    }
  );
  if (spec === 9)
    execFileSync(
      process.execPath,
      ['crates/bench/workbench-retention.mjs', join(out, 'retention.json')],
      {
        stdio: 'inherit',
        env,
        timeout: 60_000,
      }
    );
  await checkRuns();
} finally {
  server.kill('SIGTERM');
}
