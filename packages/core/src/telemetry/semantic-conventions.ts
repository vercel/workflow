/**
 * OpenTelemetry semantic conventions for Vercel Workflow telemetry.
 *
 * This module provides standardized telemetry attributes following OpenTelemetry semantic conventions
 * for instrumenting workflow execution, step processing, and related operations. Each exported function
 * creates a properly formatted attribute object for use with OpenTelemetry spans.
 *
 * The semantic conventions are organized into several categories:
 * - **Workflow attributes**: Track workflow lifecycle, status, and metadata
 * - **Step attributes**: Monitor individual step execution, retries, and results
 * - **Queue attributes**: Instrument message queue operations
 * - **Deployment attributes**: Capture deployment environment information
 *
 * All attribute functions are type-safe and use existing backend types to ensure
 * consistency between telemetry data and actual system state.
 *
 * @example
 * ```typescript
 * import * as Attribute from './telemetry/semantic-conventions.js';
 *
 * // Set workflow attributes on a span
 * span.setAttributes({
 *   ...Attribute.WorkflowName('my-workflow'),
 *   ...Attribute.WorkflowOperation('start'),
 *   ...Attribute.WorkflowRunStatus('running'),
 * });
 *
 * // Set step attributes
 * span.setAttributes({
 *   ...Attribute.StepName('process-data'),
 *   ...Attribute.StepStatus('completed'),
 *   ...Attribute.StepAttempt(1),
 * });
 * ```
 *
 * @see {@link https://opentelemetry.io/docs/specs/semconv/} OpenTelemetry Semantic Conventions
 * @packageDocumentation
 */

import type { MessageId, Step, WorkflowRun } from '@workflow/world';

/**
 * Creates a semantic convention function that returns an attribute object.
 * @param name - The attribute name following OpenTelemetry semantic conventions
 * @returns A function that takes a value and returns an attribute object
 */
function SemanticConvention<T>(...names: string[]) {
  return (value: T) =>
    Object.fromEntries(names.map((name) => [name, value] as const));
}

// Workflow attributes

/** The name of the workflow being executed */
export const WorkflowName = SemanticConvention<string>('workflow.name');

/** The operation being performed on the workflow */
export const WorkflowOperation = SemanticConvention<
  'start' | 'execute' | 'execute_v2' | 'run'
>('workflow.operation');

/** Unique identifier for a specific workflow run instance */
export const WorkflowRunId = SemanticConvention<string>('workflow.run.id');

/** Current status of the workflow run */
export const WorkflowRunStatus = SemanticConvention<
  WorkflowRun['status'] | 'workflow_suspended'
>('workflow.run.status');

/** Timestamp when the workflow execution started (Unix timestamp) */
export const WorkflowStartedAt = SemanticConvention<number>(
  'workflow.started_at'
);

/** Number of events processed during workflow execution */
export const WorkflowEventsCount = SemanticConvention<number>(
  'workflow.events.count'
);

/** Whether workflow execution starts with replay or resumes a retained VM */
export const WorkflowExecutionMode = SemanticConvention<'replay' | 'retained'>(
  'workflow.execution.mode'
);

/**
 * Whether the run executes dynamic workflow code stored with the run rather
 * than the deployment's workflow bundle.
 */
export const WorkflowDynamic = SemanticConvention<boolean>('workflow.dynamic');

/** Set on a `start()` that reserves a Hook token (`start({ experimental_hook })`). */
export const WorkflowStartHook = SemanticConvention<boolean>(
  'workflow.start_hook'
);

/** The absolute retention a `start({ experimental_hook })` asked for, ISO 8601. */
export const WorkflowStartHookRetentionUntil = SemanticConvention<string>(
  'workflow.start_hook.retention_until'
);

/**
 * How a `start({ experimental_hook })` ended: `accepted` (the candidate is the token's
 * owner), `rejected` (another run owns it; no run was created), `uncertain`
 * (queueing or admission could not be confirmed: `WorkflowStartError`), or
 * `failed` (a deterministic World answer or contract error).
 */
export const WorkflowStartHookOutcome = SemanticConvention<
  'accepted' | 'rejected' | 'uncertain' | 'failed'
>('workflow.start_hook.outcome');

/** The run that owns the token, on a `rejected` `start({ experimental_hook })`. */
export const WorkflowStartHookConflictingRunId = SemanticConvention<string>(
  'workflow.start_hook.conflicting_run_id'
);

/**
 * Why the World refused a `start({ experimental_hook })` request it will never admit
 * (`WorkflowWorldError.reason`): `invalid`, `expired`, `token_mismatch`,
 * `ordinary_run` or `disabled`. `disabled` also marks an answer given while
 * admission was switched off.
 */
export const WorkflowStartHookRejectionReason = SemanticConvention<string>(
  'workflow.start_hook.rejection_reason'
);

/**
 * The error code (or, without one, the error name) a `failed` or `uncertain`
 * `start({ experimental_hook })` ended on. `WORLD_CONTRACT_ERROR` marks a World answer
 * that broke the admission contract, such as a refusal naming no owner;
 * `WorkflowStartError:queue` and `WorkflowStartError:admission` mark the
 * stage an `uncertain` start could not confirm.
 */
export const WorkflowStartHookErrorCode = SemanticConvention<string>(
  'workflow.start_hook.error_code'
);

/**
 * How many times `start({ experimental_hook })` re-posted its candidate's `run_created`
 * to confirm an uncertain admission in place. `0` when the first answer
 * settled it.
 */
export const WorkflowStartHookConfirmAttempts = SemanticConvention<number>(
  'workflow.start_hook.confirm_attempts'
);

/**
 * Set when publishing a `start({ experimental_hook })` candidate's queue message failed
 * without a permanent answer. An `accepted` outcome alongside it means the
 * message was published again after admission.
 */
export const WorkflowStartHookEnqueueFailed = SemanticConvention<boolean>(
  'workflow.start_hook.enqueue_failed'
);

/**
 * How the queued copy of a start Hook candidate learned its outcome, on its
 * invocation span: `run_started`, the write this delivery made, or
 * `run_load`, a redelivery's read of a run whose `run_started` an earlier
 * delivery committed.
 */
export const WorkflowStartHookTrigger = SemanticConvention<
  'run_started' | 'run_load'
>('workflow.start_hook.trigger');

/** SHA-256 of a dynamic run's source and step bindings. */
export const WorkflowDynamicSourceHash = SemanticConvention<string>(
  'workflow.dynamic.source_hash'
);

