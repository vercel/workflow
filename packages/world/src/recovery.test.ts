import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Storage } from './interfaces.js';
import type { Queue } from './queue.js';
import {
  singleOrchestratorRunIdOf,
  WorkflowInvokePayloadSchema,
} from './queue.js';
import { reenqueueActiveRuns } from './recovery.js';
import {
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
} from './spec-version.js';

function createRuns(): Storage['runs'] {
  return {
    list: vi.fn(async ({ status }) => {
      const statuses = Array.isArray(status) ? status : status ? [status] : [];
      return {
        data: statuses.includes('pending')
          ? [
              {
                runId: 'wrun_AAA',
                workflowName: 'myWorkflow',
                status: 'pending',
              },
            ]
          : [],
        hasMore: false,
        cursor: null,
      };
    }),
  } as unknown as Storage['runs'];
}

describe('reenqueueActiveRuns', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses WORKFLOW_QUEUE_NAMESPACE for recovered runs', async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'custom');
    const enqueue = vi.fn<Queue['queue']>();

    await reenqueueActiveRuns(createRuns(), enqueue, 'test');

    expect(enqueue).toHaveBeenCalledWith('__custom_wkf_workflow_myWorkflow', {
      runId: 'wrun_AAA',
    });
  });

  it('prefers an explicit namespace over WORKFLOW_QUEUE_NAMESPACE', async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'environment');
    const enqueue = vi.fn<Queue['queue']>();

    await reenqueueActiveRuns(createRuns(), enqueue, 'test', 'explicit');

    expect(enqueue).toHaveBeenCalledWith('__explicit_wkf_workflow_myWorkflow', {
      runId: 'wrun_AAA',
    });
  });

  it("re-enqueues a run to the queue namespace it recorded, not this process's", async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
    const runs = {
      list: vi.fn(async () => ({
        data: [
          // Started by a queue consumer of its own (namespace `agent`).
          {
            runId: 'wrun_OWN',
            workflowName: 'workflow//agent//session',
            status: 'running',
            executionContext: { queueNamespace: 'agent' },
          },
          // Started by the Workflow SDK under another namespace.
          {
            runId: 'wrun_EVE',
            workflowName: 'myWorkflow',
            status: 'running',
            executionContext: { queueNamespace: 'eve' },
          },
          // Recorded nothing (or nothing usable): the default namespace.
          {
            runId: 'wrun_DEF',
            workflowName: 'myWorkflow',
            status: 'pending',
            executionContext: { workflowCoreVersion: '5.0.0' },
          },
          {
            runId: 'wrun_BAD',
            workflowName: 'myWorkflow',
            status: 'pending',
            executionContext: { queueNamespace: 'Not-Valid' },
          },
        ],
        hasMore: false,
        cursor: null,
      })),
    } as unknown as Storage['runs'];
    const enqueue = vi.fn<Queue['queue']>();

    await reenqueueActiveRuns(runs, enqueue, 'test');

    expect(enqueue.mock.calls).toEqual([
      ['__agent_wkf_workflow_workflow//agent//session', { runId: 'wrun_OWN' }],
      ['__eve_wkf_workflow_myWorkflow', { runId: 'wrun_EVE' }],
      ['__wkf_workflow_myWorkflow', { runId: 'wrun_DEF' }],
      ['__wkf_workflow_myWorkflow', { runId: 'wrun_BAD' }],
    ]);
  });

  it("stamps each message with its run's spec version", async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
    const runs = {
      list: vi.fn(async () => ({
        data: [
          {
            runId: 'wrun_NEW',
            workflowName: 'myWorkflow',
            status: 'running',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          },
          {
            runId: 'wrun_OLD',
            workflowName: 'myWorkflow',
            status: 'running',
            specVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
          },
          // No recorded version: no stamp, so the runtime reads the run.
          { runId: 'wrun_NONE', workflowName: 'myWorkflow', status: 'pending' },
        ],
        hasMore: false,
        cursor: null,
      })),
    } as unknown as Storage['runs'];
    const enqueue = vi.fn<Queue['queue']>();

    await reenqueueActiveRuns(runs, enqueue, 'test');

    const messages = enqueue.mock.calls.map(([, message]) => message);
    expect(messages).toEqual([
      { runId: 'wrun_NEW', runSpecVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR },
      {
        runId: 'wrun_OLD',
        runSpecVersion: SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
      },
      { runId: 'wrun_NONE' },
    ]);
    // A World's per-run gate covers the spec 9 run's recovery message only.
    expect(messages.map(singleOrchestratorRunIdOf)).toEqual([
      'wrun_NEW',
      undefined,
      undefined,
    ]);
  });

  it('marks each message as a recovery after the queue lost its messages, and only then', async () => {
    const enqueue = vi.fn<Queue['queue']>();
    await reenqueueActiveRuns(createRuns(), enqueue, 'test', undefined, {
      queueLost: true,
    });
    await reenqueueActiveRuns(createRuns(), enqueue, 'test');
    const messages = enqueue.mock.calls.map(([, message]) => message);
    expect(messages).toEqual([
      { runId: 'wrun_AAA', recovery: true },
      { runId: 'wrun_AAA' },
    ]);
    // The marker survives the orchestrator payload schema, and a malformed
    // one never fails the parse.
    expect(WorkflowInvokePayloadSchema.parse(messages[0])).toMatchObject({
      recovery: true,
    });
    expect(
      WorkflowInvokePayloadSchema.parse({ runId: 'wrun_AAA', recovery: 'yes' })
        .recovery
    ).toBeUndefined();
  });

  it('rejects an invalid default namespace before enqueueing anything', async () => {
    const enqueue = vi.fn<Queue['queue']>();

    await expect(
      reenqueueActiveRuns(createRuns(), enqueue, 'test', 'Not-Valid')
    ).rejects.toThrow();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('recovers runs without logging', async () => {
    // Resuming active runs is what a restart is for, so a successful recovery
    // is not news: this printed on every dev-server restart with work in
    // flight.
    vi.stubEnv('DEBUG', '');
    const spies = (['log', 'debug', 'info', 'warn', 'error'] as const).map(
      (level) => vi.spyOn(console, level).mockImplementation(() => {})
    );

    await reenqueueActiveRuns(createRuns(), vi.fn<Queue['queue']>(), 'test');

    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('reports the recovery under DEBUG', async () => {
    vi.stubEnv('DEBUG', 'workflow:*');
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});

    await reenqueueActiveRuns(createRuns(), vi.fn<Queue['queue']>(), 'test');

    expect(debugSpy.mock.calls.map((args) => args.join(' ')).join('\n')).toBe(
      '[test] Re-enqueued 1 active run(s) on startup'
    );
    debugSpy.mockRestore();
  });

  it('always reports a run it could not re-enqueue', async () => {
    // The other side of the gate: this one leaves a run unresumed, so it must
    // not need DEBUG to be seen.
    vi.stubEnv('DEBUG', '');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const enqueue = vi
      .fn<Queue['queue']>()
      .mockRejectedValue(new Error('nope'));

    await reenqueueActiveRuns(createRuns(), enqueue, 'test');

    expect(
      warnSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    ).toContain('Failed to re-enqueue run wrun_AAA');
    warnSpy.mockRestore();
  });

  it("issues a single list call over ['pending', 'running'] (not one per status)", async () => {
    const runs = createRuns();
    const enqueue = vi.fn<Queue['queue']>();

    await reenqueueActiveRuns(runs, enqueue, 'test');

    // Prior implementation looped over ['pending', 'running'] and called
    // list() once per status. The array-status refactor collapses that
    // to a single call — the world does the fan-out server-side.
    expect(runs.list).toHaveBeenCalledTimes(1);
    expect(runs.list).toHaveBeenCalledWith(
      expect.objectContaining({
        status: ['pending', 'running'],
      })
    );
  });

  describe('with concurrency', () => {
    /** Pages of `size` runs each, `pages` in total, read by cursor. */
    function pagedRuns(pages: number, size: number): Storage['runs'] {
      return {
        list: vi.fn(async ({ pagination }) => {
          const index = pagination?.cursor ? Number(pagination.cursor) : 0;
          return {
            data: Array.from({ length: size }, (_, i) => ({
              runId: `wrun_${index}_${i}`,
              workflowName: 'wf',
              status: 'running',
            })),
            hasMore: index + 1 < pages,
            cursor: index + 1 < pages ? String(index + 1) : null,
          };
        }),
      } as unknown as Storage['runs'];
    }

    it('enqueues every run of every page, at most `concurrency` at once', async () => {
      const concurrency = 3;
      let inFlight = 0;
      let peak = 0;
      const enqueued: string[] = [];
      const enqueue = vi.fn<Queue['queue']>(async (_name, message) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        enqueued.push((message as { runId: string }).runId);
        return { messageId: null };
      });

      await reenqueueActiveRuns(pagedRuns(3, 7), enqueue, 'test', undefined, {
        concurrency,
      });

      expect(enqueued).toHaveLength(3 * 7);
      expect(new Set(enqueued).size).toBe(3 * 7);
      expect(peak).toBe(concurrency);
    });

    it('reads the next page only after the current page is enqueued', async () => {
      const runs = pagedRuns(2, 4);
      let pending = 0;
      const pendingAtList: number[] = [];
      vi.mocked(runs.list).mockImplementation((async (
        params: Parameters<Storage['runs']['list']>[0]
      ) => {
        pendingAtList.push(pending);
        return pagedRuns(2, 4).list(params);
      }) as Storage['runs']['list']);
      const enqueue = vi.fn<Queue['queue']>(async () => {
        pending++;
        await new Promise((resolve) => setTimeout(resolve, 1));
        pending--;
        return { messageId: null };
      });

      await reenqueueActiveRuns(runs, enqueue, 'test', undefined, {
        concurrency: 4,
      });

      expect(pendingAtList).toEqual([0, 0]);
      expect(enqueue).toHaveBeenCalledTimes(8);
    });

    it('keeps enqueuing the rest of a page when one run fails', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const enqueued: string[] = [];
      const enqueue = vi.fn<Queue['queue']>(async (_name, message) => {
        const { runId } = message as { runId: string };
        if (runId === 'wrun_0_1') throw new Error('nope');
        enqueued.push(runId);
        return { messageId: null };
      });

      await reenqueueActiveRuns(pagedRuns(1, 5), enqueue, 'test', undefined, {
        concurrency: 2,
      });

      expect(enqueued.sort()).toEqual([
        'wrun_0_0',
        'wrun_0_2',
        'wrun_0_3',
        'wrun_0_4',
      ]);
      expect(
        warnSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      ).toContain('Failed to re-enqueue run wrun_0_1');
      warnSpy.mockRestore();
    });

    it('asks the storage for pages of `pageSize` runs', async () => {
      const runs = createRuns();

      await reenqueueActiveRuns(
        runs,
        vi.fn<Queue['queue']>(),
        'test',
        undefined,
        {
          pageSize: 100,
        }
      );

      expect(runs.list).toHaveBeenCalledWith(
        expect.objectContaining({
          pagination: { cursor: undefined, limit: 100 },
        })
      );
    });
  });
});
