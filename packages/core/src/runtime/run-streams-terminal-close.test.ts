/**
 * A run's `getWritable()` streams end when the run does and none of its steps
 * still runs, whether or not the step that wrote them closed them, so a
 * reader is never left waiting for more. The World ends them (see
 * `@workflow/world/run-streams`); this runs end to end on world-local.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { World } from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import { workflowEntrypoint } from '../runtime.js';
import {
  dehydrateWorkflowArguments,
  WorkflowServerWritableStream,
} from '../serialization.js';
import { getWritable } from '../step/writable-stream.js';
import { getWorkflowRunStreamId } from '../util.js';
import { cancelRun } from './runs.js';
import { setWorld } from './world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const SLOW_RUNNER = process.platform === 'win32';
if (SLOW_RUNNER) vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });
const WAIT = { timeout: SLOW_RUNNER ? 90_000 : 20_000, interval: 50 };

// Writes one chunk and returns without closing the stream.
registerStepFunction('terminalCloseWriteOpen', async () => {
  const writer = getWritable<string>().getWriter();
  await writer.write('hello');
  writer.releaseLock();
});

// Writes three chunks and returns still holding its writer, so the chunks
// flush after the step returns.
registerStepFunction('terminalCloseWriteHeld', async () => {
  const writer = getWritable<string>().getWriter();
  for (const chunk of ['a', 'b', 'c']) await writer.write(chunk);
});

// The losing side of a Promise.race: still running, and writing, after the
// run completed. It closes the stream itself.
registerStepFunction('terminalCloseRaceLoser', async () => {
  const writer = getWritable<string>().getWriter();
  await writer.write('a');
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  await writer.write('b');
  await writer.close();
});

// Writes one chunk and returns without closing the stream, after the run
// completed.
registerStepFunction('terminalCloseRaceLoserOpen', async () => {
  const writer = getWritable<string>().getWriter();
  await writer.write('a');
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  await writer.write('b');
  writer.releaseLock();
});

registerStepFunction('terminalCloseRaceWinner', async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
});

// Writes one chunk and closes the stream itself.
registerStepFunction('terminalCloseWriteClosed', async () => {
  const writer = getWritable<string>().getWriter();
  await writer.write('hello');
  await writer.close();
});

const workflowCode = (body: string) => `
  const step = (name) => globalThis[Symbol.for("WORKFLOW_USE_STEP")](name);
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  async function workflow() {
    ${body}
  }
  ;globalThis.__private_workflows = new Map();
  globalThis.__private_workflows.set("workflow", workflow);`;

const COMPLETES = workflowCode(`
  await step("terminalCloseWriteOpen")();
  return 1;`);
const FAILS = workflowCode(`
  await step("terminalCloseWriteOpen")();
  throw new Error("boom");`);
const WAITS = workflowCode(`
  await step("terminalCloseWriteOpen")();
  await sleep("1h");
  return 1;`);
const HOLDS_WRITER = workflowCode(`
  await step("terminalCloseWriteHeld")();
  return 1;`);
const RACES = (loser: string) =>
  workflowCode(`
  await Promise.race([step("${loser}")(), step("terminalCloseRaceWinner")()]);
  return 1;`);
const CLOSES_ITSELF = workflowCode(`
  await step("terminalCloseWriteClosed")();
  return 1;`);

/** Reads the stream to its end, or fails if the end never comes. */
async function readToEnd(world: World, runId: string, name: string) {
  const reader = (await world.streams.get(runId, name)).getReader();
  let chunks = 0;
  const ended = (async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) return chunks;
      chunks++;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('stream never ended')),
      SLOW_RUNNER ? 30_000 : 5_000
    );
  });
  try {
    return await Promise.race([ended, timeout]);
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

describe("a finished run's streams", () => {
  let dataDir: string;
  let world: LocalWorld | undefined;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'wf-stream-close-'));
  });

  afterEach(async () => {
    setWorld(undefined);
    await world?.close();
    world = undefined;
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  async function start(code: string, patch?: (world: LocalWorld) => void) {
    const local = createWorld({ dataDir });
    world = local;
    patch?.(local);
    local.registerHandler('__wkf_workflow_', workflowEntrypoint(code));
    setWorld(local as unknown as World);
    await local.start();
    const created = await local.events.create(null, {
      eventType: 'run_created',
      specVersion: 9,
      eventData: {
        deploymentId: 'dpl_stream_close',
        workflowName: 'workflow',
        input: await dehydrateWorkflowArguments([], 'wrun_', undefined, []),
      },
    });
    const runId = created.run?.runId as string;
    await local.queue('__wkf_workflow_workflow', { runId });
    return { local, runId, name: getWorkflowRunStreamId(runId) };
  }

  async function waitForStatus(
    local: LocalWorld,
    runId: string,
    status: string
  ) {
    await vi.waitFor(async () => {
      expect((await local.runs.get(runId)).status).toBe(status);
    }, WAIT);
  }

  it.each([
    ['completed', COMPLETES],
    ['failed', FAILS],
  ])('end when the run %s, though the step never closed them', async (status, code) => {
    const { local, runId, name } = await start(code);
    await waitForStatus(local, runId, status);
    await vi.waitFor(async () => {
      expect(await local.streams.getInfo(runId, name)).toEqual({
        tailIndex: 0,
        done: true,
      });
    }, WAIT);
    expect(await readToEnd(local, runId, name)).toBe(1);
  });

  it('end when the run is cancelled, though the step never closed them', async () => {
    const { local, runId, name } = await start(WAITS);
    await vi.waitFor(async () => {
      expect((await local.streams.getInfo(runId, name)).tailIndex).toBe(0);
    }, WAIT);
    expect((await local.streams.getInfo(runId, name)).done).toBe(false);

    await cancelRun(local as unknown as World, runId);

    expect((await local.runs.get(runId)).status).toBe('cancelled');
    expect(await local.streams.getInfo(runId, name)).toEqual({
      tailIndex: 0,
      done: true,
    });
    expect(await readToEnd(local, runId, name)).toBe(1);
  });

  it('a stream the step closed itself reads the same', async () => {
    const { local, runId, name } = await start(CLOSES_ITSELF);
    await waitForStatus(local, runId, 'completed');
    expect(await local.streams.getInfo(runId, name)).toEqual({
      tailIndex: 0,
      done: true,
    });
    expect(await readToEnd(local, runId, name)).toBe(1);
  });

  it('a step that returns holding its writer keeps every chunk it wrote', async () => {
    const { local, runId, name } = await start(HOLDS_WRITER, (world) => {
      // A slow World: each append lands well after the step returns.
      const slow =
        <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
        async (...args: A) => {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          await fn(...args);
        };
      world.streams.write = slow(world.streams.write.bind(world.streams));
      world.streams.writeMulti = slow(
        world.streams.writeMulti.bind(world.streams)
      );
    });
    await waitForStatus(local, runId, 'completed');
    await vi.waitFor(async () => {
      expect((await local.streams.getInfo(runId, name)).done).toBe(true);
    }, WAIT);
    expect(await readToEnd(local, runId, name)).toBe(3);
  });

  it.each([
    ['closes it', 'terminalCloseRaceLoser'],
    ['leaves it open', 'terminalCloseRaceLoserOpen'],
  ])('a step still running when the run completes keeps writing until it finishes, and %s', async (_, loser) => {
    const { local, runId, name } = await start(RACES(loser));
    await waitForStatus(local, runId, 'completed');
    // The loser has written its first chunk and is still running.
    expect((await local.streams.getInfo(runId, name)).done).toBe(false);
    await vi.waitFor(async () => {
      expect((await local.streams.getInfo(runId, name)).done).toBe(true);
    }, WAIT);
    expect(await readToEnd(local, runId, name)).toBe(2);
  });

  it('a write after the run ended is dropped without an error', async () => {
    const { local, runId, name } = await start(COMPLETES);
    await waitForStatus(local, runId, 'completed');
    await vi.waitFor(async () => {
      expect((await local.streams.getInfo(runId, name)).done).toBe(true);
    }, WAIT);

    // A step still writing when its run ended.
    const writer = new WorkflowServerWritableStream(runId, name).getWriter();
    await writer.write(new TextEncoder().encode('late'));
    await writer.close();

    expect(await local.streams.getInfo(runId, name)).toEqual({
      tailIndex: 0,
      done: true,
    });
    expect(await readToEnd(local, runId, name)).toBe(1);
  });
});