/** Size in bytes of a dynamic run's serialized workflow code. */
export const WorkflowDynamicCodeBytes = SemanticConvention<number>(
  'workflow.dynamic.code_bytes'
);

/** Whether a dynamic run's code was stored inline or behind a ref. */
export const WorkflowDynamicCodeStorage = SemanticConvention<'inline' | 'ref'>(
  'workflow.dynamic.code_storage'
);

/** Whether the compiled application workflow bundle was cached. */
export const WorkflowBundleCompileCacheHit = SemanticConvention<boolean>(
  'workflow.bundle.compile.cache_hit'
);

/** Operation that supplied events to the current replay. */
export type WorkflowReplayLoadSource =
  | 'run_started'
  | 'hook_preload'
  | 'events_list'
  | 'events_list_incremental';
export const WorkflowReplayLoadSource =
  SemanticConvention<WorkflowReplayLoadSource>('workflow.replay.load.source');

/**
 * Events the replay walked past that no consumer claimed, still held when the
 * replay stopped.
 *
 * A non-zero count on a suspension is ordinary: an out-of-band delivery that
 * landed ahead of the code that reads it waits for the replay that gets there.
 * From inside one replay that is indistinguishable from an event no replay will
 * ever claim, because the two differ only in what the next replay does. So the
 * count goes on the span instead of failing the run, and the case worth acting
 * on is a query across a run's spans: the same
 * {@link WorkflowParkedEventId} held on suspension after suspension.
 */
export const WorkflowParkedEventsCount = SemanticConvention<number>(
  'workflow.events.parked.count'
);

/** Oldest event still held unclaimed when the replay stopped. */
export const WorkflowParkedEventId = SemanticConvention<string>(
  'workflow.events.parked.event_id'
);

/** Type of the oldest event still held unclaimed when the replay stopped. */
export const WorkflowParkedEventType = SemanticConvention<string>(
  'workflow.events.parked.event_type'
);

/**
 * Payloads resumed into the run's start Hook (`start(workflow, args, { experimental_hook
 * })`) that the workflow had not opened with `createHook` when the replay
 * stopped. Counted apart from {@link WorkflowParkedEventsCount}: the workflow
 * may claim them later, or never (a start token used only as an idempotency
 * key), and neither is a fault. Includes a takeover of the unopened Hook by
 * another run (`hook_disposed` with `forceClaimedBy`).
 */
export const WorkflowParkedStartHookEventsCount = SemanticConvention<number>(
  'workflow.events.parked.start_hook_count'
);

/** Number of arguments passed to the workflow */
export const WorkflowArgumentsCount = SemanticConvention<number>(
  'workflow.arguments.count'
);

/** Type of the workflow result */
export const WorkflowResultType = SemanticConvention<string>(
  'workflow.result.type'
);

/** Whether trace context was propagated to this workflow execution */
export const WorkflowTracePropagated = SemanticConvention<boolean>(
  'workflow.trace.propagated'
);

// QuickJS VM engine attributes

/** The VM engine executing the workflow function for this invocation */
export const WorkflowVm = SemanticConvention<'node' | 'quickjs'>('workflow.vm');

/** Outcome of a QuickJS VM workflow invocation */
export const QuickJSOutcome = SemanticConvention<
  'completed' | 'suspended' | 'failed'
>('workflow.vm.outcome');

/** Whether preloaded events from `events.create('run_started')` were used */
export const QuickJSEventsPreloaded = SemanticConvention<boolean>(
  'workflow.vm.events.preloaded'
);

/** Total number of events fetched from the world for this invocation */
export const QuickJSEventsFetchedCount = SemanticConvention<number>(
  'workflow.vm.events.fetched_count'
);

/** Number of pages required to fetch all events */
export const QuickJSEventsFetchedPages = SemanticConvention<number>(
  'workflow.vm.events.fetched_pages'
);

/** Number of pending VM operations captured at suspension */
export const QuickJSPendingOpsCount = SemanticConvention<number>(
  'workflow.vm.pending_ops_count'
);

/** Number of steps executed inline (live-VM continuation) this invocation */
export const QuickJSInlineSteps = SemanticConvention<number>(
  'quickjs.inline_steps'
);

/** Whether this QuickJS invocation restored a persisted VM snapshot */
export const QuickJSSnapshotRestored = SemanticConvention<boolean>(
  'workflow.quickjs.snapshot.restored'
);

/** Events replayed on top of a restored snapshot (the delta after its cursor) */
export const QuickJSSnapshotDeltaEvents = SemanticConvention<number>(
  'workflow.quickjs.snapshot.delta_events'
);

/** Time spent loading, verifying and decoding a persisted snapshot */
export const QuickJSSnapshotRestoreMs = SemanticConvention<number>(
  'workflow.quickjs.snapshot.restore_ms'
);

/** Why a stored snapshot was not restored (the invocation replayed in full) */
export const QuickJSSnapshotFallbackReason = SemanticConvention<string>(
  'workflow.quickjs.snapshot.fallback_reason'
);

/** Time the post-response snapshot save pipeline took */
export const QuickJSSnapshotSaveMs = SemanticConvention<number>(
  'workflow.quickjs.snapshot.save_ms'
);

/** Uncompressed size of a saved VM snapshot */
export const QuickJSSnapshotPlaintextBytes = SemanticConvention<number>(
  'workflow.quickjs.snapshot.plaintext_bytes'
);

/** Stored (compressed, encrypted) size of a saved VM snapshot */
export const QuickJSSnapshotStoredBytes = SemanticConvention<number>(
  'workflow.quickjs.snapshot.stored_bytes'
);

/** Active trace-correlation mode for this invocation (linked or continuous) */
export const WorkflowTraceMode = SemanticConvention<'linked' | 'continuous'>(
  'workflow.trace.mode'
);

/** Whether this workflow invocation is using the turbo first-delivery path */
export const WorkflowTurbo = SemanticConvention<boolean>('workflow.turbo');

/**
 * Whether this delivery is a start Hook candidate's first delivery, which
 * writes `run_started` before loading the log
 */
export const WorkflowStartHookFirstDelivery = SemanticConvention<boolean>(
  'workflow.start_hook.first_delivery'
);

/**
 * Why a start Hook candidate's first delivery fell back to a full load: its
 * `run_started` was refused by the in-band fence (`fence`) or with a conflict,
 * which does not say whether the run finished (`conflict`), or the write's
 * skipped-slot report stopped short or left a hole (`report`)
 */
