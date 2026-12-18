import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hrtime } from 'node:process';
import { buildWasm, deliver, wasmSession } from '../bench/bridge.mjs';
import { sharedFixtures } from '../bench/fixtures.mjs';
import {
  compileGuest,
  nodeGuest,
  quickGuest,
  workflow,
} from '../bench/guest.mjs';
import { payloadCodec } from '../bench/handles.mjs';
import { expectedPrefix } from '../bench/history.mjs';
import { checkHandles, forwarder, handles, invoiceCase } from './handles.mjs';
import { createVm, linkedGuest } from './host.mjs';
import { bareSession } from './provider.mjs';

const standalone = new WebAssembly.Module(readFileSync(buildWasm()));
const now = hrtime.bigint;
const words = (fn) => compileGuest(fn, undefined, { direct: true });
const rounds = Number(process.env.BENCH_ITERATIONS ?? 30);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);

// The same PIC Rust DLL can run in a standalone C reactor or next to the
// guest. Count the byte boundary in separate untimed calls.
async function separate(input, program, core, create = quickGuest) {
  const guest = await create(input, program);
  return {
    deliver(history, turn, measure) {
      if (!measure) return deliver(core, guest, history, turn);
      function count(operation) {
        return (bytes) => {
          const result = operation(bytes);
          measure(Buffer.byteLength(bytes) + Buffer.byteLength(result));
          return result;
        };
      }
      return deliver(
        { advance: count(core.advance) },
        guest.runBinary
          ? { runBinary: count(guest.runBinary) }
          : { runJSON: count(guest.runJSON) },
        history,
        turn
      );
    },
    dispose() {
      guest.dispose();
      core.dispose?.();
    },
  };
}

async function cuts(program, trace, create) {
  for (let i = 0; i < trace.length; i++) {
    const runner = await create(undefined, program);
    try {
      let history = trace.slice(0, i);
      for (const record of trace.slice(i)) {
        assert.deepEqual(runner.deliver(history, record.turn), record);
        history = [];
      }
    } finally {
      runner.dispose();
    }
  }
}

async function restoreRetry(program, trace) {
  // Snapshot during backoff: both the suspended guest and the step input
  // retained by the Rust engine must survive, even in two independent forks.
  const runner = await linkedGuest(undefined, program);
  let saved;
  try {
    for (const record of trace.slice(0, 3)) {
      assert.deepEqual(runner.deliver([], record.turn), record);
    }
    saved = runner.snapshot();
  } finally {
    runner.dispose();
  }
  await assert.rejects(
    linkedGuest(undefined, program, { ...saved, fingerprint: 'other' }),
    /build mismatch/
  );
  for (const value of [42, 43]) {
    const restored = await linkedGuest(undefined, program, saved);
    try {
      assert.deepEqual(restored.deliver([], trace[3].turn), trace[3]);
      const turn = structuredClone(trace[4].turn);
      turn.jobs[0].AttemptSucceeded.value = value;
      assert.equal(restored.deliver([], turn).result, value);
    } finally {
      restored.dispose();
    }
  }
  console.log(
    `Snapshot: ${saved.bytes.length} bytes; two independent retry restores passed`
  );
}

async function check() {
  await checkHandles(cuts);
  const { program, traces, control, controls, store, payloads } =
    sharedFixtures();
  const bare = (input, pg) => separate(input, pg, bareSession(), nodeGuest);
  for (const create of [bare, linkedGuest]) {
    for (const [pg, group] of [
      [program, traces],
      [control, controls],
      [store, payloads],
    ]) {
      for (const trace of Object.values(group)) await cuts(pg, trace, create);
    }
    const changed = structuredClone(payloads.document.slice(0, 2));
    changed[1].effects[0].Step.input.lines[0].price++;
    const runner = await create(undefined, store);
    try {
      assert.throws(
        () => runner.deliver(changed, payloads.document[2].turn),
        /turn 1: replay diverged/
      );
    } finally {
      runner.dispose();
    }
  }
  await restoreRetry(
    control,
    Object.values(controls).find((t) => t.at(-1).result === 42)
  );
  const typed = sharedFixtures(words);
  for (const trace of Object.values(typed.traces))
    await cuts(typed.program, trace, linkedGuest);
  for (const trace of Object.values(typed.controls))
    await cuts(typed.control, trace, linkedGuest);
  await restoreRetry(
    typed.control,
    Object.values(typed.controls).find((t) => t.at(-1).result === 42)
  );
  const invalid = await linkedGuest(
    undefined,
    words(async function invalid() {
      return 2 ** 32;
    })
  );
  try {
    assert.throws(
      () => invalid.deliver([], { now_ms: 0, jobs: [] }),
      /signed word/
    );
  } finally {
    invalid.dispose();
  }
  const vm = await createVm();
  try {
    // A borrowed subrange must respect a nonzero byte offset. Holding on to
    // an earlier owned output across a large allocation must remain safe.
    assert.equal(
      vm
        .evalCode(`(()=>{
      const owned=workflowAdvance(new Uint8Array([80,66,1,2,3]));
      const frame=owned.subarray(1);
      const alias=workflowBytes(frame);
      if (alias.buffer!==owned.buffer || alias.byteOffset!==owned.length-3) return false;
      alias[2]=99;
      const growth=new Uint8Array(2*1024*1024);
      growth.set([80,66]);
      const large=workflowAdvance(growth);
      if (owned[owned.length-1]!==99 || workflowBytes(large.subarray(1)).length!==growth.length-2) return false;
      try { workflowBytes(frame.subarray(0,frame.length-1)); return false; }
      catch(e){ if(!(e instanceof TypeError)) return false; }
      workflowClose();
      return true;
    })()`)
        .consume((v) => v.toBoolean()),
      true
    );
  } finally {
    vm.dispose();
  }
  console.log(
    'C reactor and QuickJS: replay cuts, control turns, divergence and shared byte views passed'
  );
}

