import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, it } from 'vitest';
import { registerSerializationClass } from '../../packages/core/dist/class-serialization.js';
import { importKey } from '../../packages/core/dist/encryption.js';
import { unserializableStepInputPlaceholder } from '../../packages/core/dist/runtime/unserializable-step.js';
import { getStepFunctionReducer } from '../../packages/core/dist/serialization/reducers/step-function-vm.js';
import {
  bindStateContext,
  StateContext,
  stateContextForData,
} from '../../packages/core/dist/serialization/state-refs.js';
import * as sdk from '../../packages/core/dist/serialization.js';
import { loadBindings } from './bridge.mjs';
import { LivePayloads } from './live-payload.mjs';
import {
  dehydrateStepArguments,
  dehydrateStepReturnValue,
  deliveryCodec,
  hydrateStepArguments,
} from './live-serialization.mjs';
import { replayInput, stateGuest } from './live-state.mjs';
import { currentDriver, simulatorHandler } from './live-workflow.mjs';
import { sdkValues } from './sdk-values.mjs';

const runId = 'wrun_portable';
const required = () => assert.fail('unexpected SDK fallback');
const invocation = (args) => ({
  args,
  closureVars: undefined,
  thisVal: undefined,
});
const readStep = (frame) =>
  hydrateStepArguments(frame, runId, undefined, [], globalThis, {});

