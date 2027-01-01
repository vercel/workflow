/**
 * Wire-format parity tests for the host-side QuickJS serde.
 *
 * Every case round-trips a value three ways and cross-checks against the
 * host reference codec (`serialization/workflow-vm.ts` — the exact codec
 * the retired in-VM serde bundle was built from):
 *
 *   1. guest value ──host serde serialize──▶ bytes, byte-compared with the
 *      reference codec serializing the equivalent host value;
 *   2. reference-codec bytes ──host serde deserialize──▶ guest value,
 *      verified from inside the VM;
 *   3. host serde bytes ──host serde deserialize──▶ guest value (full
 *      round trip through the new implementation only).
 *
 * Event logs persist across SDK versions, so these equivalences are what
 * keeps old runs replayable by the new runtime (and runs started by the
 * new runtime readable by node-engine steps and observability).
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  HookConflictError,
  LockLostError,
  LockWaitlistFullError,
  RateLimitMaxWaitError,
  StreamError,
  WorkflowStartError,
} from '@workflow/errors';
import { QuickJS } from 'quickjs-wasi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serialize as nodeEngineSerialize } from '../serialization/workflow.js';
import {
  deserialize as referenceDeserialize,
  serialize as referenceSerialize,
} from '../serialization/workflow-vm.js';
import { createQuickJSSerde, type QuickJSSerde } from './quickjs-serde.js';

/** When the LockLostError in these cases lost its lease. */
const LOST_AT = Date.UTC(2026, 11, 11, 10);

const require = createRequire(import.meta.url);

let vm: QuickJS;
let serde: QuickJSSerde;

beforeAll(async () => {
  const wasm = fs.readFileSync(require.resolve('quickjs-wasi/quickjs.wasm'));
  vm = await QuickJS.create({ wasm });
  serde = createQuickJSSerde(vm);
});

afterAll(() => {
  serde.dispose();
  vm.dispose();
});

/** Serialize the guest value produced by evaluating `expr` in the VM. */
function serializeGuest(expr: string): Uint8Array {
  const handle = vm.evalCode(`(${expr})`);
  try {
    return serde.serialize(handle);
  } finally {
    handle.dispose();
  }
}

