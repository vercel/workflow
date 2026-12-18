// One process per guest/binding. The stock controls never install the
// import hook, load the Rust binary or compile the experimental guest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';

const config = JSON.parse(process.argv[2]);
const {
  guest,
  binding,
  workflowIds,
  flowBundlePath,
  iterations,
  warmups,
  profiles,
} = config;
const live = binding === 'sdk' ? null : await import('./live-host.mjs');
const { start, setWorld, resumeHook } = await import(
  '../../packages/core/dist/runtime.js'
);
const { hydrateWorkflowReturnValue } = await import(
  '../../packages/core/dist/serialization.js'
);
const { createVirtualClock } = await import(
  '../../packages/world-sim/dist/clock.js'
);
const { deliver } = await import('../../packages/world-sim/dist/drive.js');
const { checkInvariants } = await import(
  '../../packages/world-sim/dist/invariants.js'
);
const { createSimWorld, WORKFLOW_QUEUE_PREFIX } = await import(
  '../../packages/world-sim/dist/world.js'
);
const { POST, workflowCode } = await import(pathToFileURL(flowBundlePath).href);

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function loadDriver() {
  if (!live) return;
  const { compileBundle } = await import('./production.mjs');
  const program = compileBundle(workflowCode, 'node', {
    hostCodec: guest === 'quickjs' ? config.quickHostCodec : config.hostCodec,
    quickBootstrap: config.quickBootstrap,
  });
  const base = {
    program,
    code: workflowCode,
    guest,
    fullScan: config.fullScan,
    inlinePayloads: config.inlinePayloads,
    sdkCodec: config.sdkCodec,
    namedFrames: config.namedFrames,
    allDecisions: config.allDecisions,
  };
  if (binding === 'wasm') {
    const { wasmPool, wasmSession } = await import('./bridge.mjs');
    const compiled = new WebAssembly.Module(readFileSync(config.binary));
    const create = config.fresh
      ? () => wasmSession(compiled)
      : wasmPool(compiled);
    return { ...base, create };
  }
  assert.equal(binding, 'napi');
  const { Session } = createRequire(import.meta.url)(config.binary);
  return { ...base, create: () => new Session() };
}

const driver = await loadDriver();
// Deterministic, poorly compressible bytes; no data generation in the timer.
function binary(bytes) {
  const payload = new Uint8Array(bytes);
  let random = 1234;
  for (let i = 0; i < payload.length; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    payload[i] = random >>> 24;
  }
  return {
    id: `binary${bytes}`,
    fn: 'binary',
    args: [payload],
    expected: payload,
    bodies: 1,
  };
}
const timer = (count) => ({
  id: `timer${count}`,
  fn: 'sequence',
  args: [count, true],
  expected: count + 1,
  bodies: count + 1,
});
const cases = config.sizes?.map(timer) ??
  config.binarySizes?.map(binary) ?? [
    { id: 'one', fn: 'oneStepWorkflow', args: [], expected: null, bodies: 1 },
    {
      id: 'chain',
      fn: 'sequence',
      args: [20, false],
      expected: 20,
      bodies: 20,
    },
    { id: 'fanout', fn: 'parallel', args: [20], expected: 210, bodies: 20 },
    {
      id: 'hook',
      fn: 'approvalWorkflow',
      args: ['bench'],
      expected: { status: 'settled:reserved:bench', reviewer: 'ada' },
      bodies: 2,
    },
    { ...binary(65536), id: 'binary' },
    { ...timer(100), id: 'timer' },
  ];

