import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkflowRunFailedError } from '@workflow/errors';
import { mintedSpecVersion } from '@workflow/world';
import { beforeAll, describe, expect, test } from 'vitest';
import type { Run } from '../src/runtime';
import {
  cancelRun,
  getHookByToken,
  getWorld,
  start as rawStart,
  resumeHook,
} from '../src/runtime';
import {
  describeRunError,
  getWorkflowMetadata,
  setupWorld,
  trackRun,
} from './utils';

/**
 * Deliberate reproduction harness for `CORRUPTED_EVENT_LOG`.
 *
 * A corrupted event log needs three things at once: several invocations
 * replaying one run concurrently, at least one write derived from an event load
 * that is missing a committed event, and control flow whose *step count* depends
 * on the missing event. The last one is the amplifier — correlation IDs are
 * positional ordinals of one seeded sequence, so a replay that emits a different
 * number of steps renames every entity after that point and the divergence
 * becomes unrecoverable rather than a benign retry.
 *
 * The `step-storm` and `hook-storm` scenarios supply all three by construction
 * (see `workflows/103_event_log_corruption_repro.ts`). `blocked-branch` parks
 * each branch on a step before its race. `wake-loop` is the sequential shape:
 * one loop racing a reusable hook read against a heartbeat sleep, with the
 * concurrency supplied by the driver's resumes rather than by fan-out, taken
 * from a production run whose replays of one immutable prefix diverged
 * non-deterministically. `dag-runner` is a ready-set scheduler over a fixed
 * DAG whose worker nodes bind a hook (awaiting `getConflict()`) mid-fan-out;
 * it supplies its own concurrency and needs no racing driver, taken from a
 * production runner whose single-writer logs failed to replay. `hook-sleep`
 * is retained as a calibration control: it is the shape that has
 * historically produced a nonzero — but very low, ~0.1% — corruption rate,
 * so its rate is the yardstick the storms are meant to beat.
 *
 * Every non-`completed`, non-`infra` outcome is reported and fails the test, so a
 * corruption shows up loudly and the sticky PR comment can be diffed between a
 * baseline run and a fix run.
 *
 * At its default scale this is a *regression check*, not a rate measurement: a
 * few tens of runs cannot resolve a per-run corruption rate, so a clean run means
 * "the storms did not trip it", not "the rate is below X". Measuring a rate — or
 * comparing one against the `hook-sleep` baseline — needs the soak scale, which
 * is what the `workflow_dispatch` inputs on `event-log-race-repro.yml` exist for.
 * The default is deliberately small because the storms are per-run amplifiers:
 * each run's own `rounds` x `width` fan-out supplies the concurrency, so a
 * regression that the shape can catch at all usually shows up in a handful of
 * runs, and the attempt count buys resolution rather than sensitivity.
 */

const deploymentUrl = process.env.DEPLOYMENT_URL;
if (!deploymentUrl) {
  throw new Error('`DEPLOYMENT_URL` environment variable is not set');
}

const RESULT_PATH = path.resolve(
  process.cwd(),
  'event-log-race-repro-results.json'
);
const STORM_WORKFLOW_FILE = 'workflows/103_event_log_corruption_repro.ts';
const CONTROL_WORKFLOW_FILE = 'workflows/101_hook_sleep_repro.ts';

type Scenario =
  | 'step-storm'
  | 'hook-storm'
  | 'blocked-branch'
  | 'wake-loop'
  | 'dag-runner'
  | 'hook-sleep';

type Outcome =
  | 'completed'
  | 'CORRUPTED_EVENT_LOG'
  | 'USER_ERROR'
  | 'RUNTIME_ERROR'
  | 'stuck'
  | 'other'
  // Harness-side, non-gating outcomes: timing races in the repro driver
  // itself (hook resume vs. the workflow's watchdog budget) and transport
  // errors talking to the deployment. These are NOT event-log regressions,
  // so they are reported but never fail the job. See `infra` handling in
  // `.github/scripts/render-event-log-race-repro-results.js`.
  | 'infra';

interface ReproConfig {
  stepStormAttempts: number;
  hookStormAttempts: number;
  blockedBranchAttempts: number;
  wakeLoopAttempts: number;
  dagRunnerAttempts: number;
  hookSleepAttempts: number;
  concurrency: number;
  /** Wall-clock budget for *launching* attempts. Once it is spent no new
   *  attempt is claimed, in-flight ones are allowed to finish, and whatever
   *  landed is reported. This is what keeps the job inside its own
   *  `timeout-minutes`: a cap that fires before the runner's leaves time to
   *  render the summary, while one that fires after it discards the whole run. */
  budgetMs: number;
  runTimeoutMs: number;
  hookTimeoutMs: number;
  /** Rounds of racing branches per run. More rounds = more chances for a bad
   *  write, and a longer log so a divergence has room to surface. */
  rounds: number;
  /** Racing branches per round. Each one is an independent wake source, so this
   *  is the main dial on how many invocations replay the run at once. */
  width: number;
  watchdogMs: number;
  stepDelayMs: number;
  stepDelayJitterMs: number;
  jitterBuckets: number;
  betweenRoundSleepMs: number;
  reconcileBase: number;
  attrWrites: number;
  /** `step-storm`: cadence of resumes to the never-read poke hook. Each one is
   *  an out-of-band `hook_received` write plus an extra invocation. */
  pokeIntervalMs: number;
  pokeJitterMs: number;
  /** `step-storm`: how many pokes run at the full {@link pokeIntervalMs}
   *  cadence before the pump decays to `pokeIntervalMs * pokeDecayFactor`.
   *
   *  Unbounded, the pump is a pure wall-clock cadence, so a run accumulates
   *  pressure in proportion to how long it takes rather than to the work it
   *  does — and that pressure is not free to carry: every poke appends a
   *  `hook_received` that each of the run's remaining replays re-reads and
   *  re-buffers, so a slow run earns more pokes, which makes it slower. On a
   *  4-core CI runner that ran away to ~270 pokes per run and none of the six
   *  concurrent runs ever finished.
   *
   *  Decaying rather than stopping keeps the loop gain below 1 without leaving
   *  a slow run's later rounds unpressured — a hard stop at this count left the
   *  back half of a 160s CI run with no out-of-band writes at all. The budget is
   *  sized so a healthy 6-round run (35-41 pokes) never reaches it, and the
   *  decayed rate lands a saturated CI run near the ~2.3s effective cadence the
   *  Vercel lane already runs at, where each resume pays a network round trip. */
  pokeMax: number;
  /** Multiplier applied to {@link pokeIntervalMs} once {@link pokeMax} pokes
   *  have been sent. 1 disables the decay and restores the runaway. */
  pokeDecayFactor: number;
  /** `hook-storm`: per-index delay between resumes inside a round's burst. Set
   *  so the burst straddles `watchdogMs` and the straggler count varies. */
  hookResumeStaggerMs: number;
  hookResumeOffsetMs: number;
  /** `blocked-branch`: per-index spacing of the launch step's duration, so a
   *  round's launch completions commit spread out instead of in one batch. */
  launchStaggerMs: number;
  /** `blocked-branch`: delay from a round's hooks existing to the resume
   *  burst. Aim it at the tail of the launch-completion spread — the burst has
   *  to land while a sibling's launch `step_completed` is committing, so a
   *  hook-woken replay can hold a log that ends just before it. */
  resumeBurstOffsetMs: number;
  /** `blocked-branch`: uniform jitter added to the burst offset per round, so
   *  attempts sweep the window instead of betting on one alignment. */
  resumeBurstJitterMs: number;
  /** `blocked-branch`: watchdog for the hook race. Sized to normally LOSE to
   *  the resume burst — the watchdog's role here is to enter a wait entity
   *  into the race (the entity whose ordinal gets stolen), not to fire. */
  blockedBranchWatchdogMs: number;
  /** `wake-loop`: fresh wakes the run processes before it returns. Each one is
   *  a four-step cycle; the run's length in events is roughly proportional. */
  wakeLoopWakes: number;
  /** `wake-loop`: the heartbeat sleep raced against the hook read. The driver
   *  aims part of its wakes at this deadline, so `hook_received` and
   *  `wait_completed` commit next to each other. */
  wakeLoopHeartbeatMs: number;
  /** `wake-loop`: base duration of the cycle's drain step, and the deterministic
   *  spread added to it. Long enough for a heartbeat completion and a wake burst
   *  to land while replays are parked on the step. */
  wakeLoopStepDelayMs: number;
  wakeLoopStepDelayJitterMs: number;
  /** `wake-loop`: bytes every step returns, so replays pay real hydration. */
  wakeLoopStepPayloadBytes: number;
  /** `wake-loop`: every Nth cycle's drain reports more work and the loop runs
   *  another cycle without racing. 0 disables. */
  wakeLoopContinueEvery: number;
  /** `wake-loop`: share of wakes carrying `fresh: true`. A stale wake emits no
   *  step, a fresh one emits four: the step-count amplifier of this shape. */
  wakeLoopFreshRatio: number;
  /** `wake-loop`: share of driver sends that are a burst of `wakeLoopBurstSize`
   *  near-simultaneous resumes instead of one. */
  wakeLoopBurstRatio: number;
  wakeLoopBurstSize: number;
  /** `wake-loop`: gap between driver sends when it is not idling. */
  wakeLoopGapMinMs: number;
  wakeLoopGapMaxMs: number;
  /** `wake-loop`: share of gaps that instead idle for about one heartbeat, so
   *  the next wake lands at the heartbeat deadline. */
  wakeLoopIdleRatio: number;
  /** `wake-loop`: hard cap on cycles per run. */
  wakeLoopMaxCycles: number;
  /** `dag-runner`: nodes in the DAG and how many are in flight at once. The
   *  width sits above the inline step limit so every wave mixes inline and
   *  dispatched steps. */
  dagRunnerNodes: number;
  dagRunnerWidth: number;
  /** `dag-runner`: the node's long step, and the deterministic per-node spread
   *  that makes sibling completions land milliseconds to seconds apart. */
  dagRunnerEvaluateMs: number;
  dagRunnerEvaluateJitterMs: number;
  /** `dag-runner`: the three short bookkeeping steps of a node. */
  dagRunnerShortStepMs: number;
  /** `dag-runner`: every Nth node binds a hook (awaiting `getConflict()`) and
   *  waits for a worker callback. 0 disables. */
  dagRunnerWorkerEvery: number;
  /** `dag-runner`: how long a worker node waits for its callback. */
  dagRunnerWorkerWatchdogMs: number;
  /** `dag-runner`: the driver's delay before answering a worker's hook. */
  dagRunnerWorkerCallbackMs: number;
  /** `dag-runner`: sequential step + bound hook pairs before the DAG. */
  dagRunnerPreludeBinds: number;
  /** `hook-sleep` control knobs. */
  iterations: number;
  sleepMs: number;
  resumeDelayMs: number;
  resumeJitterMs: number;
  sleepBranchWaitCount: number;
  sleepBranchWaitMs: number;
  sleepBranchWaitSpacingMs: number;
  returnOnWake: boolean;
}

