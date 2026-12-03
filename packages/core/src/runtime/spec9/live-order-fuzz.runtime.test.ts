// Randomized runs of an agent-shaped workflow on a World that stores
// `consumedThrough` (`./consumption-order.ts`): a pump awaits an inbox hook
// for the whole run and aborts a controller on payloads, while the main loop
// runs steps, fan-outs (partly in other invocations), races, sleeps and
// at-most-once steps. Another writer
// resumes the hook at random times. Each run is compared with a cold replay
// of its committed log: same result (which records when the workflow saw
// each payload and what its clock read), no body run twice, none unrecorded.
// Some QuickJS runs also save and restore VM snapshots between deliveries,
// so a restored heap is compared with the full replay too.
//
// `FUZZ_ROUNDS` and `FUZZ_SEED` widen it; `FUZZ_SUMMARY` names a file that
// gets one line of totals per run.
import { appendFileSync } from 'node:fs';
import {
  type Event,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowArguments,
} from '../../serialization.js';
import { getStepMetadata } from '../../step/get-step-metadata.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  dataOf,
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
} from '../../test-support/orchestrator-harness.js';
import { setWorld } from '../world.js';
import { consumptionOrder } from './consumption-order.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const TOKEN = 'fz-inbox';
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 20);
const SEED = Number(process.env.FUZZ_SEED ?? 1);

let bodies: string[] = [];
registerStepFunction(
  'fz_step',
  async (n: number, ms: number, signal: AbortSignal) => {
    bodies.push(getStepMetadata().stepId);
    if (ms > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        const stop = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener('abort', stop);
        if (signal.aborted) stop();
      });
    }
    return n + 1;
  }
);

registerStepFunction(
  'fz_once',
  Object.assign(
    async (n: number) => {
      bodies.push(getStepMetadata().stepId);
      return n + 1;
    },
    { maxRetries: 0 }
  )
);