// Count body entry, not step_started: an optimistic start may be rejected.
// Validate the event and queue work after stopping both clocks.
async function validate(world, runId, test, bodies, deliveries, stats) {
  const { store } = world;
  const runs = store.allRuns();
  const [run] = runs;
  assert.equal(runs.length, 1);
  assert.equal(run.runId, runId);
  assert.equal(run.executionContext.workflowVm, process.env.WORKFLOW_VM);
  assert.equal(
    run.status,
    'completed',
    `${test.id}: ${run.status} ${JSON.stringify(run.error)}`
  );
  assert.deepEqual(
    await hydrateWorkflowReturnValue(run.output, runId),
    test.expected
  );
  assert.equal(bodies.length, test.bodies);
  assert.equal(new Set(bodies).size, test.bodies);
  assert.deepEqual(world.rejections(), []);
  assert.equal(world.simQueue.view().length, 0);
  const events = store.allEvents(runId);
  assert.deepEqual(
    checkInvariants({
      runId,
      runs,
      events,
      eventsInCommitOrder: store.allEventsInCommitOrder(runId),
      steps: store.allSteps(runId),
      waits: store.allWaits(runId),
    }),
    []
  );
  const completed = events.filter((e) => e.eventType === 'step_completed');
  assert.deepEqual(completed.map((e) => e.correlationId).sort(), bodies.sort());
  assert.equal(
    events.filter((e) => e.eventType === 'step_started').length,
    test.bodies
  );
  if (stats) {
    assert.equal(stats.writerError, undefined);
    assert.equal(stats.dispatchError, undefined);
    assert.equal(stats.completions, 1);
    assert.ok(stats.writePlans > 0 && stats.starts > 0);
    if (config.sdkCodec) {
      assert.equal(stats.codec, undefined);
    } else {
      const { encoded, decoded, writeHits, fallback } = stats.codec;
      assert.equal(fallback, 0, 'portable workload fell back to SDK');
      assert.ok(decoded > 0, 'workflow input bypassed Rust hydration');
      // One input and one output per body, then the workflow result.
      assert.equal(encoded + writeHits, 2 * bodies.length + 1);
    }
    assert.equal(
      stats.stepDecisions,
      deliveries.filter((d) => d.stepId).length
    );
  }
  // Different orchestrators can interleave independent writes differently.
  // Compare the whole logical event set, and separately pin physical order
  // within the Node delivery host, including its consumption marks.
  const keys = events.map(({ eventType, correlationId, eventData: d }) =>
    JSON.stringify([
      eventType,
      correlationId,
      d?.stepName,
      d?.attempt,
      d?.resumeAt,
      d?.token,
      d?.inline,
    ])
  );
  const order = events.map((e, i) => [
    keys[i],
    e.eventId,
    e.consumedThrough,
    e.eventData?.input && hash(e.eventData.input),
    e.eventData?.result && hash(e.eventData.result),
  ]);
  return {
    events: events.length,
    bodies: bodies.length,
    deliveries: deliveries.length,
    calls: world.callCount(),
    elapsed: world.clock.elapsed(),
    output: hash(run.output),
    order: hash(JSON.stringify(order)),
    work: hash(
      JSON.stringify([
        runId,
        keys.sort(),
        deliveries.map((d) => JSON.stringify(d)).sort(),
      ])
    ),
  };
}

async function execute(test, overrides, wake) {
  const clock = createVirtualClock();
  const world = createSimWorld({ clock });
  const stats = live?.liveStats();
  const handler = live
    ? live.simulatorHandler(POST, { ...driver, stats, ...overrides })
    : POST;
  world.registerHandler(WORKFLOW_QUEUE_PREFIX, handler);
  const bodies = [];
  let timerStart, timerToBodyMs, timerMs;
  world.telemetry = {
    recordStepExecution(id) {
      if (timerStart !== undefined && timerToBodyMs === undefined) {
        timerToBodyMs = performance.now() - timerStart;
        wake?.end(timerToBodyMs);
      }
      bodies.push(id);
    },
  };
  const workflowId = workflowIds[test.fn];
  assert.ok(workflowId, test.fn);
  const deliveries = [];
  const uninstall = clock.install();
  setWorld(world);
  try {
    const cpu = process.cpuUsage();
    const begin = performance.now();
    const { runId } = await start({ workflowId }, test.args);
    const queue = world.simQueue;
    for (let message = queue.takeNext(); message; message = queue.takeNext()) {
      if (deliveries.length >= 200) throw Error(`delivery budget: ${test.id}`);
      clock.advanceTo(message.readyAtMs);
      const { stepId, waitContinuation } = message.payload;
      deliveries.push({
        stepId,
        waitContinuation,
        key: message.idempotencyKey,
        at: message.readyAtMs,
      });
      if (waitContinuation) {
        wake?.begin();
        timerStart = performance.now();
      }
      await deliver(world, message);
      if (waitContinuation) timerMs = performance.now() - timerStart;
      if (test.id === 'hook' && deliveries.length === 1) {
        await world.asExternal(() =>
          resumeHook('approval:bench', { approved: true, reviewer: 'ada' })
        );
      }
    }
    const ms = performance.now() - begin;
    const { user, system } = process.cpuUsage(cpu);
    // None of these fixtures publishes from detached work. Reject an early
    // drain instead of counting a late message as a fast completion.
    await setImmediate();
    const work = await validate(world, runId, test, bodies, deliveries, stats);
    if (test.id.startsWith('timer')) {
      assert.equal(deliveries.length, 2);
      assert.equal(work.elapsed, 1000);
      assert.ok(timerToBodyMs > 0 && timerMs >= timerToBodyMs);
    }
    return {
      work,
      stats,
      sample: { ms, cpuMs: (user + system) / 1000, timerMs, timerToBodyMs },
    };
  } finally {
    setWorld(undefined);
    uninstall();
  }
}

