// Compare the storage APIs from the same Node process. Each adapter owns its
// own database. No guest execution, CLI launches or process startup are timed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dehydrateStepArguments,
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  dehydrateWorkflowReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../packages/core/dist/serialization.js';
import { createWorld } from '../../packages/world-local/dist/index.js';
import { loadLocalWorld } from './bridge.mjs';

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
const { ulid } = require('ulid');
const workflowName = 'workflow//./local//approval';
const eventTypes = [
  'run_created',
  'run_started',
  'hook_created',
  'hook_received',
  'hook_disposed',
  'step_started',
  'step_completed',
  'run_completed',
];
const openRust = loadLocalWorld();
const openTS = (dataDir) =>
  createWorld({
    dataDir,
    recoverActiveRuns: false,
    queueAuthKey: 'read',
  });

function rustStore(world) {
  const commit = (run_id, expected_seq, jobs, effects, result = null) =>
    world.request({
      op: 'commit',
      run_id,
      expected_seq,
      record: { turn: { now_ms: Date.now(), jobs }, effects, result },
    });
  return {
    async start(input) {
      const { run_id } = await world.request({
        op: 'start',
        workflow_name: workflowName,
        input,
      });
      return run_id;
    },
    listen: (id, token) => commit(id, 1, [], [{ Listen: { id: 0, token } }]),
    resume: (run_id, token, value) =>
      world.request({
        op: 'resume',
        run_id,
        token,
        value,
        resume_id: 'receipt',
      }),
    async load(run_id) {
      const state = await world.request({ op: 'load', run_id });
      return {
        input: state.input,
        value: state.receipts[0].Hook.value,
        seq: state.seq,
        fence: state.seq_in_band,
      };
    },
    schedule: (id, state, input) =>
      commit(
        id,
        state.seq,
        [{ Hook: { id: 0, value: state.value } }],
        [{ Step: { id: 1, name: 'save', input } }]
      ),
    finish: (id, value) =>
      commit(id, 6, [{ Step: { id: 1, value } }], [], value),
  };
}

function tsStore(world) {
  const append = (id, fence, eventType, correlationId, eventData) =>
    world.events.create(
      id,
      { eventType, correlationId, eventData, specVersion: 9 },
      { inBand: true, expectedSeqInBand: fence, skipPreload: true }
    );
  return {
    async start(input) {
      const id = `wrun_${ulid()}`;
      await world.events.create(id, {
        eventType: 'run_created',
        specVersion: 9,
        eventData: {
          deploymentId: 'workflow-sdk-local-v1',
          workflowName,
          input: await dehydrateWorkflowArguments([input], id),
        },
      });
      return id;
    },
    async listen(id, token) {
      await append(id, 1, 'run_started');
      await append(id, 2, 'hook_created', `hook_${id}_0`, {
        token,
        isWebhook: false,
      });
    },
    async resume(id, token, value) {
      const hook = await world.hooks.getByToken(token);
      const payload = await dehydrateStepReturnValue(value, id);
      await world.events.create(
        id,
        {
          eventType: 'hook_received',
          correlationId: hook.hookId,
          specVersion: 9,
          eventData: { token, workflowName, payload },
        },
        {
          inBand: false,
          resumeId: 'receipt',
          resumePayloadDigest: createHash('sha256')
            .update(payload)
            .digest('hex'),
        }
      );
    },
    async load(runId) {
      const run = await world.runs.get(runId);
      const { data, snapshot } = await world.events.list({ runId });
      const [input] = await hydrateWorkflowArguments(run.input, runId);
      const value = await hydrateStepReturnValue(
        data.at(-1).eventData.payload,
        runId
      );
      return { input, value, seq: snapshot.seq, fence: snapshot.seqInBand };
    },
    async schedule(id, state, input) {
      await append(id, state.fence, 'hook_disposed', `hook_${id}_0`);
      await append(id, state.fence + 1, 'step_started', `step_${id}_1`, {
        stepName: 'save',
        workflowName,
        attempt: 1,
        inline: true,
        input: await dehydrateStepArguments({ args: [input] }, id),
      });
    },
    async finish(id, value) {
      await append(id, 5, 'step_completed', `step_${id}_1`, {
        stepName: 'save',
        result: await dehydrateStepReturnValue(value, id),
      });
      await append(id, 6, 'run_completed', undefined, {
        output: await dehydrateWorkflowReturnValue(value, id),
      });
    },
  };
}

