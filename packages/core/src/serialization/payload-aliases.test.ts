import { stringify, unflatten } from 'devalue';
import { describe, expect, it } from 'vitest';
import { PayloadAliases } from './payload-aliases.js';
import { STATE_REF_REDUCER } from './state-refs.js';

class WholeRecord {
  constructor(readonly value: unknown) {}
}

/** A payload holding whole records, flattened and read back as devalue does. */
function flatten(payload: unknown) {
  const flat = JSON.parse(
    stringify(payload, {
      [STATE_REF_REDUCER]: (v: unknown) =>
        v instanceof WholeRecord && {
          kind: 'full',
          logId: 'log',
          version: 'v1',
          value: v.value,
        },
    })
  ) as unknown[];
  const read = unflatten(flat, {
    [STATE_REF_REDUCER]: (record: { value: unknown }) => record.value,
  }) as Record<string, any>;
  return { aliases: new PayloadAliases(flat, STATE_REF_REDUCER), read };
}

describe('PayloadAliases', () => {
  it('pins an object the payload also holds outside the record, and the objects containing it', () => {
    const state = { log: [{ t: 'a' }, { t: 'b' }] };
    const { aliases, read } = flatten({
      s: new WholeRecord(state),
      first: state.log[0],
    });
    const pins = aliases.pinned('log', 'v1', read.s);
    expect(pins?.has(read.s.log[0])).toBe(true);
    expect(pins?.has(read.s.log)).toBe(true);
    expect(pins?.has(read.s)).toBe(true);
    expect(pins?.has(read.s.log[1])).toBe(false);
  });

  it('pins nothing for a string a Map in the record repeats', () => {
    // devalue writes each repeated string once: the Map's value and the
    // record's `kind` share a node.
    const state = { log: [{ t: 'a' }], tags: new Map([['k', 'full']]) };
    const { aliases, read } = flatten({ s: new WholeRecord(state) });
    const pins = aliases.pinned('log', 'v1', read.s);
    expect(pins?.has(read.s.tags)).toBe(false);
    expect(pins?.has(read.s)).toBe(false);
  });
});
