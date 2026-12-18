// Hand-written companions for the reverse join and sequential timer, using the
// start/states/suspended subset of #6177. Only integers cross these cuts.
// No access to the implementation of V8 promises or node:vm contexts.
import { createHash } from 'node:crypto';
import { createContext, Script } from 'node:vm';
import { deliver } from './bridge.mjs';
import { nodeGuest } from './guest.mjs';
import { transfer } from './handles.mjs';

function install() {
  let clock;
  const reverseJoin = {
    start: () => ({}),
    stepIds: { lookup: 'lookup', save: 'save' },
    states: [
      {
        run: () => ({
          kind: 'suspended',
          pc: 1,
          locals: {},
          step: 'Promise.all',
          parallel: 'all',
          args: [
            { step: 'lookup', args: [1] },
            { step: 'lookup', args: [2] },
          ],
        }),
      },
      {
        run(_, { value: [a, b] }) {
          return {
            kind: 'suspended',
            pc: 2,
            locals: { a, b },
            step: '@workflow/sleep',
            args: [1000],
          };
        },
      },
      {
        run({ a, b }) {
          return {
            kind: 'suspended',
            pc: 3,
            locals: {},
            step: 'save',
            args: [a * 100 + b + clock],
          };
        },
      },
      { run: (_, reply) => ({ kind: 'completed', value: reply.value }) },
    ],
  };
  function next({ remaining }, reply) {
    const value = reply ? reply.value : 0;
    if (!remaining)
      return {
        kind: 'suspended',
        pc: 2,
        step: '@workflow/sleep',
        locals: { value },
        args: [1000],
      };
    return {
      kind: 'suspended',
      pc: 1,
      step: 'next',
      locals: { remaining: remaining - 1 },
      args: [value],
    };
  }
  const count = globalThis.count;
  delete globalThis.count;
  const program =
    count === undefined
      ? reverseJoin
      : {
          start: () => ({ remaining: count }),
          stepIds: { next: 'next', save: 'save' },
          states: [
            { run: next },
            { run: next },
            {
              run: ({ value }) => ({
                kind: 'suspended',
                pc: 3,
                step: 'save',
                locals: {},
                args: [value],
              }),
            },
            { run: (_, reply) => ({ kind: 'completed', value: reply.value }) },
          ],
        };
  let frame = globalThis.saved ? JSON.parse(globalThis.saved) : undefined;
  delete globalThis.saved;

  function resume(jobs) {
    if (!frame) return program.states[0].run(program.start());
    for (const { id, value } of jobs) {
      const slot = frame.waiting.indexOf(id);
      if (slot < 0) throw Error('Unknown continuation slot');
      if (frame.step !== '@workflow/sleep' && !Number.isSafeInteger(value))
        throw Error('Unsupported continuation value');
      frame.waiting[slot] = null;
      frame.results[slot] = value;
    }
    if (frame.waiting.some((id) => id !== null)) return;
    const value = frame.parallel ? frame.results : frame.results[0];
    return program.states[frame.pc].run(frame.locals, { ok: true, value });
  }

  function suspend(next, first) {
    const requests = next.parallel ? next.args : [next];
    frame = {
      pc: next.pc,
      locals: next.locals,
      step: next.step,
      parallel: next.parallel,
      waiting: requests.map((_, i) => first + i),
      results: requests.map(() => null),
    };
    return requests.map(({ step, args }) =>
      step === '@workflow/sleep'
        ? { Sleep: { delay_ms: args[0] } }
        : { Step: { name: program.stepIds[step], input: args[0] } }
    );
  }

  globalThis.advance = (message) => {
    const {
      Activate: { first_id, turn },
    } = JSON.parse(message);
    clock = turn.now_ms;
    const next = resume(turn.jobs);
    const calls = next?.kind === 'suspended' ? suspend(next, first_id) : [];
    const result = next?.kind === 'completed' ? next.value : null;
    return JSON.stringify({ Reply: { calls, result } });
  };
  globalThis.capture = () => JSON.stringify(frame);
}

const setup = new Script(`(${install.toString()})()`);
const run = new Script('advance(message)');
const capture = new Script('capture()');

function scheduler(engine, operation, bytes = Buffer.alloc(0)) {
  const response = engine.advance(
    Buffer.concat([Buffer.from(operation), bytes])
  );
  if (response[0] !== 75) throw Error(response.subarray(1).toString());
  // A Wasm bridge can reuse the response buffer on the next call.
  return Buffer.from(response.subarray(1));
}

function companion(create, bytes, count) {
  const engine = create();
  const state = bytes && transfer.decode(bytes);
  if (state) scheduler(engine, 'KR', state.scheduler);
  const context = createContext({ saved: state?.frame, count });
  setup.runInContext(context);
  const guest = {
    runJSON(message) {
      context.message = message;
      return run.runInContext(context);
    },
  };
  return {
    deliver: (history, turn, after) =>
      deliver(engine, guest, history, turn, after),
    capture: () =>
      transfer.encode({
        frame: capture.runInContext(context),
        scheduler: scheduler(engine, 'KS'),
      }),
    dispose() {},
  };
}

export function nodeAdapter(create, compiled = false, count) {
  return {
    open() {
      const engine = create();
      const guest = nodeGuest(count);
      return {
        deliver: (history, turn) => deliver(engine, guest, history, turn),
        dispose: () => guest.dispose(),
      };
    },
    ...(compiled && {
      checkpoint: {
        build: createHash('sha256')
          .update(install.toString())
          .update(count === undefined ? 'join' : 'sequence')
          .digest('hex'),
        format: 'node-frame-v1',
        open: (bytes) => companion(create, bytes, count),
      },
    }),
  };
}