interface ReproRunResult {
  attempt: number;
  scenario: Scenario;
  token: string;
  runId?: string;
  outcome: Outcome;
  status?: string;
  errorCode?: string;
  errorMessage?: string;
  errorName?: string;
  durationMs: number;
  dashboardUrl?: string;
  /** The run's spec version, as its row reported it. */
  specVersion?: number;
  /** Diagnostics from the driver: how much racing pressure the attempt actually
   *  applied. A run that corrupts with `stragglers: 0` in every round would mean
   *  the step-count amplifier was not the trigger. */
  pressure?: {
    resumesSent: number;
    resumesFailed: number;
    stragglers?: number;
    /** `wake-loop`: what the driver sent and what the run reported consuming.
     *  A corruption with `bursts: 0` and `idles: 0` would mean neither of the
     *  two collision patterns this scenario aims for was in play. */
    wakeLoop?: {
      fresh: number;
      stale: number;
      bursts: number;
      idles: number;
      cycles?: number;
      heartbeats?: number;
      staleConsumed?: number;
    };
    /** `dag-runner`: worker callbacks the driver answered, and what the run
     *  recorded for its worker nodes. */
    dagRunner?: {
      callbacksSent: number;
      received?: number;
      watchdogs?: number;
      bindsConfirmed?: number;
    };
  };
  /** How far a `stuck` run actually got, read off its event log when the
   *  harness gave up on it. This is the difference between "the run is
   *  progressing, just slower than `runTimeoutMs`" (hundreds of events, a
   *  `step_started` or `hook_received` last) and "the run is dormant" (a
   *  handful of events, nothing recent), and reading a lane without it is
   *  guesswork — the shape that produced this field had six runs reported
   *  `stuck` where the actual fault was the previous scenario starving them. */
  progress?: {
    events: number;
    lastEventType?: string;
    truncated?: boolean;
  };
}

function envNumber(name: string, fallback: number) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBoolean(name: string, fallback: boolean) {
  const raw = process.env[name];
  if (!raw) return fallback;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return fallback;
}

