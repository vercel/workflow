import assert from 'node:assert/strict';
import { beforeAll, describe, it } from 'vitest';
import { loadBindings } from './bridge.mjs';
import { transfer } from './handles.mjs';
import { LivePayloads } from './live-payload.mjs';

const firstUlid = '0'.repeat(26);
const event = (slot, eventType, eventData) => ({
  eventType,
  eventId: `evnt_${String(slot).padStart(26, '0')}`,
  runId: 'test',
  specVersion: 9,
  createdAt: slot,
  ...(eventData && { eventData, correlationId: `step_${firstUlid}` }),
});

function send(engine, route, value) {
  const frame = engine.advance(
    Buffer.concat([Buffer.from(route), transfer.encode(value)])
  );
  const body = frame.subarray(1);
  if (frame[0] === 69) throw Error(body.toString());
  return transfer.decode(body);
}

function start(engine, input, result) {
  const events = [
    event(1, 'run_started'),
    event(2, 'step_started', {
      inline: true,
      stepName: 'echo',
      input,
      attempt: 1,
    }),
    event(3, 'step_completed', { result }),
  ];
  const history = {
    runId: 'test',
    workflowName: 'nested',
    deploymentId: 'build',
    specVersion: 9,
    epoch: 0,
    clock: 'delivery',
    firstUlid,
    seq: events.length,
    events,
  };
  assert.ok(send(engine, 'LS', [2, 3, history]).Activate);
}

function reply(engine, input, result = null) {
  const calls = input ? [{ Step: { name: 'echo', input } }] : [];
  return send(engine, 'LG', [
    2,
    {
      Reply: { calls, result },
      Hooks: { registrations: [], payloads: [], disposed: [] },
    },
  ]);
}

describe.runIf(process.env.WORKFLOW_CORE_REPLAY_CHECK === '1')(
  'live binary payloads',
  () => {
    let bindings;
    beforeAll(() => {
      bindings = loadBindings(undefined, { simulator: true });
    }, 180_000);

    for (const name of ['wasm', 'napi']) {
      function session(body) {
        const engine = bindings[name]();
        try {
          return body(engine, new LivePayloads(engine));
        } finally {
          engine.close();
        }
      }

      it(`${name}: compares logical trees across inline and registered slots`, () => {
        for (const inline of [true, false])
          session((engine, roots) => {
            const bytes = new Uint8Array(4096).fill(42);
            const stored = [{ data: bytes, n: 1 }];
            const requested = [{ n: 1, data: bytes }];
            const arg = roots.pack(requested);
            const result = roots.pack(bytes);
            assert.equal(result.value.length, 20); // array index + map position
            const historyArg = inline ? stored : roots.pack(stored);
            assert.notDeepEqual(historyArg, arg);
            start(engine, historyArg, result);
            const { Activate } = reply(engine, arg);
            const value = Activate.turn.jobs[0].value;
            assert.deepEqual(value, result);
            roots.unpack(value)[0] = 0;
            assert.equal(roots.unpack(value)[0], 42);
            const decision = roots.decision(reply(engine, null, result));
            assert.deepEqual([...decision.Complete.output], [...bytes]);
            assert.throws(() => reply(engine, null, result), /closed/);
          });
      });

      it(`${name}: resolves a nested binary leaf and validates selectors before activation`, () => {
        for (const index of [0, 1, 2])
          session((engine, roots) => {
            const bytes = new Uint8Array(4096).fill(19);
            roots.pack({ n: 7, data: bytes });
            const leaf = roots.pack(bytes);
            const token = Buffer.from(leaf.value);
            token.writeUInt32BE(index, 12);
            const ref = { ...leaf, value: token };
            if (index === 1) {
              start(engine, ref, 42);
              assert.ok(reply(engine, bytes).Activate);
            } else {
              assert.throws(
                () => start(engine, [], ref),
                /binary leaf|payload path/
              );
              assert.throws(() => start(engine, [], 1), /closed/);
            }
          });
      });

      it(`${name}: rechecks mutable bytes and rejects a changed argument`, () => {
        session((engine, roots) => {
          const bytes = new Uint8Array(4096);
          const stored = roots.pack([bytes]);
          assert.equal(roots.pack([bytes.slice()]), stored);
          start(engine, stored, 1);
          bytes[4095]++;
          assert.equal(roots.unpack(stored)[0][4095], 0);
          const changed = roots.pack([bytes]);
          assert.throws(() => reply(engine, changed), /creation diverged/);
          assert.throws(() => reply(engine, stored), /closed/);
        });
      });

      it(`${name}: rejects stale references even when a slot is reused`, () => {
        const data = new Uint8Array(4096);
        const stale = session((_, roots) => roots.pack(data));
        session((engine, roots) => {
          const fresh = roots.pack(data);
          assert.notDeepEqual(fresh, stale);
          assert.throws(() => roots.unpack(stale), /unknown/);
          assert.throws(() => roots.pack(stale), /unexpected guest frame/);
          assert.throws(() => start(engine, [], stale), /namespace/);
        });
      });

      it(`${name}: falls back inline without invalidating earlier references`, () => {
        session((_, roots) => {
          const bytes = new Uint8Array(4096);
          const first = roots.pack(bytes);
          for (let i = 1; i <= 32; i++) {
            bytes[0] = i;
            const next = roots.pack(bytes);
            if (i < 32) assert.equal(next.$workflow, 'frame');
            else assert.equal(next, bytes);
          }
          bytes[0] = 0;
          assert.equal(roots.pack(bytes), first);
          assert.equal(roots.unpack(first)[0], 0);
        });
      });
    }
  }
);