export const WorkflowStartHookFirstDeliveryFallback = SemanticConvention<
  'fence' | 'conflict' | 'report'
>('workflow.start_hook.first_delivery.fallback');

/**
 * A start Hook candidate's first delivery acknowledged its message without
 * loading the log, because its `run_started` found the run already ended
 */
export const WorkflowStartHookFirstDeliveryRunEnded =
  SemanticConvention<boolean>('workflow.start_hook.first_delivery.run_ended');

/** The delivery found nothing new since the last consumed position. */
export const WorkflowNoopDelivery = SemanticConvention<boolean>(
  'workflow.noop_delivery'
);

/**
 * Why a delivery was a no-op: `terminal` acknowledged a run this process saw
 * end without reading anything, `tail` read the log tail and found nothing
 * new since the consumed position, `hop` only sent a long wait's next timer.
 */
export const WorkflowNoopDeliveryReason = SemanticConvention<
  'terminal' | 'tail' | 'hop'
>('workflow.noop_delivery.reason');

/** Time this delivery lingered for a wait due soon, in milliseconds. */
export const WorkflowLingerWaitMs = SemanticConvention<number>(
  'workflow.linger.wait_ms'
);

/** Time this delivery lingered for a background step, in milliseconds. */
export const WorkflowLingerStepMs = SemanticConvention<number>(
  'workflow.linger.step_ms'
);

/** Time this delivery lingered for open hooks, in milliseconds. */
export const WorkflowLingerHookMs = SemanticConvention<number>(
  'workflow.linger.hook_ms'
);

/**
 * The delivery's wake named an event above the last consumed position
 * (`wakeEventId`), so it skipped the tail read that decides a no-op delivery.
 */
export const WorkflowNoopCheckSkipped = SemanticConvention<boolean>(
  'workflow.noop_check_skipped'
);

/** The in-band fence refused this orchestrator delivery's write. */
export const WorkflowSuperseded = SemanticConvention<boolean>(
  'workflow.superseded'
);

/**
 * This orchestrator delivery's `run_started` conflicted with an earlier start
 * of the run (a replayed first delivery, or a lost race), so it continued in
 * place from a full load.
 */
export const WorkflowStartConflictRestart = SemanticConvention<boolean>(
  'workflow.start_conflict_restart'
);

/**
 * The age, from when the queue first enqueued it, of a run's first
 * orchestrator message whose first delivery skipped turbo because it was too
 * old to be a first delivery (see `TURBO_FIRST_DELIVERY_MAX_AGE_MS`).
 */
export const WorkflowTurboSkippedMessageAgeMs = SemanticConvention<number>(
  'workflow.turbo_skipped_message_age_ms'
);

/**
 * This delivery of a run's first orchestrator message reported delivery
 * count 1, yet its full load found a `run_started` it did not write: a
 * platform's replay of a first delivery that already ran. It re-sends the
 * step messages its predecessor may have left unsent, as a redelivery would.
 */
export const WorkflowReplayedFirstDelivery = SemanticConvention<boolean>(
  'workflow.replayed_first_delivery'
);

/**
 * The queue's `attempt` for this delivery, which the delivery cap counts:
 * `deliveryCount` less the deliveries that followed a handoff and less
 * coalesced re-runs (see `Queue` in `@workflow/world`).
 */
export const WorkflowDeliveryAttempt = SemanticConvention<number>(
  'workflow.delivery.attempt'
);

/**
 * The queue's `deliveryCount` for this delivery, when the World reports it:
 * every delivery of the message, handoffs and coalesced re-runs included.
 * Above `workflow.delivery.attempt` on a handoff or a coalesced re-run.
 */
export const WorkflowDeliveryCount = SemanticConvention<number>(
  'workflow.delivery.count'
);

/**
 * Why a spec 9 orchestrator delivery ended before the run suspended or
 * finished: `superseded`, `deadline`, `hook-conflict`, `pending-stream-ops`,
 * `quickjs-continue`, `run-ahead-restart`, `run-ahead-stop-handoff`. Unset
 * when the delivery ran to a suspension or the run's end.
 */
export const WorkflowDeliveryExitReason = SemanticConvention<string>(
  'workflow.delivery.exit_reason'
);

/**
 * Whether a spec 9 orchestrator delivery handed the run to a fresh delivery
 * of the same message (`{ timeoutSeconds: 0 }`).
 */
export const WorkflowDeliveryHandoff = SemanticConvention<boolean>(
  'workflow.delivery.handoff'
);

/**
 * Consecutive in-band fence refusals of this run's orchestrator deliveries in
 * this process, set once the streak is long enough to log at warn.
 */
export const WorkflowConsecutiveFenceRefusals = SemanticConvention<number>(
  'workflow.consecutive_fence_refusals'
);

/**
 * Step messages a spec 9 orchestrator delivery's invocation sent again under
 * their stable idempotency keys: background steps created and not started,
 * re-sent once per invocation by a delivery that is not its message's first
 * (a redelivery, a handoff continuation, a coalesced re-run). Set whenever a
 * delivery passes that gate, 0 included. Most of these are deduped by the
 * queue against the step's first message.
 */
export const WorkflowReenqueueCount = SemanticConvention<number>(
  'workflow.reenqueue.count'
);

/**
 * Steps the same re-send left alone because their last send is older than
 * the re-send age bound, past which a second message could outlive the
 * queue's dedupe window.
 */
export const WorkflowReenqueueSkippedTooOld = SemanticConvention<number>(
  'workflow.reenqueue.skipped_too_old'
);

/**
 * The delivery is of a recovery message a World sent after it lost its
 * queue (world-local after a restart): its re-send also covers steps that
 * started and have no outcome, and it arms every open wait's timer.
 */
export const WorkflowReenqueueRecovery = SemanticConvention<boolean>(
  'workflow.reenqueue.recovery'
);

/** Name of the error that caused workflow failure */
export const WorkflowErrorName = SemanticConvention<string>(
  'workflow.error.name'
);

/** Error message when workflow fails */
export const WorkflowErrorMessage = SemanticConvention<string>(
  'workflow.error.message'
);

/** Error classification code (USER_ERROR, RUNTIME_ERROR, etc.) */
export const WorkflowErrorCode = SemanticConvention<string>(
  'workflow.error.code'
);

/** Number of steps created during workflow execution */
export const WorkflowStepsCreated = SemanticConvention<number>(
  'workflow.steps.created'
);

