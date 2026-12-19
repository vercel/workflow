// Run the same unfiltered suite as tests.yml against a production build.
// The test client uses the shipping SDK. Only the server gets the Rust host.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkDelivery, ready } from './workbench-shared.mjs';

const app = process.env.WORKBENCH_APP_PATH;
assert.ok(app, 'stage and build the Next workbench first');
const world = process.env.WORKFLOW_TARGET_WORLD || 'local';
const postgres = world === '@workflow/world-postgres';
assert.ok(postgres || world === 'local');
if (postgres) assert.ok(process.env.WORKFLOW_POSTGRES_URL);
const name = 'rust-wasm';
const vm = process.env.WORKFLOW_VM || 'node';
assert.ok(['node', 'quickjs'].includes(vm));
const out = resolve(
  'target/workflow-ci',
  `${postgres ? 'postgres' : 'local-prod'}-${vm}`
);
mkdirSync(out, { recursive: true });
const evidence = join(out, 'deliveries.jsonl');
const port = process.env.PORT || '3000';
const origin = `http://localhost:${port}`;
const env = {
  ...process.env,
  APP_NAME: 'nextjs-turbopack',
  WORKFLOW_VM: vm,
  WORKFLOW_TARGET_WORLD: world,
  WORKFLOW_LOCAL_DATA_DIR: join(app, '.next/workflow-data'),
  WORKFLOW_PUBLIC_MANIFEST: '1',
  WORKFLOW_LOCAL_BASE_URL: origin,
  NEXT_TELEMETRY_DISABLED: '1',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --enable-source-maps`,
};
delete env.WORKFLOW_EXPERIMENTAL_CORE;
delete env.WORKFLOW_SPEC_VERSION;

// A local server could read an untraced file. A deployed flow cannot.
function checkTrace() {
  const trace = join(
    app,
    '.next/server/app/.well-known/workflow/v1/flow/route.js.nft.json'
  );
  const { files } = JSON.parse(readFileSync(trace, 'utf8'));
  const shipped = new Set(files.map((file) => resolve(dirname(trace), file)));
  const directory = join(app, '.workflow-core');
  for (const file of readdirSync(directory)) {
    assert.ok(
      shipped.has(join(directory, file)),
      `missing flow asset: ${file}`
    );
  }
}

// The three Vitest files have independent collectors. Inspect the dedicated
// test World as well, so missing deliveries for agent runs, app-side starts
// and untracked children cannot hide behind a passing Vitest result.
async function openReader() {
  if (postgres) {
    const { createWorld } = await import(
      '../../packages/world-postgres/dist/index.js'
    );
    return createWorld({ skipWorkers: true });
  }
  const { createWorld } = await import(
    '../../packages/world-local/dist/index.js'
  );
  return createWorld({
    dataDir: env.WORKFLOW_LOCAL_DATA_DIR,
    queueAuthKey: 'read',
    recoverActiveRuns: false,
  });
}

async function listRuns(reader, previous = new Map()) {
  const runs = new Map();
  let cursor;
  for (;;) {
    const page = await reader.runs.list({
      resolveData: 'none',
      pagination: { limit: 100, cursor },
    });
    for (const {
      runId,
      workflowName,
      status,
      executionContext,
      specVersion,
    } of page.data) {
      if (previous.has(runId)) continue;
      runs.set(runId, {
        runId,
        workflowName,
        status,
        guest: executionContext?.workflowVm,
        specVersion,
      });
    }
    if (!page.hasMore) return runs;
    assert.ok(page.cursor && page.cursor !== cursor, 'invalid run cursor');
    cursor = page.cursor;
  }
}

function checkSuite() {
  const report = JSON.parse(readFileSync(join(out, 'vitest.json'), 'utf8'));
  const suites = report.testResults;
  const counts = {};
  for (const file of ['e2e', 'e2e-agent', 'e2e-dynamic-workflow']) {
    const suite = suites.find((s) => s.name.endsWith(`/${file}.test.ts`));
    assert.ok(suite, `missing ${file} suite`);
    if (file === 'e2e') checkSkips(suite.assertionResults);
    else if (postgres || file === 'e2e-agent')
      assert.ok(
        suite.assertionResults.every((t) => t.status === 'passed'),
        `incomplete ${file} suite`
      );
    counts[file] = suite.assertionResults.filter(
      (t) => t.status === 'passed'
    ).length;
  }
  // Node additionally runs eight explicit QuickJS starts and the
  // Node-only early advance test.
  assert.ok(counts.e2e >= (vm === 'node' ? 200 : 191), 'missing core tests');
  assert.ok(counts['e2e-agent'] >= 19, 'missing agent tests');
  if (!postgres) {
    // The stock Local production lane deliberately disables dynamic code.
    // Count the enabled pass separately, without counting the syntax test twice.
    const dynamic = JSON.parse(readFileSync(join(out, 'dynamic.json'), 'utf8'));
    assert.equal(dynamic.testResults.length, 1);
    assert.equal(dynamic.numPassedTests, dynamic.numTotalTests);
    counts['e2e-dynamic-workflow'] = dynamic.numPassedTests;
  }
  assert.ok(counts['e2e-dynamic-workflow'] >= 6, 'missing dynamic tests');
  return counts;
}

// Permit only the version and environment gates already in the SDK suite.
// A new skip must not be masked by a new passing test.
function checkSkips(results) {
  const allowed = new Set([
    'experimental_rateLimit: fails a run created below spec 10',
    'experimental_lock: fails a run created below spec 11',
    'declines to take a token from a run whose runtime predates involuntary disposal: the claimer gets an ordinary HookConflictError',
    'experimental_retention: 0 purges the run payloads once the run finishes',
  ]);
  if (vm === 'quickjs')
    allowed.add('parallelBranchesAdvanceIndependentlyWorkflow');
  for (const test of results) {
    if (test.status !== 'passed')
      assert.ok(allowed.has(test.title), `unexpected skip: ${test.title}`);
  }
}

function checkRun({ runId, guest, specVersion, status }, events = []) {
  assert.equal(specVersion, 11, runId);
  for (const row of events) checkDelivery(row, name, specVersion, guest);
  const count = (key) => events.reduce((sum, row) => sum + row.stats[key], 0);
  if (!count('starts') || !count('writePlans')) return false;
  if (status === 'completed') return count('completions') === 1;
  if (status === 'failed')
    return count('registrationFailures') + count('userFailures') === 1;
  return status === 'cancelled' && count('suspensions') > 0;
}

async function checkRuns(reader, previous) {
  const counts = checkSuite();
  const tracked = JSON.parse(
    readFileSync('e2e-diagnostics-nextjs-turbopack-local.json', 'utf8')
  );
  writeFileSync(join(out, 'runs.json'), JSON.stringify(tracked, null, 2));
  const deadline = Date.now() + 30_000;
  for (;;) {
    const runs = await listRuns(reader, previous);
    for (const { runId } of tracked)
      assert.ok(runs.has(runId), `missing tracked run ${runId}`);
    const rows = readFileSync(evidence, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map(JSON.parse);
    const groups = Object.groupBy(rows, (row) => row.runId);
    const missing = [];
    for (const run of runs.values())
      if (!checkRun(run, groups[run.runId])) missing.push(run.runId);
    if (missing.length && Date.now() < deadline) {
      await delay(250);
      continue;
    }
    if (missing.length) {
      writeFileSync(
        join(out, 'incomplete-runs.json'),
        JSON.stringify(
          missing.map((id) => ({
            ...runs.get(id),
            deliveries: groups[id] ?? [],
          })),
          null,
          2
        )
      );
      assert.fail(`missing Rust delivery evidence: ${missing.join(', ')}`);
    }
    const verified = [...runs.values()];
    assert.ok(
      verified.filter((r) =>
        r.workflowName.includes('/100_durable_agent_e2e//')
      ).length >= counts['e2e-agent']
    );
    assert.ok(
      verified.filter((r) => r.workflowName.startsWith('workflow//dynamic/'))
        .length >= 6
    );
    assert.ok(
      verified.filter((r) => r.guest === vm).length >= counts.e2e,
      `missing ${vm} guests`
    );
    writeFileSync(
      join(out, 'verified-runs.json'),
      JSON.stringify(verified, null, 2)
    );
    const summary = `${name} / ${vm} on ${world}: ${counts.e2e} core, ${counts['e2e-agent']} agent, ${counts['e2e-dynamic-workflow']} dynamic tests; ${runs.size} verified runs, ${rows.length} Rust deliveries.`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    return;
  }
}

async function runSuite(dynamicOnly = false) {
  const log = join(out, dynamicOnly ? 'dynamic-server.log' : 'server.log');
  const dynamic = dynamicOnly || postgres;
  const fd = openSync(log, 'w');
  const server = spawn(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'start', '--port', port],
    {
      cwd: app,
      stdio: ['ignore', fd, fd],
      env: {
        ...env,
        ...(dynamic
          ? { WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS: '1' }
          : { WORKFLOW_QUEUE_AUTH: 'off' }),
        ...(postgres && { WORKFLOW_POSTGRES_SKIP_WORKERS: '0' }),
        WORKFLOW_EXPERIMENTAL_CORE: name,
        WORKFLOW_CORE_EVIDENCE: evidence,
      },
    }
  );
  closeSync(fd);
  try {
    await ready(server, origin, log);
    execFileSync(
      'pnpm',
      [
        ...(dynamicOnly
          ? ['vitest', 'run', 'packages/core/e2e/e2e-dynamic-workflow.test.ts']
          : ['run', 'test:e2e']),
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${join(out, dynamicOnly ? 'dynamic.json' : 'vitest.json')}`,
      ],
      {
        stdio: 'inherit',
        timeout: 900_000,
        env: {
          ...env,
          DEPLOYMENT_URL: origin,
          PROD_SERVER_LOG_PATH: log,
          // The app owns all Graphile leases. Each test file and CLI
          // invocation can exit independently of the workflows it starts.
          ...(postgres && { WORKFLOW_POSTGRES_SKIP_WORKERS: '1' }),
          ...(dynamicOnly && { WORKFLOW_E2E_START_VIA_APP: '1' }),
          ...(dynamic
            ? { WORKFLOW_E2E_EXPECT_DYNAMIC_WORKFLOWS: '1' }
            : { WORKFLOW_E2E_MAX_CONCURRENCY: '8' }),
        },
      }
    );
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      server.kill('SIGTERM');
      const force = setTimeout(() => server.kill('SIGKILL'), 10000);
      await stopped;
      clearTimeout(force);
    }
  }
}

checkTrace();
const reader = await openReader();
try {
  const previous = await listRuns(reader);
  writeFileSync(evidence, '');
  await runSuite();
  // Use the app's own authenticated queue for dynamic Local starts, like
  // e2e-local-dynamic. Postgres already runs these in the main invocation.
  if (!postgres) await runSuite(true);
  await checkRuns(reader, previous);
} finally {
  await reader.close();
}
