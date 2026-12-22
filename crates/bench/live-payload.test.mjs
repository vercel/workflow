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
  const frame = send(engine, 'LS', [2, 3, history]);
  assert.ok(frame.Activate);
  return frame;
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
  'live payload snapshots',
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

      it(`${name}: reuses plain text trees and materializes fresh mutable copies`, () => {
        session((engine, roots) => {
          const turns = Array.from({ length: 64 }, (_, i) => ({
            content: 'turn'.repeat(20),
            i,
          }));
          const input = [1, { turns }];
          const stored = structuredClone(input);
          const ref = roots.pack(input);
          assert.ok(roots.owns(ref));
          assert.equal(roots.pack(stored), ref);
          assert.equal(roots.owns(structuredClone(ref)), false);
          const result = { data: { b64: 'x'.repeat(8192) } };
          const resultRef = roots.pack(result);
          start(engine, stored, resultRef);
          turns[2].content = 'changed';
          assert.notEqual(roots.pack(input), ref);
          const { Activate } = reply(engine, ref);
          const token = Activate.turn.jobs[0].value;
          assert.deepEqual(token, resultRef);
          roots.unpack(token).data.b64 = 'changed';
          assert.deepEqual(roots.unpack(token), result);
          assert.deepEqual(roots.unpack(ref), stored);
        });
      });

      it(`${name}: rejects replay of an edited tree and keeps tagged data inline`, () => {
        session((engine, roots) => {
          const args = [{ text: 'a'.repeat(8192), sequence: 1 }];
          const tagged = [
            ...args,
            {
              $workflow: 'extension',
              type: 'js.Undefined',
              version: 1,
              data: null,
            },
          ];
          assert.equal(roots.pack(tagged), tagged);
          start(engine, roots.pack(args), 1);
          args[0].sequence++;
          assert.throws(
            () => reply(engine, roots.pack(args)),
            /creation diverged/
          );
        });
      });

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

      it(`${name}: retires full tables only after consuming pending values`, () => {
        session((engine, roots) => {
          const text = 'x'.repeat(5000);
          const arg = roots.pack([text]);
          const result = roots.pack({ text });
          for (let n = 0; n < 30; n++) roots.pack({ text, n });
          const first = start(engine, arg, result);
          const respond = (frame, calls, value) => {
            const body = roots.reply(
              {
                runValue(activation) {
                  if (!calls.length)
                    assert.deepEqual(activation.Activate.turn.jobs[0].value, {
                      text,
                    });
                  return [
                    2,
                    {
                      Reply: { calls, result: value },
                      Hooks: { registrations: [], payloads: [], disposed: [] },
                    },
                  ];
                },
              },
              transfer.encode(frame)
            );
            return transfer.decode(body);
          };
          const request = respond(
            first,
            [{ Step: { name: 'echo', input: [text] } }],
            null
          );
          // The unconsumed history still owns both roots.
          assert.deepEqual(request[1].Reply.calls[0].Step.input, arg);
          const second = send(engine, 'LG', request);
          const finish = respond(second, [], { text, done: true });
          const token = finish[1].Reply.result;
          assert.equal(token.$workflow, 'frame');
          assert.notEqual(
            token.value.readUInt32BE(4),
            arg.value.readUInt32BE(4)
          );
          assert.equal(token.value.readUInt32BE(8), 1);
          assert.equal(roots.owns(arg), false);
          assert.throws(() => roots.unpack(result), /unknown/);
          assert.deepEqual(
            roots.decision(send(engine, 'LG', finish)).Complete.output,
            { text, done: true }
          );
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
