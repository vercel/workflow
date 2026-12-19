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
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  checkCoreSuite,
  checkDelivery,
  expectedGuests,
  ready,
} from './workbench-shared.mjs';

const app = process.env.WORKBENCH_APP_PATH;
assert.ok(app, 'prepare and build the workbench first');
const appName = process.env.APP_NAME || basename(app);
assert.ok(/^[a-z0-9-]+$/.test(appName));
const next = appName.startsWith('nextjs-');
const supportsAgents = next || appName === 'sveltekit';
const world = process.env.WORKFLOW_TARGET_WORLD || 'local';
const postgres = world === '@workflow/world-postgres';
const localDynamic = next && !postgres;
assert.ok(postgres || world === 'local');
if (postgres) assert.ok(process.env.WORKFLOW_POSTGRES_URL);
const name = 'rust-wasm';
const vm = process.env.WORKFLOW_VM || 'node';
assert.ok(['node', 'quickjs'].includes(vm));
const out = resolve(
  'target/workflow-ci',
  appName,
  `${postgres ? 'postgres' : 'local-prod'}-${vm}`
);
mkdirSync(out, { recursive: true });
const evidence = join(out, 'deliveries.jsonl');
const ports = { sveltekit: '4173', astro: '4321' };
const port = process.env.PORT || ports[appName] || '3000';
const origin = `http://localhost:${port}`;
const env = {
  ...process.env,
  APP_NAME: appName,
  WORKFLOW_VM: vm,
  WORKFLOW_TARGET_WORLD: world,
  WORKFLOW_LOCAL_DATA_DIR: join(
    app,
    next ? '.next/workflow-data' : '.workflow-data'
  ),
  WORKFLOW_PUBLIC_MANIFEST: '1',
  WORKFLOW_LOCAL_BASE_URL: origin,
  NEXT_TELEMETRY_DISABLED: '1',
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --enable-source-maps`,
};
delete env.WORKFLOW_EXPERIMENTAL_CORE;
delete env.WORKFLOW_CORE_HOST_URL;
delete env.WORKFLOW_SPEC_VERSION;

// Run the workbench's start command directly so shutdown reaches the
// server. Only Next has a packaged loader in its instrumentation. Keep
// the external package out of other builders' workflow discovery roots.
function serverArgs() {
  if (next) return ['node_modules/next/dist/bin/next', 'start', '--port', port];
  const args = [
    '--import',
    new URL('./workbench-preload.mjs', import.meta.url).href,
  ];
  const { scripts } = JSON.parse(
    readFileSync(join(app, 'package.json'), 'utf8')
  );
  if (scripts.start === 'vite preview')
    return [
      ...args,
      'node_modules/vite/bin/vite.js',
      'preview',
      '--port',
      port,
      '--strictPort',
    ];
  assert.match(scripts.start, /^node \S+$/);
  return [...args, scripts.start.slice('node '.length)];
}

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
  function results(file) {
    const suite = report.testResults.find((s) =>
      s.name.endsWith(`/${file}.test.ts`)
    );
    assert.ok(suite, `missing ${file} suite`);
    return suite.assertionResults;
  }
  const passed = (tests) => tests.filter((t) => t.status === 'passed').length;
  const core = results('e2e');
  checkCoreSuite(core, vm, { next });
  const agents = results('e2e-agent');
  assert.ok(agents.length >= 19, 'missing agent tests');
  for (const test of agents)
    assert.equal(
      test.status,
      supportsAgents ? 'passed' : 'skipped',
      test.title
    );

  const generated = results('e2e-dynamic-workflow');
  assert.ok(generated.length >= 6, 'missing dynamic tests');
  for (const test of generated) {
    const enabled = postgres || test.title.startsWith('rejects source');
    assert.equal(test.status, enabled ? 'passed' : 'skipped', test.title);
  }
  const counts = {
    core: passed(core),
    agents: passed(agents),
    dynamic: passed(generated),
  };
  if (localDynamic) {
    // The Next fixtures can also start through the app's authenticated
    // queue. Count the syntax test only once across both passes.
    const dynamic = JSON.parse(readFileSync(join(out, 'dynamic.json'), 'utf8'));
    assert.equal(dynamic.testResults.length, 1);
    assert.equal(dynamic.numPassedTests, dynamic.numTotalTests);
    assert.equal(dynamic.numPassedTests, generated.length);
    counts.dynamic = dynamic.numPassedTests;
  }
  return counts;
}

function checkCoverage(verified, counts) {
  assert.ok(
    verified.filter((r) => r.workflowName.includes('/100_durable_agent_e2e//'))
      .length >= counts.agents,
    'missing agent runs'
  );
  if (postgres || localDynamic)
    assert.ok(
      verified.filter((r) => r.workflowName.startsWith('workflow//dynamic/'))
        .length >= 6,
      'missing generated workflows'
    );
  assert.ok(
    verified.filter((r) => r.guest === vm).length >= counts.core,
    `missing ${vm} guests`
  );
}

function checkRun(
  { runId, guest, specVersion, status },
  events = [],
  requested = vm
) {
  assert.equal(specVersion, 11, runId);
  assert.equal(guest, requested, `${runId}: wrong VM stamp`);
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
    readFileSync(`e2e-diagnostics-${appName}-local.json`, 'utf8')
  );
  const expected = expectedGuests(tracked, vm);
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
    for (const run of runs.values()) {
      if (!checkRun(run, groups[run.runId], expected.get(run.runId)))
        missing.push(run.runId);
    }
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
    checkCoverage(verified, counts);
    writeFileSync(
      join(out, 'verified-runs.json'),
      JSON.stringify(verified, null, 2)
    );
    const summary = `${appName} / ${name} / ${vm} on ${world}: ${counts.core} core, ${counts.agents} agent, ${counts.dynamic} dynamic tests; ${runs.size} verified runs, ${rows.length} Rust deliveries.`;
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
  const server = spawn(process.execPath, serverArgs(), {
    cwd: app,
    stdio: ['ignore', fd, fd],
    env: {
      ...env,
      PORT: port,
      ...(!next && {
        WORKFLOW_CORE_HOST_URL: pathToFileURL(
          resolve('target/workflow-host/host.mjs')
        ).href,
      }),
      ...(dynamic
        ? { WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS: '1' }
        : { WORKFLOW_QUEUE_AUTH: 'off' }),
      ...(postgres && { WORKFLOW_POSTGRES_SKIP_WORKERS: '0' }),
      WORKFLOW_EXPERIMENTAL_CORE: name,
      WORKFLOW_CORE_EVIDENCE: evidence,
    },
  });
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

if (next) checkTrace();
const reader = await openReader();
try {
  const previous = await listRuns(reader);
  writeFileSync(evidence, '');
  await runSuite();
  // Use the app's own authenticated queue for dynamic Local starts, like
  // e2e-local-dynamic. Postgres already runs these in the main invocation.
  if (localDynamic) await runSuite(true);
  await checkRuns(reader, previous);
} finally {
  await reader.close();
}