/** Number of hooks created during workflow execution */
export const WorkflowHooksCreated = SemanticConvention<number>(
  'workflow.hooks.created'
);

/** Number of waits created during workflow execution */
export const WorkflowWaitsCreated = SemanticConvention<number>(
  'workflow.waits.created'
);

/**
 * Number of steps this suspension finalized as failed because their
 * arguments refused to serialize (step_created placeholder + step_failed
 * carrying the SerializationError; see finalizeUnserializableStep).
 */
export const WorkflowStepsFailedSerialization = SemanticConvention<number>(
  'workflow.steps.failed_serialization'
);

/**
 * Number of inline-owned steps this invocation re-executed because it is a
 * redelivery of their owning queue message (crash recovery for inline
 * steps; see the inline step ownership changelog, workflow#2780).
 */
export const WorkflowOwnedRecoverySteps = SemanticConvention<number>(
  'workflow.inline_ownership.owned_recovery_steps'
);

/**
 * Number of pending steps for which this replay suppressed the immediate
 * requeue (another invocation inline-owns them under a live lease) and
 * ensured a delayed backstop wake instead.
 */
export const WorkflowBackstopWakesArmed = SemanticConvention<number>(
  'workflow.inline_ownership.backstop_wakes_armed'
);

/**
 * Replay passes this invocation started after one inline step settled while
 * sibling inline steps were still running.
 */
export const WorkflowInlineEarlyAdvances = SemanticConvention<number>(
  'workflow.inline.early_advances'
);

/**
 * Inline steps of this invocation still running when it wrote the run's
 * terminal event (a `Promise.race` loser, or a step the workflow stopped
 * awaiting). Their later step events land after `run_completed`/`run_failed`.
 */
export const WorkflowInlineRunningAtTerminal = SemanticConvention<number>(
  'workflow.inline.running_at_terminal'
);

/**
 * `retry` or `throttled` outcomes of inline steps that settled only after
 * this invocation ended the run, so nothing acted on them: the step's
 * remaining attempts are not run.
 */
export const WorkflowInlineDiscardedOutcomes = SemanticConvention<number>(
  'workflow.inline.discarded_outcomes'
);

/**
 * New steps queued instead of run inline because inline steps still running
 * from an earlier replay pass held the inline slots.
 */
export const WorkflowInlineSlotsHeldBack = SemanticConvention<number>(
  'workflow.inline.slots_held_back'
);

/**
 * Number of pending steps whose immediate step-execution enqueue this replay
 * pass skipped because THIS invocation already published that step's message
 * on an earlier pass (a fan-out that ran inline steps and replayed again).
 * Invocation-local knowledge only: a fresh delivery never skips.
 */
export const WorkflowDispatchRepublishSkipped = SemanticConvention<number>(
  'workflow.dispatch.republish_skipped'
);

// Inline orchestrator delivery (`start()` / `resumeHook()` on a World that
// can hold queue messages)

/**
 * **Experimental.** What a `start()` / `resumeHook()` asked to run inline
 * came to: `held` (this process runs the first orchestrator delivery),
 * `not_held` (the queue delivers it; see `workflow.inline.not_held_reason`),
 * `skipped` (not attempted; see `workflow.inline.skip_reason`),
 * `hold_failed` (the held send threw and was sent again without a hold), or
 * `no_hold_result` (the World ignored the hold).
 */
export const WorkflowInlineOutcome = SemanticConvention<
  'held' | 'not_held' | 'skipped' | 'hold_failed' | 'no_hold_result'
>('workflow.inline.outcome');

/** **Experimental.** Why an inline request was not attempted. */
export const WorkflowInlineSkipReason = SemanticConvention<
  | 'disabled'
  | 'no_capability'
  | 'no_handler'
  | 'other_deployment'
  | 'other_region'
  | 'unknown_region'
  | 'in_step'
  | 'unsupported_start'
  | 'missing_steps'
  | 'no_engine'
  | 'no_request_context'
  | 'request_already_used'
>('workflow.inline.skip_reason');

/** **Experimental.** The queue's `not_held` reason for an inline request. */
export const WorkflowInlineNotHeldReason = SemanticConvention<
  | 'unsupported'
  | 'deferred'
  | 'lost'
  | 'coalesced'
  | 'concurrency_limited'
  | 'duplicate'
  | 'error'
>('workflow.inline.not_held_reason');

/** **Experimental.** Round trip of the held send, in ms. */
export const WorkflowInlineHoldSendMs = SemanticConvention<number>(
  'workflow.inline.hold_send_ms'
);

/**
 * **Experimental.** Whether the delivery's setup was started while the hold's
 * answer was in flight: `started`, `disabled` (`WORKFLOW_INLINE_SPECULATION=0`)
 * or `unavailable` (the flow entry offers none).
 */
export const WorkflowInlineSpeculation = SemanticConvention<
  'started' | 'disabled' | 'unavailable'
>('workflow.inline.speculation');

/** **Experimental.** How long the speculative setup took, in ms. */
export const WorkflowInlineSpeculationMs = SemanticConvention<number>(
  'workflow.inline.speculation_ms'
);

/** **Experimental.** From the hold being consumed to the first step body, ms. */
export const WorkflowInlineFirstStepMs = SemanticConvention<number>(
  'workflow.inline.first_step_ms'
);

/**
 * **Experimental.** From the `start()` / `resumeHook()` call to the inline
 * delivery's first step body, in ms.
 */
export const WorkflowInlineTimeToFirstStepMs = SemanticConvention<number>(
  'workflow.inline.time_to_first_step_ms'
);

/**
 * **Experimental.** `start()` phase timings, in ms (see `workflow.start`):
 * waiting for the flow entry, the inline checks, `run_created`, and the
 * orchestrator send.
 */
export const WorkflowStartEntryLoadMs = SemanticConvention<number>(
  'workflow.start.inline_entry_load_ms'
);
export const WorkflowStartInlineChecksMs = SemanticConvention<number>(
  'workflow.start.inline_checks_ms'
);
export const WorkflowStartRunCreatedMs = SemanticConvention<number>(
  'workflow.start.run_created_ms'
);
export const WorkflowStartEnqueueMs = SemanticConvention<number>(
  'workflow.start.enqueue_ms'
);

/**
 * **Experimental.** How `start()` created the run
 * (`WORKFLOW_INLINE_SKIP_RUN_CREATED=1`): `run_created` (its own write, as
 * always without the flag), or `run_started` (the held inline delivery's
 * `run_started` created it, and `start()` wrote no `run_created`). A bounded
 * set.
 */
