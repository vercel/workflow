import { Script } from 'node:vm';
import type { Span } from '@opentelemetry/api';
import {
  ERROR_SLUGS,
  ReplayDivergenceError,
  WorkflowNotRegisteredError,
  WorkflowRuntimeError,
} from '@workflow/errors';
import {
  createWorkflowBaseUrl,
  type PromiseWithResolvers,
  withResolvers,
} from '@workflow/utils';
import { parseWorkflowName } from '@workflow/utils/parse-name';
import type { Event, WorkflowRun, WorldCapabilities } from '@workflow/world';
import { entityEventClass } from '@workflow/world/event-metadata';
import { SPEC_VERSION_SUPPORTS_COMPRESSION } from '@workflow/world/spec-version';
import { monotonicFactory } from 'ulid';
import {
  EventConsumerResult,
  EventsConsumer,
  type ParkedSummary,
} from './events-consumer.js';
import type { QueueItem } from './global.js';
import { ENOTSUP, WorkflowSuspension } from './global.js';
import { runtimeLogger } from './logger.js';
import type { WorkflowOrchestratorContext } from './private.js';
import { isDeliveryIdle } from './private.js';
import { describeDivergenceContext } from './replay-divergence.js';
import { ReplayPayloadCache } from './replay-payload-cache.js';
import { getPortLazy } from './runtime/get-port-lazy.js';
import {
  type AttachedHookMap,
  bundleHash,
  type ContinuationFrame,
  type ContinuationProgram,
  canCapturePending,
  continuationPrefix,
  continuationSuffix,
  decodeContinuationFrame,
  dispatchContinuationEffects,
  dispatchPlannedEffects,
  encodeContinuationFrame,
  HOOK_CONFLICT_EFFECT,
  HOOK_EFFECT,
  HOOK_NEXT_EFFECT,
  HOOK_OPEN_EFFECT,
  hydrateAttachedHooks,
  type IteratorCheckpoint,
  MAX_CONTINUATION_DRAWS,
  NODE_CONTINUATION,
  type NodeContinuation,
  NodeContinuationNeedsReplay,
  NodeContinuationRejected,
  RATE_LIMIT_EFFECT,
  runContinuationProgram,
  SET_ATTRIBUTES_EFFECT,
  SLEEP_EFFECT,
  serializeAttachedHooks,
  validateDeltaSuffix,
  validFrame,
  WEBHOOK_EFFECT,
} from './runtime/node-continuation.js';
import { runIdCreatedAt } from './runtime/run-id-time.js';
import type { RunStartHook } from './runtime/start-hook-binding.js';
import { createSeededNanoid } from './seeded-nanoid.js';
import type { PayloadKey } from './serialization/encryption.js';
import {
  bindStateContext,
  registerStateSource,
  StateContext,
  stateSourceId,
} from './serialization/state-refs.js';
import {
  dehydrateWorkflowReturnValue,
  hydrateWorkflowArguments,
} from './serialization.js';
import { createUseStep, reattachStepPromise } from './step.js';
import {
  BODY_INIT_SYMBOL,
  NODE_CONTINUATION_BOUND,
  NODE_CONTINUATION_CLASSES,
  NODE_CONTINUATION_CLOSURES,
  NODE_CONTINUATION_PROGRAMS,
  STABLE_ULID,
  WORKFLOW_CREATE_HOOK,
  WORKFLOW_GET_STREAM_ID,
  WORKFLOW_LOCK,
  WORKFLOW_RATE_LIMIT,
  WORKFLOW_SET_ATTRIBUTES,
  WORKFLOW_SLEEP,
  WORKFLOW_USE_STEP,
} from './symbols.js';
import * as Attribute from './telemetry/semantic-conventions.js';
import {
  applyWorkflowSuspensionToSpan,
  createRefreshableTraceContext,
  startTraceSpan,
  trace,
} from './telemetry.js';
import { annotateUnavailableGlobalError } from './unavailable-global-error.js';
import { getWorkflowRunStreamId } from './util.js';
import { createContext } from './vm/index.js';
import { getCachedWorkflowScript } from './vm/script-cache.js';
import {
  createAbortSignalConstructor,
  createCreateAbortController,
  createWorkflowAbortSignalClass,
  type LiveAbortControllerInfo,
  registerWorkflowAbortSignalClass,
} from './workflow/abort-controller.js';
import { createSetAttributes } from './workflow/attribute-dispatcher.js';
import type { WorkflowMetadata } from './workflow/get-workflow-metadata.js';
import { WORKFLOW_CONTEXT_SYMBOL } from './workflow/get-workflow-metadata.js';
import {
  createCreateHook,
  type HookReattachment,
  type TrackedHookMeta,
} from './workflow/hook.js';
import { createLock } from './workflow/lock.js';
import { createRateLimit } from './workflow/rate-limit.js';
import { dispatchWorkflowAttributes } from './workflow/set-attributes.js';
import { createSleep, reattachSleepPromise } from './workflow/sleep.js';
import { webhookHookOptions } from './workflow/webhook-hook-options.js';

/**
 * Drain pending queue items at workflow completion (success or failure).
 *
 * Treats completion as a final suspension so unawaited hook, wait, and
 * attribute operations are recorded before the run becomes terminal. This
 * also lets a final `controller.abort()` reach in-flight steps. Final hook
 * disposals of non-retained hooks are omitted because termination releases them.
 *
 * It records `*_created` and native attribute events, but never executes step
 * bodies: `step_started` is rejected after the run becomes terminal. A
 * fire-and-forget step therefore needs a later suspension to be scheduled.
 *
 * Drain failures do not change the workflow's terminal outcome.
 */
async function drainPendingQueueItems(
  runId: string,
  pendingQueue: Map<string, QueueItem>,
  vmGlobalThis: typeof globalThis,
  workflowRun: WorkflowRun,
  outcome: 'completed' | 'failed',
  drainPendingQueue: PendingQueueDrain | undefined
): Promise<void> {
  if (pendingQueue.size === 0 || !drainPendingQueue) return;
  try {
    const synthesized = new WorkflowSuspension(pendingQueue, vmGlobalThis);
    await drainPendingQueue(synthesized, workflowRun);
  } catch (err) {
    runtimeLogger.warn(
      `Failed to drain pending queue items for ${outcome} workflow run`,
      {
        workflowRunId: runId,
        message: err instanceof Error ? err.message : String(err),
      }
    );
  }
}

/**
 * Records the items a finished run's workflow left queued, as the
 * orchestrator records any suspension (see `drainPendingQueueItems`), except
 * that disposals the terminal event makes redundant are skipped. Each
 * orchestrator passes its own; without one nothing is drained.
 */
export type PendingQueueDrain = (
  suspension: WorkflowSuspension,
  workflowRun: WorkflowRun
) => Promise<void>;

/** Everything needed to cold-start a workflow VM over an event log. */
interface WorkflowSessionOptions {
  readonly workflowCode: string;
  readonly workflowRun: WorkflowRun;
  readonly events: Event[];
  readonly encryptionKey: PayloadKey | undefined;
  readonly replayPayloadCache: ReplayPayloadCache;
  readonly compiledWorkflowScripts?: CompiledWorkflowScripts;
  readonly nodeContinuations?: {
    restore?: NodeContinuation;
    /** True when `events` holds only the delta suffix after `restore.eventsCursor`. */
    deltaOnly?: boolean;
  };
  /** Records the end-of-run drain. */
  readonly drainPendingQueue?: PendingQueueDrain;
  readonly worldCapabilities?: WorldCapabilities;
  /**
   * The run's start Hook, from `resolveRunStartHook`. `undefined` for a run
   * started without one, which then replays exactly as before.
   */
  readonly startHook?: RunStartHook;
}

/** Context-independent V8 scripts that can be evaluated in any fresh VM. */
export interface CompiledWorkflowScripts {
  readonly bundleScript: Script;
  readonly workflowLookupScript: Script;
}

/**
 * Compile the workflow bundle before its run snapshot is available.
 *
 * Compilation depends only on the route's bundle string and the workflow name
 * persisted on the run, not the event log or VM context. The runtime starts
 * this promise while `run_started` loads the replay snapshot, then evaluates
 * the scripts only after it has created the fresh context.
 */
function compileWorkflowScripts(
  workflowCode: string,
  workflowName: string,
  cache: 'shared' | 'none'
): Promise<CompiledWorkflowScripts> {
  const parsedName = parseWorkflowName(workflowName);
  const filename = parsedName?.moduleSpecifier || workflowName;
  const workflowLookupCode = `globalThis.__private_workflows?.get(${JSON.stringify(workflowName)})`;

  return trace('workflow.bundle.compile', async (span) => {
    const bundle =
      cache === 'shared'
        ? getCachedWorkflowScript(workflowCode, filename)
        : {
            script: new Script(workflowCode, { filename }),
            cacheHit: false,
          };
    const lookup =
      cache === 'shared'
        ? getCachedWorkflowScript(workflowLookupCode, filename)
        : {
            script: new Script(workflowLookupCode, { filename }),
            cacheHit: false,
          };
    span?.setAttributes({
      // This attribute intentionally describes the workflow bundle. The tiny
      // lookup script may miss when another workflow from the same source file
      // runs, but that does not mean V8 recompiled the application bundle.
      ...Attribute.WorkflowBundleCompileCacheHit(bundle.cacheHit),
    });
    return {
      bundleScript: bundle.script,
      workflowLookupScript: lookup.script,
    };
  });
}

