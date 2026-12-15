import { globalSingleton } from '@workflow/utils';
import { envNumber } from '@workflow/world';
import { runtimeLogger } from '../logger.js';
import { recordsWorkflowVm } from './vm-mode.js';

// Maximum number of queue delivery attempts before the handler gives up and
// gracefully fails the run/step. This must be bounded under the VQS message
// max visibility window (24 hours) so that our handler-side failure path
// reliably executes before VQS expires the message.
//
// The effective wall-clock survival depends on the per-redelivery backoff: the
// `retry-after` the handler returns (see world-vercel
// `getHandlerErrorRetryAfterSeconds`) fed through VQS `calculateBackoffDelay`.
// VQS uses our value for the first 32 attempts (clamped to [5s, 900s]) then
// applies its own exponential growth, every hop hard-capped at the SQS limit
// of 900s. With the backoff ramping toward that 900s ceiling (reached by
// ~delivery 11), 48 attempts span roughly 9–10 hours of wall-clock (~35,000s),
// comfortably under the 24-hour message-visibility limit so the failure path
// runs before the message expires. (A flatter, low-capped backoff exhausts the
// budget in only a few hours, failing otherwise-healthy runs during a transient
// backend outage; conversely, spanning the full 24h window would require a
// substantially higher cap here, not a higher per-hop ceiling, since VQS
// clamps every hop at 900s.)
//
// world-postgres sizes its Graphile job attempt cap from this value
// (`CORE_MAX_DELIVERIES_EXCEEDED_ATTEMPT` = this + 1, plus headroom for
// post-ceiling redeliveries of the terminal write). Update it there too if
// this changes.
export const MAX_QUEUE_DELIVERIES = 48;

/**
 * Effective max queue deliveries. Override via `WORKFLOW_MAX_QUEUE_DELIVERIES`.
 */
export function getMaxQueueDeliveries(): number {
  // Only ever lower the delivery budget. The default is calibrated so the
  // handler-side failure path runs before VQS message-retention expiry (see
  // MAX_QUEUE_DELIVERIES above); a higher value would bypass that invariant and
  // let a bad deployment redeliver until queue expiry instead of recording
  // run_fail. `max` clamps a too-high override back down to the safe default.
  return envNumber('WORKFLOW_MAX_QUEUE_DELIVERIES', MAX_QUEUE_DELIVERIES, {
    integer: true,
    min: 1,
    max: MAX_QUEUE_DELIVERIES,
  });
}

/**
 * Default maximum time allowed for the *replay* portion of a single workflow
 * handler invocation (in ms). This budget only covers deterministic-replay
 * and workflow-VM execution between step boundaries. Inline step bodies
 * (`"use step"` functions invoked via `executeStep`) do NOT count against
 * it. Step bodies are bounded separately by the platform's function
 * `maxDuration` (e.g. 800s on Vercel Pro Fluid) and `NO_INLINE_REPLAY_AFTER_MS`.
 *
 * If the non-step ("replay") time within a single invocation exceeds this
 * budget, the handler rejects so the queue can retry. After
 * `REPLAY_TIMEOUT_MAX_RETRIES` exhausted attempts the run is failed with
 * `RUN_ERROR_CODES.REPLAY_TIMEOUT`.
 *
 * Note that on Vercel Hobby (standard functions), the platform `maxDuration`
 * is 60s, well below this budget, so the platform SIGTERM will fire first
 * and the queue will re-deliver until the visibility window expires. With
 * Fluid Compute on Hobby the per-function ceiling rises to 300s, still
 * under the default budget.
 *
 * Override via the `WORKFLOW_REPLAY_TIMEOUT_MS` env var (clamped to
 * `MIN_REPLAY_TIMEOUT_MS`..`MAX_REPLAY_TIMEOUT_MS`).
 */
export const REPLAY_TIMEOUT_MS = 240_000;

/** Lower bound for the replay-timeout env var override. */
export const MIN_REPLAY_TIMEOUT_MS = 30_000;

/**
 * Upper bound for the replay-timeout env var override. 780s leaves ≥20s of
 * headroom under Vercel Pro Fluid's 800s function ceiling so the handler
 * can write `run_failed` before SIGTERM.
 */