export const WorkflowStartRunCreation = SemanticConvention<
  'run_created' | 'run_started'
>('workflow.start.run_creation');
/**
 * **Experimental.** With `workflow.start.run_creation=run_started`: how long
 * `start()` waited, after the hold was taken, for the inline delivery's
 * `run_started` to settle, in ms.
 */
export const WorkflowStartRunStartedWaitMs = SemanticConvention<number>(
  'workflow.start.run_started_wait_ms'
);

// Route attributes

/**
 * The workflow runtime route being handled: `flow` for the generated flow
 * route, `inline` for an orchestrator delivery run in the route that sent it
 * (`workflow.inline.consume`).
 */
export const WorkflowRouteType = SemanticConvention<'flow' | 'inline'>(
  'workflow.route.type'
);

/** Whether this route invocation reused an already-created request handler */
export const WorkflowRouteHandlerCached = SemanticConvention<boolean>(
  'workflow.route.handler_cached'
);

/** Number of times this in-memory route handler has been invoked */
export const WorkflowRouteInvocationCount = SemanticConvention<number>(
  'workflow.route.invocation_count'
);

/** Time since this route entrypoint was constructed, in milliseconds */
export const WorkflowRouteEntrypointAgeMs = SemanticConvention<number>(
  'workflow.route.entrypoint_age_ms'
);

/** Time spent evaluating the generated route module body before creating the entrypoint */
export const WorkflowRouteModuleBodyInitMs = SemanticConvention<number>(
  'workflow.route.module_body_init_ms'
);

/**
 * Compute instance handling this route: the synthesized `getComputeInstanceId()`.
 * Uses OTEL `faas.instance` (execution-environment id, reused across
 * invocations to the same function):
 * https://opentelemetry.io/docs/specs/semconv/attributes-registry/faas/
 */
export const FaasInstance = SemanticConvention<string>('faas.instance');

// Step attributes

/** Name of the step function being executed */
export const StepName = SemanticConvention<string>('step.name');

/** Unique identifier for the step instance */
export const StepId = SemanticConvention<string>('step.id');

/** Current attempt number for step execution (starts at 1) */
export const StepAttempt = SemanticConvention<number>('step.attempt');

/** Current status of the step */
export const StepStatus = SemanticConvention<Step['status']>('step.status');

/** Maximum number of retries allowed for this step */
export const StepMaxRetries = SemanticConvention<number>('step.max_retries');

/** Whether trace context was propagated to this step execution */
export const StepTracePropagated = SemanticConvention<boolean>(
  'step.trace.propagated'
);

/**
 * Client-measured time-to-first-step latency in milliseconds: run creation →
 * this step's body beginning to execute, minus pre-step hook-creation time.
 * Only present on the run's first step execution when it qualified for
 * measurement (see runtime/step-latency.ts).
 */
export const StepTtfsMs = SemanticConvention<number>('step.ttfs_ms');

/**
 * Client-measured step-to-step overhead in milliseconds: the previous step's
 * terminal event → this step's body beginning to execute. Only present when
 * the two steps ran back-to-back.
 */
export const StepStsoMs = SemanticConvention<number>('step.stso_ms');

/**
 * Client-measured run_started-to-first-step latency in milliseconds: the
 * `run_started` response landing (or, under turbo, the local run synthesis
 * instant) → this step's start POST being issued. A sub-window of ttfs that
 * isolates replay overhead from the run-creation queue hop. Only present on
 * the run's first step execution when it qualified for measurement (see
 * runtime/step-latency.ts).
 */
export const StepRsfsMs = SemanticConvention<number>('step.rsfs_ms');

/**
 * Client-measured synchronous workflow-function replay duration in
 * milliseconds, excluding awaited network I/O, of only the FINAL replay pass
 * within the rsfs window: the pass that reached and scheduled the first
 * step. Not accumulated across earlier pre-first-step passes (e.g. a
 * workflow-body `setAttributes()` detour replays more than once, and a
 * redelivery omits earlier invocations' work entirely), so this must not be
 * read as "the replay portion of rsfs"; step.rsfs_ms covers the whole
 * window. Only present alongside step.rsfs_ms and only for the run's first
 * step (see runtime/step-latency.ts).
 */
export const StepFinalSchedulingReplayMs = SemanticConvention<number>(
  'step.final_scheduling_replay_ms'
);

/**
 * Runtime startup-latency optimizations active for the ttfs/stso measurement
 * (e.g. 'turbo', 'lazyStepStart', 'optimisticStart').
 */
export const StepLatencyOptimizations = SemanticConvention<string[]>(
  'step.latency_optimizations'
);

/**
 * How the step's initial `step_started` claim was made. Only present for
 * inline create claims; ordinary background starts and owned recovery remain
 * unlabeled.
 */
export type StepStartStrategy = 'awaited' | 'optimistic' | 'batch_preclaimed';
export const StepStartStrategy = SemanticConvention<StepStartStrategy>(
  'workflow.step_start.strategy'
);

/** Whether the step was skipped during execution */
export const StepSkipped = SemanticConvention<boolean>('step.skipped');

/** Reason why the step was skipped */
export const StepSkipReason =
  SemanticConvention<Step['status']>('step.skip_reason');

/** Number of arguments passed to the step function */
export const StepArgumentsCount = SemanticConvention<number>(
  'step.arguments.count'
);

/** Type of the step result */
export const StepResultType = SemanticConvention<string>('step.result.type');

/** Name of the error that caused step failure */
export const StepErrorName = SemanticConvention<string>('step.error.name');

/** Error message when step fails */
export const StepErrorMessage =
  SemanticConvention<string>('step.error.message');

/** Whether the step failed with a fatal error (no retries) */
export const StepFatalError = SemanticConvention<boolean>('step.fatal_error');

/** Whether all retry attempts have been exhausted */
export const StepRetryExhausted = SemanticConvention<boolean>(
  'step.retry.exhausted'
);

/** Number of seconds to wait before next retry attempt */
export const StepRetryTimeoutSeconds = SemanticConvention<number>(
  'step.retry.timeout_seconds'
);

/** Whether the step will be retried after this failure */
export const StepRetryWillRetry = SemanticConvention<boolean>(
  'step.retry.will_retry'
);

// Queue/Messaging attributes - Standard OTEL messaging conventions
// See: https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/