export function compileWorkflowBundle(
  workflowCode: string,
  workflowName: string
): Promise<CompiledWorkflowScripts> {
  return compileWorkflowScripts(workflowCode, workflowName, 'shared');
}

/** Compile invocation-scoped dynamic source without touching the static cache. */
export function compileDynamicWorkflowBundle(
  workflowCode: string,
  workflowName: string
): Promise<CompiledWorkflowScripts> {
  return compileWorkflowScripts(workflowCode, workflowName, 'none');
}

/**
 * A live workflow VM, parked at a suspension boundary. `resume` advances it
 * by appending events instead of replaying from scratch.
 */
export interface WorkflowSession {
  readonly workflowRun: WorkflowRun;
  readonly argumentCount: number;
  resume(
    events: Event[],
    rebase?: WorkflowSessionRebase
  ): Promise<WorkflowResumeResult>;
}

/**
 * How a log differs from what a retained session consumed, when it does not
 * extend it: the session consumed some of its own events ahead of their
 * writes, at positions they did not get, and another writer's events landed
 * below them. Without a rebase, a log that is not a strict extension of what
 * the session consumed sends it to a cold replay.
 */
export interface WorkflowSessionRebase {
  /**
   * The id each event the session consumed ahead of its write committed
   * under, where the two differ.
   */
  readonly aliases: ReadonlyMap<string, string>;
  /**
   * Whether an event the session never consumed may still join it although
   * it sits below events it did. It is fed after them, so this holds only
   * for an event whose position before the next consumer cannot change what
   * the workflow decides (see `runtime/out-of-band-observation.ts`).
   */
  admitBelow(event: Event): boolean;
}

/** A finished execution attempt: the workflow's output or a live boundary. */
export type WorkflowResult =
  | {
      readonly type: 'completed';
      readonly output: unknown;
      /** `typeof` the raw return value, for telemetry. */
      readonly resultType: string;
    }
  | {
      readonly type: 'suspended';
      readonly suspension: WorkflowSuspension;
      readonly session: WorkflowSession;
      readonly nodeContinuation?: NodeContinuation;
      /**
       * Events the replay walked past unclaimed and is still holding, if any.
       * Ordinary on a suspension, and only actionable across a run's
       * suspensions, so it is reported for telemetry rather than acted on here.
       */
      readonly parked?: Readonly<ParkedSummary>;
    };

/**
 * `resume` can additionally decline: `{ type: 'replay' }` means "this
 * session is unusable, cold-replay instead". A fresh replay never declines.
 */
export type WorkflowResumeResult = WorkflowResult | { readonly type: 'replay' };

/** The session's private state machine. */
type WorkflowSessionState =
  | {
      readonly type: 'running';
      readonly interruption: PromiseWithResolvers<never>;
    }
  | { readonly type: 'suspended'; readonly suspension: WorkflowSuspension }
  | { readonly type: 'replay' }
  | { readonly type: 'completed' };

/** Cold-start: build a fresh VM session and replay it over `events`. */
export function replayWorkflow(
  options: WorkflowSessionOptions
): Promise<WorkflowResult> {
  return traceExecution(
    'replay',
    options.workflowRun,
    options.events,
    async (span) => {
      const run = async (sessionOptions: WorkflowSessionOptions) => {
        const { session, execution } =
          await createWorkflowSession(sessionOptions);
        span?.setAttributes({
          ...Attribute.WorkflowArgumentsCount(session.argumentCount),
        });
        return recordResult(await execution, span);
      };
      try {
        return await run(options);
      } catch (error) {
        if (options.nodeContinuations?.deltaOnly) {
          // Caller loaded only delta events; propagate so it can do a full load
          // and replay from event 0.
          throw error;
        }
        if (error instanceof NodeContinuationNeedsReplay) {
          return run({ ...options, nodeContinuations: undefined });
        }
        if (
          !(error instanceof NodeContinuationRejected) ||
          !options.nodeContinuations?.restore
        ) {
          throw error;
        }
        runtimeLogger.info(
          'Node runtime: rejected workflow continuation, replaying',
          {
            workflowRunId: options.workflowRun.runId,
            reason: String(
              (error.cause as Error | undefined)?.message ?? error.message
            ),
          }
        );
        try {
          return await run({ ...options, nodeContinuations: {} });
        } catch (retryError) {
          if (retryError instanceof NodeContinuationNeedsReplay) {
            return run({ ...options, nodeContinuations: undefined });
          }
          throw retryError;
        }
      }
    }
  );
}

/** Warm-start: advance a retained session by appending events. */
export function resumeWorkflow(
  session: WorkflowSession,
  events: Event[],
  rebase?: WorkflowSessionRebase
): Promise<WorkflowResumeResult> {
  return traceExecution(
    'retained',
    session.workflowRun,
    events,
    async (span) => {
      span?.setAttributes({
        ...Attribute.WorkflowArgumentsCount(session.argumentCount),
      });
      let result: WorkflowResumeResult;
      try {
        result = await session.resume(events, rebase);
      } catch (error) {
        if (error instanceof NodeContinuationRejected)
          return { type: 'replay' };
        throw error;
      }
      return result.type === 'replay' ? result : recordResult(result, span);
    }
  );
}

function traceExecution<T>(
  mode: 'replay' | 'retained',
  workflowRun: WorkflowRun,
  events: Event[],
  fn: (span: Span | undefined) => Promise<T>
): Promise<T> {
  return trace(`workflow.run ${workflowRun.workflowName}`, (span) => {
    span?.setAttributes({
      ...Attribute.WorkflowName(workflowRun.workflowName),
      ...Attribute.WorkflowRunId(workflowRun.runId),
      ...Attribute.WorkflowRunStatus(workflowRun.status),
      ...Attribute.WorkflowEventsCount(events.length),
      ...Attribute.WorkflowExecutionMode(mode),
    });
    return fn(span);
  });
}

function recordResult(
  result: WorkflowResult,
  span: Span | undefined
): WorkflowResult {
  if (result.type === 'completed') {
    span?.setAttributes({
      ...Attribute.WorkflowResultType(result.resultType),
    });
  } else if (span) {
    applyWorkflowSuspensionToSpan(result.suspension, span);
    // Events this pass walked past unclaimed and is still holding. Ordinary on
    // a suspension: an out-of-band delivery that landed ahead of the code that
    // reads it waits for the pass that reaches that code, and failing here
    // would fail exactly the runs that tolerance exists for. The case that is
    // not ordinary (the same event still held pass after pass) is a shape
    // across these spans, which is why the eventId is on each one and no pass
    // tries to rule on it alone.
    if (result.parked?.eventId !== undefined) {
      span.setAttributes({
        ...Attribute.WorkflowParkedEventsCount(result.parked.count),
        ...Attribute.WorkflowParkedEventId(result.parked.eventId),
        ...(result.parked.eventType !== undefined
          ? Attribute.WorkflowParkedEventType(result.parked.eventType)
          : {}),
      });
    }
    // Payloads resumed into the start Hook that the body has not opened (yet,
    // or ever: the token may be only an idempotency key). Not a stuck bet.
    if (result.parked?.unclaimedStartHook !== undefined) {
      span.setAttributes({
        ...Attribute.WorkflowParkedStartHookEventsCount(
          result.parked.unclaimedStartHook
        ),
      });
    }
  }
  return result;
}

/**
 * Single-shot replay: execute the workflow over `events` and either return
 * its output or throw its suspension. Kept for the extensive existing test
 * suites; production code goes through `replayWorkflow`/`resumeWorkflow`.
 */
export async function runWorkflow(
  workflowCode: string,
  workflowRun: WorkflowRun,
  events: Event[],
  encryptionKey: PayloadKey | undefined,
  /**
   * Optional per-run cache for replay payload preparation and immutable final
   * values. Owned by the inline execution loop for this invocation.
   */
  replayPayloadCache: ReplayPayloadCache = new ReplayPayloadCache(
    encryptionKey
  ),
  /** Records the end-of-run drain. */
  drainPendingQueue?: PendingQueueDrain,
  /**
   * Features supported by the World executing this workflow. Missing
   * capabilities are treated as unsupported.
   */
  worldCapabilities?: WorldCapabilities,
  /** The run's start Hook, if it was started with one. */
  startHook?: RunStartHook
): Promise<Uint8Array | unknown> {
  const result = await replayWorkflow({
    workflowCode,
    workflowRun,
    events,
    encryptionKey,
    replayPayloadCache,
    drainPendingQueue,
    worldCapabilities,
    ...(startHook ? { startHook } : {}),
  });
  if (result.type === 'suspended') throw result.suspension;
  return result.output;
}

/**
 * Teardown for a session the build never finished handing back, filled in by
 * {@link createWorkflowSessionInner} as soon as it has something that outlives
 * the throw. Passed in rather than returned because the only way out of a
 * failed build is the throw itself.
 */
interface AbandonHandle {
  current?: () => void;
}

async function createWorkflowSession(options: WorkflowSessionOptions) {
  const vmTrace = await startTraceSpan('workflow.vm.create_context');
  const abandon: AbandonHandle = {};
  return createWorkflowSessionInner(options, vmTrace.end, abandon).catch(
    (error) => {
      // Runs on a microtask off the rejection, so it always beats the deferred
      // check's timer. A check that already fired is why the interruption
      // promise carries a handler of its own (see `initialInterruption`).
      abandon.current?.();
      vmTrace.fail(error);
      throw error;
    }
  );
}

