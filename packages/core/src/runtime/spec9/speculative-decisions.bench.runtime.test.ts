/**
 * What speculative decisions cost a run that is told to stop: a workflow
 * starts short steps until a hook payload says stop, other payloads arrive
 * meanwhile, and every event write takes a fixed time to answer. Per engine,
 * with speculative decisions off and on, on the in-memory World:
 *
 * - the time from the stop payload's commit to `run_completed`'s, and how
 *   many step bodies started in between (p50, p95, p99);
 * - how long the same steps take with no stop, on a short and on a long log,
 *   whose events carry `consumedThrough` when speculative decisions are on;
 * - how long the same steps take, and how many event-write requests they
 *   make, on a World with batch writes and the outcome barrier (as the
 *   Vercel World), with batch writes only, and with neither (as the Local
 *   and Postgres Worlds).
 *
 * `BENCH_BODY_MS` gives each step body a duration; the default of zero
 * leaves the event writes as the only cost. Opt-in, since a timing is not a
 * pass/fail signal on a shared runner:
 *
 *   WORKFLOW_SPECULATIVE_DECISIONS_BENCH=1 pnpm vitest run src/runtime/spec9/speculative-decisions.bench.runtime.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import {
  eventsOf,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'bench-inbox';
/** How long the World takes to answer an event write. */
const WRITE_RESPONSE_MS = 10;
const TRIALS = Number(process.env.BENCH_TRIALS ?? 60);
/** How long a step body takes. Zero leaves the event writes as the only cost. */
const BODY_MS = Number(process.env.BENCH_BODY_MS ?? 0);

const bodyStarts: number[] = [];
registerStepFunction('bench_short', async (n: number) => {
  bodyStarts.push(Date.now());
  if (BODY_MS > 0) await new Promise((r) => setTimeout(r, BODY_MS));
  return n + 1;
});

