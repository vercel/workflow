import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  isUnserializableStepInputPlaceholder,
  unserializableStepInputPlaceholder,
} from '../runtime/unserializable-step.js';
import {
  dehydrateStepArguments,
  dehydrateStepReturnValue,
  hydrateStepArguments,
  hydrateStepReturnValue,
} from '../serialization.js';
import { decodeFormatPrefix } from './format.js';
import { getCommonRevivers } from './reducers/common.js';
import {
  bindStateContext,
  inputVersionId,
  StateContext,
  stateContextForData,
} from './state-refs.js';

type Message = { role: string; content: string };

const RUN = 'wrun_step_arguments';
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/**
 * One replay of a run: a workflow VM whose code makes frozen conversations,
 * and the state context bound to it.
 */
function replay({ tracksStepArguments = true } = {}) {
  const vm = runInNewContext('globalThis') as Record<string, any>;
  const context = new StateContext();
  context.tracksStepArguments = tracksStepArguments;
  bindStateContext(vm, context);
  /** The conversation after `turns` turns, as workflow code builds it. */
  const conversation = (turns: number, previous?: readonly Message[]) =>
    vm.eval(`(turns, previous) => {
      const messages = previous ? [...previous] : [];
      for (let turn = messages.length; turn < turns; turn++)
        messages.push(Object.freeze({
          role: turn % 2 ? 'assistant' : 'user',
          content: 'message ' + turn + ' ' + 'lorem ipsum '.repeat(40),
        }));
      return Object.freeze(messages);
    }`)(turns, previous) as readonly Message[];
  const writeInput = async (correlationId: string, args: unknown[]) =>
    (await dehydrateStepArguments(
      { args, closureVars: undefined, thisVal: undefined },
      RUN,
      undefined,
      vm,
      false,
      false,
      undefined,
      { correlationId }
    )) as Uint8Array;
  return { vm, context, conversation, writeInput };
}

/** A context rebuilt from stored payloads alone, as a step in a new invocation does. */
function cold(...payloads: { input?: Uint8Array; output?: Uint8Array }[]) {
  const context = new StateContext();
  for (const { input, output } of payloads) {
    const bytes = (input ?? output) as Uint8Array;
    context.ingest(
      decodeFormatPrefix(new Uint8Array(bytes)).payload as Uint8Array,
      getCommonRevivers(globalThis) as Record<string, (v: unknown) => unknown>,
      undefined,
      input !== undefined
    );
  }
  return context;
}

/** What a step reads as its arguments, beside a replay or from a rebuilt context. */
async function readInput(input: Uint8Array, context: StateContext) {
  return (await hydrateStepArguments(
    new Uint8Array(input),
    RUN,
    undefined,
    [],
    globalThis,
    {},
    undefined,
    undefined,
    undefined,
    context
  )) as { args: unknown[] };
}

async function writeOutput(value: unknown, hydratedInput: object) {
  return (await dehydrateStepReturnValue(
    value,
    RUN,
    undefined,
    [],
    globalThis,
    false,
    false,
    false,
    undefined,
    [],
    false,
    stateContextForData(hydratedInput)
  )) as Uint8Array;
}