export const MAX_REPLAY_TIMEOUT_MS = 780_000;

// Track which raw env var values we've already warned about so the warning
// log only fires once per process (the function may be called many times).
//
// On `globalThis` rather than at module scope so "once per process" survives
// bundling: this package is compiled into the host application's server build
// once per bundler layer, and per-copy sets warn once per layer instead.
const warned = globalSingleton('@workflow/core//envWarnings', 1, () => ({
  replayTimeoutValues: new Set<string>(),
  maxInlineStepsValues: new Set<string>(),
  maxEventsValues: new Set<string>(),
}));

function warnOnce(
  raw: string,
  message: string,
  data: Record<string, unknown>
): void {
  if (warned.replayTimeoutValues.has(raw)) return;
  warned.replayTimeoutValues.add(raw);
  runtimeLogger.warn(message, data);
}

/**
 * Resolve the effective replay-timeout budget for the current process.
 *
 * Reads `process.env.WORKFLOW_REPLAY_TIMEOUT_MS` lazily so tests and
 * deployments can override per invocation. Invalid / out-of-range values
 * fall back to a safe value (no throw: the env var is an escape hatch,
 * not a hard requirement) and emit a one-time warning so misconfiguration
 * is observable.
 */
export function getReplayTimeoutMs(): number {
  const raw = process.env.WORKFLOW_REPLAY_TIMEOUT_MS;
  if (!raw) return REPLAY_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    warnOnce(
      raw,
      'Ignoring WORKFLOW_REPLAY_TIMEOUT_MS: not a positive finite number; using default',
      { raw, defaultMs: REPLAY_TIMEOUT_MS }
    );
    return REPLAY_TIMEOUT_MS;
  }
  if (parsed < MIN_REPLAY_TIMEOUT_MS) {
    warnOnce(raw, 'WORKFLOW_REPLAY_TIMEOUT_MS below minimum; clamped', {
      raw,
      clampedMs: MIN_REPLAY_TIMEOUT_MS,
      minMs: MIN_REPLAY_TIMEOUT_MS,
    });
    return MIN_REPLAY_TIMEOUT_MS;
  }
  if (parsed > MAX_REPLAY_TIMEOUT_MS) {
    warnOnce(raw, 'WORKFLOW_REPLAY_TIMEOUT_MS above maximum; clamped', {
      raw,
      clampedMs: MAX_REPLAY_TIMEOUT_MS,
      maxMs: MAX_REPLAY_TIMEOUT_MS,
    });
    return MAX_REPLAY_TIMEOUT_MS;
  }
  return parsed;
}

/**
 * Reset the warn-once cache. Test-only: exported so unit tests can
 * exercise the warn path repeatedly without sharing state.
 *
 * @internal
 */
export function _resetReplayTimeoutWarnCacheForTests(): void {
  warned.replayTimeoutValues.clear();
}

// Number of queue delivery attempts to allow before permanently failing a run
// due to a replay timeout. On attempts 1 through this value, the timeout
// handler rejects without writing run_failed so the queue retries the message.
// On the next attempt the run is marked as failed.
export const REPLAY_TIMEOUT_MAX_RETRIES = 3;

/**
 * Effective replay-timeout retry budget. Override via
 * `WORKFLOW_REPLAY_TIMEOUT_MAX_RETRIES`.
 */
export function getReplayTimeoutMaxRetries(): number {
  return envNumber(
    'WORKFLOW_REPLAY_TIMEOUT_MAX_RETRIES',
    REPLAY_TIMEOUT_MAX_RETRIES,
    { integer: true }
  );
}

/**
 * How many times one spec 9 orchestrator delivery restarts in place after
 * run-ahead stopped it (`RunAheadStopError`): it settles its writer, reloads
 * the log and replays from cold in the same delivery, with run-ahead off for
 * the rest of the delivery. With run-ahead off a second stop cannot occur, so
 * the cap is a backstop: a stop past it hands the message off
 * (`{ timeoutSeconds: 0 }`) instead of restarting again.
 */
export const MAX_RUN_AHEAD_RESTARTS = 1;

