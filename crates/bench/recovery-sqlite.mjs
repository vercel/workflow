// Restart the host for each decision. The parent only uses TypeScript's
// snapshot API. The Rust World writes both the encrypted log and cache.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorld } from '../../packages/world-local/dist/index.js';
import {
  buildAddon,
  buildWasm,
  loadLocalWorld,
  wasmSession,
} from './bridge.mjs';
import { nodeAdapter } from './continuation.mjs';
import { reverseJoinAt } from './fixtures.mjs';
import { configure, deliverCold } from './recovery-native.mjs';

const workflow = 'reverse-join';

async function worker({ directory, addon, wasm, key, run, index, origin }) {
  const world = await loadLocalWorld({ addon })(directory);
  try {
    await configure(world, key);
    if (!run) {
      const start = await world.request({
        op: 'start',
        workflow_name: workflow,
        input: 0,
      });
      run = start.run_id;
      origin = (await world.request({ op: 'load', run_id: run })).now_ms;
    }
    const trace = reverseJoinAt(origin);
    const module = new WebAssembly.Module(readFileSync(wasm));
    const adapter = nodeAdapter(() => wasmSession(module), true);
    const result = await deliverCold(
      world,
      run,
      workflow,
      adapter,
      trace[index].turn,
      index === 1 ? 'replay' : 'capture'
    );
    assert.deepEqual(result.record, trace[index]);
    if (index === 4) {
      const end = await world.request({ op: 'load', run_id: run });
      assert.deepEqual(end.history, trace);
    }
    process.stdout.write(
      JSON.stringify({
        run,
        origin,
        after: result.after,
        replayed: result.replayed,
      })
    );
  } finally {
    world.close();
  }
}

async function check(directory, addon, wasm, tamper) {
  const world = createWorld({
    dataDir: directory,
    recoverActiveRuns: false,
    queueAuthKey: 'read',
  });
  const cache = world.experimental_snapshots;
  const key = Array.from(randomBytes(32));
  let run, origin;
  try {
    for (let index = 0; index < 5; index++) {
      const reply = JSON.parse(
        execFileSync(
          process.execPath,
          [fileURLToPath(import.meta.url), '--worker'],
          {
            input: JSON.stringify({
              directory,
              addon,
              wasm,
              key,
              index,
              run,
              origin,
            }),
          }
        )
      );
      ({ run, origin } = reply);
      assert.equal(
        reply.after,
        tamper && index === 3 ? 0 : [0, 0, 1, 3, 4][index]
      );
      assert.equal(reply.replayed, index - reply.after);
      const item = await cache.load(run);
      assert.equal(item?.metadata.eventCount, [4, 4, 7, 9, undefined][index]);
      if (!item) continue;
      assert.equal(item.metadata.engineVersion, 'workflow-core-checkpoint-v1');
      assert.equal(Buffer.from(item.data.subarray(0, 4)).toString(), 'wpc1');
      if (index === 2) {
        // An unchanged TypeScript round trip must restore. Changing only
        // the event count must invalidate the same ciphertext.
        await cache.save(
          run,
          item.data,
          tamper ? { ...item.metadata, eventCount: 6 } : item.metadata
        );
      }
    }
  } finally {
    await world.close();
  }
}

if (process.argv.includes('--worker')) {
  await worker(JSON.parse(readFileSync(0)));
} else {
  const addon = buildAddon(true);
  const wasm = buildWasm();
  const directory = mkdtempSync(join(tmpdir(), 'workflow-recovery-'));
  try {
    for (const tamper of [false, true])
      await check(join(directory, String(tamper)), addon, wasm, tamper);
    console.log(
      'Encrypted SQLite: process restarts, skipped capture, metadata rejection, recapture and terminal cleanup passed.'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
