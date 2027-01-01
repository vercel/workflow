import type { World } from '@workflow/world';
import { mintedSpecVersion } from '@workflow/world';
import { createAnalytics } from './analytics.js';
import { createRunId, describeRun, regionForRunId } from './create-run-id.js';
import { uploadDynamicWorkflowCode } from './dynamic-code.js';
import { createGetEncryptionKeyForRun } from './encryption.js';
import { validateRunExecutionContext } from './execution-context.js';
import { getDeadline } from './get-deadline.js';
import { instrumentObject } from './instrumentObject.js';
import { createLockTick } from './lock-ticks.js';
import { createQueue, recordStepExecution } from './queue.js';
import { createResolveLatestDeploymentId } from './resolve-latest-deployment.js';
import { createStorage } from './storage.js';
import { createStreamer } from './streamer.js';
import { type APIConfig, resolveClientEnvironment } from './utils.js';

export { createAnalytics } from './analytics.js';
export { createRunId, describeRun, regionForRunId } from './create-run-id.js';
export { uploadDynamicWorkflowCode } from './dynamic-code.js';
export {
  createGetEncryptionKeyForRun,
  deriveRunKey,
  fetchRunKey,
} from './encryption.js';
export {
  MAX_EXECUTION_CONTEXT_BYTES,
  validateRunExecutionContext,
} from './execution-context.js';
export { createQueue, vercelTriggerConsumerGroup } from './queue.js';
export { createStorage } from './storage.js';
export { createStreamer } from './streamer.js';
export type { APIConfig } from './utils.js';
/**
 * Open a run's WebSocket events channel and return its release (or
 * `undefined` when the World writes over HTTP). Event writes for that run go
 * over the socket while at least one claim is held. The flow route already
 * does this for queue deliveries; call it yourself when you write a run's
 * events from anywhere else, and call the release when you are done, or the
 * open socket keeps the process alive.
 */
export { openWsChannel as openEventsChannel } from './ws-transport.js';

/**
 * `WORKFLOW_EXPERIMENTAL_VERCEL_USAGE` is `1` or `true` (any case), the same
 * values `WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS` accepts. Read when the
 * World is created.
 */
