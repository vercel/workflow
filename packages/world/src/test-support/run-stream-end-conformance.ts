import { describe, expect, test } from 'vitest';
import type {
  AnyEventRequest,
  CreateEventParams,
  EventResult,
} from '../events.js';
import type { Storage, Streamer } from '../interfaces.js';
import { getRunWritableStreamName } from '../run-streams.js';
import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '../spec-version.js';

/**
 * Conformance for how a World ends a finished run's `getWritable()` streams
 * (`getRunWritableStreamName`), so that a reader of one reaches the end
 * instead of waiting forever when no step closed it.
 *
 * What every World that ends them must agree on:
 *
 * - Once the run has completed or failed and none of its steps is still
 *   running, its open `getWritable()` streams (default and namespaced) are
 *   ended, and a reader waiting at the tail reaches the end.
 * - A step still running when the run ended (a `Promise.race` loser) keeps
 *   the streams open until it settles (`step_completed`, `step_failed` or
 *   `step_retrying`, whose retry can never start), so what it writes first
 *   still lands. The last one to settle ends them.
 * - A cancellation ends them at once, running steps or not: a cancelled run
 *   is often one whose step will never finish. Later writes are dropped.
 * - The ending is in place by the time the event write returns, in-band or
 *   not.
 * - A step finishing on a run that is still running ends nothing.
 * - The run's other streams are left to their writers: a stream a step
 *   returned is ended by the producer piping it, which may still be writing
 *   after the run ended, and an abort signal's stream by its own writers.
 * - A stream that already ended reads the same.
 *
 * Import it from a World's own test file (by relative path, like the other
 * test-support modules) and call it at module level.
 */
export interface RunStreamEndConformanceOptions {
  /** Describe-block name, usually the World's name. */
  name: string;
  /** The events storage and streams under test, sharing one store. */
  world: () => { events: Storage['events']; streams: Streamer['streams'] };
  /** A run id for `run_created`, or `null` when the World mints it. */
  newRunId: () => string | null;
  /** In-band positions a new run holds (the World's documented initial count). */
  atRunCreation: number;
}

const SPEC = SPEC_VERSION_SINGLE_ORCHESTRATOR;
const STEP = 'step//./src/workflows/streams//write';
const BYTES = new Uint8Array([1]);

/** `create` without its overloads, so a test can pass any request. */
type CreateAny = (
  runId: string | null,
  data: AnyEventRequest,
  params?: CreateEventParams
) => Promise<EventResult>;