/**
 * How long after its first failed attempt a spec 9 in-band write that failed
 * with a retryable World error of unknown outcome (a 5xx, a transport error
 * or timeout) is sent again in-process, with the same fence count. The writer's queue
 * holds every later write behind it meanwhile, and the delivery drains that
 * queue before it decides anything more (see `InBandWriter`). Never past the
 * invocation's deadline, less the inline step margin.
 */
export const IN_BAND_WRITE_RESEND_WINDOW_MS = 60_000;

/**
 * Backoff between the attempts of an in-band write that is being sent again
 * ({@link IN_BAND_WRITE_RESEND_WINDOW_MS}): doubling from the first value up
 * to the second, or the World's `retryAfter` when that is longer.
 */
export const IN_BAND_WRITE_RESEND_BASE_DELAY_MS = 250;
export const IN_BAND_WRITE_RESEND_MAX_DELAY_MS = 4_000;

/**
 * Default maximum number of steps the owned-inline path runs inline (in
 * parallel) per suspension. The rest are queued to background handlers. Each
 * inline step is created lazily (its `step_created` is folded into the
 * `step_started` that `executeStep` sends), so inlining N steps saves N queue
 * round-trips for a `Promise.all`-style fan-out. `1` reproduces the
 * single-inline-step behavior exactly (useful kill-switch).
 *
 * Override via `WORKFLOW_MAX_INLINE_STEPS` (clamped to
 * `MIN_MAX_INLINE_STEPS`..`MAX_MAX_INLINE_STEPS`).
 */
export const MAX_INLINE_STEPS = 3;

/**
 * How many wait timers a delivery sends at once (see `sendWaitTimers` in
 * `spec9/delivery.ts`). Sent one after another, a run with many open waits
 * (rate limit calls made at once each have one) waited a queue round trip per
 * timer; unbounded, a thousand open waits would be a thousand publishes in
 * flight from one invocation.
 */
export const WAIT_TIMER_SEND_CONCURRENCY = 16;

/** Lower bound for the inline-steps env override (0 = every step is enqueued). */
export const MIN_MAX_INLINE_STEPS = 0;

/**
 * Upper bound for the inline-steps env override. Inline bodies run in parallel
 * within one function invocation, so this caps memory/CPU fan-out per handler.
 */
export const MAX_MAX_INLINE_STEPS = 16;

/**
 * Resolve the effective max number of inline steps for the current process.
 *
 * Reads `process.env.WORKFLOW_MAX_INLINE_STEPS` lazily so tests and
 * deployments can override per invocation. Invalid / out-of-range values fall
 * back to a safe value (no throw: the env var is an escape hatch) and emit a
 * one-time warning so misconfiguration is observable.
 */
export function getMaxInlineSteps(): number {
  const raw = process.env.WORKFLOW_MAX_INLINE_STEPS;
  if (!raw) return MAX_INLINE_STEPS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    if (!warned.maxInlineStepsValues.has(raw)) {
      warned.maxInlineStepsValues.add(raw);
      runtimeLogger.warn(
        'Ignoring WORKFLOW_MAX_INLINE_STEPS: not a nonnegative integer; using default',
        { raw, defaultValue: MAX_INLINE_STEPS }
      );
    }
    return MAX_INLINE_STEPS;
  }
  if (parsed < MIN_MAX_INLINE_STEPS) return MIN_MAX_INLINE_STEPS;
  if (parsed > MAX_MAX_INLINE_STEPS) {
    if (!warned.maxInlineStepsValues.has(raw)) {
      warned.maxInlineStepsValues.add(raw);
      runtimeLogger.warn('WORKFLOW_MAX_INLINE_STEPS above maximum; clamped', {
        raw,
        clampedValue: MAX_MAX_INLINE_STEPS,
        maxValue: MAX_MAX_INLINE_STEPS,
      });
    }
    return MAX_MAX_INLINE_STEPS;
  }
  return parsed;
}

/**
 * Optional client-side override for the server-supplied per-run event ceiling.
 * When set to a positive integer, the runtime clamps the server's limit *down*
 * to this value (never raises it) so enforcement can be exercised without a
 * server-side change. `undefined` (unset) ⇒ use the server value as-is.
 *
 * Reads `process.env.WORKFLOW_MAX_EVENTS_OVERRIDE` lazily so tests and
 * deployments can override per invocation. Invalid values fall back to unset
 * (no throw: the env var is an escape hatch) and emit a one-time warning.
 */