describe('frozen values passed directly as step arguments', () => {
  it('stores a conversation built in workflow code once, then what each step adds', async () => {
    const { conversation, writeInput } = replay();
    const first = conversation(20);
    const second = conversation(22, first);
    const third = conversation(24, second);

    const inputs = [
      await writeInput('step_1', [first]),
      await writeInput('step_2', [second]),
      await writeInput('step_3', [third]),
    ];

    // No step returned the conversation: later inputs are changes of the
    // version the preceding input gave it.
    expect(text(inputs[0])).toContain('"full"');
    expect(text(inputs[1])).toContain(inputVersionId('step_1', 0));
    expect(text(inputs[2])).toContain(inputVersionId('step_2', 0));
    expect(inputs[1].byteLength).toBeLessThan(inputs[0].byteLength / 4);
    expect(inputs[2].byteLength).toBeLessThan(inputs[0].byteLength / 4);
  });

  it('is read by a step in a new invocation from the step inputs before it', async () => {
    const { conversation, writeInput } = replay();
    const first = conversation(4);
    const second = conversation(6, first);
    const input1 = await writeInput('step_1', [first]);
    const input2 = await writeInput('step_2', ['unrelated', second]);

    const { args } = await readInput(input2, cold({ input: input1 }));

    expect(args).toEqual(['unrelated', second]);
    // Without the earlier input, the log lacks what this one refers to.
    expect(
      new StateContext().needsRecovery(
        decodeFormatPrefix(input2).payload as Uint8Array
      )
    ).toBe(true);
    expect(
      cold({ input: input1 }).needsRecovery(
        decodeFormatPrefix(input2).payload as Uint8Array
      )
    ).toBe(false);
  });

  it('is registered again by a replay that does not read step inputs', async () => {
    const original = replay();
    const first = original.conversation(4);
    const input1 = await original.writeInput('step_1', [first]);

    // A later invocation runs the workflow code again, and sees the step's
    // creation in the log without its input.
    const later = replay();
    const again = later.conversation(4);
    later.context.registerStepArguments('step_1', [again]);
    const input2 = await later.writeInput('step_2', [
      later.conversation(6, again),
    ]);

    expect(text(input2)).toContain(inputVersionId('step_1', 0));
    expect(text(input2)).not.toContain('"full"');
    const { args } = await readInput(input2, cold({ input: input1 }));
    expect(args).toEqual([original.conversation(6)]);
  });

  it('lets a step return its argument as a reference, which the workflow reads back as the value it passed', async () => {
    const { vm, context, conversation, writeInput } = replay();
    const passed = conversation(10);
    const input = await writeInput('step_1', [passed]);

    const hydrated = await readInput(input, context);
    const output = await writeOutput({ same: hydrated.args[0] }, hydrated);

    expect(text(output)).toContain('"ref"');
    expect(text(output)).toContain(inputVersionId('step_1', 0));
    expect(output.byteLength).toBeLessThan(input.byteLength / 4);
    const result = (await hydrateStepReturnValue(
      output,
      RUN,
      undefined,
      vm
    )) as {
      same: unknown;
    };
    expect(result.same).toBe(passed);
  });

  it('lets a step return a change of its argument', async () => {
    const { vm, context, conversation, writeInput } = replay();
    const passed = conversation(10);
    const input = await writeInput('step_1', [passed]);

    const hydrated = await readInput(input, context);
    const reply = Object.freeze({ role: 'assistant', content: 'done' });
    const output = await writeOutput(
      Object.freeze([...(hydrated.args[0] as Message[]), reply]),
      hydrated
    );

    expect(text(output)).toContain('"patch"');
    expect(output.byteLength).toBeLessThan(input.byteLength / 4);
    expect(await hydrateStepReturnValue(output, RUN, undefined, vm)).toEqual([
      ...passed,
      reply,
    ]);
    // And in a replay that has only read the log.
    const later = Object.create(globalThis);
    bindStateContext(later, cold({ input }));
    expect(
      await hydrateStepReturnValue(
        new Uint8Array(output),
        RUN,
        undefined,
        later
      )
    ).toEqual([...passed, reply]);
  });

  it("gives step code objects of its own realm, not the workflow VM's", async () => {
    const { context, conversation, writeInput } = replay();
    const first = conversation(4);
    const second = conversation(6, first);
    await writeInput('step_1', [first]);
    const input2 = await writeInput('step_2', [second]);

    // An inline step reads its input beside the replay that wrote it.
    const { args } = await readInput(input2, context);
    const messages = args[0] as Message[];

    expect(Object.getPrototypeOf(second)).not.toBe(Array.prototype);
    expect(messages).toEqual(second);
    expect(messages).toBeInstanceOf(Array);
    for (const message of messages)
      expect(Object.getPrototypeOf(message)).toBe(Object.prototype);
    expect(Object.isFrozen(messages)).toBe(true);
  });

  it('gives the same value to parallel steps one version each', async () => {
    const { conversation, writeInput } = replay();
    const shared = conversation(10);

    const [inputA, inputB] = await Promise.all([
      writeInput('step_a', [shared]),
      writeInput('step_b', [shared, shared]),
    ]);
    const next = await writeInput('step_c', [conversation(12, shared)]);

    expect(text(inputA)).toContain(inputVersionId('step_a', 0));
    expect(text(inputB)).toContain(inputVersionId('step_b', 0));
    // Passed twice to one step: one version, of its first position.
    expect(text(inputB)).not.toContain(inputVersionId('step_b', 1));
    for (const order of [
      [{ input: inputA }, { input: inputB }],
      [{ input: inputB }, { input: inputA }],
    ]) {
      const { args } = await readInput(inputB, cold(...order));
      expect(args[0]).toEqual(shared);
      expect(args[1]).toBe(args[0]);
    }
    const { args } = await readInput(
      next,
      cold({ input: inputA }, { input: inputB })
    );
    expect(args[0]).toEqual(conversation(12));
  });

  it('gives a known version passed as an argument a version of that input too', async () => {
    const { vm, context, conversation, writeInput } = replay();
    const made = conversation(6);
    const input1 = await writeInput('step_1', [made]);
    const hydrated = await readInput(input1, context);
    const output1 = await writeOutput(
      Object.freeze([
        ...(hydrated.args[0] as Message[]),
        Object.freeze({ role: 'assistant', content: 'a reply' }),
      ]),
      hydrated
    );
    const returned = await hydrateStepReturnValue(output1, RUN, undefined, vm);

    // Passed on as it was returned: small, and still a record of its own.
    const input2 = await writeInput('step_2', [returned]);

    expect(text(input2)).toContain(inputVersionId('step_2', 0));
    expect(input2.byteLength).toBeLessThan(input1.byteLength / 4);
    const { args } = await readInput(
      input2,
      cold({ input: input1 }, { output: output1 })
    );
    expect(args[0]).toEqual(returned);
  });

  it('keeps the frozen arguments of an input that failed to serialize', async () => {
    const { vm, conversation, writeInput } = replay();
    const first = conversation(4);
    const unserializable = [first, () => {}];
    await expect(writeInput('step_1', unserializable)).rejects.toThrow();

    // What is stored for the step instead.
    const placeholder = (await dehydrateStepArguments(
      unserializableStepInputPlaceholder(unserializable),
      RUN,
      undefined,
      vm,
      false,
      false,
      undefined,
      { correlationId: 'step_1', args: unserializable }
    )) as Uint8Array;
    const input2 = await writeInput('step_2', [conversation(6, first)]);

    expect(text(input2)).toContain(inputVersionId('step_1', 0));
    const { args } = await readInput(input2, cold({ input: placeholder }));
    expect(args[0]).toEqual(conversation(6));
    expect(
      isUnserializableStepInputPlaceholder(
        await readInput(placeholder, new StateContext())
      )
    ).toBe(true);
  });

  it('writes no input versions for a run whose earlier inputs may lack them', async () => {
    const { context, conversation, writeInput } = replay({
      tracksStepArguments: false,
    });
    const first = conversation(4);
    const input1 = await writeInput('step_1', [first]);
    context.registerStepArguments('step_1', [first]);
    const input2 = await writeInput('step_2', [conversation(6, first)]);

    expect(text(input1)).not.toContain(inputVersionId('step_1', 0));
    expect(text(input2)).not.toContain(inputVersionId('step_1', 0));
    // Each input is read without any other.
    const { args } = await readInput(input2, new StateContext());
    expect(args[0]).toEqual(conversation(6));
  });
});