// Replay the exact frame-size trace, without guest work, Rust decisions or
// codecs. Reuse warmed memory; this is a control, not a subtraction from
// measured latency. LC never mutates an execution session.
function transportControl(sizes) {
  const session = driver.create();
  try {
    return measureTransport(session, sizes);
  } finally {
    session.close?.();
  }
}

function measureTransport(session, sizes) {
  const frames = sizes.map(([input, output]) => {
    assert.ok(input >= 6);
    const bytes = Buffer.alloc(input);
    bytes.write('LC');
    bytes.writeUInt32BE(output, 2);
    const result = session.advance(bytes);
    assert.equal(result.length, output);
    assert.equal(result[0], 0);
    return bytes;
  });
  const loops = Math.max(5, Math.ceil(2000 / frames.length));
  const start = performance.now();
  for (let n = 0; n < loops; n++)
    for (const frame of frames) session.advance(frame);
  return (performance.now() - start) / loops;
}

// Measure the actual guest entry point, inside the state and payload
// adapters. A binary guest also runs its own wire codec in this interval.
function guestProbe(create, trace) {
  return async (...params) => {
    const start = performance.now();
    const vm = await create(...params);
    trace.guestSetupMs += performance.now() - start;
    trace.guests++;
    if (vm.boot === 'restored') trace.bootstrapRestores++;
    for (const entry of ['runValue', 'runBinary']) {
      const run = vm[entry];
      if (!run) continue;
      vm[entry] = (input) => {
        const at = performance.now();
        const reply = run(input);
        trace.guestRunMs += performance.now() - at;
        trace.activations++;
        return reply;
      };
    }
    const dispose = vm.dispose;
    vm.dispose = () => {
      const at = performance.now();
      dispose();
      trace.guestDisposeMs += performance.now() - at;
      trace.disposals++;
    };
    return vm;
  };
}

// Exclude the original delivery and the final step and completion. Measure
// deltas within one sample rather than subtracting unrelated medians.
function wakeProbe(trace) {
  const fields = [
    'guests',
    'bootstrapRestores',
    'activations',
    'guestSetupMs',
    'guestRunMs',
    'advanceMs',
    'codecMs',
  ];
  let before;
  return {
    begin() {
      before = fields.map((key) => trace[key]);
    },
    end(ms) {
      trace.wake = { ms };
      for (const [i, key] of fields.entries())
        trace.wake[key] = trace[key] - before[i];
    },
  };
}

