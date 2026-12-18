import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hrtime } from 'node:process';

const now = hrtime.bigint;
const elapsed = (start) => Number(now() - start);

// Generate the expected prefix independently of the guest. Each input resolves
// the previous step with its argument + 1. No timers or wall-clock delays.
export function expectedPrefix(n) {
  return Array.from({ length: n + 1 }, (_, i) => ({
    turn: {
      now_ms: i,
      jobs: i ? [{ Step: { id: i - 1, value: i } }] : [],
    },
    effects: [
      i < n
        ? { Step: { id: i, name: 'next', input: i } }
        : { Arm: { id: n, deadline_ms: n + 1000 } },
    ],
    result: null,
  }));
}

async function sample({ createGuest, createSession, deliver }, expected) {
  const n = expected.length - 1;
  const timer = { now_ms: n + 1000, jobs: [{ Timer: { id: n } }] };
  const save = {
    turn: timer,
    effects: [{ Step: { id: n + 1, name: 'save', input: n } }],
    result: null,
  };
  const records = [];
  const times = {};
  const setup = now();
  const session = createSession();
  const guest = await createGuest(n);
  times.setupNs = elapsed(setup);
  try {
    records.push(deliver(session, guest, [], expected[0].turn));
    const start = now();
    for (let i = 1; i <= n; i++) {
      records.push(deliver(session, guest, [], expected[i].turn));
    }
    times.prefixNs = elapsed(start);
    const resume = now();
    const retained = deliver(session, guest, [], timer);
    times.retainedNs = elapsed(resume);
    assert.deepEqual(retained, save);
  } finally {
    guest.dispose();
  }
  assert.deepEqual(records, expected);

  // Measure the same timer on a fresh session, excluding VM creation. The full
  // history is sent once; subsequent exchanges carry only activation replies.
  const fresh = createSession();
  const replayGuest = await createGuest(n);
  try {
    const start = now();
    const recovered = deliver(fresh, replayGuest, records, timer);
    times.replayNs = elapsed(start);
    assert.deepEqual(recovered, save);
  } finally {
    replayGuest.dispose();
  }
  return times;
}

function median(rows, field) {
  const values = rows.map((s) => s[field]).sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return (values[mid] + values[values.length - 1 - mid]) / 2;
}

export async function measureHistory({
  compareBindings,
  rust,
  check,
  extraSamples,
}) {
  const sizes = (process.env.BENCH_LOG_SIZES ?? '0,100,1000,2000')
    .split(',')
    .map(Number);
  const rounds = check ? 1 : Number(process.env.BENCH_ITERATIONS ?? 5);
  assert(Number.isSafeInteger(rounds) && rounds > 0);
  assert(sizes.every((n) => Number.isInteger(n) && n >= 0 && n <= 100_000));
  const samples = execFileSync(
    rust,
    ['--history', `${rounds}`, ...sizes.map(String)],
    {
      encoding: 'utf8',
    }
  )
    .trim()
    .split('\n')
    .map(JSON.parse);
  samples.push(...extraSamples);
  for (const size of sizes) {
    const expected = expectedPrefix(size);
    const rows = await compareBindings(1, rounds, async (adapter) => ({
      size,
      ...(await sample(adapter, expected)),
    }));
    samples.push(...rows);
    if (check) continue;
    for (const name of new Set(samples.map((s) => s.name))) {
      const rows = samples.filter((s) => s.size === size && s.name === name);
      const us = (field, count = 1) =>
        (median(rows, field) / 1000 / count).toFixed(3);
      console.error(
        `${name} n=${size} (µs): setup ${us('setupNs')}, per turn ${size ? us('prefixNs', size) : 'N/A'}, retained ${us('retainedNs')}, replay ${us('replayNs')}`
      );
    }
  }
  console.error(
    'All adapters matched the sequential prefixes and timer decisions.'
  );
  return samples;
}