/** Messaging system identifier (standard OTEL: messaging.system) */
export const MessagingSystem = SemanticConvention<string>('messaging.system');

/** Destination name/queue name (standard OTEL: messaging.destination.name) */
export const MessagingDestinationName = SemanticConvention<string>(
  'messaging.destination.name'
);

/** The message id being handled (standard OTEL: messaging.message.id) */
export const MessagingMessageId = SemanticConvention<MessageId>(
  'messaging.message.id'
);

/** Operation type (standard OTEL: messaging.operation.type) */
export const MessagingOperationType = SemanticConvention<
  'publish' | 'receive' | 'process'
>('messaging.operation.type');

/**
 * Messages carried by one batched publish (standard OTEL:
 * messaging.batch.message_count). Set only on the batch send, so a span
 * without it is a single-message publish.
 */
export const MessagingBatchMessageCount = SemanticConvention<number>(
  'messaging.batch.message_count'
);

/** Time taken to enqueue the message in milliseconds (workflow-specific) */
export const QueueOverheadMs = SemanticConvention<number>(
  'workflow.queue.overhead_ms'
);

// Deployment attributes

/** Unique identifier for the deployment environment */
export const DeploymentId = SemanticConvention<string>('deployment.id');

/** The deployment a run is pinned to, set only on a misrouted delivery. */
export const WorkflowRunPinnedDeploymentId = SemanticConvention<string>(
  'workflow.deployment.pinned_id'
);

/** Re-route attempts for this misrouted delivery, including this one. */
export const WorkflowDeploymentMismatchRetryCount = SemanticConvention<number>(
  'workflow.deployment_mismatch.retry_count'
);

/** Whether the misrouted delivery was re-routed instead of failing the run. */
export const WorkflowDeploymentMismatchRecovered = SemanticConvention<boolean>(
  'workflow.deployment_mismatch.recovered'
);

/**
 * The run's spec version: on `start()`, the version it stamped on the new
 * run; on a `workflow.execute` span, the version that picked the
 * orchestrator handling the delivery.
 */
export const WorkflowRunSpecVersion = SemanticConvention<number>(
  'workflow.run.spec_version'
);

/**
 * Where the stamped spec version came from: the caller's own World
 * (`same-deployment`), the caller (`explicit`), or, for a cross-deployment
 * start, the target's capability probe (`probe`, `probe-unversioned`,
 * `probe-malformed`) or a
 * fallback when it did not answer (`probe-miss`, `no-probe-channel`).
 */
export const WorkflowRunSpecVersionSource = SemanticConvention<string>(
  'workflow.run.spec_version_source'
);

/** Round-trip time of a cross-deployment capability probe that answered. */
export const WorkflowCapabilityProbeLatencyMs = SemanticConvention<number>(
  'workflow.capability_probe.latency_ms'
);

/**
 * Whether a cross-deployment start reused an earlier answer from the same
 * target deployment instead of probing it again.
 */
export const WorkflowCapabilityProbeCached = SemanticConvention<boolean>(
  'workflow.capability_probe.cached'
);

/** Why a cross-deployment capability probe failed (e.g. a timeout). */
export const WorkflowCapabilityProbeError = SemanticConvention<string>(
  'workflow.capability_probe.error'
);

// Hook attributes

/** Token identifying a specific hook */
export const HookToken = SemanticConvention<string>('workflow.hook.token');

/** Unique identifier for a hook instance */
export const HookId = SemanticConvention<string>('workflow.hook.id');

/** Whether a hook was found by its token */
export const HookFound = SemanticConvention<boolean>('workflow.hook.found');

/**
 * Producer-side signal (on the `hook.resume` span) that the direct
 * `hook_received` write failed transiently but the queue dispatch succeeded, so
 * the resume is recovered via the consumer's re-ensure. Corresponds to
 * `ResumedHook.resilientResume === true`.
 *
 * No longer emitted: current producers require the durable event write to
 * succeed. Retained so dashboards and queries built on the attribute keep
 * resolving while older producers are still deployed.
 */
export const HookResilientResume = SemanticConvention<boolean>(
  'workflow.hook.resilient_resume'
);

/**
 * What the `hook.resume` span's last by-token lookup found: `found`,
 * `redirected` (the token's new owner, after a takeover while the resume was
 * in flight) or `not_found`.
 */
export const HookLookupResult = SemanticConvention<
  'found' | 'redirected' | 'not_found'
>('workflow.hook.lookup_result');

/**
 * Producer-side signal (on the `hook.resume` span) that the durable
 * `hook_received` write COMMITTED. Stamped after the write resolves, so it
 * distinguishes a committed resume from an attempted one — an entry-time
 * attribute cannot, because a span that later records an exception may have
 * failed either before or after the commit.
 */
export const HookResumeCommitted = SemanticConvention<boolean>(
  'workflow.hook.resume_committed'
);

/**
 * Producer-side signal (on the `hook.resume` span) that the workflow wake was
 * ACCEPTED by the queue, stamped after the publish resolves.
 *
 * Together with {@link HookResumeCommitted} this makes stranded resumes
 * queryable: `resume_committed=true` with `wake_published` absent is a resume
 * whose durable event exists but whose wake publish failed (the caller was
 * told, but nothing re-drives it), and `resume_committed=true` +
 * `wake_published=true` with no subsequent workflow execution for the run is
 * a wake the queue accepted but never delivered. Both are detection-only
 * signals — nothing recovers such a run automatically today beyond a later
 * wake from any other source.
 */
export const HookWakePublished = SemanticConvention<boolean>(
  'workflow.hook.wake_published'
);

/**
 * Consumer-side signal (on the workflow execution span) that this replay
 * materialized the `hook_received` event from the queue message's `hookInput`
 * because no committed event was found, which completes the recovery path
 * {@link HookResilientResume} began.
 *
 * Legacy / non-atomic re-ensure signal only. Legacy atomic lazy resumes
 * (resumeId + digest) go through the hoisted preload write instead, whose
 * response cannot tell whether the producer or the consumer won the
 * `(runId, resumeId)` claim, so this attribute is deliberately NOT emitted
 * for them (emitting `true` unconditionally would count every producer-won
 * resume as a recovery). The producer-begin ({@link HookResilientResume}) /
 * consumer-materialized pairing is therefore no longer complete for atomic
 * lazy resumptions; use {@link HookResumeSetupSource} to observe that path.
 */
export const HookResilientResumeMaterialized = SemanticConvention<boolean>(
  'workflow.hook.resilient_resume_materialized'
);

