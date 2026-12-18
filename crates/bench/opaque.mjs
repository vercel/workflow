// Two independent host codecs. Neither Rust nor the control protocol needs
// a class registry, a devalue parser or a description of the CBOR payload.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSerializationClass } from '../../packages/core/dist/class-serialization.js';
import { getClassRevivers } from '../../packages/core/dist/serialization/reducers/class.js';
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
import { deliver, loadBindings, loadLocalWorld } from './bridge.mjs';
import { nodeGuest } from './guest.mjs';
import { Frame, payloadCodec, payloadOp } from './handles.mjs';

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
const { WORKFLOW_SERIALIZE, WORKFLOW_DESERIALIZE } = require('@workflow/serde');
const { parse } = require('devalue');
const { wasm, napi } = loadBindings();
const open = loadLocalWorld();

class Invoice {
  #cents;
  constructor(cents) {
    this.#cents = cents;
  }
  add(cents) {
    return new Invoice(this.#cents + cents);
  }
  total() {
    return this.#cents;
  }
  static [WORKFLOW_SERIALIZE](value) {
    return value.#cents;
  }
  static [WORKFLOW_DESERIALIZE](cents) {
    return new Invoice(cents);
  }
}
registerSerializationClass('class//invoice//v1', Invoice);

// This adapter uses the SDK's actual registry and envelope shapes. A fresh
// adapter must revive the class before it can call a method on its instance.
const invoice = {
  format: 'devl',
  async start() {
    return new Frame(
      await dehydrateWorkflowArguments([new Invoice(1200)], 'start')
    );
  },
  async step(input, id) {
    const [value] = await hydrateWorkflowArguments(input.bytes(), id);
    return new Frame(
      await dehydrateStepArguments({ args: [value.add(25)] }, id)
    );
  },
  async execute(input, id) {
    const {
      args: [value],
    } = await hydrateStepArguments(input.bytes(), id);
    assert.equal(value.total(), 1225);
    return new Frame(await dehydrateStepReturnValue(value.add(5), id));
  },
  async finish(result, id) {
    const value = await hydrateStepReturnValue(result.bytes(), id);
    return new Frame(await dehydrateWorkflowReturnValue(value.add(1), id));
  },
  async check(result, id) {
    const value = await hydrateWorkflowReturnValue(result.bytes(), id);
    assert.equal(value.total(), 1231);
    assert.throws(
      () => parse(result.bytes().toString('utf8', 4), getClassRevivers({})),
      /not found/
    );
  },
};

const cbor = payloadCodec(wasm());
const binary = (data) => {
  const frame = new Frame(cbor.encodeBytes(data));
  return {
    format: 'cbor',
    start: () => frame,
    step: (input) => input,
    execute: (input) => input,
    finish: (result) => result,
    check(result) {
      assert.deepEqual(cbor.decodeBytes(result.bytes()), data);
    },
  };
};

function adapter(codec, state) {
  return {
    frames: true,
    async run({ Activate: { first_id, turn } }) {
      if (first_id === 0) {
        const input = await codec.step(state.input, state.run_id);
        return {
          Reply: { calls: [{ Step: { name: 'store', input } }], result: null },
        };
      }
      const [job] = turn.jobs;
      assert.equal(job.id, 0);
      const result = await codec.finish(job.value, state.run_id);
      return { Reply: { calls: [], result } };
    },
  };
}

async function check(codec) {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-opaque-'));
  const key = Array.from(randomBytes(32));
  const options = {
    op: 'configure',
    opaque: codec.format,
    key,
    compression: 'zstd',
  };
  let world = await open(directory);
  let traffic = 0;
  let payloadTraffic = 0;
  function measure(session) {
    return {
      advance(input) {
        const output = session.advance(input);
        if (input[0] === 80) payloadTraffic += input.length + output.length;
        else traffic += input.length + output.length;
        return output;
      },
    };
  }
  try {
    await world.request(options);
    const input = await codec.start();
    assert.throws(() => nodeGuest(input), /owning codec/);
    const { run_id } = await world.request({
      op: 'start',
      workflow_name: 'store',
      input,
    });
    const load = () => world.request({ op: 'load', run_id });
    const commit = (state, record) =>
      world.request({
        op: 'commit',
        run_id,
        expected_seq: state.seq,
        record,
      });
    const initial = await load();
    const first = await deliver(measure(wasm()), adapter(codec, initial), [], {
      now_ms: initial.now_ms,
      jobs: [],
    });
    await commit(initial, first);
    world.close();
    world = await open(directory);
    await world.request({ op: 'configure', key });
    await assert.rejects(load, /codec mismatch/);
    await world.request(options);
    const state = await load();
    const step = state.pending[0].Step;
    const value = await codec.execute(step.input, run_id);
    const turn = {
      now_ms: state.now_ms,
      jobs: [{ Step: { id: step.id, value } }],
    };
    const changed = step.input.bytes();
    changed[changed.length - 1] ^= 1;
    const mismatch = {
      ...first,
      effects: [{ Step: { ...step, input: new Frame(changed) } }],
    };
    await assert.rejects(
      deliver(wasm(), adapter(codec, state), [mismatch], turn),
      /replay diverged/
    );
    const done = await deliver(
      measure(napi()),
      adapter(codec, state),
      state.history,
      turn
    );
    await commit(state, done);
    const saved = await load();
    assert.equal(saved.status, 'completed');
    await codec.check(saved.history.at(-1).result, run_id);
    console.log(
      `${codec.format}: ${input.bytes().length} B input, ${traffic} B control, ${payloadTraffic} B payload transfers`
    );
    return traffic;
  } finally {
    world.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

// The second dispatch is a control turn: the only copy of the input still
// available to the adapter is the one pinned by Rust during backoff.
async function retry(createSession) {
  const session = createSession();
  const bytes = cbor.encodeBytes(randomBytes(256));
  const id = Buffer.from(payloadOp(session, '+', bytes));
  const guest = {
    frames: true,
    run({ Activate: { first_id } }) {
      return first_id === 0
        ? {
            Reply: {
              calls: [
                {
                  RetryingStep: {
                    name: 'save',
                    input: new Frame(bytes),
                    max_retries: 1,
                    delay_ms: 5,
                  },
                },
              ],
              result: null,
            },
          }
        : { Reply: { calls: [], result: new Frame(bytes) } };
    },
  };
  const send = (now_ms, ...jobs) =>
    deliver(session, guest, [], { now_ms, jobs });
  await send(0);
  await send(1, {
    AttemptFailed: { id: 0, attempt: 1, retryable: true, reason: 'busy' },
  });
  const record = await send(6, { RetryDue: { id: 0, attempt: 2 } });
  assert.deepEqual(record.effects[0].Attempt.step.input.bytes(), bytes);
  await send(7, {
    AttemptSucceeded: { id: 0, attempt: 2, value: new Frame(bytes) },
  });
  assert.throws(() => payloadOp(session, '?', id), /unknown payload handle/);
}

await retry(wasm);
await retry(napi);
await check(invoice);
assert.equal(
  await check(binary(randomBytes(1))),
  await check(binary(randomBytes(65536)))
);
