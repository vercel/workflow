// A real Postgres World and Graphile runner on either side of the Rust
// adapter. Use only an isolated test database, with the shipping migrations.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { importKey } from '../../packages/core/dist/encryption.js';
import {
  getRun,
  resumeHook,
  setWorld,
  start,
} from '../../packages/core/dist/runtime.js';
import {
  hydrateStepArguments,
  hydrateStepReturnValue,
} from '../../packages/core/dist/serialization.js';
import { createWorld } from '../../packages/world-postgres/dist/index.js';
import { migrateDatabase } from '../../packages/world-postgres/dist/migrate-database.js';
import { withBundle } from './scenario-book.mjs';
import { verifyFailedHandoff } from './verify-failed-handoff.mjs';

const [mode, directory] = process.argv.slice(2);
const check = process.argv.includes('--check');
const connectionString = process.env.WORKFLOW_TEST_POSTGRES_URL;
assert.ok(
  connectionString && directory && ['start', 'finish', 'cancel'].includes(mode)
);
assert.ok(!process.env.WORKFLOW_EXPERIMENTAL_CORE);
process.env.WORKFLOW_TARGET_WORLD = '@workflow/world-postgres';
// Exercise the SDK's default (unstamped Node) start as well as both VMs.
if (
  mode === 'start' &&
  process.env.WORKFLOW_VM === 'node' &&
  process.env.WORKFLOW_SPEC_VERSION === '11'
) {
  delete process.env.WORKFLOW_VM;
}
process.env.WORKFLOW_MAX_INLINE_STEPS = '2';
process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS = '0';
process.env.WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES = '0';
// The runner gates startup on loopback readiness even with an in-process
// handler. Use an ephemeral listener, never an unrelated dev server.
const ready = createServer((socket) => socket.end());
await new Promise((resolve) => ready.listen(0, '127.0.0.1', resolve));
process.env.PORT = String(ready.address().port);
process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${process.env.PORT}`;
const manifest = join(directory, 'handoff.json');
const scope = join(directory, 'postgres.json');
const key = process.argv.includes('--encrypted')
  ? Uint8Array.from({ length: 32 }, (_, i) => i)
  : undefined;
const { Pool } = createRequire(
  new URL('../../packages/world-postgres/package.json', import.meta.url)
)('pg');
const pool = new Pool({ connectionString });
const timeout = setTimeout(() => {
  throw Error('Postgres handoff timed out');
}, 75_000);
if (mode === 'start') {
  mkdirSync(directory);
  await migrateDatabase(pool);
  writeFileSync(
    scope,
    JSON.stringify({
      jobPrefix: `test_${randomUUID()}_`,
      deploymentId: 'handoff-v1',
    })
  );
}
const { jobPrefix, deploymentId } = JSON.parse(readFileSync(scope, 'utf8'));
const config = {
  pool,
  jobPrefix,
  deploymentId,
  queueConcurrency: 2,
  pollInterval: 50,
  ...(key && { getEncryptionKeyForRun: async () => key }),
};

async function suspend(world, POST, workflowId) {
  let delivery;
  world.registerHandler('__wkf_workflow_', async (req) => {
    const result = await POST(req);
    delivery.resolve(result.status);
    return result;
  });
  await world.start();
  const ids = {};
  const names = check
    ? [
        'python',
        'typescript',
        'race',
        'interrupted',
        'external',
        'cancelled',
        'failed',
      ]
    : ['typescript'];
  for (const name of names) {
    delivery = Promise.withResolvers();
    const run = await start({ workflowId }, [name]);
    assert.equal(await delivery.promise, 200);
    assert.equal(await run.status, 'running');
    assert.equal(
      (await world.hooks.getByToken(`approval:${name}`)).runId,
      run.runId
    );
    ids[name] = run.runId;
  }
  writeFileSync(manifest, JSON.stringify(ids));
  console.log(ids);
}

async function verify(world, name, runId) {
  const run = getRun(runId);
  if (name === 'failed') return verifyFailedHandoff(world, run, key);
  if (name === 'cancelled') {
    assert.equal(await run.status, 'cancelled');
    return;
  }
  const value =
    name === 'external'
      ? new Uint8Array(8192).fill(42)
      : `${name === 'interrupted' ? 'settled' : 'python'}:reserved:${name}`;
  assert.deepEqual(await run.returnValue, { status: value, reviewer: 'ada' });
  const steps = (await world.steps.list({ runId, resolveData: 'all' })).data;
  assert.equal(steps.length, 2);
  const step = steps.find((s) => s.stepName.endsWith('//settleOrder'));
  assert.equal(step.status, 'completed');
  const cryptoKey = key && (await importKey(key));
  const input = await hydrateStepArguments(
    step.input,
    runId,
    cryptoKey,
    [],
    globalThis
  );
  assert.deepEqual(input.args, [`reserved:${name}`, true]);
  assert.deepEqual(
    await hydrateStepReturnValue(step.output, runId, cryptoKey, globalThis),
    value
  );
  const events = (
    await world.events.list({
      runId,
      resolveData: 'all',
      pagination: { sortOrder: 'asc' },
    })
  ).data;
  assert.equal(
    events.filter((e) => e.eventType === 'step_completed').length,
    2
  );
  const receipts = events.filter((e) => e.eventType === 'hook_received');
  assert.equal(receipts.length, 1);
  const receipt = receipts[0];
  const payload = Buffer.from(receipt.eventData.payload);
  assert.equal(
    payload.toString('ascii', 0, 4),
    key ? (name === 'external' ? 'encp' : 'encr') : 'devl'
  );
  const digest = createHash('sha256').update(payload).digest('hex');
  assert.equal(
    (
      await pool.query(
        `SELECT resume_payload_digest FROM workflow.workflow_events
    WHERE run_id=$1 AND resume_id=$2`,
        [runId, receipt.resumeId]
      )
    ).rows[0].resume_payload_digest,
    digest
  );
  assert.equal(events.at(-1).eventType, 'run_completed');
  assert.equal(events.at(-2).correlationId, step.stepId);
  const {
    rows: [row],
  } = await pool.query(
    `SELECT seq_in_band,
    (SELECT count(*)::int FROM workflow.workflow_hooks WHERE run_id=$1) AS hooks
    FROM workflow.workflow_event_slots WHERE run_id=$1`,
    [runId]
  );
  assert.equal(row.hooks, 0);
  assert.equal(step.attempt, name === 'interrupted' ? 2 : 1);
  assert.equal(events.length, name === 'interrupted' ? 10 : 9);
  assert.equal(row.seq_in_band, events.length - 1);
  console.log(name, events.length, row.seq_in_band);
}

async function workers() {
  const world = createWorld(config);
  setWorld(world);
  try {
    await withBundle(
      new URL('./end-to-end-workflows.ts', import.meta.url),
      async ({ workflowIds, flowBundlePath }) => {
        const { POST } = await import(pathToFileURL(flowBundlePath).href);
        if (mode === 'start')
          return suspend(world, POST, workflowIds.approvalWorkflow);
        const ids = JSON.parse(readFileSync(manifest, 'utf8'));
        if (!ids.interrupted) {
          world.registerHandler('__wkf_workflow_', POST);
          await world.start();
          return verify(world, 'typescript', ids.typescript);
        }
        const jobs = await pool.query(
          `SELECT j.payload FROM graphile_worker._private_jobs j
        JOIN graphile_worker._private_tasks t ON t.id=j.task_id WHERE t.identifier=$1`,
          [`${jobPrefix}${deploymentId}_flows`]
        );
        const expected = new Set();
        for (const name of ['typescript', 'interrupted']) {
          const pending = jobs.rows.filter(
            ({ payload }) => payload.jobKey === `sdk-handoff:${ids[name]}`
          );
          assert.equal(pending.length, 1);
          const { payload } = pending[0];
          assert.equal(payload.prefix, '__wkf_workflow_');
          const body = JSON.parse(
            Buffer.from(payload.data, 'base64').toString()
          );
          assert.equal(body.runId, ids[name]);
          assert.equal(
            body.runSpecVersion,
            Number(process.env.WORKFLOW_SPEC_VERSION)
          );
          assert.equal(
            Number(body.wakeEventId.slice(5)),
            name === 'typescript' ? 8 : 7
          );
          expected.add(payload.messageId);
        }
        world.registerHandler('__wkf_workflow_', (req) => {
          expected.delete(req.headers.get('x-vqs-message-id'));
          return POST(req);
        });
        // Queueing starts Graphile without world.start()'s recovery scan.
        // This harmless duplicate is for an already completed run. Only
        // Rust's committed messages can resume the two unfinished runs.
        await world.queue(`__wkf_workflow_${workflowIds.approvalWorkflow}`, {
          runId: ids.python,
          runSpecVersion: Number(process.env.WORKFLOW_SPEC_VERSION),
        });
        for (const [name, id] of Object.entries(ids))
          await verify(world, name, id);
        assert.equal(expected.size, 0);
      }
    );
  } finally {
    await world.close();
  }
}

try {
  if (mode !== 'cancel') await workers();
  if (mode === 'cancel' || (mode === 'start' && check)) {
    const sender = createWorld({ ...config, skipWorkers: true });
    setWorld(sender);
    try {
      await sender.start();
      if (mode === 'start')
        await resumeHook('approval:external', {
          approved: true,
          reviewer: 'ada',
        });
      else
        await getRun(
          JSON.parse(readFileSync(manifest, 'utf8')).cancelled
        ).cancel();
    } finally {
      await sender.close();
    }
  }
} finally {
  clearTimeout(timeout);
  ready.close();
  await pool.end();
}