/**
 * Consumer-side signal (on the workflow execution span) of how a lazy hook
 * resume initialized its replay state:
 *
 * - `hook_received_stream`: the hoisted `hook_received` write returned a
 *   usable replay preload (run + complete event log), so the invocation
 *   skipped both the `run_started` write and the initial `events.list`.
 * - `hook_received_fallback`: the hoisted write succeeded but returned no
 *   usable preload (a CBOR response from an older server, a World that
 *   ignored the opt-in, a bounded `hasMore` page, or a preload that failed
 *   validation); the invocation fell back to the `run_started` setup without
 *   re-posting the hook.
 *
 * Absent on legacy hook deliveries (no resumeId/digest) and on every other
 * delivery kind, which take the `run_started` setup unconditionally.
 *
 * This is a latency/setup-path signal: it says which requests initialized
 * the invocation, NOT that this consumer created the `hook_received` event
 * (the hoisted write may equally have converged on the producer's, since
 * claim ownership is not observable client-side; cf.
 * {@link HookResilientResumeMaterialized}).
 */
export const HookResumeSetupSource = SemanticConvention<string>(
  'workflow.resume_setup_source'
);

/**
 * How the queued-step consumer resolved the run identity for this execution:
 * `run_context` — carried on the dispatch message, no `runs.get` before the
 * step (the fetch-free prologue); `runs_get` — the legacy blocking fetch
 * (message from an older producer). Distinguishes the two paths during
 * version-skew windows and makes the saved round trip directly measurable.
 */
export const StepDispatchPrologue = SemanticConvention<
  'run_context' | 'runs_get'
>('workflow.step.dispatch_prologue');

/**
 * What a background step's delivery did with its message
 * (`spec9/step-delivery.ts`): `run` the body, `ack` without running it,
 * `redeliver` it later (a `retryAfter` not reached yet), or `fail` the step
 * for exceeding its retries, or for a message delivered past the delivery
 * cap without the step starting. A long `retryAfter` is many `redeliver`
 * deliveries of one message; this tells them apart from the run.
 */
export const StepDeliveryDecision = SemanticConvention<
  'run' | 'ack' | 'redeliver' | 'fail'
>('step.delivery.decision');

/**
 * Why a background step's delivery did not run the body: `step-terminal`,
 * `run-terminal`, `retry-after`, `max-retries` or `max-deliveries`. Absent
 * for `run`.
 */
export const StepDeliveryReason = SemanticConvention<string>(
  'step.delivery.reason'
);

/**
 * What a background step's delivery read to decide: `none` (a plain first
 * delivery), `step_tail` (the step's latest event, which showed a retry not
 * yet due) or `full_log` (the run's whole log).
 */
export const StepDeliveryLogRead = SemanticConvention<
  'none' | 'step_tail' | 'full_log'
>('step.delivery.log_read');

/** The delay a `redeliver` delivery asked the queue for, in seconds. */
export const StepDeliveryTimeoutSeconds = SemanticConvention<number>(
  'step.delivery.timeout_seconds'
);

// Hook-triggered time-to-resume (TTR) attributes
//
// Set on the `step.execute <name>` span of the FIRST durable step following a
// hook resume, and only there: one resumption produces exactly one sample, so
// a later step in the same invocation, a retry, or a redelivery never
// re-reports it. The phases are non-overlapping and sum exactly to
// {@link ResumeTotalMs}; see runtime/resume-latency.ts for the boundary
// definitions and the emission gate.
//
// Deliberately carries no `resumeId`, run ID, or token: the metric is meant to
// be aggregated across every resume, and high-cardinality keys would make that
// prohibitive. Existing trace-correlation fields on the same span are
// unchanged and still identify the individual run.

/** Total TTR: entry into `resumeHook()` → immediately before `stepFn.apply()`. */
export const ResumeTotalMs = SemanticConvention<number>(
  'workflow.resume.total_ms'
);

/** Phase: `resumeHook()` entry → the queue publish being requested. */
export const ResumeProducerPrepMs = SemanticConvention<number>(
  'workflow.resume.phase.producer_prep_ms'
);

/** Phase: queue publish requested → the final consumer's handler being entered. */
export const ResumeQueueDeliveryMs = SemanticConvention<number>(
  'workflow.resume.phase.queue_delivery_ms'
);

/** Phase: consumer entry → replay beginning. */
export const ResumeSetupMs = SemanticConvention<number>(
  'workflow.resume.phase.resume_setup_ms'
);

/** Phase: replay beginning → the next durable step being encountered. */
export const ResumeReplayMs = SemanticConvention<number>(
  'workflow.resume.phase.replay_ms'
);

/** Phase: step encountered → the `step_started` request beginning. */
export const ResumeStepDispatchMs = SemanticConvention<number>(
  'workflow.resume.phase.step_dispatch_ms'
);

/**
 * Phase: `step_started` request beginning → its response returning. Omitted
 * under optimistic inline start, where the claim is not awaited before the
 * body runs and therefore has no completion instant at that point; the time
 * is then reported entirely as {@link ResumeStepPrepareMs}.
 */
export const ResumeStepClaimMs = SemanticConvention<number>(
  'workflow.resume.phase.step_claim_ms'
);

/**
 * Phase: claim returning → immediately before `stepFn.apply()`. Deliberately
 * includes encryption-key resolution, argument hydration, and step-context
 * setup; `workflow.queue.deserialize_time_ms` still isolates hydration.
 */
export const ResumeStepPrepareMs = SemanticConvention<number>(
  'workflow.resume.phase.step_prepare_ms'
);

/** What triggered the measured resumption. */
export const ResumeTrigger = SemanticConvention<'hook'>(
  'workflow.resume.trigger'
);

/**
 * Which `resumeHook()` dispatch path produced this resume. `parallel` only
 * appears for messages published by an older producer, which wrote
 * `hook_received` itself in parallel with the publish.
 */
export const ResumeStrategy = SemanticConvention<
  'lazy' | 'parallel' | 'sequential'
>('workflow.resume.strategy');

/**
 * How the consuming invocation initialized replay state. Distinct from the
 * pre-existing {@link HookResumeSetupSource} (`workflow.resume_setup_source`,
 * on the workflow execution span), which reports the finer-grained
 * hoisted-write outcome; this one is the TTR dimension and shares the metric's
 * three-value vocabulary.
 */
export const ResumeSetupSource = SemanticConvention<
  'hook_preload' | 'run_started' | 'event_load'