function median(xs) {
  const sorted = xs.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor(xs.length / 2)] +
      sorted[Math.floor((xs.length - 1) / 2)]) /
    2
  );
}

function variants({ typed, handles: handleProgram, forward, json }) {
  const cases = [
    ['standalone', (x, p) => separate(x, p, wasmSession(standalone))],
    ['reactor', (x, p) => separate(x, p, bareSession())],
    ['linked', linkedGuest],
    ['handles', (x) => linkedGuest(x, handleProgram)],
  ];
  if (forward) cases.push(['C-forward', forwarder]);
  if (typed) {
    const numeric = compileGuest(workflow, undefined, { binary: false });
    cases.push(
      ['words', (x) => linkedGuest(x, typed)],
      ['json', (x) => separate(x, numeric, wasmSession(standalone))]
    );
  }
  if (json)
    cases.push([
      'json',
      (x, p) => separate(x, p, wasmSession(standalone)),
      json,
    ]);
  return cases;
}

async function compare(name, fixture) {
  const cases = variants(fixture);
  const samples = new Map(
    cases.map(([mode]) => [mode, { setup: [], replay: [], bytes: 0 }])
  );
  for (let i = -3; i < rounds; i++) {
    cases.push(cases.shift());
    for (const [mode, create, data = fixture] of cases) {
      const { input, program, history, turn, expected } = data;
      const sample = samples.get(mode);
      const start = now();
      const session = await create(input, program);
      try {
        const ready = now();
        const record = session.deliver(
          history,
          turn,
          i === -1
            ? (n) => {
                sample.bytes += n;
              }
            : undefined
        );
        const end = now();
        assert.deepEqual(record, expected);
        if (i >= 0) {
          sample.setup.push(Number(ready - start) / 1000);
          sample.replay.push(Number(end - ready) / 1000);
        }
      } finally {
        session.dispose();
      }
    }
  }
  for (const [mode, { setup, replay, bytes }] of samples) {
    console.log(
      JSON.stringify({
        name,
        mode,
        setupUs: median(setup),
        replayUs: median(replay),
        hostBytes: bytes,
      })
    );
  }
}

async function benchmark() {
  const program = compileGuest(workflow);
  const typed = words(workflow);
  const handleProgram = handles(workflow);
  for (const n of [0, 100, 1000]) {
    const turn = { now_ms: n + 1000, jobs: [{ Timer: { id: n } }] };
    await compare(`timer-${n}`, {
      input: n,
      program,
      typed,
      handles: handleProgram,
      history: expectedPrefix(n),
      turn,
      expected: {
        turn,
        effects: [{ Step: { id: n + 1, name: 'save', input: n } }],
        result: null,
      },
    });
  }
  const { store, payloads } = sharedFixtures();
  const [start, first, done] = structuredClone(payloads.document);
  const data = {
    ...first.turn.jobs[0].Hook.value,
    bytes: Buffer.alloc(65536, 0xa5),
  };
  first.turn.jobs[0].Hook.value = data;
  first.effects[0].Step.input = data;
  await compare('document-64KiB', {
    program: store,
    handles: sharedFixtures(handles).store,
    forward: true,
    history: [start, first],
    turn: done.turn,
    expected: done,
  });
  await compare('invoice', invoiceCase(false));
  await compare('invoice-64KiB', invoiceCase(true));
}

// Isolate a single shared-memory operation from the CBOR control protocol.
// Both cases validate the same durable frame in Rust and observe its contents.
async function views() {
  const vm = await createVm();
  const codec = payloadCodec(wasmSession(standalone));
  try {
    vm.newFunction('relay', (v) =>
      vm.newUint8Array(codec.decodeBytes(v.toUint8Array()))
    ).consume((fn) => vm.global.setProp('relay', fn));
    for (const size of [64, 65536]) measureView(vm, codec, size);
    vm.evalCode('workflowClose()').dispose();
  } finally {
    vm.dispose();
  }
}

function measureView(vm, codec, size) {
  const data = Buffer.alloc(size, 37);
  vm.newUint8Array(codec.encodeBytes(data)).consume((v) =>
    vm.global.setProp('frame', v)
  );
  const steps = 100;
  const run = vm.evalCode(`(read)=>{
        let sum=0;
        for(let i=0;i<${steps};i++) {
          const bytes=read(frame);
          sum+=bytes.length+bytes[0]+bytes[bytes.length-1];
        }
        return sum;
      }`);
  const cases = ['relay', 'workflowBytes'].map((mode) => ({
    mode,
    fn: vm.global.getProp(mode),
    times: [],
  }));
  try {
    for (let i = -3; i < rounds; i++) {
      cases.reverse();
      for (const { fn, times } of cases) {
        const start = now();
        // Host callback results are duplicated by quickjs-wasi. Release the
        // host handles at the batch boundary instead of pinning every copy.
        const sum = vm.withScope(() =>
          vm.callFunction(run, vm.undefined, fn).consume((v) => v.toNumber())
        );
        const elapsed = Number(now() - start) / 1000 / steps;
        assert.equal(sum, steps * (size + 74));
        if (i >= 0) times.push(elapsed);
      }
    }
    for (const { mode, times } of cases)
      console.log(
        JSON.stringify({ name: `view-${size}`, mode, us: median(times) })
      );
  } finally {
    run.dispose();
    for (const { fn } of cases) fn.dispose();
  }
}

if (!process.argv.includes('--bench-only')) await check();
if (!process.argv.includes('--check')) {
  await benchmark();
  await views();
}