// These are the only copy of the harness' scale. The CI workflow passes its
// `workflow_dispatch` inputs straight through and `envNumber` treats an unset or
// empty variable as absent, so a blank input lands on the value below rather
// than on a second default maintained in YAML.
const config: ReproConfig = {
  stepStormAttempts: envNumber('EVENT_LOG_RACE_REPRO_STEP_STORM_ATTEMPTS', 6),
  hookStormAttempts: envNumber('EVENT_LOG_RACE_REPRO_HOOK_STORM_ATTEMPTS', 6),
  blockedBranchAttempts: envNumber(
    'EVENT_LOG_RACE_REPRO_BLOCKED_BRANCH_ATTEMPTS',
    6
  ),
  wakeLoopAttempts: envNumber('EVENT_LOG_RACE_REPRO_WAKE_LOOP_ATTEMPTS', 6),
  dagRunnerAttempts: envNumber('EVENT_LOG_RACE_REPRO_DAG_RUNNER_ATTEMPTS', 6),
  hookSleepAttempts: envNumber('EVENT_LOG_RACE_REPRO_ATTEMPTS', 2),
  // Cross-run concurrency is throughput only — the race being reproduced is
  // between concurrent replays *within* one run, driven by `rounds`/`width` and
  // the watchdog timings. So this is set to clear the default attempt count in a
  // couple of waves, not to maximize pressure.
  concurrency: envNumber('EVENT_LOG_RACE_REPRO_CONCURRENCY', 8),
  // Headroom, not a target: the default attempt count needs a few minutes, and a
  // budget that fires before the job's `timeout-minutes` is what lets the
  // summary be rendered at all. It has to stay far enough below that cap to
  // absorb the worst case of one in-flight attempt draining its full
  // `runTimeoutMs` after the budget ends (see `testTimeoutMs` below).
  budgetMs: envNumber('EVENT_LOG_RACE_REPRO_BUDGET_MS', 12 * 60_000),
  runTimeoutMs: envNumber('EVENT_LOG_RACE_REPRO_RUN_TIMEOUT_MS', 240_000),
  hookTimeoutMs: envNumber('EVENT_LOG_RACE_REPRO_HOOK_TIMEOUT_MS', 60_000),
  rounds: envNumber('EVENT_LOG_RACE_REPRO_ROUNDS', 6),
  width: envNumber('EVENT_LOG_RACE_REPRO_WIDTH', 8),
  watchdogMs: envNumber('EVENT_LOG_RACE_REPRO_WATCHDOG_MS', 2500),
  stepDelayMs: envNumber('EVENT_LOG_RACE_REPRO_STEP_DELAY_MS', 2200),
  stepDelayJitterMs: envNumber(
    'EVENT_LOG_RACE_REPRO_STEP_DELAY_JITTER_MS',
    250
  ),
  jitterBuckets: envNumber('EVENT_LOG_RACE_REPRO_JITTER_BUCKETS', 5),
  betweenRoundSleepMs: envNumber(
    'EVENT_LOG_RACE_REPRO_BETWEEN_ROUND_SLEEP_MS',
    1000
  ),
  reconcileBase: envNumber('EVENT_LOG_RACE_REPRO_RECONCILE_BASE', 2),
  attrWrites: envNumber('EVENT_LOG_RACE_REPRO_ATTR_WRITES', 1),
  pokeIntervalMs: envNumber('EVENT_LOG_RACE_REPRO_POKE_INTERVAL_MS', 750),
  pokeJitterMs: envNumber('EVENT_LOG_RACE_REPRO_POKE_JITTER_MS', 250),
  pokeMax: envNumber('EVENT_LOG_RACE_REPRO_POKE_MAX', 64),
  pokeDecayFactor: envNumber('EVENT_LOG_RACE_REPRO_POKE_DECAY_FACTOR', 8),
  hookResumeStaggerMs: envNumber(
    'EVENT_LOG_RACE_REPRO_HOOK_RESUME_STAGGER_MS',
    400
  ),
  hookResumeOffsetMs: envNumber(
    'EVENT_LOG_RACE_REPRO_HOOK_RESUME_OFFSET_MS',
    0
  ),
  launchStaggerMs: envNumber('EVENT_LOG_RACE_REPRO_LAUNCH_STAGGER_MS', 300),
  // Default aim: the last launch completes at roughly
  // `stepDelayMs + (width - 1) * launchStaggerMs` after the round's suspension
  // (2200 + 7*300 = 4300ms at the defaults) plus dispatch latency; the jitter
  // sweeps the burst across that tail.
  resumeBurstOffsetMs: envNumber(
    'EVENT_LOG_RACE_REPRO_RESUME_BURST_OFFSET_MS',
    4000
  ),
  resumeBurstJitterMs: envNumber(
    'EVENT_LOG_RACE_REPRO_RESUME_BURST_JITTER_MS',
    1200
  ),
  blockedBranchWatchdogMs: envNumber(
    'EVENT_LOG_RACE_REPRO_BLOCKED_BRANCH_WATCHDOG_MS',
    8000
  ),
  wakeLoopWakes: envNumber('EVENT_LOG_RACE_REPRO_WAKE_LOOP_WAKES', 12),
  wakeLoopHeartbeatMs: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_HEARTBEAT_MS',
    4000
  ),
  wakeLoopStepDelayMs: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_STEP_DELAY_MS',
    600
  ),
  wakeLoopStepDelayJitterMs: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_STEP_DELAY_JITTER_MS',
    500
  ),
  wakeLoopStepPayloadBytes: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_STEP_PAYLOAD_BYTES',
    8192
  ),
  wakeLoopContinueEvery: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_CONTINUE_EVERY',
    5
  ),
  wakeLoopFreshRatio: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_FRESH_RATIO',
    0.5
  ),
  wakeLoopBurstRatio: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_BURST_RATIO',
    0.25
  ),
  wakeLoopBurstSize: envNumber('EVENT_LOG_RACE_REPRO_WAKE_LOOP_BURST_SIZE', 4),
  wakeLoopGapMinMs: envNumber('EVENT_LOG_RACE_REPRO_WAKE_LOOP_GAP_MIN_MS', 200),
  wakeLoopGapMaxMs: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_GAP_MAX_MS',
    1500
  ),
  wakeLoopIdleRatio: envNumber(
    'EVENT_LOG_RACE_REPRO_WAKE_LOOP_IDLE_RATIO',
    0.3
  ),
  wakeLoopMaxCycles: envNumber('EVENT_LOG_RACE_REPRO_WAKE_LOOP_MAX_CYCLES', 80),
  dagRunnerNodes: envNumber('EVENT_LOG_RACE_REPRO_DAG_RUNNER_NODES', 12),
  dagRunnerWidth: envNumber('EVENT_LOG_RACE_REPRO_DAG_RUNNER_WIDTH', 5),
  dagRunnerEvaluateMs: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_EVALUATE_MS',
    1500
  ),
  dagRunnerEvaluateJitterMs: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_EVALUATE_JITTER_MS',
    2500
  ),
  dagRunnerShortStepMs: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_SHORT_STEP_MS',
    150
  ),
  dagRunnerWorkerEvery: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_WORKER_EVERY',
    3
  ),
  dagRunnerWorkerWatchdogMs: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_WORKER_WATCHDOG_MS',
    6000
  ),
  dagRunnerWorkerCallbackMs: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_WORKER_CALLBACK_MS',
    2500
  ),
  dagRunnerPreludeBinds: envNumber(
    'EVENT_LOG_RACE_REPRO_DAG_RUNNER_PRELUDE_BINDS',
    2
  ),
  iterations: envNumber('EVENT_LOG_RACE_REPRO_ITERATIONS', 8),
  sleepMs: envNumber('EVENT_LOG_RACE_REPRO_SLEEP_MS', 5000),
  resumeDelayMs: envNumber('EVENT_LOG_RACE_REPRO_RESUME_DELAY_MS', 15_000),
  resumeJitterMs: envNumber('EVENT_LOG_RACE_REPRO_RESUME_JITTER_MS', 10_000),
  sleepBranchWaitCount: envNumber(
    'EVENT_LOG_RACE_REPRO_SLEEP_BRANCH_WAIT_COUNT',
    2
  ),
  sleepBranchWaitMs: envNumber(
    'EVENT_LOG_RACE_REPRO_SLEEP_BRANCH_WAIT_MS',
    1000
  ),
  sleepBranchWaitSpacingMs: envNumber(
    'EVENT_LOG_RACE_REPRO_SLEEP_BRANCH_WAIT_SPACING_MS',
    250
  ),
  returnOnWake: envBoolean('EVENT_LOG_RACE_REPRO_RETURN_ON_WAKE', true),
};

function stormInput(token: string) {
  return {
    attrWrites: config.attrWrites,
    betweenRoundSleepMs: config.betweenRoundSleepMs,
    jitterBuckets: config.jitterBuckets,
    reconcileBase: config.reconcileBase,
    rounds: config.rounds,
    stepDelayJitterMs: config.stepDelayJitterMs,
    stepDelayMs: config.stepDelayMs,
    token,
    watchdogMs: config.watchdogMs,
    width: config.width,
  };
}

/** Runs started so far; see {@link start}. */
let startedRuns = 0;

/**
 * Starts a run. Every other run sets `speculative` on its input, which the
 * repro workflows pass to `createHook({ allowSpeculativeDecisions })`: the
 * orchestrator then runs ahead of its writes while those hooks are awaited,
 * and replay orders the log by `consumedThrough`. Alternating gives each
 * scenario runs of both behaviours in every lane. A workflow that reads no
 * such field, and a spec 8 run, ignore it.
 */
async function start(
  scenario: Scenario,
  workflowFile: string,
  workflowFn: string,
  workflow: { workflowId: string },
  args: unknown[]
): Promise<Run<unknown>> {
  const speculative = startedRuns++ % 2 === 1;
  const run = await rawStart(
    workflow,
    args.map((arg) =>
      typeof arg === 'object' && arg !== null && !Array.isArray(arg)
        ? { ...arg, speculative }
        : arg
    )
  );
  trackRun(run, {
    testName: `event-log-race-repro:${scenario}`,
    workflowFile,
    workflowFn,
  });
  return run;
}

/** Set once the run reaches a terminal state, so driver pumps stop pushing. */
interface DriverState {
  done: boolean;
  resumesSent: number;
  resumesFailed: number;
}

async function waitForHook(
  token: string,
  runId: string,
  state: DriverState,
  timeoutMs = config.hookTimeoutMs
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline && !state.done) {
    try {
      const hook = await getHookByToken(token);
      if (hook.runId === runId) {
        return hook;
      }
      lastError = new Error(
        `Hook ${token} belonged to ${hook.runId}, expected ${runId}`
      );
    } catch (err) {
      lastError = err;
    }
    await sleep(250);
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Timed out waiting for hook ${token}`);
}

function getDashboardUrl(runId: string): string | undefined {
  const projectSlug = process.env.WORKFLOW_VERCEL_PROJECT_SLUG;
  const env = process.env.WORKFLOW_VERCEL_ENV;
  if (!projectSlug || !env) return undefined;

  const environment = env === 'production' ? 'production' : 'preview';
  return `https://vercel.com/vercel-labs/${projectSlug}/workflows/runs/${runId}?environment=${environment}`;
}

