// Run the actual language hosts as distinct processes. Only world.db survives
// the handoff: no guest, in-memory queue, or benchmark fixture is shared.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dehydrateStepReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
} from '../../packages/core/dist/serialization.js';
import {
  EventSchema,
  HookSchema,
  StepSchema,
  slotToEventId,
  WorkflowRunSchema,
} from '../../packages/world/dist/index.js';
import { createWorld } from '../../packages/world-local/dist/index.js';
import {
  buildGo,
  buildPython,
  buildWasm,
  deliver,
  loadLocalWorld,
  wasmSession,
} from './bridge.mjs';
import { compileGuest, nodeGuest } from './guest.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const openLocal = loadLocalWorld();
const python = buildPython({ local: true });
buildGo({ local: true });
const wasm = buildWasm();
const compiled = new WebAssembly.Module(readFileSync(wasm));
const approval = compileGuest(async function approval(amount, { hook }) {
  const delta = await hook('approval');
  return globalThis[Symbol.for('WORKFLOW_USE_STEP')]('save')(amount + delta);
});

function inspect(dir, resource, id) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        'packages/cli/bin/run.js',
        'inspect',
        resource,
        id,
        '--json',
        '--backend',
        'local',
      ],
      {
        cwd: root,
        stdio: 'pipe',
        env: {
          ...process.env,
          WORKFLOW_LOCAL_DATA_DIR: dir,
          WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS: '0',
          WORKFLOW_NO_UPDATE_CHECK: '1',
        },
      }
    )
  );
}

// Rebuild the JS guest from disk at every boundary, including after the
// receipt and before executing the outstanding step.
async function advance(world, run_id) {
  const state = await world.request({ op: 'load', run_id });
  const jobs = state.receipts;
  if (!jobs.length) {
    const { id, name, input } = state.pending[0].Step;
    assert.equal(name, 'save');
    jobs.push({ Step: { id, value: input } });
  }
  const guest = nodeGuest(state.input, approval);
  try {
    const record = deliver(wasmSession(compiled), guest, state.history, {
      now_ms: state.now_ms,
      jobs,
    });
    return world.request({
      op: 'commit',
      run_id,
      expected_seq: state.seq,
      record,
    });
  } finally {
    guest.dispose();
  }
}

async function handoff(dir, writer) {
  let world;
  let otherId;
  const ts = createWorld({
    dataDir: dir,
    recoverActiveRuns: false,
    queueAuthKey: 'read',
  });
  try {
    if (writer === 'typescript') {
      // Let the existing World create and migrate the file first on this path.
      const { run: other } = await ts.events.create(null, {
        eventType: 'run_created',
        specVersion: 9,
        eventData: {
          workflowName: 'other',
          deploymentId: 'other',
          input: new Uint8Array(),
        },
      });
      otherId = other.runId;
    }
    const { run_id, position } = JSON.parse(
      execFileSync(
        'uv',
        [
          'run',
          '--no-project',
          '--script',
          'crates/python/local.py',
          python,
          wasm,
          dir,
          '37',
        ],
        { cwd: root }
      )
    );
    world = await openLocal(dir);
    const suffix = () =>
      world.request({ op: 'load_after', run_id, after: position });
    if (otherId) {
      await assert.rejects(
        () => world.request({ op: 'load', run_id: otherId }),
        /not a supported Workflow Core run/
      );
    }
    assert.deepEqual(await world.request({ op: 'active_runs' }), [run_id]);
    const running = inspect(dir, 'run', run_id);
    assert.equal(running.status, 'running');
    assert.deepEqual(running.input, [37]);
    const hook = HookSchema.parse(await ts.hooks.getByToken('approval'));
    assert.equal(hook.runId, run_id);
    const receipt = { run_id, value: 5, resume_id: 'resume-1' };
    if (writer === 'go') {
      execFileSync(
        'go',
        ['run', '-tags', 'local', '.', '-wasm', wasm, '-data-dir', dir],
        {
          cwd: join(root, 'crates/go'),
          env: { ...process.env, CGO_ENABLED: '1' },
          input: JSON.stringify(receipt),
        }
      );
    } else {
      // Exercise native TypeScript writes, not just the Rust request transport.
      await ts.events.create(
        run_id,
        {
          eventType: 'hook_received',
          correlationId: hook.hookId,
          specVersion: 9,
          eventData: {
            token: hook.token,
            payload: await dehydrateStepReturnValue(5, run_id),
          },
        },
        { inBand: false, resumeId: receipt.resume_id }
      );
      const received = await suffix();
      assert.equal(received.seq, 4);
      assert.equal(received.seq_in_band, 3);
      assert.deepEqual(received.history, []);
      assert.deepEqual(received.receipts, [{ Hook: { id: 0, value: 5 } }]);
      await advance(world, run_id);
    }
    const scheduled = await world.request({ op: 'load', run_id });
    const delta = await suffix();
    assert.deepEqual(delta.history, scheduled.history.slice(position.turns));
    assert.deepEqual(delta.receipts, []);
    assert.equal(delta.turns, 2);
    assert.deepEqual(scheduled.pending, [
      { Step: { id: 1, name: 'save', input: 42 } },
    ]);
    assert.deepEqual(scheduled.receipts, []);
    await assert.rejects(ts.hooks.getByToken('approval'));
    assert.deepEqual(await advance(world, run_id), { seq: 8, seq_in_band: 7 });
    // An acknowledgment lost before the worker exited must still be recoverable.
    assert.deepEqual(
      await world.request({ op: 'resume', token: hook.token, ...receipt }),
      { seq: 4 }
    );
    const done = await world.request({ op: 'load', run_id });
    assert.equal(done.status, 'completed');
    const outstanding = world.request({ op: 'active_runs' });
    // A request accepted before close keeps its native handle to completion.
    world.close();
    assert.deepEqual(await outstanding, []);
    await assert.rejects(
      () => world.request({ op: 'active_runs' }),
      /local world closed/
    );
    assert.equal(done.history.at(-1).result, 42);
    assert.deepEqual(done.pending, []);
    const run = WorkflowRunSchema.parse(await ts.runs.get(run_id));
    assert.equal(run.status, 'completed');
    const { data, snapshot } = await ts.events.list({ runId: run_id });
    assert.deepEqual(snapshot, { seq: 8, seqInBand: 7 });
    const events = data.map((e, i) => {
      assert.equal(e.eventId, slotToEventId(i + 1));
      return EventSchema.parse(e);
    });
    assert.deepEqual(
      events.map((e) => e.eventType),
      [
        'run_created',
        'run_started',
        'hook_created',
        'hook_received',
        'hook_disposed',
        'step_started',
        'step_completed',
        'run_completed',
      ]
    );
    const step = StepSchema.parse(
      await ts.steps.get(run_id, events[5].correlationId)
    );
    assert.deepEqual(
      (await hydrateStepArguments(step.input, run_id)).args,
      [42]
    );
    assert.equal(await hydrateStepReturnValue(step.output, run_id), 42);
    assert.equal(inspect(dir, 'run', run_id).output, 42);
    console.log(
      `${writer} receipt: ${run_id} completed with 42, one hook delivery and one step.`
    );
  } finally {
    world?.close();
    await ts.close();
  }
}

for (const writer of ['go', 'typescript']) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-core-'));
  try {
    await handoff(dir, writer);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
