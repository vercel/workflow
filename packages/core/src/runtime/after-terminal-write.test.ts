import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import { getAbortStreamId, getWorkflowRunStreamId } from '../util.js';
import {
  afterRunCancelled,
  afterRunCompleted,
  afterRunFailed,
} from './after-terminal-write.js';
import { notifyParentOfRunCompletion } from './child-run-completion-notify.js';
import {
  dispatchRunCompletedHooks,
  dispatchRunFailedHooks,
} from './lifecycle-hooks.js';

vi.mock('./lifecycle-hooks.js', () => ({
  dispatchRunCompletedHooks: vi.fn(),
  dispatchRunFailedHooks: vi.fn(),
}));
vi.mock('./child-run-completion-notify.js', () => ({
  notifyParentOfRunCompletion: vi.fn().mockResolvedValue(undefined),
}));

const world = { streams: { list: async () => [] } } as any;
const run = { runId: 'wrun_child', executionContext: {} };

describe('after a terminal write', () => {
  it('completed: dispatches lifecycle hooks and notifies the parent', async () => {
    await afterRunCompleted(world, run, 'wf');
    expect(dispatchRunCompletedHooks).toHaveBeenCalledWith('wrun_child', 'wf');
    expect(notifyParentOfRunCompletion).toHaveBeenCalledWith(
      world,
      run,
      'completed'
    );
  });

  it('failed: dispatches lifecycle hooks and notifies the parent', async () => {
    await afterRunFailed(world, 'wrun_child', 'wf', 'bytes', undefined, 'E');
    expect(dispatchRunFailedHooks).toHaveBeenCalledWith(
      'wrun_child',
      'wf',
      'bytes',
      undefined,
      'E'
    );
    expect(notifyParentOfRunCompletion).toHaveBeenCalledWith(
      world,
      'wrun_child',
      'failed'
    );
  });

  it('cancelled: notifies the parent', async () => {
    await afterRunCancelled(world, run);
    expect(notifyParentOfRunCompletion).toHaveBeenCalledWith(
      world,
      run,
      'cancelled'
    );
  });
});

describe("closing a finished run's streams", () => {
  const runId = 'wrun_01ABC';
  const userStream = getWorkflowRunStreamId(runId);
  const namespaced = getWorkflowRunStreamId(runId, 'logs');
  const ended = getWorkflowRunStreamId(runId, 'done');
  // Piped by its producer (a returned stream), which ends it itself.
  const piped = 'strm_01PIPED';
  const abort = getAbortStreamId('01XYZ');

  function streamsWorld(
    overrides: Partial<Record<'list' | 'getInfo' | 'close', any>> = {}
  ) {
    const streams = {
      list: vi.fn(async () => [userStream, namespaced, ended, piped, abort]),
      getInfo: vi.fn(async (_runId: string, name: string) => ({
        tailIndex: 0,
        done: name === ended,
      })),
      close: vi.fn(async () => {}),
      ...overrides,
    };
    return { world: { streams } as any, streams };
  }

  beforeEach(() => {
    vi.mocked(notifyParentOfRunCompletion).mockClear();
  });

  it.each([
    ['completed', (w: any) => afterRunCompleted(w, runId, 'wf')],
    [
      'failed',
      (w: any) => afterRunFailed(w, runId, 'wf', 'bytes', undefined, 'E'),
    ],
    ['cancelled', (w: any) => afterRunCancelled(w, runId)],
  ])("%s: closes the run's open getWritable() streams", async (_status, after) => {
    const { world, streams } = streamsWorld();
    await after(world);
    expect(streams.list).toHaveBeenCalledWith(runId);
    expect(streams.close.mock.calls.map(([, name]) => name).sort()).toEqual(
      [namespaced, userStream].sort()
    );
    for (const [id] of streams.close.mock.calls) expect(id).toBe(runId);
  });

  it('leaves a stream that already ended alone', async () => {
    const { world, streams } = streamsWorld();
    await afterRunCompleted(world, runId, 'wf');
    expect(streams.close).not.toHaveBeenCalledWith(runId, ended);
  });

  it('a failed list does not fail the terminal path', async () => {
    const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { world, streams } = streamsWorld({
      list: vi.fn(async () => {
        throw new Error('list down');
      }),
    });
    await expect(afterRunCompleted(world, runId, 'wf')).resolves.toBe(
      undefined
    );
    expect(streams.close).not.toHaveBeenCalled();
    expect(notifyParentOfRunCompletion).toHaveBeenCalledWith(
      world,
      runId,
      'completed'
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('a failed close does not fail the terminal path or stop the other closes', async () => {
    const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { world, streams } = streamsWorld({
      close: vi.fn(async (_runId: string, name: string) => {
        if (name === userStream) throw new Error('close down');
      }),
    });
    await expect(afterRunCancelled(world, runId)).resolves.toBe(undefined);
    expect(streams.close).toHaveBeenCalledWith(runId, namespaced);
    expect(notifyParentOfRunCompletion).toHaveBeenCalledWith(
      world,
      runId,
      'cancelled'
    );
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

/**
 * Guards the invariant the module exists for. A terminal path added later
 * (a new engine, a new failure mode) has to go through `afterRun*`, or a
 * parent awaiting the run hears about it only at its safety-net check.
 */
describe('terminal write sites', () => {
  const src = fileURLToPath(new URL('..', import.meta.url));
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
    });
  const files = sources(src).map((path) => ({
    path: relative(src, path),
    text: readFileSync(path, 'utf8'),
  }));

  it('dispatch lifecycle hooks only through afterRun*', () => {
    const direct = files
      .filter(
        ({ path }) =>
          path !== join('runtime', 'lifecycle-hooks.ts') &&
          path !== join('runtime', 'after-terminal-write.ts')
      )
      .filter(({ text }) => /dispatchRun(Completed|Failed)Hooks\(/.test(text))
      .map(({ path }) => path);
    expect(direct).toEqual([]);
  });

  it('every file that writes a terminal run event calls afterRun*', () => {
    const missing = files
      .filter(({ text }) =>
        /eventType: '(run_completed|run_failed|run_cancelled)'( as const)?,/.test(
          text
        )
      )
      .filter(
        ({ text }) => !/afterRun(Completed|Failed|Cancelled)\(/.test(text)
      )
      .map(({ path }) => path);
    // `spec*/delivery.ts` write max-deliveries failures for `runtime.ts`,
    // which calls `afterRunFailed`; those files also have their own calls.
    expect(missing).toEqual([]);
  });
});
