/**
 * Benchmark runner measuring the workflow runtime's core latency metrics
 * against a deployed workbench app.
 *
 * Every run is triggered through an in-deployment route (`POST /api/bench` on
 * the workbench app) rather than by calling `start()` from this CI process. The
 * route stamps `clientStart` with the deployment's own clock immediately before
 * `start()`, so the CI runner's request — and its entire path through
 * api.vercel.com — sits OUTSIDE every measured window. As a result none of the
 * metrics below depend on the CI runner's clock or its network path to the
 * proxy; they are computed purely from Vercel-side timestamps.
 *
 * Metrics (all in milliseconds, reported as best/p75/p90/p99; avg is kept in
 * the JSON for reference but not shown in the PR comment):
 *
 * The best (fastest) sample is reported alongside the upper percentiles so
 * warm-start latency (the fast floor) is visible next to the cold-start tail:
 * the workbench deployment cold-starts the `/flow` invocation for a large
 * fraction of runs (bursty, low-traffic), which inflates p75+. Cold starts are
 * kept in the numbers on purpose — they are part of real bursty-workload
 * latency — and the best sample shows what a fully warm trigger looks like.
 *
 * - TTFS  (time to first step): `steps[0].start` (first step body execution,
 *          deployment clock) minus the in-deployment `clientStart` returned by
 *          the trigger route. Because `start()` runs inside the deployment, the
 *          turbo path (no hooks) can exercise the runtime's in-process fast
 *          path; the non-turbo path (a hook registered before the step)
 *          exercises the dispatch path. Both are proxy-independent. TTFS
 *          includes the VQS dispatch hop and any `/flow` cold start (see the
 *          best-sample note above).
 * - STSO  (step-to-step overhead): gap between consecutive step body
 *          executions (`steps[i].start - steps[i-1].end`) in a workflow with
 *          many trivial sequential steps. Both timestamps come from step
 *          bodies on the deployment. Reported split by whether the step
 *          ending the gap was 'inline' (same warm process as the step before
 *          it) or a 'queue-hop' (first step of a fresh process — cold start
 *          or a redispatch after the prior invocation's duration limit) —
 *          the two have very different cost profiles and averaging them
 *          together hides that. The workflow itself tags each step's kind
 *          (see workflows/97_bench.ts's `stepKind`).
 * - Fan-out TTFS/TTLS: the two ends of a single `Promise.all` over many trivial
 *          steps, both anchored on the same in-deployment `clientStart`. TTFS is
 *          the earliest step body to *finish* (`min(step.end) - clientStart`) —
 *          the first branch a caller could observe — and TTLS the latest
 *          (`max(step.end) - clientStart`), when the whole fan-out is joinable.
 *          The step bodies are no-ops, so TTLS - TTFS is the spread the runtime
 *          adds across the fan-out (dispatch + concurrency), not body work.
 *          Reported as separate rows so a change that speeds up the first
 *          branch while stretching the tail is visible instead of averaged out.
 * - WO    (workflow overhead): total time the run spends outside of step
 *          bodies over the whole sequential run, from the in-deployment
 *          `clientStart` to the end of the last step body:
 *          `(lastStep.end - clientStart) - Σ(step durations)`. Measured on the
 *          sequential scenario only — on a single-step workflow WO reduces
 *          algebraically to TTFS.
 *
 * Scenarios (defined in workbench/example/workflows/97_bench.ts):
 *
 * 1. benchStepWorkflow            — 1 no-op step, turbo mode → TTFS (turbo)
 * 2. benchStreamWorkflow          — 1 streaming step, turbo mode → TTFS (turbo)
 * 3. benchHookStreamWorkflow      — hook + 1 step, non-turbo → TTFS (non-turbo)
 * 4. benchSequentialStepsWorkflow — 1020 trivial sequential steps → STSO + WO
 * 5. benchFanOutStepsWorkflow     — Promise.all over 100 trivial steps
 *                                   → Fan-out TTFS + Fan-out TTLS
 *
 * Streaming delivery performance is measured in durabench, not this suite.
 * The streaming-step scenarios above measure TTFS, not chunk delivery latency.
 * Stream correctness remains covered by the E2E suite.
 *
 * Each scenario runs many iterations (env-tunable, see BENCH_* below) so the
 * percentiles are computed from real samples.
 *
 * The backend is selected exactly like the e2e tests (setupWorld): Vercel when
 * WORKFLOW_VERCEL_ENV is set, Postgres when WORKFLOW_TARGET_WORLD is
 * @workflow/world-postgres, local filesystem otherwise. CI runs this file
 * against Vercel only.
 *
 * All timestamps are deployment-side, so the only residual skew is intra-Vercel
 * (between step-runner instances in the same region), NTP-bounded and small
 * relative to the measured values.
 */

import fs from 'node:fs';
import path from 'node:path';
import { eventIdToSlot } from '@workflow/world';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { fetchWithTrustedSources } from '../../../scripts/trusted-sources-headers.mjs';
import { getRun, getWorld } from '../src/runtime';
import { setupWorld } from './utils';

const deploymentUrl = process.env.DEPLOYMENT_URL;
if (!deploymentUrl) {
  throw new Error('`DEPLOYMENT_URL` environment variable is not set');
}

setupWorld(deploymentUrl);

const engine = process.env.BENCH_VM;
if (engine !== undefined && engine !== 'node' && engine !== 'quickjs') {
  throw new Error('BENCH_VM must be node or quickjs');
}