describe.runIf(process.env.WORKFLOW_CORE_REPLAY_CHECK === '1')(
  'live SDK devalue compatibility',
  () => {
    let bindings;
    beforeAll(() => {
      bindings = loadBindings(undefined, { simulator: true });
    }, 180_000);

    for (const binding of ['wasm', 'napi']) {
      function delivery(fn) {
        return simulatorHandler(
          () => {
            const driver = currentDriver();
            return fn(deliveryCodec(driver), driver.stats);
          },
          { create: bindings[binding], stats: {} }
        )();
      }

      it(`${binding}: matches exact SDK frames and hydrates them cold`, async () => {
        const global = Object.create(globalThis);
        const context = new StateContext();
        bindStateContext(global, context);
        const cases = [
          [],
          [1],
          [null, false, null, 1, 1, true, 0, -15],
          [
            '<hello>\u2028\u2029\n\\',
            '東京',
            1e-7,
            1e-6,
            1.25,
            Number.MAX_SAFE_INTEGER,
          ],
          [{ z: 'repeat', a: ['repeat', null], '<key>': 2 }],
          [new Uint8Array()],
          [new Uint8Array([0, 255, 1]).subarray(1)],
          [new Uint8Array([1]), 'AQ==', new Uint8Array([1])],
        ];
        for (const args of cases) {
          const expected = await sdk.dehydrateStepArguments(
            invocation(args),
            runId,
            undefined,
            global
          );
          const value = args.length === 1 ? args[0] : args;
          const output = await sdk.dehydrateStepReturnValue(value, runId);
          await delivery(async (codec, stats) => {
            const actual = await dehydrateStepArguments(
              invocation(args),
              runId,
              undefined,
              global
            );
            assert.deepEqual(actual, expected);
            assert.equal(stateContextForData(actual), context);
            const hydrated = await readStep(actual);
            assert.deepEqual(hydrated.args, args);
            assert.ok(stateContextForData(hydrated)?.writesRecords);
            assert.notEqual(stateContextForData(hydrated), context);
            assert.deepEqual(
              await codec.write(value, false, false, undefined, required),
              output
            );
            assert.equal(stats.codec.encoded, 2);
            assert.equal(stats.codec.readHits, 1);
          });
          await delivery(async (codec, stats) => {
            assert.deepEqual((await readStep(expected)).args, args);
            assert.deepEqual(
              await codec.read(output, false, undefined, required),
              value
            );
            assert.equal(stats.codec.decoded, 2);
          });
        }
      });

      it(`${binding}: round-trips ordered Map results through the SDK and a cold guest`, async () => {
        const result = {
          calls: new Map([
            ['second', { at: new Date(123), value: undefined }],
            ['first', new Map([[1, 'ok']])],
          ]),
        };
        const frame = await sdk.dehydrateStepReturnValue(result, runId);
        await delivery(async (codec) => {
          const actual = await codec.write(
            result,
            false,
            false,
            undefined,
            required
          );
          assert.deepEqual(actual, frame);
          assert.deepEqual(
            await sdk.hydrateStepReturnValue(actual, runId),
            result
          );
        });
        await delivery(async (codec) => {
          const raw = await codec.read(frame, false, undefined, required);
          const value = sdkValues().restore(raw);
          assert.deepEqual(value, result);
          assert.deepEqual([...value.calls.keys()], ['second', 'first']);
          const shared = {};
          const aliases = new Map([[shared, shared]]);
          assert.equal(
            await codec.write(aliases, false, false, undefined, () => 'sdk'),
            'sdk'
          );
        });
      });

      it(`${binding}: writes the SDK's patch and sends only changes to the guest`, async () => {
        const text = 'text from a consumed hook '.repeat(12);
        const base = Object.freeze({
          items: Object.freeze([Object.freeze({ text: 'base'.repeat(512) })]),
        });
        const next = Object.freeze({
          items: Object.freeze([...base.items, Object.freeze({ text })]),
        });
        const context = () => {
          let id = 0;
          const state = new StateContext(() => `version-${++id}`);
          state.addSource('hook:evnt_00000000000000000000000003', { text });
          state.beginWrite();
          state.reduce(base);
          return state;
        };
        const write = (fn) =>
          fn(
            next,
            runId,
            undefined,
            [],
            globalThis,
            false,
            false,
            false,
            undefined,
            [],
            false,
            context().forStep()
          );
        const expected = await write(sdk.dehydrateStepReturnValue);
        const actual = await delivery(() => write(dehydrateStepReturnValue));
        assert.deepEqual(actual, expected);
        assert.ok(!Buffer.from(actual).includes(text));
        assert.ok(actual.byteLength < 512);
        await delivery(async (codec) => {
          const record = await codec.read(actual, false, undefined, required);
          assert.equal(record.data.kind, 'patch');
          const guest = stateGuest(
            { runValue: (frame) => frame.Activate.turn.jobs[0].value.data },
            [],
            context()
          );
          const out = guest.runValue({
            Activate: { turn: { jobs: [{ id: 0, value: record }] } },
          });
          assert.equal(out.kind, 'patch');
          assert.equal(out.ops[0].items[0].text, text);
          assert.ok(!Object.hasOwn(out, 'value'));
          // A patch on a step input carries throwaway IDs. Replay matches
          // the guest's frozen tree without publishing its temporary version.
          const live = context();
          const [input] = replayInput([record], [], [], live);
          assert.deepEqual(input.data, next);
          assert.throws(
            () =>
              live.revive({
                kind: 'ref',
                logId: record.data.logId,
                version: record.data.version,
              }),
            /Missing workflow state version/
          );
        });
      });

      it(`${binding}: keeps undefined distinct from null and missing fields across cold reads`, async () => {
        const args = [undefined, null, { value: undefined }, {}];
        const global = Object.create(globalThis);
        bindStateContext(global, new StateContext());
        const expected = await sdk.dehydrateStepArguments(
          invocation(args),
          runId,
          undefined,
          global
        );
        const output = await sdk.dehydrateStepReturnValue(undefined, runId);
        await delivery(async (codec) => {
          assert.deepEqual(
            await dehydrateStepArguments(
              invocation(args),
              runId,
              undefined,
              global
            ),
            expected
          );
          assert.deepEqual(
            await codec.write(undefined, false, false, undefined, required),
            output
          );
        });
        await delivery(async (codec, stats) => {
          assert.deepEqual((await readStep(expected)).args, args);
          const value = await codec.read(output, false, undefined, required);
          assert.equal(value.type, 'js.Undefined');
          assert.equal(stats.codec.fallback, 0);
        });
      });

      it(`${binding}: serializes a step instance after another bundle registers the same class ID`, async () => {
        const id = 'class//fixture//Handle';
        function bundle() {
          class Handle {
            #value;
            constructor(value) {
              this.#value = value;
            }
            static [Symbol.for('workflow-serialize')](handle) {
              return { value: handle.#value };
            }
            static [Symbol.for('workflow-deserialize')]({ value }) {
              return new Handle(value);
            }
          }
          registerSerializationClass(id, Handle);
          return Handle;
        }

        // Two independently compiled routes have different private fields.
        // Only the sender can serialize the instance, even when the registry
        // already points to the receiver.
        const Sender = bundle();
        const handle = new Sender(42);
        const Receiver = bundle();
        try {
          const frame = await sdk.dehydrateStepReturnValue(handle, runId);
          await delivery(async (_codec, stats) => {
            assert.deepEqual(
              await dehydrateStepReturnValue(
                handle,
                runId,
                undefined,
                [],
                globalThis
              ),
              frame
            );
            assert.equal(stats.codec.fallback, 0);
          });
          await delivery(async (codec) => {
            const values = sdkValues();
            const data = await codec.read(frame, false, undefined, required);
            const restored = values.restore(data);
            assert.ok(restored instanceof Receiver);
            assert.deepEqual(values.project(restored), data);
            assert.equal(values.restore(values.project(Sender)), Receiver);
          });
        } finally {
          globalThis[Symbol.for('workflow-class-registry')].delete(id);
        }
      });

      it(`${binding}: routes JS identity, reducers and accessors back to the SDK`, async () => {
        const a = { shared: 1 };
        const shared = [a, a];
        const data = await sdk.dehydrateStepReturnValue(shared, runId);
        await delivery(async (codec, stats) => {
          const read = await codec.read(data, false, undefined, () =>
            sdk.hydrateStepReturnValue(data, runId)
          );
          assert.equal(read[0], read[1]);
          for (const value of [
            shared,
            new Date(Number.NaN),
            -0,
            new Proxy({}, { ownKeys: required }),
            {
              get value() {
                return required();
              },
            },
          ]) {
            assert.equal(
              await codec.write(value, false, false, undefined, () => 'sdk'),
              'sdk'
            );
          }
          assert.equal(stats.codec.fallback, 6);
        });
      });

      it(`${binding}: keeps HTTP body bytes, user stream ownership and framing in cold SDK frames`, async () => {
        const global = Object.create(globalThis);
        bindStateContext(global, new StateContext());
        const vm = sdk.getWorkflowRevivers(global);
        const request = vm.Request({
          url: 'https://example.test/inbox',
          method: 'POST',
          // Shadow the host Request prototype's native-brand getter, just
          // as the workflow VM's request class does.
          signal: undefined,
          headers: new Headers([
            ['x-label', 'one'],
            ['x-other', 'two'],
          ]),
          body: vm.ReadableStream({
            name: 'strm_body',
            type: 'bytes',
            framing: 'framed-v1',
          }),
          duplex: 'half',
          responseWritable: vm.WritableStream({
            name: 'strm_reply',
            runId: 'wrun_parent',
            deploymentId: 'dpl_parent',
            encryptionPublicKey: 'public-key',
          }),
        });
        const expected = await sdk.dehydrateStepArguments(
          invocation([request]),
          runId,
          undefined,
          global
        );
        const projected = await delivery((codec) =>
          codec.read(expected, true, undefined, required)
        );
        assert.equal(projected[0].data.body.data.framing, 'framed-v1');
        assert.deepEqual(projected[0].data.responseWritable.data, {
          name: 'strm_reply',
          runId: 'wrun_parent',
          deploymentId: 'dpl_parent',
          encryptionPublicKey: 'public-key',
        });
        await delivery(async (codec) => {
          assert.deepEqual(
            await codec.write(
              projected,
              true,
              false,
              undefined,
              required,
              true
            ),
            expected
          );
        });
        // A workflow-constructed response stores the initial bytes directly;
        // its step receives a real Response, with no World stream to open.
        const response = vm.Response({
          url: '',
          type: 'default',
          status: 201,
          statusText: 'Created',
          redirected: false,
          headers: new Headers([['content-type', 'text/plain']]),
          body: vm.ReadableStream({
            bodyInit: new TextEncoder().encode('café'),
          }),
        });
        const input = await sdk.dehydrateStepArguments(
          { ...invocation([]), thisVal: response },
          runId,
          undefined,
          global
        );
        await delivery(async (_codec, stats) => {
          const { thisVal } = await readStep(input);
          assert.ok(thisVal instanceof Response);
          assert.equal(thisVal.status, 201);
          assert.equal(await thisVal.text(), 'café');
          assert.equal(stats.codec.fallback, 0);
        });
      });

      it(`${binding}: preserves ArrayBuffer identity as a type and millisecond dates across SDK reads`, async () => {
        const data = {
          timestamp: new Date(1700000000123),
          bytes: new Uint8Array([0, 255, 9]).buffer,
          empty: new ArrayBuffer(0),
        };
        const expected = await sdk.dehydrateStepReturnValue(data, runId);
        await delivery(async (codec) => {
          assert.deepEqual(
            await codec.write(data, false, false, undefined, required),
            expected
          );
        });
        await delivery(async (codec) => {
          const revived = sdkValues().restore(
            await codec.read(expected, false, undefined, required)
          );
          assert.ok(revived.bytes instanceof ArrayBuffer);
          assert.deepEqual(revived, data);
        });
      });

      it(`${binding}: matches captured and bound SDK frames, including an explicitly undefined receiver`, async () => {
        const global = Object.create(globalThis);
        bindStateContext(global, new StateContext());
        const values = sdkValues({
          stepReducer: getStepFunctionReducer().StepFunction,
        });
        const ref = Object.assign(() => {}, {
          stepId: 'step//fixture//add',
          __closureVarsFn: () => ({ offset: 2 }),
          __boundThis: undefined,
          __boundArgs: [5],
        });
        const input = {
          args: [ref, 1],
          closureVars: { n: 7 },
          thisVal: { base: 10 },
        };
        const frame = await sdk.dehydrateStepArguments(
          input,
          runId,
          undefined,
          global
        );
        const projected = values.invocation(
          input.args,
          input.thisVal,
          input.closureVars
        );
        await delivery(async (codec) => {
          const actual = await codec.write(
            projected,
            true,
            false,
            undefined,
            required,
            true
          );
          assert.deepEqual(actual, frame);
        });
        await delivery(async (codec) => {
          const cold = await codec.read(frame, true, undefined, required);
          assert.deepEqual(cold, projected);
          assert.ok(Object.hasOwn(cold.data.args[0].data, 'boundThis'));
        });
      });

      it(`${binding}: keeps placeholder inputs out of the step body after a partial commit`, async () => {
        const placeholder = unserializableStepInputPlaceholder();
        const frame = await sdk.dehydrateStepArguments(placeholder, runId);
        await delivery(async (_codec, stats) => {
          assert.deepEqual(await readStep(frame), placeholder);
          assert.equal(stats.codec.fallback, 0);
        });
      });

      it(`${binding}: writes a large result once and reuses it only after authentication in the same session`, async () => {
        const key = await importKey(randomBytes(32));
        await delivery(async (codec, stats) => {
          const payloads = new LivePayloads(currentDriver().create());
          codec.payloads = payloads;
          const value = {
            turns: Array.from({ length: 80 }, (_, i) => ({
              i,
              text: 'history '.repeat(12),
            })),
          };
          const expected = structuredClone(value);
          const first = await codec.write(value, false, true, key, required);
          assert.equal(stats.codec.registeredWrites, 1);
          value.turns.pop();
          const replay = () =>
            codec.read(first, false, key, required, 'replay');
          const ref = await replay();
          assert.ok(payloads.owns(ref));
          assert.equal(payloads.pack(expected), ref);
          const fromStep = await codec.read(first, false, key, required);
          fromStep.turns[0].text = 'changed';
          assert.deepEqual(payloads.unpack(ref), expected);
          assert.deepEqual(
            await sdk.hydrateStepReturnValue(first, runId, key),
            expected
          );
          first[first.length - 1] ^= 1;
          await assert.rejects(replay);
          first[first.length - 1] ^= 1;
          codec.payloads = new LivePayloads(currentDriver().create());
          assert.deepEqual(await replay(), expected);
          assert.equal(stats.codec.replayRefs, 1);
          const changed = await codec.write(
            value,
            false,
            false,
            undefined,
            required
          );
          assert.deepEqual(
            changed,
            await sdk.dehydrateStepReturnValue(value, runId)
          );
        });
      });

      it(`${binding}: encodes a resident leaf and observes subsequent mutations`, async () => {
        const bytes = new Uint8Array(8192).fill(42);
        const data = await sdk.dehydrateWorkflowArguments([bytes], runId);
        await delivery(async (codec, stats) => {
          codec.payloads = new LivePayloads(currentDriver().create());
          const args = await codec.read(
            data,
            false,
            undefined,
            required,
            'initial'
          );
          const frame = await codec.write(
            args[0],
            false,
            false,
            undefined,
            required
          );
          assert.deepEqual(
            frame,
            await sdk.dehydrateStepReturnValue(bytes, runId)
          );
          assert.equal(stats.codec.resident, 1);
          const copy = await codec.read(frame, false, undefined, required);
          copy[0]++;
          frame[0]++;
          assert.deepEqual(
            await codec.write(bytes, false, false, undefined, required),
            await sdk.dehydrateStepReturnValue(bytes, runId)
          );
          const changed = await codec.write(
            copy,
            false,
            false,
            undefined,
            required
          );
          assert.equal(
            (await sdk.hydrateStepReturnValue(changed, runId))[0],
            43
          );
          assert.equal(stats.codec.resident, 1);
        });
      });

      it(`${binding}: a compressed input cache checks the entire frame and isolates each byte view`, async () => {
        const bytes = new Uint8Array(8194).fill(27).subarray(1, 8193);
        const expected = bytes.slice();
        await delivery(async (codec, stats) => {
          codec.payloads = new LivePayloads(currentDriver().create());
          codec.payloads.pack([bytes]);
          const write = () =>
            codec.write([bytes], true, true, undefined, required);
          const first = await write();
          assert.equal(stats.codec.resident, 1);
          const fromWorld = first.slice();
          first[0]++;
          bytes[1]++;
          const [a] = await codec.read(fromWorld, true, undefined, required);
          assert.deepEqual(a, expected);
          a[2]++;
          const [b] = await codec.read(fromWorld, true, undefined, required);
          assert.deepEqual(b, expected);
          assert.equal(stats.codec.compressedHits, 2);
          const changed = await write();
          assert.notDeepEqual(changed, fromWorld);
          assert.equal(stats.codec.resident, 1);
          assert.deepEqual((await readStep(changed)).args, [bytes]);
          assert.deepEqual((await readStep(fromWorld)).args, [expected]);
          assert.equal(stats.codec.compressedHits, 3);
        });
      });

      it(`${binding}: uses the SDK envelopes and authenticates before cache hits`, async () => {
        const key = await importKey(randomBytes(32));
        const value = 'compressed'.repeat(2048);
        await delivery(async (codec, stats) => {
          const write = () =>
            dehydrateStepReturnValue(
              value,
              runId,
              key,
              [],
              globalThis,
              false,
              false,
              true
            );
          const first = await write();
          const second = await write();
          assert.notDeepEqual(first, second);
          assert.equal(
            await sdk.hydrateStepReturnValue(first, runId, key),
            value
          );
          assert.equal(await codec.read(second, false, key, required), value);
          assert.equal(stats.codec.compressedHits, 1);
          const wrong = await importKey(randomBytes(32));
          await assert.rejects(codec.read(second, false, wrong, required));
          second[second.length - 1] ^= 1;
          await assert.rejects(codec.read(second, false, key, required));
          assert.equal(stats.codec.compressedHits, 1);
        });
      });
    }
  }
);