export function getMaxEventsOverride(): number | undefined {
  const raw = process.env.WORKFLOW_MAX_EVENTS_OVERRIDE;
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    if (!warned.maxEventsValues.has(raw)) {
      warned.maxEventsValues.add(raw);
      runtimeLogger.warn(
        'Ignoring WORKFLOW_MAX_EVENTS_OVERRIDE: not a positive integer; using server limit',
        { raw }
      );
    }
    return undefined;
  }
  return parsed;
}

/**
 * Whether the QuickJS engine's baseline-snapshot startup optimization is
 * enabled (default ON). When on, the engine hydrates a VM with the
 * workflow bundle once per function instance, snapshots it, and starts
 * every invocation by restoring the snapshot instead of re-evaluating
 * the bundle, skipping the dominant share of VM startup (measured
 * ~77ms → ~3ms to first suspension for a 1.3MB bundle). Bundles whose
 * module scope consumes randomness, reads the clock, or replaces a
 * serialization intrinsic are detected at hydrate time and
 * automatically fall back to per-invocation fresh evaluation (see
 * prepareBaselineSnapshot). Set WORKFLOW_QUICKJS_BASELINE_SNAPSHOT=0 to
 * disable.
 */
export function isQuickJSBaselineSnapshotEnabled(): boolean {
  const raw = process.env.WORKFLOW_QUICKJS_BASELINE_SNAPSHOT;
  if (raw === undefined || raw === '') return true;
  return !(raw === '0' || raw.toLowerCase() === 'false');
}

/**
 * Whether the Node.js inline loop retains a suspended workflow VM within one
 * invocation (default ON). When on, a step- or attribute-driven suspension can
 * keep the live VM, event consumer, and hydrated state even with open hooks or
 * waits. The next loop iteration appends newly durable events instead of
 * rebuilding the `vm.Context` and replaying the whole event log. Hook- or
 * wait-only suspensions park the invocation, while replay divergence falls back
 * to the ordinary durable replay path. QuickJS manages its own retained loop.
 *
 * `WORKFLOW_RETAINED_VM=0` (or `false`) is the kill switch: every iteration
 * replays the Node.js engine from scratch in a fresh VM, matching the
 * pre-retention behavior.
 */
export function isVmRetentionEnabled(): boolean {
  const raw = process.env.WORKFLOW_RETAINED_VM;
  if (raw === undefined || raw === '') return true;
  return !(raw === '0' || raw.toLowerCase() === 'false');
}

/**
 * Whether an operator has explicitly disabled optimistic start with
 * `WORKFLOW_OPTIMISTIC_INLINE_START=0` / `=false`. Turbo mode starts the first
 * delivery's inline step bodies before their `step_started` commits (and,
 * under {@link isOptimisticBackgroundStartEnabled}, a background step's first
 * delivery starts its body while its out-of-band `step_started` is in
 * flight); this opt-out keeps turbo's other shortcuts and makes those bodies
 * wait for the commit instead. It wins over the background opt-in.
 *
 * Only the opt-out is read. On single-orchestrator runs there is no general
 * optimistic inline start to turn on: a body that runs before its
 * `step_started` commits can run twice if the in-band fence then refuses the
 * start, and only turbo's first delivery is known to have no other
 * orchestrator. `1` / `true` therefore change nothing. Reads the env var
 * lazily.
 */
export function isOptimisticInlineStartExplicitlyDisabled(): boolean {
  const raw = process.env.WORKFLOW_OPTIMISTIC_INLINE_START;
  if (raw === undefined || raw === '') return false;
  return raw === '0' || raw.toLowerCase() === 'false';
}

/**
 * Whether a spec 9 background step's plain first delivery starts its body
 * while its out-of-band `step_started` is in flight
 * (`WORKFLOW_OPTIMISTIC_BACKGROUND_START=1` / `=true`). Off by default: the
 * body then runs only once its start committed, as on spec 8, so a step
 * queued before `run.cancel()` is refused before its body runs, and a start
 * the World throttles or refuses as too early runs no body. Turning it on
 * saves the start's round trip before the body, and in exchange such a body
 * can run (its side effects included) when its start is then refused, with
 * its outcome discarded and, for a throttled start, the body run again on
 * the redelivery. A step declared with `maxRetries: 0` and every delivery
 * that reads the log keep the awaited start either way, and an explicit
 * `WORKFLOW_OPTIMISTIC_INLINE_START=0` wins. Reads the env var lazily.
 */