const envInt = (name: string, fallback: number, min = 1): number => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
};

// Iteration counts. The stream/hook scenarios yield one sample per
// iteration; the sequential scenario yields (stepCount - 1) STSO samples per
// iteration, so a single long run already provides solid percentiles.
const STREAM_ITERATIONS = envInt('BENCH_STREAM_ITERATIONS', 30);
const SEQUENTIAL_ITERATIONS = envInt('BENCH_SEQUENTIAL_ITERATIONS', 1);
const SEQUENTIAL_STEP_COUNT = envInt('BENCH_SEQUENTIAL_STEP_COUNT', 1020);
// The fan-out scenario yields exactly one TTFS and one TTLS sample per
// iteration (they are whole-run properties), so it needs several iterations for
// percentiles — but each iteration executes FANOUT_STEP_COUNT steps, so it gets
// fewer than the single-step scenarios to keep the job's wall time bounded.
const FANOUT_ITERATIONS = envInt('BENCH_FANOUT_ITERATIONS', 10);
const FANOUT_STEP_COUNT = envInt('BENCH_FANOUT_STEP_COUNT', 100);
const WARMUP_ITERATIONS = envInt('BENCH_WARMUP_ITERATIONS', 2, 0);

// Methodology version — bump whenever the measurement window changes in a way
// that makes numbers incomparable across runs (e.g. the switch from a
// CI/proxy-inclusive clock to the in-deployment trigger). The PR-comment
// renderer keys baseline deltas on this, so old-methodology baselines on `main`
// are not diffed against new-methodology runs (deltas stay blank until `main`
// has produced a same-version baseline). v2 = in-deployment trigger.
const BENCH_METHODOLOGY_VERSION = 2;

// Per-metric latency targets (ms) rendered as 🟢/🔴 marks in the PR comment.
// Provisional: now that the proxy leg is out of every window, these will be
// re-tightened once a few in-deployment baselines land.
const TTFS_TARGETS = { p75: 200, p90: 300, p99: 600 };

// Guard timeouts so a single stuck run fails fast instead of eating the job.
const RUN_TIMEOUT_MS = envInt('BENCH_RUN_TIMEOUT_MS', 120_000);
// Extra guard time granted per step for the multi-step scenarios (sequential and
// fan-out), on top of RUN_TIMEOUT_MS. Deliberately loose: it exists to kill a
// stuck run, not to assert a per-step budget.
const PER_STEP_TIMEOUT_ALLOWANCE_MS = 2_000;
// Preflight guard: a trivial 1-step run must complete within this window
// before any scenario spends its attempt budget (see beforeAll below).
const PREFLIGHT_TIMEOUT_MS = envInt('BENCH_PREFLIGHT_TIMEOUT_MS', 180_000);
// An iteration can flake on transient network errors; grant each scenario a
// bounded fraction of spare (retry) attempts on top of its iteration count.
const MAX_FAILURE_RATIO = 0.2;
// When a scenario has produced zero successful iterations after this many
// attempts, the target is systematically broken (not flaking) — abort the
// scenario instead of burning the full attempt budget at RUN_TIMEOUT_MS per
// attempt.
const ZERO_SUCCESS_ABORT_ATTEMPTS = 3;

interface BenchStepTiming {
  start: number;
  end: number;
  /** 'queue-hop' if this was the first step body executed in its process
   * (cold start or a fresh dispatch after the prior invocation ended);
   * 'inline' for later steps in the same warm process. Set by the workflow
   * itself (see workflows/97_bench.ts) — ground truth, not inferred. */
  kind: 'inline' | 'queue-hop';
}

interface StreamIterationResult {
  runId: string;
  /** `steps[0].start - clientStart`, both deployment-side clocks. */
  ttfsMs: number;
}

interface SequentialIterationResult {
  runId: string;
  /** Datadog trace id for the `/api/bench` request that started this run, when
   * the deployment's route reports one (older deployments won't). */
  traceId?: string;
  /** STSO gaps preceding an 'inline' step (same warm process as the step
   * before it) — the framework's pure step-to-step overhead. */
  stsoInlineMs: number[];
  /** STSO gaps preceding a 'queue-hop' step (first step of a fresh process:
   * cold start or a redispatch via the queue after the prior invocation's
   * duration limit) — dispatch + reinit overhead, not step-body cost. */
  stsoQueueHopMs: number[];
  /** Whole-run workflow overhead, anchored on the in-deployment clientStart. */
  woMs: number;
}

interface FanOutIterationResult {
  runId: string;
  /** Datadog trace id for the `/api/bench` request that started this run, when
   * the deployment's route reports one. */
  traceId?: string;
  /** `min(step.end) - clientStart`: the first of the parallel steps to finish. */
  fanOutTtfsMs: number;
  /** `max(step.end) - clientStart`: the last of them, i.e. when the whole
   * `Promise.all` is joinable. */
  fanOutTtlsMs: number;
}

