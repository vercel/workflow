import {
  EntityConflictError,
  FatalError,
  RUN_ERROR_CODES,
  RunExpiredError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import {
  resolveWorkflowTargetWorld,
  setWorkflowBasePath,
} from '@workflow/utils';
import { workflowDisplayName } from '@workflow/utils/parse-name';
import {
  type DeleteRunDataResult,
  type DeleteRunsDataResult,
  type Event,
  getQueueTopicPrefix,
  isLockTickQueueName,
  isTerminalWorkflowRunStatus,
  LockTickPayloadSchema,
  type RunInput,
  resolveQueueNamespace,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  WORKFLOW_FLOW_ROUTE,
  WorkflowInvokePayloadSchema,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { isRetryableWorldError } from './classify-error.js';
import { describeError } from './describe-error.js';
import { type Logger, runtimeLogger } from './logger.js';
import { afterRunFailed } from './runtime/after-terminal-write.js';
import { getComputeInstanceId } from './runtime/compute-instance.js';
import { getMaxQueueDeliveries } from './runtime/constants.js';
import type { Orchestrator } from './runtime/delivery.js';
import { experimentalCore } from './runtime/experimental-core.js';
import {
  getQueueOverhead,
  handleHealthCheckMessage,
  memoizeEncryptionKey,
  parseHealthCheckPayload,
  queueMessage,
  withHealthCheck,
} from './runtime/helpers.js';
import { withRunInputs } from './runtime/invocations.js';
import { handleLockTick } from './runtime/lock-tick.js';
import {
  authorizeQueueDelivery,
  createQueueAuthRefusalLogger,
  logQueueAuthSetting,
} from './runtime/queue-auth.js';
import type {
  PrebuiltQuickJSBaseline,
  WorkflowAssetLoader,
} from './runtime/quickjs-runtime.js';
import { ReplayBudget } from './runtime/replay-budget.js';
import { resumeTrackingFromMessage } from './runtime/resume-latency.js';
import {
  isRetryableWakeForwardError,
  isUnkeyedWake,
  type RunSpec,
  resolveRunSpec,
  UNKEYED_WAKE_MISSING_RUN_DELIVERIES,
} from './runtime/run-spec-routing.js';
import { spec8Orchestrator } from './runtime/spec8/delivery.js';

import { getWorld } from './runtime/world.js';

import { dehydrateRunError, type PayloadKey } from './serialization.js';

import * as Attribute from './telemetry/semantic-conventions.js';
import {
  buildInvocationSpanLinks,
  getNextTraceCarrier,
  getSpanKind,
  getWorkflowTraceMode,
  isUsableTraceCarrier,
  recordQueueDeliveryRefused,
  trace,
  withTraceContext,
  withWorkflowBaggage,
} from './telemetry.js';

export type { DeleteRunDataResult, DeleteRunsDataResult, Event, WorkflowRun };

// per-copy-ok: caches this copy's own dynamic import of its spec 9 module,
// which is per-copy as well.
let spec9OrchestratorModule: Promise<Orchestrator> | undefined;

/**
 * The orchestrator that drives a run of `specVersion` (see
 * `runtime/delivery.ts`). The spec 9 one is loaded on the first spec 9
 * delivery: spec 9 runs are opt-in, so a process that only drives spec 8 runs
 * never evaluates it.
 */
async function orchestratorForSpecVersion(
  specVersion: number
): Promise<Orchestrator> {
  if (specVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR) return spec8Orchestrator;
  spec9OrchestratorModule ??= import('./runtime/spec9/delivery.js').then(
    (module) => module.spec9Orchestrator,
    (error) => {
      // A failed load is not cached, so the next delivery tries again.
      spec9OrchestratorModule = undefined;
      throw error;
    }
  );
  return spec9OrchestratorModule;
}

export { WorkflowSuspension } from './global.js';
export {
  type HealthCheckOptions,
  type HealthCheckResult,
  healthCheck,
} from './runtime/helpers.js';
export {
  type PrecompiledQuickJSModules,
  setPrecompiledQuickJSModules,
} from './runtime/quickjs-precompiled.js';
export {
  getHookByToken,
  type Hook,
  type ResumedHook,
  resumeHook,
  resumeWebhook,
} from './runtime/resume-hook.js';
export {
  getRun,
  Run,
  type WorkflowReadableStream,
  type WorkflowReadableStreamOptions,
  type WorkflowRunWritableStreamOptions,
} from './runtime/run.js';
export {
  type CancelRunOptions,
  cancelRun,
  cancelRuns,
  deleteRuns,
  listStreams,
  pendingWakeUpWaits,
  type ReadStreamOptions,
  type RecreateRunOptions,
  type ReenqueueRunOptions,
  readStream,
  recreateRunFromExisting,
  reenqueueRun,
  type StopSleepOptions,
  type StopSleepResult,
  wakeUpRun,
} from './runtime/runs.js';
export {
  type DynamicStartOptions,
  type DynamicWorkflowOptions,
  type DynamicWorkflowStepReference,
  type StartHookOptions,
  type StartOptions,
  type StartOptionsBase,
  type StartOptionsWithDeploymentId,
  type StartOptionsWithoutDeploymentId,
  start,
} from './runtime/start.js';
export {
  createWorld,
  createWorldFromModule,
  getWorld,
  getWorldHandlers,
  setWorld,
  type WorldFactoryModule,
} from './runtime/world.js';

/**
 * Refuse a queue delivery whose run was created in a different environment than
 * this deployment runs in.
 *
 * `start()` performs two writes that must land in the same tenant: the
 * `run_created` event, attributed to whatever environment the *caller*
 * authenticates as, and the queue message, pinned to a *deployment*. A
 * misconfigured caller can split them, writing the run to one environment
 * while addressing the message to a deployment in another. The consumer then
 * finds no run under its own tenant and the backend's resilient start
 * (`run_started` creates the run when `run_created` was never seen) mints a
 * SECOND copy of the same run id in this environment. Both copies are real: the
 * creator's sits pending forever, this one executes, and every subsequent
 * cross-tenant queue ack fails to find its message.
 *
 * Nothing external is needed to catch this: the creator's environment rides the
 * message in `runInput.environment` and this process already knows its own. So
 * compare them and stop BEFORE `run_started`, the write that would create the
 * fork. Refusing after it would be too late.
 *
 * Returns `true` when the caller must abandon the delivery. Skipped whenever
 * either side is unknown, which keeps every existing setup on its current
 * behavior: worlds with no environment dimension (`world-local`,
 * `world-postgres`) don't implement `getEnvironment`, and runs started by an
 * older SDK carry no `environment` field.
 */
function refuseCrossEnvironmentDelivery({
  world,
  runInput,
  runId,
  runLogger,
}: {
  world: World;
  runInput: RunInput | undefined;
  runId: string;
  runLogger: Logger;
}): boolean {
  const creatorEnvironment = runInput?.environment;
  if (!creatorEnvironment) return false;

  const currentEnvironment = world.getEnvironment?.();
  if (!currentEnvironment || currentEnvironment === creatorEnvironment) {
    return false;
  }

  runLogger.error(
    `Refusing to run this workflow: it was created in the "${creatorEnvironment}" ` +
      `environment but this deployment runs in "${currentEnvironment}". ` +
      'Executing it here would create a second copy of the same run id in ' +
      'both environments — one pending forever, one running — so the queue ' +
      'message is being discarded without executing and without retrying. ' +
      'The client that called start() wrote the run to its own environment ' +
      'but addressed the queue message to a deployment in another one. Check ' +
      'that the environment that client authenticates as (WORKFLOW_VERCEL_ENV ' +
      "for CLI and CI clients, or the OIDC token's environment inside a " +
      'deployment) matches the environment of the deployment it targets. The ' +
      `run it created is still pending in "${creatorEnvironment}" and will ` +
      'not run.',
    {
      workflowRunId: runId,
      creatorEnvironment,
      currentEnvironment,
      pinnedDeploymentId: runInput?.deploymentId,
    }
  );
  return true;
}

/**
 * Log when a `start()`-enqueued message pinned to one deployment is delivered
 * to a different one.
 *
 * A first-delivery message carries `runInput.deploymentId` (the deployment
 * `start()` addressed it to), so comparing that against this handler's own
 * deployment detects mis-delivery directly. This is a DIAGNOSTIC, not a gate:
 * it warns and lets the invocation proceed, deliberately.
 *
 * Why this one only warns while its environment sibling above refuses: a
 * differing deployment id is not by itself evidence of the fork we care about.
 * The environment pair is exact (two named environments that disagree) and it
 * is the dimension the run's tenant is keyed on. Deployment ids disagree for
 * benign reasons too: `world-local` derives its id from the installed package
 * version (`dpl_local@<version>`), so upgrading the SDK mid-run changes it with
 * nothing wrong. Refusing on that signal would strand correct runs, and
 * refusing before `run_started` leaves no server-side record to explain why.
 * Anyone tempted to promote this to a hard failure has to handle that first.
 *
 * Skipped unless BOTH ids are known: `getDeploymentId()` throws in worlds that
 * require a deployment and have none, and a re-enqueued message carries no
 * `runInput` at all.
 */
async function warnOnDeploymentPinningMismatch({
  world,
  runInput,
  runId,
  runLogger,
}: {
  world: World;
  runInput: RunInput | undefined;
  runId: string;
  runLogger: Logger;
}): Promise<void> {
  const pinnedDeploymentId = runInput?.deploymentId;
  if (!pinnedDeploymentId) return;

  let currentDeploymentId: string | undefined;
  try {
    currentDeploymentId = await world.getDeploymentId();
  } catch {
    // Worlds that require a deployment id throw when there isn't one. That is
    // not a mismatch: there is nothing to compare against.
    return;
  }
  if (!currentDeploymentId || currentDeploymentId === pinnedDeploymentId) {
    return;
  }

  runLogger.error(
    'Queue message was delivered to a deployment it was not pinned to. ' +
      'The run was created targeting a different deployment, so this ' +
      'invocation may be replaying against code the run was not started on. ' +
      'Continuing — this is expected if the Workflow SDK version changed ' +
      'mid-run in local development, where the deployment id is derived from ' +
      'that version.',
    {
      workflowRunId: runId,
      pinnedDeploymentId,
      currentDeploymentId,
    }
  );
}

/**
 * Creates a single route which handles workflow execution requests,
 * executing steps inline when possible to reduce function invocations
 * and queue overhead.
 *
 * The handler loops: replay workflow → execute step inline → replay → ...
 * until the workflow completes, times out, or encounters non-step suspensions.
 * The design is described in `./runtime/eager-processing.md`.
 *
 * @param workflowCode - The workflow bundle code containing all workflow functions
 * @returns A function that can be used as a Vercel API route
 */
export function workflowEntrypoint(
  workflowCode: string,
  options?: {
    namespace?: string;
    routeModuleBodyStartedAt?: number;
    basePath?: string;
    /**
     * Header of the QuickJS engine's baseline heap for `workflowCode`,
     * prebuilt by the workflow builder; the heap itself is a file read with
     * `loadAsset`. Only read by runs on the QuickJS engine; ignored when it
     * was built by different engine code or for different workflow code.
     */
    quickjsBaseline?: PrebuiltQuickJSBaseline;
    /**
     * Reads a file the workflow builder shipped with this route, by name.
     * Generated per framework integration, which knows where its
     * deployment output puts the files. QuickJS requires its engine binaries
     * but can recompute a missing baseline. Node runs never call this loader.
     */
    loadAsset?: WorkflowAssetLoader;
  }
): (req: Request) => Promise<Response> {
  const selectOrchestrator = experimentalCore() ?? orchestratorForSpecVersion;
  setWorkflowBasePath(options?.basePath);
  // The route this handler is mounted at, base path included (Next.js'
  // `basePath`, `workflows.experimentalRoutePrefix`, NestJS' global prefix).
  // It is fixed for the deployment, so it stays a bounded route template.
  const flowRoute = `${options?.basePath ?? ''}${WORKFLOW_FLOW_ROUTE}`;

  const namespace = resolveQueueNamespace(options?.namespace);
  const workflowPrefix = getQueueTopicPrefix('workflow', namespace);

  const handler = (worldHandlers: World) =>
    worldHandlers.createQueueHandler(
      workflowPrefix,
      withRunInputs(worldHandlers)(async (message_, metadata, activity) => {
        // T2 of the hook-resume TTR window (see runtime/resume-latency.ts):
        // the instant this consumer began, before message parsing. Only used
        // when the message turns out to carry resume timing; taking it
        // unconditionally keeps it honest for the deliveries that do.
        const handlerEnteredAtMs = Date.now();
        // A lock tick (`WorldCapabilities.lockTicks`) travels on its own
        // reserved queue inside the workflow topics. It is no run's
        // message: run it before anything below reads one.
        if (isLockTickQueueName(metadata.queueName)) {
          const tick = LockTickPayloadSchema.safeParse(message_);
          if (!tick.success) {
            runtimeLogger.error('Dropping a malformed lock tick message', {
              messageId: metadata.messageId,
            });
            return;
          }
          // The re-arm and the wakes go to this route's own namespace,
          // resolved at build time, not to what this process's env says.
          await handleLockTick(worldHandlers, tick.data, metadata, {
            namespace,
          });
          return;
        }

        // Check if this is a health check message. It is a queue delivery
        // like any other, so it passed the route's queue auth check (the
        // World's queue sends it with the key). It only writes a status
        // response to a stream named by a correlationId the caller knows.
        const healthCheck = parseHealthCheckPayload(message_);
        if (healthCheck) {
          await handleHealthCheckMessage(
            healthCheck,
            worldHandlers.specVersion
          );
          return;
        }

        const message = WorkflowInvokePayloadSchema.parse(message_);
        const {
          runId,
          traceCarrier: incomingTraceCarrier,
          requestedAt,
          stepId: incomingStepId,
          runInput,
          hookResumeTiming,
        } = message;

        // --- Hook-resume TTR telemetry (runtime/resume-latency.ts) ---
        // Threaded through this invocation and CONSUMED by the first durable
        // step that follows the resumption, cleared at that point so a later
        // step, a retry, or a redelivery never re-reports the same resume.
        //
        // Two delivery shapes carry timing:
        //  - the resume's own invocation (no `stepId`): the producer's T0/T1
        //    ride the message and this handler's entry is T2.
        //  - a step this invocation handed to another invocation (`stepId`
        //    present): the resuming invocation already stamped T2..T4 onto
        //    the message, so they are read back verbatim.
        let resumeTracking = resumeTrackingFromMessage(
          hookResumeTiming,
          incomingStepId !== undefined ? 'dispatched' : 'inline'
        );
        if (resumeTracking && incomingStepId === undefined) {
          resumeTracking.consumerStartedAtMs = handlerEnteredAtMs;
        }
        if (
          resumeTracking &&
          !Number.isFinite(resumeTracking.consumerStartedAtMs)
        ) {
          // A step message from a producer that forwarded timing without the
          // consumer boundaries. Nothing additive can be reported.
          resumeTracking = undefined;
        }
        // `start()` always attaches a trace carrier, but
        // serializeTraceCarrier() returns `{}` when no OTEL SDK is registered
        // or no span is active, so treat an empty carrier the same as an
        // absent one so linked mode falls back to a fresh origin instead of
        // forwarding a useless `{}` forever.
        const traceContext = isUsableTraceCarrier(incomingTraceCarrier)
          ? incomingTraceCarrier
          : undefined;
        const { requestId } = metadata;
        const workflowName = metadata.queueName.slice(workflowPrefix.length);

        const runLogger = runtimeLogger.forRun(runId, workflowName);
        const maxQueueDeliveries = getMaxQueueDeliveries();
        let runSpec: RunSpec;
        let forwardingWorld: World | undefined;
        try {
          runSpec = await resolveRunSpec(message);
          // Forwarding is not an orchestrator attempt. If the original ack
          // was lost, another keyed wake is safe; failing the live run isn't.
          if (runSpec.requeueOn) {
            const { run, specVersion, requeueOn } = runSpec;
            if (isTerminalWorkflowRunStatus(run.status)) return;
            const attributes = {
              ...Attribute.WorkflowRunId(runId),
              ...Attribute.WorkflowRunSpecVersion(specVersion),
            };
            const forward = () =>
              queueMessage(
                requeueOn,
                metadata.queueName,
                { ...message, runSpecVersion: specVersion },
                { deploymentId: run.deploymentId || undefined, specVersion }
              );
            forwardingWorld = requeueOn;
            await withWorkflowBaggage(
              { workflowRunId: runId, workflowName },
              () =>
                trace('workflow.route.forward_wake', { attributes }, forward)
            );
            // Info, not debug: these wakes come from a producer on an
            // older SDK (a `resumeHook()` on an earlier deployment), and
            // nothing else in this run's logs names that sender.
            runLogger.info(
              'Forwarded an unstamped wake from an older SDK to the serialized queue',
              { specVersion }
            );
            return;
          }
        } catch (error) {
          // Routing only reports a missing run for an unkeyed wake. A few
          // redeliveries cover a read that misses a run a later read finds;
          // after them the wake is acknowledged, well before the cap.
          const missingRun =
            forwardingWorld === undefined && WorkflowRunNotFoundError.is(error);
          const deliveryLimit = missingRun
            ? Math.min(maxQueueDeliveries, UNKEYED_WAKE_MISSING_RUN_DELIVERIES)
            : maxQueueDeliveries;
          if (metadata.attempt <= deliveryLimit) {
            throw error;
          }
          const world = forwardingWorld ?? (await getWorld());
          const retryable = forwardingWorld
            ? isRetryableWakeForwardError(error, forwardingWorld)
            : isRetryableWorldError(error);
          if (!isUnkeyedWake(message, world) || retryable) {
            throw error;
          }
          if (missingRun) {
            runLogger.warn(
              'The run of an unstamped wake was not found. Acknowledging the wake.',
              { attempt: metadata.attempt }
            );
            return;
          }
          const status =
            typeof error === 'object' && error !== null
              ? ((error as { status?: unknown }).status ??
                (error as { statusCode?: unknown }).statusCode)
              : undefined;
          runLogger.error(
            'Could not route an unstamped wake within the delivery limit. The run is unchanged. Check the queue and re-enqueue the run if it is waiting for this wake.',
            {
              attempt: metadata.attempt,
              phase: forwardingWorld ? 'forward' : 'routing',
              errorName: error instanceof Error ? error.name : 'UnknownError',
              ...(typeof status === 'number' && Number.isInteger(status)
                ? { status }
                : {}),
            }
          );
          return;
        }
        let orchestrator: Orchestrator;
        try {
          orchestrator = await selectOrchestrator(runSpec.specVersion);
        } catch (err) {
          // The spec 9 orchestrator is loaded on demand, so a bundle whose
          // spec 9 chunk cannot load fails here on every delivery, before the
          // max-deliveries check below (which needs the orchestrator to write
          // the run's failure). Each failure is logged, and the delivery cap
          // still bounds it: past the cap the message is acknowledged, leaving
          // the run in its current state, instead of redelivering until the
          // queue's retention expires.
          const pastCap = metadata.attempt > maxQueueDeliveries;
          runLogger.error(
            pastCap
              ? `Failed to load the orchestrator for spec version ${runSpec.specVersion} after ${metadata.attempt} delivery attempts. ` +
                  'The message is being acknowledged, and the run will remain in its current state until manually resolved. ' +
                  'This points to a broken deployment bundle.'
              : `Failed to load the orchestrator for spec version ${runSpec.specVersion}; retrying via queue redelivery ` +
                  `(${metadata.attempt}/${maxQueueDeliveries})`,
            {
              attempt: metadata.attempt,
              specVersion: runSpec.specVersion,
              errorName: err instanceof Error ? err.name : 'UnknownError',
              errorMessage: err instanceof Error ? err.message : String(err),
              errorStack: err instanceof Error ? err.stack : undefined,
            }
          );
          if (pastCap) return;
          throw err;
        }

        if (
          metadata.attempt > maxQueueDeliveries &&
          orchestrator.countsTowardMaxDeliveries(message)
        ) {
          const maxDeliveriesDescription = describeError(
            undefined,
            RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED
          );
          runLogger.error(
            `Workflow handler exceeded max deliveries (${metadata.attempt}/${maxQueueDeliveries})`,
            {
              attempt: metadata.attempt,
              errorCode: maxDeliveriesDescription.errorCode,
              errorAttribution: maxDeliveriesDescription.attribution,
            }
          );
          let encryptionKey: PayloadKey | undefined;
          let dehydratedError: Uint8Array;
          // No run is loaded past the ceiling; the terminal write returns it.
          let failedRun: WorkflowRun | undefined;
          const fenceRefused = new Error(
            `Max-deliveries failure of run "${runId}" was refused by the in-band fence; redelivering to retry it`
          );
          try {
            const world = await getWorld();
            const getEncryptionKey = memoizeEncryptionKey(world, runId);
            const err = new FatalError(
              `Workflow exceeded maximum queue deliveries (${metadata.attempt}/${maxQueueDeliveries})`
            );
            encryptionKey = await getEncryptionKey();
            dehydratedError = await dehydrateRunError(
              err,
              runId,
              encryptionKey
            );
            const written = await orchestrator.writeMaxDeliveriesFailure(
              world,
              runId,
              {
                error: dehydratedError,
                errorCode: RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED,
              },
              requestId,
              namespace
            );
            if (written === 'superseded') {
              // A refusal does not prove that another orchestrator is
              // running: the World also refuses a write whose own position it
              // sealed, and then nothing else is queued for the run. Throw so
              // the queue redelivers this message. The redelivery is still
              // past the ceiling, so it only retries this terminal write from
              // a fresh load, and finds the run terminal (and acknowledges) if
              // a live orchestrator did finish it. A fresh wake would restart
              // the delivery count instead.
              runLogger.warn(
                'Max-deliveries failure refused by the in-band fence; retrying via queue redelivery',
                { attempt: metadata.attempt }
              );
              throw fenceRefused;
            }
            failedRun = written.run;
          } catch (err) {
            if (err === fenceRefused) throw err;
            if (EntityConflictError.is(err) || RunExpiredError.is(err)) {
              // Run already finished, consume the message silently
              return;
            }
            // A transient backend failure (429 / 5xx / transport) must not
            // abandon the run: acking here leaves it `running` with no message
            // left to drive it. Throw so the queue redelivers with its backoff
            // (honoring a 429's Retry-After); the redelivery is still past the
            // ceiling, so it only retries this terminal write, never the replay.
            // This relies on the World redelivering past the ceiling: VQS and
            // world-local do, while world-postgres currently caps its jobs at
            // exactly this delivery (#4427, fixed by #4428).
            if (isRetryableWorldError(err)) {
              runLogger.warn(
                'Transient error marking run as failed after max deliveries, retrying via queue redelivery',
                {
                  attempt: metadata.attempt,
                  errorName: err instanceof Error ? err.name : 'UnknownError',
                  errorMessage:
                    err instanceof Error ? err.message : String(err),
                }
              );
              throw err;
            }
            runLogger.error(
              `Failed to mark run as failed after ${metadata.attempt} delivery attempts. ` +
                `A persistent error is preventing the run from being terminated. ` +
                `The run will remain in its current state until manually resolved. ` +
                `This is most likely due to a persistent outage of the workflow backend ` +
                `or a bug in the workflow runtime and should be reported to the Workflow team.`,
              {
                attempt: metadata.attempt,
                errorName: err instanceof Error ? err.name : 'UnknownError',
                errorMessage: err instanceof Error ? err.message : String(err),
                errorStack: err instanceof Error ? err.stack : undefined,
              }
            );
            return;
          }
          await afterRunFailed(
            await getWorld(),
            failedRun ?? runId,
            workflowName,
            dehydratedError,
            encryptionKey,
            RUN_ERROR_CODES.MAX_DELIVERIES_EXCEEDED
          );
          return;
        }

        // --- Trace correlation mode ---
        // 'linked' (default): the workflow.execute span below stays a CHILD
        // of the local delivery (flow-route) context, so one invocation
        // (route handler, workflow replay, inline steps, event writes) is a
        // single bounded trace. The run-origin context travels as a span
        // LINK (not a parent), and re-enqueues forward the original carrier
        // unchanged, so a (potentially hours-long) run is never stitched
        // into one giant trace across invocations.
        // 'continuous': legacy behavior, where the restored run-origin context
        // becomes the parent of this invocation's spans.
        const traceMode = getWorkflowTraceMode();

        // Trace carrier to attach to messages this invocation enqueues.
        // See getNextTraceCarrier for the linked/continuous semantics.
        const nextTraceCarrier = (): Promise<Record<string, string>> =>
          getNextTraceCarrier(traceMode, traceContext);

        // Span links to the incoming delivery context and (in linked mode)
        // the run-origin context from the trace carrier.
        const spanLinks = await buildInvocationSpanLinks(
          traceMode,
          traceContext
        );

        // The replay budget covers orchestration work between steps, not inline
        // step bodies. It is checked between loop iterations; step bodies use
        // the platform timeout and NO_INLINE_REPLAY_AFTER_MS guard instead.
        const replayBudget = new ReplayBudget();

        // In linked mode the run-origin context is NOT restored as the
        // active (parent) context: passing `undefined` makes
        // withTraceContext a passthrough, so the workflow.execute span below
        // stays a child of the local delivery (flow-route) context and the
        // run-origin travels as a span link instead.
        const parentTraceCarrier =
          traceMode === 'continuous' ? traceContext : undefined;
        // Queue-delivered invocation: CONSUMER kind, matching the
        // queue-delivered step.execute span.
        const spanKind = await getSpanKind('CONSUMER');
        return await withTraceContext(parentTraceCarrier, async () => {
          return await withWorkflowBaggage(
            { workflowRunId: runId, workflowName },
            async () => {
              const world = await trace('workflow.route.get_world', async () =>
                getWorld()
              );
              // Both checks below look at `runInput`, so both are no-ops on a
              // re-enqueued message (which carries none): they only ever run on
              // a first delivery, the one that could create the run.
              //
              // Returning acks the message. That is deliberate: the mismatch is
              // baked into this message, so every redelivery would reach the
              // same verdict, and throwing would hot-loop the handler until
              // MAX_QUEUE_DELIVERIES with the same error each time. It matches
              // how the run_started path already discards deliveries whose
              // verdict cannot change (EntityConflictError, RunExpiredError).
              if (
                refuseCrossEnvironmentDelivery({
                  world,
                  runInput,
                  runId,
                  runLogger,
                })
              ) {
                return;
              }
              // Diagnostic only. See the helper for why this warns instead of
              // refusing the invocation.
              await warnOnDeploymentPinningMismatch({
                world,
                runInput,
                runId,
                runLogger,
              });
              return trace(
                `workflow.execute ${workflowDisplayName(workflowName)}`,
                { kind: spanKind, links: spanLinks },
                async (span) => {
                  span?.setAttributes({
                    ...Attribute.WorkflowName(workflowName),
                    ...Attribute.WorkflowOperation('execute_v2'),
                    ...Attribute.MessagingSystem('vercel-queue'),
                    ...Attribute.MessagingDestinationName(metadata.queueName),
                    ...Attribute.MessagingMessageId(metadata.messageId),
                    ...Attribute.MessagingOperationType('process'),
                    ...getQueueOverhead({ requestedAt }),
                    ...Attribute.WorkflowRunId(runId),
                    ...Attribute.WorkflowTracePropagated(!!traceContext),
                    ...Attribute.WorkflowTraceMode(traceMode),
                    // Which orchestrator handles the delivery, and how the
                    // queue counts it: a coalesced re-run or a handoff
                    // keeps `attempt` and advances `deliveryCount`.
                    ...Attribute.WorkflowRunSpecVersion(runSpec.specVersion),
                    ...Attribute.WorkflowDeliveryAttempt(metadata.attempt),
                    ...(metadata.deliveryCount !== undefined
                      ? Attribute.WorkflowDeliveryCount(metadata.deliveryCount)
                      : {}),
                  });
                  return orchestrator.runDelivery({
                    message,
                    metadata,
                    activity,
                    workflowCode,
                    namespace,
                    world,
                    span,
                    runLogger,
                    workflowName,
                    requestId,
                    resumeTracking,
                    nextTraceCarrier,
                    replayBudget,
                    prefetchedRun: runSpec.run,
                    runSpecVersion: runSpec.specVersion,
                    quickjsBaseline: options?.quickjsBaseline,
                    loadAsset: options?.loadAsset,
                  });
                }
              );
            }
          );
        });
      })
    );

  // The handler, with the World it was built for (which declares how its
  // deliveries are authenticated) and the refusal log (process-wide; see
  // `createQueueAuthRefusalLogger`).
  let cachedRoute:
    | {
        handler: (req: Request) => Promise<Response>;
        world: World;
        logQueueAuthRefusal: () => void;
      }
    | undefined;
  let invocationCount = 0;
  const entrypointCreatedAt = Date.now();
  const routeModuleBodyInitMs =
    typeof options?.routeModuleBodyStartedAt === 'number'
      ? entrypointCreatedAt - options.routeModuleBodyStartedAt
      : undefined;

  return withHealthCheck(async (req) => {
    invocationCount += 1;
    const handlerCached = cachedRoute !== undefined;
    const spanKind = await getSpanKind('SERVER');

    return trace(
      'workflow.route.flow',
      {
        kind: spanKind,
        attributes: {
          ...Attribute.WorkflowRouteType('flow'),
          ...Attribute.FaasInstance(getComputeInstanceId()),
          ...Attribute.WorkflowRouteHandlerCached(handlerCached),
          ...Attribute.WorkflowRouteInvocationCount(invocationCount),
          ...Attribute.WorkflowRouteEntrypointAgeMs(
            Date.now() - entrypointCreatedAt
          ),
          ...(routeModuleBodyInitMs === undefined
            ? {}
            : Attribute.WorkflowRouteModuleBodyInitMs(routeModuleBodyInitMs)),
          ...Attribute.HttpRequestMethod(req.method),
          ...Attribute.HttpRoute(flowRoute),
        },
      },
      async (span) => {
        if (!cachedRoute) {
          cachedRoute = await trace('workflow.route.init', async () => {
            // The full runtime World, not `getWorldHandlers()`. That accessor
            // owns a second, build-time-safe cache, so calling it here built a
            // second World in the same process: duplicate connection pools and
            // queue workers for a stateful World, plus a second copy of that
            // world package's modules once it is bundled, which is what
            // silently demoted the events WebSocket transport to HTTP. #3665.
            //
            // The span keeps its original name. It is a distinct span from the
            // per-request `workflow.route.get_world` at the top of the flow
            // route, and renaming it would collide with that one.
            const worldHandlers = await trace(
              'workflow.route.get_world_handlers',
              async () => getWorld()
            );
            logQueueAuthSetting(worldHandlers);
            return {
              handler: handler(worldHandlers),
              world: worldHandlers,
              logQueueAuthRefusal: createQueueAuthRefusalLogger(),
            };
          });
        }

        // Before the handler reads the body or touches any run: a request
        // that does not carry the app's queue key is refused and dropped
        // (see `authorizeQueueDelivery`). Covers every delivery
        // to this route, health checks and invocations included.
        const refusal = await authorizeQueueDelivery(cachedRoute.world, req);
        if (refusal) {
          cachedRoute.logQueueAuthRefusal();
          // Counted, not awaited: the 401 does not wait on a meter. The route
          // label is the route template, never the request's path: routers
          // send `/flow/`, `/flow//` and the like to this same handler, so the
          // path would let a forgery flood mint unbounded series.
          void recordQueueDeliveryRefused({
            world: resolveWorkflowTargetWorld(),
            route: WORKFLOW_FLOW_ROUTE,
            reason: refusal.reason,
          });
          span?.setAttributes(
            Attribute.HttpResponseStatusCode(refusal.response.status)
          );
          return refusal.response;
        }

        const response = await cachedRoute.handler(req);
        if (response instanceof Response) {
          span?.setAttributes(
            Attribute.HttpResponseStatusCode(response.status)
          );
        }
        return response;
      }
    );
  });
}