export function isOptimisticBackgroundStartEnabled(): boolean {
  const raw = process.env.WORKFLOW_OPTIMISTIC_BACKGROUND_START;
  if (raw === undefined || raw === '') return false;
  return raw === '1' || raw.toLowerCase() === 'true';
}

/**
 * Whether "turbo mode" is enabled. Turbo mode fast-paths the first delivery of
 * a run's first orchestrator message (the message `start()` enqueued, which
 * carries `runInput`, on its first delivery). That delivery:
 *
 * - writes `run_started` without waiting for it, and synthesizes the run
 *   locally from `runInput`;
 * - skips the initial event-log load: the log holds only `run_created`, which
 *   counts as the run's first in-band position, so the in-band fence count is
 *   known without the load's snapshot;
 * - starts inline step bodies before their `step_created` and `step_started`
 *   commit (optimistic inline start), unless
 *   `WORKFLOW_OPTIMISTIC_INLINE_START=0`. It stops doing so for the rest of
 *   the delivery once the run creates a hook or a wait or writes attributes.
 *
 * Every write still lands after `run_started`: in-band writes queue behind it
 * in the delivery's in-band writer, and stream and attribute writes from step
 * bodies wait on the run-ready barrier.
 *
 * Reads `process.env.WORKFLOW_TURBO` lazily. Default **ON**; disabled only by an
 * explicit `'0'` / `'false'` (case-insensitive).
 *
 * Design: `./spec8/turbo-mode.md` (spec 8 runs) and "Turbo" in
 * `./spec9/README.md` (spec 9 runs).
 */
export function isTurboEnabled(): boolean {
  const raw = process.env.WORKFLOW_TURBO;
  if (raw === undefined || raw === '') return true;
  return !(raw === '0' || raw.toLowerCase() === 'false');
}

/**
 * The oldest a spec 9 run's first orchestrator message may be, measured from
 * when the queue first enqueued it, for its delivery to take the turbo path.
 *
 * Turbo assumes nothing of the run has executed yet. The queue's delivery
 * count cannot prove that: a platform that re-runs an invocation which
 * crashed (an out-of-memory kill, for one) re-sends the same request, so the
 * replay carries the same message with delivery count 1, while the crashed
 * invocation may have run the run for minutes. A first delivery normally
 * arrives within a few seconds of `start()` (99.99% under 6s on Vercel), so a
 * message older than this is treated as a possible replay and loads the log.
 * A replay younger than this still reaches turbo; its `run_started` conflict
 * then restarts the delivery on the normal path.
 */
export const TURBO_FIRST_DELIVERY_MAX_AGE_MS = 15_000;

/**
 * Whether a first delivery's message is young enough for turbo (see
 * {@link TURBO_FIRST_DELIVERY_MAX_AGE_MS}). A queue that does not report when
 * it enqueued the message admits it, as before.
 */
export function isTurboFirstDeliveryAgeAdmitted(
  createdAt: Date | undefined,
  now: number = Date.now()
): boolean {
  if (createdAt === undefined) return true;
  const enqueuedAt = createdAt.getTime();
  if (Number.isNaN(enqueuedAt)) return true;
  return now - enqueuedAt <= TURBO_FIRST_DELIVERY_MAX_AGE_MS;
}

/** Environment variable that opts a deployment into dynamic workflows. */
export const DYNAMIC_WORKFLOWS_ENV = 'WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS';

/**
 * Whether this deployment executes dynamic workflows (default OFF).
 *
 * Dynamic source runs with the full privileges of the deployment's functions,
 * so a deployment must opt in before it starts a dynamic run, advertises
 * dynamic support in its health check, or executes stored dynamic code on a
 * delivery. Only `1` or `true` (case-insensitive) enables it; any other value
 * leaves it off.
 *
 * Reads `process.env.WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS` on every call so
 * the deployment's runtime environment decides, not the build.
 */