/** Response shape of the in-deployment `POST /api/bench` trigger route. */
interface BenchTriggerResponse {
  runId: string;
  /** Date.now() stamped in the route immediately before start(). */
  clientStart: number;
  /** Datadog trace id for this request, when the route reports one. */
  traceId?: string;
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${ms}ms: ${label}`)),
        ms
      );
      // Don't keep the process alive just for the guard.
      timer.unref?.();
    }),
  ]);
}

/**
 * Trigger a benchmark workflow via the in-deployment route so `clientStart` is
 * stamped by the deployment's clock (excluding the CI->ingress request path).
 * Returns the created run id and that anchor.
 */
async function triggerBenchRun(
  workflowFn: string,
  args: unknown[] = [],
  arm?: string
): Promise<BenchTriggerResponse> {
  const response = await fetchWithTrustedSources(`${deploymentUrl}/api/bench`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workflowFn, args, runtime: engine, arm }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `bench trigger for ${workflowFn} failed: ${response.status} ${body.slice(0, 300)}`
    );
  }
  const data = (await response.json()) as Partial<BenchTriggerResponse>;
  if (typeof data.runId !== 'string' || typeof data.clientStart !== 'number') {
    throw new Error(
      `bench trigger for ${workflowFn} returned malformed body: ${JSON.stringify(data)?.slice(0, 200)}`
    );
  }
  return {
    runId: data.runId,
    clientStart: data.clientStart,
    // Optional: a deployment built before the route reported it simply logs
    // the run id without a trace link.
    traceId: typeof data.traceId === 'string' ? data.traceId : undefined,
  };
}

/** Poll a run's return value to completion (the handle polls internally). */
async function getReturnValue(runId: string): Promise<unknown> {
  const run = await getRun(runId);
  return run.returnValue;
}

function timingsFromReturnValue(
  value: unknown,
  runId: string
): BenchStepTiming[] {
  const steps = (value as { steps?: BenchStepTiming[] } | undefined)?.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error(
      `Run ${runId} returned no step timings: ${JSON.stringify(value)?.slice(0, 200)}`
    );
  }
  for (const step of steps) {
    if (typeof step?.start !== 'number' || typeof step?.end !== 'number') {
      throw new Error(
        `Run ${runId} returned malformed step timing: ${JSON.stringify(step)}`
      );
    }
  }
  return steps;
}

/**
 * WO: total time outside of step bodies, from `anchorMs` (the in-deployment
 * clientStart) to the last step body's exit. Clamped at 0 to absorb small
 * intra-Vercel clock skew.
 */
function workflowOverheadMs(
  anchorMs: number,
  steps: BenchStepTiming[]
): number {
  const lastEnd = steps[steps.length - 1].end;
  const inStep = steps.reduce((sum, s) => sum + (s.end - s.start), 0);
  return Math.max(0, lastEnd - anchorMs - inStep);
}

async function runStreamIteration(
  workflowFn: string
): Promise<StreamIterationResult> {
  const { runId, clientStart } = await triggerBenchRun(workflowFn);
  try {
    const returnValue = await withTimeout(
      getReturnValue(runId),
      RUN_TIMEOUT_MS,
      `${workflowFn} returnValue (run ${runId})`
    );
    const steps = timingsFromReturnValue(returnValue, runId);
    return {
      runId,
      // Both timestamps are deployment-side; clamp to absorb tiny skew.
      ttfsMs: Math.max(0, steps[0].start - clientStart),
    };
  } catch (error) {
    (error as Error).message += ` (run ${runId})`;
    throw error;
  }
}

async function runSequentialIteration(
  stepCount: number
): Promise<SequentialIterationResult> {
  const { runId, clientStart, traceId } = await triggerBenchRun(
    'benchSequentialStepsWorkflow',
    [stepCount]
  );
  try {
    const returnValue = await withTimeout(
      getReturnValue(runId),
      RUN_TIMEOUT_MS + stepCount * PER_STEP_TIMEOUT_ALLOWANCE_MS,
      `benchSequentialStepsWorkflow returnValue (run ${runId})`
    );
    const steps = timingsFromReturnValue(returnValue, runId);
    if (steps.length !== stepCount) {
      throw new Error(
        `Run ${runId} returned ${steps.length} step timings, expected ${stepCount}`
      );
    }

    const stsoInlineMs: number[] = [];
    const stsoQueueHopMs: number[] = [];
    for (let i = 1; i < steps.length; i++) {
      const gap = steps[i].start - steps[i - 1].end;
      (steps[i].kind === 'queue-hop' ? stsoQueueHopMs : stsoInlineMs).push(gap);
    }

    return {
      runId,
      traceId,
      stsoInlineMs,
      stsoQueueHopMs,
      woMs: workflowOverheadMs(clientStart, steps),
    };
  } catch (error) {
    (error as Error).message += ` (run ${runId})`;
    throw error;
  }
}

async function runFanOutIteration(
  stepCount: number
): Promise<FanOutIterationResult> {
  const { runId, clientStart, traceId } = await triggerBenchRun(
    'benchFanOutStepsWorkflow',
    [stepCount]
  );
  try {
    const returnValue = await withTimeout(
      getReturnValue(runId),
      RUN_TIMEOUT_MS + stepCount * PER_STEP_TIMEOUT_ALLOWANCE_MS,
      `benchFanOutStepsWorkflow returnValue (run ${runId})`
    );
    const steps = timingsFromReturnValue(returnValue, runId);
    if (steps.length !== stepCount) {
      throw new Error(
        `Run ${runId} returned ${steps.length} step timings, expected ${stepCount}`
      );
    }
    // Both ends of the fan-out come off step-body exit timestamps, so a run
    // whose first branch lands early but whose tail drags reports two different
    // numbers rather than one blended average. Reduced rather than spread into
    // Math.min/max: the step count is env-tunable, and a large fan-out would
    // overflow the argument limit.
    let firstEnd = Number.POSITIVE_INFINITY;
    let lastEnd = Number.NEGATIVE_INFINITY;
    for (const { end } of steps) {
      if (end < firstEnd) firstEnd = end;
      if (end > lastEnd) lastEnd = end;
    }
    return {
      runId,
      traceId,
      // Deployment-side clocks on both sides; clamp to absorb tiny skew.
      fanOutTtfsMs: Math.max(0, firstEnd - clientStart),
      fanOutTtlsMs: Math.max(0, lastEnd - clientStart),
    };
  } catch (error) {
    (error as Error).message += ` (run ${runId})`;
    throw error;
  }
}

/**
 * Runs recorded iterations (plus warmups) sequentially — concurrency would
 * contend on the same deployment and skew latencies. Failed iterations are
 * retried (each scenario gets `extraAttempts` spare attempts on top of the
 * requested iteration count), so a transient failure doesn't zero out or
 * shrink the sample set; the scenario only fails when the attempt budget
 * can't produce the full number of iterations.
 */
async function runScenario<T>(
  name: string,
  iterations: number,
  iteration: () => Promise<T>,
  {
    warmupIterations = WARMUP_ITERATIONS,
    extraAttempts = Math.ceil(iterations * MAX_FAILURE_RATIO),
  }: { warmupIterations?: number; extraAttempts?: number } = {}
): Promise<T[]> {
  for (let i = 0; i < warmupIterations; i++) {
    try {
      await iteration();
    } catch (error) {
      // Warmup failures are non-fatal but worth surfacing.
      console.warn(`[bench] ${name} warmup ${i + 1} failed:`, error);
    }
  }

  const results: T[] = [];
  const failures: Error[] = [];
  const maxAttempts = iterations + extraAttempts;
  let attempts = 0;
  while (results.length < iterations && attempts < maxAttempts) {
    attempts++;
    try {
      results.push(await iteration());
    } catch (error) {
      failures.push(error as Error);
      console.warn(
        `[bench] ${name} attempt ${attempts}/${maxAttempts} failed:`,
        error
      );
      if (results.length === 0 && attempts >= ZERO_SUCCESS_ABORT_ATTEMPTS) {
        throw new Error(
          `${name}: no successful iterations after ${attempts} attempts — target looks systematically broken, aborting scenario; last error: ${(error as Error).message}`
        );
      }
    }
  }

  console.log(
    `[bench] ${name}: ${results.length}/${iterations} iterations succeeded (${attempts} attempts)`
  );
  if (results.length < iterations) {
    throw new Error(
      `${name}: only ${results.length}/${iterations} iterations succeeded after ${attempts} attempts; last error: ${failures[failures.length - 1]?.message}`
    );
  }
  return results;
}

// ============================================================================
// Stats & output
// ============================================================================

interface MetricStats {
  /** Fastest (best) sample — the warm-start floor vs the cold-start tail. */
  best: number;
  /** Mean; kept in the JSON for reference but not shown in the PR comment. */
  avg: number;
  p75: number;
  p90: number;
  p99: number;
  samples: number;
  /** Every sample (ms, ascending), not just the percentiles above: the PR
   * comment diffs the whole STSO distribution against `main`, and
   * percentiles alone hide *how many* samples moved and by how much. */
  raw: number[];
}

interface MetricTargets {
  p75?: number;
  p90?: number;
  p99?: number;
}

function computeStats(samples: number[]): MetricStats {
  if (samples.length === 0) {
    throw new Error('Cannot compute stats over zero samples');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (q: number) =>
    sorted[
      Math.min(sorted.length - 1, Math.ceil((q / 100) * sorted.length) - 1)
    ];
  const round = (v: number) => Math.round(v * 10) / 10;
  return {
    best: round(sorted[0]),
    avg: round(sorted.reduce((sum, v) => sum + v, 0) / sorted.length),
    p75: round(percentile(75)),
    p90: round(percentile(90)),
    p99: round(percentile(99)),
    samples: sorted.length,
    raw: sorted,
  };
}

interface MetricRow extends MetricStats {
  /** Short metric id: ttfs | fanout-ttfs | fanout-ttls | stso | wo */
  metric: string;
  /** Short scenario label; explained via scenario descriptions in the output */
  scenario: string;
  unit: 'ms';
  /** Latency targets rendered as pass/fail marks in the PR comment */
  targets?: MetricTargets;
}

const metricRows: MetricRow[] = [];
const diagnostics: unknown[] = [];

function recordMetric(
  metric: string,
  scenario: string,
  samples: number[],
  targets?: MetricTargets
) {
  if (samples.length === 0) return;
  metricRows.push({
    metric,
    scenario,
    unit: 'ms',
    targets,
    ...computeStats(samples),
  });
}

function getBackend(): string {
  if (process.env.WORKFLOW_BENCH_BACKEND) {
    return process.env.WORKFLOW_BENCH_BACKEND;
  }
  if (process.env.WORKFLOW_VERCEL_ENV) return 'vercel';
  if (process.env.WORKFLOW_TARGET_WORLD?.includes('postgres')) {
    return 'postgres';
  }
  return 'local';
}

// Short scenario labels for the results table; the descriptions are rendered
// as a legend at the bottom of the PR comment.
type Arm = 'node' | 'quickjs' | 'live';
type Probe = {
  at: number;
  rss: number;
  cpuUs: number;
  processStart: number;
  session?: { path: string; heap: number; delivery: string; restoreMs: number };
};
type TrialSample = {
  arm: Arm;
  runId: string;
  metrics: Record<string, number>;
  probes: Probe[];
  historySlots: number[];
};
const orders: Arm[][] = [
  ['node', 'quickjs', 'live'],
  ['live', 'quickjs', 'node'],
  ['quickjs', 'live', 'node'],
  ['node', 'live', 'quickjs'],
  ['live', 'node', 'quickjs'],
  ['quickjs', 'node', 'live'],
];
const trials: Record<string, unknown[]> = {
  benchStepWorkflow: [],
  benchStreamWorkflow: [],
  benchHookStreamWorkflow: [],
  benchFanOutStepsWorkflow: [100],
  benchFrozenTrial: [],
  benchSequentialStepsWorkflow: [1020],
  benchResumeWorkflow: [510],
  benchHookTrial: [],
  benchHistoryTrial: [],
};

async function trial(fn: string, arm: Arm): Promise<TrialSample> {
  const token = `trial-${crypto.randomUUID()}`;
  const { runId, clientStart } = await triggerBenchRun(
    fn,
    fn === 'benchHookTrial' ? [token] : trials[fn],
    arm
  );
  console.log(`start ${fn} ${arm} ${runId}`);
  if (fn === 'benchHookTrial') {
    for (let i = 0; i < 8; i++) {
      // Exceed the default 5s hook linger; timestamp in the trigger route.
      await new Promise((resolve) => setTimeout(resolve, 9000));
      const response = await fetchWithTrustedSources(
        `${deploymentUrl}/api/bench`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hook: token }),
        }
      );
      if (!response.ok)
        throw new Error(`hook ${runId} turn ${i}: ${response.status}`);
    }
  }
  const value = await withTimeout(
    getReturnValue(runId),
    900000,
    `${fn} ${runId}`
  );
  const row = await (await getWorld()).runs.get(runId);
  if (
    row.executionContext?.workflowVm !==
      (arm === 'node' ? 'node' : 'quickjs') ||
    row.executionContext?.benchmarkArm !== arm
  )
    throw new Error(`Unexpected runtime stamp: ${runId} ${arm}`);
  const metrics: Record<string, number> = {};
  const probes: Probe[] = [];
  const historySlots: number[] = [];
  if (fn === 'benchHistoryTrial' || fn === 'benchHookTrial') {
    const turns = value as {
      target?: number;
      turn?: number;
      due: number;
      before?: Probe;
      after: Probe;
    }[];
    if (turns.length !== (fn === 'benchHistoryTrial' ? 6 : 8))
      throw new Error(`Incomplete turns ${runId}`);
    const delays = [];
    for (const { target, turn, before, due, after } of turns) {
      if (before) probes.push(before);
      probes.push(after);
      const delay = Math.max(0, after.at - due);
      if (target)
        metrics[`~${target} events ${turn ? 'repeat' : 'first'} ms`] = delay;
      else delays.push(delay);
    }
    if (delays.length) metrics['hook p75 ms'] = computeStats(delays).p75;
    if (fn === 'benchHistoryTrial') {
      // Verify history after the measured run. No payloads or step inputs.
      let cursor: string | undefined;
      const world = await getWorld();
      for (let page = 0; page < 100 && historySlots.length < 6; page++) {
        const read = await world.events.list({
          runId,
          resolveData: 'none',
          pagination: { sortOrder: 'asc', limit: 1000, cursor },
        });
        for (const event of read.data) {
          if (event.eventType === 'wait_completed')
            historySlots.push(eventIdToSlot(event.eventId) ?? 0);
        }
        if (!read.hasMore || !read.cursor || read.cursor === cursor) break;
        cursor = read.cursor;
      }
      if (
        historySlots.length !== 6 ||
        historySlots.some((slot, i) => slot < (turns[i].target ?? 0))
      )
        throw new Error(`Unexpected resume slots ${historySlots} for ${runId}`);
    }
  } else if (fn === 'benchFrozenTrial' || fn === 'benchResumeWorkflow') {
    const { first, before, after, due } = value as {
      first?: Probe;
      before: Probe;
      after: Probe;
      due?: number;
    };
    if (first) probes.push(first);
    probes.push(before, after);
    if (due) metrics['timer ms'] = Math.max(0, after.at - due);
    else metrics['64 frozen updates ms'] = after.at - before.at;
  } else {
    const steps = timingsFromReturnValue(value, runId);
    if (steps.length !== (trials[fn][0] ?? 1))
      throw new Error(`Incomplete steps ${runId}`);
    if (fn === 'benchSequentialStepsWorkflow') {
      const gaps = steps
        .slice(1)
        .flatMap((s, i) =>
          s.kind === 'inline' ? [s.start - steps[i].end] : []
        );
      metrics['inline p75 ms'] = computeStats(gaps).p75;
      metrics['overhead ms'] = workflowOverheadMs(clientStart, steps);
    } else if (fn === 'benchFanOutStepsWorkflow') {
      metrics['first ms'] = Math.min(...steps.map((s) => s.end)) - clientStart;
      metrics['last ms'] = Math.max(...steps.map((s) => s.end)) - clientStart;
    } else metrics['first ms'] = steps[0].start - clientStart;
  }
  if (probes.length)
    metrics['sampled peak RSS MiB'] =
      Math.max(...probes.map((s) => s.rss)) / 1048576;
  if (Object.values(metrics).some((n) => !Number.isFinite(n)))
    throw new Error(`Invalid timing ${runId}`);
  if (arm !== 'live' && probes.some((p) => p.session?.path === 'live'))
    throw new Error(`Wrong parking policy ${runId}`);
  return { arm, runId, metrics, probes, historySlots };
}

test.runIf(process.env.BENCH_TRIAL === '1')(
  'balanced engine trial',
  { retry: 0, timeout: 315 * 60_000 },
  async () => {
    const blocks = envInt('TRIAL_BLOCKS', 30);
    const summary = (line: string) => {
      console.log(line);
      if (process.env.GITHUB_STEP_SUMMARY)
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
    };
    const file = `trial-${process.env.GITHUB_SHA ?? 'local'}.jsonl`;
    const record = (result: unknown) =>
      fs.appendFileSync(file, `${JSON.stringify(result)}\n`);
    summary(
      'Six concurrent lanes, all six arm orders. One value per independent workflow run. RSS and cumulative CPU are process diagnostics, not per-run usage. Timer delay includes queue delivery.'
    );
    for (const arm of orders[0]) await trial('benchStepWorkflow', arm);
    let incomplete = false;
    for (const fn of Object.keys(trials)) {
      if (
        process.env.TRIAL_ONLY &&
        !process.env.TRIAL_ONLY.split(',').includes(fn)
      )
        continue;
      const samples: TrialSample[] = [];
      // One sequential lane per permutation. Rotate the order within each
      // lane on the next round; each arm occupies each position 10 times.
      await Promise.all(
        orders.slice(0, blocks).map(async (_, lane) => {
          for (let block = lane; block < blocks; block += 6) {
            for (const arm of orders[(lane + Math.floor(block / 6)) % 6]) {
              for (let attempt = 0; attempt < 3; attempt++) {
                try {
                  const sample = await trial(fn, arm);
                  samples.push(sample);
                  record({ fn, block, attempt, ...sample });
                  break;
                } catch (error) {
                  console.error(fn, block, arm, attempt, String(error));
                  record({ fn, block, arm, attempt, error: String(error) });
                }
              }
            }
          }
        })
      );
      summary(
        `\n### ${fn}\n\n|Arm|Independent runs|Metric|p50|p75|p90|\n|---|---:|---|---:|---:|---:|`
      );
      for (const arm of orders[0]) {
        const runs = samples.filter((s) => s.arm === arm);
        if (runs.length !== blocks) incomplete = true;
        if (fn === 'benchHistoryTrial' && runs.length) {
          const ranges = runs[0].historySlots.map((_, i) => {
            const slots = runs.map((r) => r.historySlots[i]);
            return `${Math.min(...slots)}–${Math.max(...slots)}`;
          });
          summary(
            `|${arm}|${runs.length}|Wait completion slots: ${ranges.join(', ')}|—|—|—|`
          );
        }
        for (const name of Object.keys(runs[0]?.metrics ?? {})) {
          const values = runs.map((s) => s.metrics[name]).sort((a, b) => a - b);
          const p = (q: number) =>
            values[Math.ceil(values.length * q) - 1].toFixed(1);
          summary(
            `|${arm}|${runs.length}|${name}|${p(0.5)}|${p(0.75)}|${p(0.9)}|`
          );
        }
        if (
          arm !== 'node' &&
          (fn === 'benchHistoryTrial' || fn === 'benchHookTrial')
        ) {
          const paths: Record<string, number> = {};
          for (const run of runs) {
            const seen = new Set<string>();
            for (const [i, probe] of run.probes.entries()) {
              const session = probe.session;
              const path = !session
                ? 'unknown'
                : seen.has(session.delivery)
                  ? 'same delivery'
                  : session.path;
              if (session) seen.add(session.delivery);
              if (fn === 'benchHistoryTrial' && i % 2 === 0) continue;
              paths[path] = (paths[path] ?? 0) + 1;
            }
          }
          summary(
            `|${arm}|${runs.length}|Resume paths: ${JSON.stringify(paths)}|—|—|—|`
          );
        }
      }
    }
    if (incomplete)
      throw new Error('Incomplete sample count; inspect trial artifact');
  }
);