function classifyFailure(errorCode: string | undefined): Outcome {
  if (
    errorCode === 'CORRUPTED_EVENT_LOG' ||
    errorCode === 'USER_ERROR' ||
    errorCode === 'RUNTIME_ERROR'
  ) {
    return errorCode;
  }
  return 'other';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function hasWakeBranch(value: unknown) {
  if (!isRecord(value)) return false;
  const branches = value.branches;
  return (
    Array.isArray(branches) &&
    branches.some((branch) => isRecord(branch) && branch.branch === 'wake')
  );
}

/**
 * Consistency check for one round of a storm ledger. Returns the round's
 * observed straggler count, or the first disagreement found.
 */
function validateStormRound(
  record: unknown,
  index: number
): { error?: string; stragglers?: number } {
  if (!isRecord(record)) {
    return { error: `Round ${index} record was not an object.` };
  }
  if (record.round !== index) {
    return {
      error: `Round ${index} returned unexpected round ${String(record.round)}.`,
    };
  }

  const branches = record.branches;
  if (!Array.isArray(branches) || branches.length !== config.width) {
    return {
      error: `Round ${index} recorded ${Array.isArray(branches) ? branches.length : 'no'} branches instead of ${config.width}.`,
    };
  }

  const stragglers = branches.filter(
    (branch) => isRecord(branch) && branch.winner === 'watchdog'
  ).length;
  if (record.stragglers !== stragglers) {
    return {
      error: `Round ${index} reported ${String(record.stragglers)} stragglers but recorded ${stragglers} watchdog branches.`,
    };
  }
  if (record.reconciled !== config.reconcileBase + stragglers) {
    return {
      error: `Round ${index} reconciled ${String(record.reconciled)} steps instead of ${config.reconcileBase + stragglers}.`,
    };
  }

  return { stragglers };
}

/**
 * Checks the storm ledger for internal consistency. This is the *silent*
 * corruption detector: a run whose replay diverged but still reached
 * `completed` will usually disagree with itself here — a round whose reconcile
 * width does not match its own straggler count, or a missing round/branch.
 */
function validateStormReturn(value: unknown): {
  error?: string;
  stragglers?: number;
} {
  if (!isRecord(value)) {
    return { error: 'Run returned a non-object value.' };
  }

  const ledger = value.ledger;
  if (!Array.isArray(ledger)) {
    return { error: 'Run did not return a ledger.' };
  }
  if (ledger.length !== config.rounds) {
    return {
      error: `Expected ${config.rounds} rounds, got ${ledger.length}.`,
    };
  }

  let stragglers = 0;
  for (const [index, record] of ledger.entries()) {
    const round = validateStormRound(record, index);
    if (round.error) return { error: round.error };
    stragglers += round.stragglers ?? 0;
  }

  return { stragglers };
}

async function pollTerminalRun(
  run: Run<unknown>,
  startedAt: number,
  scenario: Scenario
): Promise<ReproRunResult> {
  const world = await getWorld();
  const deadline = startedAt + config.runTimeoutMs;
  let lastStatus: string | undefined;
  let specVersion: number | undefined;
  const base = {
    attempt: -1,
    scenario,
    token: '',
    runId: run.runId,
    dashboardUrl: getDashboardUrl(run.runId),
  };

  while (Date.now() < deadline) {
    const runData = await world.runs.get(run.runId);
    lastStatus = runData.status;
    specVersion = runData.specVersion;

    if (runData.status === 'completed') {
      return {
        ...base,
        specVersion,
        outcome: 'completed',
        status: runData.status,
        durationMs: Date.now() - startedAt,
      };
    }

    if (runData.status === 'failed') {
      // The machine-readable reason is the plaintext top-level `errorCode`.
      // Reading `error.code` instead misclassifies every real failure as
      // `other` — which is exactly how earlier runs of this job reported
      // corruptions.
      //
      // `errorCode` alone cannot tell two corruptions apart, and telling them
      // apart is the whole point of a job that has to say whether a fix
      // closed *this* class. The divergence text lives in `error`, which
      // world-vercel hands back as un-hydrated bytes, so `describeRunError`
      // hydrates it rather than reading a `.message` that is always
      // `undefined` there.
      const failure = runData as { errorCode?: string; error?: unknown };
      const described = await describeRunError(failure.error, run.runId);
      return {
        ...base,
        specVersion,
        outcome: classifyFailure(failure.errorCode),
        status: runData.status,
        errorCode: failure.errorCode,
        ...described,
        durationMs: Date.now() - startedAt,
      };
    }

    if (runData.status === 'cancelled') {
      return {
        ...base,
        specVersion,
        outcome: 'infra',
        status: runData.status,
        errorCode: 'CANCELLED',
        durationMs: Date.now() - startedAt,
      };
    }

    await sleep(1000);
  }

  // Read how far it got before anything is cancelled, so the artifact says
  // whether this was a slow run or a dormant one. `resolveData: 'none'` keeps
  // it to event metadata: the count and the last type are the whole point, and
  // hydrating payloads for a 300-event storm log is exactly the load this run
  // is already losing to.
  let progress: ReproRunResult['progress'];
  try {
    const events = await world.events.list({
      runId: run.runId,
      resolveData: 'none',
    });
    progress = {
      events: events.data.length,
      lastEventType: events.data.at(-1)?.eventType,
      ...(events.hasMore ? { truncated: true } : {}),
    };
  } catch {
    // Diagnostics only: a run whose log cannot be read is still `stuck`.
  }

  // The harness has given up on this run; the backend has not. Its branches go
  // on waking and replaying, and on the local lanes every replay of every run
  // shares ONE app process, so an abandoned storm keeps consuming the queue for
  // the rest of the job and starves whatever scenario comes next — measured on
  // world-local, where six abandoned `step-storm` runs left the following
  // `hook-storm` unable to create a single hook inside its 60s discovery
  // window, so all six of its runs reported `stuck` having received no hook
  // payload at all. Cancelling makes later replays find a terminal run and
  // stop, so the next scenario starts against an idle backend.
  //
  // Best-effort: a cancel that fails leaves the same starvation this is meant
  // to avoid, which the next scenario's numbers will show. It must not turn a
  // `stuck` classification into a harness error.
  try {
    await cancelRun(world, run.runId, {
      cancelReason: 'event-log-race-repro: abandoned at runTimeoutMs',
    });
  } catch {
    // Ignored by design — see above.
  }

  return {
    ...base,
    specVersion,
    outcome: 'stuck',
    status: lastStatus,
    durationMs: Date.now() - startedAt,
    ...(progress ? { progress } : {}),
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
) {
  const timeout = sleep(timeoutMs).then(() => {
    throw new Error(message);
  });
  return await Promise.race([promise, timeout]);
}

function harnessFailure(
  scenario: Scenario,
  attempt: number,
  token: string,
  startedAt: number,
  err: unknown
): ReproRunResult {
  if (WorkflowRunFailedError.is(err)) {
    return {
      attempt,
      scenario,
      token,
      runId: err.runId,
      outcome: classifyFailure(err.errorCode),
      status: 'failed',
      errorCode: err.errorCode,
      errorMessage: err.message,
      durationMs: Date.now() - startedAt,
      dashboardUrl: getDashboardUrl(err.runId),
    };
  }

  return {
    attempt,
    scenario,
    token,
    // A non-WorkflowRunFailedError thrown in the driver is a transport /
    // harness problem (deployment unreachable, hook never appeared, resume
    // or return-value read timed out), not an event-log regression.
    outcome: 'infra',
    errorCode: 'HARNESS_ERROR',
    errorMessage: err instanceof Error ? err.message : String(err),
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Runs a driver pump alongside the terminal-state poll. The pump keeps applying
 * pressure (hook resumes) for as long as the run is alive, and is torn down as
 * soon as the run is terminal so a pending hook wait cannot outlive it.
 *
 * Pump failures never fail the attempt: a resume racing the hook's disposal is
 * the expected outcome for a branch whose watchdog already fired, and counting
 * those is more useful than treating them as regressions.
 */
async function drive(
  run: Run<unknown>,
  startedAt: number,
  scenario: Scenario,
  pump: (state: DriverState) => Promise<void>
) {
  const state: DriverState = { done: false, resumesFailed: 0, resumesSent: 0 };
  const pumpPromise = pump(state).catch(() => {
    // Swallowed by design — see the note above.
  });
  try {
    return {
      runResult: await pollTerminalRun(run, startedAt, scenario),
      state,
    };
  } finally {
    state.done = true;
    await pumpPromise;
  }
}

async function tryResume(
  state: DriverState,
  hook: Awaited<ReturnType<typeof getHookByToken>>,
  payload: unknown
) {
  state.resumesSent += 1;
  try {
    await resumeHook(hook, payload);
  } catch {
    // A resume landing after the workflow disposed the hook is expected.
    state.resumesFailed += 1;
  }
}

/**
 * `step-storm`: the racing branches settle on their own (a step completion beats
 * or loses to the watchdog), and the driver's only job is to keep resuming the
 * never-read poke hook. Each poke is an out-of-band `hook_received` — a write
 * with no replay snapshot behind it — plus one more invocation replaying the run
 * concurrently with whatever the branches are doing.
 */
async function runStepStormAttempt(attempt: number): Promise<ReproRunResult> {
  const scenario: Scenario = 'step-storm';
  const startedAt = Date.now();
  const token = makeToken(scenario, attempt);

  try {
    const workflow = await getWorkflowMetadata(
      deploymentUrl,
      STORM_WORKFLOW_FILE,
      'stepStormReproWorkflow'
    );
    const run = await start(
      scenario,
      STORM_WORKFLOW_FILE,
      'stepStormReproWorkflow',
      workflow,
      [stormInput(token)]
    );

    const { runResult, state } = await drive(
      run,
      startedAt,
      scenario,
      async (driverState) => {
        const hook = await waitForHook(`${token}:poke`, run.runId, driverState);
        while (!driverState.done) {
          await tryResume(driverState, hook, {
            index: -1,
            round: -1,
            sentAt: Date.now(),
          });
          // Full cadence until the budget is spent, a slower one after — see
          // `pokeMax`. The pump never stops while the run is alive, so a run
          // that outlives its budget still gets out-of-band writes in its
          // later rounds; it just stops being able to bury itself in them.
          const interval =
            driverState.resumesSent >= config.pokeMax
              ? config.pokeIntervalMs * config.pokeDecayFactor
              : config.pokeIntervalMs;
          const jitter =
            config.pokeJitterMs > 0
              ? Math.floor(Math.random() * config.pokeJitterMs)
              : 0;
          await sleep(interval + jitter);
        }
      }
    );

    return await finishStormAttempt(
      run,
      runResult,
      state,
      attempt,
      scenario,
      token
    );
  } catch (err) {
    return harnessFailure(scenario, attempt, token, startedAt, err);
  }
}

/**
 * `hook-storm`: the production shape. Each branch waits for its own hook
 * delivery with a watchdog timeout, so every resume both settles a branch and
 * wakes its own invocation. A round's `width` hooks are all created by one
 * suspension, so waiting for index 0 to exist is enough to know the rest do —
 * the driver then staggers resumes across the watchdog deadline so some branches
 * settle and some straggle, and the reconcile width differs per round.
 */
async function runHookStormAttempt(attempt: number): Promise<ReproRunResult> {
  const scenario: Scenario = 'hook-storm';
  const startedAt = Date.now();
  const token = makeToken(scenario, attempt);

  try {
    const workflow = await getWorkflowMetadata(
      deploymentUrl,
      STORM_WORKFLOW_FILE,
      'hookStormReproWorkflow'
    );
    const run = await start(
      scenario,
      STORM_WORKFLOW_FILE,
      'hookStormReproWorkflow',
      workflow,
      [stormInput(token)]
    );

    const { runResult, state } = await drive(
      run,
      startedAt,
      scenario,
      async (driverState) => {
        for (let round = 0; round < config.rounds; round += 1) {
          if (driverState.done) return;

          // Round `n`'s hooks only exist once round `n - 1` finished, so this
          // wait doubles as the round barrier.
          await waitForHook(`${token}:${round}:0`, run.runId, driverState);
          if (config.hookResumeOffsetMs > 0) {
            await sleep(config.hookResumeOffsetMs);
          }

          await Promise.all(
            Array.from({ length: config.width }, async (_, index) => {
              if (index > 0) {
                await sleep(index * config.hookResumeStaggerMs);
              }
              if (driverState.done) return;
              let hook: Awaited<ReturnType<typeof getHookByToken>>;
              try {
                hook = await waitForHook(
                  `${token}:${round}:${index}`,
                  run.runId,
                  driverState,
                  5000
                );
              } catch {
                // The branch's watchdog already fired and disposed the hook.
                driverState.resumesFailed += 1;
                return;
              }
              await tryResume(driverState, hook, {
                index,
                round,
                sentAt: Date.now(),
              });
            })
          );
        }
      }
    );

    return await finishStormAttempt(
      run,
      runResult,
      state,
      attempt,
      scenario,
      token
    );
  } catch (err) {
    return harnessFailure(scenario, attempt, token, startedAt, err);
  }
}

/**
 * `blocked-branch`: each branch parks on a launch step BEFORE racing its hook
 * against a watchdog, so a hook-woken replay can hold a log that ends just
 * before a sibling's launch completion — that sibling then contributes zero
 * correlation-id draws (not even its watchdog wait), and the woken branch's
 * finalize takes the ordinal a fresher writer gives the sibling's wait. The
 * driver's job is to land the whole resume burst (no stagger — the production
 * shape was near-simultaneous callbacks) at the tail of the round's
 * launch-completion spread, jittered per round so attempts sweep the window.
 */
async function runBlockedBranchAttempt(
  attempt: number
): Promise<ReproRunResult> {
  const scenario: Scenario = 'blocked-branch';
  const startedAt = Date.now();
  const token = makeToken(scenario, attempt);

  try {
    const workflow = await getWorkflowMetadata(
      deploymentUrl,
      STORM_WORKFLOW_FILE,
      'blockedBranchReproWorkflow'
    );
    const run = await start(
      scenario,
      STORM_WORKFLOW_FILE,
      'blockedBranchReproWorkflow',
      workflow,
      [
        {
          ...stormInput(token),
          launchStaggerMs: config.launchStaggerMs,
          watchdogMs: config.blockedBranchWatchdogMs,
        },
      ]
    );

    const { runResult, state } = await drive(
      run,
      startedAt,
      scenario,
      async (driverState) => {
        for (let round = 0; round < config.rounds; round += 1) {
          if (driverState.done) return;

          // Round `n`'s hooks only exist once round `n - 1` finished, so this
          // wait doubles as the round barrier. The hooks are created by the
          // round's first suspension, which is also when the launch steps
          // dispatch — so the burst offset below is measured from (roughly)
          // launch dispatch.
          await waitForHook(`${token}:${round}:0`, run.runId, driverState);
          const jitter =
            config.resumeBurstJitterMs > 0
              ? Math.floor(Math.random() * config.resumeBurstJitterMs)
              : 0;
          await sleep(config.resumeBurstOffsetMs + jitter);
          if (driverState.done) return;

          // One burst, no stagger: every resume both settles a branch and
          // wakes its own invocation, and the invocations' event loads race
          // the last launch completions' commits.
          await Promise.all(
            Array.from({ length: config.width }, async (_, index) => {
              let hook: Awaited<ReturnType<typeof getHookByToken>>;
              try {
                hook = await waitForHook(
                  `${token}:${round}:${index}`,
                  run.runId,
                  driverState,
                  5000
                );
              } catch {
                // The branch's watchdog already fired and disposed the hook.
                driverState.resumesFailed += 1;
                return;
              }
              await tryResume(driverState, hook, {
                index,
                round,
                sentAt: Date.now(),
              });
            })
          );
        }
      }
    );

    return await finishStormAttempt(
      run,
      runResult,
      state,
      attempt,
      scenario,
      token
    );
  } catch (err) {
    return harnessFailure(scenario, attempt, token, startedAt, err);
  }
}

async function finishStormAttempt(
  run: Run<unknown>,
  runResult: ReproRunResult,
  state: DriverState,
  attempt: number,
  scenario: Scenario,
  token: string
): Promise<ReproRunResult> {
  const pressure = {
    resumesFailed: state.resumesFailed,
    resumesSent: state.resumesSent,
  };

  if (runResult.outcome !== 'completed') {
    return { ...runResult, attempt, pressure, scenario, token };
  }

  const returnValue = await withTimeout(
    run.returnValue,
    30_000,
    `Timed out reading return value for run ${run.runId}`
  );
  const validation = validateStormReturn(returnValue);
  if (validation.error) {
    return {
      ...runResult,
      attempt,
      errorCode: 'BAD_STORM_LEDGER',
      errorMessage: validation.error,
      outcome: 'other',
      pressure,
      scenario,
      token,
    };
  }

  return {
    ...runResult,
    attempt,
    pressure: { ...pressure, stragglers: validation.stragglers },
    scenario,
    token,
  };
}

/**
 * Consistency check for a `wake-loop` ledger. A run whose replay diverged but
 * still completed would usually disagree with itself here: a wake counted that
 * no cycle records, or a cycle attributed to a heartbeat the counters never saw.
 */
function validateWakeLoopReturn(value: unknown): { error?: string } {
  if (!isRecord(value)) {
    return { error: 'Run returned a non-object value.' };
  }
  const ledger = value.ledger;
  if (!Array.isArray(ledger)) {
    return { error: 'Run did not return a ledger.' };
  }
  if (ledger.length !== value.cycles) {
    return {
      error: `Run counted ${String(value.cycles)} cycles but recorded ${ledger.length}.`,
    };
  }
  if (value.freshWakes !== config.wakeLoopWakes) {
    return {
      error: `Run processed ${String(value.freshWakes)} fresh wakes instead of ${config.wakeLoopWakes}.`,
    };
  }
  const byCause = (cause: string) =>
    ledger.filter((entry) => isRecord(entry) && entry.cause === cause).length;
  if (byCause('wake') !== value.freshWakes) {
    return {
      error: `Run counted ${String(value.freshWakes)} fresh wakes but recorded ${byCause('wake')} wake cycles.`,
    };
  }
  if (byCause('heartbeat') !== value.heartbeats) {
    return {
      error: `Run counted ${String(value.heartbeats)} heartbeats but recorded ${byCause('heartbeat')} heartbeat cycles.`,
    };
  }
  if (byCause('start') !== 1) {
    return { error: `Run recorded ${byCause('start')} start cycles.` };
  }
  return {};
}

/**
 * `wake-loop`: one sequential loop racing a reusable hook read against a
 * heartbeat sleep (see `wakeLoopReproWorkflow`). The driver is the only source
 * of concurrency: every resume it sends wakes its own invocation, so it sends
 * them the way the production caller did — single wakes at a short random
 * cadence, bursts of several near-simultaneous wakes, and after idle gaps of
 * about one heartbeat, so a `hook_received` commits right next to the
 * heartbeat's `wait_completed`. Half the wakes are stale by default: the run
 * consumes those without emitting a step, so which wake a replay pairs with
 * which race decides how many steps it emits.
 */
async function runWakeLoopAttempt(attempt: number): Promise<ReproRunResult> {
  const scenario: Scenario = 'wake-loop';
  const startedAt = Date.now();
  const token = makeToken(scenario, attempt);

  try {
    const workflow = await getWorkflowMetadata(
      deploymentUrl,
      STORM_WORKFLOW_FILE,
      'wakeLoopReproWorkflow'
    );
    const run = await start(
      scenario,
      STORM_WORKFLOW_FILE,
      'wakeLoopReproWorkflow',
      workflow,
      [
        {
          continueEvery: config.wakeLoopContinueEvery,
          heartbeatMs: config.wakeLoopHeartbeatMs,
          maxCycles: config.wakeLoopMaxCycles,
          stepDelayJitterMs: config.wakeLoopStepDelayJitterMs,
          stepDelayMs: config.wakeLoopStepDelayMs,
          stepPayloadBytes: config.wakeLoopStepPayloadBytes,
          token,
          wakes: config.wakeLoopWakes,
        },
      ]
    );

    let fresh = 0;
    let stale = 0;
    let bursts = 0;
    let idles = 0;
    const { runResult, state } = await drive(
      run,
      startedAt,
      scenario,
      async (driverState) => {
        const hook = await waitForHook(token, run.runId, driverState);
        let seq = 0;
        const send = async () => {
          const isFresh = Math.random() < config.wakeLoopFreshRatio;
          if (isFresh) fresh += 1;
          else stale += 1;
          seq += 1;
          await tryResume(driverState, hook, {
            fresh: isFresh,
            sentAt: Date.now(),
            seq,
          });
        };
        while (!driverState.done) {
          if (Math.random() < config.wakeLoopBurstRatio) {
            bursts += 1;
            await Promise.all(
              Array.from({ length: config.wakeLoopBurstSize }, () => send())
            );
          } else {
            await send();
          }
          if (driverState.done) return;
          if (Math.random() < config.wakeLoopIdleRatio) {
            // Idle for about one heartbeat, so the next wake lands at the
            // heartbeat deadline from either side.
            idles += 1;
            const spread = Math.floor(config.wakeLoopHeartbeatMs * 0.2);
            await sleep(
              config.wakeLoopHeartbeatMs -
                spread +
                Math.floor(Math.random() * 2 * spread)
            );
          } else {
            await sleep(
              config.wakeLoopGapMinMs +
                Math.floor(
                  Math.random() *
                    (config.wakeLoopGapMaxMs - config.wakeLoopGapMinMs)
                )
            );
          }
        }
      }
    );

    const pressure = {
      resumesFailed: state.resumesFailed,
      resumesSent: state.resumesSent,
      wakeLoop: { fresh, stale, bursts, idles },
    };

    if (runResult.outcome !== 'completed') {
      return { ...runResult, attempt, pressure, scenario, token };
    }

    const returnValue = await withTimeout(
      run.returnValue,
      30_000,
      `Timed out reading return value for run ${run.runId}`
    );
    const validation = validateWakeLoopReturn(returnValue);
    if (validation.error) {
      return {
        ...runResult,
        attempt,
        errorCode: 'BAD_WAKE_LOOP_LEDGER',
        errorMessage: validation.error,
        outcome: 'other',
        pressure,
        scenario,
        token,
      };
    }
    const summary = returnValue as {
      cycles: number;
      heartbeats: number;
      staleWakes: number;
    };
    return {
      ...runResult,
      attempt,
      pressure: {
        ...pressure,
        wakeLoop: {
          ...pressure.wakeLoop,
          cycles: summary.cycles,
          heartbeats: summary.heartbeats,
          staleConsumed: summary.staleWakes,
        },
      },
      scenario,
      token,
    };
  } catch (err) {
    return harnessFailure(scenario, attempt, token, startedAt, err);
  }
}

/**
 * Consistency check for a `dag-runner` ledger: every node settled exactly once,
 * every worker node reports a callback outcome, every bind was confirmed.
 */
/** Consistency of one `dag-runner` ledger entry against the nodes seen so far. */
function dagNodeError(entry: unknown, seen: Set<number>): string | undefined {
  if (!isRecord(entry) || typeof entry.node !== 'number') {
    return 'Ledger entry was not a node record.';
  }
  if (seen.has(entry.node)) {
    return `Node ${entry.node} settled twice.`;
  }
  seen.add(entry.node);
  if (entry.worker && entry.callback === 'none') {
    return `Worker node ${entry.node} recorded no callback outcome.`;
  }
  if (!entry.worker && entry.callback !== 'none') {
    return `Non-worker node ${entry.node} recorded a callback outcome.`;
  }
  return undefined;
}

function validateDagRunnerReturn(value: unknown): { error?: string } {
  if (!isRecord(value)) {
    return { error: 'Run returned a non-object value.' };
  }
  const ledger = value.ledger;
  if (!Array.isArray(ledger)) {
    return { error: 'Run did not return a ledger.' };
  }
  if (ledger.length !== config.dagRunnerNodes) {
    return {
      error: `Run settled ${ledger.length} nodes instead of ${config.dagRunnerNodes}.`,
    };
  }
  const nodes = new Set<number>();
  for (const entry of ledger) {
    const error = dagNodeError(entry, nodes);
    if (error) {
      return { error };
    }
  }
  // Every worker node (the workflow's own `worker` predicate, mirrored by
  // `workerNodes` in the driver) binds one hook, on top of the prelude binds.
  const workers = ledger.filter((entry) => isRecord(entry) && entry.worker);
  const expectedBinds = config.dagRunnerPreludeBinds + workers.length;
  if (value.bindsConfirmed !== expectedBinds) {
    return {
      error: `Run confirmed ${String(value.bindsConfirmed)} binds instead of ${expectedBinds}.`,
    };
  }
  return {};
}

/**
 * `dag-runner`: a ready-set scheduler over a fixed DAG (see
 * `dagRunnerReproWorkflow`). The run supplies its own concurrency; the
 * driver's only job is to play the workers, answering each worker node's
 * hook after a fixed delay, the way a queue consumer would call back. Worker
 * hooks are discovered by their `${token}:node:${n}` tokens as the run
 * creates them.
 */
async function runDagRunnerAttempt(attempt: number): Promise<ReproRunResult> {
  const scenario: Scenario = 'dag-runner';
  const startedAt = Date.now();
  const token = makeToken(scenario, attempt);

  try {
    const workflow = await getWorkflowMetadata(
      deploymentUrl,
      STORM_WORKFLOW_FILE,
      'dagRunnerReproWorkflow'
    );
    const run = await start(
      scenario,
      STORM_WORKFLOW_FILE,
      'dagRunnerReproWorkflow',
      workflow,
      [
        {
          evaluateJitterMs: config.dagRunnerEvaluateJitterMs,
          evaluateMs: config.dagRunnerEvaluateMs,
          nodes: config.dagRunnerNodes,
          preludeBinds: config.dagRunnerPreludeBinds,
          shortStepMs: config.dagRunnerShortStepMs,
          token,
          width: config.dagRunnerWidth,
          workerEvery: config.dagRunnerWorkerEvery,
          workerWatchdogMs: config.dagRunnerWorkerWatchdogMs,
        },
      ]
    );

    // Mirrors the workflow's own `worker` predicate in
    // `dagRunnerReproWorkflow` (103_event_log_corruption_repro.ts), which is
    // also what `validateDagRunnerReturn`'s bind count rests on; the three
    // must agree.
    const workerNodes: number[] = [];
    if (config.dagRunnerWorkerEvery > 0) {
      for (let node = 0; node < config.dagRunnerNodes; node += 1) {
        if (
          node % config.dagRunnerWorkerEvery ===
          config.dagRunnerWorkerEvery - 1
        ) {
          workerNodes.push(node);
        }
      }
    }

    let callbacksSent = 0;
    const { runResult, state } = await drive(
      run,
      startedAt,
      scenario,
      async (driverState) => {
        // Nodes are scheduled in order, so their hooks appear in order too.
        // Each worker is answered `workerCallbackMs` after its hook shows up,
        // concurrently with the next one being awaited.
        const pending: Promise<void>[] = [];
        for (const node of workerNodes) {
          if (driverState.done) break;
          const hook = await waitForHook(
            `${token}:node:${node}`,
            run.runId,
            driverState,
            config.runTimeoutMs
          );
          pending.push(
            sleep(config.dagRunnerWorkerCallbackMs).then(async () => {
              if (driverState.done) return;
              callbacksSent += 1;
              await tryResume(driverState, hook, { node, sentAt: Date.now() });
            })
          );
        }
        await Promise.all(pending);
      }
    );

    const pressure = {
      resumesFailed: state.resumesFailed,
      resumesSent: state.resumesSent,
    };

    // A run that did not complete reports only what the driver sent; a
    // completed one adds what the run recorded for its worker nodes below.
    if (runResult.outcome !== 'completed') {
      return {
        ...runResult,
        attempt,
        pressure: { ...pressure, dagRunner: { callbacksSent } },
        scenario,
        token,
      };
    }

    const returnValue = await withTimeout(
      run.returnValue,
      30_000,
      `Timed out reading return value for run ${run.runId}`
    );
    const validation = validateDagRunnerReturn(returnValue);
    if (validation.error) {
      return {
        ...runResult,
        attempt,
        errorCode: 'BAD_DAG_RUNNER_LEDGER',
        errorMessage: validation.error,
        outcome: 'other',
        pressure: { ...pressure, dagRunner: { callbacksSent } },
        scenario,
        token,
      };
    }
    const summary = returnValue as {
      bindsConfirmed: number;
      ledger: Array<{ callback: string }>;
    };
    return {
      ...runResult,
      attempt,
      pressure: {
        ...pressure,
        dagRunner: {
          callbacksSent,
          bindsConfirmed: summary.bindsConfirmed,
          received: summary.ledger.filter((n) => n.callback === 'received')
            .length,
          watchdogs: summary.ledger.filter((n) => n.callback === 'watchdog')
            .length,
        },
      },
      scenario,
      token,
    };
  } catch (err) {
    return harnessFailure(scenario, attempt, token, startedAt, err);
  }
}

/**
 * The calibration control, unchanged in shape from the original harness: a
 * single hook read raced against a single sleep, resumed once after a jittered
 * delay. Kept at low attempt counts purely so each run reports a rate for the
 * one scenario with a known historical baseline (~0.1%).
 */
async function runHookSleepAttempt(attempt: number): Promise<ReproRunResult> {
  const scenario: Scenario = 'hook-sleep';
  const startedAt = Date.now();
  const token = makeToken(scenario, attempt);

  try {
    const workflow = await getWorkflowMetadata(
      deploymentUrl,
      CONTROL_WORKFLOW_FILE,
      'hookSleepReproWorkflow'
    );
    const run = await start(
      scenario,
      CONTROL_WORKFLOW_FILE,
      'hookSleepReproWorkflow',
      workflow,
      [
        {
          iterations: config.iterations,
          returnOnWake: config.returnOnWake,
          sleepBranchWaitCount: config.sleepBranchWaitCount,
          sleepBranchWaitMs: config.sleepBranchWaitMs,
          sleepBranchWaitSpacingMs: config.sleepBranchWaitSpacingMs,
          sleepMs: config.sleepMs,
          token,
        },
      ]
    );

    const { runResult, state } = await drive(
      run,
      startedAt,
      scenario,
      async (driverState) => {
        const hook = await waitForHook(token, run.runId, driverState);
        const jitter =
          config.resumeJitterMs > 0
            ? Math.floor(Math.random() * config.resumeJitterMs)
            : 0;
        await sleep(config.resumeDelayMs + jitter);
        if (driverState.done) return;
        await tryResume(driverState, hook, { attempt, sentAt: Date.now() });
      }
    );

    const pressure = {
      resumesFailed: state.resumesFailed,
      resumesSent: state.resumesSent,
    };

    if (runResult.outcome === 'completed') {
      const returnValue = await withTimeout(
        run.returnValue,
        30_000,
        `Timed out reading return value for run ${run.runId}`
      );
      if (!hasWakeBranch(returnValue)) {
        return {
          ...runResult,
          attempt,
          errorCode: 'NO_WAKE_BRANCH',
          errorMessage: 'Run completed without taking the hook wake branch.',
          // The run completed cleanly but the sleep branch won the race before
          // the resume landed, so the wake branch was never taken. This means
          // the attempt lost its intended coverage, not that the log is wrong.
          outcome: 'infra',
          pressure,
          scenario,
          token,
        };
      }
    }

    return { ...runResult, attempt, pressure, scenario, token };
  } catch (err) {
    return harnessFailure(scenario, attempt, token, startedAt, err);
  }
}

function makeToken(scenario: Scenario, attempt: number) {
  return `event-log-race-${scenario}-${Date.now()}-${attempt}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
) {
  const results: R[] = new Array(items.length);
  let index = 0;

  async function worker() {
    while (index < items.length) {
      // Checked before claiming, never mid-attempt: an attempt that has already
      // started owns a real workflow run, and abandoning it would report a
      // stuck run the harness itself caused.
      if (Date.now() >= launchDeadline) {
        budgetExhausted = true;
        return;
      }
      const currentIndex = index;
      index += 1;
      const item = items[currentIndex];
      if (item === undefined) {
        continue;
      }
      results[currentIndex] = await fn(item);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker())
  );
  return results;
}

function emptyOutcomeCounts(): Record<Outcome, number> {
  return {
    completed: 0,
    CORRUPTED_EVENT_LOG: 0,
    USER_ERROR: 0,
    RUNTIME_ERROR: 0,
    stuck: 0,
    other: 0,
    infra: 0,
  };
}

function summarize(results: ReproRunResult[]) {
  return results.reduce<Record<Outcome, number>>((acc, result) => {
    acc[result.outcome] += 1;
    return acc;
  }, emptyOutcomeCounts());
}

function summarizeByScenario(results: ReproRunResult[]) {
  return results.reduce<Record<Scenario, Record<Outcome, number>>>(
    (acc, result) => {
      acc[result.scenario][result.outcome] += 1;
      return acc;
    },
    {
      'step-storm': emptyOutcomeCounts(),
      'hook-storm': emptyOutcomeCounts(),
      'blocked-branch': emptyOutcomeCounts(),
      'wake-loop': emptyOutcomeCounts(),
      'dag-runner': emptyOutcomeCounts(),
      'hook-sleep': emptyOutcomeCounts(),
    }
  );
}

/** Minimum gap between checkpoint writes. The file is rewritten whole, so this
 *  trades staleness on a kill against re-serializing every landing attempt. */
const CHECKPOINT_INTERVAL_MS = 10_000;

/** Everything that has landed so far, across all scenarios. Attempts push here
 *  as they settle rather than being collected at the end, so a cancelled or
 *  timed-out job still reports the runs it paid for. */
const collected: ReproRunResult[] = [];
const plannedAttempts =
  config.stepStormAttempts +
  config.hookStormAttempts +
  config.blockedBranchAttempts +
  config.wakeLoopAttempts +
  config.dagRunnerAttempts +
  config.hookSleepAttempts;
let overallDeadline = Number.POSITIVE_INFINITY;
let launchDeadline = Number.POSITIVE_INFINITY;
let remainingPlanned = plannedAttempts;
let budgetExhausted = false;
let lastCheckpointAt = 0;

/**
 * The spec version this lane's runs must have: what the lane's World mints,
 * spec 10 by default and `WORKFLOW_SPEC_VERSION` when the lane pins one (set
 * on both the deployment and this runner: a cross-deployment `start()` stamps
 * the lower of the two). Every World this harness races declares the in-band
 * fence and rate limits, so the default cells pin spec 10 too and fail if the
 * default ever stops being spec 10.
 */
const expectedSpecVersion: number = mintedSpecVersion(process.env, {
  inBandFence: true,
  rateLimits: true,
});

function writeResults(results: ReproRunResult[], complete: boolean) {
  fs.writeFileSync(
    RESULT_PATH,
    JSON.stringify(
      {
        completedAt: new Date().toISOString(),
        deploymentUrl,
        expectedSpecVersion,
        // `partial` is the renderer's signal that the distribution below counts
        // fewer runs than were planned, so its rates are still meaningful but
        // its totals are not comparable to a full run's.
        partial: !complete,
        budgetExhausted,
        plannedAttempts,
        config: { ...config, attempts: results.length },
        distribution: summarize(results),
        scenarioDistribution: summarizeByScenario(results),
        results,
      },
      null,
      2
    )
  );
  lastCheckpointAt = Date.now();
}

function recordResult(result: ReproRunResult) {
  collected.push(result);
  if (Date.now() - lastCheckpointAt >= CHECKPOINT_INTERVAL_MS) {
    writeResults(collected, false);
  }
}

async function runScenario(
  attempts: number,
  concurrency: number,
  run: (attempt: number) => Promise<ReproRunResult>
) {
  if (attempts <= 0) {
    return [];
  }
  // Each scenario gets the share of the remaining budget its remaining planned
  // attempts represent, so a truncated run still carries data for every
  // scenario — including the `hook-sleep` control, which runs last and would
  // otherwise be the first thing a single global deadline dropped. A scenario
  // that finishes under its slice hands the surplus to the next one, since the
  // slice is recomputed from the wall-clock left until `overallDeadline`.
  const now = Date.now();
  launchDeadline = Math.min(
    overallDeadline,
    now + ((overallDeadline - now) * attempts) / remainingPlanned
  );
  remainingPlanned -= attempts;
  const attemptNumbers = Array.from(
    { length: attempts },
    (_, index) => index + 1
  );
  return await mapLimit(attemptNumbers, concurrency, async (attempt) => {
    const result = await run(attempt);
    recordResult(result);
    return result;
  });
}

// Derived from the launch budget, not from the attempt count: the budget is
// what actually bounds the run, and the tail is one in-flight attempt draining
// at its own timeout plus the final write. Deriving it from
// `runTimeoutMs * ceil(attempts / concurrency)` instead produces a timeout
// longer than the job's own `timeout-minutes`, so the runner kills the job
// first and no summary is ever rendered.
const testTimeoutMs = config.budgetMs + config.runTimeoutMs + 60_000;

// This harness's failures ARE the signal it exists to produce, and a single
// pass runs for the whole configured budget — never let the CI-wide e2e
// retry (vitest.config.ts) re-run it.
describe('event log race repro', { retry: 0 }, () => {
  beforeAll(() => {
    setupWorld(deploymentUrl);

    // The storms only produce the step-count divergence they exist for when
    // branches land on both sides of the watchdog deadline. If the step delay
    // spread sits entirely under (or over) the watchdog, every branch takes the
    // same path, the reconcile width is constant, and a missing event no longer
    // shifts the correlation-ID sequence.
    const spreadMs =
      config.jitterBuckets > 1
        ? Math.floor(config.jitterBuckets / 2) * config.stepDelayJitterMs
        : 0;
    if (
      config.stepDelayMs + spreadMs <= config.watchdogMs ||
      config.stepDelayMs - spreadMs >= config.watchdogMs
    ) {
      console.warn(
        `[event-log-race-repro] step delay spread (${config.stepDelayMs} ± ${spreadMs}ms) ` +
          `does not straddle watchdogMs (${config.watchdogMs}). Every step-storm ` +
          `branch will take the same path, so the reconcile fan-out width will be ` +
          `constant and the step-count amplifier is disabled.`
      );
    }

    // Same requirement for hook-storm, where the driver's stagger — not a step
    // delay — decides which branches settle before their watchdog.
    const burstSpanMs = (config.width - 1) * config.hookResumeStaggerMs;
    if (config.hookResumeOffsetMs + burstSpanMs <= config.watchdogMs) {
      console.warn(
        `[event-log-race-repro] hook resume burst (offset ${config.hookResumeOffsetMs}ms + ` +
          `span ${burstSpanMs}ms over ${config.width} branches) finishes before ` +
          `watchdogMs (${config.watchdogMs}). Every hook-storm branch will settle, ` +
          `so no branch takes the extra-step recovery path.`
      );
    }

    // blocked-branch: the burst must land inside the launch-completion spread
    // (after the first completion, not after the watchdogs), or no replay can
    // be missing a sibling's completion while holding a woken branch.
    const lastLaunchMs =
      config.stepDelayMs + (config.width - 1) * config.launchStaggerMs;
    if (
      config.resumeBurstOffsetMs + config.resumeBurstJitterMs <=
      config.stepDelayMs
    ) {
      console.warn(
        `[event-log-race-repro] blocked-branch resume burst (offset ${config.resumeBurstOffsetMs}ms ` +
          `+ jitter ${config.resumeBurstJitterMs}ms) always lands before the first launch ` +
          `completion (~${config.stepDelayMs}ms). No branch can be parked on a completion ` +
          `the woken replays are missing.`
      );
    }
    if (
      config.resumeBurstOffsetMs >=
      lastLaunchMs + config.blockedBranchWatchdogMs
    ) {
      console.warn(
        `[event-log-race-repro] blocked-branch resume burst offset (${config.resumeBurstOffsetMs}ms) ` +
          `lands after every watchdog deadline (last launch ~${lastLaunchMs}ms + ` +
          `watchdog ${config.blockedBranchWatchdogMs}ms). Every branch will take the ` +
          `recovery path and the resumes race nothing.`
      );
    }

    // wake-loop: the driver's short cadence has to stay under the heartbeat, or
    // the heartbeat never wins a race and the shape degenerates into a plain
    // hook loop with no `wait_completed` to order against.
    if (config.wakeLoopGapMaxMs >= config.wakeLoopHeartbeatMs) {
      console.warn(
        `[event-log-race-repro] wake-loop gap ceiling (${config.wakeLoopGapMaxMs}ms) is not ` +
          `below its heartbeat (${config.wakeLoopHeartbeatMs}ms). Heartbeats will win ` +
          `most races and wakes will rarely commit next to a wait_completed.`
      );
    }

    // dag-runner: the worker callback has to beat the watchdog, or every
    // worker node takes the watchdog path and the hook is never read.
    if (config.dagRunnerWorkerCallbackMs >= config.dagRunnerWorkerWatchdogMs) {
      console.warn(
        `[event-log-race-repro] dag-runner worker callback delay (${config.dagRunnerWorkerCallbackMs}ms) ` +
          `is not below its watchdog (${config.dagRunnerWorkerWatchdogMs}ms). Every worker ` +
          `node will time out instead of receiving its callback.`
      );
    }
    if (config.dagRunnerWidth <= 3) {
      console.warn(
        `[event-log-race-repro] dag-runner width (${config.dagRunnerWidth}) does not exceed ` +
          `the inline step limit (3), so no wave mixes inline and dispatched steps.`
      );
    }

    const sleepBudgetMs = config.iterations * config.sleepMs;
    const resumeCeilingMs = config.resumeDelayMs + config.resumeJitterMs;
    if (resumeCeilingMs >= sleepBudgetMs) {
      console.warn(
        `[event-log-race-repro] hook-sleep resume ceiling (${resumeCeilingMs}ms) is not ` +
          `below its sleep budget (${sleepBudgetMs}ms). Most control attempts will ` +
          `lose the wake branch and be recorded as infra.`
      );
    }
  });

  test(
    'event log races do not corrupt, stall, or take stale branches',
    { timeout: testTimeoutMs },
    async () => {
      overallDeadline = Date.now() + config.budgetMs;
      // Written up front so a kill before the first checkpoint still produces a
      // file the renderer can report against, rather than nothing at all.
      writeResults(collected, false);

      await runScenario(
        config.stepStormAttempts,
        config.concurrency,
        runStepStormAttempt
      );
      await runScenario(
        config.hookStormAttempts,
        config.concurrency,
        runHookStormAttempt
      );
      await runScenario(
        config.blockedBranchAttempts,
        config.concurrency,
        runBlockedBranchAttempt
      );
      await runScenario(
        config.wakeLoopAttempts,
        config.concurrency,
        runWakeLoopAttempt
      );
      await runScenario(
        config.dagRunnerAttempts,
        config.concurrency,
        runDagRunnerAttempt
      );
      await runScenario(
        config.hookSleepAttempts,
        config.concurrency,
        runHookSleepAttempt
      );

      const results = collected;
      // A budget-exhausted run launched fewer than `plannedAttempts` attempts,
      // so its totals are short of a full run. Stamp it `partial` so the
      // renderer surfaces that (its rates stay valid; its totals do not).
      writeResults(results, !budgetExhausted);
      if (budgetExhausted) {
        console.warn(
          `[event-log-race-repro] launch budget (${config.budgetMs}ms) spent after ` +
            `${results.length} of ${plannedAttempts} planned attempts. Reported rates ` +
            `are still valid; totals are not comparable to a full run.`
        );
      }

      // Only event-log regressions fail the job. `infra` outcomes are
      // harness-side timing races (hook resume vs. watchdog budget) and
      // transport errors — they are recorded and surfaced in the summary, but do
      // not gate, matching `--check` in the renderer script.
      const regressions = results.filter(
        (result) => result.outcome !== 'completed' && result.outcome !== 'infra'
      );
      expect(regressions).toEqual([]);

      // A lane that silently races another spec version than it expects
      // would report a clean result for the wrong orchestrator.
      const offVersion = results.filter(
        (result) =>
          result.specVersion !== undefined &&
          result.specVersion !== expectedSpecVersion
      );
      expect(offVersion).toEqual([]);
      expect(
        results.some((result) => result.specVersion === expectedSpecVersion)
      ).toBe(true);
    }
  );
});