export function isDynamicWorkflowsEnabled(): boolean {
  const raw = process.env[DYNAMIC_WORKFLOWS_ENV];
  if (raw === undefined) return false;
  return raw === '1' || raw.toLowerCase() === 'true';
}

// A replay-consumer mismatch can be caused by a transient divergent replay
// rather than an invalid persisted history. Run bounded recovery replays
// before recording terminal corruption for a run that cannot replay: a spec 8
// delivery queues each one as a new message that carries the count, a spec 9
// delivery runs them in place, each a cold replay of a freshly loaded log.
export const REPLAY_DIVERGENCE_MAX_RETRIES = 3;

/**
 * Effective replay-divergence recovery budget. Override via
 * `WORKFLOW_REPLAY_DIVERGENCE_MAX_RETRIES`.
 */
export function getReplayDivergenceMaxRetries(): number {
  return envNumber(
    'WORKFLOW_REPLAY_DIVERGENCE_MAX_RETRIES',
    REPLAY_DIVERGENCE_MAX_RETRIES,
    { integer: true }
  );
}
// A delivery reaching a deployment the run is not pinned to is not treated as
// permanent. Re-route the message at the run's own deployment a bounded number
// of times before failing the run with DEPLOYMENT_MISMATCH.
export const DEPLOYMENT_MISMATCH_MAX_RETRIES = 3;

/**
 * Effective deployment-mismatch re-route budget. Override via
 * `WORKFLOW_DEPLOYMENT_MISMATCH_MAX_RETRIES`; `0` fails the run on the first
 * misrouted delivery instead of attempting recovery.
 */
export function getDeploymentMismatchMaxRetries(): number {
  return envNumber(
    'WORKFLOW_DEPLOYMENT_MISMATCH_MAX_RETRIES',
    DEPLOYMENT_MISMATCH_MAX_RETRIES,
    { integer: true, min: 0 }
  );
}

/**
 * The key of a run's `executionContext` that records whether the run allows
 * speculative decisions: stamped by `start()` from its
 * `allowSpeculativeDecisions` option, or from
 * `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS` on the process that starts the run.
 */
export const SPECULATIVE_DECISIONS_CONTEXT_KEY = 'allowSpeculativeDecisions';

/**
 * `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS`: `1` or `true` allows speculative
 * decisions, `0` or `false` forbids them, anything else says nothing.
 */
export function getSpeculativeDecisionsEnv(): boolean | undefined {
  const raw = process.env.WORKFLOW_ALLOW_SPECULATIVE_DECISIONS;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return undefined;
}

/**
 * Whether a run allows speculative decisions: the orchestrator keeps
 * deciding and starting steps ahead of its event writes while another
 * writer could append an event that changes the workflow's path (a payload
 * for an awaited hook, an `AbortController` receipt, a background step's
 * outcome) and while a sleep is about to come due.
 *
 * `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0` on the process that runs the
 * workflow turns it off for every run. Otherwise the run's own stamp
 * decides ({@link SPECULATIVE_DECISIONS_CONTEXT_KEY}), and a run without one
 * follows the variable on the process that runs it.
 *
 * Only a run that records its engine makes them
 * ({@link recordsWorkflowVm}; `start()` records it on every run it stamps
 * as allowing them). The two engines read the workflow clock by different
 * rules, and a log written with marks orders events in a way that makes
 * the readings differ, so a workflow whose path depends on `Date.now()`
 * replays such a log correctly only on the engine that wrote it. A run
 * with no recorded engine could change engines between deliveries.
 *
 * It takes effect on a World that stores `consumedThrough`
 * (`WorldCapabilities.consumedThrough`): each run-ahead write then records
 * how far the orchestrator's log reached, and a replay consumes another
 * writer's event where the live run did (`spec9/consumption-order.ts`).
 * Logs already written with marks replay by them whatever this says.
 */
export function allowsSpeculativeDecisions(
  executionContext: Record<string, unknown> | undefined
): boolean {
  const env = getSpeculativeDecisionsEnv();
  if (env === false) return false;
  if (!recordsWorkflowVm(executionContext)) return false;
  const stamp = executionContext?.[SPECULATIVE_DECISIONS_CONTEXT_KEY];
  if (typeof stamp === 'boolean') return stamp;
  return env === true;
}

