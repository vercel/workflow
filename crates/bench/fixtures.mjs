import { readFileSync } from 'node:fs';
import { compileGuest } from './guest.mjs';

function fixtures(name) {
  return JSON.parse(
    readFileSync(
      new URL(`../sdk/fixtures/${name}.json`, import.meta.url),
      'utf8'
    ),
    (_, v) => (v?.$workflow === 'bytes' ? Buffer.from(v.value, 'base64') : v)
  );
}

export function reverseJoinAt(origin) {
  const trace = fixtures('reverse-join');
  for (const { turn } of trace) turn.now_ms += origin;
  trace[2].effects[0].Arm.deadline_ms += origin;
  trace[3].effects[0].Step.input += origin;
  trace[4].turn.jobs[0].Step.value += origin;
  trace[4].result += origin;
  return trace;
}

// Both schedules resolve first, then stop, at the same logical time. A single
// extra microtask must see stop only if it was in the same activation.
export function sharedFixtures(compile = compileGuest) {
  const program = compile(async function observe() {
    const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
    const first = step('first')(1);
    let stopped = false;
    step('stop')(2).then(() => {
      stopped = true;
    });
    await first;
    await Promise.resolve();
    return step('save')(Number(stopped));
  });
  const control = compile(async function control(_, { hook, retryingStep }) {
    const value = await hook('approval');
    return retryingStep('save', value, 1, 25);
  });
  const store = compile(async function store(_, { hook }) {
    const doc = await hook('document');
    return globalThis[Symbol.for('WORKFLOW_USE_STEP')]('store')(doc);
  });
  return {
    program,
    traces: fixtures('activation-boundaries'),
    control,
    controls: fixtures('control'),
    store,
    payloads: fixtures('payloads'),
  };
}
