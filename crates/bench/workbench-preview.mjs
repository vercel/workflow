// A deployed queue worker does not share a filesystem with the test
// runner. Read only the experiment's counters, scoped to this preview.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { cases } from './workbench-cases.mjs';
import { checkCoreSuite, checkDelivery } from './workbench-shared.mjs';

const {
  APP_NAME: app,
  WORKFLOW_VM: vm,
  WORKFLOW_VERCEL_AUTH_TOKEN: token,
  WORKFLOW_VERCEL_TEAM: ownerId,
  WORKFLOW_VERCEL_PROJECT: projectId,
  VERCEL_DEPLOYMENT_ID: deploymentId,
  E2E_START_MS: startDate,
} = process.env;
assert.ok(token && ownerId && projectId && deploymentId && startDate && app);
assert.ok(vm === 'node' || vm === 'quickjs', 'missing preview VM');
const directory = 'target/workflow-ci/preview';
mkdirSync(directory, { recursive: true });
const marker = 'workflow-rust-e2e ';
const rows = new Map();

async function collect() {
  const url = new URL('https://vercel.com/api/logs/request-logs');
  url.search = new URLSearchParams({
    projectId,
    ownerId,
    deploymentId,
    environment: 'preview',
    startDate,
    page: '0',
    search: marker.trim(),
  });
  let end = Date.now() + 60_000;
  for (let page = 0; page < 40; page++) {
    url.searchParams.set('endDate', String(end));
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.ok(response.ok, `runtime log lookup failed: ${response.status}`);
    const data = await response.json();
    for (const request of data.rows) {
      assert.equal(request.deploymentId, deploymentId);
      assert.ok(request.requestId, 'missing log request ID');
      for (const [i, log] of (request.logs ?? []).entries()) {
        const text = log.message?.trim() ?? '';
        if (!text.startsWith(marker)) continue;
        const row = JSON.parse(text.slice(marker.length));
        rows.set(`${request.requestId}:${i}`, row);
      }
    }
    if (!data.hasMoreRows) return;
    // For a filtered search the API can return an empty numbered page
    // after a full one. Move the upper bound of the newest-first window
    // instead. Overlap the boundary millisecond so ties survive, and
    // deduplicate by request and log index, not by identical messages.
    const next = Date.parse(data.rows.at(-1)?.timestamp) + 1;
    assert.ok(
      next < end && next >= Number(startDate),
      'stalled preview log cursor'
    );
    end = next;
  }
  throw Error('truncated runtime log window');
}

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const tracked = json(`e2e-diagnostics-${app}-vercel.json`);
const dynamic = json(`e2e-dynamic-runs-${app}-vercel.json`).runIds;
const report = json(`e2e-rust-preview-${vm}.json`);
const suite = (name) =>
  report.testResults.find((t) => t.name.endsWith(`/${name}.test.ts`))
    .assertionResults;
// The SDK records an inspectable, never-enqueued child when the service
// accepts creation but does not confirm source storage. Exclude only that ID,
// and only for a matching test that the SDK itself marked skipped.
const dynamicTests = suite('e2e-dynamic-workflow');
const skipped = dynamicTests.filter((t) => t.status === 'skipped');
const unqueued = new Set();
for (const { title } of skipped) {
  const children = dynamic.filter(
    (r) => r.testName === `${title} [dynamic run]`
  );
  assert.ok(children.length, `unexplained dynamic skip: ${title}`);
  for (const child of children) unqueued.add(child.runId);
}
// A lane exercises explicit runtime overrides too. Comparing the engine
// only to the stamp it reported would miss a misconfigured deployment.
const overrides = new Map(
  cases.filter((c) => c.guest).map((c) => [c.title, c.guest])
);
const expected = new Map();
for (const { runId, testName } of [...tracked, ...dynamic]) {
  if (!unqueued.has(runId)) expected.set(runId, overrides.get(testName) ?? vm);
}
assert.ok(expected.size > 0, 'no tracked runs');
let missing;
// Allow late log ingestion, including terminal writes after a stream read.
for (const backoff of [0, 5000, 15000, 30000]) {
  if (backoff) await delay(backoff);
  await collect();
  const deliveries = [...rows.values()];
  writeFileSync(
    `${directory}/deliveries.jsonl`,
    deliveries.map((r) => `${JSON.stringify(r)}\n`).join('')
  );
  const groups = Object.groupBy(deliveries, (r) => r.runId);
  missing = [...expected.keys()].filter((id) => {
    const group = groups[id] ?? [];
    return (
      !group.some((r) => r.stats.starts) ||
      !group.some((r) => r.stats.writePlans)
    );
  });
  if (!missing.length) break;
}
assert.deepEqual(
  missing,
  [],
  'missing Rust decisions for tracked preview runs'
);
const guests = { node: new Set(), quickjs: new Set() };
const agents = new Set();
const generated = new Set();
for (const row of rows.values()) {
  checkDelivery(row, 'rust-wasm', 11, expected.get(row.runId) ?? vm);
  if (!row.stats.starts) continue;
  guests[row.stats.engine].add(row.runId);
  if (row.workflowName?.includes('/100_durable_agent_e2e//'))
    agents.add(row.runId);
  if (row.workflowName?.startsWith('workflow//dynamic/'))
    generated.add(row.runId);
}
assert.ok(guests.node.size && guests.quickjs.size, 'missing guest engine');
assert.ok(agents.size >= 19, 'missing agent runs');
const expectedChildren = dynamicTests.reduce((count, t) => {
  if (t.status !== 'passed' || t.title.startsWith('rejects source'))
    return count;
  return count + (t.title.startsWith('derives the same workflow id') ? 2 : 1);
}, 0);
assert.ok(generated.size >= expectedChildren, 'missing generated workflows');
const passed = (tests) => tests.filter((t) => t.status === 'passed').length;
checkCoreSuite(suite('e2e'), vm, { deployed: true });
assert.ok(
  report.success &&
    passed(suite('e2e-agent')) >= 19 &&
    passed(suite('e2e-agent')) === suite('e2e-agent').length &&
    passed(dynamicTests) + skipped.length >= 6,
  'incomplete preview suite'
);
const summary = `Rust WASM / ${vm}: ${report.numPassedTests} preview tests passed, ${expected.size} tracked runs, ${rows.size} deliveries. Verified guest starts: ${guests.node.size} Node, ${guests.quickjs.size} QuickJS. ${agents.size} agent and ${generated.size} dynamic runs. Dynamic tests skipped for unconfirmed source: ${skipped.length}.`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
