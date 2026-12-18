// Conformance for the optional host policy. Synthetic costs put decisions
// far from the crossover; elapsed machine time is never a test assertion.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBindings, loadLocalWorld } from './bridge.mjs';
import { nodeAdapter } from './continuation.mjs';
import { reverseJoinAt } from './fixtures.mjs';
import { compileGuest } from './guest.mjs';
import { checkpointPolicy } from './policy.mjs';
import { configure, deliverCold } from './recovery-native.mjs';

const bindings = loadBindings();
const open = loadLocalWorld();
const workflow = 'reverse-join';
const options = {
  workflow,
  build: 'approved-build',
  format: 'test-only',
  maxBytes: 4 * 1024 * 1024,
  samples: [
    { Replay: { turns: 0, ns: 1_000_000 } },
    { Replay: { turns: 10, ns: 10_001_000_000 } },
    { Restore: { ns: 1_000_000 } },
    { Capture: { ns: 2_000_000, packed_bytes: 512 } },
  ],
};

function checkBindings() {
  for (const create of [bindings.wasm, bindings.napi]) {
    const policy = checkpointPolicy(create(), options);
    assert.equal(policy.advise(10, 0, 0), 'NoBenefit');
    assert.equal(policy.advise(10, 0, 10_000), 'Capture');
    policy.observe([{ Capture: { ns: 8_000_000_000, packed_bytes: 512 } }]);
    assert.equal(policy.advise(10, 9, 10_000), 'NoBenefit');
    assert.equal(policy.advise(10, 0, 10_000), 'Capture');
    policy.observe([{ Oversize: { packed_bytes: options.maxBytes + 1 } }]);
    assert.equal(policy.advise(10, 0, 10_000), 'OverBudget');
  }
}

async function runScenario(adapter, policy, expected) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-policy-'));
  const world = await open(directory);
  try {
    await configure(world, randomBytes(32));
    const { run_id } = await world.request({
      op: 'start',
      workflow_name: workflow,
      input: 0,
    });
    const load = () => world.request({ op: 'load', run_id });
    const stored = () => world.request({ op: 'load_checkpoint', run_id });
    const trace = reverseJoinAt((await load()).now_ms);
    for (const [index, record] of trace.entries()) {
      const [after, advice, cached] = expected[index];
      const hitBps = [0, 10_000, 0, 10_000, 10_000][index];
      const result = await deliverCold(
        world,
        run_id,
        workflow,
        adapter,
        record.turn,
        { policy, hitBps }
      );
      assert.deepEqual(result.record, record);
      assert.equal(result.after, after);
      assert.equal(result.advice, advice);
      assert.equal((await stored())?.position.turns ?? 0, cached);
    }
    assert.deepEqual((await load()).history, trace);
  } finally {
    world.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function unapproved() {
  let opened = 0;
  const adapter = nodeAdapter(bindings.wasm);
  // A provider can return a plausible but wrong decision without throwing.
  // Even a favorable cost profile must not select a different build.
  adapter.checkpoint = {
    format: options.format,
    build: 'other-build',
    open() {
      opened++;
      return {
        deliver: (_, turn) => ({ turn, effects: [], result: false }),
        dispose() {},
      };
    },
  };
  const policy = checkpointPolicy(bindings.napi(), options);
  await runScenario(adapter, policy, Array(5).fill([0, 'Disabled', 0]));
  assert.equal(opened, 0);
}

checkBindings();
await unapproved();
if (process.argv.includes('--dylink')) {
  const { imageAdapter } = await import('../dylink/host.mjs');
  const adapter = imageAdapter(
    undefined,
    compileGuest(undefined, undefined, { handles: true })
  );
  // Explicit fixture allowlist. No guest source or cache entry supplies it.
  const approved = {
    ...options,
    format: 'quickjs-image-v1',
    build: adapter.checkpoint.build,
  };
  await runScenario(adapter, checkpointPolicy(bindings.wasm(), approved), [
    [0, 'NoBenefit', 0],
    [0, 'Capture', 2],
    [2, 'NoBenefit', 2],
    [2, 'Capture', 4],
    [4, undefined, 0],
  ]);
  // The first capture exceeds its estimate. It must not reach storage, and
  // the next forecast should use that observed size before capturing again.
  const budget = checkpointPolicy(bindings.napi(), {
    ...approved,
    maxBytes: 1024,
  });
  let captures = 0;
  const original = adapter.checkpoint.open;
  adapter.checkpoint.open = async (bytes) => {
    const session = await original(bytes);
    return {
      ...session,
      capture() {
        captures++;
        return session.capture();
      },
    };
  };
  await runScenario(adapter, budget, [
    [0, 'NoBenefit', 0],
    [0, 'OverBudget', 0],
    [0, 'NoBenefit', 0],
    [0, 'OverBudget', 0],
    [0, undefined, 0],
  ]);
  assert.equal(captures, 1);
}
console.log(
  'Checkpoint policy: binding parity, provider eligibility and committed history matched.'
);