function isVercelUsageEnabled(): boolean {
  const raw = process.env.WORKFLOW_EXPERIMENTAL_VERCEL_USAGE;
  if (raw === undefined) return false;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export function createWorld(config?: APIConfig): World {
  // Project ID for HKDF key derivation context.
  // Use config value first (set correctly by CLI/web), fall back to env var (runtime).
  const projectId =
    config?.projectConfig?.projectId || process.env.VERCEL_PROJECT_ID;
  // Read once: the runtime validates this declaration, and `run_started`
  // attests the same value (see `APIConfig.mintedSpecVersion`). The backend
  // fences in-band writes (`capabilities.inBandFence` below), reserves rate
  // limit slots (`capabilities.rateLimits`) and keeps concurrency locks
  // (`capabilities.locks`), so new runs are spec 11 by default;
  // `WORKFLOW_SPEC_VERSION=8` keeps them on spec 8.
  const specVersion = mintedSpecVersion(process.env, {
    inBandFence: true,
    rateLimits: true,
    locks: true,
  });
  config = { ...config, mintedSpecVersion: specVersion };
  // `analytics.usage` only with WORKFLOW_EXPERIMENTAL_VERCEL_USAGE=1.
  const analytics = createAnalytics(config, { usage: isVercelUsageEnabled() });
  const usage = analytics.usage;

  return {
    // The version is what tells the backend which id scheme a run uses: it is
    // stamped on `run_created` and read back on every later write, so a run
    // created before spec 6 keeps its ULIDs for its whole life even though this
    // adapter now asks for slot-numbered ids.
    //
    // Declared as the runtime's current version rather than as the literal
    // version that introduced slots: a bump has to move this declaration with
    // it, or the runtime's compatibility floor rises past the adapter shipped
    // alongside it and rejects it (see `assertWorldSupportsRuntimeProtocol`).
    specVersion,
    capabilities: {
      hookRetention: { active: true },
      // `start({ hook })` admission. Only used when a caller passes `hook` to
      // `start()`. See `start-hook.ts` in @workflow/world for the contract the
      // server implements.
      atomicStartHook: { active: true },
      // One orchestrator delivery per single-orchestrator run at a time: its
      // orchestrator messages carry the run id as a VQS concurrency key on
      // the flow topic (see queue.ts). Spec-8 runs keep the shared,
      // unserialized flow topic.
      //
      // Part of the spec-9 contract rather than capabilities: the backend
      // stores an in-band event's `occurredAt` as its `createdAt` (clamped
      // only for clock skew beyond an hour ahead or a week behind), and
      // orders a batch per entity (409 `batch-earlier-item-failed` behind a
      // refused item of the same correlation id).
      maxConcurrency: true,
      // Vercel deployments are atomic and immutable, so a deployment id names
      // one fixed build for its whole lifetime.
      deploymentAffinity: true,
      // `queue()` passes `experimental_hold` to Vercel Queues' send-and-hold.
      // Support, not configuration: a queue service with it switched off
      // answers `not_held` / `unsupported` and delivers the message as usual.
      experimental_queueHold: true,
      // Cached hook writes use a distinct endpoint that rejects before writing
      // when the backend cannot enforce the required deduplication contract.
      resolvedHookResume: true,
      // The backend fences in-band writes on every sealed-log run (spec >= 7,
      // the backend's event sequencer): a stale one is refused with 412
      // `in-band-superseded`, carrying the run's `seq` and `seqInBand`
      // (`InBandSupersededError`), and nothing is allocated for it. On an
      // older run an in-band write is a 400 `in-band-fence-unsupported`,
      // never an unfenced write, so a client fences by the run's spec
      // version. A list response carries `snapshot` and a single create
      // carries `allocated` where the backend reports them (events-v4.ts); a
      // run whose list carries no snapshot is still fenced, and its refusals
      // carry the counters. Single-orchestrator runs (spec >= 9) always list
      // one, which the runtime requires.
      inBandFence: true,
      // The backend stores an in-band write's `consumedThrough` with its
      // event and returns it on every read, so a replay consumes the log in
      // the order the live run did. The runtime checks each answer: against
      // a backend that drops the field it stops the delivery once and stays
      // off for the process (`isRunAheadLiveOrderDisabledFor`).
      consumedThrough: true,
      // The backend refuses every item of an in-band batch behind an
      // outcome it refused, so a step's start never commits above the
      // missing outcome it was decided from.
      batchOutcomeBarrier: true,
      // `experimental_rateLimit()`: the backend reserves each call's slot
      // when the call's in-band `rate_created` is written, and commits the
      // decision in its place. It refuses rate events on runs below spec 10,
      // and any it cannot decide, so no call is recorded without a
      // reservation.
      rateLimits: true,
      // world-vercel's batch decides a rate event on a spec 10 run as the
      // single write does, so the in-band writer sends rate limit calls made
      // at once in one batch, and a call's write beside the step outcome
      // before it.
      rateEventsInBatch: true,
      // `experimental_lock()`: the World asks the key's lock when a call's
      // in-band `lock_created` is written and commits what it decided in its
      // place, claims and releases on `lock_acquired` and `lock_released`,
      // and reclaims a run's calls when it ends, answering every write that
      // hands a slot on with `lockHandoffs`. It refuses lock events on runs
      // below spec 11. Lock writes are never batched (`createBatch` refuses
      // them), so `rateEventsInBatch` above stays rate-only.
      locks: true,
      // Lock ticks (`locks.tick` below): the runtime marks each
      // `lock_created` with `lockTicks`, and the World may answer a waiting
      // call with the tick serving its queue. The runtime arms it on this
      // deployment's lock tick queue, inside the flow topics, and the flow
      // route runs it. Tick messages carry `lock-tick:<id>` as their
      // concurrency key (`concurrencyKeyOf` in queue.ts). Against a World
      // that names no tick, nothing changes.
      lockTicks: true,
      // Lock priority: the World orders each key's queue by the calls'
      // `priority` (sent as `lockPriority` on `lock_created`), refuses a
      // repeat of a call with another priority, and echoes it on the
      // committed lock events.
      lockPriority: true,
      // The server implements the takeover protocol behind
      // `createHook({ experimental_force: true })`. Static rather than
      // attested per lookup,
      // because the decision is made at `createHook()` time, before any
      // lookup; against a server that has it switched off (or predates it)
      // a forced creation is answered with `hook_conflict`, which the
      // runtime reports as an unsupported-World failure rather than a win.
      hookForceClaim: true,
      // Stored with the run (inline, or behind `uploadDynamicWorkflowCode`
      // for large definitions). The server refuses a dynamic `run_created`
      // for a project outside its rollout, so `start()` fails at the write.
      dynamicWorkflowCode: true,
      // Declares adapter support for `QueueOptions.routing = 'follow'`: sends
      // via `@vercel/queue`'s `Queue` with `routing: 'follow'` so messages
      // follow promotions, rollbacks, and rolling releases instead of pinning
      // to a single deployment. Vercel Queues follow routing is early-access
      // and must be enabled on the project for `'follow'` sends to be accepted.
      queueFollowRouting: true,
      // NOTE: the backend half of resumeHook()'s lazy path (that
      // the server enforces the `(runId, resumeId)` dedup constraint) is
      // NO LONGER a static world capability here. It is attested per-lookup by
      // the server via `Hook.resumeCapabilities.hookResumeDedupVersion`
      // (response-only, recomputed every by-token read). This lets a server
      // rollback or kill switch drop new resumes to the sequential path
      // immediately, without a redeploy of this adapter.
    },
    validateRunExecutionContext,
    getRuntimeDeadline: getDeadline,
    ...createQueue(config),
    locks: { tick: createLockTick(config) },
    ...createStorage(config),
    analytics,
    // Deprecated: run usage under its old name, while the flag is on.
    ...(usage && {
      experimental_usage: {
        getRun: (runId: string) => usage.getRun(runId),
      },
    }),
    ...instrumentObject('world.streams', createStreamer(config)),
    createRunId,
    regionForRunId,
    describeRun,
    // Reports the environment this client's writes land in, so `start()` can
    // stamp it into the queue message and the consuming deployment can detect
    // that it was handed a run created against a different environment.
    getEnvironment: () => resolveClientEnvironment(config),
    // Deferred storage for a dynamic run's workflow code, used only when the
    // definition is too large to ride the `run_created` frame inline.
    uploadDynamicWorkflowCode: (runId, params) =>
      uploadDynamicWorkflowCode(runId, params, config),
    getEncryptionKeyForRun: createGetEncryptionKeyForRun(
      projectId,
      config?.projectConfig?.teamId,
      config?.token,
      config?.dispatcher,
      config?.vercelApiUrl
    ),
    resolveLatestDeploymentId: createResolveLatestDeploymentId(config),
    telemetry: { recordStepExecution },
  };
}