// Profiling is a separate pass: per-frame timestamps, codec wrappers and
// the control loop never contribute to the end-to-end samples.
async function profile(test, work) {
  const { transfer } = await import('./handles.mjs');
  const sizes = [];
  const trace = {
    sessions: 0,
    reuses: 0,
    setupMs: 0,
    releaseMs: 0,
    advanceMs: 0,
    codecMs: 0,
    guests: 0,
    bootstrapRestores: 0,
    activations: 0,
    disposals: 0,
    guestSetupMs: 0,
    guestRunMs: 0,
    guestDisposeMs: 0,
    bytesIn: 0,
    bytesOut: 0,
    routes: {},
    sessionKinds: {},
    dispatch: {},
  };
  function observeDispatch(input, bytes) {
    const [op] = Object.keys(input);
    trace.dispatch[op] ??= { calls: 0, bytes: 0, rows: 0 };
    const command = trace.dispatch[op];
    command.calls++;
    command.bytes += bytes;
    command.rows += input.steps?.length ?? input[op]?.rows?.length ?? 0;
  }
  const original = { encode: transfer.encode, decode: transfer.decode };
  for (const op of Object.keys(original))
    transfer[op] = function (...args) {
      const start = performance.now();
      const value = original[op].apply(this, args);
      trace.codecMs += performance.now() - start;
      return value;
    };
  function create() {
    const start = performance.now();
    const session = driver.create();
    trace.setupMs += performance.now() - start;
    trace.sessions++;
    if (session.reused) trace.reuses++;
    let first = true;
    return {
      close() {
        const at = performance.now();
        session.close?.();
        trace.releaseMs += performance.now() - at;
      },
      advance(bytes) {
        const at = performance.now();
        const frame = session.advance(bytes);
        const elapsed = performance.now() - at;
        trace.advanceMs += elapsed;
        trace.bytesIn += bytes.length;
        trace.bytesOut += frame.length;
        sizes.push([bytes.length, frame.length]);
        const route = bytes.toString('ascii', 0, 2);
        if (first) {
          trace.sessionKinds[route] = (trace.sessionKinds[route] ?? 0) + 1;
          first = false;
        }
        trace.routes[route] ??= { calls: 0, bytes: 0, ms: 0 };
        const bucket = trace.routes[route];
        bucket.calls++;
        bucket.bytes += bytes.length + frame.length;
        bucket.ms += elapsed;
        return frame;
      },
    };
  }
  try {
    const wrapGuest = (create) => guestProbe(create, trace);
    const result = await execute(
      test,
      { create, wrapGuest, observeDispatch },
      wakeProbe(trace)
    );
    assert.deepEqual(result.work, work);
    assert.equal(trace.guests, result.stats.starts);
    assert.equal(trace.disposals, trace.guests);
    assert.equal(trace.activations, trace.routes.LG.calls);
    if (test.id.startsWith('timer')) {
      assert.equal(trace.wake.guests, 1);
      // Initial activation, all committed increments, then the timer.
      assert.equal(trace.wake.activations, test.args[0] + 2);
    }
    assert.equal(
      Object.values(trace.dispatch).reduce((n, d) => n + d.bytes, 0),
      trace.routes.LQ.bytes
    );
    return {
      ...trace,
      calls: sizes.length,
      controlMs: transportControl(sizes),
      stats: result.stats,
    };
  } finally {
    Object.assign(transfer, original);
  }
}

function memory() {
  global.gc();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  const heap = getHeapStatistics();
  return {
    rss,
    heapUsed,
    heapPhysical: heap.total_physical_size,
    newSpacePhysical: getHeapSpaceStatistics().find(
      (space) => space.space_name === 'new_space'
    )?.physical_space_size,
    contexts: heap.number_of_native_contexts,
    detached: heap.number_of_detached_contexts,
    external,
    arrayBuffers,
    peakRss: process.resourceUsage().maxRSS * 1024,
  };
}

const loaded = memory();
const results = {};
for (const test of cases) {
  const rows = [];
  let work;
  for (let i = 0; i < warmups; i++) {
    const current = await execute(test);
    work ??= current.work;
    assert.deepEqual(current.work, work);
  }
  const before = memory();
  for (let i = 0; i < iterations; i++) {
    const current = await execute(test);
    assert.deepEqual(current.work, work);
    rows.push(current.sample);
  }
  results[test.id] = { work, rows, before, after: memory() };
}
const finished = memory();
const pool = driver?.create.snapshot?.();
if (driver)
  for (const test of cases) {
    const result = results[test.id];
    result.probes = [];
    for (let i = 0; i < profiles; i++)
      result.probes.push(await profile(test, result.work));
  }
console.log(
  JSON.stringify({ guest, binding, loaded, finished, pool, results })
);
