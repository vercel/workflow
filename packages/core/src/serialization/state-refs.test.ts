import { runInNewContext } from 'node:vm';
import { parse } from 'devalue';
import { enableMapSet, produce } from 'immer';
import { describe, expect, it, vi } from 'vitest';
import {
  dehydrateStepArguments,
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
  dehydrateWorkflowReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
  hydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../serialization.js';
import { decodeFormatPrefix } from './format.js';
import { getCommonRevivers } from './reducers/common.js';
import {
  bindStateContext,
  isFrozenState,
  STATE_REF_REDUCER,
  StateContext,
  stateContextForData,
  stateSourceId,
} from './state-refs.js';
import * as workflow from './workflow.js';

type Message = { role: string; content: string };
type Session = { history: Message[]; context: Record<string, unknown> };

const write = (value: unknown, stateContext: StateContext) =>
  workflow.serialize(value, { stateContext });
const read = (bytes: Uint8Array, stateContext: StateContext) =>
  workflow.deserialize(bytes, { stateContext }) as any;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const cold = (...payloads: Uint8Array[]) => {
  const context = new StateContext();
  for (const p of payloads)
    context.ingest(
      decodeFormatPrefix(p).payload as Uint8Array,
      getCommonRevivers(globalThis) as Record<string, (v: unknown) => unknown>
    );
  return context;
};

/** A payload with each state record read as its kind (`full`, `patch` or `ref`). */
const recordKinds = (bytes: Uint8Array) =>
  parse(text(decodeFormatPrefix(bytes).payload as Uint8Array), {
    ...(getCommonRevivers(globalThis) as Record<
      string,
      (v: unknown) => unknown
    >),
    [STATE_REF_REDUCER]: (record: { kind: string }) => record.kind,
  });

/** One session as a replay sees it: step 1 is given plain values and returns produced ones. */
function session() {
  const body = new StateContext();
  const start: Session = { history: [], context: { trace: { t: 0 } } };
  const given = read(write({ session: start }, body), body).session as Session;
  const s1 = produce(given, (draft) => {
    draft.history.push(
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' }
    );
    (draft.context.trace as { t: number }).t = 1;
  });
  const output1 = write({ session: s1 }, new StateContext());
  return { body, output1 };
}

describe('frozen values stored by reference', () => {
  it('stores frozen accessors as plain values rather than stale references', () => {
    let current = 'before';
    const state = Object.freeze({
      get value() {
        return current;
      },
    });
    const context = new StateContext();
    const first = write({ state }, context);
    current = 'after';
    const second = workflow.serialize(
      { state },
      { stateContext: context, stateInput: true }
    );
    expect(text(second)).not.toContain(STATE_REF_REDUCER);
    expect(read(second, cold(first)).state.value).toBe('after');
  });

  it('uses the input capability rather than the process VM default', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session;
    const vm = process.env.WORKFLOW_VM;
    process.env.WORKFLOW_VM = 'quickjs';
    try {
      expect(text(write({ session: v1 }, body))).toContain('"ref"');
      const legacy = body.forStep();
      legacy.writesRecords = false;
      const plain = write({ session: v1 }, legacy);
      expect(text(plain)).not.toContain('StateRefV1');
      expect(read(plain, new StateContext()).session).toStrictEqual(v1);
      expect(read(output1, new StateContext()).session).toStrictEqual(v1);
    } finally {
      if (vm === undefined) delete process.env.WORKFLOW_VM;
      else process.env.WORKFLOW_VM = vm;
    }
  });

  it('stores the first result whole, later inputs as references and outputs as changes', () => {
    const { body, output1 } = session();
    expect(text(output1)).toContain('"full"');
    const v1 = read(output1, body).session;
    expect(Object.isFrozen(v1.history)).toBe(true);

    const input2 = write({ session: v1 }, body);
    expect(text(input2)).toContain('"ref"');
    expect(input2.byteLength).toBeLessThan(300);

    const given = read(input2, body).session;
    expect(given).toBe(v1);
    const s2 = produce(given as Session, (draft) => {
      draft.history.push(
        { role: 'user', content: 'next' },
        { role: 'assistant', content: 'ok' }
      );
    });
    const output2 = write({ session: s2 }, body);
    expect(text(output2)).toContain('"patch"');
    expect(text(output2)).toContain('"append"');
    expect(text(output2)).not.toContain('hello');
    expect(
      read(output2, body).session.history.map((m: Message) => m.content)
    ).toEqual(['hello', 'hi', 'next', 'ok']);
  });

  it('stores a whole-value replacement (such as clearing a history) so replay rebuilds it', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session as Session;
    const cleared = produce(v1.history, () => []);
    const output2 = write({ history: cleared }, body);
    expect(text(output2)).toContain('"full"');
    const replay = new StateContext();
    read(output1, replay);
    expect(read(output2, replay).history).toEqual([]);
    expect(read(output2, cold(output1, output2)).history).toEqual([]);
  });

  it('keeps the holes of a sparse array stored in full', () => {
    const body = new StateContext();
    const values = produce([1] as unknown[], (d) => {
      d[2] = 3;
    });
    const back = read(write({ values }, body), new StateContext())
      .values as unknown[];
    expect(back).toHaveLength(3);
    expect(1 in back).toBe(false);
  });

  it('still stores an append to a top-level array as a patch', () => {
    const body = new StateContext();
    const first = produce([] as Message[], (d) => {
      d.push({ role: 'user', content: 'hello' });
    });
    const v1 = read(write({ history: first }, body), body).history as Message[];
    const grown = produce(v1, (d) => {
      d.push({ role: 'user', content: 'next' });
    });
    const out = text(write({ history: grown }, body));
    expect(out).toContain('"patch"');
    expect(out).toContain('"append"');
  });

  it('keeps step inputs the same size as the history grows', () => {
    const { body, output1 } = session();
    let value = read(output1, body).session;
    const sizes: number[] = [];
    for (let turn = 0; turn < 50; turn++) {
      const input = write({ session: value }, body);
      sizes.push(input.byteLength);
      const next = produce(read(input, body).session as Session, (draft) => {
        draft.history.push({
          role: 'user',
          content: `q${turn} ${'x'.repeat(500)}`,
        });
        draft.history.push({
          role: 'assistant',
          content: `a${turn} ${'y'.repeat(500)}`,
        });
      });
      value = read(write({ session: next }, body), body).session;
    }
    expect(value.history).toHaveLength(102);
    expect(Math.max(...sizes)).toBe(Math.min(...sizes));
  });

  it('rebuilds a referenced input in a new invocation from outputs alone, and encodes its output as a change', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session;
    const input2 = write({ session: v1 }, body);

    const retry = cold(output1);
    const given = read(input2, retry).session;
    expect(given).toStrictEqual(v1);
    const output2 = write(
      {
        session: produce(given as Session, (d) => {
          d.history.push({ role: 'assistant', content: 'cold' });
        }),
      },
      retry
    );
    expect(text(output2)).toContain('"patch"');

    const replayed = read(output2, body).session;
    expect(
      read(write({ session: replayed }, body), cold(output1, output2)).session
    ).toStrictEqual(replayed);
  });

  it('refers to long strings a hook payload already stores, without changing the payload format', () => {
    const { body, output1 } = session();
    const message = 'Weather in Oslo for the next three days, please. '.repeat(
      4
    );
    const hook = write({ message }, new StateContext());
    // A runtime without state-reference support reads the payload as before.
    expect(text(hook)).not.toContain(STATE_REF_REDUCER);
    expect(parse(text(decodeFormatPrefix(hook).payload as any))).toStrictEqual({
      message,
    });
    // Each reader registers the payload under its event's id.
    const source = stateSourceId({
      eventType: 'hook_received',
      eventId: 'evnt_1',
    }) as string;
    body.addSource(source, read(hook, body));

    const v1 = read(output1, body).session;
    const s2 = produce(v1 as Session, (draft) => {
      draft.history.push({ role: 'user', content: message });
    });
    const output2 = write({ session: s2 }, body);
    expect(text(output2)).not.toContain('Weather in Oslo');
    expect(read(output2, body).session.history.at(-1).content).toBe(message);
    const recovered = cold(output1);
    recovered.ingest(
      decodeFormatPrefix(hook).payload as Uint8Array,
      {},
      source
    );
    expect(read(output2, recovered).session.history.at(-1).content).toBe(
      message
    );
  });

  it('resolves hook strings to what was stored even if the revived payload is edited', () => {
    const { output1 } = session();
    const message = 'Weather in Oslo for the next three days, please. '.repeat(
      4
    );
    const hook = write({ message }, new StateContext());
    const replay = new StateContext();
    const revived = read(hook, replay);
    replay.addSource('hook:evnt_2', revived);
    const v1 = read(output1, replay).session;
    const output2 = write(
      {
        session: produce(v1 as Session, (d) => {
          d.history.push({ role: 'user', content: message });
        }),
      },
      replay
    );
    revived.message = 'edited after it arrived';
    expect(read(output2, replay).session.history.at(-1).content).toBe(message);
  });

  it('indexes a source in memory linear in its size, and refers only where that is shorter', () => {
    const { output1 } = session();
    // A long key above many long strings: each string's path holds the key.
    const key = 'k'.repeat(256 * 1024);
    const leaves = Array.from({ length: 4096 }, (_, i) =>
      `${i}`.padEnd(128, '.')
    );
    const short = 'Weather in Oslo for the next three days, please. '.repeat(4);
    const payload = { [key]: leaves, short };
    const replay = new StateContext();
    const started = Date.now();
    replay.addSource('run', payload);
    expect(Date.now() - started).toBeLessThan(2_000);

    const v1 = read(output1, replay).session;
    const s2 = produce(v1 as Session, (d) => {
      d.history.push(
        { role: 'user', content: leaves[7] },
        { role: 'user', content: short }
      );
    });
    const output2 = write({ session: s2 }, replay);
    // The string below the long key is written as it is, not as a reference
    // larger than itself; the other one is a reference.
    expect(output2.byteLength).toBeLessThan(2_000);
    expect(text(output2)).toContain(leaves[7]);
    expect(text(output2)).not.toContain('Weather in Oslo');
    const recovered = cold(output1);
    recovered.addSource('run', payload);
    expect(read(output2, recovered).session).toStrictEqual(s2);
  });

  it('indexes a source that holds one object many times once', () => {
    const long = 'x'.repeat(200);
    let shared: Record<string, unknown> = { long };
    for (let i = 0; i < 60; i++) shared = { a: shared, b: shared };
    const context = new StateContext();
    const started = Date.now();
    context.addSource('run', shared);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  // A reference names the first path its writer found the string at, and
  // earlier writers walked through cycles and repeated objects; their
  // references must still resolve.
  for (const [label, build] of [
    [
      'through a cycle',
      (long: string) => {
        const input: Record<string, unknown> = {};
        input.self = input;
        input.long = long;
        return { input, path: [...Array(63).fill('self'), 'long'] };
      },
    ],
    [
      'through an object first reached past the depth limit',
      (long: string) => {
        const shared = { long };
        let deep: Record<string, unknown> = { shared };
        // `shared` is at depth 64, the limit: its string is just past it.
        for (let i = 0; i < 62; i++) deep = { n: deep };
        return {
          input: { deep, alias: shared },
          path: ['alias', 'long'],
        };
      },
    ],
  ] as const) {
    it(`resolves a source reference ${label}`, () => {
      const { output1 } = session();
      const long = 'Weather in Oslo for the next three days, please. '.repeat(
        20
      );
      const { input, path } = build(long);
      const writer = new StateContext();
      writer.addSource('run', input);
      const v1 = read(output1, writer).session;
      const s2 = produce(v1 as Session, (d) => {
        d.history.push({ role: 'user', content: long });
      });
      const output2 = write({ session: s2 }, writer);
      expect(text(output2)).toContain('StateSrcV1');
      expect(text(output2)).not.toContain('Weather in Oslo');
      expect(text(output2)).toContain(JSON.stringify(path.at(-2)));
      const reader = cold(output1);
      reader.addSource('run', input);
      expect(read(output2, reader).session).toStrictEqual(s2);
    });
  }

  it('resolves references from writers that indexed every string', () => {
    const { output1 } = session();
    const message = 'Weather in Oslo for the next three days, please. '.repeat(
      4
    );
    const payload = { a: [{ b: message }] };
    const writer = new StateContext();
    writer.addSource('run', payload);
    const v1 = read(output1, writer).session;
    const s2 = produce(v1 as Session, (d) => {
      d.history.push({ role: 'user', content: message });
    });
    const output2 = write({ session: s2 }, writer);
    expect(text(output2)).toContain('StateSrcV1');
    const reader = cold(output1);
    reader.addSource('run', payload);
    expect(read(output2, reader).session).toStrictEqual(s2);
    // A path the source does not hold, or one with an index as a key, is missing.
    const other = cold(output1);
    other.addSource('run', { a: { 0: { b: message } } });
    expect(() => read(output2, other)).toThrow(/Missing workflow state source/);
  });

  it('never refers to a version that only a step input carried', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session as Session;
    // A value made where its lineage is visible, but stored only in a step input.
    const local = produce(v1, (d) => {
      d.history.push({ role: 'user', content: 'only in an input' });
    });
    const inputA = workflow.serialize(
      { session: local },
      { stateContext: body, stateInput: true }
    );
    expect(text(inputA)).toContain('"patch"');
    // A later input of the same value is not a reference to step A's input.
    const inputB = workflow.serialize(
      { session: local },
      { stateContext: body, stateInput: true }
    );
    expect(text(inputB)).not.toContain('"ref"');
    // A cold step B rebuilds it from what readers see: outputs only.
    expect(
      workflow.deserialize(inputB, {
        stateContext: cold(output1),
        stateInput: true,
      })
    ).toStrictEqual({ session: local });

    // A step returning its input unchanged writes it whole, not a reference
    // to a version only that input carried.
    const step = new StateContext();
    step.ingest(decodeFormatPrefix(output1).payload as Uint8Array);
    const given = workflow.deserialize(inputA, {
      stateContext: step,
      stateInput: true,
    }) as { session: Session };
    const output = write(given, step);
    expect(text(output)).not.toContain('"ref"');
    expect(read(output, cold(output1))).toStrictEqual({ session: local });
  });

  it('writes and reads a long history in bounded time', () => {
    // Every write checks the whole value is frozen state; that check must stay
    // cheap per message (it once threw per child, which took ~80 s here).
    const writer = new StateContext();
    let history: readonly unknown[] = Object.freeze([]);
    const started = performance.now();
    for (let i = 0; i < 2_000; i++) {
      const next = Object.freeze([
        ...history,
        Object.freeze({ role: 'user', content: `message ${i}` }),
      ]);
      history = read(write({ history: next }, writer), writer).history;
    }
    expect(history).toHaveLength(2_000);
    // ~0.6 s on a laptop; CI runners can be 20 times slower. The bug this
    // guards against took ~80 s.
    expect(performance.now() - started).toBeLessThan(30_000);
  });

  it('rebuilds a long run with several changes per step in bounded time', () => {
    // Each step result makes several changes under one object, as an agent's
    // session does: it appends messages, adds this turn's tool calls, finishes
    // the previous turn's and updates counters. A cold replay applies every
    // change, and each one used to copy the whole session, tool calls included.
    type Turn = {
      session: {
        messages: Message[];
        tools: Record<string, { name: string; done: boolean }>;
        usage: { input: number; output: number };
        turn: number;
      };
    };
    const writer = new StateContext();
    const first = write(
      {
        s: produce(
          {
            session: {
              messages: [],
              tools: {},
              usage: { input: 0, output: 0 },
              turn: 0,
            },
          } as Turn,
          () => {}
        ),
      },
      writer
    );
    let state = read(first, writer).s as Turn;
    const payloads = [first];
    for (let i = 0; i < 300; i++) {
      state = produce(state, (d) => {
        d.session.messages.push(
          { role: 'user', content: `message ${i}` },
          { role: 'assistant', content: `reply ${i}` }
        );
        for (const id of [`${i - 1}a`, `${i - 1}b`])
          if (d.session.tools[id]) d.session.tools[id].done = true;
        d.session.tools[`${i}a`] = { name: 'search', done: false };
        d.session.tools[`${i}b`] = { name: 'fetch', done: false };
        d.session.usage.input += 10;
        d.session.usage.output += 20;
        d.session.turn = i + 1;
      });
      const bytes = write({ s: state }, writer);
      payloads.push(bytes);
      state = read(bytes, writer).s;
    }
    // Mostly changes, with an occasional whole snapshot: the replay has to
    // apply them.
    expect(
      payloads.filter((p) => text(p).includes('"patch"')).length
    ).toBeGreaterThan(290);
    const started = performance.now();
    const rebuilt = read(payloads.at(-1) as Uint8Array, cold(...payloads))
      .s as Turn;
    const elapsed = performance.now() - started;
    if (process.env.STATE_REFS_BENCH === '1')
      process.stderr.write(
        `[state-refs] cold rebuild ${elapsed.toFixed(1)} ms\n`
      );
    expect(rebuilt.session.messages).toHaveLength(600);
    expect(Object.keys(rebuilt.session.tools)).toHaveLength(600);
    expect(
      Object.values(rebuilt.session.tools).filter((t) => t.done)
    ).toHaveLength(598);
    expect(rebuilt.session.usage).toEqual({ input: 3_000, output: 6_000 });
    // ~35 ms on a laptop (~95 ms before each container was copied once);
    // CI runners can be 20 times slower.
    expect(elapsed).toBeLessThan(30_000);
  });

  it('measures a growing value only now and then to apply the snapshot rule', () => {
    const replay = new StateContext();
    let state = read(
      write({ s: produce({ log: [] as string[] }, () => {}) }, replay),
      replay
    ).s as { log: string[] };
    const measured: unknown[] = [];
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((
      value: unknown,
      ...rest: unknown[]
    ) => {
      if (value === state) measured.push(value);
      return (stringify as any)(value, ...rest);
    }) as typeof JSON.stringify);
    try {
      for (let i = 0; i < 300; i++) {
        state = produce(state, (d) => {
          d.log.push('x'.repeat(1024));
        });
        read(write({ s: state }, replay), replay);
      }
    } finally {
      spy.mockRestore();
    }
    // A growing value is not re-measured on every write once its changes
    // pass the threshold.
    expect(measured.length).toBeLessThan(20);
  });

  it('writes a growing value whole each time it doubles', () => {
    const replay = new StateContext();
    let state = produce({ log: [] as { t: string }[] }, () => {});
    const fullAt: number[] = [];
    const outputs: Uint8Array[] = [];
    for (let i = 0; i < 1_000; i++) {
      state = produce(state, (d) => {
        d.log.push({ t: 'x'.repeat(1024) });
      });
      const out = write({ s: state }, replay);
      if (text(out).includes('"full"')) fullAt.push(i);
      outputs.push(out);
      state = read(out, replay).s as typeof state;
    }
    // ~1 MB of appends: whole once the changes pass 64 KiB, then each time
    // the value doubles, so a rebuild applies at most about the value's own
    // size of changes.
    // Measured: whole at writes 0, 61, 122, 236, 456 and 879.
    expect(fullAt.length).toBeGreaterThanOrEqual(4);
    expect(fullAt.length).toBeLessThanOrEqual(7);
    for (let k = 2; k < fullAt.length; k++) {
      const ratio = (fullAt[k]! + 1) / (fullAt[k - 1]! + 1);
      expect(ratio).toBeGreaterThan(1.6);
      expect(ratio).toBeLessThan(2.4);
    }
    // A cold read rebuilds the same value from the log.
    const last = outputs.pop() as Uint8Array;
    expect(read(last, cold(...outputs)).s).toStrictEqual(state);
  });

  it('rebuilds a whole copy on the newest version of its log, so unchanged objects stay shared', () => {
    const replay = new StateContext();
    const reader = new StateContext();
    let state = produce({ log: [] as { t: string }[] }, () => {});
    let previous: typeof state | undefined;
    let shared = 0;
    for (let i = 0; i < 300; i++) {
      state = produce(state, (d) => {
        d.log.push({ t: 'x'.repeat(1024) });
      });
      const out = write({ s: state }, replay);
      state = read(out, replay).s as typeof state;
      const rebuilt = read(out, reader).s as typeof state;
      expect(rebuilt).toStrictEqual(state);
      if (text(out).includes('"full"') && previous !== undefined) {
        expect(rebuilt.log[0]).toBe(previous.log[0]);
        expect(rebuilt.log[previous.log.length - 1]).toBe(
          previous.log[previous.log.length - 1]
        );
        shared++;
      }
      previous = rebuilt;
    }
    expect(shared).toBeGreaterThanOrEqual(2);
  });

  it('keeps objects a payload also holds outside a whole copy as the same objects', () => {
    const replay = new StateContext();
    const reader = new StateContext();
    let state = produce({ log: [] as { t: string }[] }, () => {});
    let previous: typeof state | undefined;
    let fulls = 0;
    for (let i = 0; i < 300; i++) {
      state = produce(state, (d) => {
        d.log.push({ t: 'x'.repeat(1024) });
      });
      const out = write({ s: state, first: state.log[0] }, replay);
      state = read(out, replay).s as typeof state;
      const rebuilt = read(out, reader);
      expect(rebuilt.s).toStrictEqual(state);
      // When `s` is written whole, devalue writes `first` as a reference into it.
      const kinds = recordKinds(out) as { s: string };
      if (kinds.s === 'full' && previous) {
        expect(rebuilt.first).toBe(rebuilt.s.log[0]);
        expect(rebuilt.s.log[1]).toBe(previous.log[1]);
        fulls++;
      }
      previous = rebuilt.s;
    }
    expect(fulls).toBeGreaterThanOrEqual(2);
  });

  it('keeps an object a whole copy holds twice as one object', () => {
    enableMapSet();
    const replay = new StateContext();
    const reader = new StateContext();
    const first = { t: 'first' };
    let state = produce(
      { log: [first], tags: new Map([[first, 'a']]) },
      () => {}
    );
    let fulls = 0;
    for (let i = 0; i < 300; i++) {
      state = produce(state, (d) => {
        d.log.push({ t: 'x'.repeat(1024) });
      });
      const out = write({ s: state }, replay);
      state = read(out, replay).s as typeof state;
      const rebuilt = read(out, reader).s as typeof state;
      const kinds = recordKinds(out) as { s: string };
      if (kinds.s === 'full' && i > 0) {
        expect(rebuilt.tags.get(rebuilt.log[0] as { t: string })).toBe('a');
        fulls++;
      }
    }
    expect(fulls).toBeGreaterThanOrEqual(2);
  });

  it("finds a replay's context for the step inputs it wrote", async () => {
    const replay = new StateContext();
    const vmGlobal = runInNewContext('globalThis');
    bindStateContext(vmGlobal, replay);
    const state = produce({ log: [{ t: 'a' }] }, () => {});
    const input = await dehydrateStepArguments(
      { args: [state] },
      'wrun_test',
      undefined,
      vmGlobal
    );
    expect(stateContextForData(input)).toBe(replay);
  });

  it('writes a value whole after 1000 small changes', () => {
    const replay = new StateContext();
    // `meta` is shared between versions, which links each to the previous.
    let state = produce({ n: 0, meta: { kind: 'counter' } }, () => {});
    let fulls = 0;
    for (let i = 0; i < 2_500; i++) {
      state = produce(state, (d) => {
        d.n++;
      });
      const out = write({ s: state }, replay);
      if (text(out).includes('"full"')) fulls++;
      state = read(out, replay).s as typeof state;
    }
    // The first write, then one every 1000 changes.
    expect(fulls).toBe(3);
  });

  it('needs recovery only for records a fresh context lacks', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session;
    const whole = write({ session: v1 }, new StateContext());
    expect(text(whole)).toContain(STATE_REF_REDUCER);
    expect(
      new StateContext().needsRecovery(
        decodeFormatPrefix(whole).payload as Uint8Array
      )
    ).toBe(false);
    const ref = write({ session: v1 }, body);
    expect(
      new StateContext().needsRecovery(
        decodeFormatPrefix(ref).payload as Uint8Array
      )
    ).toBe(true);
  });

  it('needs recovery when another failure comes before a missing record', () => {
    // A whole value holding a type the scratch read can't revive, then a
    // reference this context lacks.
    const payload = new TextEncoder().encode(
      JSON.stringify([
        { a: 1, b: 7 },
        ['StateRefV1', 2],
        { kind: 3, logId: 4, version: 5, value: 6 },
        'full',
        'l',
        'v1',
        ['Mystery', 3],
        ['StateRefV1', 8],
        { kind: 9, logId: 4, version: 10 },
        'ref',
        'v2',
      ])
    );
    expect(new StateContext().needsRecovery(payload)).toBe(true);
  });

  it("never builds a step's output on a sibling step's uncommitted output", () => {
    // Inline steps share the replay's context; each writes through its own layer.
    const shared = new StateContext();
    const out0 = write(
      { s: produce({ history: [{ c: 0 }] }, () => {}) },
      shared
    );
    const chat = read(out0, shared).s as { history: { c: unknown }[] };
    const writeStep = (c: string) =>
      write(
        {
          s: produce(chat, (d) => {
            d.history.push({ c });
          }),
        },
        shared.forStep()
      );
    // Two steps run side by side on the same input; B serializes first.
    const outB = writeStep('B');
    const outA = writeStep('A');
    // Each builds on the committed input, so any commit order reads back,
    // including one where B's commit never lands.
    for (const log of [
      [out0, outB, outA],
      [out0, outA, outB],
      [out0, outA],
    ]) {
      const reader = cold(...log.slice(0, -1));
      const last = read(log.at(-1) as Uint8Array, reader).s;
      expect(last.history.map((m: { c: unknown }) => m.c)).toEqual([
        0,
        log.at(-1) === outA ? 'A' : 'B',
      ]);
    }
    // Once replay reads B's committed output, a later step builds on it.
    const b = read(outB, shared).s as typeof chat;
    const later = shared.forStep();
    const outC = write(
      {
        s: produce(b, (d) => {
          d.history.push({ c: 'C' });
        }),
      },
      later
    );
    expect(text(outC)).toContain('"patch"');
    expect(read(outC, cold(out0, outB)).s.history).toHaveLength(3);
  });

  it('keeps parallel steps apart through step hydration', async () => {
    const shared = new StateContext();
    const vm = Object.create(globalThis);
    bindStateContext(vm, shared);
    const out0 = write(
      { s: produce({ history: [{ c: 0 }] }, () => {}) },
      shared
    );
    const chat = read(out0, shared).s as { history: { c: unknown }[] };
    const input = await dehydrateStepArguments(
      { args: [chat], closureVars: undefined, thisVal: undefined },
      'wrun_1',
      undefined,
      vm
    );
    // Both steps hydrate against the shared context, as inline steps do.
    const runStep = async (c: string) => {
      const hydrated = await hydrateStepArguments(
        input,
        'wrun_1',
        undefined,
        [],
        globalThis,
        {},
        undefined,
        undefined,
        undefined,
        shared
      );
      return async () =>
        (await dehydrateStepReturnValue(
          produce(hydrated.args[0] as typeof chat, (d) => {
            d.history.push({ c });
          }),
          'wrun_1',
          undefined,
          [],
          globalThis,
          false,
          false,
          false,
          undefined,
          [],
          false,
          stateContextForData(hydrated)
        )) as Uint8Array;
    };
    const [finishB, finishA] = await Promise.all([runStep('B'), runStep('A')]);
    const outB = await finishB();
    const outA = await finishA();
    // A's output builds on the input both read, not on B's.
    expect(read(outA, cold(out0)).history).toEqual([{ c: 0 }, { c: 'A' }]);
    expect(read(outB, cold(out0)).history).toEqual([{ c: 0 }, { c: 'B' }]);
  });

  it('stores a value whole when a Map or Set in it holds a class instance', () => {
    class Point {
      constructor(public x: number) {}
    }
    const freeze = <T extends object>(o: T): T => Object.freeze(o);
    const withClass = freeze({ m: new Map([['p', new Point(1)]]) });
    const inSet = freeze({ s: new Set([new Point(1)]) });
    const nested = freeze({
      m: new Map([['inner', new Map([['p', new Point(1)]])]]),
    });
    for (const value of [withClass, inSet, nested])
      expect(isFrozenState(value)).toBe(false);
    // Frozen plain data, dates and primitives inside are still tracked.
    const plain = freeze({
      m: new Map<unknown, unknown>([
        ['a', freeze({ n: 1 })],
        [1, new Date(0)],
      ]),
      s: new Set(['x', freeze([1, 2])]),
    });
    expect(isFrozenState(plain)).toBe(true);
  });

  it('refuses a placeholder inside a Map during cold recovery', () => {
    // A whole value whose Map holds a type recovery can't revive.
    const payload = new TextEncoder().encode(
      JSON.stringify([
        { s: 1 },
        ['StateRefV1', 2],
        { kind: 3, logId: 4, version: 5, value: 6 },
        'full',
        'l',
        'v1',
        { m: 7 },
        ['Map', 8],
        [9],
        [10, 11],
        'p',
        ['Mystery', 12],
        1,
      ])
    );
    expect(() => new StateContext().ingest(payload)).toThrow(
      /cannot be recovered without running workflow code/
    );
  });

  it('checks state that holds one Map many times once', () => {
    let shared: Map<string, unknown> = new Map([['leaf', 1]]);
    for (let i = 0; i < 40; i++)
      shared = new Map<string, unknown>([
        ['a', shared],
        ['b', shared],
      ]);
    const value = Object.freeze({ m: shared });
    const started = Date.now();
    expect(isFrozenState(value)).toBe(true);
    const output = write({ value }, new StateContext());
    expect(text(output)).toContain('"full"');
    // Cold recovery checks the value for placeholders, as does inspection.
    cold(output);
    const inspecting = new StateContext();
    inspecting.allowPlaceholders = true;
    inspecting.placeholderFor({ kind: 'patch', version: 'v0' });
    inspecting.ingest(
      decodeFormatPrefix(output).payload as Uint8Array,
      getCommonRevivers(globalThis) as Record<string, (v: unknown) => unknown>
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('serializes a large frozen array', () => {
    const big = Object.freeze(Array.from({ length: 200_000 }, (_, i) => i));
    const context = new StateContext();
    const out = write({ a: big }, context);
    expect(read(out, cold()).a).toHaveLength(200_000);
    // And its next version, which walks the shared elements.
    const next = Object.freeze([...big, 200_000]);
    expect(read(write({ a: next }, context), cold(out)).a).toHaveLength(
      200_001
    );
  });

  it("writes no records for a step whose run can't read them", async () => {
    const frozen = produce({ list: [] as number[] }, (d) => {
      d.list.push(1);
    });
    const outputOf = async (global: Record<string, any>) => {
      const input = await dehydrateStepArguments(
        { args: [frozen], closureVars: undefined, thisVal: undefined },
        'wrun_1',
        undefined,
        global
      );
      const hydrated = await hydrateStepArguments(input, 'wrun_1', undefined);
      const out = await dehydrateStepReturnValue(
        produce(hydrated.args[0] as { list: number[] }, (d) => {
          d.list.push(2);
        }),
        'wrun_1',
        undefined,
        [],
        globalThis,
        false,
        false,
        false,
        undefined,
        [],
        false,
        stateContextForData(hydrated)
      );
      return text(out as Uint8Array);
    };
    // A Node VM workflow (a state context bound to its global) marks the input.
    const vm = Object.create(globalThis);
    bindStateContext(vm, new StateContext());
    expect(await outputOf(vm)).toContain('StateRefV1');
    // A QuickJS workflow doesn't, so the step writes plain values.
    expect(await outputOf(Object.create(globalThis))).not.toContain(
      'StateRefV1'
    );
  });

  it('writes run arguments and return values whole so they read without the run log', async () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session;
    const global = globalThis as Record<string, any>;
    bindStateContext(global, body);
    try {
      const returned = await dehydrateWorkflowReturnValue(
        { session: v1 },
        'wrun_1',
        undefined,
        global
      );
      // Plain values, readable by any client, with or without this support.
      expect(text(returned as Uint8Array)).not.toContain('StateRefV1');
      expect(
        (await hydrateWorkflowReturnValue(returned, 'wrun_1', undefined))
          .session
      ).toStrictEqual(v1);
      const args = await dehydrateWorkflowArguments(
        [v1],
        'wrun_2',
        undefined,
        [],
        global
      );
      expect(text(args as Uint8Array)).not.toContain('StateRefV1');
      expect(
        (await hydrateWorkflowArguments(args, 'wrun_2', undefined))[0]
      ).toStrictEqual(v1);
    } finally {
      bindStateContext(global, new StateContext());
    }
  });

  it('tracks only deeply frozen plain data', () => {
    const body = new StateContext();
    // Not frozen, or frozen only at the top: stored as before.
    expect(text(write({ s: { list: [1] } }, body))).not.toContain('StateRefV1');
    expect(
      text(write({ s: Object.freeze({ list: [1] }) }, body))
    ).not.toContain('StateRefV1');
    // Frozen, but holding a class instance: stored as before, so a cold step
    // never needs workflow code to rebuild it.
    class Point {
      constructor(readonly x: number) {}
    }
    const withClass = Object.freeze({ at: Object.freeze(new Point(1)) });
    expect(isFrozenState(withClass)).toBe(false);
    // Deeply frozen, with dates and maps trusted inside it: tracked.
    const tracked = produce({ at: new Date(0), tags: [] as string[] }, (d) => {
      d.tags.push('a');
    });
    expect(text(write({ s: tracked }, body))).toContain('"full"');
  });

  it('tracks frozen state whose dates, maps and sets come from the workflow VM', () => {
    // The workflow VM revives values with its own built-ins.
    const fromVm = runInNewContext(
      'Object.freeze({ at: new Date(0), tags: new Set(["a"]), byId: new Map(), bytes: new Uint8Array(2), list: Object.freeze([1]) })'
    );
    expect(isFrozenState(fromVm)).toBe(true);
  });

  it('refers to a known version for a frozen copy holding the same data', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session as Session;
    // Rebuilt copies, but one part kept: that part identifies the version.
    const copy = produce(v1, () => ({
      history: structuredClone(v1.history) as Message[],
      context: v1.context,
    }));
    expect(copy).not.toBe(v1);
    expect(text(write({ session: copy }, body))).toContain('"ref"');
  });

  it('returns stored state frozen, so changing it in place throws', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session as Session;
    expect(() => {
      (v1.history as Message[]).push({ role: 'user', content: 'x' });
    }).toThrow(TypeError);
  });

  it('writes hook payloads and other payloads outside the log as plain values', () => {
    const frozen = produce({ list: [1] }, (d) => {
      d.list.push(2);
    });
    // No context bound to this global: the payload isn't part of a run's log.
    const unbound = Object.create(globalThis);
    expect(
      text(workflow.serialize({ frozen }, { global: unbound }))
    ).not.toContain('StateRefV1');
    expect(
      text(
        workflow.serialize(
          { frozen },
          { stateContext: StateContext.standalone() }
        )
      )
    ).not.toContain('StateRefV1');
  });

  it('tracks an object in a later payload even if an earlier one held it inside a record', () => {
    const body = new StateContext();
    const inner = produce({ items: [] as number[] }, (d) => {
      d.items.push(1);
    });
    const outer = produce({ inner, n: 0 }, (d) => {
      d.n = 1;
    });
    write({ outer }, body);
    // `inner` was written inside `outer`'s record; on its own it is tracked.
    expect(text(write({ inner }, body))).toContain('StateRefV1');
  });

  it('writes a known version held inside a new value as its own reference', () => {
    const body = new StateContext();
    const inner = read(
      write(
        {
          s: produce({ n: 0 }, (d) => {
            d.n = 1;
          }),
        },
        body
      ),
      body
    ).s as { n: number };
    const outer = produce({ inner, label: 'a' }, (d) => {
      d.label = 'b';
    });
    const out = text(write({ outer }, body));
    // The new value is stored whole, holding a reference to the known one.
    expect(out).toContain('"full"');
    expect(out).toContain('"ref"');
    expect(out).not.toContain('"patch"');
  });

  it('stores a change from the step input for state made only of strings and numbers', () => {
    const replay = new StateContext();
    const first = write(
      {
        s: produce({ blob: '', log: [] as string[] }, (d) => {
          d.blob = 'a';
        }),
      },
      replay
    );
    const v1 = read(first, replay).s;
    // The step reads it as its input, then returns a value sharing no objects.
    const input = workflow.serialize(
      { s: v1 },
      { stateContext: replay, stateInput: true }
    );
    const given = workflow.deserialize(input, {
      stateContext: replay,
      stateInput: true,
    }) as { s: { blob: string; log: string[] } };
    const out = write(
      {
        s: produce(given.s, (d) => {
          d.blob = 'b';
          d.log.push('w1');
        }),
      },
      replay
    );
    expect(text(out)).toContain('"patch"');
    expect(read(out, cold(first)).s).toEqual({
      blob: 'b',
      log: ['w1'],
    });
  });

  it('stores a value whole when none of its objects are shared with a known version', () => {
    const body = new StateContext();
    const v1 = read(
      write(
        {
          s: produce({ n: 0 }, (d) => {
            d.n = 1;
          }),
        },
        body
      ),
      body
    ).s;
    const out = write(
      {
        s: produce(v1 as { n: number }, (d) => {
          d.n = 2;
        }),
      },
      body
    );
    expect(text(out)).toContain('"full"');
    expect(read(out, new StateContext()).s).toEqual({ n: 2 });
  });

  it('stores a value whole again once its overwrites outgrow it', () => {
    const body = new StateContext();
    let value = read(
      write(
        {
          // `meta` stays the same object, so each new value is found to
          // come from the previous one.
          s: produce({ blob: '', meta: { id: 1 } }, (d) => {
            d.blob = 'x'.repeat(20_000);
          }),
        },
        body
      ),
      body
    ).s;
    const kinds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const out = write(
        {
          s: produce(value as { blob: string; meta: { id: number } }, (d) => {
            d.blob = String(i).repeat(20_000);
          }),
        },
        body
      );
      kinds.push(text(out).includes('"full"') ? 'full' : 'patch');
      value = read(out, body).s;
    }
    expect(kinds[0]).toBe('patch');
    expect(kinds).toContain('full');
    // Changes count from the whole copy again, as a replay of this log would count them.
    expect(kinds[kinds.indexOf('full') + 1]).toBe('patch');
    expect(kinds.filter((kind) => kind === 'full').length).toBeLessThan(4);
  });

  it('writes a value whole where its base is unknown, and fails on a missing version', () => {
    const { body, output1 } = session();
    const v1 = read(output1, body).session;
    const elsewhere = write({ session: v1 }, new StateContext());
    expect(text(elsewhere)).toContain('"full"');
    expect(read(elsewhere, new StateContext()).session).toStrictEqual(v1);
    expect(() =>
      read(write({ session: v1 }, body), new StateContext())
    ).toThrow(/Missing workflow state version/);
  });

  it('recovers null-prototype dictionaries cold, as eve stores them', () => {
    const body = new StateContext();
    const entries = Object.assign(Object.create(null), {
      'turn:1': { kind: 'turn' },
    });
    const first = write(
      { s: produce({ context: { entries } }, () => {}) },
      body
    );
    const v1 = read(first, body).s;
    const second = write(
      {
        s: produce(
          v1 as { context: { entries: Record<string, unknown> } },
          (d) => {
            d.context.entries['turn:2'] = { kind: 'turn' };
          }
        ),
      },
      body
    );
    const input = write({ s: read(second, body).s }, body);
    const retried = read(input, cold(first, second)).s;
    expect(Object.getPrototypeOf(retried.context.entries)).toBe(null);
    expect(Object.keys(retried.context.entries)).toEqual(['turn:1', 'turn:2']);
  });

  it('recovers dates and bytes, and refuses values only workflow code could rebuild', () => {
    const body = new StateContext();
    const v0 = read(
      write({ s: produce({ items: [] as unknown[] }, () => {}) }, body),
      body
    ).s;
    const first = write(
      {
        s: produce(v0 as { items: unknown[] }, (d) => {
          d.items.push(1);
        }),
      },
      body
    );
    const v1 = read(first, body).s;
    const at = new Date('2026-11-03T00:00:00Z');
    const second = write(
      {
        s: produce(v1 as { items: unknown[] }, (d) => {
          // Float16Array is encoded by devalue itself, not by Workflow's reducers.
          d.items.push(at, new Uint8Array([1, 2]), new Float16Array([1.5]));
        }),
      },
      body
    );
    const recovered = read(
      write({ s: read(second, body).s }, body),
      cold(first, second)
    ).s;
    expect(recovered.items[1]).toEqual(at);
    expect(recovered.items[2]).toEqual(new Uint8Array([1, 2]));
    expect(recovered.items[3]).toEqual(new Float16Array([1.5]));

    const unknown = new TextEncoder().encode(
      JSON.stringify([
        ['StateRefV1', 1],
        { kind: 2, logId: 3, version: 4, value: 5 },
        'full',
        'l',
        'v',
        ['Somewhere', 6],
        0,
      ])
    );
    expect(() => new StateContext().ingest(unknown)).toThrow(
      /cannot be recovered/
    );

    // Only a change's new data is checked, so it must be rejected there too.
    const context = new StateContext();
    const encode = (records: unknown[]) =>
      new TextEncoder().encode(JSON.stringify(records));
    context.ingest(
      encode([
        ['StateRefV1', 1],
        { kind: 2, logId: 3, version: 4, value: 5 },
        'full',
        'l',
        'v0',
        { items: 6 },
        [],
      ])
    );
    const patch = encode([
      ['StateRefV1', 1],
      { kind: 2, logId: 3, base: 4, version: 5, ops: 6 },
      'patch',
      'l',
      'v0',
      'v1',
      [7],
      { op: 8, path: 9, items: 10 },
      'append',
      [11],
      [12],
      'items',
      ['Somewhere', 13],
      0,
    ]);
    expect(() => context.ingest(patch)).toThrow(/cannot be recovered/);
  });

  it('skips enumerating byte views when checking revived frozen state', async () => {
    const writer = new StateContext();
    const initial = Object.freeze({
      u8: new Uint8Array([1, 2, 3, 4]),
      i32: new Int32Array([-1, 42]),
      f16: new Float16Array([1.5, 2.5]),
      f64: new Float64Array([3.25]),
      big: new BigInt64Array([10n, -20n]),
      view: new DataView(new Uint8Array([9, 8, 7, 6]).buffer),
      buf: new Uint8Array([4, 5, 6]).buffer,
      nested: Object.freeze([
        Object.freeze({ bytes: new Uint8Array([11, 12]) }),
      ]),
    });
    const full = await dehydrateStepReturnValue(
      initial,
      'wrun_1',
      undefined,
      [],
      globalThis,
      false,
      false,
      false,
      undefined,
      [],
      false,
      writer
    );
    expect(text(full as Uint8Array)).toContain('"full"');

    const fullWire = write({ s: initial }, new StateContext());
    const patchWriter = new StateContext();
    const v1 = read(fullWire, patchWriter).s as typeof initial;
    const next = Object.freeze({
      ...v1,
      added: new Uint8Array([21, 22, 23]),
    });
    const patchWire = write({ s: next }, patchWriter);
    expect(text(patchWire)).toContain('"patch"');

    const keys = Object.keys;
    const walkedViews: string[] = [];
    const spy = vi
      .spyOn(Object, 'keys')
      .mockImplementation((target: object) => {
        if (ArrayBuffer.isView(target)) {
          walkedViews.push(Object.prototype.toString.call(target));
        }
        return keys(target);
      });
    try {
      // Replay hydration into a workflow VM global (cross-realm byte views).
      const vmGlobal = runInNewContext('globalThis');
      bindStateContext(vmGlobal, new StateContext());
      const hydrated = (await hydrateStepReturnValue(
        full,
        'wrun_1',
        undefined,
        vmGlobal
      )) as typeof initial;
      expect(hydrated.u8 instanceof Uint8Array).toBe(false);
      expect(ArrayBuffer.isView(hydrated.u8)).toBe(true);
      expect(Array.from(hydrated.u8)).toEqual([1, 2, 3, 4]);
      expect(Array.from(hydrated.i32)).toEqual([-1, 42]);
      expect(Array.from(hydrated.f16)).toEqual([1.5, 2.5]);
      expect(Array.from(hydrated.f64)).toEqual([3.25]);
      expect(Array.from(hydrated.big)).toEqual([10n, -20n]);
      expect(hydrated.view.getUint8(0)).toBe(9);
      expect(hydrated.view.byteLength).toBe(4);
      expect(Array.from(new Uint8Array(hydrated.buf))).toEqual([4, 5, 6]);
      expect(Array.from(hydrated.nested[0].bytes)).toEqual([11, 12]);

      // Cold recovery of both full and patch records carrying byte views.
      const recovered = read(patchWire, cold(fullWire)).s as typeof next;
      expect(Array.from(recovered.added)).toEqual([21, 22, 23]);
      expect(Array.from(recovered.u8)).toEqual([1, 2, 3, 4]);
    } finally {
      spy.mockRestore();
    }

    expect(walkedViews).toEqual([]);
  });

  it('still rejects unrecoverable values and untracked types alongside typed arrays', () => {
    const withFunction = Object.freeze({
      bytes: new Uint8Array([1, 2]),
      fn: () => 1,
    });
    const withSymbol = Object.freeze({
      bytes: new Uint8Array([1, 2]),
      sym: Symbol('x'),
    });
    const withNestedFunction = Object.freeze({
      bytes: new Uint8Array([1, 2]),
      items: Object.freeze([Object.freeze({ fn: () => 2 })]),
    });
    expect(isFrozenState(withFunction)).toBe(false);
    expect(isFrozenState(withSymbol)).toBe(false);
    expect(isFrozenState(withNestedFunction)).toBe(false);

    const encode = (records: unknown[]) =>
      new TextEncoder().encode(JSON.stringify(records));

    // A full record holding a typed array and an unknown custom type in a nested array object still fails.
    const fullWithUnknown = encode([
      ['StateRefV1', 1],
      { kind: 2, logId: 3, version: 4, value: 5 },
      'full',
      'l',
      'v1',
      { bytes: 6, nested: 8 },
      ['Uint8Array', 7],
      'AQID',
      [9],
      { bad: 10 },
      ['Mystery', 11],
      0,
    ]);
    expect(() => new StateContext().ingest(fullWithUnknown)).toThrow(
      /cannot be recovered without running workflow code/
    );

    // A Map holding a typed array and an unknown custom type still fails recovery.
    const mapWithUnknown = encode([
      ['StateRefV1', 1],
      { kind: 2, logId: 3, version: 4, value: 5 },
      'full',
      'l',
      'v2',
      { entries: 6 },
      ['Map', 7],
      [8, 11],
      [9, 10],
      'ok',
      ['Uint8Array', 14],
      [12, 13],
      'bad',
      ['Mystery', 15],
      'AQID',
      0,
    ]);
    expect(() => new StateContext().ingest(mapWithUnknown)).toThrow(
      /cannot be recovered without running workflow code/
    );

    // A Set holding a typed array and an unknown custom type still fails recovery.
    const setWithUnknown = encode([
      ['StateRefV1', 1],
      { kind: 2, logId: 3, version: 4, value: 5 },
      'full',
      'l',
      'v3',
      { items: 6 },
      ['Set', 7],
      [8, 10],
      ['Uint8Array', 9],
      'AQID',
      ['Mystery', 11],
      0,
    ]);
    expect(() => new StateContext().ingest(setWithUnknown)).toThrow(
      /cannot be recovered without running workflow code/
    );

    // A patch record carrying a typed array alongside an unknown custom type still fails recovery.
    const context = new StateContext();
    context.ingest(
      encode([
        ['StateRefV1', 1],
        { kind: 2, logId: 3, version: 4, value: 5 },
        'full',
        'l',
        'v0',
        { bytes: 6 },
        ['Uint8Array', 7],
        'AQID',
      ])
    );
    const patchWithUnknown = encode([
      ['StateRefV1', 1],
      { kind: 2, logId: 3, base: 4, version: 5, ops: 6 },
      'patch',
      'l',
      'v0',
      'v1',
      [7, 12],
      { op: 8, path: 9, value: 10 },
      'set',
      [11],
      ['Uint8Array', 16],
      'bytes',
      { op: 8, path: 13, value: 14 },
      [15],
      ['Mystery', 17],
      'extra',
      'BAUG',
      0,
    ]);
    expect(() => context.ingest(patchWithUnknown)).toThrow(
      /cannot be recovered without running workflow code/
    );
  });
});