// `plan` is a list of ops. The trace records, after every op, how many
// payloads the workflow had seen and what its clock read, so a replay that
// hands it a payload at another point returns something else.
const source = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("fz_step");
  const once = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("fz_once");
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  async function workflow(plan, stopAfter, abortEach) {
    const hook = createHook({ token: ${JSON.stringify(TOKEN)} });
    let controller = new AbortController();
    let stop = false;
    const got = [];
    const trace = [];
    const waiters = [];
    (async () => {
      for await (const payload of hook) {
        got.push(payload.id);
        for (const wake of waiters.splice(0)) wake();
        if (abortEach) { controller.abort(); controller = new AbortController(); }
        if (got.length >= stopAfter) { stop = true; controller.abort(); }
      }
    })();
    let n = 0;
    for (const op of plan) {
      if (stop) break;
      if (op.t === 'step') {
        n = await step(n, op.ms, controller.signal);
      } else if (op.t === 'par') {
        const r = await Promise.all(op.ms.map((ms, i) => step(n + i, ms, controller.signal)));
        n = Math.max(...r);
      } else if (op.t === 'sleep') {
        await sleep(op.ms);
      } else if (op.t === 'watchdog') {
        // Branches that each race a step against a sleep, and run one more
        // step when the sleep wins: which wins decides what is created.
        const r = await Promise.all(op.ms.map(async (ms, i) => {
          const won = await Promise.race([
            step(n + i, ms, controller.signal).then(() => 'step'),
            sleep(op.sleepMs).then(() => 'sleep'),
          ]);
          if (won === 'sleep') await step(n + i, 0, controller.signal);
          return won;
        }));
        n = n + 1;
        trace.push(r.join(','));
      } else if (op.t === 'once') {
        n = await once(n);
      } else if (op.t === 'race') {
        const r = await Promise.race([
          step(n, op.ms, controller.signal).then((v) => ['step', v]),
          new Promise((resolve) => { const at = n; waiters.push(() => resolve(['hook', at])); }),
        ]);
        n = r[1];
        trace.push(r[0]);
      }
      trace.push(got.length, Date.now());
    }
    return [n, got, trace];
  }${registerWorkflow()}`;

/**
 * What must hold of any log's consumption order, whatever the workflow:
 * marks never decrease and sit below their event's slot, a step's creation
 * precedes its outcome, and a hook's creation precedes its payloads.
 */
function orderViolations(events: Event[]): string[] {
  const slot = (e: Event) => Number(e.eventId.slice(5));
  const out: string[] = [];
  let mark = -1;
  for (const e of events) {
    if (e.consumedThrough === undefined) continue;
    if (e.consumedThrough < mark) out.push(`mark decreases at ${slot(e)}`);
    if (e.consumedThrough >= slot(e)) out.push(`mark not below ${slot(e)}`);
    mark = e.consumedThrough;
  }
  const seen = new Set<string>();
  for (const e of consumptionOrder(events)) {
    const id = e.correlationId;
    if (!id) continue;
    const first = !seen.has(id);
    seen.add(id);
    if (
      first &&
      ['step_completed', 'step_failed', 'hook_received'].includes(e.eventType)
    ) {
      out.push(`${e.eventType} at ${slot(e)} precedes its creation`);
    }
  }
  return out;
}

/**
 * A run as `start()` leaves it, with a ULID run id as `start()` mints
 * (replay's clock and correlation ids derive from its timestamp). With
 * `turbo` the first message carries the run's input.
 */
async function setupRun(
  code: string,
  args: unknown[],
  options: ConstructorParameters<typeof AppendOnlyWorld>[0],
  turbo: boolean,
  engine: 'node' | 'quickjs',
  /** Saves a VM snapshot every this many events, and counts the restores. */
  snapshots?: { threshold: number; restores: number }
) {
  const runId = `wrun_${ulid()}`;
  const world = new AppendOnlyWorld(options);
  const input = await dehydrateWorkflowArguments(args, runId, undefined, []);
  const executionContext = {
    workflowVm: engine,
    ...(snapshots ? { snapshotThreshold: snapshots.threshold } : {}),
  };
  world.seedRun({
    runId,
    workflowName: 'workflow',
    deploymentId: 'dpl_test',
    status: 'pending',
    executionContext,
    input,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as WorkflowRun);
  type Snapshots = NonNullable<World['experimental_snapshots']>;
  let saved: Awaited<ReturnType<Snapshots['load']>> = null;
  const store: Snapshots = {
    async save(_id, data, metadata) {
      saved = { data, metadata };
    },
    async load() {
      if (saved && snapshots) snapshots.restores++;
      return saved;
    },
    async delete() {
      saved = null;
    },
  };
  setWorld(
    snapshots
      ? { ...world.asWorld(), experimental_snapshots: store }
      : world.asWorld()
  );
  await workflowEntrypoint(code)(new Request('https://example.test'));
  world.enqueue(ORCHESTRATOR_QUEUE, {
    runId,
    requestedAt: new Date(),
    ...(turbo
      ? {
          runInput: {
            input,
            deploymentId: 'dpl_test',
            workflowName: 'workflow',
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
            executionContext,
          },
        }
      : {}),
  });
  return { world, runId };
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

async function coldReplay(world: AppendOnlyWorld, engine: 'node' | 'quickjs') {
  const cold = new AppendOnlyWorld();
  const liveRun = await world.asWorld().runs.get(world.events[0]!.runId);
  // No snapshot store: the replay reads the whole log.
  const run = {
    ...liveRun,
    executionContext: { workflowVm: engine },
  };
  const terminal = world.events.findIndex(
    (event) => event.eventType === 'run_completed'
  );
  cold.seedLog({ ...run, status: 'running' }, world.events.slice(0, terminal));
  setWorld(cold.asWorld());
  await workflowEntrypoint(source)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(ORCHESTRATOR_QUEUE, { runId: run.runId }));
  await cold.runUntilIdle();
  return cold;
}

beforeEach(() => {
  bodies = [];
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('VERCEL_URL', 'live-order-fuzz.example.test');
  // Every run allows speculative decisions.
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setWorld(undefined);
});

describe('live-order fuzz', () => {
  it(`agrees with a cold replay over ${ROUNDS} random runs`, async () => {
    const random = rng(SEED);
    const pick = (n: number) => Math.floor(random() * n);
    const summary = {
      rounds: 0,
      payloadsConsumed: 0,
      marked: 0,
      moved: 0,
      stops: 0,
      snapshotRestores: 0,
    };
    const failures: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      bodies = [];
      const info = vi.spyOn(runtimeLogger, 'info');
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const plan = Array.from({ length: 6 + pick(14) }, () => {
        const kind = pick(12);
        if (kind < 7) return { t: 'step', ms: pick(3) === 0 ? pick(25) : 0 };
        if (kind < 9) {
          return {
            t: 'par',
            ms: Array.from({ length: 2 + pick(2) }, () => pick(15)),
          };
        }
        if (kind === 9) return { t: 'race', ms: pick(30) };
        if (kind === 10) {
          return pick(2) === 0
            ? { t: 'sleep', ms: 5 + pick(25) }
            : {
                t: 'watchdog',
                ms: Array.from({ length: 2 + pick(3) }, () => 5 + pick(30)),
                sleepMs: 10 + pick(25),
              };
        }
        return { t: 'once' };
      });
      const payloads = 1 + pick(5);
      const stopAfter = pick(3) === 0 ? 99 : 1 + pick(payloads);
      const abortEach = pick(2) === 0;
      const writeMs = pick(25);
      const subscribe = pick(3) !== 0;
      const subscribeDelayMs =
        subscribe && pick(2) === 0 ? pick(20) : undefined;
      // A first delivery as `start()` leaves it: the message carries the
      // run's input, and the delivery starts bodies before `run_started`
      // and their creations commit (turbo).
      const turbo = pick(3) === 0;
      // How many steps of a fan-out run inline; the rest go to other
      // invocations, whose outcomes are another writer's.
      const maxInline = 1 + pick(3);
      vi.stubEnv('WORKFLOW_MAX_INLINE_STEPS', String(maxInline));
      // The engine the run is lived on, and the one it is replayed on:
      // mostly the same, sometimes the other (a run with no stamped engine
      // on a handler that switched).
      const engine = pick(3) === 0 ? ('quickjs' as const) : ('node' as const);
      const replayEngine =
        pick(4) === 0 ? (engine === 'node' ? 'quickjs' : 'node') : engine;
      // A QuickJS run that saves its heap between deliveries and restores
      // it on the next, where the replay reads the whole log.
      const snapshots =
        engine === 'quickjs' && pick(2) === 0
          ? { threshold: 1 + pick(6), restores: 0 }
          : undefined;
      if (snapshots) vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
      const config = {
        turbo,
        maxInline,
        engine,
        replayEngine,
        snapshotThreshold: snapshots?.threshold,
        round,
        plan,
        payloads,
        stopAfter,
        abortEach,
        writeMs,
        subscribe,
        subscribeDelayMs,
      };
      const { world, runId } = await setupRun(
        source,
        [plan, stopAfter, abortEach],
        {
          ...(subscribe ? { subscribe: true } : {}),
          ...(subscribeDelayMs !== undefined ? { subscribeDelayMs } : {}),
          async beforeCreate(data: { eventType: string }) {
            if (writeMs > 0 && data.eventType.startsWith('step_')) {
              await new Promise((r) => setTimeout(r, pick(writeMs + 1)));
            }
          },
        },
        turbo,
        engine,
        snapshots
      );
      const hookId = () =>
        eventsOf(world, 'hook_created').find((e) => dataOf(e)?.token === TOKEN)
          ?.correlationId;
      let done = false;
      const injector = (async () => {
        for (let i = 0; i < payloads && !done; i++) {
          await new Promise((r) => setTimeout(r, 2 + pick(40)));
          if (done || !hookId()) continue;
          if (eventsOf(world, 'run_completed').length > 0) break;
          try {
            world.appendOutOfBand({
              eventType: 'hook_received',
              runId,
              correlationId: hookId(),
              eventData: {
                token: TOKEN,
                payload: await dehydrateStepReturnValue(
                  { id: `m${i}` },
                  runId,
                  undefined
                ),
              },
            } as unknown as Partial<Event>);
            if (!subscribe) world.enqueue(ORCHESTRATOR_QUEUE, { runId });
          } catch {
            // The run ended.
          }
        }
      })();
      await world.runUntilIdle();
      // A payload that lands after the last delivery parked wakes the run.
      for (let i = 0; i < 20; i++) {
        if (eventsOf(world, 'run_completed').length > 0) break;
        if (eventsOf(world, 'run_failed').length > 0) break;
        await new Promise((r) => setTimeout(r, 10));
        world.enqueue(ORCHESTRATOR_QUEUE, { runId });
        await world.runUntilIdle();
      }
      done = true;
      await injector;
      const liveFailed = eventsOf(world, 'run_failed').length;
      const completed = eventsOf(world, 'run_completed').length;
      const live = completed ? await runResult(world) : undefined;
      const started = eventsOf(world, 'step_started').map(
        (e) => e.correlationId
      );
      const stops = info.mock.calls.filter(([m]) =>
        String(m).includes('Run-ahead stopped')
      ).length;
      const corruption = error.mock.calls.filter((call) =>
        call.some((part) => String(part).includes('possibleLogCorruption'))
      ).length;
      const liveBodies = bodies.length;
      const slot = (e: Event) => Number(e.eventId.slice(5));
      const moved = world.events.filter(
        (e, index) =>
          e.eventType === 'hook_received' &&
          world.events
            .slice(index + 1)
            .some(
              (later) =>
                later.consumedThrough !== undefined &&
                later.consumedThrough < slot(e)
            )
      ).length;
      let cold: AppendOnlyWorld | undefined;
      let coldResult: unknown;
      let coldFailed = 0;
      if (completed) {
        cold = await coldReplay(world, replayEngine);
        coldFailed = eventsOf(cold, 'run_failed').length;
        coldResult =
          eventsOf(cold, 'run_completed').length > 0
            ? await runResult(cold)
            : undefined;
      }
      summary.rounds++;
      summary.payloadsConsumed += Array.isArray(live)
        ? (live[1] as unknown[]).length
        : 0;
      summary.marked += world.events.filter(
        (e) => e.consumedThrough !== undefined
      ).length;
      summary.moved += moved;
      summary.stops += stops;
      summary.snapshotRestores += snapshots?.restores ?? 0;
      const violations = orderViolations(world.events);
      // A replay on the engine a run was lived on gives the same result,
      // clock readings included. Across engines the clocks differ (QuickJS
      // advances its own on every event it reads), and so does whether a
      // payload that trails the workflow's last step is delivered before the
      // result is taken. What must match there is every decision: the final
      // count, the winner of each race, how many payloads the workflow had
      // seen after each op, and those payloads themselves.
      const exact = engine === replayEngine;
      const decisions = (result: unknown) => {
        if (!Array.isArray(result)) return undefined;
        const [n, got, trace] = result as [number, unknown[], unknown[]];
        // The trace holds a winner per race, and a count and a clock reading
        // after each op.
        const path: unknown[] = [];
        let seen = 0;
        for (let i = 0; i < trace.length; i++) {
          path.push(trace[i]);
          if (typeof trace[i] === 'number') {
            seen = trace[i] as number;
            i++;
          }
        }
        return { n, path, seen: got.slice(0, seen), trailing: got.slice(seen) };
      };
      const liveDecisions = decisions(live);
      const coldDecisions = decisions(coldResult);
      const trailing = [
        liveDecisions?.trailing ?? [],
        coldDecisions?.trailing ?? [],
      ].sort((a, b) => a.length - b.length);
      const sameResult = exact
        ? JSON.stringify(coldResult) === JSON.stringify(live)
        : liveDecisions !== undefined &&
          coldDecisions !== undefined &&
          JSON.stringify({ ...coldDecisions, trailing: [] }) ===
            JSON.stringify({ ...liveDecisions, trailing: [] }) &&
          // One engine may have taken more of the trailing payloads.
          JSON.stringify(trailing[1]!.slice(0, trailing[0]!.length)) ===
            JSON.stringify(trailing[0]);
      const bad =
        violations.length > 0 ||
        liveFailed > 0 ||
        !completed ||
        coldFailed > 0 ||
        !sameResult ||
        corruption > 0 ||
        new Set(started).size !== started.length ||
        liveBodies !== new Set(started).size ||
        bodies.length !== liveBodies;
      if (bad) {
        failures.push({
          config,
          violations,
          liveFailed,
          completed,
          coldFailed,
          live,
          coldResult,
          corruption,
          stops,
          starts: started.length,
          uniqueStarts: new Set(started).size,
          liveBodies,
          bodiesAfterCold: bodies.length,
          log: world.events.map(
            (e) =>
              `${slot(e)}:${e.eventType}${e.consumedThrough !== undefined ? `@${e.consumedThrough}` : ''}`
          ),
        });
      }
      info.mockRestore();
      error.mockRestore();
      setWorld(undefined);
    }
    if (process.env.FUZZ_SUMMARY) {
      appendFileSync(
        process.env.FUZZ_SUMMARY,
        `${JSON.stringify({ seed: SEED, ...summary, failed: failures.length })}\n`
      );
    }
    if (failures.length > 0) {
      // biome-ignore lint/suspicious/noConsole: the failing cases, to reproduce
      console.log(JSON.stringify(failures.slice(0, 2), null, 1));
    }
    expect(failures).toHaveLength(0);
  }, 600_000);
});