async function measure(store, index) {
  const input = 37 + index;
  const token = `approval-${index}`;
  const t0 = performance.now();
  const id = await store.start(input);
  const t1 = performance.now();
  await store.listen(id, token);
  const t2 = performance.now();
  await store.resume(id, token, 5);
  const t3 = performance.now();
  const state = await store.load(id);
  const t4 = performance.now();
  const output = state.input + state.value;
  await store.schedule(id, state, output);
  const t5 = performance.now();
  await store.finish(id, output);
  const end = performance.now();
  assert.deepEqual(state, { input, value: 5, seq: 4, fence: 3 });
  return {
    id,
    input,
    output,
    ms: {
      start: t1 - t0,
      listen: t2 - t1,
      resume: t3 - t2,
      load: t4 - t3,
      schedule: t5 - t4,
      finish: end - t5,
      total: end - t0,
    },
  };
}

// Read both files through the existing SDK, outside the measurement window.
async function verify(dir, runs) {
  const reader = openTS(dir);
  try {
    for (const { id: runId, input, output } of runs) {
      const run = await reader.runs.get(runId);
      assert.equal(run.status, 'completed');
      assert.deepEqual(await hydrateWorkflowArguments(run.input, runId), [
        input,
      ]);
      assert.equal(await hydrateWorkflowReturnValue(run.output, runId), output);
      const { data, snapshot } = await reader.events.list({ runId });
      assert.deepEqual(snapshot, { seq: 8, seqInBand: 7 });
      assert.deepEqual(
        data.map((e) => e.eventType),
        eventTypes
      );
      assert.equal((await reader.hooks.list({ runId })).data.length, 0);
      const step = await reader.steps.get(runId, data[5].correlationId);
      assert.equal(step.status, 'completed');
      assert.deepEqual((await hydrateStepArguments(step.input, runId)).args, [
        output,
      ]);
      assert.equal(await hydrateStepReturnValue(step.output, runId), output);
    }
  } finally {
    await reader.close();
  }
}

function summarize(name, rows) {
  const medians = Object.keys(rows[0].ms).map((field) => {
    const times = rows.map((row) => row.ms[field]).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    return `${field}=${((times[mid] + times[times.length - 1 - mid]) * 500).toFixed(1)}`;
  });
  console.error(`${name} median µs: ${medians.join(' ')}`);
}

const rounds = Number(process.env.BENCH_ITERATIONS ?? 60);
assert(
  Number.isSafeInteger(rounds) && rounds > 0 && rounds % 2 === 0,
  'use a positive even BENCH_ITERATIONS'
);
const warmups = 10;
process.env.WORKFLOW_LOCAL_SQLITE_KEEP_CONNECTIONS = '1';
const root = mkdtempSync(join(tmpdir(), 'workflow-storage-'));
const samples = { rust: [], typescript: [] };
try {
  const rust = await openRust(join(root, 'rust'));
  const ts = openTS(join(root, 'typescript'));
  try {
    const cases = Object.entries({
      rust: rustStore(rust),
      typescript: tsStore(ts),
    });
    for (let round = 0; round < rounds + warmups; round++) {
      cases.reverse();
      for (const [name, store] of cases) {
        const result = await measure(store, round);
        if (round >= warmups) samples[name].push(result);
      }
    }
  } finally {
    rust.close();
    await ts.close();
  }
  for (const [name, rows] of Object.entries(samples)) {
    await verify(join(root, name), rows);
    summarize(name, rows);
  }
  console.log(
    JSON.stringify({
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      rounds,
      warmups,
      samples,
    })
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
