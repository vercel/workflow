import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { stringify } from 'devalue';
import { beforeAll, describe, expect, it } from 'vitest';
import { hydrateData } from '../serialization-format.js';
import { applyStateOps } from '../state.js';
import { devalueCodec } from './codec-devalue.js';
import { payloadParseOptions, prepareIndexKey } from './index-keys.js';

const OBJECTS = 2_000;
const LARGEST_INDEX_KEY = String(2 ** 32 - 2);

/** The same JSON size either way; only the first character of a key differs. */
const withKeys = (first: string, second: string) =>
  Array.from({ length: OBJECTS }, () => ({ [first]: 0, [second]: 0 }));
const named = () => withKeys('a99', 'b539');
const indexed = () => withKeys('999', '2539');

const encode = (value: unknown) => new TextEncoder().encode(stringify(value));

let gc: () => void;
beforeAll(() => {
  setFlagsFromString('--expose-gc');
  gc = runInNewContext('gc') as () => void;
});

/** Heap still held by what `read` returns. */
function retainedBytes(read: () => unknown): number {
  gc();
  const before = process.memoryUsage().heapUsed;
  const value = read();
  gc();
  const held = process.memoryUsage().heapUsed - before;
  // Keeps `value` reachable until after the measurement.
  expect(value).toBeDefined();
  return held;
}

describe('memory of decoded objects with integer-like keys', () => {
  const readers: [string, (value: unknown) => () => unknown][] = [
    [
      'codec payloads',
      (value) => {
        const data = encode(value);
        return () => devalueCodec.deserialize(data, 'workflow');
      },
    ],
    [
      'legacy payloads',
      (value) => {
        const flat = JSON.parse(stringify(value));
        return () => devalueCodec.deserializeLegacy?.(flat, 'workflow');
      },
    ],
    [
      'observability payloads',
      (value) => {
        const flat = JSON.parse(stringify(value));
        return () => hydrateData(flat, {});
      },
    ],
    [
      'objects without a prototype',
      (value) => {
        const data = encode(
          (value as object[]).map((object) =>
            Object.assign(Object.create(null), object)
          )
        );
        return () => devalueCodec.deserialize(data, 'workflow');
      },
    ],
    [
      'patched state',
      (value) => {
        const ops = (value as object[]).map((_, index) => ({
          op: 'set' as const,
          path: [index, 'changed'],
          value: 1,
        }));
        return () => applyStateOps(value, ops);
      },
    ],
  ];

  it.each(readers)('stays near that of named keys: %s', (_name, reader) => {
    const baseline = retainedBytes(reader(named()));
    const actual = retainedBytes(reader(indexed()));
    // Array storage would hold at least one slot per index up to the largest
    // key, in every object.
    const arrayStorage = OBJECTS * 2539 * 4;
    expect(actual - baseline).toBeLessThan(arrayStorage / 10);
  });
});

describe('decoded objects with integer-like keys', () => {
  const roundTrip = (value: unknown) =>
    devalueCodec.deserialize(
      devalueCodec.serialize(value, 'workflow'),
      'workflow'
    );

  it.each([
    { 999: 'a', 2539: 'b' },
    { 2: 'two', 1: 'one', name: 'x', 0: 'zero' },
    { [LARGEST_INDEX_KEY]: 'largest', 5: 'five' },
    { 4294967295: 'not an index', '007': 'padded', '1.5': 'decimal', '-1': 0 },
    { '': 'empty', 1: [{ 7: new Map([[1, { 9: undefined }]]) }] },
  ])('keep their keys, values and order: %j', (value) => {
    const decoded = roundTrip(value) as object;
    expect(decoded).toEqual(value);
    expect(Object.entries(decoded)).toEqual(Object.entries(value));
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(value));
  });

  it('keep the largest index key when another index follows it', () => {
    // Keys of a null-prototype object are decoded in payload order, so the
    // largest index can come first.
    const flat = [['null', LARGEST_INDEX_KEY, 1, '5', 2], 'largest', 'five'];
    const decoded = devalueCodec.deserializeLegacy?.(flat, 'workflow');
    expect({ ...(decoded as object) }).toEqual({
      [LARGEST_INDEX_KEY]: 'largest',
      5: 'five',
    });
  });

  it('leaves arrays to devalue', () => {
    const array: unknown[] = [];
    payloadParseOptions.operations.set(array, 0, 'x');
    expect(array).toEqual(['x']);
    const sparse = [1];
    sparse[2] = 3;
    const decoded = roundTrip(sparse) as unknown[];
    expect(decoded).toHaveLength(sparse.length);
    expect(Object.keys(decoded)).toEqual(Object.keys(sparse));
  });

  it('adds nothing to the object by itself', () => {
    const object = {};
    prepareIndexKey(object, '12');
    expect(Reflect.ownKeys(object)).toEqual([]);
  });
});
