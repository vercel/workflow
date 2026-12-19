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
import { checkDelivery } from './workbench-shared.mjs';

const {
  APP_NAME: app,
  WORKFLOW_VERCEL_AUTH_TOKEN: token,
  WORKFLOW_VERCEL_TEAM: ownerId,
  WORKFLOW_VERCEL_PROJECT: projectId,
  VERCEL_DEPLOYMENT_ID: deploymentId,
  E2E_START_MS: startDate,
} = process.env;
assert.ok(token && ownerId && projectId && deploymentId && startDate && app);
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
    endDate: String(Date.now() + 60_000),
    search: marker.trim(),
  });
  for (let page = 0; page < 40; page++) {
    url.searchParams.set('page', String(page));
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.ok(response.ok, `runtime log lookup failed: ${response.status}`);
    const data = await response.json();
    for (const request of data.rows) {
      for (const [i, log] of (request.logs ?? []).entries()) {
        const text = log.message?.trim() ?? '';
        if (!text.startsWith(marker)) continue;
        const row = JSON.parse(text.slice(marker.length));
        rows.set(`${request.requestId}:${i}`, row);
      }
    }
    if (!data.hasMoreRows) return;
  }
  throw Error('truncated runtime log window');
}

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const tracked = json(`e2e-diagnostics-${app}-vercel.json`);
const dynamic = json(`e2e-dynamic-runs-${app}-vercel.json`).runIds;
const ids = new Set([...tracked, ...dynamic].map((r) => r.runId));
assert.ok(ids.size > 0, 'no tracked runs');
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
  missing = [...ids].filter((id) => {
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
const guests = new Set();
const agents = new Set();
const generated = new Set();
for (const row of rows.values()) {
  assert.ok(['node', 'quickjs'].includes(row.guest));
  checkDelivery(row, 'rust-wasm', 11, row.guest);
  if (!row.stats.starts) continue;
  guests.add(row.stats.engine);
  if (row.workflowName?.includes('/100_durable_agent_e2e//'))
    agents.add(row.runId);
  if (row.workflowName?.startsWith('workflow//dynamic/'))
    generated.add(row.runId);
}
assert.equal(guests.size, 2, 'missing guest engine');
assert.ok(agents.size >= 19, 'missing agent runs');
assert.ok(generated.size >= 6, 'missing generated workflows');
const report = json('e2e-rust-preview.json');
assert.ok(
  report.success && report.numPassedTests >= 223,
  'incomplete preview suite'
);
const summary = `Rust WASM: ${report.numPassedTests} preview tests passed, ${ids.size} tracked runs, ${rows.size} deliveries, ${agents.size} agent and ${generated.size} dynamic runs.`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
