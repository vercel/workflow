// Run the shipping SDK on either side of a separate, wheel-only worker.
// The process that creates the hook exits before the Python worker starts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { createWorld } from '../../packages/world-local/dist/index.js';
import { withBundle } from './scenario-book.mjs';
import { verifyFailedHandoff } from './verify-failed-handoff.mjs';

const [mode, directory] = process.argv.slice(2);
assert.ok(directory && ['start', 'finish', 'cancel'].includes(mode));
assert.ok(!process.env.WORKFLOW_EXPERIMENTAL_CORE);
const dataDir = resolve(directory);
if (mode === 'start') mkdirSync(dataDir);
const manifest = join(dataDir, 'handoff.json');
const key = process.argv.includes('--encrypted')
  ? Uint8Array.from({ length: 32 }, (_, i) => i)
  : undefined;
process.env.WORKFLOW_TARGET_WORLD = 'local';
process.env.WORKFLOW_LOCAL_DATA_DIR = dataDir;
process.env.WORKFLOW_VM ??= 'node';
process.env.WORKFLOW_MAX_INLINE_STEPS = '2';
process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS = '0';
process.env.WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES = '0';
process.env.PORT ??= '3000';
setTimeout(() => {
  throw Error('SDK handoff timed out');
}, 60_000).unref();

async function suspend(world, POST, workflowId) {
  let delivered;
  world.registerHandler('__wkf_workflow_', async (request) => {
    const response = await POST(request);
    delivered.resolve(response.status);
    return response;
  });
  await world.start();
  const ids = {};
  const names = process.argv.includes('--check')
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
    delivered = Promise.withResolvers();
    const run = await start({ workflowId }, [name]);
    assert.equal(await delivered.promise, 200);
    assert.equal(await run.status, 'running');
    const hook = await world.hooks.getByToken(`approval:${name}`);
    assert.equal(hook.runId, run.runId);
    ids[name] = run.runId;
  }
  if (ids.external) {
    // Commit with the real SDK sender, but stop at the queue boundary.
    // The next process, rather than the TypeScript handler, gets this wake.
    let wake;
    world.queue = async (_, message) => {
      wake = message;
      return { messageId: 'paused' };
    };
    await resumeHook('approval:external', { approved: true, reviewer: 'ada' });
    assert.equal(wake.runId, ids.external);
    assert.equal(wake.wakeEventId, 'evnt_00000000000000000000000006');
  }
  writeFileSync(manifest, JSON.stringify(ids));
  console.log(ids);
}

function verifyFrames(name, receipt, stepEvents, terminal) {
  const prefix = (frame) =>
    Buffer.from(frame.data, 'base64').subarray(0, 4).toString();
  const sealed = name === 'external' && key;
  const ordinary = key ? 'encr' : 'devl';
  assert.equal(prefix(receipt.eventData.payload), sealed ? 'encp' : ordinary);
  assert.equal(prefix(stepEvents[0].eventData.input), ordinary);
  const compressed =
    name === 'external' && process.env.WORKFLOW_DISABLE_COMPRESSION !== '1';
  const codec =
    process.env.WORKFLOW_COMPRESSION_CODEC === 'gzip' ? 'gzip' : 'zstd';
  for (const frame of [
    stepEvents.at(-1).eventData.result,
    terminal.eventData.output,
  ]) {
    assert.equal(prefix(frame), compressed && !key ? codec : ordinary);
    if (compressed) assert.ok(frame.data.length < 1024);
  }
}