/**
 * Whether no delivery of the run can make speculative decisions, whatever
 * `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS` says where one runs
 * ({@link allowsSpeculativeDecisions}): the run was started with them off,
 * or it records no engine. The log of such a run never holds a
 * `consumedThrough` mark.
 *
 * A run that records an engine and no setting of its own is not one of
 * them: it follows the variable on the process that runs it, and that can
 * differ from one delivery to the next.
 */
export function neverAllowsSpeculativeDecisions(
  executionContext: Record<string, unknown> | undefined
): boolean {
  if (!recordsWorkflowVm(executionContext)) return true;
  return executionContext?.[SPECULATIVE_DECISIONS_CONTEXT_KEY] === false;
}

/** Default {@link getRunAheadDepth}. */
export const RUN_AHEAD_DEPTH = 10;
/** Upper bound of {@link getRunAheadDepth}. */
export const MAX_RUN_AHEAD_DEPTH = 16;

/**
 * How many inline step outcomes the orchestrator runs ahead of
 * (`WORKFLOW_RUN_AHEAD_DEPTH`, default {@link RUN_AHEAD_DEPTH}, clamped to
 * `0`..{@link MAX_RUN_AHEAD_DEPTH}): at most this many steps whose
 * `step_completed`/`step_failed` has not committed yet, past the last write
 * the orchestrator has seen confirmed. `0` disables run-ahead. See
 * `runtime/out-of-band-observation.ts` for when run-ahead applies.
 */
export function getRunAheadDepth(): number {
  return Math.min(
    MAX_RUN_AHEAD_DEPTH,
    envNumber('WORKFLOW_RUN_AHEAD_DEPTH', RUN_AHEAD_DEPTH, {
      integer: true,
      min: 0,
    })
  );
}

/**
 * Allowance added when deciding whether an open wait can come due while the
 * orchestrator is still deciding. Spec 9 run-ahead adds it to now, capped at
 * the invocation's inline deadline (`getRunAheadWaitWindowEndMs`); spec 8's
 * inline scheduling adds it to the end of the inline window. A wait due by
 * then makes the boundary drain instead.
 *
 * It covers clocks that are not this process's (the host that delivers a
 * timer, and an early timer delivery) and the last boundary of a window
 * starting one replay pass after the window nominally closes: seconds at
 * most, so 30s has an order of magnitude to spare.
 *
 * `run.wakeUp()` completes waits regardless of `resumeAt`, but on a
 * single-orchestrator run it does so by naming them on an orchestrator
 * message, and the orchestrator writes `wait_completed` in-band. An open wait
 * is therefore only path-changing through its own timer.
 *
 * For spec 9 run-ahead the window decides cost, not correctness. Only an
 * orchestrator writes `wait_completed`, in-band: a wait that comes due while
 * this delivery runs ahead is completed by it at the top of a later pass,
 * after the writes in flight, or by its timer's delivery, which the in-band
 * fence orders against this one (one of them is refused and redelivered).
 * Draining near a due wait avoids that redelivery and completes the wait on
 * time.
 */
export const OPEN_WAIT_CLOCK_SKEW_MS = 30_000;

/**
 * Effective {@link OPEN_WAIT_CLOCK_SKEW_MS}
 * (`WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS`). A finite integer: a large value such
 * as `31536000000` (one year) makes every open wait de-opt run-ahead.
 */
export function getOpenWaitClockSkewMs(): number {
  return envNumber(
    'WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS',
    OPEN_WAIT_CLOCK_SKEW_MS,
    {
      integer: true,
    }
  );
}

/**
 * The smallest allowance run-ahead's wait check uses, whatever
 * `WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS` says: a few round trips, so a wait about
 * to come due drains the boundary instead of costing a fenced redelivery or
 * completing a pass late. Correctness does not depend on
 * it (see {@link OPEN_WAIT_CLOCK_SKEW_MS}).
 */
export const MIN_RUN_AHEAD_WAIT_ALLOWANCE_MS = 1_000;

/**
 * Where run-ahead's wait check ends: an open wait whose `resumeAt` is at or
 * before this makes a boundary path-changing. It is now plus the allowance
 * (`WORKFLOW_OPEN_WAIT_CLOCK_SKEW_MS`, at least
 * {@link MIN_RUN_AHEAD_WAIT_ALLOWANCE_MS}), capped at the inline deadline plus
 * that allowance.
 */