export function runStreamEndConformance(
  options: RunStreamEndConformanceOptions
): void {
  async function setup() {
    const { events, streams } = options.world();
    const create = events.create as CreateAny;
    const created = await create(options.newRunId() ?? '', {
      eventType: 'run_created',
      specVersion: SPEC,
      eventData: {
        deploymentId: 'dpl_stream_end',
        workflowName: 'streamEndConformance',
        input: BYTES,
      },
    } as AnyEventRequest);
    const runId = (created.event?.runId ?? created.run?.runId) as string;
    expect(typeof runId).toBe('string');
    const event = (
      request: Record<string, unknown>,
      params?: CreateEventParams
    ) =>
      create(
        runId,
        { specVersion: SPEC, ...request } as unknown as AnyEventRequest,
        params
      );
    await event({ eventType: 'run_started' });
    // Step ids are unique across runs on some Worlds.
    const stepId = (n: number) => `step_${runId.slice(-26)}_${n}`;
    const startStep = async (stepId: string) => {
      await event({
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: STEP, input: BYTES },
      });
      await event({ eventType: 'step_started', correlationId: stepId });
    };
    const done = async (name: string) =>
      (await streams.getInfo(runId, name)).done;
    /** The stream's chunks to its end; fails if the end never comes. */
    const readAll = async (name: string) => {
      const reader = (await streams.get(runId, name)).getReader();
      const chunks: string[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void reader.cancel();
      }, 5_000);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(new TextDecoder().decode(value));
        }
      } finally {
        clearTimeout(timer);
      }
      if (timedOut) throw new Error(`stream ${name} never ended`);
      return chunks;
    };
    return {
      runId,
      streams,
      event,
      startStep,
      done,
      readAll,
      stepId,
      name: getRunWritableStreamName(runId),
    };
  }

  const completed = {
    eventType: 'run_completed',
    eventData: { output: BYTES },
  };

  describe(`${options.name}: a finished run's getWritable() streams`, () => {
    test.each([
      ['run_completed', completed],
      ['run_failed', { eventType: 'run_failed', eventData: { error: BYTES } }],
      ['run_cancelled', { eventType: 'run_cancelled' }],
    ])('end with %s when no step is running', async (_, terminal) => {
      const { runId, streams, event, done, readAll, name } = await setup();
      const namespaced = getRunWritableStreamName(runId, 'logs/1');
      await streams.write(runId, name, 'a');
      await streams.write(runId, namespaced, 'b');
      expect(await done(name)).toBe(false);

      await event(terminal);

      expect(await done(name)).toBe(true);
      expect(await done(namespaced)).toBe(true);
      expect(await readAll(name)).toEqual(['a']);
      expect(await readAll(namespaced)).toEqual(['b']);
    });

    test('end with an in-band run_completed', async () => {
      const { runId, streams, event, done, name } = await setup();
      await streams.write(runId, name, 'a');
      await event(completed, {
        inBand: true,
        expectedSeqInBand: options.atRunCreation,
      });
      expect(await done(name)).toBe(true);
    });

    test('a reader waiting at the tail reaches the end', async () => {
      const { runId, streams, event, readAll, name } = await setup();
      await streams.write(runId, name, 'a');
      const read = readAll(name);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await event(completed);
      expect(await read).toEqual(['a']);
    });

    test('stay open while a step still runs, and end when the last one settles', async () => {
      const { runId, streams, event, startStep, done, readAll, stepId, name } =
        await setup();
      await startStep(stepId(1));
      await startStep(stepId(2));
      await streams.write(runId, name, 'a');

      // A Promise.race winner returned; the losers still run.
      await event(completed);
      expect(await done(name)).toBe(false);

      await streams.write(runId, name, 'b');
      await event({
        eventType: 'step_completed',
        correlationId: stepId(1),
        eventData: { result: BYTES },
      });
      expect(await done(name)).toBe(false);

      await streams.write(runId, name, 'c');
      await event({
        eventType: 'step_failed',
        correlationId: stepId(2),
        eventData: { error: BYTES },
      });
      expect(await done(name)).toBe(true);
      expect(await readAll(name)).toEqual(['a', 'b', 'c']);
    });

    test('a step retrying on a finished run settles it', async () => {
      const { runId, streams, event, startStep, done, stepId, name } =
        await setup();
      await startStep(stepId(1));
      await streams.write(runId, name, 'a');
      await event(completed);
      expect(await done(name)).toBe(false);

      await event({
        eventType: 'step_retrying',
        correlationId: stepId(1),
        eventData: { error: BYTES },
      });
      expect(await done(name)).toBe(true);
    });

    test('end at once when the run is cancelled, running steps or not', async () => {
      const { runId, streams, event, startStep, done, readAll, stepId, name } =
        await setup();
      await startStep(stepId(1));
      await streams.write(runId, name, 'a');

      await event({ eventType: 'run_cancelled' });
      expect(await done(name)).toBe(true);

      // The step still finishes; what it writes after the end is dropped.
      await streams.write(runId, name, 'late');
      await event({
        eventType: 'step_completed',
        correlationId: stepId(1),
        eventData: { result: BYTES },
      });
      expect(await readAll(name)).toEqual(['a']);
    });

    test('a step finishing on a running run ends nothing', async () => {
      const { runId, streams, event, startStep, done, stepId, name } =
        await setup();
      await startStep(stepId(1));
      await streams.write(runId, name, 'a');
      await event({
        eventType: 'step_completed',
        correlationId: stepId(1),
        eventData: { result: BYTES },
      });
      expect(await done(name)).toBe(false);
    });

    test("leave the run's other streams to their writers", async () => {
      const { runId, streams, event, done, readAll, name } = await setup();
      // A stream a step returned, and an abort signal's stream.
      const returned = `strm_${runId.slice(-26)}RETURNED`;
      const abort = `strm_${runId.slice(-26)}_system_abort`;
      await streams.write(runId, returned, 'a');
      await streams.write(runId, abort, 'b');
      // One its step ended itself.
      await streams.write(runId, name, 'c');
      await streams.close(runId, name);

      await event(completed);

      expect(await done(returned)).toBe(false);
      expect(await done(abort)).toBe(false);
      expect(await streams.getInfo(runId, name)).toEqual({
        tailIndex: 0,
        done: true,
      });
      expect(await readAll(name)).toEqual(['c']);
    });
  });
}