const SCENARIO_STEP = 'step';
const SCENARIO_TURBO_STREAM = 'stream';
const SCENARIO_HOOK_STREAM = 'hook + stream';
const SCENARIO_SEQUENTIAL = `${SEQUENTIAL_STEP_COUNT} steps`;
const SCENARIO_FANOUT = `Promise.all(${FANOUT_STEP_COUNT} steps)`;
const SCENARIO_DESCRIPTIONS = [
  {
    name: SCENARIO_STEP,
    description:
      'one trivial no-op step, no stream; no hooks, so the run stays in turbo mode (in-process fast path)',
  },
  {
    name: SCENARIO_TURBO_STREAM,
    description:
      'one streaming step; no hooks, so the run stays in turbo mode (in-process fast path)',
  },
  {
    name: SCENARIO_HOOK_STREAM,
    description:
      'registers a hook before one step, which exits turbo mode (dispatch path)',
  },
  {
    name: SCENARIO_SEQUENTIAL,
    description: `${SEQUENTIAL_STEP_COUNT} trivial sequential steps; STSO is measured between consecutive steps in the given step ranges, and WO is the whole-run overhead outside step bodies`,
  },
  {
    name: SCENARIO_FANOUT,
    description: `${FANOUT_STEP_COUNT} trivial no-op steps started together in a single Promise.all; Fan-out TTFS is the first of them to complete and Fan-out TTLS the last, both from the in-deployment clientStart, so their gap is the spread the runtime adds across the fan-out`,
  },
];