async function createWorkflowSessionInner(
  {
    workflowCode,
    workflowRun,
    events,
    encryptionKey,
    replayPayloadCache,
    compiledWorkflowScripts,
    nodeContinuations,
    drainPendingQueue,
    worldCapabilities,
    startHook,
  }: WorkflowSessionOptions,
  endVmTrace: () => void,
  abandon: AbandonHandle
): Promise<{
  session: WorkflowSession;
  execution: Promise<WorkflowResult>;
}> {
  const startedAt = workflowRun.startedAt;
  if (!startedAt) {
    throw new WorkflowRuntimeError(
      `Workflow run "${workflowRun.runId}" has no "startedAt" timestamp (should not happen)`
    );
  }

  // Seed and initial clock must be available before I/O and remain stable on
  // replay. The clock then advances as deliveries reach the workflow (see
  // `advanceClock` below).
  const fixedTimestamp =
    runIdCreatedAt(workflowRun.runId) ?? +workflowRun.createdAt;

  // Truthiness, not presence: `vercel env pull` writes `VERCEL_URL=""` into
  // `.env.local`, and a framework that loads that file locally would otherwise
  // put us on the Vercel branch with nothing to build a host from, making
  // `https://` the base URL of every run.
  const isVercel = Boolean(process.env.VERCEL_URL);
  // Load getPort lazily to prevent Turbopack from tracing get-port's
  // fs ops (readdir, readFile) into the flow route bundle. The resolved
  // port is cached per process (see get-port-lazy.ts), so this is cheap
  // on replays after the first.
  const workflowBaseUrl = createWorkflowBaseUrl(
    isVercel
      ? `https://${process.env.VERCEL_URL}`
      : `http://localhost:${(await getPortLazy()) ?? 3000}`
  );
  // Include both node:vm's context creation and the host-side sandbox wiring
  // below. Most of the bootstrap lives in this function (EventsConsumer,
  // workflow globals, Web API shims), so tracing createContext() alone would
  // materially under-report VM startup.
  const {
    context,
    globalThis: vmGlobalThis,
    updateTimestamp,
    randomDraws,
  } = createContext({
    seed: `${workflowRun.runId}:${workflowRun.workflowName}:${workflowRun.deploymentId}`,
    fixedTimestamp,
    trackRandomDraws: Boolean(nodeContinuations),
  });

  const codeHash = nodeContinuations ? bundleHash(workflowCode) : undefined;

  // Each replay rebuilds frozen state versions from the log it reads, and
  // inline steps resolve their inputs against the same context.
  replayPayloadCache.stateContext = new StateContext();
  bindStateContext(vmGlobalThis, replayPayloadCache.stateContext);

  const initialInterruption = withResolvers<never>();
  // `waitForExecution` is what races this promise, and it is the last thing
  // this function does. Everything between here and there can throw — the
  // workflow not being registered in this deployment, a bundle that will not
  // evaluate, input that will not hydrate — and by then the consumer walk is
  // already armed and can reach `onWorkflowError` on its own timer. Rejecting
  // a promise nothing is holding is a process-level `unhandledRejection`, so
  // one bad run took the worker down (#4231). Keep a handler attached from
  // creation: a rejection marked handled is still the rejection `Promise.race`
  // observes, so the interruption a live replay is waiting on is unaffected.
  initialInterruption.promise.catch(() => {});
  let state: WorkflowSessionState = {
    type: 'running',
    interruption: initialInterruption,
  };

  const onWorkflowError = (error: Error): void => {
    switch (state.type) {
      case 'running': {
        const { interruption } = state;
        state = WorkflowSuspension.is(error)
          ? { type: 'suspended', suspension: error }
          : { type: 'replay' };
        // Step, hook, wait, and attribute consumers can schedule the same
        // suspension. The first signal advances the generation so the rest
        // no-op.
        workflowContext.suspensionGeneration++;
        interruption.reject(error);
        return;
      }
      case 'suspended':
        // Same-boundary duplicates were staled by the generation bump above,
        // so anything landing here is out-of-band or a divergence. Fall back
        // to replay rather than resuming a potentially inconsistent session.
        state = { type: 'replay' };
        return;
      case 'replay':
      case 'completed':
        return;
    }
    state satisfies never;
  };

  const originalRandom = vmGlobalThis.Math.random;
  const ulid = monotonicFactory(() => vmGlobalThis.Math.random());
  // Correlation IDs must be replay-stable. `startedAt` differs between a turbo
  // delivery and a later server-backed replay, so use fixedTimestamp.
  // The draw counter is the progress metric for `quiesceEarlierCascades`
  // (log-order draws): a quiet turn is one that drew nothing. It
  // counts EVERY draw from this sequence. This same function is installed as
  // the `STABLE_ULID` global below, which serialization draws stream ids
  // from during dehydration. This is deliberate because quiescence must also
  // wait out serialization-driven draws, and counting extra draws only extends
  // the wait (see the termination note on `quiesceEarlierCascades`).
  let mintCount = 0;
  let firstMintDraw = 0;
  const generateUlid = () => {
    if (codeHash && mintCount === 0) firstMintDraw = randomDraws();
    mintCount++;
    return ulid(fixedTimestamp);
  };
  const generateNanoid = createSeededNanoid(() => vmGlobalThis.Math.random());

  // Create a mutable holder for the promise queue so the EventsConsumer
  // can access the current queue state via a getter. The queue is mutated
  // by step/hook/sleep callbacks as events are processed.
  const promiseQueueHolder = { current: Promise.resolve() };

  // Same reason as the queue holder: the consumer is built before the context
  // whose delivery state it has to read. Idle until the context exists, which
  // is before any delivery can be registered against it.
  const deliveryIdleHolder = { current: (): boolean => true };

  // The VM clock only ever moves forward, and it moves when a branch-deciding
  // delivery (a step result, a hook payload, a wait completion, an abort, a
  // hook's registration outcome) is handed to the workflow, not when the
  // consumer walk reads an event. See `WorkflowOrchestratorContext.advanceClock` for
  // why consumption is the wrong anchor: the walk runs ahead of delivery, so
  // a later event's time would leak into an earlier delivery's cascade and
  // `Date.now()` would depend on how much log this replay loaded. Deliveries
  // reach the workflow in log order (the barrier registry), so the clock a
  // cascade observes is a function of the log prefix alone.
  let clock = fixedTimestamp;
  const advanceClock = (at: number) => {
    if (at > clock) {
      clock = at;
      updateTimestamp(at);
    }
  };

  const proposed = nodeContinuations?.restore;
  const deltaOnly = nodeContinuations?.deltaOnly === true;
  const deltaAttached: AttachedHookMap | undefined =
    deltaOnly &&
    codeHash &&
    proposed?.bundleHash === codeHash &&
    validateDeltaSuffix(events)
      ? hydrateAttachedHooks(proposed.attachedHooks, proposed.liveHooks)
      : undefined;
  const prefix = deltaOnly
    ? deltaAttached && proposed
      ? {
          hash: proposed.prefixHash,
          completedOperations: proposed.minted,
          attached: deltaAttached,
        }
      : undefined
    : codeHash && proposed?.bundleHash === codeHash
      ? continuationPrefix(
          events,
          proposed.prefixLength,
          proposed.liveHooks,
          startHook,
          proposed.liveOps
        )
      : undefined;
  const restored =
    prefix &&
    proposed &&
    prefix.hash === proposed.prefixHash &&
    prefix.completedOperations === proposed.minted &&
    Number.isSafeInteger(proposed.firstMintDraw) &&
    Number.isSafeInteger(proposed.randomDraws) &&
    proposed.firstMintDraw >= 0 &&
    proposed.firstMintDraw <= proposed.randomDraws &&
    proposed.randomDraws <= MAX_CONTINUATION_DRAWS &&
    proposed.minted <= 100_000 &&
    Number.isFinite(proposed.clock) &&
    proposed.frame instanceof Uint8Array
      ? proposed
      : undefined;
  if (deltaOnly && !restored) {
    throw new NodeContinuationRejected(
      'Delta Node workflow continuation could not be validated'
    );
  }
  const skipped = restored?.prefixLength ?? 0;
  const originalPrefix = deltaOnly ? [] : events.slice(0, skipped);
  type Boundary = {
    index: number;
    clock: number;
    minted: number;
    firstMintDraw: number;
    randomDraws: number;
    liveHooks: IteratorCheckpoint[];
    liveOps: string[];
  };
  type Candidate = {
    frame: ContinuationFrame;
    encoded?: Uint8Array;
  } & Boundary;
  let candidate: Candidate | undefined;
  let replayBoundary: Candidate | undefined;

  const replayEvents = deltaOnly
    ? events
    : skipped
      ? events.slice(skipped)
      : events;
  const eventsConsumer = new EventsConsumer(replayEvents, {
    onUnconsumedEvent: (event) => {
      // `workflowContext` is assigned below, before any event can be offered,
      // so it is always populated by the time this fires. The appended detail
      // names the pending invocation that holds this event's ordinal (the
      // usual reason nobody can consume it) and where the walk stands.
      onWorkflowError(
        new ReplayDivergenceError(
          `Replay could not consume event: eventType=${event.eventType}, correlationId=${event.correlationId}, eventId=${event.eventId}. ${describeDivergenceContext(event, workflowContext.invocationsQueue, eventsConsumer)}`,
          { eventId: event.eventId }
        )
      );
    },
    // Both branches log at `debug`, so neither reaches the console unless
    // `DEBUG` matches. A duplicate is a permanent feature of the log: every
    // later replay re-reads it and lands here again, so anything the logger
    // prints unconditionally would print once per replay for the life of the
    // run. There is also nothing to act on. Ignoring the event is the correct
    // outcome, not a degraded one, and no user change makes the straggler go
    // away. What the levels are for is diagnosis after the fact, which is
    // exactly what `DEBUG=workflow:runtime:debug` is for.
    onDuplicateEvent: (event, firstEventType) => {
      const details = {
        workflowRunId: workflowRun.runId,
        eventId: event.eventId,
        eventType: event.eventType,
        firstEventType,
        correlationId: event.correlationId,
      };
      if (
        firstEventType !== event.eventType &&
        entityEventClass(firstEventType) === entityEventClass(event.eventType)
      ) {
        // Two writers reached opposite conclusions about one entity: a
        // `step_failed` behind a `step_completed`, or the reverse. Ignoring it
        // is still correct and still deterministic (replay reads the first one
        // at the same position every time), but unlike a re-commit of the same
        // outcome there is no reading of this where both writers were right,
        // so the discarded outcome gets its own message.
        runtimeLogger.debug(
          'Ignoring inert event that decides an already-decided outcome differently',
          details
        );
        return;
      }
      if (firstEventType !== event.eventType) {
        // `firstEventType` is the entity's terminal event: the entity closed
        // before this event, so nothing was left to consume it (a step
        // invocation that stalled past its lease writing a start after the
        // step's outcome, or a payload committed behind a hook's disposal).
        runtimeLogger.debug(
          'Ignoring inert event for an entity whose terminal event is already in the event log',
          details
        );
        return;
      }
      // The first event of this class decided the outcome at a lower log
      // position and replay reads that one. Recorded because a straggler is
      // still evidence of two replays writing for the same entity, which is
      // worth seeing when diagnosing a run.
      runtimeLogger.debug(
        'Ignoring inert event that repeats a class already in the event log',
        details
      );
    },
    getPromiseQueue: () => promiseQueueHolder.current,
    isDeliveryIdle: () => deliveryIdleHolder.current(),
    // Payloads resumed into the start Hook before the body calls
    // `createHook` (from the run's admission on, even before `run_started`)
    // park at once rather than after the deferred check.
    ...(startHook ? { eagerParkCorrelationId: startHook.hookId } : {}),
  });

  // Registered before the structural consumer below subscribes, which is what
  // starts the walk: from that point on a throw anywhere in the rest of this
  // function leaves a consumer armed against a replay that will never run, and
  // the caller has no other handle on it.
  abandon.current = () => {
    // Out of `running` as well as off the timer. The state machine is what
    // makes `onWorkflowError` a no-op, so it covers anything else still
    // holding this context, and `'replay'` is the same demotion `failWorkflow`
    // makes for a control-flow signal: this session is unusable, cold-replay
    // instead.
    state = { type: 'replay' };
    eventsConsumer.abandon();
  };

  const workflowContext: WorkflowOrchestratorContext = {
    runId: workflowRun.runId,
    encryptionKey,
    worldCapabilities,
    ...(startHook
      ? {
          startHook: {
            token: startHook.token,
            hookId: startHook.hookId,
            tokenRetentionUntil: startHook.tokenRetentionUntil,
            bound: false,
          },
        }
      : {}),
    globalThis: vmGlobalThis,
    onWorkflowError,
    eventsConsumer,
    generateUlid,
    generateNanoid,
    get mintCount() {
      return mintCount;
    },
    invocationsQueue: new Map(),
    // Use getter/setter so the EventsConsumer's getPromiseQueue() always
    // sees the latest queue state as it's mutated by step/hook/sleep callbacks.
    get promiseQueue() {
      return promiseQueueHolder.current;
    },
    set promiseQueue(value: Promise<void>) {
      promiseQueueHolder.current = value;
    },
    pendingDeliveries: 0,
    suspensionGeneration: 0,
    pendingDeliveryBarriers: new Map(),
    hookPayloadAwaiters: new Map(),
    advanceClock,
    now: () => clock,
    replayPayloadCache,
  };

  deliveryIdleHolder.current = () => isDeliveryIdle(workflowContext);

  // Consume run lifecycle events - these are structural events that don't
  // need special handling in the workflow, but must be consumed to advance
  // past them in the event log
  let consumedRunStarted = false;
  workflowContext.eventsConsumer.subscribe((event) => {
    if (!event) {
      return EventConsumerResult.NotConsumed;
    }

    // Consume run_created - every run has exactly one
    if (event.eventType === 'run_created') {
      return EventConsumerResult.Consumed;
    }

    // Consume the first run_started. Two replays can each write one (the
    // create is idempotent for a run already running, which makes the write
    // safe, not single-shot); the first is the one the replay observes, and
    // the consumer skips the rest rather than advancing the workflow clock
    // twice.
    if (event.eventType === 'run_started') {
      if (consumedRunStarted) {
        return EventConsumerResult.NotConsumed;
      }
      consumedRunStarted = true;
      return EventConsumerResult.Consumed;
    }

    // Attribute writes performed from a step have no workflow-body call to
    // consume them during replay; they are already reflected in the run
    // snapshot and remain structural until a read API is introduced.
    if (
      event.eventType === 'attr_set' &&
      event.eventData.writer.type === 'step'
    ) {
      return EventConsumerResult.Consumed;
    }

    return EventConsumerResult.NotConsumed;
  });

  const liveTrackedOps = new Set<string>();
  const opTracker = {
    onCreated: (correlationId: string) => {
      liveTrackedOps.add(correlationId);
    },
    onSettled: (correlationId: string) => {
      liveTrackedOps.delete(correlationId);
    },
  };
  const liveAbortControllers = new Map<string, LiveAbortControllerInfo>();
  const liveRawHooks = new Map<string, TrackedHookMeta>();

  const useStep = createUseStep(workflowContext, opTracker);
  const createHook = createCreateHook(workflowContext, (meta) => {
    liveRawHooks.set(meta.correlationId, meta);
  });
  const iteratorHooks = new Map<
    string,
    {
      checkpoint: IteratorCheckpoint;
      hook: ReturnType<typeof createHook>;
      stream: AsyncIterator<unknown>;
    }
  >();
  function openIteratorHook(
    options: Parameters<typeof createHook>[0],
    saved?: IteratorCheckpoint,
    reattach?: HookReattachment
  ) {
    let correlationId: string | undefined;
    const hook = createHook(options, reattach, (id) => {
      correlationId = id;
    });
    if (!correlationId)
      throw new NodeContinuationRejected('Hook did not report its identity');
    const entry = {
      checkpoint: saved
        ? { ...saved }
        : { correlationId, token: hook.token, deliveries: 0 },
      hook,
      stream: hook[Symbol.asyncIterator](),
    };
    iteratorHooks.set(correlationId, entry);
    return entry;
  }
  const restoredAbortHooks = new Map<
    string,
    { hasCreatedEvent: boolean; aborted: boolean }
  >();
  if (restored?.liveHooks && prefix) {
    for (const hook of restored.liveHooks) {
      const attached = prefix.attached.get(hook.correlationId);
      if (!attached) {
        throw new NodeContinuationRejected('Hook is missing from the prefix');
      }
      if (hook.isAbort) {
        restoredAbortHooks.set(hook.correlationId, {
          hasCreatedEvent: true,
          aborted: hook.deliveries > 0,
        });
        continue;
      }
      if (hook.isRaw) {
        createHook(
          { token: hook.token },
          {
            correlationId: hook.correlationId,
            creation: attached.creation,
            resumeIds: [...attached.resumeIds],
            buffered: attached.buffered,
            delivered: hook.deliveries,
            disposed: attached.disposed,
            conflicted: attached.conflicted,
            conflictingRunId: attached.conflictingRunId,
          }
        );
        continue;
      }
      openIteratorHook({ token: hook.token }, hook, {
        correlationId: hook.correlationId,
        creation: attached.creation,
        resumeIds: [...attached.resumeIds],
        buffered: attached.buffered,
      });
    }
  }

  async function nextIteratorHook(
    handle: unknown,
    options: Parameters<typeof createHook>[0]
  ) {
    const entry =
      typeof handle === 'string'
        ? iteratorHooks.get(handle)
        : openIteratorHook(options);
    if (!entry)
      throw new NodeContinuationRejected(
        'Checkpoint is missing an active iterator hook'
      );
    const item = await entry.stream.next();
    if (!item.done) entry.checkpoint.deliveries++;
    return {
      done: !!item.done,
      value: item.value,
      handle: entry.checkpoint.correlationId,
    };
  }

  const sleep = createSleep(workflowContext, opTracker);
  const rateLimit = createRateLimit(workflowContext, workflowRun.specVersion);
  const lock = createLock(workflowContext, workflowRun.specVersion);
  const setAttributes = createSetAttributes(workflowContext);

  // Global cross-module continuation registries inside the workflow VM.
  (vmGlobalThis as unknown as Record<symbol, unknown>)[
    NODE_CONTINUATION_PROGRAMS
  ] = new Map();
  (vmGlobalThis as unknown as Record<symbol, unknown>)[
    NODE_CONTINUATION_CLOSURES
  ] = new Map();
  (vmGlobalThis as unknown as Record<symbol, unknown>)[
    NODE_CONTINUATION_CLASSES
  ] = new Map();

  // Preserve serializability when `.bind()` is called on a lifted closure
  // inside the workflow VM (e.g. AI SDK telemetry callback binding).
  const vmFnBind = vmGlobalThis.Function.prototype.bind;
  const CLOSURE_SYM = Symbol.for(
    'workflow.experimental.nodeContinuationClosure'
  );
  vmGlobalThis.Function.prototype.bind = function continuationBind(
    this: Function,
    thisArg: unknown,
    ...boundArgs: unknown[]
  ) {
    const bound = vmFnBind.apply(this, [thisArg, ...boundArgs]);
    if (
      typeof this === 'function' &&
      (Object.hasOwn(this, CLOSURE_SYM) ||
        Object.hasOwn(this, NODE_CONTINUATION_BOUND))
    ) {
      Object.defineProperty(bound, NODE_CONTINUATION_BOUND, {
        value: { target: this, thisArg, args: boundArgs },
        enumerable: false,
      });
    }
    return bound;
  };

  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_USE_STEP] = useStep;
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_SET_ATTRIBUTES] = setAttributes;
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_CREATE_HOOK] = createHook;
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_SLEEP] = sleep;
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_RATE_LIMIT] = rateLimit;
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_LOCK] = lock;
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_GET_STREAM_ID] = (namespace?: string) =>
    getWorkflowRunStreamId(workflowRun.runId, namespace);

  // For the workflow VM, we store the context in a symbol on the `globalThis` object
  const ctx: WorkflowMetadata = {
    workflowName: workflowRun.workflowName,
    workflowRunId: workflowRun.runId,
    workflowStartedAt: new vmGlobalThis.Date(+startedAt),
    url: workflowBaseUrl,
    features: { encryption: !!encryptionKey },
  };

  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[WORKFLOW_CONTEXT_SYMBOL] = ctx;
  // Serialization mints stream ids through this symbol, and calls it with no
  // seed time. `monotonicFactory` returns `encodeTime(lastTime)` on its
  // increment branch, so one such call latches the *host* wall clock into
  // `lastTime`, and every id the run mints afterwards carries that timestamp
  // instead of `fixedTimestamp`, a value that differs on every replay. Binding
  // the seed time here keeps the whole run on one replay-stable clock.
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[STABLE_ULID] = generateUlid;

  // Workflow code must import the deterministic `fetch` step from `workflow`.
  vmGlobalThis.fetch = () => {
    throw new vmGlobalThis.Error(
      `Global "fetch" is unavailable in workflow functions. Use the "fetch" step function from "workflow" to make HTTP requests.\n\nLearn more: https://workflow-sdk.dev/err/${ERROR_SLUGS.FETCH_IN_WORKFLOW_FUNCTION}`
    );
  };

  // Override timeout/interval functions to throw helpful errors
  // These are not supported in workflow functions because they rely on
  // asynchronous scheduling which breaks deterministic replay
  const timeoutErrorMessage =
    'Timeout functions like "setTimeout" and "setInterval" are not supported in workflow functions. Use the "sleep" function from "workflow" for time-based delays.';

  (vmGlobalThis as any).setTimeout = () => {
    throw new WorkflowRuntimeError(timeoutErrorMessage, {
      slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
    });
  };
  (vmGlobalThis as any).setInterval = () => {
    throw new WorkflowRuntimeError(timeoutErrorMessage, {
      slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
    });
  };
  (vmGlobalThis as any).clearTimeout = () => {
    throw new WorkflowRuntimeError(timeoutErrorMessage, {
      slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
    });
  };
  (vmGlobalThis as any).clearInterval = () => {
    throw new WorkflowRuntimeError(timeoutErrorMessage, {
      slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
    });
  };
  (vmGlobalThis as any).setImmediate = () => {
    throw new WorkflowRuntimeError(timeoutErrorMessage, {
      slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
    });
  };
  (vmGlobalThis as any).clearImmediate = () => {
    throw new WorkflowRuntimeError(timeoutErrorMessage, {
      slug: ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW,
    });
  };

  // `AbortController` and `AbortSignal` in the workflow VM are hook-backed
  // for deterministic replay. The controller's abort() queues a hook resumption,
  // and signal.aborted is updated when the hook event is processed during replay.
  const WorkflowAbortSignal = createWorkflowAbortSignalClass();
  registerWorkflowAbortSignalClass(vmGlobalThis, WorkflowAbortSignal);
  const WorkflowAbortControllerClass = createCreateAbortController(
    workflowContext,
    WorkflowAbortSignal,
    (info) => {
      liveAbortControllers.set(info.correlationId, info);
    }
  );
  (vmGlobalThis as any).AbortController = WorkflowAbortControllerClass;
  (vmGlobalThis as any).AbortSignal = createAbortSignalConstructor(
    vmGlobalThis.TypeError,
    WorkflowAbortSignal
  );

  // `Request` and `Response` are special built-in classes that invoke steps
  // for the `json()`, `text()` and `arrayBuffer()` instance methods
  class Request implements globalThis.Request {
    cache!: globalThis.Request['cache'];
    credentials!: globalThis.Request['credentials'];
    destination!: globalThis.Request['destination'];
    headers!: Headers;
    integrity!: string;
    method!: string;
    mode!: globalThis.Request['mode'];
    redirect!: globalThis.Request['redirect'];
    referrer!: string;
    referrerPolicy!: globalThis.Request['referrerPolicy'];
    url!: string;
    keepalive!: boolean;
    signal!: AbortSignal;
    duplex!: 'half';
    body!: ReadableStream<any> | null;

    constructor(input: any, init?: RequestInit) {
      // Handle URL input
      if (typeof input === 'string' || input instanceof vmGlobalThis.URL) {
        const urlString = String(input);
        // Validate URL format
        try {
          new vmGlobalThis.URL(urlString);
          this.url = urlString;
        } catch (cause) {
          throw new TypeError(`Failed to parse URL from ${urlString}`, {
            cause,
          });
        }
      } else {
        // Input is a Request object - clone its properties
        this.url = input.url;
        if (!init) {
          this.method = input.method;
          this.headers = new vmGlobalThis.Headers(input.headers);
          this.body = input.body;
          this.mode = input.mode;
          this.credentials = input.credentials;
          this.cache = input.cache;
          this.redirect = input.redirect;
          this.referrer = input.referrer;
          this.referrerPolicy = input.referrerPolicy;
          this.integrity = input.integrity;
          this.keepalive = input.keepalive;
          this.signal = input.signal;
          this.duplex = input.duplex;
          this.destination = input.destination;
          return;
        }
        // If init is provided, merge: use source properties, then override with init
        // Copy all properties from the source Request first
        this.method = input.method;
        this.headers = new vmGlobalThis.Headers(input.headers);
        this.body = input.body;
        this.mode = input.mode;
        this.credentials = input.credentials;
        this.cache = input.cache;
        this.redirect = input.redirect;
        this.referrer = input.referrer;
        this.referrerPolicy = input.referrerPolicy;
        this.integrity = input.integrity;
        this.keepalive = input.keepalive;
        this.signal = input.signal;
        this.duplex = input.duplex;
        this.destination = input.destination;
      }

      // Override with init options if provided
      // Set method
      if (init?.method) {
        this.method = init.method.toUpperCase();
      } else if (typeof this.method !== 'string') {
        // Fallback to default for string input case
        this.method = 'GET';
      }

      // Set headers
      if (init?.headers) {
        this.headers = new vmGlobalThis.Headers(init.headers);
      } else if (
        typeof input === 'string' ||
        input instanceof vmGlobalThis.URL
      ) {
        // For string/URL input, create empty headers
        this.headers = new vmGlobalThis.Headers();
      }

      // Set other properties with init values or defaults
      if (init?.mode !== undefined) {
        this.mode = init.mode;
      } else if (typeof this.mode !== 'string') {
        this.mode = 'cors';
      }

      if (init?.credentials !== undefined) {
        this.credentials = init.credentials;
      } else if (typeof this.credentials !== 'string') {
        this.credentials = 'same-origin';
      }

      // `any` cast here because @types/node v22 does not yet have `cache`
      if ((init as any)?.cache !== undefined) {
        this.cache = (init as any).cache;
      } else if (typeof this.cache !== 'string') {
        this.cache = 'default';
      }

      if (init?.redirect !== undefined) {
        this.redirect = init.redirect;
      } else if (typeof this.redirect !== 'string') {
        this.redirect = 'follow';
      }

      if (init?.referrer !== undefined) {
        this.referrer = init.referrer;
      } else if (typeof this.referrer !== 'string') {
        this.referrer = 'about:client';
      }

      if (init?.referrerPolicy !== undefined) {
        this.referrerPolicy = init.referrerPolicy;
      } else if (typeof this.referrerPolicy !== 'string') {
        this.referrerPolicy = '';
      }

      if (init?.integrity !== undefined) {
        this.integrity = init.integrity;
      } else if (typeof this.integrity !== 'string') {
        this.integrity = '';
      }

      if (init?.keepalive !== undefined) {
        this.keepalive = init.keepalive;
      } else if (typeof this.keepalive !== 'boolean') {
        this.keepalive = false;
      }

      if (init?.signal !== undefined) {
        // @ts-expect-error - AbortSignal stub
        this.signal = init.signal;
      } else if (!this.signal) {
        // @ts-expect-error - AbortSignal stub
        this.signal = { aborted: false };
      }

      if (!this.duplex) {
        this.duplex = 'half';
      }

      if (!this.destination) {
        this.destination = 'document';
      }

      const body = init?.body;

      // Validate that GET/HEAD methods don't have a body
      if (
        body !== null &&
        body !== undefined &&
        (this.method === 'GET' || this.method === 'HEAD')
      ) {
        throw new TypeError(`Request with GET/HEAD method cannot have body.`);
      }

      // Store the original BodyInit for serialization
      if (body !== null && body !== undefined) {
        // Create a "fake" ReadableStream that stores the original body
        // This avoids doing async work during workflow replay
        this.body = Object.create(vmGlobalThis.ReadableStream.prototype, {
          [BODY_INIT_SYMBOL]: {
            value: body,
            writable: false,
          },
        });
      } else {
        this.body = null;
      }
    }

    clone(): Request {
      ENOTSUP();
    }

    get bodyUsed() {
      return false;
    }

    // TODO: implement these
    blob!: () => Promise<Blob>;
    formData!: () => Promise<FormData>;

    arrayBuffer!: () => Promise<ArrayBuffer>;
    json!: () => Promise<any>;
    text!: () => Promise<string>;

    async bytes() {
      return new Uint8Array(await this.arrayBuffer());
    }
  }
  vmGlobalThis.Request = Request;

  Object.defineProperties(Request.prototype, {
    arrayBuffer: {
      value: useStep<[], ArrayBuffer>('__builtin_response_array_buffer'),
      writable: true,
      configurable: true,
    },
    json: {
      value: useStep<[], any>('__builtin_response_json'),
      writable: true,
      configurable: true,
    },
    text: {
      value: useStep<[], string>('__builtin_response_text'),
      writable: true,
      configurable: true,
    },
  });

  class Response implements globalThis.Response {
    type!: globalThis.Response['type'];
    url!: string;
    status!: number;
    statusText!: string;
    body!: ReadableStream<Uint8Array> | null;
    headers!: Headers;
    redirected!: boolean;

    constructor(body?: any, init?: ResponseInit) {
      this.status = init?.status ?? 200;
      this.statusText = init?.statusText ?? '';
      this.headers = new vmGlobalThis.Headers(init?.headers);
      this.type = 'default';
      this.url = '';
      this.redirected = false;

      // Validate that null-body status codes don't have a body
      // Per HTTP spec: 204 (No Content), 205 (Reset Content), and 304 (Not Modified)
      if (
        body !== null &&
        body !== undefined &&
        (this.status === 204 || this.status === 205 || this.status === 304)
      ) {
        throw new TypeError(
          `Response constructor: Invalid response status code ${this.status}`
        );
      }

      // Store the original BodyInit for serialization
      if (body !== null && body !== undefined) {
        // Create a "fake" ReadableStream that stores the original body
        // This avoids doing async work during workflow replay
        this.body = Object.create(vmGlobalThis.ReadableStream.prototype, {
          [BODY_INIT_SYMBOL]: {
            value: body,
            writable: false,
          },
        });
      } else {
        this.body = null;
      }
    }

    // TODO: implement these
    clone!: () => Response;
    blob!: () => Promise<globalThis.Blob>;
    formData!: () => Promise<globalThis.FormData>;

    get ok() {
      return this.status >= 200 && this.status < 300;
    }

    get bodyUsed() {
      return false;
    }

    arrayBuffer!: () => Promise<ArrayBuffer>;
    json!: () => Promise<any>;
    text!: () => Promise<string>;

    async bytes() {
      return new Uint8Array(await this.arrayBuffer());
    }

    static json(data: any, init?: ResponseInit): Response {
      const body = JSON.stringify(data);
      const headers = new vmGlobalThis.Headers(init?.headers);
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
      return new Response(body, { ...init, headers });
    }

    static error(): Response {
      ENOTSUP();
    }

    static redirect(url: string | URL, status: number = 302): Response {
      // Validate status code - only specific redirect codes are allowed
      if (![301, 302, 303, 307, 308].includes(status)) {
        throw new RangeError(
          `Invalid redirect status code: ${status}. Must be one of: 301, 302, 303, 307, 308`
        );
      }

      // Create response with Location header
      const headers = new vmGlobalThis.Headers();
      headers.set('Location', String(url));

      const response = Object.create(Response.prototype);
      response.status = status;
      response.statusText = '';
      response.headers = headers;
      response.body = null;
      response.type = 'default';
      response.url = '';
      response.redirected = false;

      return response;
    }
  }
  vmGlobalThis.Response = Response;

  Object.defineProperties(Response.prototype, {
    arrayBuffer: {
      value: useStep<[], ArrayBuffer>('__builtin_response_array_buffer'),
      writable: true,
      configurable: true,
    },
    json: {
      value: useStep<[], any>('__builtin_response_json'),
      writable: true,
      configurable: true,
    },
    text: {
      value: useStep<[], string>('__builtin_response_text'),
      writable: true,
      configurable: true,
    },
  });

  class ReadableStream<T> implements globalThis.ReadableStream<T> {
    constructor() {
      ENOTSUP();
    }

    get locked() {
      return false;
    }

    cancel(): any {
      ENOTSUP();
    }

    getReader(): any {
      ENOTSUP();
    }

    pipeThrough(): any {
      ENOTSUP();
    }

    pipeTo(): any {
      ENOTSUP();
    }

    tee(): any {
      ENOTSUP();
    }

    values(): any {
      ENOTSUP();
    }

    static from(): any {
      ENOTSUP();
    }

    [Symbol.asyncIterator](): any {
      ENOTSUP();
    }
  }
  vmGlobalThis.ReadableStream = ReadableStream;

  class WritableStream<T> implements globalThis.WritableStream<T> {
    constructor() {
      ENOTSUP();
    }

    get locked() {
      return false;
    }

    abort(): any {
      ENOTSUP();
    }

    close(): any {
      ENOTSUP();
    }

    getWriter(): any {
      ENOTSUP();
    }
  }
  vmGlobalThis.WritableStream = WritableStream;

  class TransformStream<I, O> implements globalThis.TransformStream<I, O> {
    readable: globalThis.ReadableStream<O>;
    writable: globalThis.WritableStream<I>;

    constructor() {
      ENOTSUP();
    }
  }
  vmGlobalThis.TransformStream = TransformStream;

  vmGlobalThis.console = globalThis.console;

  // Expose the request-context symbol required by AI Gateway.
  const SYMBOL_FOR_REQ_CONTEXT = Symbol.for('@vercel/request-context');
  // @ts-expect-error - `@types/node` says symbol is not valid, but it does work
  vmGlobalThis[SYMBOL_FOR_REQ_CONTEXT] = (globalThis as any)[
    SYMBOL_FOR_REQ_CONTEXT
  ];
  endVmTrace();

  // Reuse compiled scripts by `(code, filename)`: compilation is deterministic
  // and the filename preserves workflow source attribution in stack traces.
  // The bundle registers workflows on `globalThis.__private_workflows`.
  const { bundleScript, workflowLookupScript } =
    compiledWorkflowScripts ??
    (await compileWorkflowBundle(workflowCode, workflowRun.workflowName));
  const workflowFn = await trace('workflow.bundle.evaluate', async () => {
    try {
      bundleScript.runInContext(context);
    } catch (error) {
      // Module-scope code of a dependency can need a Node.js global the
      // sandbox lacks (`class extends EventTarget`).
      annotateUnavailableGlobalError(error);
      throw error;
    }
    return workflowLookupScript.runInContext(context);
  });

  if (typeof workflowFn !== 'function') {
    throw new WorkflowNotRegisteredError(workflowRun.workflowName);
  }

  const continuation = codeHash
    ? (workflowFn as { [NODE_CONTINUATION]?: ContinuationProgram })[
        NODE_CONTINUATION
      ]
    : undefined;

  let savedFrame: ContinuationFrame | undefined;
  if (restored) {
    try {
      // Evaluate the module against its original seed first. The fixed-time
      // monotonic ULID factory seeds itself on the first mint; subsequent
      // mints advance that factory without drawing from Math.random.
      const seedBoundary = restored.minted
        ? restored.firstMintDraw
        : restored.randomDraws;
      if (
        vmGlobalThis.Math.random !== originalRandom ||
        mintCount !== 0 ||
        randomDraws() > seedBoundary
      ) {
        throw new Error('Module initialization diverged from the checkpoint');
      }
      for (let draw = randomDraws(); draw < seedBoundary; draw++)
        originalRandom();
      for (let i = 0; i < restored.minted; i++) generateUlid();
      if (randomDraws() > restored.randomDraws) {
        throw new Error('Invalid random position in continuation');
      }
      for (let draw = randomDraws(); draw < restored.randomDraws; draw++) {
        originalRandom();
      }
      advanceClock(restored.clock);
      const frame = decodeContinuationFrame(
        restored.frame,
        vmGlobalThis,
        continuation,
        {
          reattachAbort(info) {
            const meta = restoredAbortHooks.get(info.correlationId);
            const controller = new WorkflowAbortControllerClass({
              correlationId: info.correlationId,
              streamName: info.streamName,
              hookToken: info.hookToken,
              aborted: info.aborted || Boolean(meta?.aborted),
              reason: info.reason,
              hasCreatedEvent: meta?.hasCreatedEvent ?? true,
              listeners: info.listeners,
              onabort: info.onabort,
            });
            return { controller, signal: controller.signal };
          },
          reattachHook(correlationId) {
            const meta = liveRawHooks.get(correlationId);
            if (!meta) {
              throw new Error(`Missing reattached hook for ${correlationId}`);
            }
            return meta.hook;
          },
          reattachPromise(info) {
            if (info.opKind === 'step') {
              if (!info.stepName) {
                throw new Error(
                  `Missing stepName for tracked step ${info.correlationId}`
                );
              }
              return reattachStepPromise(
                workflowContext,
                info.correlationId,
                info.stepName,
                opTracker
              );
            }
            if (info.opKind === 'wait') {
              return reattachSleepPromise(
                workflowContext,
                info.correlationId,
                info.resumeAtMs ?? clock,
                opTracker
              );
            }
            const hookMeta = liveRawHooks.get(info.correlationId);
            if (!hookMeta) {
              throw new Error(
                `Missing reattached hook for ${info.opKind}:${info.correlationId}`
              );
            }
            if (info.opKind === 'hook-next') {
              return hookMeta.hook.then(undefined, undefined);
            }
            if (info.opKind === 'hook-iter-next') {
              return hookMeta.hook[Symbol.asyncIterator]().next();
            }
            return hookMeta.hook.getConflict();
          },
        }
      );
      if (!continuation || !validFrame(continuation, frame, vmGlobalThis)) {
        throw new Error('Invalid continuation state');
      }
      savedFrame = frame;
      runtimeLogger.info('Node runtime: restored workflow continuation', {
        workflowRunId: workflowRun.runId,
        skippedEvents: skipped,
        deltaEvents: deltaOnly ? events.length : events.length - skipped,
        deltaOnly,
      });
    } catch (error) {
      throw new NodeContinuationRejected('Invalid Node workflow checkpoint', {
        cause: error,
      });
    }
  }

  function continuationBoundary(): Boundary | undefined {
    if (
      randomDraws() > MAX_CONTINUATION_DRAWS ||
      vmGlobalThis.Math.random !== originalRandom
    )
      return;
    const liveHooks: IteratorCheckpoint[] = [
      ...[...iteratorHooks.values()].map((hook) => ({
        ...hook.checkpoint,
      })),
      ...[...liveAbortControllers.values()].map((ac) => ({
        correlationId: ac.correlationId,
        token: ac.token,
        deliveries: ac.signal.aborted ? 1 : 0,
        isAbort: true as const,
      })),
      ...[...liveRawHooks.values()]
        .filter((h) => !iteratorHooks.has(h.correlationId))
        .map((h) => ({
          correlationId: h.correlationId,
          token: h.token,
          deliveries: h.getDeliveries(),
          isRaw: true as const,
          ...(h.isDisposed() ? { disposed: true as const } : {}),
          ...(h.hasConflict() ? { conflicted: true as const } : {}),
        })),
    ];
    return {
      index: skipped + eventsConsumer.describe().index,
      clock,
      minted: mintCount,
      firstMintDraw,
      randomDraws: randomDraws(),
      liveHooks,
      liveOps: [...liveTrackedOps],
    };
  }

  function invokeContinuationEffect(
    stepId: string,
    stepArgs: unknown[]
  ): Promise<unknown> {
    if (stepId === RATE_LIMIT_EFFECT)
      return rateLimit(stepArgs[0] as Parameters<typeof rateLimit>[0]);
    if (stepId === SET_ATTRIBUTES_EFFECT)
      return dispatchWorkflowAttributes(
        setAttributes,
        stepArgs[0] as Parameters<typeof dispatchWorkflowAttributes>[1],
        stepArgs[1] as Parameters<typeof dispatchWorkflowAttributes>[2]
      );
    if (stepId === SLEEP_EFFECT)
      return sleep(stepArgs[0] as Parameters<typeof sleep>[0]);
    if (stepId === WEBHOOK_EFFECT)
      return nextIteratorHook(
        undefined,
        webhookHookOptions(
          stepArgs[0] as Parameters<typeof webhookHookOptions>[0]
        )
      ).then(({ value }) => value);
    if (stepId === HOOK_OPEN_EFFECT)
      return vmGlobalThis.Promise.resolve(
        openIteratorHook(stepArgs[0] as Parameters<typeof createHook>[0])
          .checkpoint.correlationId
      );
    if (stepId === HOOK_CONFLICT_EFFECT) {
      const hook = iteratorHooks.get(stepArgs[0] as string)?.hook;
      if (!hook)
        throw new NodeContinuationRejected(
          'Checkpoint is missing a hook registration'
        );
      return hook.getConflict();
    }
    if (stepId === HOOK_NEXT_EFFECT)
      return nextIteratorHook(
        stepArgs[0],
        stepArgs[1] as Parameters<typeof createHook>[0]
      );
    if (stepId === HOOK_EFFECT)
      return nextIteratorHook(
        undefined,
        stepArgs[0] as Parameters<typeof createHook>[0]
      ).then(({ value }) => value);
    return useStep(stepId)(
      ...(stepArgs as Parameters<ReturnType<typeof useStep>>)
    );
  }

  function freezeCandidate(frame: ContinuationFrame): Candidate | undefined {
    const boundary = continuationBoundary();
    if (!boundary) return;
    try {
      const encoded = encodeContinuationFrame(
        frame,
        vmGlobalThis,
        undefined,
        continuation
      );
      if (encoded) return { ...boundary, frame, encoded };
    } catch {
      // Some values are only supported by the replay engine.
    }
  }

  function resolveBoundaryPrefix(
    index: number,
    liveHooks: IteratorCheckpoint[],
    liveOps: string[]
  ) {
    if (deltaOnly && restored && deltaAttached) {
      const consumeCount = index - skipped;
      const suffix = continuationSuffix(
        eventsConsumer.events,
        consumeCount,
        restored.prefixHash,
        deltaAttached,
        liveHooks,
        restored.liveOps ?? [],
        liveOps
      );
      if (!suffix) return;
      return {
        hash: suffix.hash,
        completedOperations: restored.minted + suffix.deltaCompletedOperations,
        attached: suffix.attached,
      };
    }
    return continuationPrefix(
      [...originalPrefix, ...eventsConsumer.events],
      index,
      liveHooks,
      startHook,
      liveOps
    );
  }

  function rememberReplayBoundary(entry: Candidate | undefined) {
    if (!entry) return;
    // Preserve an earlier valid entry while an opaque value is live or a
    // native region has registered operations the frame can't reattach.
    const nextPrefix = resolveBoundaryPrefix(
      entry.index,
      entry.liveHooks,
      entry.liveOps
    );
    if (nextPrefix?.completedOperations === entry.minted) {
      replayBoundary = entry;
    }
  }

  function captureContinuation(suspension: WorkflowSuspension) {
    if (!codeHash) return;
    const checkpoints =
      candidate === replayBoundary ? [candidate] : [candidate, replayBoundary];
    const debugCapture = process.env.WORKFLOW_NODE_CONTINUATIONS_DEBUG === '1';
    for (const checkpoint of checkpoints) {
      if (!checkpoint) continue;
      const {
        frame,
        index,
        clock,
        minted,
        firstMintDraw,
        randomDraws,
        liveHooks,
        liveOps,
      } = checkpoint;
      if (
        !canCapturePending(
          frame,
          suspension.items,
          new Set(liveHooks.map((hook) => hook.correlationId)),
          new Set(liveOps)
        )
      ) {
        if (debugCapture) {
          console.error('[node-cont:capture-skip] canCapturePending=false', {
            step: frame.step,
            helper: frame.activation?.helper,
            items: suspension.items.map((i) => i.type),
          });
        }
        continue;
      }
      try {
        const nextPrefix = resolveBoundaryPrefix(index, liveHooks, liveOps);
        if (nextPrefix?.completedOperations !== minted) {
          if (debugCapture) {
            console.error('[node-cont:capture-skip] prefix mismatch', {
              completedOperations: nextPrefix?.completedOperations,
              minted,
              index,
              liveHooks: liveHooks.length,
              liveOps: liveOps.length,
            });
          }
          continue;
        }
        const attachedHooks = serializeAttachedHooks(
          nextPrefix.attached,
          liveHooks
        );
        const encoded =
          checkpoint.encoded ??
          encodeContinuationFrame(frame, vmGlobalThis, undefined, continuation);
        if (!encoded && debugCapture) {
          console.error(
            '[node-cont:capture-skip] encodeContinuationFrame=undefined',
            {
              step: frame.step,
              helper: frame.activation?.helper,
              pc: frame.pc,
            }
          );
        }
        if (encoded)
          return {
            bundleHash: codeHash,
            prefixLength: index,
            prefixHash: nextPrefix.hash,
            clock,
            minted,
            firstMintDraw,
            randomDraws,
            frame: encoded,
            ...(liveHooks.length ? { liveHooks } : {}),
            ...(attachedHooks ? { attachedHooks } : {}),
            ...(liveOps.length ? { liveOps } : {}),
          };
      } catch {
        // Try the entry checkpoint when the latest frame can't be encoded.
      }
    }
  }

  // Chain workflow argument hydration onto the promiseQueue so that the
  // unconsumed event check (which waits for the queue to drain) doesn't
  // fire during the async gap between run_started consumption and the
  // workflow function subscribing its first step callbacks.
  let args: unknown[] = [];
  workflowContext.promiseQueue = workflowContext.promiseQueue.then(async () => {
    // Include any residual payload preparation plus VM-local deserialization
    // in the blocking boundary.
    args = await trace('workflow.input.hydrate', async () => {
      const prepared =
        await replayPayloadCache.prepareWorkflowInput(workflowRun);
      const hydrated = await hydrateWorkflowArguments(
        workflowRun.input,
        workflowRun.runId,
        encryptionKey,
        vmGlobalThis,
        {},
        prepared
      );
      // Later state changes may refer to the input's strings.
      registerStateSource(vmGlobalThis, stateSourceId('run-input'), hydrated);
      return hydrated;
    });
  });
  await workflowContext.promiseQueue;

  const failWorkflow = async (error: unknown): Promise<never> => {
    // Control-flow signals are handled by the runtime and do not mean the
    // workflow has terminally failed. `onWorkflowError` usually already moved
    // the state machine, but a divergence can also arrive via a step
    // promise's direct rejection (bypassing `onWorkflowError`); demote so
    // every control-flow path converges on `replay` and a later resume falls
    // back instead of throwing.
    if (
      error instanceof NodeContinuationRejected ||
      WorkflowSuspension.is(error) ||
      ReplayDivergenceError.is(error)
    ) {
      if (state.type === 'running') state = { type: 'replay' };
      throw error;
    }
    state = { type: 'completed' };
    annotateUnavailableGlobalError(error);

    await drainPendingQueueItems(
      workflowRun.runId,
      workflowContext.invocationsQueue,
      vmGlobalThis,
      workflowRun,
      'failed',
      drainPendingQueue
    );

    throw error;
  };

  const waitForExecution = async (
    workflowBody: Promise<unknown>,
    interruption: PromiseWithResolvers<never>
  ): Promise<WorkflowResult> => {
    let result: unknown;
    try {
      result = await Promise.race([workflowBody, interruption.promise]);
    } catch (error) {
      if (state.type === 'suspended' && error === state.suspension) {
        return {
          type: 'suspended',
          suspension: state.suspension,
          session,
          nodeContinuation: captureContinuation(state.suspension),
          // A suspension is not a settling point: the consumer for something
          // held may well be registered by the replay that follows this one.
          // So it is carried out for the span instead of being judged here.
          parked: eventsConsumer.parkedSummary,
        };
      }
      return failWorkflow(error);
    }

    state = { type: 'completed' };
    // The consumer walks past events whose type carries no ordering claim and
    // holds them for a consumer it expects a later `subscribe()` to register.
    // The workflow function returning is the point where that expectation is
    // settled: nothing more will subscribe, so anything still held was never
    // anyone's, and completing here would drop it silently.
    const stranded = eventsConsumer.strandedEvent;
    if (stranded) {
      return failWorkflow(
        new ReplayDivergenceError(
          `Replay finished without consuming event: eventType=${stranded.eventType}, correlationId=${stranded.correlationId}, eventId=${stranded.eventId}. ${describeDivergenceContext(stranded, workflowContext.invocationsQueue, eventsConsumer)}`,
          { eventId: stranded.eventId }
        )
      );
    }
    try {
      const output = await dehydrateWorkflowReturnValue(
        result,
        workflowRun.runId,
        encryptionKey,
        vmGlobalThis,
        false,
        // Only compression-capable runs (spec >= 5) may write compressed
        // payloads. The serializer uses zstd when supported and may use gzip.
        (workflowRun.specVersion ?? 0) >= SPEC_VERSION_SUPPORTS_COMPRESSION
      );

      await drainPendingQueueItems(
        workflowRun.runId,
        workflowContext.invocationsQueue,
        vmGlobalThis,
        workflowRun,
        'completed',
        drainPendingQueue
      );

      return { type: 'completed', output, resultType: typeof result };
    } catch (error) {
      return failWorkflow(error);
    }
  };

  const workflowTraceContext = await createRefreshableTraceContext();
  const replayTrace = await startTraceSpan('workflow.replay.execute');
  const workflowBody = workflowTraceContext.run(async () =>
    continuation
      ? runContinuationProgram(
          continuation,
          args,
          savedFrame,
          async (frame) => {
            const boundary = continuationBoundary();
            candidate = boundary && { ...boundary, frame };
            try {
              return await dispatchContinuationEffects(
                continuation,
                frame,
                invokeContinuationEffect,
                vmGlobalThis.Promise,
                vmGlobalThis
              );
            } finally {
              candidate = undefined;
            }
          },
          (options, frame) => {
            // A hook variable can exist before the World acknowledges its
            // registration. This boundary restores by opening it again with
            // the same identity and consuming the original registration.
            rememberReplayBoundary(freezeCandidate(frame));
            return openIteratorHook(options as Parameters<typeof createHook>[0])
              .checkpoint.correlationId;
          },
          (plan) => {
            const boundary = continuationBoundary();
            const { frame, wait } = dispatchPlannedEffects(
              continuation,
              plan,
              invokeContinuationEffect,
              vmGlobalThis
            );
            candidate = boundary && frame && { ...boundary, frame };
            return wait.finally(() => {
              candidate = undefined;
            });
          },
          async (frame, execute) => {
            // The native region can mutate its input graph. Save the
            // entry frame before running it so retry starts from that graph.
            candidate = freezeCandidate(frame);
            rememberReplayBoundary(candidate);
            try {
              return await execute();
            } finally {
              candidate = undefined;
            }
          },
          vmGlobalThis
        )
      : workflowFn(...args)
  );

  /**
   * For each event this session consumed ahead of its write, at an id other
   * than the one it committed under: that id. Keyed by the consumed event,
   * not by its id: the id it was consumed at now belongs to the event another
   * writer committed there, which this session may consume too.
   */
  const committedIds = new WeakMap<Event, string>();
  /** Whether a rebase ever applied: the log may no longer extend by index. */
  let rebased = false;
  /** Events admitted below events consumed before them (see the rebase). */
  const admittedBelow = new Set<string>();
  const committedId = (event: Event): string =>
    committedIds.get(event) ?? event.eventId;
  /**
   * The events of `nextEvents` this session has not consumed, when the rest
   * of it is what the session consumed under the rebase: every consumed
   * event present at its committed id, in the order consumed (apart from the
   * ones admitted below), and every new event below the last of them one the
   * rebase admits. `undefined` when not, or when nothing is new.
   */
  const rebasedExtension = (
    nextEvents: Event[],
    rebase: WorkflowSessionRebase | undefined
  ): Event[] | undefined => {
    if (rebase) {
      // Only an event consumed before this rebase can be one it renames: the
      // event that committed at a renamed id reaches the session with this
      // rebase at the earliest.
      for (const event of eventsConsumer.events) {
        if (committedIds.has(event)) continue;
        const committed = rebase.aliases.get(event.eventId);
        if (committed !== undefined) committedIds.set(event, committed);
      }
    }
    const indexById = new Map<string, number>();
    for (const [index, event] of nextEvents.entries()) {
      indexById.set(event.eventId, index);
    }
    const consumedIds = new Set<string>();
    let last = -1;
    for (const event of eventsConsumer.events) {
      const id = committedId(event);
      const index = indexById.get(id);
      if (index === undefined) return undefined;
      // Two consumed events at one committed id: not a log this session
      // can be matched against.
      if (consumedIds.has(id)) return undefined;
      consumedIds.add(id);
      if (admittedBelow.has(id)) continue;
      if (index < last) return undefined;
      last = index;
    }
    const fresh: Event[] = [];
    for (const [index, event] of nextEvents.entries()) {
      if (consumedIds.has(event.eventId)) continue;
      if (index < last) {
        if (!rebase?.admitBelow(event)) return undefined;
        admittedBelow.add(event.eventId);
      }
      fresh.push(event);
    }
    return fresh.length > 0 ? fresh : undefined;
  };

  const session: WorkflowSession = {
    workflowRun,
    argumentCount: args.length,
    async resume(nextEvents, rebase) {
      switch (state.type) {
        case 'suspended': {
          if (restored) {
            if (deltaOnly) {
              if (rebase) return { type: 'replay' };
            } else {
              const nextPrefix = continuationPrefix(
                nextEvents,
                skipped,
                restored.liveHooks,
                startHook,
                restored.liveOps
              );
              if (nextPrefix?.hash !== restored.prefixHash || rebase)
                return { type: 'replay' };
              nextEvents = nextEvents.slice(skipped);
            }
          }
          if (rebase || rebased) {
            rebased = true;
            const fresh = rebasedExtension(nextEvents, rebase);
            if (!fresh) {
              state = { type: 'replay' };
              return { type: 'replay' };
            }
            const interruption = withResolvers<never>();
            state = { type: 'running', interruption };
            workflowContext.suspensionGeneration++;
            workflowTraceContext.refresh();
            eventsConsumer.append(fresh);
            return waitForExecution(workflowBody, interruption);
          }
          // The full O(known events) prefix compare is required: the runtime
          // usually grows one array in place, but its wait-completion and
          // stale-reload paths REPLACE the array with a fresh full fetch, so
          // a rewritten prefix is a real input, not paranoia. The compares
          // are cheap string equality and dwarfed by the replay they avoid.
          const knownEvents = eventsConsumer.events;
          const isStrictExtension =
            nextEvents.length > knownEvents.length &&
            knownEvents.every(
              (event, index) => event.eventId === nextEvents[index].eventId
            );
          if (!isStrictExtension) {
            state = { type: 'replay' };
            return { type: 'replay' };
          }
          const interruption = withResolvers<never>();
          state = { type: 'running', interruption };
          workflowContext.suspensionGeneration++;
          workflowTraceContext.refresh();
          eventsConsumer.append(nextEvents.slice(knownEvents.length));
          return waitForExecution(workflowBody, interruption);
        }
        case 'replay':
          return { type: 'replay' };
        case 'completed':
        case 'running':
          throw new WorkflowRuntimeError(
            `Cannot resume ${state.type} workflow "${workflowRun.runId}"`
          );
      }
      state satisfies never;
    },
  };

  // The replay span measures the user function without becoming its ambient
  // context. The workflow promise stays pending across retained resumes, so an
  // active replay span here would remain captured after that span has ended.
  const execution = waitForExecution(workflowBody, initialInterruption);
  void execution.then(replayTrace.end, replayTrace.fail);

  return {
    session,
    execution,
  };
}