const code = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("bench_short");
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(limit) {
    const inbox = createHook({ token: ${JSON.stringify(TOKEN)} });
    let stop = false, received = 0;
    (async () => {
      for await (const message of inbox) {
        received++;
        if (message === 'stop') stop = true;
      }
    })();
    let n = 0;
    while (!stop && n < limit) n = await step(n);
    return { n, received };
  }${registerWorkflow()}`;

afterEach(() => {
  vi.unstubAllEnvs();
  setWorld(undefined);
});

type Engine = 'node' | 'quickjs';

async function run(
  engine: Engine,
  speculative: boolean,
  limit: number,
  /** When each payload commits, after the run starts; the last says stop. */
  payloadsAtMs: number[],
  /** What the World offers for event writes; batch writes with the barrier by default. */
  writes: { noBatch?: boolean; batchOutcomeBarrier?: boolean } = {}
) {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', speculative ? '1' : '0');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('WORKFLOW_V2_TIMEOUT_MS', String(60 * 60_000));
  vi.stubEnv('WORKFLOW_REPLAY_TIMEOUT_MS', String(60 * 60_000));
  vi.stubEnv('VERCEL_URL', 'speculative-bench.example.test');
  bodyStarts.length = 0;
  const { world, runId, start } = await setupOrchestratorRun(
    code,
    [limit],
    { createDelayMs: WRITE_RESPONSE_MS, ...writes },
    engine
  );
  let stopAt: number | undefined;
  const timers = payloadsAtMs.map((atMs, index) =>
    setTimeout(async () => {
      const hook = eventsOf(world, 'hook_created')[0];
      if (!hook?.correlationId || eventsOf(world, 'run_completed').length) {
        return;
      }
      const last = index === payloadsAtMs.length - 1;
      const payload = await dehydrateStepReturnValue(
        last ? 'stop' : 'noise',
        runId,
        undefined
      );
      world.appendOutOfBand({
        eventType: 'hook_received',
        runId,
        correlationId: hook.correlationId,
        eventData: { token: TOKEN, payload },
      });
      if (last) stopAt = Date.now();
    }, atMs)
  );
  const startedAt = performance.now();
  await world.deliver(start);
  await world.runUntilIdle();
  const elapsedMs = performance.now() - startedAt;
  for (const timer of timers) clearTimeout(timer);
  expect(eventsOf(world, 'run_failed')).toHaveLength(0);
  const completed = eventsOf(world, 'run_completed')[0];
  const result = (await runResult(world)) as { n: number; received: number };
  return {
    elapsedMs,
    writeCalls: world.createCalls,
    marked: world.events.filter((e) => e.consumedThrough !== undefined).length,
    steps: result.n,
    stopToCompletedMs:
      stopAt === undefined || !completed
        ? undefined
        : new Date(completed.createdAt).getTime() - stopAt,
    bodiesAfterStop:
      stopAt === undefined
        ? undefined
        : bodyStarts.filter((at) => at > (stopAt as number)).length,
  };
}

function percentiles(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;
  return `p50 ${at(0.5)} p95 ${at(0.95)} p99 ${at(0.99)} max ${sorted.at(-1)}`;
}

describe.runIf(process.env.WORKFLOW_SPECULATIVE_DECISIONS_BENCH === '1')(
  'speculative decisions: stop latency and log growth',
  () => {
    it.each([
      { engine: 'node' as const },
      { engine: 'quickjs' as const },
    ])('measures a stop under active payloads ($engine)', async ({
      engine,
    }) => {
      let seed = 0x9e3779b9;
      const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      for (const speculative of [false, true]) {
        await run(engine, speculative, 20, []); // warm-up
        const latency: number[] = [];
        const bodies: number[] = [];
        for (let trial = 0; trial < TRIALS; trial++) {
          // Three payloads the workflow only counts, then the stop.
          const stopAtMs = 60 + Math.floor(random() * 240);
          const noise = [0.2, 0.5, 0.8].map((f) => Math.floor(stopAtMs * f));
          const measured = await run(engine, speculative, 10_000, [
            ...noise,
            stopAtMs,
          ]);
          expect(measured.stopToCompletedMs).toBeDefined();
          latency.push(measured.stopToCompletedMs!);
          bodies.push(measured.bodiesAfterStop!);
        }
        process.stderr.write(
          `[speculative-bench] ${engine} speculative=${speculative} trials=${TRIALS} write-response=${WRITE_RESPONSE_MS}ms\n` +
            `  stop payload -> run_completed (ms): ${percentiles(latency)}\n` +
            `  step bodies started after the stop: ${percentiles(bodies)}\n`
        );
      }
    }, 1_800_000);

    it.each([
      { engine: 'node' as const },
      { engine: 'quickjs' as const },
    ])('measures steps on a short and a long log ($engine)', async ({
      engine,
    }) => {
      for (const speculative of [false, true]) {
        await run(engine, speculative, 20, []); // warm-up
        for (const steps of [24, 250, 2000]) {
          const measured = await run(engine, speculative, steps, []);
          expect(measured.steps).toBe(steps);
          process.stderr.write(
            `[speculative-bench] ${engine} speculative=${speculative} steps=${steps}: ` +
              `${measured.elapsedMs.toFixed(0)} ms, ${(measured.elapsedMs / steps).toFixed(2)} ms/step, ` +
              `${measured.writeCalls} event-write calls, ${measured.marked} marked events\n`
          );
        }
      }
    }, 1_800_000);

    it.each([
      { engine: 'node' as const },
      { engine: 'quickjs' as const },
    ])('measures steps per World write capability ($engine)', async ({
      engine,
    }) => {
      const STEPS = 64;
      const worlds = [
        { name: 'batch writes with the outcome barrier', writes: {} },
        {
          name: 'batch writes without the outcome barrier',
          writes: { batchOutcomeBarrier: false },
        },
        { name: 'no batch writes', writes: { noBatch: true } },
      ];
      for (const { name, writes } of worlds) {
        for (const speculative of [false, true]) {
          await run(engine, speculative, 20, [], writes); // warm-up
          const elapsed: number[] = [];
          const calls: number[] = [];
          for (let trial = 0; trial < TRIALS; trial++) {
            const measured = await run(engine, speculative, STEPS, [], writes);
            expect(measured.steps).toBe(STEPS);
            elapsed.push(Math.round(measured.elapsedMs));
            calls.push(measured.writeCalls);
          }
          process.stderr.write(
            `[speculative-bench] ${engine} ${name} speculative=${speculative} steps=${STEPS} trials=${TRIALS} write-response=${WRITE_RESPONSE_MS}ms body=${BODY_MS}ms\n` +
              `  run (ms): ${percentiles(elapsed)}\n` +
              `  event-write calls: ${percentiles(calls)}\n`
          );
        }
      }
    }, 1_800_000);
  }
);