export function getRunAheadWaitWindowEndMs(
  nowMs: number,
  inlineDeadlineMs: number
): number {
  return (
    Math.min(nowMs, inlineDeadlineMs) +
    Math.max(getOpenWaitClockSkewMs(), MIN_RUN_AHEAD_WAIT_ALLOWANCE_MS)
  );
}

/**
 * Ceiling on events per `createBatch` call the orchestrator makes. A World
 * caps a batch by event count and by bytes (world-vercel: 100 events, and a
 * byte budget over frame meta plus inline-bound payloads) and refuses an
 * oversized one whole, so a suspension's creations go out in batches of at
 * most this many, with a margin under both. A step's `step_created` and the
 * `step_started` behind it stay in one batch. A suspension's creation
 * batches on the awaited path are larger
 * ({@link MAX_IN_BAND_CREATION_BATCH_EVENTS}).
 *
 * 16 rather than the World's limit because a smaller batch commits sooner,
 * and the batch's queued branches publish only once it commits. This is the
 * fan-out chunk size the queued-dispatch path was tuned to: on durabench, 16
 * per chunk against 32 moved the queued branches' median `step_started` from
 * ~570 to ~460 ms after `run_started` at 64 branches, and the last branch's
 * first line from 967 to 875 ms, with no first-branch or join regression at
 * 64 or 128 branches. It bounds the speculative creation batch run-ahead
 * sends ahead of a boundary (a larger fan-out commits in chunks on the
 * awaited path) and run-ahead's coalesced write groups.
 */
export const MAX_BATCH_EVENTS = 16;

/**
 * Ceiling on events per creation batch on the awaited path (`batchChunks`).
 * The inline steps' creation-bearing starts go first, in the first batch,
 * and the background creations fill it and the batches behind it, at most
 * this many each. It is above `MAX_MAX_INLINE_STEPS`, so the inline starts
 * always fit the first batch by count.
 *
 * Larger than {@link MAX_BATCH_EVENTS} because an in-band writer sends its
 * batches one at a time: each must commit before the next can name its
 * expected count, so a fan-out pays one full round trip per batch, in
 * sequence. On durabench (64 one-step branches on world-vercel) 16 per batch
 * put the 61 background `step_created` in 4 batches landing ~200-250 ms
 * apart, ~1 s after `run_started` for the last one. With 64 they go out in
 * one batch, together with the 3 inline starts.
 *
 * Bounded by world-vercel's batch limit of 100 events, and by bytes through
 * {@link MAX_IN_BAND_CREATION_BATCH_BYTES}.
 */
export const MAX_IN_BAND_CREATION_BATCH_EVENTS = 64;

/**
 * Byte ceiling on one creation batch (`batchChunks`), counted as every
 * event's binary payload bytes plus {@link CREATION_EVENT_META_ALLOWANCE_BYTES}.
 * world-vercel refuses a batch whose frame meta plus inline-bound payloads
 * exceed 768 KB, whole, so this stays well under it while counting every
 * payload byte, including the ones the World would store out of line.
 */
export const MAX_IN_BAND_CREATION_BATCH_BYTES = 512 * 1024;

/**
 * Bytes a creation batch reserves per event for what is not payload (event
 * type, correlation id, step name, flags) in
 * {@link MAX_IN_BAND_CREATION_BATCH_BYTES}.
 */
export const CREATION_EVENT_META_ALLOWANCE_BYTES = 1024;

/**
 * Messages per queue batch request when a spec 9 orchestrator dispatches a
 * fan-out's background steps. The batches go out in parallel, so a wide
 * fan-out is several concurrent requests rather than one request carrying
 * every message, whose latency grows with its message count. Spec 8
 * publishes one batch per creation chunk, concurrently, to the same effect.
 * Each message keeps its own idempotency key, so a batch the delivery's
 * retry sends again is deduplicated.
 */
export const STEP_DISPATCH_QUEUE_BATCH_SIZE = 16;

/** A step's `maxRetries` when its function declares none. */
export const DEFAULT_STEP_MAX_RETRIES = 3;