// Datadog APM permalink for a trace id. The benchmark deployment exports its
// OTel spans to Datadog, and `/api/bench` returns the trace id of the request
// that started each run.
const DATADOG_TRACE_URL = 'https://app.datadoghq.com/apm/trace/';

/**
 * Datadog APM search for the spans tagged with a given `workflow.run.id`.
 *
 * The permalink above opens the *trigger's* trace, which under the default
 * `WORKFLOW_TRACE_MODE=linked` holds only `workflow.start` plus span links out
 * to the per-invocation trace roots — an entry point to the run rather than the
 * run itself. This search lands straight on the execution spans, which is where
 * an STSO investigation actually goes, so both are logged.
 *
 * Depends on `workflow.run.id` being an indexed span tag in the Datadog org. If
 * it isn't, this returns an empty search and the trace permalink stays the way
 * in; neither link is load-bearing for the benchmark itself.
 */
function datadogRunSearchUrl(runId: string): string {
  const query = encodeURIComponent(`@workflow.run.id:${runId}`);
  return `https://app.datadoghq.com/apm/traces?query=${query}`;
}

// A benchmark failure is a measurement, not a flake — opt out of the CI-wide
// e2e retry (vitest.config.ts) so a regression isn't papered over by a
// second, luckier sample (and scenario runtime isn't doubled).
describe.skipIf(process.env.BENCH_TRIAL === '1')(
  'workflow benchmarks',
  { retry: 0 },
  () => {
    // Preflight: prove the deployment executes workflows (and the trigger route
    // works) before any scenario spends its attempt budget. Without this, a
    // target that accepts run creation but never executes runs (e.g. queue not
    // delivering to the deployment) makes every iteration of every scenario wait
    // out RUN_TIMEOUT_MS, and the job dies at its time limit without a useful
    // error.
    beforeAll(async () => {
      const { runId } = await triggerBenchRun(
        'benchSequentialStepsWorkflow',
        [1]
      );
      try {
        const returnValue = await withTimeout(
          getReturnValue(runId),
          PREFLIGHT_TIMEOUT_MS,
          `preflight run (run ${runId})`
        );
        timingsFromReturnValue(returnValue, runId);
        if (engine) {
          const row = await (await getWorld()).runs.get(runId);
          if (row.executionContext?.workflowVm !== engine) {
            throw new Error(`Deployment did not record ${engine} for ${runId}`);
          }
        }
        console.log(`[bench] preflight ok (run ${runId})`);
      } catch (error) {
        throw new Error(
          `Benchmark preflight failed — the deployment accepted the run but did not execute it to completion; aborting all scenarios. ${(error as Error).message}`
        );
      }
    }, PREFLIGHT_TIMEOUT_MS + 60_000);

    test(
      'scenario: 1 no-op step (turbo)',
      { timeout: 30 * 60_000 },
      async () => {
        const results = await runScenario(
          SCENARIO_STEP,
          STREAM_ITERATIONS,
          () => runStreamIteration('benchStepWorkflow')
        );
        recordMetric(
          'ttfs',
          SCENARIO_STEP,
          results.map((r) => r.ttfsMs),
          TTFS_TARGETS
        );
      }
    );

    test(
      'scenario: 1 streaming step (turbo)',
      { timeout: 30 * 60_000 },
      async () => {
        const results = await runScenario(
          SCENARIO_TURBO_STREAM,
          STREAM_ITERATIONS,
          () => runStreamIteration('benchStreamWorkflow')
        );
        recordMetric(
          'ttfs',
          SCENARIO_TURBO_STREAM,
          results.map((r) => r.ttfsMs),
          TTFS_TARGETS
        );
      }
    );

    test(
      'scenario: hook + 1 step (non-turbo)',
      { timeout: 30 * 60_000 },
      async () => {
        const results = await runScenario(
          SCENARIO_HOOK_STREAM,
          STREAM_ITERATIONS,
          () => runStreamIteration('benchHookStreamWorkflow')
        );
        recordMetric(
          'ttfs',
          SCENARIO_HOOK_STREAM,
          results.map((r) => r.ttfsMs),
          TTFS_TARGETS
        );
      }
    );

    test('scenario: fan-out steps', { timeout: 60 * 60_000 }, async () => {
      const results = await runScenario(
        SCENARIO_FANOUT,
        FANOUT_ITERATIONS,
        () => runFanOutIteration(FANOUT_STEP_COUNT),
        {
          // No warmup: a warmup iteration costs a whole fan-out run, the earlier
          // scenarios already warmed the client and the world, and cold starts
          // are kept in these numbers on purpose (see the file header).
          warmupIterations: 0,
        }
      );
      // Same reason the sequential scenario logs its runs: when a percentile
      // moves, the investigation starts in APM, and the run ids behind these
      // samples are only available here.
      for (const { runId, traceId } of results) {
        console.log(
          `[bench] ${SCENARIO_FANOUT} run ${runId}` +
            (traceId ? ` — trace ${DATADOG_TRACE_URL}${traceId}` : '') +
            ` — spans ${datadogRunSearchUrl(runId)}`
        );
      }
      // No targets: fan-out latency under contention is a new population, and the
      // single-step TTFS targets describe a different shape of run.
      recordMetric(
        'fanout-ttfs',
        SCENARIO_FANOUT,
        results.map((r) => r.fanOutTtfsMs)
      );
      recordMetric(
        'fanout-ttls',
        SCENARIO_FANOUT,
        results.map((r) => r.fanOutTtlsMs)
      );
    });

    test('scenario: sequential steps', { timeout: 60 * 60_000 }, async () => {
      const results = await runScenario(
        SCENARIO_SEQUENTIAL,
        SEQUENTIAL_ITERATIONS,
        () => runSequentialIteration(SEQUENTIAL_STEP_COUNT),
        {
          // No warmup: STSO gaps are measured entirely on the deployment (the
          // other scenarios already warmed the client + world), and a warmup
          // run of this scenario would cost as much as a recorded one.
          warmupIterations: 0,
          // A long run occasionally fails outright (e.g. replay divergence
          // under a large event log); give the default single iteration two
          // spare attempts instead of failing the whole scenario.
          extraAttempts: Math.max(2, Math.ceil(SEQUENTIAL_ITERATIONS * 0.5)),
        }
      );
      // Name the runs behind the STSO histograms in this job's own log, right
      // where they were produced. When a bucket looks wrong the investigation
      // starts in APM, and this saves the usual hunt by deployment id + time
      // window. Logged rather than rendered into the PR comment so it is also
      // there for a local `pnpm bench` and for a run whose comment step never
      // gets to execute.
      for (const { runId, traceId } of results) {
        console.log(
          `[bench] ${SCENARIO_SEQUENTIAL} run ${runId}` +
            (traceId ? ` — trace ${DATADOG_TRACE_URL}${traceId}` : '') +
            ` — spans ${datadogRunSearchUrl(runId)}`
        );
      }
      // Report STSO split by whether the step that ends the gap was 'inline'
      // (same warm process as the step before it — pure framework overhead) or
      // a 'queue-hop' (first step of a fresh process — dispatch + reinit cost).
      // Ground truth from the workflow itself (see workflows/97_bench.ts), not
      // inferred from step index or trace timestamps. No targets yet: the two
      // populations are new, and the old per-index-window targets described a
      // different (index-bucketed) grouping.
      recordMetric(
        'stso',
        `${SCENARIO_SEQUENTIAL} (inline)`,
        results.flatMap((r) => r.stsoInlineMs)
      );
      recordMetric(
        'stso',
        `${SCENARIO_SEQUENTIAL} (queue-hop)`,
        results.flatMap((r) => r.stsoQueueHopMs)
      );
      // WO: whole-run overhead outside step bodies, anchored on the in-deployment
      // clientStart. Measured here rather than on the stream scenarios, where a
      // single step makes WO algebraically identical to TTFS.
      recordMetric(
        'wo',
        SCENARIO_SEQUENTIAL,
        results.map((r) => r.woMs)
      );
    });

    test.runIf((process.env.BENCH_RESUME ?? process.env.BENCH_COMPARE) === '1')(
      'resume after a long prefix',
      { timeout: 600_000 },
      async () => {
        const count = envInt('BENCH_RESUME_STEPS', 510);
        const samples = await runScenario(
          'resume',
          envInt('BENCH_RESUME_ITERATIONS', 3),
          async () => {
            const { runId, traceId } = await triggerBenchRun(
              'benchResumeWorkflow',
              [count]
            );
            const result = (await withTimeout(
              getReturnValue(runId),
              RUN_TIMEOUT_MS,
              `resume (${runId})`
            )) as {
              first: { at: number; cpuUs: number; pid: number; uptime: number };
              before: {
                at: number;
                cpuUs: number;
                pid: number;
                uptime: number;
                rss: number;
              };
              due: number;
              after: { at: number; rss: number };
            };
            const { first, before, due, after } = result;
            const delay = after.at - due;
            if (!Number.isFinite(delay))
              throw new Error(`Invalid resume timing (${runId})`);
            diagnostics.push({ runId, traceId, ...result });
            console.log('[bench] process samples', {
              runId,
              first,
              before,
              after,
            });
            return Math.max(0, delay);
          },
          { warmupIterations: 0 }
        );
        recordMetric('resume', `${count} steps + sleep`, samples);
      }
    );

    afterAll(() => {
      if (metricRows.length === 0) {
        console.warn('[bench] No metrics collected; skipping results file');
        return;
      }
      const appName = process.env.APP_NAME || 'unknown';
      const backend = getBackend();
      const outputPath = path.resolve(
        process.cwd(),
        process.env.BENCH_OUTPUT_FILE ??
          `bench-results-${appName}-${backend}${engine ? `-${engine}` : ''}.json`
      );
      const results = {
        version: 1,
        // Measurement-methodology version; baseline deltas only compare runs
        // with the same value (see annotateWithBaseline in the renderer).
        methodologyVersion: BENCH_METHODOLOGY_VERSION,
        app: appName,
        backend,
        engine,
        diagnostics,
        generatedAt: new Date().toISOString(),
        commit: process.env.GITHUB_SHA || undefined,
        config: {
          streamIterations: STREAM_ITERATIONS,
          sequentialIterations: SEQUENTIAL_ITERATIONS,
          sequentialStepCount: SEQUENTIAL_STEP_COUNT,
          fanoutIterations: FANOUT_ITERATIONS,
          fanoutStepCount: FANOUT_STEP_COUNT,
          warmupIterations: WARMUP_ITERATIONS,
        },
        scenarios: SCENARIO_DESCRIPTIONS,
        metrics: metricRows,
      };
      fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
      console.log(`[bench] Results written to ${outputPath}`);
      console.table(
        metricRows.map(
          ({ metric, scenario, best, avg, p75, p90, p99, samples }) => ({
            metric,
            scenario,
            best,
            avg,
            p75,
            p90,
            p99,
            samples,
          })
        )
      );
    });
  }
);
