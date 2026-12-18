import assert from 'node:assert/strict';
import { encodeDelivery } from '../bench/bridge.mjs';
import { sharedFixtures } from '../bench/fixtures.mjs';
import { compileGuest } from '../bench/guest.mjs';
import { portableValue, registry, transfer } from '../bench/handles.mjs';
import { archive, configure, lines, replayFixture } from '../bench/invoice.mjs';
import { linkedGuest } from './host.mjs';
import { bareSession } from './provider.mjs';

export const handles = (fn, setup) =>
  compileGuest(fn, setup, { handles: true });
const extensions = registry(portableValue);
const { Invoice } = configure(extensions);

function invoice(file) {
  return new Invoice(
    1200,
    file
      ? [
          ...lines,
          { filename: 'receipt.pdf', contents: Buffer.alloc(65536, 0xa5) },
        ]
      : lines
  );
}

// Match the native Buffer representation of the decoded outer commit.
function descriptor(value) {
  return transfer.decode(transfer.encode(extensions.reduce(value)));
}

function scenario(value) {
  const { input, history, turn } = replayFixture(value, extensions);
  const expected = {
    turn: transfer.decode(transfer.encode(turn)),
    effects: [],
    result: descriptor(value.add(31)),
  };
  return {
    input,
    history,
    turn,
    expected,
  };
}

export function invoiceCase(file) {
  const value = invoice(file);
  const legacy = file
    ? new Invoice(1200, [
        ...lines,
        {
          filename: 'receipt.pdf',
          contents: {
            $workflow: 'bytes',
            value: value.lines.at(-1).contents.toString('base64'),
          },
        },
      ])
    : value;
  return {
    ...scenario(value),
    program: compileGuest(archive, configure),
    handles: handles(archive, configure),
    json: {
      ...scenario(legacy),
      program: compileGuest(archive, configure, { binary: false }),
    },
  };
}

// The C reactor's tiny workflow is equivalent to the store fixture. Its
// callback can forward input IDs without inspecting any value or byte span.
export function forwarder() {
  const session = bareSession();
  return {
    deliver(history, turn, measure) {
      const input = encodeDelivery(history, turn);
      const output = session.forward(input);
      measure?.(input.length + output.length);
      if (output[0] !== 72) throw new Error(output.toString('utf8', 1));
      return transfer.decode(output.subarray(1));
    },
    dispose: session.dispose,
  };
}

function checkOpaqueForwarding() {
  const unknown = {
    $workflow: 'frame',
    value: Buffer.from('priv\x00application-owned\xff', 'latin1'),
  };
  const start = { now_ms: 0, jobs: [] };
  const resume = { now_ms: 1, jobs: [{ Hook: { id: 0, value: unknown } }] };
  const finish = { now_ms: 2, jobs: [{ Step: { id: 1, value: unknown } }] };
  const runner = forwarder();
  try {
    const first = runner.deliver([], start);
    const second = runner.deliver([], resume);
    assert.deepEqual(second.effects[0].Step.input, unknown);
    const restored = forwarder();
    try {
      assert.deepEqual(
        restored.deliver([first, second], finish).result,
        unknown
      );
    } finally {
      restored.dispose();
    }
  } finally {
    runner.dispose();
  }
}

async function checkRetry() {
  const program = handles(async function store(
    _,
    { hook, retryingStep, types }
  ) {
    const order = await hook('approval');
    if (!(order instanceof types.Invoice))
      throw new Error('Expected an Invoice');
    const pending = retryingStep('save', order.add(25), 1, 25);
    // Mutating application data must not affect the call-site snapshot,
    // the original hook receipt or the value retained across backoff.
    order.lines.at(-1).contents.fill(0);
    const receipt = await pending;
    return receipt.add(1);
  }, configure);
  const order = invoice(true);
  const { controls } = sharedFixtures();
  const trace = structuredClone(
    Object.values(controls).find((t) => t.at(-1).result === 42)
  );
  trace[1].turn.jobs[0].Hook.value = descriptor(order);
  for (const index of [1, 3])
    trace[index].effects[0].Attempt.step.input = descriptor(order.add(25));
  let saved;
  const session = await linkedGuest(undefined, program);
  try {
    for (const record of trace.slice(0, 3))
      assert.deepEqual(session.deliver([], record.turn), record);
    saved = session.snapshot();
  } finally {
    session.dispose();
  }
  for (const delta of [30, 45]) {
    const fork = await linkedGuest(undefined, program, saved);
    try {
      assert.deepEqual(fork.deliver([], trace[3].turn), trace[3]);
      trace[4].turn.jobs[0].AttemptSucceeded.value = descriptor(
        order.add(delta)
      );
      trace[4].result = descriptor(order.add(delta + 1));
      assert.deepEqual(fork.deliver([], trace[4].turn), trace[4]);
    } finally {
      fork.dispose();
    }
  }
  const cold = await linkedGuest(undefined, program);
  try {
    assert.deepEqual(cold.deliver(trace.slice(0, 4), trace[4].turn), trace[4]);
  } finally {
    cold.dispose();
  }
  trace[1].effects[0].Attempt.step.input.data.lines.at(-1).contents[0] ^= 1;
  const mismatch = await linkedGuest(undefined, program);
  try {
    assert.throws(
      () => mismatch.deliver(trace.slice(0, 4), trace[4].turn),
      /turn 1: replay diverged/
    );
  } finally {
    mismatch.dispose();
  }
  console.log(
    `Handles: immutable 64 KiB invoice, retry, replay and two snapshot forks (${saved.bytes.length} bytes) passed`
  );
}

export async function checkHandles(cuts) {
  const { program, traces, control, controls, store, payloads } =
    sharedFixtures(handles);
  for (const [pg, group] of [
    [program, traces],
    [control, controls],
    [store, payloads],
  ]) {
    for (const trace of Object.values(group))
      await cuts(pg, trace, linkedGuest);
  }
  const extra = {
    'nul\0key': [
      null,
      {},
      [],
      false,
      '東京 ✓',
      Number.MAX_SAFE_INTEGER,
      -2.5,
      Buffer.alloc(0),
    ],
    future: {
      $workflow: 'extension',
      type: 'com.example.Invoice',
      version: 2,
      data: { amount: 123 },
    },
  };
  const [start, step, done] = structuredClone(payloads.document);
  step.turn.jobs[0].Hook.value = extra;
  step.effects[0].Step.input = extra;
  done.turn.jobs[0].Step.value = extra;
  done.result = extra;
  await cuts(store, [start, step, done], linkedGuest);
  for (const file of [false, true]) {
    const sample = invoiceCase(file);
    const session = await linkedGuest(sample.input, sample.handles);
    try {
      assert.deepEqual(
        session.deliver(sample.history, sample.turn),
        sample.expected
      );
    } finally {
      session.dispose();
    }
  }
  checkOpaqueForwarding();
  await checkRetry();
}
