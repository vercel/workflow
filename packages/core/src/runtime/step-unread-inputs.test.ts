import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type Streamer,
  type World,
} from '@workflow/world';
import { createWorld } from '@workflow/world-local';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import {
  dehydrateStepArguments,
  hydrateStepReturnValue,
} from '../serialization.js';
import { contextStorage } from '../step/context-storage.js';
import { STREAM_NAME_SYMBOL, STREAM_TYPE_SYMBOL } from '../symbols.js';
import { SPEC8_EVENT_SPEC_VERSION } from './spec8/constants.js';
import { executeStep as executeSpec8 } from './spec8/step-executor.js';
import { executeStep as executeSpec9 } from './spec9/step-executor.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const STREAM = 'strm_step_input';
const CHUNKS = ['first ', 'second ', 'third'];

/** A stream as the workflow VM holds it: a name, without the bytes. */
function streamHandle(): ReadableStream<Uint8Array> {
  return Object.create(ReadableStream.prototype, {
    [STREAM_NAME_SYMBOL]: { value: STREAM },
    [STREAM_TYPE_SYMBOL]: { value: 'bytes' },
  });
}

let steps = 0;

/** Runs `body` as a step whose argument is a stream the World holds. */
async function runStep(
  spec: 8 | 9,
  body: (input: ReadableStream<Uint8Array>) => Promise<unknown>,
  { closed = true } = {}
) {
  const specVersion =
    spec === 8 ? SPEC8_EVENT_SPEC_VERSION : SPEC_VERSION_SINGLE_ORCHESTRATOR;
  const world: World = createWorld({
    dataDir: mkdtempSync(join(tmpdir(), 'wf-unread-input-')),
  });
  setWorld(world);
  steps += 1;
  const stepName = `step//./step-unread-inputs-test//step${steps}`;
  const stepId = `step_unread_${steps}`;

  const created = await world.events.create(null, {
    eventType: 'run_created',
    specVersion,
    eventData: {
      deploymentId: 'dpl_test',
      workflowName: 'wf',
      input: await dehydrateStepArguments([], 'run', undefined),
    },
  });
  const runId = created.run!.runId;
  await world.events.create(runId, {
    eventType: 'run_started',
    specVersion,
    eventData: {},
  } as never);
  const input = (await dehydrateStepArguments(
    { args: [streamHandle()], closureVars: undefined, thisVal: undefined },
    runId,
    undefined
  )) as Uint8Array;
  await world.events.create(runId, {
    eventType: 'step_created',
    specVersion,
    correlationId: stepId,
    eventData: { stepName, input },
  });

  for (const chunk of CHUNKS) await world.streams.write(runId, STREAM, chunk);
  if (closed) await world.streams.close(runId, STREAM);

  // Count the connections to the World that are still open.
  let open = 0;
  const get = world.streams.get.bind(world.streams);
  world.streams.get = (async (
    ...args: Parameters<Streamer['streams']['get']>
  ) => {
    const reader = (await get(...args)).getReader();
    open += 1;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        open -= 1;
        controller.close();
      },
      async cancel(reason) {
        open -= 1;
        await reader.cancel(reason);
      },
    });
  }) as typeof world.streams.get;

  let states: NonNullable<
    NonNullable<ReturnType<typeof contextStorage.getStore>>['streamStates']
  > = [];
  registerStepFunction(stepName, async (stream: ReadableStream<Uint8Array>) => {
    states = contextStorage.getStore()!.streamStates!;
    // Let the pipe run into the chunk that nothing reads.
    await vi.waitFor(() => expect(open).toBe(1));
    await vi.waitFor(() => expect(states[0]?.pendingOps).toBe(1));
    return body(stream);
  });

  const common = {
    world,
    workflowRunId: runId,
    workflowName: 'wf',
    workflowStartedAt: Date.now(),
    stepId,
    stepName,
  };
  const result =
    spec === 8
      ? await executeSpec8({ ...common, authoritativeAttempt: 1 })
      : await executeSpec9({
          ...common,
          createEvent: (data, params) =>
            world.events.create(runId, data, params),
          attempt: 1,
          input,
        });
  return {
    result,
    world,
    runId,
    openConnections: () => open,
    activePolls: () =>
      states.filter((state) => state.readablePollingInterval !== undefined)
        .length,
  };
}

describe.each([8, 9] as const)('unread step inputs (spec %i)', (spec) => {
  afterEach(() => {
    setWorld(undefined);
  });

  it.each<[string, (input: ReadableStream<Uint8Array>) => Promise<unknown>]>([
    ['never read', async () => 'ok'],
    [
      'read in part and released',
      async (input) => {
        const reader = input.getReader();
        await reader.read();
        reader.releaseLock();
        return 'ok';
      },
    ],
    [
      'the unread body of a request',
      async (input) => {
        new Request('https://example.com', {
          method: 'POST',
          body: input,
          duplex: 'half',
        } as RequestInit);
        return 'ok';
      },
    ],
  ])('lets go of a stream that was %s', async (_name, body) => {
    const run = await runStep(spec, body);

    // Nothing is left for the background flush to wait for.
    expect(run.result).toMatchObject({
      type: 'completed',
      hasPendingOps: false,
    });
    await vi.waitFor(() => expect(run.openConnections()).toBe(0));
    expect(run.activePolls()).toBe(0);
  });

  it('lets go of a stream that is still being written', async () => {
    const run = await runStep(spec, async () => 'ok', { closed: false });

    expect(run.result).toMatchObject({
      type: 'completed',
      hasPendingOps: false,
    });
    await vi.waitFor(() => expect(run.openConnections()).toBe(0));
    expect(run.activePolls()).toBe(0);
  });

  it('lets go of the stream when the step fails', async () => {
    const run = await runStep(spec, async () => {
      throw new Error('rejected');
    });

    expect(run.result.type).not.toBe('completed');
    await vi.waitFor(() => expect(run.openConnections()).toBe(0));
    expect(run.activePolls()).toBe(0);
  });

  it('fails a read that starts after the step is over', async () => {
    let input!: ReadableStream<Uint8Array>;
    await runStep(spec, async (stream) => {
      input = stream;
      return 'ok';
    });

    // Not an end of stream: that would look like an empty body.
    await expect(input.getReader().read()).rejects.toThrow(
      /step finished without reading it/
    );
  });

  it('keeps delivering a stream that is read in the background', async () => {
    let text!: Promise<string>;
    const run = await runStep(spec, async (input) => {
      text = new Response(input).text();
      return 'ok';
    });

    await expect(text).resolves.toBe(CHUNKS.join(''));
    expect(run.openConnections()).toBe(0);
  });

  it('keeps delivering a stream that the step returns', async () => {
    const run = await runStep(spec, async (input) => input);

    const { data: events } = await run.world.events.list({ runId: run.runId });
    const completed = events.find((e) => e.eventType === 'step_completed');
    const returned = (await hydrateStepReturnValue(
      (completed as { eventData: { result: unknown } }).eventData.result,
      run.runId,
      undefined
    )) as Record<symbol, string>;
    const stored = await run.world.streams.get(
      run.runId,
      returned[STREAM_NAME_SYMBOL as never]
    );
    const text = await new Response(stored).text();
    // Each chunk is stored in a frame of its own, as base64.
    for (const chunk of CHUNKS) {
      expect(text).toContain(Buffer.from(chunk).toString('base64'));
    }
    await vi.waitFor(() => expect(run.openConnections()).toBe(0));
  });
});
