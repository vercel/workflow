// Cross the actual SDK codec boundary in both directions. Run keys belong to
// the storage handle and never enter a workflow, a CLI argument or a fixture.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importKey } from '../../packages/core/dist/encryption.js';
import { decrypt } from '../../packages/core/dist/serialization/encryption.js';
import {
  dehydrateStepReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../packages/core/dist/serialization.js';
import { createWorld } from '../../packages/world-local/dist/index.js';
import { buildWasm, deliver, loadLocalWorld, wasmSession } from './bridge.mjs';
import { compileGuest, nodeGuest, quickGuest } from './guest.mjs';

const compiled = new WebAssembly.Module(readFileSync(buildWasm()));
const open = loadLocalWorld();
const archive = compileGuest(
  async function archive(order, { hook, retryingStep }) {
    const approval = await hook('review');
    const result = await retryingStep('archive', { order, approval }, 1, 25);
    return { result, reference: order.reference };
  },
  undefined,
  { binary: true }
);

const order = {
  reference: 'INV-123/東京',
  lines: [{ price: 3.25, count: 2 }, null, false, 'repeat', 'repeat'],
  note: 'sample invoice line\n'.repeat(256),
};
const approval = {
  accepted: true,
  receipt: new Uint8Array([0, 255, 7]),
  at: new Date('2026-12-17T01:02:03.456Z'),
  version: 9007199254740993n,
  comment: 'approved ✓'.repeat(256),
};
const stored = {
  filename: 'invoice.pdf',
  size: 54321,
  description: order.note,
};

async function checkFrame(frame, compression, key) {
  const prefix = (bytes) => Buffer.from(bytes.subarray(0, 4)).toString();
  if (key) assert.equal(prefix(frame), 'encr');
  const inner = await decrypt(frame, key);
  assert.equal(prefix(inner), compression === 'none' ? 'devl' : compression);
}

async function roundTrip(dir, compression, encrypted) {
  const key = encrypted ? randomBytes(32) : undefined;
  const aes = key && (await importKey(key));
  const openTS = () =>
    createWorld({
      dataDir: dir,
      recoverActiveRuns: false,
      queueAuthKey: 'read',
    });
  let ts = openTS();
  const configure = (world) =>
    world.request({
      op: 'configure',
      compression,
      key: key && Array.from(key),
    });
  let world = await open(dir);
  try {
    await configure(world);
    const { run_id } = await world.request({
      op: 'start',
      workflow_name: 'workflow//./invoice//archive',
      input: order,
    });
    const load = () => world.request({ op: 'load', run_id });
    const initial = await load();
    // Recreate both VM and core before every decision. All previous commands
    // have to match the decoded data from disk, not process-local objects.
    async function advance(state, jobs, now_ms, createGuest) {
      const guest = await createGuest(state.input, archive);
      try {
        const record = deliver(wasmSession(compiled), guest, state.history, {
          now_ms,
          jobs,
        });
        await world.request({
          op: 'commit',
          run_id,
          expected_seq: state.seq,
          record,
        });
      } finally {
        guest.dispose();
      }
      return load();
    }
    await advance(initial, [], initial.now_ms, nodeGuest);
    world.close();
    const run = await ts.runs.get(run_id);
    await checkFrame(run.input, compression, aes);
    assert.deepEqual(await hydrateWorkflowArguments(run.input, run_id, aes), [
      order,
    ]);

    // The shipping TypeScript World, not the prototype, writes the hook.
    const hook = await ts.hooks.getByToken('review');
    const mode =
      compression === 'zstd' ? true : compression === 'gzip' ? 'gzip' : false;
    const payload = await dehydrateStepReturnValue(
      approval,
      run_id,
      aes,
      [],
      globalThis,
      false,
      false,
      mode
    );
    await checkFrame(payload, compression, aes);
    await ts.events.create(
      run_id,
      {
        eventType: 'hook_received',
        specVersion: 9,
        correlationId: hook.hookId,
        eventData: { token: hook.token, payload },
      },
      { inBand: false, resumeId: 'review-1' }
    );

    // The hosts use different SQLite libraries. Close the previous connection
    // before handing off so it cannot retain a descriptor for a retired WAL.
    await ts.close();
    ts = undefined;
    world = await open(dir);
    if (encrypted) {
      await assert.rejects(load, /missing payload key/);
      await world.request({
        op: 'configure',
        key: Array.from(randomBytes(32)),
      });
      await assert.rejects(load, /authentication failed/);
    }
    await configure(world);
    const received = await load();
    const first = await advance(
      received,
      received.receipts,
      received.now_ms,
      quickGuest
    );
    const attempt = first.pending[0].Attempt;
    assert.equal(attempt.attempt, 1);
    const retry = await advance(
      first,
      [
        {
          AttemptFailed: {
            id: attempt.id,
            attempt: 1,
            retryable: true,
            reason: 'temporarily unavailable',
          },
        },
      ],
      first.now_ms,
      nodeGuest
    );
    const { deadline_ms } = retry.pending[0].RetryAt;
    const second = await advance(
      retry,
      [{ RetryDue: { id: attempt.id, attempt: 2 } }],
      deadline_ms,
      quickGuest
    );
    assert.deepEqual(second.pending[0].Attempt.step, attempt.step);
    const done = await advance(
      second,
      [
        {
          AttemptSucceeded: {
            id: attempt.id,
            attempt: 2,
            value: stored,
          },
        },
      ],
      second.now_ms,
      nodeGuest
    );
    assert.equal(done.status, 'completed');
    const expected = { result: stored, reference: order.reference };
    assert.deepEqual(done.history.at(-1).result, expected);
    world.close();
    ts = openTS();
    const { data } = await ts.events.list({ runId: run_id });
    const starts = data.filter((e) => e.eventType === 'step_started');
    assert.equal(
      starts.length,
      2,
      `expected two attempts, read ${data.map((e) => e.eventType)}`
    );
    for (const start of starts) {
      await checkFrame(start.eventData.input, compression, aes);
      const { args } = await hydrateStepArguments(
        start.eventData.input,
        run_id,
        aes
      );
      assert.deepEqual(args, [{ order, approval }]);
    }
    if (encrypted) {
      assert.notDeepEqual(starts[0].eventData.input, starts[1].eventData.input);
      await checkFrame(
        data.find((e) => e.eventType === 'step_retrying').eventData.error,
        'none',
        aes
      );
    }
    const step = await ts.steps.get(run_id, starts[0].correlationId);
    assert.deepEqual(
      await hydrateStepReturnValue(step.output, run_id, aes),
      stored
    );
    const { output } = await ts.runs.get(run_id);
    await checkFrame(output, compression, aes);
    assert.deepEqual(
      await hydrateWorkflowReturnValue(output, run_id, aes),
      expected
    );
    console.log(
      `${compression}, ${encrypted ? 'AES-256-GCM' : 'plaintext'}: SDK round trip passed`
    );
  } finally {
    world.close();
    await ts?.close();
  }
}

for (const compression of ['none', 'gzip', 'zstd']) {
  for (const encrypted of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'workflow-payloads-'));
    try {
      await roundTrip(dir, compression, encrypted);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