>('workflow.resume.setup_source');

/** Whether the measured step ran in the resuming invocation or a queued one. */
export const ResumeStepExecution = SemanticConvention<'inline' | 'dispatched'>(
  'workflow.resume.step_execution'
);

// Webhook attributes

/** Number of webhook handlers triggered */
export const WebhookHandlersTriggered = SemanticConvention<number>(
  'webhook.handlers.triggered'
);

// Suspension attributes

export const WorkflowSuspensionState = SemanticConvention<'suspended'>(
  'workflow.suspension.state'
);
export const WorkflowSuspensionHookCount = SemanticConvention<number>(
  'workflow.suspension.hook_count'
);
export const WorkflowSuspensionStepCount = SemanticConvention<number>(
  'workflow.suspension.step_count'
);
export const WorkflowSuspensionWaitCount = SemanticConvention<number>(
  'workflow.suspension.wait_count'
);

// World/Storage attributes - Standard OTEL HTTP conventions
// See: https://opentelemetry.io/docs/specs/semconv/http/http-spans/

/** HTTP request method (standard OTEL: http.request.method) */
export const HttpRequestMethod = SemanticConvention<string>(
  'http.request.method'
);

/** Route pattern for the request (standard OTEL: http.route) */
export const HttpRoute = SemanticConvention<string>('http.route');

/** Full URL of the request (standard OTEL: url.full) */
export const UrlFull = SemanticConvention<string>('url.full');

/** Server hostname (standard OTEL: server.address) */
export const ServerAddress = SemanticConvention<string>('server.address');

/** Server port (standard OTEL: server.port) */
export const ServerPort = SemanticConvention<number>('server.port');

/** HTTP response status code (standard OTEL: http.response.status_code) */
export const HttpResponseStatusCode = SemanticConvention<number>(
  'http.response.status_code'
);

/** Error type when request fails (standard OTEL: error.type) */
export const ErrorType = SemanticConvention<string>('error.type');

// World-specific custom attributes (for workflow-specific context)

/** Format used for parsing response body (cbor or json) */
export const WorldParseFormat = SemanticConvention<'cbor' | 'json'>(
  'workflow.world.parse.format'
);

// Event loading attributes

/** Number of pagination pages loaded when fetching workflow events */
export const WorkflowEventsPagesLoaded = SemanticConvention<number>(
  'workflow.events.pages_loaded'
);

/**
 * Whether an event log load stopped following `hasMore` because it already
 * held the run's event ceiling: the log holds at least that many events.
 */
export const WorkflowEventsLoadStoppedAtLimit = SemanticConvention<boolean>(
  'workflow.events.load_stopped_at_limit'
);

/** The run's event ceiling a load stopped at. */
export const WorkflowEventsLimit = SemanticConvention<number>(
  'workflow.events.limit'
);

// Queue timing breakdown attributes (workflow-specific)

/** Time spent deserializing the queue message in milliseconds */
export const QueueDeserializeTimeMs = SemanticConvention<number>(
  'workflow.queue.deserialize_time_ms'
);

/** Time spent executing the handler logic in milliseconds */
export const QueueExecutionTimeMs = SemanticConvention<number>(
  'workflow.queue.execution_time_ms'
);

/** Time spent serializing the response in milliseconds */
export const QueueSerializeTimeMs = SemanticConvention<number>(
  'workflow.queue.serialize_time_ms'
);

// Payload compression attributes (zstd preferred, gzip fallback; specVersion >= 5)
//
// Sizes are measured at the compression boundary: before encryption on the
// write path and after decryption on the read path. They therefore reflect
// compression's effect, not the at-rest size (which also includes the
// ~28-byte `encr` envelope and, on some backends, base64 expansion).

/** Whether this serialize/deserialize was a write or read. */
export const SerializationOperation = SemanticConvention<
  'serialize' | 'deserialize'
>('workflow.serialization.operation');

/** Whether a compression codec was applied (write) / present (read). */
export const SerializationCompressed = SemanticConvention<boolean>(
  'workflow.serialization.compressed'
);

/** Which compression codec applied / was present (`zstd`, `gzip`, or `none`). */
export const SerializationCodec = SemanticConvention<'zstd' | 'gzip' | 'none'>(
  'workflow.serialization.codec'
);

/** Logical (uncompressed, devalue-prefixed) payload size in bytes. */
export const SerializationUncompressedBytes = SemanticConvention<number>(
  'workflow.serialization.uncompressed_bytes'
);

/** Stored (post-compression, pre-encryption) payload size in bytes. */
export const SerializationStoredBytes = SemanticConvention<number>(
  'workflow.serialization.stored_bytes'
);

/** Fraction of bytes saved by compression (0..1); set only when compressed. */
export const SerializationCompressionRatio = SemanticConvention<number>(
  'workflow.serialization.compression_ratio'
);

/**
 * Number of workflow (guest) code executions serialization could not avoid
 * (getters, proxies, custom serializers); set only when non-zero.
 */
export const SerializationGuestCodeExecutions = SemanticConvention<number>(
  'workflow.serialization.guest_code_executions'
);

/**
 * Deduplicated `kind (detail)` descriptions of the guest-code executions;
 * set only when non-zero.
 */
export const SerializationGuestCodeDetails = SemanticConvention<string[]>(
  'workflow.serialization.guest_code_details'
);

// RPC/Peer Service attributes - For service maps and dependency tracking
// See: https://opentelemetry.io/docs/specs/semconv/rpc/rpc-spans/

/** The remote service name for Datadog service maps (Datadog-specific: peer.service) */
export const PeerService = SemanticConvention<string>('peer.service');

/** RPC system identifier (standard OTEL: rpc.system) */
export const RpcSystem = SemanticConvention<string>('rpc.system');

/** RPC service name (standard OTEL: rpc.service) */
export const RpcService = SemanticConvention<string>('rpc.service');

/** RPC method name (standard OTEL: rpc.method) */
export const RpcMethod = SemanticConvention<string>('rpc.method');

// Error attributes - Standard OTEL error conventions
// See: https://opentelemetry.io/docs/specs/semconv/exceptions/exceptions-spans/

/** Whether the error is retryable (workflow-specific) */
export const ErrorRetryable = SemanticConvention<boolean>('error.retryable');

/** Error category (workflow-specific: fatal, retryable, transient) */
export const ErrorCategory = SemanticConvention<
  'fatal' | 'retryable' | 'transient'
>('error.category');