async function verify(world, name, runId) {
  const run = getRun(runId);
  if (name === 'failed') return verifyFailedHandoff(world, run, key);
  if (name === 'cancelled') {
    assert.equal(await run.status, 'cancelled');
    const events = (
      await world.events.list({ runId, pagination: { sortOrder: 'asc' } })
    ).data;
    assert.deepEqual(
      events.slice(5).map((e) => e.eventType),
      ['hook_received', 'step_started', 'run_cancelled']
    );
    return;
  }
  const expected =
    name === 'external'
      ? new Uint8Array(8192).fill(42)
      : `${name === 'interrupted' ? 'settled' : 'python'}:reserved:${name}`;
  assert.deepEqual(await run.returnValue, {
    status: expected,
    reviewer: 'ada',
  });
  assert.equal(await run.status, 'completed');
  const steps = (await world.steps.list({ runId, resolveData: 'all' })).data;
  assert.equal(steps.length, 2);
  const step = steps.find((s) => s.stepName.endsWith('//settleOrder'));
  assert.equal(step.status, 'completed');
  assert.equal(step.attempt, name === 'interrupted' ? 2 : 1);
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
    expected
  );
  const db = new DatabaseSync(join(dataDir, 'world.db'), { readOnly: true });
  try {
    const cursor = db
      .prepare('SELECT seq,seq_in_band,doc FROM runs WHERE run_id=?')
      .get(runId);
    const events = db
      .prepare('SELECT doc FROM events WHERE run_id=? ORDER BY seq')
      .all(runId)
      .map(({ doc }) => JSON.parse(doc));
    assert.equal(events.length, cursor.seq);
    assert.equal(
      JSON.parse(cursor.doc).executionContext.workflowVm,
      process.env.WORKFLOW_VM
    );
    const receipts = events.filter((e) => e.eventType === 'hook_received');
    assert.equal(receipts.length, 1);
    const receipt = receipts[0];
    const stored = db
      .prepare('SELECT * FROM hook_resumes WHERE run_id=? AND resume_id=?')
      .get(runId, receipt.resumeId);
    assert.equal(stored.hook_id, receipt.correlationId);
    assert.equal(stored.seq, Number(receipt.eventId.slice(5)));
    assert.equal(
      stored.payload_digest,
      createHash('sha256')
        .update(Buffer.from(receipt.eventData.payload.data, 'base64'))
        .digest('hex')
    );
    assert.equal(receipt.specVersion, JSON.parse(cursor.doc).specVersion);
    assert.equal(
      events.filter((e) => e.eventType === 'run_completed').length,
      1
    );
    assert.equal(
      events.filter((e) => e.eventType === 'step_completed').length,
      2
    );
    assert.ok(events.every((e) => e.coreTurn === undefined));
    const stepEvents = events.filter((e) => e.correlationId === step.stepId);
    if (name !== 'interrupted') {
      assert.equal(cursor.seq_in_band, cursor.seq - 1);
      assert.deepEqual(
        stepEvents.map((e) => e.eventType),
        ['step_started', 'step_completed']
      );
    } else {
      assert.deepEqual(
        stepEvents.map((e) => e.eventType),
        ['step_started', 'step_retrying', 'step_started', 'step_completed']
      );
    }
    verifyFrames(name, receipt, stepEvents, events.at(-1));
    for (const table of ['hooks', 'hook_tokens', 'waits', 'snapshots']) {
      assert.equal(
        db
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=?`)
          .get(runId).n,
        0
      );
    }
    console.log(name, runId, cursor.seq, cursor.seq_in_band);
  } finally {
    db.close();
  }
}

const world = createWorld({ dataDir, recoverActiveRuns: mode === 'finish' });
if (key) world.getEncryptionKeyForRun = async () => key;
setWorld(world);
try {
  if (mode === 'cancel') {
    // An independent sender, with no worker or startup recovery.
    world.queue = async () => ({ messageId: 'paused' });
    await world.start();
    const run = getRun(JSON.parse(readFileSync(manifest, 'utf8')).cancelled);
    await run.cancel();
    assert.equal(await run.status, 'cancelled');
  } else {
    await withBundle(
      new URL('./end-to-end-workflows.ts', import.meta.url),
      async ({ workflowIds, flowBundlePath }) => {
        const { POST } = await import(pathToFileURL(flowBundlePath).href);
        if (mode === 'start') {
          await suspend(world, POST, workflowIds.approvalWorkflow);
        } else {
          world.registerHandler('__wkf_workflow_', POST);
          // Normal restart recovery must release the abandoned inline claim.
          await world.start();
          for (const [name, id] of Object.entries(
            JSON.parse(readFileSync(manifest, 'utf8'))
          ))
            await verify(world, name, id);
        }
      }
    );
  }
} finally {
  await world.close();
}
