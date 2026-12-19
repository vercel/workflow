import type { WorkflowRun, World } from '@workflow/world';
import { expect, it, vi } from 'vitest';
import { deserialize, serialize } from '../../serialization/workflow-vm.js';
import { startQuickJSWorkflow } from '../quickjs-runtime.js';
import {
  __resetParkedQuickJSCacheForTests,
  DEFAULT_PARKED_CACHE_MAX_ENTRIES,
  getParkedQuickJSCacheStats,
  getParkedQuickJSSnapshot,
  setParkedQuickJSSnapshot,
  takeLiveVM,
} from './quickjs-parked-cache.js';

const workflowCode = `
  const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')]('pressure');
  globalThis.__private_workflows.set('pressure', async function pressure(input) {
    const first = await step(input);
    return [input.length, first, await step(first)];
  });`;

// Exercise actual WASM heaps. Each wave races three readers per entry,
// resumes once, then parks again until the next wave forces eviction.
it('bounds live VM churn and gives exactly one reader each session', async () => {
  const waves = Number(process.env.QUICKJS_PRESSURE_WAVES ?? 3);
  const budget = 24 * 1024 * 1024;
  vi.stubEnv('WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES', String(budget));
  const world = {} as World;
  const rss: number[] = [];
  let evicted = 0;
  let previous: Array<{ runId: string; alive: () => boolean }> = [];
  try {
    for (let wave = 0; wave < waves; wave++) {
      const current = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const runId = `wrun_pressure_${wave}_${i}`;
          const createdAt = new Date();
          const workflowRun = {
            runId,
            workflowName: 'pressure',
            deploymentId: 'test',
            createdAt,
            startedAt: createdAt,
            status: 'running',
            specVersion: 9,
          } as WorkflowRun;
          const session = await startQuickJSWorkflow({
            workflowRun,
            workflowCode,
            workflowId: 'pressure',
            events: [
              {
                runId,
                eventId: 'start',
                eventType: 'run_created',
                createdAt,
                eventData: { input: serialize(['x'.repeat(32 * 1024)]) },
              },
            ],
          });
          const park = (count: number) => {
            const state = session.parkLive!();
            const candidate = {
              session,
              workflowCode,
              deploymentId: 'test',
              byteLength: session.linearMemoryBytes,
            };
            const accepted = setParkedQuickJSSnapshot(world, runId, {
              data: candidate,
              cachedAtMs: Date.now(),
              eventsSincePersisted: count,
              metadata: {
                ...state,
                eventsCursor: `cursor-${count}`,
                createdAt,
                eventCount: count,
              },
            });
            expect(accepted).toBe(true);
            return candidate;
          };
          const candidate = park(1);
          const claims = await Promise.all(
            Array.from({ length: 3 }, async () => {
              await Promise.resolve();
              return takeLiveVM(world, runId, candidate);
            })
          );
          expect(claims.filter(Boolean)).toEqual([session]);
          const correlationId =
            session.result.suspended!.pendingOperations[0].correlationId;
          await session.resumeLive!(undefined, [
            {
              eventType: 'step_created',
              eventId: 'created',
              correlationId,
              runId,
              createdAt,
              eventData: { stepName: 'pressure' },
            },
            {
              eventType: 'step_completed',
              eventId: 'done',
              correlationId,
              runId,
              createdAt,
              eventData: { result: serialize(runId) },
            },
          ]);
          park(3);
          return { runId, alive: () => session.linearMemoryBytes > 0 };
        })
      );
      const stats = getParkedQuickJSCacheStats(world);
      expect(stats.totalBytes).toBeLessThanOrEqual(budget);
      expect(stats.entries).toBeLessThanOrEqual(
        DEFAULT_PARKED_CACHE_MAX_ENTRIES
      );
      previous = [...previous, ...current].filter((old) => {
        if (getParkedQuickJSSnapshot(world, old.runId)) return true;
        expect(old.alive()).toBe(false);
        evicted++;
        return false;
      });
      expect(previous).toHaveLength(stats.entries);
      rss.push(process.memoryUsage.rss());
    }
    expect(evicted).toBeGreaterThan(0);
    for (const { runId } of previous) {
      const entry = getParkedQuickJSSnapshot(world, runId)!;
      if (!('session' in entry.data)) throw new Error('Expected a live VM');
      const session = takeLiveVM(world, runId, entry.data)!;
      const correlationId =
        session.result.suspended!.pendingOperations[0].correlationId;
      const createdAt = new Date();
      await session.resumeLive!(undefined, [
        {
          eventType: 'step_created',
          eventId: 'second',
          correlationId,
          runId,
          createdAt,
          eventData: { stepName: 'pressure' },
        },
        {
          eventType: 'step_completed',
          eventId: 'complete',
          correlationId,
          runId,
          createdAt,
          eventData: { result: serialize('ok') },
        },
      ]);
      expect(deserialize(session.result.completed!.result)).toEqual([
        32768,
        runId,
        'ok',
      ]);
      session.dispose();
    }
    if (process.env.QUICKJS_PRESSURE_WAVES)
      console.log({
        runs: waves * 8,
        evicted,
        peakRssMiB: Math.round(Math.max(...rss) / 1048576),
        finalRssMiB: Math.round(rss[rss.length - 1] / 1048576),
      });
  } finally {
    __resetParkedQuickJSCacheForTests(world);
    vi.unstubAllEnvs();
  }
  expect(getParkedQuickJSCacheStats(world)).toEqual({
    entries: 0,
    totalBytes: 0,
  });
}, 120_000);
