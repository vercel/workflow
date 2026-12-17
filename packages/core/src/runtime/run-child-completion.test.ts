import {
  WorkflowRunCancelledError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import { SPEC_VERSION_CURRENT, type World } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../logger.js';
import { dehydrateWorkflowReturnValue } from '../serialization.js';
import { CHILD_RUN_COMPLETION_CONTEXT_KEY } from './child-run-completion.js';
import { notifyParentOfRunCompletion } from './child-run-completion-notify.js';
import { getWorldLazy } from './get-world-lazy.js';
import { Run } from './run.js';
import { cancelRun, cancelRuns } from './runs.js';

vi.mock('../version.js', () => ({
  version: '0.0.0-test',
  WORKFLOW_CORE_COPY_MARKER: '__WORKFLOW_CORE_COPY__@0.0.0-test__',
}));
vi.mock('./get-world-lazy.js', () => ({ getWorldLazy: vi.fn() }));
vi.mock('./child-run-completion-notify.js', () => ({
  notifyParentOfRunCompletion: vi.fn().mockResolvedValue(undefined),
}));

const RUN_ID = 'wrun_01JB0000000000000000000000';

afterEach(() => {
  vi.clearAllMocks();
});

function useWorld(world: Partial<Record<keyof World, unknown>>) {
  vi.mocked(getWorldLazy).mockResolvedValue(world as unknown as World);
}

describe('Run.readFinishedRunIds (the batched status read)', () => {
  it('reports which runs finished, in input order, reading metadata only', async () => {
    const statuses: Record<string, string> = {
      wrun_a: 'running',
      wrun_b: 'completed',
      wrun_c: 'failed',
      wrun_d: 'cancelled',
      wrun_e: 'pending',
    };
    const get = vi.fn(async (runId: string) => ({
      runId,
      status: statuses[runId],
    }));
    useWorld({ runs: { get } });

    await expect(
      Run.readFinishedRunIds(['wrun_d', 'wrun_a', 'wrun_b', 'wrun_e', 'wrun_c'])
    ).resolves.toEqual(['wrun_d', 'wrun_b', 'wrun_c']);
    for (const call of get.mock.calls) {
      expect(call[1]).toEqual({ resolveData: 'none' });
    }
  });

  it('reports a missing run as finished, so its returnValue surfaces the error', async () => {
    useWorld({
      runs: {
        get: vi.fn().mockRejectedValue(new WorkflowRunNotFoundError(RUN_ID)),
      },
    });
    await expect(Run.readFinishedRunIds([RUN_ID])).resolves.toEqual([RUN_ID]);
  });

  it('fails the step on other read errors, so it retries', async () => {
    useWorld({
      runs: { get: vi.fn().mockRejectedValue(new Error('transport')) },
    });
    await expect(Run.readFinishedRunIds([RUN_ID])).rejects.toThrow('transport');
  });
});

describe('Run.readFinishedRunIds re-kicking stalled children (kickStalled)', () => {
  const NOW = new Date('2026-01-01T12:00:00.000Z').getTime();
  const ago = (ms: number) => new Date(NOW - ms);
  const MINUTE = 60_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  type Child = {
    status: string;
    /** The run's newest event, or none for a run with an empty log. */
    last?: { eventType: string; createdAt: Date; eventData?: object };
    /** The run's newest events, newest first; overrides `last`. */
    tail?: { eventType: string; createdAt: Date; eventData?: object }[];
    run?: Record<string, unknown>;
  };

  function childWorld(children: Record<string, Child>) {
    const get = vi.fn(async (runId: string) => ({
      runId,
      workflowName: 'child-workflow',
      deploymentId: 'dpl_parent',
      specVersion: SPEC_VERSION_CURRENT,
      status: children[runId]!.status,
      createdAt: ago(60 * MINUTE),
      executionContext: { [CHILD_RUN_COMPLETION_CONTEXT_KEY]: 'wrun_parent' },
      ...children[runId]!.run,
    }));
    const list = vi.fn(async ({ runId }: { runId: string }) => {
      const child = children[runId]!;
      const tail = child.tail ?? (child.last ? [child.last] : []);
      return {
        data: tail.map((event, i) => ({
          eventId: `evnt_tail_${i}`,
          runId,
          ...event,
        })),
        cursor: null,
        hasMore: false,
      };
    });
    const queue = vi.fn().mockResolvedValue({ messageId: 'msg_1' });
    useWorld({ runs: { get }, events: { list }, queue });
    return { get, list, queue };
  }

  const kickedRunIds = (queue: ReturnType<typeof vi.fn>) =>
    queue.mock.calls.map((call) => (call[1] as { runId: string }).runId);

  it('wakes only the children that are not finished and have been idle past the threshold', async () => {
    const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { list, queue } = childWorld({
      wrun_done: { status: 'completed' },
      wrun_failed: { status: 'failed' },
      wrun_cancelled: { status: 'cancelled' },
      wrun_busy: {
        status: 'running',
        last: { eventType: 'step_completed', createdAt: ago(MINUTE) },
      },
      wrun_stalled: {
        status: 'running',
        last: {
          eventType: 'rate_created',
          createdAt: ago(30 * MINUTE),
          eventData: { acquireAt: ago(30 * MINUTE - 2_000) },
        },
      },
      // Never started: no event yet, so its age is what counts.
      wrun_pending: { status: 'pending' },
    });

    await expect(
      Run.readFinishedRunIds(
        [
          'wrun_done',
          'wrun_busy',
          'wrun_stalled',
          'wrun_failed',
          'wrun_pending',
          'wrun_cancelled',
        ],
        { kickStalled: true }
      )
    ).resolves.toEqual(['wrun_done', 'wrun_failed', 'wrun_cancelled']);

    // Only unfinished children pay the tail read: one metadata-only event.
    expect(list.mock.calls.map((call) => call[0])).toEqual(
      ['wrun_busy', 'wrun_stalled', 'wrun_pending'].map((runId) => ({
        runId,
        pagination: { sortOrder: 'desc', limit: 20 },
        resolveData: 'none',
      }))
    );
    expect(kickedRunIds(queue)).toEqual(['wrun_stalled', 'wrun_pending']);
    // A plain, unkeyed orchestrator wake.
    expect(queue.mock.calls[0]).toEqual([
      '__wkf_workflow_child-workflow',
      {
        runId: 'wrun_stalled',
        requestedAt: new Date(NOW),
        runSpecVersion: SPEC_VERSION_CURRENT,
      },
      { deploymentId: 'dpl_parent', specVersion: SPEC_VERSION_CURRENT },
    ]);
    // One line per kick, to count lost wakes with.
    expect(warn.mock.calls).toEqual([
      [
        'Re-kicked stalled child run',
        {
          workflowRunId: 'wrun_stalled',
          parentRunId: 'wrun_parent',
          lastEventType: 'rate_created',
          lastEventAt: ago(30 * MINUTE).toISOString(),
          idleMs: 30 * MINUTE,
          status: 'running',
        },
      ],
      [
        'Re-kicked stalled child run',
        {
          workflowRunId: 'wrun_pending',
          parentRunId: 'wrun_parent',
          lastEventType: undefined,
          lastEventAt: ago(60 * MINUTE).toISOString(),
          idleMs: 60 * MINUTE,
          status: 'pending',
        },
      ],
    ]);
  });

  it('reads no tail and wakes nobody on an ordinary read', async () => {
    const { list, queue } = childWorld({
      wrun_stalled: {
        status: 'running',
        last: { eventType: 'wait_created', createdAt: ago(600 * MINUTE) },
      },
    });

    await expect(Run.readFinishedRunIds(['wrun_stalled'])).resolves.toEqual([]);
    await expect(
      Run.readFinishedRunIds(['wrun_stalled'], { kickStalled: false })
    ).resolves.toEqual([]);

    expect(list).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  it("wakes a cross-deployment child on its own deployment's queue", async () => {
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { queue } = childWorld({
      wrun_remote: {
        status: 'running',
        last: { eventType: 'hook_created', createdAt: ago(10 * MINUTE) },
        run: {
          deploymentId: 'dpl_other',
          specVersion: 9,
          executionContext: { queueNamespace: 'eve' },
        },
      },
    });

    await Run.readFinishedRunIds(['wrun_remote'], { kickStalled: true });

    expect(queue.mock.calls).toEqual([
      [
        '__eve_wkf_workflow_child-workflow',
        {
          runId: 'wrun_remote',
          requestedAt: new Date(NOW),
          runSpecVersion: 9,
        },
        { deploymentId: 'dpl_other', specVersion: 9 },
      ],
    ]);
  });

  it('leaves a child in a timed wait alone until the wait is overdue by the threshold', async () => {
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const sleeping = (dueAt: Date, eventType = 'wait_created'): Child => ({
      status: 'running',
      last: {
        eventType,
        createdAt: ago(120 * MINUTE),
        eventData:
          eventType === 'wait_created'
            ? { resumeAt: dueAt }
            : { acquireAt: dueAt },
      },
    });
    const { queue } = childWorld({
      // Idle for two hours by design: its sleep is not due yet.
      wrun_asleep: sleeping(new Date(NOW + 60 * MINUTE)),
      // Due a moment ago: its timer may still be on its way.
      wrun_just_due: sleeping(ago(MINUTE)),
      wrun_overdue: sleeping(ago(6 * MINUTE)),
      wrun_rate_waiting: sleeping(new Date(NOW + 2_000), 'rate_created'),
      wrun_rate_overdue: sleeping(ago(6 * MINUTE), 'rate_created'),
    });

    await Run.readFinishedRunIds(
      [
        'wrun_asleep',
        'wrun_just_due',
        'wrun_overdue',
        'wrun_rate_waiting',
        'wrun_rate_overdue',
      ],
      { kickStalled: true }
    );

    expect(kickedRunIds(queue)).toEqual(['wrun_overdue', 'wrun_rate_overdue']);
  });

  it('goes by the earliest deadline among the timed waits opened together at the tail', async () => {
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const wait = (eventType: string, dueAt: Date) => ({
      eventType,
      createdAt: ago(120 * MINUTE),
      eventData:
        eventType === 'wait_created'
          ? { resumeAt: dueAt }
          : { acquireAt: dueAt },
    });
    const { queue } = childWorld({
      // An overdue rate wait hidden behind a later sleep opened after it.
      wrun_hidden_overdue: {
        status: 'running',
        tail: [
          wait('wait_created', new Date(NOW + 60 * MINUTE)),
          wait('rate_created', ago(6 * MINUTE)),
        ],
      },
      // Both waits still ahead: idle by design.
      wrun_both_ahead: {
        status: 'running',
        tail: [
          wait('wait_created', new Date(NOW + 60 * MINUTE)),
          wait('wait_created', new Date(NOW + 30 * MINUTE)),
        ],
      },
      // The older wait sits behind another event, so it is not part of the
      // group at the tail and its deadline is not read.
      wrun_older_behind_step: {
        status: 'running',
        tail: [
          wait('wait_created', new Date(NOW + 60 * MINUTE)),
          { eventType: 'step_completed', createdAt: ago(121 * MINUTE) },
          wait('wait_created', ago(100 * MINUTE)),
        ],
      },
    });

    await Run.readFinishedRunIds(
      ['wrun_hidden_overdue', 'wrun_both_ahead', 'wrun_older_behind_step'],
      { kickStalled: true }
    );

    expect(kickedRunIds(queue)).toEqual(['wrun_hidden_overdue']);
  });

  it('swallows a failed kick: the read still reports, and the other children are woken', async () => {
    const warn = vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const idle: Child = {
      status: 'running',
      last: { eventType: 'step_created', createdAt: ago(10 * MINUTE) },
    };
    const { list, queue } = childWorld({
      wrun_tail_fails: idle,
      wrun_send_fails: idle,
      wrun_ok: idle,
      wrun_done: { status: 'completed' },
    });
    list.mockImplementationOnce(async () => {
      throw new Error('tail unavailable');
    });
    queue.mockRejectedValueOnce(new Error('queue unavailable'));

    await expect(
      Run.readFinishedRunIds(
        ['wrun_tail_fails', 'wrun_send_fails', 'wrun_ok', 'wrun_done'],
        { kickStalled: true }
      )
    ).resolves.toEqual(['wrun_done']);

    expect(kickedRunIds(queue)).toEqual(['wrun_send_fails', 'wrun_ok']);
    expect(warn.mock.calls.map((call) => [call[0], call[1]?.error])).toEqual([
      ['Failed to re-kick a stalled child run', 'tail unavailable'],
      ['Failed to re-kick a stalled child run', 'queue unavailable'],
      ['Re-kicked stalled child run', undefined],
    ]);
  });

  it('WORKFLOW_CHILD_KICK_IDLE_MS sets the threshold, and 0 turns the kick off', async () => {
    vi.spyOn(runtimeLogger, 'warn').mockImplementation(() => {});
    const { list, queue } = childWorld({
      wrun_idle: {
        status: 'running',
        last: { eventType: 'step_created', createdAt: ago(2 * MINUTE) },
      },
    });
    const read = () =>
      Run.readFinishedRunIds(['wrun_idle'], { kickStalled: true });

    // Two minutes idle: under the default five.
    await read();
    expect(queue).not.toHaveBeenCalled();

    vi.stubEnv('WORKFLOW_CHILD_KICK_IDLE_MS', '60000');
    await read();
    expect(queue).toHaveBeenCalledTimes(1);

    vi.stubEnv('WORKFLOW_CHILD_KICK_IDLE_MS', '0');
    list.mockClear();
    await expect(read()).resolves.toEqual([]);
    expect(list).not.toHaveBeenCalled();
    expect(queue).toHaveBeenCalledTimes(1);
  });
});

describe('Run.returnValue outside a workflow', () => {
  it('rejects for a cancelled run', async () => {
    useWorld({
      runs: {
        get: vi.fn().mockResolvedValue({ runId: RUN_ID, status: 'cancelled' }),
      },
    });
    await expect(new Run(RUN_ID).returnValue).rejects.toSatisfy(
      WorkflowRunCancelledError.is
    );
  });

  it('polls outside a workflow, even for a handle with a parent', async () => {
    const output = await dehydrateWorkflowReturnValue('v', RUN_ID, undefined);
    useWorld({
      runs: {
        get: vi.fn(async (_runId: string, { resolveData }) =>
          resolveData === 'none'
            ? { runId: RUN_ID, status: 'completed' }
            : { runId: RUN_ID, status: 'completed', output }
        ),
      },
    });

    await expect(
      new Run(RUN_ID, { parentRunId: 'wrun_parent' }).returnValue
    ).resolves.toBe('v');
  });
});

describe('cancellation resumes a waiting parent', () => {
  const stampedRun = {
    runId: RUN_ID,
    specVersion: 2,
    executionContext: { [CHILD_RUN_COMPLETION_CONTEXT_KEY]: 'wrun_parent' },
  };

  it('Run.cancel()', async () => {
    const create = vi.fn().mockResolvedValue({});
    const world = {
      runs: { get: vi.fn().mockResolvedValue(stampedRun) },
      events: { create },
    };
    useWorld(world);

    await new Run(RUN_ID).cancel();

    expect(notifyParentOfRunCompletion).toHaveBeenCalledExactlyOnceWith(
      world,
      stampedRun,
      'cancelled'
    );
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(notifyParentOfRunCompletion).mock.invocationCallOrder[0]
    );
  });

  it('cancelRun()', async () => {
    const world = {
      runs: { get: vi.fn().mockResolvedValue(stampedRun) },
      events: { create: vi.fn().mockResolvedValue({}) },
    } as unknown as World;

    await cancelRun(world, RUN_ID);

    expect(notifyParentOfRunCompletion).toHaveBeenCalledExactlyOnceWith(
      world,
      stampedRun,
      'cancelled'
    );
  });

  it('cancelRuns() via the batch endpoint, for the runs it cancelled', async () => {
    const world = {
      runs: {
        cancelMany: vi.fn().mockResolvedValue({
          summary: {},
          results: [
            { runId: 'wrun_a', outcome: 'cancelled' },
            { runId: 'wrun_b', outcome: 'already_cancelled' },
            { runId: 'wrun_c', outcome: 'cancelled' },
          ],
        }),
      },
    } as unknown as World;

    await cancelRuns(world, ['wrun_a', 'wrun_b', 'wrun_c']);

    expect(
      vi.mocked(notifyParentOfRunCompletion).mock.calls.map((c) => c[1])
    ).toEqual(['wrun_a', 'wrun_c']);
  });
});