/** Run `checkFnSource` (guest fn of one arg) against a deserialized value. */
function checkInGuest(bytes: Uint8Array, checkFnSource: string): unknown {
  const value = serde.deserialize(bytes);
  const checker = vm.evalCode(`(${checkFnSource})`);
  try {
    const result = vm.callFunction(checker, vm.undefined, value);
    const dumped = vm.dump(result);
    result.dispose();
    return dumped;
  } finally {
    checker.dispose();
    value.dispose();
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

it('releases disposed handles before step input serialization finishes', () => {
  let retained: number | undefined;
  using inspect = vm.newEphemeralFunction(() => {
    const scope = vm._activeScope;
    if (scope) retained = [...scope].filter((handle) => handle.disposed).length;
    return vm.true;
  });
  // The last getter samples the scope after traversing the array, before
  // bulk cleanup at the end of serialize() can mask retained wrappers.
  using makeInput = vm.evalCode(`(inspect) => ({
    args: Array.from({ length: 1000 }, () => ({})),
    get last() { return inspect(); }
  })`);
  using input = vm.callFunction(makeInput, vm.undefined, inspect);
  serde.serialize(input, true);
  expect(retained).toBe(0);
});

describe('wire parity: guest serialize matches the reference codec', () => {
  const cases: [name: string, guestExpr: string, hostValue: () => unknown][] = [
    ['undefined', 'undefined', () => undefined],
    ['null', 'null', () => null],
    ['number', '42.5', () => 42.5],
    ['negative zero', '-0', () => -0],
    ['NaN', 'NaN', () => Number.NaN],
    ['Infinity', 'Infinity', () => Number.POSITIVE_INFINITY],
    ['string', '"hello \\u2028 world"', () => 'hello \u2028 world'],
    ['boolean', 'true', () => true],
    [
      'bigint',
      '123456789012345678901234567890n',
      () => 123456789012345678901234567890n,
    ],
    // Doubles whose low 32 bits match (0.1 and 0.2, 8104.4 and 30925.6)
    // must stay distinct values, not devalue back-references (#5774).
    // quickjs-wasi < 3.7.1 gave doubles a non-zero handle identity.
    ['doubles sharing low words', '[0.1, 0.2]', () => [0.1, 0.2]],
    [
      'repeated doubles sharing low words',
      '[31260, 8104.4, 16056, 30925.6, 4400]',
      () => [31260, 8104.4, 16056, 30925.6, 4400],
    ],
    [
      'integers held as doubles',
      '[2 ** 32 + 1, 1, 2 ** 53]',
      () => [2 ** 32 + 1, 1, 2 ** 53],
    ],
    [
      'doubles next to objects',
      '[{a: 1}, 1.5, {b: 2}, 2.5, [3.5]]',
      () => [{ a: 1 }, 1.5, { b: 2 }, 2.5, [3.5]],
    ],
    [
      'plain object',
      '({a: 1, b: "two", c: null})',
      () => ({ a: 1, b: 'two', c: null }),
    ],
    // fetch options as the AI SDK passes them: an own `signal` key holding
    // no AbortSignal must stay a plain object, not trip the Abort reducers.
    [
      'object with signal: undefined',
      '({method: "POST", body: "{}", signal: undefined})',
      () => ({ method: 'POST', body: '{}', signal: undefined }),
    ],
    ['object with signal: null', '({signal: null})', () => ({ signal: null })],
    [
      'object with a primitive signal',
      '({signal: "not a signal"})',
      () => ({ signal: 'not a signal' }),
    ],
    ['nested arrays', '[1, [2, [3, [4]]]]', () => [1, [2, [3, [4]]]]],
    [
      'sparse array',
      '(() => { const a = [1]; a[3] = 4; return a; })()',
      () => {
        const a: unknown[] = [1];
        a[3] = 4;
        return a;
      },
    ],
    ['Date', 'new Date(1700000000000)', () => new Date(1700000000000)],
    ['invalid Date', 'new Date(NaN)', () => new Date(Number.NaN)],
    ['RegExp', '/ab+c/gi', () => /ab+c/gi],
    [
      'Map',
      'new Map([["k1", 1], ["k2", {nested: true}]])',
      () =>
        new Map<string, unknown>([
          ['k1', 1],
          ['k2', { nested: true }],
        ]),
    ],
    ['Set', 'new Set([1, "two", null])', () => new Set([1, 'two', null])],
    [
      'Uint8Array',
      'new Uint8Array([1, 2, 3, 255])',
      () => new Uint8Array([1, 2, 3, 255]),
    ],
    ['empty Uint8Array', 'new Uint8Array(0)', () => new Uint8Array(0)],
    [
      'Int32Array',
      'new Int32Array([-1, 2147483647])',
      () => new Int32Array([-1, 2147483647]),
    ],
    [
      'Float64Array',
      'new Float64Array([1.5, -2.25])',
      () => new Float64Array([1.5, -2.25]),
    ],
    [
      'BigInt64Array',
      'new BigInt64Array([1n, -2n])',
      () => new BigInt64Array([1n, -2n]),
    ],
    [
      'ArrayBuffer',
      'new Uint8Array([9, 8, 7]).buffer',
      () => new Uint8Array([9, 8, 7]).buffer,
    ],
    [
      'subarray view',
      'new Uint8Array([1,2,3,4,5]).subarray(1, 4)',
      () => new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4),
    ],
    [
      'DataView',
      'new DataView(new Uint8Array([9, 8, 7]).buffer)',
      () => new DataView(new Uint8Array([9, 8, 7]).buffer),
    ],
    [
      // Neither encoding may carry the bytes outside [2, 5).
      'DataView subview',
      'new DataView(new Uint8Array([1,2,3,4,5,6,7,8]).buffer, 2, 3)',
      () => new DataView(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, 2, 3),
    ],
    [
      'empty DataView',
      'new DataView(new ArrayBuffer(8), 4, 0)',
      () => new DataView(new ArrayBuffer(8), 4, 0),
    ],
    [
      'Error',
      '(() => { const e = new Error("boom"); e.stack = "fake-stack"; return e; })()',
      () => {
        const e = new Error('boom');
        e.stack = 'fake-stack';
        return e;
      },
    ],
    [
      'TypeError',
      '(() => { const e = new TypeError("bad type"); e.stack = "ts"; return e; })()',
      () => {
        const e = new TypeError('bad type');
        e.stack = 'ts';
        return e;
      },
    ],
    [
      'StreamError',
      '(() => { const cause = new Error("socket closed"); cause.stack = "cause-stack"; const e = new Error("stream failed", { cause }); e.name = "StreamError"; e.stack = "stream-stack"; e.status = 503; e.url = "https://workflow.example/stream"; return e; })()',
      () => {
        const cause = new Error('socket closed');
        cause.stack = 'cause-stack';
        const error = new StreamError('stream failed', {
          cause,
          status: 503,
          url: 'https://workflow.example/stream',
        });
        error.stack = 'stream-stack';
        return error;
      },
    ],
    [
      'WorkflowStartError',
      '(() => { const cause = new Error("gateway timed out"); cause.stack = "cause-stack"; const e = new Error(\'Could not confirm whether workflow run "wrun_c" was admitted: gateway timed out. Retrying with the same hook token is safe while the token is held: it never admits a second run while the first one holds it.\', { cause }); e.name = "WorkflowStartError"; e.stack = "start-stack"; e.runId = "wrun_c"; e.stage = "admission"; return e; })()',
      () => {
        const cause = new Error('gateway timed out');
        cause.stack = 'cause-stack';
        const error = new WorkflowStartError('wrun_c', 'admission', cause);
        error.stack = 'start-stack';
        return error;
      },
    ],
    [
      'RateLimitMaxWaitError',
      '(() => { const e = new Error(\'Rate limit "openai" has no slot within the call\\\'s maxWait (next slot at 2026-01-01T00:05:00.000Z)\\n\u2570\u25b6 docs: https://workflow-sdk.dev/err/rate-limit-max-wait\', { cause: undefined }); e.name = "RateLimitMaxWaitError"; e.stack = "rate-stack"; e.key = "openai"; e.wouldAcquireAt = new Date("2026-01-01T00:05:00.000Z"); return e; })()',
      () => {
        const error = new RateLimitMaxWaitError(
          'openai',
          new Date('2026-01-01T00:05:00.000Z')
        );
        error.stack = 'rate-stack';
        return error;
      },
    ],
    [
      'LockWaitlistFullError',
      `(() => { const e = new Error(${JSON.stringify(new LockWaitlistFullError('db').message)}, { cause: undefined }); e.name = "LockWaitlistFullError"; e.stack = "full-stack"; e.key = "db"; return e; })()`,
      () => {
        const error = new LockWaitlistFullError('db');
        error.stack = 'full-stack';
        return error;
      },
    ],
    [
      'LockLostError',
      `(() => { const e = new Error(${JSON.stringify(new LockLostError('db', 7, new Date(LOST_AT)).message)}, { cause: undefined }); e.name = "LockLostError"; e.stack = "lost-stack"; e.key = "db"; e.fencingToken = 7; e.leaseExpiresAt = new Date(${LOST_AT}); e.reason = "lease_expired"; return e; })()`,
      () => {
        const error = new LockLostError('db', 7, new Date(LOST_AT));
        error.stack = 'lost-stack';
        return error;
      },
    ],
    [
      'HookConflictError of a refused start',
      '(() => { const e = new Error(\'No run was created: workflow run "wrun_owner" already owns this hook token\\n\u2570\u25b6 docs: https://workflow-sdk.dev/err/hook-conflict\', { cause: undefined }); e.name = "HookConflictError"; e.stack = "conflict-stack"; e.token = "order:1"; e.conflictingRunId = "wrun_owner"; e.kind = "start"; return e; })()',
      () => {
        const error = new HookConflictError('order:1', 'wrun_owner', {
          kind: 'start',
        });
        error.stack = 'conflict-stack';
        return error;
      },
    ],
    [
      'Error with cause',
      '(() => { const c = new Error("cause"); c.stack = "cs"; const e = new Error("outer", { cause: c }); e.stack = "os"; return e; })()',
      () => {
        const c = new Error('cause');
        c.stack = 'cs';
        const e = new Error('outer', { cause: c });
        e.stack = 'os';
        return e;
      },
    ],
    [
      'DOMException',
      '(() => { const e = new DOMException("gone", "AbortError"); e.stack = "ds"; return e; })()',
      () => {
        const e = new DOMException('gone', 'AbortError');
        Object.defineProperty(e, 'stack', { value: 'ds' });
        return e;
      },
    ],
    [
      'custom-named Error',
      '(() => { const e = new Error("custom"); e.name = "MyCustomError"; e.stack = "st"; return e; })()',
      () => {
        const e = new Error('custom');
        e.name = 'MyCustomError';
        e.stack = 'st';
        return e;
      },
    ],
    [
      'shared reference',
      '(() => { const shared = {x: 1}; return {a: shared, b: shared}; })()',
      () => {
        const shared = { x: 1 };
        return { a: shared, b: shared };
      },
    ],
    [
      'cycle',
      '(() => { const o = {}; o.self = o; return o; })()',
      () => {
        const o: Record<string, unknown> = {};
        o.self = o;
        return o;
      },
    ],
    [
      'null-prototype object',
      'Object.assign(Object.create(null), {k: "v"})',
      () => Object.assign(Object.create(null), { k: 'v' }),
    ],
    [
      'boxed primitives',
      '[new Number(5), new String("s"), new Boolean(false)]',
      () => [new Number(5), new String('s'), new Boolean(false)],
    ],
  ];

  for (const [name, guestExpr, hostValue] of cases) {
    it(name, () => {
      const guestBytes = serializeGuest(guestExpr);
      const referenceBytes = referenceSerialize(hostValue());
      expect(text(guestBytes)).toBe(text(referenceBytes));
    });
  }
});

describe('wire parity: reference-codec bytes revive correctly in the VM', () => {
  it('revives built-ins with working prototypes', () => {
    const bytes = referenceSerialize({
      when: new Date(1700000000000),
      pattern: /x\d+/g,
      entries: new Map([['a', 1]]),
      items: new Set(['b']),
      bytes: new Uint8Array([1, 2, 3]),
      big: 42n,
    });
    expect(
      checkInGuest(
        text(bytes) === '' ? bytes : bytes,
        `function (v) {
          return {
            isDate: v.when instanceof Date,
            time: v.when.getTime(),
            regExp: v.pattern instanceof RegExp && v.pattern.source === "x\\\\d+" && v.pattern.flags === "g",
            mapGet: v.entries instanceof Map && v.entries.get("a") === 1,
            setHas: v.items instanceof Set && v.items.has("b"),
            bytesOk: v.bytes instanceof Uint8Array && v.bytes.length === 3 && v.bytes[2] === 3,
            bigOk: typeof v.big === "bigint" && v.big === 42n,
          };
        }`
      )
    ).toEqual({
      isDate: true,
      time: 1700000000000,
      regExp: true,
      mapGet: true,
      setHas: true,
      bytesOk: true,
      bigOk: true,
    });
  });

  it('revives Error subclasses with instanceof identity and cause chain', () => {
    const cause = new RangeError('too big');
    cause.stack = 'cause-stack';
    const outer = new TypeError('bad', { cause });
    outer.stack = 'outer-stack';
    const bytes = referenceSerialize(outer);
    expect(
      checkInGuest(
        bytes,
        `function (e) {
          return {
            isTypeError: e instanceof TypeError,
            message: e.message,
            stack: e.stack,
            causeIsRangeError: e.cause instanceof RangeError,
            causeMessage: e.cause && e.cause.message,
          };
        }`
      )
    ).toEqual({
      isTypeError: true,
      message: 'bad',
      stack: 'outer-stack',
      causeIsRangeError: true,
      causeMessage: 'too big',
    });
  });

  it('revives the experimental_lock() errors with their fields', () => {
    const full = new LockWaitlistFullError('db');
    full.stack = 'full-stack';
    const lost = new LockLostError('db', 7, new Date(LOST_AT));
    lost.stack = 'lost-stack';
    expect(
      checkInGuest(
        referenceSerialize([full, lost]),
        `function (errors) {
          return errors.map(function (e) {
            return {
              isError: e instanceof Error,
              name: e.name,
              message: e.message,
              stack: e.stack,
              key: e.key,
              fencingToken: e.fencingToken,
              leaseExpiresAt:
                e.leaseExpiresAt instanceof Date
                  ? e.leaseExpiresAt.getTime()
                  : e.leaseExpiresAt,
              reason: e.reason,
            };
          });
        }`
      )
    ).toEqual([
      {
        isError: true,
        name: 'LockWaitlistFullError',
        message: full.message,
        stack: 'full-stack',
        key: 'db',
      },
      {
        isError: true,
        name: 'LockLostError',
        message: lost.message,
        stack: 'lost-stack',
        key: 'db',
        fencingToken: 7,
        leaseExpiresAt: LOST_AT,
        reason: 'lease_expired',
      },
    ]);
  });

  it('revives shared references and cycles with identity intact', () => {
    const shared = { tag: 'shared' };
    const cyclic: Record<string, unknown> = { a: shared, b: shared };
    cyclic.self = cyclic;
    const bytes = referenceSerialize(cyclic);
    expect(
      checkInGuest(
        bytes,
        `function (v) {
          return { sameRef: v.a === v.b, cycle: v.self === v };
        }`
      )
    ).toEqual({ sameRef: true, cycle: true });
  });
});

describe('full round trip through the host serde only', () => {
  // quickjs-wasi < 3.7.1 wrapped these to 64 bits (#5774).
  it('revives bigints outside int64 exactly', () => {
    const values = [
      2n ** 70n,
      -(2n ** 70n),
      2n ** 63n,
      -(2n ** 63n) - 1n,
      123456789012345678901234567890n,
      42n,
    ];
    const check = `function (v) {
      return v.map((x) => typeof x + ":" + x.toString());
    }`;
    const expected = values.map((x) => `bigint:${x}`);
    // Reference-codec bytes, then the host serde's own round trip.
    expect(checkInGuest(referenceSerialize(values), check)).toEqual(expected);
    expect(
      checkInGuest(
        serializeGuest(`[${values.map((x) => `${x}n`).join(', ')}]`),
        check
      )
    ).toEqual(expected);
    // Boxed BigInt objects take the BigInt reviver.
    expect(
      checkInGuest(
        referenceSerialize([Object(2n ** 70n)]),
        `function (v) { return typeof v[0] + ":" + v[0].valueOf(); }`
      )
    ).toBe(`object:${2n ** 70n}`);
  });

  it('guest → bytes → guest preserves values and identity', () => {
    const bytes = serializeGuest(
      `(() => {
        const shared = new Map([["n", 1]]);
        return {
          shared1: shared,
          shared2: shared,
          date: new Date(1700000000000),
          list: [1, "two", new Set([3])],
        };
      })()`
    );
    expect(
      checkInGuest(
        bytes,
        `function (v) {
          return {
            sameRef: v.shared1 === v.shared2,
            mapVal: v.shared1.get("n"),
            time: v.date.getTime(),
            setHas: v.list[2].has(3),
          };
        }`
      )
    ).toEqual({ sameRef: true, mapVal: 1, time: 1700000000000, setHas: true });
  });

  it('carries a DataView subview without the rest of its buffer', () => {
    const bytes = serializeGuest(
      'new DataView(new Uint8Array([1,2,3,4,5,6,7,8]).buffer, 2, 3)'
    );

    // The payload is the base64 of [3, 4, 5] and nothing else; the whole
    // buffer would additionally encode 1, 2, 6, 7 and 8.
    expect(text(bytes)).toBe('devl[["DataViewBytes",1],"AwQF"]');

    expect(
      checkInGuest(
        bytes,
        `function (v) {
          return {
            isDataView: v instanceof DataView,
            byteLength: v.byteLength,
            bufferByteLength: v.buffer.byteLength,
            first: v.getUint8(0),
            last: v.getUint8(2),
          };
        }`
      )
    ).toEqual({
      isDataView: true,
      byteLength: 3,
      bufferByteLength: 3,
      first: 3,
      last: 5,
    });
  });

  it('carries the engine-captured stack of a thrown Error', () => {
    // No manual `e.stack = ...`: the trace is the one QuickJS captured
    // when the Error was constructed (behind the Error.prototype.stack
    // accessor on QuickJS-NG >= 0.16, not an own data property).
    const bytes = serializeGuest(
      `(() => {
        function innerThrower() { throw new TypeError('deep'); }
        function outerCaller() { innerThrower(); }
        try { outerCaller(); } catch (e) { return e; }
      })()`
    );
    const revived = checkInGuest(
      bytes,
      `function (e) {
        return {
          isTypeError: e instanceof TypeError,
          message: e.message,
          stack: e.stack,
        };
      }`
    ) as { isTypeError: boolean; message: string; stack: string };
    expect(revived.isTypeError).toBe(true);
    expect(revived.message).toBe('deep');
    expect(revived.stack).toContain('innerThrower');
    expect(revived.stack).toContain('outerCaller');
  });

  it('revives a pre-existing DataView payload with its bounds', () => {
    // Written by devalue's built-in encoding before `DataViewBytes` existed:
    // a reference to the whole buffer, with the view's bounds beside it.
    // `fromViewInfo` is the only thing that can read those bounds back, and
    // devalue only reaches it while no custom reviver claims the tag.
    const legacy = new TextEncoder().encode(
      'devl[["DataView",1,1,2],["ArrayBuffer",2],"AQIDBA=="]'
    );

    expect(
      checkInGuest(
        legacy,
        `function (v) {
          return {
            isDataView: v instanceof DataView,
            byteOffset: v.byteOffset,
            byteLength: v.byteLength,
            first: v.getUint8(0),
            last: v.getUint8(1),
          };
        }`
      )
    ).toEqual({
      isDataView: true,
      byteOffset: 1,
      byteLength: 2,
      first: 2,
      last: 3,
    });
  });
});

describe.skipIf(typeof Float16Array !== 'function')(
  'Float16Array (no reducer: devalue built-in branch)',
  () => {
    // `Float16Array` has no workflow reducer on any codec, so the reference
    // codec, the node:vm engine and this one must all emit devalue's
    // built-in `[tag, buffer]` form, and a subview must carry only its
    // viewed bytes.
    const expectParity = (bytes: Uint8Array, hostValue: unknown) => {
      expect(text(bytes)).toBe(text(referenceSerialize(hostValue)));
      expect(text(bytes)).toBe(text(nodeEngineSerialize(hostValue)));
    };

    it('matches the reference codec for a whole-buffer Float16Array', () => {
      const bytes = serializeGuest('new Float16Array([0.5, -1, 65504])');
      expectParity(bytes, new Float16Array([0.5, -1, 65504]));
      expect(
        checkInGuest(
          bytes,
          `function (v) {
            return { isF16: v instanceof Float16Array, values: Array.from(v) };
          }`
        )
      ).toEqual({ isF16: true, values: [0.5, -1, 65504] });
    });

    it('carries a Float16Array subview without the rest of its buffer', () => {
      const bytes = serializeGuest(
        'new Float16Array(new Uint8Array([1,2,0,60,0,64,7,8]).buffer, 2, 2)'
      );
      // Base64 of [0, 60, 0, 64] (1.0, 2.0) and nothing else.
      expect(text(bytes)).toBe(
        'devl[["Float16Array",1],["ArrayBuffer",2],"ADwAQA=="]'
      );
      expectParity(
        bytes,
        new Float16Array(
          new Uint8Array([1, 2, 0, 60, 0, 64, 7, 8]).buffer,
          2,
          2
        )
      );
      expect(
        checkInGuest(
          bytes,
          `function (v) {
            return {
              isF16: v instanceof Float16Array,
              byteOffset: v.byteOffset,
              bufferByteLength: v.buffer.byteLength,
              values: Array.from(v),
            };
          }`
        )
      ).toEqual({
        isF16: true,
        byteOffset: 0,
        bufferByteLength: 4,
        values: [1, 2],
      });
    });

    it('serializes an empty Float16Array subview', () => {
      const bytes = serializeGuest(
        'new Float16Array(new ArrayBuffer(8), 4, 0)'
      );
      expectParity(bytes, new Float16Array(new ArrayBuffer(8), 4, 0));
      expect(
        checkInGuest(
          bytes,
          `function (v) {
            return { isF16: v instanceof Float16Array, length: v.length };
          }`
        )
      ).toEqual({ isF16: true, length: 0 });
    });

    it('revives a payload carrying subview bounds', () => {
      // What devalue's built-in encoding wrote before the hardened
      // `viewInfo` copied subviews: the whole buffer, bounds beside it.
      const legacy = new TextEncoder().encode(
        'devl[["Float16Array",1,2,2],["ArrayBuffer",2],"AQIAPABABwg="]'
      );
      expect(
        checkInGuest(
          legacy,
          `function (v) {
            return {
              isF16: v instanceof Float16Array,
              byteOffset: v.byteOffset,
              values: Array.from(v),
            };
          }`
        )
      ).toEqual({ isF16: true, byteOffset: 2, values: [1, 2] });
    });
  }
);

describe('NUL (U+0000) safety across the WASM boundary', () => {
  // `JS_ToCString` is NUL-terminated: naive extraction truncates guest
  // strings at the first U+0000 and mangles NUL-bearing property keys
  // (truncated keys either drop — the truncated name fails the
  // enumerability probe — or collide with a sibling key). These pin the
  // guestString length-check fallback and the shapeOf/get/hasOwn
  // handle-keyed paths. Regression: nullByteWorkflow failing on every
  // quickjs e2e leg.

  it('round-trips NUL-bearing string values (guest → bytes → guest)', () => {
    const bytes = serializeGuest(`(() => ({
      middle: "ab\u0000cd",
      leading: "\u0000x",
      trailing: "x\u0000",
      only: "\u0000",
      multi: "a\u0000b\u0000c",
    }))()`);
    expect(
      checkInGuest(
        bytes,
        `function (v) {
          return [
            v.middle === "ab\u0000cd",
            v.leading === "\u0000x",
            v.trailing === "x\u0000",
            v.only === "\u0000",
            v.multi === "a\u0000b\u0000c",
          ].every(Boolean);
        }`
      )
    ).toBe(true);
  });

  it('matches the reference codec byte-for-byte on NUL strings', () => {
    const guestBytes = serializeGuest(`("ab\u0000cd")`);
    const referenceBytes = referenceSerialize('ab cd');
    expect(Buffer.from(guestBytes).toString('utf8')).toBe(
      Buffer.from(referenceBytes).toString('utf8')
    );
  });

  it('round-trips NUL-bearing object keys, including the collision shape', () => {
    // "a\u0000b" truncates to "a" — with a REAL sibling "a" present the
    // truncated key collides instead of dropping, which is the harder
    // detection case for the enumeration fast path.
    const bytes = serializeGuest(`(() => ({
      "a\u0000b": "nul-key-value",
      a: "plain-key-value",
      normal: 1,
    }))()`);
    expect(
      checkInGuest(
        bytes,
        `function (v) {
          return {
            nulKey: v["a\u0000b"],
            plain: v.a,
            normal: v.normal,
            keyCount: Object.keys(v).length,
          };
        }`
      )
    ).toEqual({
      nulKey: 'nul-key-value',
      plain: 'plain-key-value',
      normal: 1,
      keyCount: 3,
    });
  });

  it('round-trips a NUL key that would otherwise silently drop', () => {
    const bytes = serializeGuest(`(() => ({ "k\u0000": 42 }))()`);
    expect(checkInGuest(bytes, `function (v) { return v["k\u0000"]; }`)).toBe(
      42
    );
  });

  it('lone-surrogate values behave IDENTICALLY to the node engine wire (parity, not preservation)', () => {
    // The VM boundary is lossless as of quickjs-wasi 3.4.0, but the WIRE
    // itself is not: devalue emits lone surrogates raw and the wire is
    // UTF-8, so they degrade to U+FFFD — in the reference codec (node
    // engine) exactly as here. Bug-compatible parity is the load-bearing
    // property (event logs replay across engines); wire-level surrogate
    // preservation is a product-wide devalue/UTF-8 question, out of
    // scope for this engine. NULs are devalue-escaped and fully
    // preserved. (Earlier revisions of this test asserted exact
    // round-trips and passed only because the pre-3.4.0 lossy host→guest
    // transport corrupted the comparison literals identically — the
    // mutual-corruption trap.)
    const values = {
      bare: '\ud800',
      cancel: '\ud800\u0000a',
      trailingPair: 'ok\udfff\u0000tail',
      legitReplacement: 'already\ufffdhere',
    } as const;
    const bytes = serializeGuest(`(() => ({
      bare: "\ud800",
      cancel: "\ud800\u0000a",
      trailingPair: "ok\udfff\u0000tail",
      legitReplacement: "already\ufffdhere",
    }))()`);
    // Byte parity with the reference codec on the wire...
    expect(Buffer.from(bytes).toString('base64')).toBe(
      Buffer.from(referenceSerialize(values)).toString('base64')
    );
    // ...and the guest observes exactly what the node engine's consumer
    // would: the reference codec's own round trip of the same values.
    const expected = referenceDeserialize(referenceSerialize(values)) as Record<
      string,
      string
    >;
    const guestUnits = checkInGuest(
      bytes,
      `function (v) {
        var out = {};
        for (var k in v) {
          var units = [];
          for (var i = 0; i < v[k].length; i++) units.push(v[k].charCodeAt(i));
          out[k] = units.join(',');
        }
        return out;
      }`
    ) as Record<string, string>;
    for (const key of Object.keys(values)) {
      const expectedUnits = Array.from(expected[key], (_, i) =>
        expected[key].charCodeAt(i)
      ).join(',');
      expect(guestUnits[key]).toBe(expectedUnits);
    }
    // NULs specifically survive end to end.
    expect(expected.cancel.includes('\u0000')).toBe(true);
  });

  it('matches the reference codec byte-for-byte on lone-surrogate strings', () => {
    for (const value of ['\ud800', '\ud800\u0000a', 'x\udfffy']) {
      const guestBytes = serializeGuest(JSON.stringify(value));
      const referenceBytes = referenceSerialize(value);
      expect(Buffer.from(guestBytes).toString('base64')).toBe(
        Buffer.from(referenceBytes).toString('base64')
      );
    }
  });

  it('lone-surrogate and mixed keys behave IDENTICALLY to the node engine wire', () => {
    // Same parity framing as the values test above: the VM boundary is
    // lossless (quickjs-wasi 3.4.0 enumeration and key lookups preserve
    // NULs and lone surrogates), but the WIRE degrades lone surrogates
    // to U+FFFD in keys exactly as the reference codec does. NUL-only
    // keys survive fully.
    const value = {
      '\ud800key': 'surrogate-key',
      'mix\ud800\u0000ed': 'mixed-key',
      'nul\u0000only': 'nul-key',
      plain: 1,
    };
    const bytes = serializeGuest(`(() => ({
      "\ud800key": "surrogate-key",
      "mix\ud800\u0000ed": "mixed-key",
      "nul\u0000only": "nul-key",
      plain: 1,
    }))()`);
    expect(Buffer.from(bytes).toString('base64')).toBe(
      Buffer.from(referenceSerialize(value)).toString('base64')
    );
    const expected = referenceDeserialize(referenceSerialize(value)) as Record<
      string,
      unknown
    >;
    const guestKeys = checkInGuest(
      bytes,
      `function (v) { return Object.keys(v).map(function (k) {
        var units = [];
        for (var i = 0; i < k.length; i++) units.push(k.charCodeAt(i));
        return units.join(',');
      }).join('|'); }`
    );
    const expectedKeys = Object.keys(expected)
      .map((k) => Array.from(k, (_, i) => k.charCodeAt(i)).join(','))
      .join('|');
    expect(guestKeys).toBe(expectedKeys);
    // The NUL-bearing key survives exactly.
    expect(Object.keys(expected)).toContain('nul\u0000only');
  });

  it('deserializes reference-codec NUL keys into the guest correctly', () => {
    const referenceBytes = referenceSerialize({ 'x y': 'v' });
    expect(
      checkInGuest(referenceBytes, `function (v) { return v["x\u0000y"]; }`)
    ).toBe('v');
  });
});

describe('workflow-specific reducers', () => {
  it('step function proxies round-trip through StepFunction (with closure vars and bound this)', () => {
    // Minimal WORKFLOW_USE_STEP mirroring the runtime bootstrap's proxy shape.
    vm.evalCode(`
      globalThis[Symbol.for("WORKFLOW_USE_STEP")] = function (stepId, closureVarsFn) {
        var fn = function () { return "called:" + stepId; };
        fn.stepId = stepId;
        if (closureVarsFn) fn.__closureVarsFn = closureVarsFn;
        fn.bind = function (thisArg) {
          var partialArgs = Array.prototype.slice.call(arguments, 1);
          var bound = Function.prototype.bind.apply(this, [thisArg].concat(partialArgs));
          bound.stepId = stepId;
          if (closureVarsFn) bound.__closureVarsFn = closureVarsFn;
          bound.__boundThis = thisArg;
          if (partialArgs.length > 0) bound.__boundArgs = partialArgs;
          return bound;
        };
        return fn;
      };
    `).dispose();

    const bytes = serializeGuest(
      `globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//file//fn", function () { return { captured: 7 }; })`
    );
    // Wire parity with the reference codec's StepFunction reducer.
    const hostProxy = Object.assign(() => {}, {
      stepId: 'step//file//fn',
      __closureVarsFn: () => ({ captured: 7 }),
    });
    expect(text(bytes)).toBe(text(referenceSerialize(hostProxy)));

    expect(
      checkInGuest(
        bytes,
        `function (fn) {
          return {
            stepId: fn.stepId,
            captured: fn.__closureVarsFn().captured,
            callable: fn() === "called:step//file//fn",
          };
        }`
      )
    ).toEqual({ stepId: 'step//file//fn', captured: 7, callable: true });
  });

  it('workflow function references reduce to { workflowId }', () => {
    const bytes = serializeGuest(
      `Object.assign(function () {}, { workflowId: "workflow//file//wf" })`
    );
    const hostRef = Object.assign(() => {}, {
      workflowId: 'workflow//file//wf',
    });
    expect(text(bytes)).toBe(text(referenceSerialize(hostRef)));
    expect(checkInGuest(bytes, `function (f) { return f.workflowId; }`)).toBe(
      'workflow//file//wf'
    );
  });

  it('named stream handles round-trip via symbol-stamped properties', () => {
    vm.evalCode(`
      if (typeof globalThis.ReadableStream === "undefined") {
        globalThis.ReadableStream = function () {};
      }
      if (typeof globalThis.WritableStream === "undefined") {
        globalThis.WritableStream = function () {};
      }
    `).dispose();
    // The stream prototypes were not present at serde creation in this
    // test VM, so recreate the serde with them installed.
    serde.dispose();
    serde = createQuickJSSerde(vm);

    const bytes = serializeGuest(
      `(() => {
        const s = Object.create(globalThis.ReadableStream.prototype);
        s[Symbol.for("WORKFLOW_STREAM_NAME")] = "stream_123";
        s[Symbol.for("WORKFLOW_STREAM_TYPE")] = "bytes";
        s[Symbol.for("WORKFLOW_STREAM_FRAMING")] = "framed-v1";
        return s;
      })()`
    );
    expect(
      checkInGuest(
        bytes,
        `function (s) {
          return {
            name: s[Symbol.for("WORKFLOW_STREAM_NAME")],
            type: s[Symbol.for("WORKFLOW_STREAM_TYPE")],
            framing: s[Symbol.for("WORKFLOW_STREAM_FRAMING")],
            proto: Object.getPrototypeOf(s) === globalThis.ReadableStream.prototype,
          };
        }`
      )
    ).toEqual({
      name: 'stream_123',
      type: 'bytes',
      framing: 'framed-v1',
      proto: true,
    });
  });

  it('class instances with WORKFLOW_SERIALIZE round-trip through the registry', () => {
    vm.evalCode(`
      (function () {
        var registry = globalThis[Symbol.for("workflow-class-registry")];
        if (!registry) {
          registry = new Map();
          globalThis[Symbol.for("workflow-class-registry")] = registry;
        }
        function Point(x, y) { this.x = x; this.y = y; }
        Point.classId = "class//test//Point";
        Point[Symbol.for("workflow-serialize")] = function (p) { return [p.x, p.y]; };
        Point[Symbol.for("workflow-deserialize")] = function (data) { return new Point(data[0], data[1]); };
        registry.set("class//test//Point", Point);
        globalThis.__TestPoint = Point;
      })();
    `).dispose();

    const bytes = serializeGuest(`new globalThis.__TestPoint(3, 4)`);
    expect(text(bytes)).toContain('"Instance"');
    expect(text(bytes)).toContain('class//test//Point');
    expect(
      checkInGuest(
        bytes,
        `function (p) {
          return { x: p.x, y: p.y, isPoint: p instanceof globalThis.__TestPoint };
        }`
      )
    ).toEqual({ x: 3, y: 4, isPoint: true });
  });
});

describe('side-effect freedom', () => {
  it('serializing does not execute patched prototype methods', () => {
    vm.evalCode(`
      globalThis.__spyCalls = 0;
      const originalToISOString = Date.prototype.toISOString;
      Date.prototype.toISOString = function () { globalThis.__spyCalls++; return originalToISOString.call(this); };
      const originalGetTime = Date.prototype.getTime;
      Date.prototype.getTime = function () { globalThis.__spyCalls++; return originalGetTime.call(this); };
      const originalForEach = Map.prototype.forEach;
      Map.prototype.forEach = function () { globalThis.__spyCalls++; return originalForEach.apply(this, arguments); };
      Map.prototype[Symbol.iterator] = function () { globalThis.__spyCalls++; throw new Error("iterator should not run"); };
    `).dispose();

    const bytes = serializeGuest(
      `({ when: new Date(1700000000000), entries: new Map([["k", 1]]) })`
    );
    const spyCalls = vm
      .evalCode('globalThis.__spyCalls')
      .consume((h) => h.toNumber());
    expect(spyCalls).toBe(0);
    // Output is still correct — captured intrinsics did the work.
    expect(text(bytes)).toBe(
      text(
        referenceSerialize({
          when: new Date(1700000000000),
          entries: new Map([['k', 1]]),
        })
      )
    );

    // Restore for other tests.
    vm.evalCode(`
      delete Map.prototype[Symbol.iterator];
    `).dispose();
  });

  it('reading an Error stack does not run a patched Error.prototype.stack', () => {
    vm.evalCode(`
      globalThis.__stackSpyCalls = 0;
      globalThis.__originalStackDescriptor =
        Object.getOwnPropertyDescriptor(Error.prototype, 'stack');
      Object.defineProperty(Error.prototype, 'stack', {
        configurable: true,
        get() { globalThis.__stackSpyCalls++; return 'spoofed'; },
        set(v) {},
      });
    `).dispose();
    try {
      const bytes = serializeGuest(
        `(() => { function namedFrame() { return new Error('x'); } return namedFrame(); })()`
      );
      const spyCalls = vm
        .evalCode('globalThis.__stackSpyCalls')
        .consume((h) => h.toNumber());
      expect(spyCalls).toBe(0);
      const stack = checkInGuest(
        bytes,
        `function (e) { return Object.getOwnPropertyDescriptor(e, 'stack').value; }`
      );
      expect(stack).not.toBe('spoofed');
      expect(stack).toContain('namedFrame');
    } finally {
      vm.evalCode(`
        if (globalThis.__originalStackDescriptor) {
          Object.defineProperty(Error.prototype, 'stack', globalThis.__originalStackDescriptor);
        } else {
          delete Error.prototype.stack;
        }
      `).dispose();
    }
  });

  it('reading a DOMException does not run patched name and message getters', () => {
    vm.evalCode(`
      globalThis.__domSpyCalls = 0;
      globalThis.__originalDomDescriptors = {
        name: Object.getOwnPropertyDescriptor(DOMException.prototype, 'name'),
        message: Object.getOwnPropertyDescriptor(DOMException.prototype, 'message'),
      };
      for (const key of ['name', 'message']) {
        Object.defineProperty(DOMException.prototype, key, {
          configurable: true,
          get() { globalThis.__domSpyCalls++; return 'spoofed'; },
        });
      }
    `).dispose();
    let bytes: Uint8Array;
    try {
      bytes = serializeGuest(`new DOMException('gone', 'AbortError')`);
      const spyCalls = vm
        .evalCode('globalThis.__domSpyCalls')
        .consume((h) => h.toNumber());
      expect(spyCalls).toBe(0);
    } finally {
      vm.evalCode(
        `Object.defineProperties(DOMException.prototype, globalThis.__originalDomDescriptors);`
      ).dispose();
    }
    expect(
      checkInGuest(
        bytes,
        `function (e) { return { name: e.name, message: e.message }; }`
      )
    ).toEqual({ name: 'AbortError', message: 'gone' });
  });

  it('a Symbol.toStringTag spoof does not reclassify a plain object', () => {
    // Classification is by engine brand (classId), so an object CLAIMING to
    // be a Date serializes as the plain object it actually is. The
    // unhardened reference codec crashes on this input (devalue's default
    // tagOf trusts Object.prototype.toString and routes it to the Date
    // extractor) — same strictly-better outcome as the node:vm hardened
    // codec.
    expect(() =>
      referenceSerialize({ [Symbol.toStringTag]: 'Date', value: 1 })
    ).toThrow();
    const bytes = serializeGuest(
      `(() => {
        const o = { value: 1 };
        Object.defineProperty(o, Symbol.toStringTag, {
          value: "Date",
          enumerable: false,
        });
        return o;
      })()`
    );
    expect(text(bytes)).toBe(text(referenceSerialize({ value: 1 })));
  });
});

describe('reducer/reviver exhaustiveness vs the shared value-space codec', () => {
  // A reducer/reviver added to codec-devalue-vm's workflow mode but not to
  // the handle-space serde would silently round-trip values of that type
  // as plain objects — this pins the two key sets to each other so the
  // next addition fails loudly here instead.
  it('reducer key sets match exactly (order included — first match wins)', async () => {
    const { getWorkflowModeReducerKeys } = await import(
      '../serialization/codec-devalue-vm.js'
    );
    expect([...serde.reducerKeys]).toEqual(getWorkflowModeReducerKeys());
  });

  it('reviver key sets match exactly', async () => {
    const { getWorkflowModeReviverKeys } = await import(
      '../serialization/codec-devalue-vm.js'
    );
    expect([...serde.reviverKeys].sort()).toEqual(
      getWorkflowModeReviverKeys().sort()
    );
  });
});
