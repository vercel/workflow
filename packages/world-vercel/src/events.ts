/**
 * world-vercel event functions, v4 wire format throughout.
 *
 * This module replaces the previous v2/v3 implementation. The v4 wire
 * format uses a single length-prefixed binary frame layout in both
 * directions:
 *
 *   frame := [u32_be meta_len][cbor_meta][u32_be body_len][body_bytes]
 *
 * `cbor_meta` is the structured event metadata; `body_bytes` is the
 * opaque user payload, never CBOR-decoded by the server. See the
 * world-vercel backend's v4 handlers for the matching server-side
 * encoding and ../events-v4.ts for the wire-level client.
 *
 * Key shape changes vs. v2/v3:
 *
 *   - POST request body is one v4 frame (meta + payload). The response
 *     surfaces eventId/runId/createdAt as `x-wf-*` headers and carries
 *     a materialized EventResult. `run_started` instead returns the current
 *     event log using the same frame stream as LIST; other events use CBOR.
 *   - GET single event returns one v4 frame: the event entity in the
 *     frame meta, the user payload bytes in the frame body.
 *   - LIST events returns a stream of v4 frames terminated by a sentinel
 *     frame whose meta carries `{_end: 1, next?: cursor, hasMore: boolean}`.
 *     The old
 *     per-event `/refs` round-trip is eliminated.
 *
 * Public function signatures are unchanged: storage.ts continues to
 * wire these as `Storage['events']` and the workflow runtime sees the
 * same EventResult / Event / PaginatedResponse<Event> shapes it did on
 * the v3 path.
 */

import {
  HookForceClaimedError,
  HookNotFoundError,
  IN_BAND_SUPERSEDED_CODE,
  InBandSupersededError,
  START_HOOK_ADMISSION_REJECTED,
  WorkflowWorldError,
} from '@workflow/errors';
import {
  type AnyEventRequest,
  applyAttributeChanges,
  type BatchEventItemResult,
  type BatchEventRequest,
  type CreateEventBatchParams,
  type CreateEventParams,
  type Event,
  type EventBatchResult,
  type EventDataPayloadField,
  type EventListResponse,
  type EventResult,
  entityResolveData,
  type GetEventParams,
  getEventDataPayloadField,
  isHookEventRequiringExistence,
  isLockEventType,
  isRunCreationEvent,
  type ListEventsByCorrelationIdParams,
  type ListEventsParams,
  mintedSpecVersion,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type StartHook,
  validateUlidTimestamp,
  type WorkflowRun,
} from '@workflow/world';
import {
  AttributeValidationError,
  validateAttributeEventDataSize,
} from '@workflow/world/attributes-validation';
import {
  AfterCommitError,
  ReplayEventObserverError,
  withEventPostRetry,
} from './event-retry.js';
import {
  createHookReceivedPreloadEventV4,
  createWorkflowRunEventsBatchV4,
  createWorkflowRunEventV4,
  createWorkflowRunStartedEventV4,
  getEventsByCorrelationIdV4,
  getEventV4,
  getWorkflowRunEventsV4,
  type ListEventsV4Params,
  VercelEventWireSchema,
} from './events-v4.js';
import { decode as decodeRunId } from './run-id/index.js';
import { cancelWorkflowRunV1, createWorkflowRunV1 } from './runs.js';
import {
  type APIConfig,
  DEFAULT_RESOLVE_DATA_OPTION,
  makeRequest,
} from './utils.js';

function validateWorkflowRunIdTimestamp(id: string): string | null {
  const raw = id.startsWith('wrun_') ? id.slice('wrun_'.length) : id;
  try {
    // world-vercel run IDs may carry region metadata in tagged form; the
    // shared @workflow/world validator intentionally knows nothing about
    // that encoding. `decode()` clears the tag bit (the top bit of the
    // 48-bit timestamp field) so the timestamp validator reads the true
    // timestamp; the region/version metadata bits remain in the
    // randomness section, which the validator doesn't inspect.
    return validateUlidTimestamp(`wrun_${decodeRunId(raw).ulid}`, 'wrun_');
  } catch {
    return validateUlidTimestamp(id, 'wrun_');
  }
}

/**
 * Union of every field a user-creatable event can carry in `eventData`,
 * derived from the @workflow/world `CreateEventSchema` discriminated union
 * (via `AnyEventRequest`). Adding a field to any event schema there widens
 * this union automatically, which is what drives the exhaustiveness guard
 * below. Event types with no `eventData` (run_cancelled) and with optional
 * `eventData` (run_started, step_started, …) both contribute correctly.
 */
type EventDataField<E = AnyEventRequest> = E extends { eventData?: infer D }
  ? keyof NonNullable<D> & string
  : never;

// Events whose POST response the workflow runtime reads immediately
// (so the materialized entity must come back fully resolved).
const eventsNeedingResolve = new Set<string>([
  'run_created', // runtime reads result.run.runId
  'run_started', // runtime reads result.run (checks startedAt, status)
]);

/**
 * Whether the POST response of `data` must come back with its entity's
 * payloads resolved: the runtime reads them from it at once.
 *
 * A spec 8 `step_started` is answered with the step entity, whose `input`
 * the spec 8 step executor hydrates and runs the body with; a lazy response
 * carries a ref there instead, and the attempt fails. A single-orchestrator
 * (spec >= 9) run keeps no step entity: its step executor takes the input
 * from the step's message or its creation event, so its `step_started` stays
 * lazy.
 */
function eventNeedsResolve(data: AnyEventRequest): boolean {
  if (eventsNeedingResolve.has(data.eventType)) return true;
  return (
    data.eventType === 'step_started' &&
    (data.specVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR
  );
}

// =============================================================================
// Helpers
// =============================================================================

interface SplitEventData {
  /** Encoded payload bytes (undefined when the event has no user payload). */
  payload?: Uint8Array;
  /** Metadata fields that ride in the v4 POST frame's CBOR meta block. */
  meta: {
    deploymentId?: string;
    workflowName?: string;
    stepName?: string;
    attempt?: number;
    resumeAt?: Date;
    retryAfter?: Date;
    hookToken?: string;
    hookTokenRetentionUntil?: Date;
    hookIsWebhook?: boolean;
    hookIsSystem?: boolean;
    /** `createHook({ experimental_force })`: take the token over if held. */
    hookForce?: boolean;
    errorCode?: string;
    cancelReason?: string;
    /** Inline-ownership stamp on step_started (owning queue message ID). */
    ownerMessageId?: string;
    /** Structured executionContext, included verbatim in frame meta. */
    executionContext?: Record<string, unknown>;
    /** Initial run attributes (run_created / resilient-start run_started). */
    attributes?: Record<string, string>;
    /** attr_set change list, included verbatim in frame meta. */
    changes?: Array<Record<string, unknown>>;
    /** attr_set writer provenance, included verbatim in frame meta. */
    writer?: Record<string, unknown>;
    /** Reserved-attribute-key opt-in (attr_set / run_created / run_started). */
    allowReservedAttributes?: boolean;
    /**
     * The run's X25519 public key, base64 (run_created / resilient-start
     * run_started). Plaintext metadata, not a payload: it is not secret, and
     * the server stores it on the run entity so cross-run writers can seal to
     * it without holding the run's symmetric key.
     */
    encryptionPublicKey?: string;
    /**
     * A dynamic run's serialized workflow VM code, inline on run_created (and
     * on run_started for resilient start). Rides the meta rather than the
     * frame body because the body slot already carries the run's `input`; the
     * backend stores it behind a ref on the run and never decodes it.
     */
    dynamicWorkflowCode?: Uint8Array;
    /** Ref key of dynamic workflow code uploaded ahead of the write, for
     *  definitions too large to send inline. */
    dynamicWorkflowCodeRef?: string;
    /**
     * Atomic start Hook admission (run_created / resilient run_started).
     * Nested as `{ token, tokenRetentionUntil? }`; the retention is a Date
     * (CBOR tag 1). See `start-hook.ts` in @workflow/world for the contract.
     */
    startHook?: StartHook;
    /** Client-measured time-to-first-step ms (step_completed / step_failed). */
    ttfs?: number;
    /** Client-measured step-to-step overhead ms (step_completed / step_failed). */
    stso?: number;
    /** Progress counters taken when the STSO gap began. */
    stepCount?: number;
    eventCount?: number;
    /** Client-measured run_started-to-first-step ms (step_completed / step_failed). */
    rsfs?: number;
    /** Client-measured synchronous replay-compute ms of only the FINAL replay
     *  pass within the rsfs window, not accumulated across earlier
     *  pre-first-step passes, so it is not "the replay portion of rsfs". */
    finalSchedulingReplay?: number;
    /** Runtime optimizations active for the ttfs/stso measurement. */
    optimizations?: string[];
    /** step_created: the step's execution mode (spec >= 9). */
    inline?: boolean;
    /** step_created / wait_created / rate_created / lock_created: the
     *  creating orchestrator delivery's queue message id (spec >= 9). */
    creatorMessageId?: string;
    /** rate_created: the rate-limited key. */
    rateKey?: string;
    /** rate_created: how many calls the key admits per `ratePeriodMs`. */
    rateLimit?: number;
    ratePeriodMs?: number;
    /** rate_created: how many calls may go at once. Absent for no burst. */
    rateBurst?: number;
    /** rate_created: the call's deadline. */
    rateExpiresAt?: Date;
    /** rate_acquired after a wait: the log slot of the call's rate_created. */
    rateCreatedSlot?: number;
    /** rate_created: the call opted in to a key in the reserved `$`
     *  namespace. */
    rateAllowReservedKey?: boolean;
    /** lock_created: the key whose concurrency is limited. */
    lockKey?: string;
    /** lock_created: how many calls on the key may hold a slot at once. */
    lockConcurrency?: number;
    /** lock_created: how long a held slot lasts, in milliseconds. */
    lockLeaseTtlMs?: number;
    /** lock_created: the call opted in to a key in the reserved `$`
     *  namespace. Sent only as `true`. */
    lockAllowReservedKey?: boolean;
    /** lock_created: the call's head start in the key's queue, in whole
     *  seconds (`WorldCapabilities.lockPriority`). Sent only when it is not
     *  0. */
    lockPriority?: number;
    /** lock_created, and a lock_acquired claim: the runtime arms the lock
     *  ticks the World names (`WorldCapabilities.lockTicks`). Sent only as
     *  `true`. */
    lockTicks?: boolean;
    /** lock_acquired after a wait: the log slot of the call's lock_created. */
    lockCreatedSlot?: number;
    /** lock_released: the fencing token of the slot given back. */
    lockFencingToken?: number;
    /** lock_released: the log slot of the call's lock_acquired, when the
     *  runtime knows it. */
    lockAcquiredSlot?: number;
  };
}

/**
 * Source field names in `eventData` that `splitEventDataForV4` lifts into
 * the frame meta (some are renamed on the wire, e.g. `token` → `hookToken`).
 * This is the metadata half of the v4 `eventData` allowlist; the payload
 * half is `EventDataPayloadField`. The exhaustiveness guard below keeps this in sync
 * with the @workflow/world schema in both directions; the per-field
 * extraction in `splitEventDataForV4` is bespoke, so it must read each field
 * listed here.
 */
type MetaSourceField =
  | 'deploymentId'
  | 'workflowName'
  | 'stepName'
  | 'attempt'
  | 'resumeAt'
  | 'retryAfter'
  | 'token'
  | 'tokenRetentionUntil'
  | 'isWebhook'
  | 'isSystem'
  | 'force'
  // World-written on persisted rows (never sent by the SDK): the claimer's
  // hook_created carries `forceClaimedFrom`, the victim's hook_disposed
  // `forceClaimedBy`. Listed so the exhaustiveness guard knows they are
  // accounted for; `splitEventDataForV4` never puts either on the wire.
  | 'forceClaimedFrom'
  | 'forceClaimedBy'
  | 'errorCode'
  | 'cancelReason'
  | 'ownerMessageId'
  | 'executionContext'
  | 'attributes'
  | 'changes'
  | 'writer'
  | 'allowReservedAttributes'
  | 'encryptionPublicKey'
  | 'dynamicWorkflowCode'
  | 'dynamicWorkflowCodeRef'
  | 'startHook'
  | 'ttfs'
  | 'stso'
  | 'stepCount'
  | 'eventCount'
  | 'rsfs'
  | 'finalSchedulingReplay'
  | 'optimizations'
  | 'inline'
  | 'creatorMessageId'
  // Rate limit calls (spec >= 10), renamed on the wire: `key` → `rateKey`,
  // `limit` → `rateLimit`, `periodMs` → `ratePeriodMs`, `burst` →
  // `rateBurst`, `expiresAt` → `rateExpiresAt`, `createdSlot` →
  // `rateCreatedSlot`, `allowReservedKey` → `rateAllowReservedKey`.
  | 'key'
  | 'limit'
  | 'periodMs'
  | 'burst'
  | 'expiresAt'
  | 'createdSlot'
  | 'allowReservedKey'
  // World-written on the committed rate event (never sent by the SDK): the
  // reserved slot, and the late wakes of a call reserved again. Listed so the
  // exhaustiveness guard knows they are accounted for; `splitEventDataForV4`
  // never puts them on the wire.
  | 'acquireAt'
  | 'lateWakes'
  // Concurrency lock calls (spec >= 11), renamed on the wire like the rate
  // fields: `key` → `lockKey`, `concurrency` → `lockConcurrency`,
  // `leaseTtlMs` → `lockLeaseTtlMs`, `createdSlot` → `lockCreatedSlot`,
  // `fencingToken` → `lockFencingToken`, `acquiredSlot` →
  // `lockAcquiredSlot`, and on lock_created `allowReservedKey` →
  // `lockAllowReservedKey` and `priority` → `lockPriority` (`key`,
  // `createdSlot` and `allowReservedKey` are listed above). The committed
  // lock events echo `priority`; only lock_created's request sends it.
  | 'concurrency'
  | 'leaseTtlMs'
  | 'priority'
  | 'fencingToken'
  | 'acquiredSlot'
  // lock_created: the runtime arms lock ticks (`lockTicks` on the wire too).
  | 'lockTicks'
  // World-written on the committed lock event (never sent by the SDK): the
  // waiter's backstop, the held slot's times, and how a release went. Listed
  // so the exhaustiveness guard knows they are accounted for;
  // `splitEventDataForV4` never puts them on the wire.
  | 'retryAt'
  | 'heldAt'
  | 'leaseExpiresAt'
  | 'released'
  | 'leaseExpired';

/**
 * Compile-time guard that the v4 `eventData` wire allowlist is exhaustive
 * against the @workflow/world event schemas.
 *
 * - `Unhandled`: schema fields routed to neither the payload body
 *   (`EventDataPayloadField`) nor the frame meta (`MetaSourceField`).
 * - `Stale`: allowlisted meta fields that no longer exist on any schema.
 *
 * Both must be `never`. Add a field to a @workflow/world event schema
 * without routing it here and the `assertEventDataWireContractExhaustive`
 * call fails to compile with `Type '["theField", never]' does not satisfy
 * the constraint '[never, never]'`: the historical "silently dropped"
 * footgun, now a build break that names the field.
 */
type Unhandled = Exclude<
  EventDataField,
  EventDataPayloadField | MetaSourceField
>;
type Stale = Exclude<MetaSourceField, EventDataField>;
function assertEventDataWireContractExhaustive<
  _Check extends [never, never],
>(): void {
  // Type-level assertion only; the empty body is never relied on.
}
assertEventDataWireContractExhaustive<[Unhandled, Stale]>();

/**
 * Split an AnyEventRequest's `eventData` into (a) the payload bytes that
 * become the v4 frame body and (b) the metadata fields that become the
 * CBOR-encoded meta block of the same frame.
 *
 * Exported for unit tests because the metadata allowlist is the eventData wire
 * contract and must remain exhaustive with the @workflow/world event schemas.
 */
export function splitEventDataForV4(data: AnyEventRequest): SplitEventData {
  if (data.eventType === 'attr_set') {
    try {
      validateAttributeEventDataSize(data.eventData);
    } catch (error) {
      if (!(error instanceof AttributeValidationError)) throw error;
      throw new WorkflowWorldError(error.message, { status: 400 });
    }
  }
  // Some event types in the AnyEventRequest discriminated union (e.g.
  // run_cancelled) have no eventData. Cast through unknown so this
  // helper can read it defensively without TS narrowing per branch.
  const eventData = ((
    data as unknown as { eventData?: Record<string, unknown> }
  ).eventData ?? {}) as Record<string, unknown>;
  const payloadField = getEventDataPayloadField(data.eventType);
  const meta: SplitEventData['meta'] = {};

  if (typeof eventData.deploymentId === 'string') {
    meta.deploymentId = eventData.deploymentId;
  }
  if (typeof eventData.workflowName === 'string') {
    meta.workflowName = eventData.workflowName;
  }
  if (typeof eventData.stepName === 'string') {
    meta.stepName = eventData.stepName;
  }
  if (typeof eventData.attempt === 'number') {
    meta.attempt = eventData.attempt;
  }
  // wait_created passes resumeAt as a Date. cbor-x encodes Date natively
  // (tag 1) and round-trips back to a Date on the server, so the runtime
  // sees a real Date instance when it reads the event back. ISO strings
  // are accepted as a fallback for non-runtime callers.
  if (eventData.resumeAt instanceof Date) {
    meta.resumeAt = eventData.resumeAt;
  } else if (typeof eventData.resumeAt === 'string') {
    const parsed = new Date(eventData.resumeAt);
    if (!Number.isNaN(parsed.getTime())) meta.resumeAt = parsed;
  }
  // step_retrying carries the RetryableError backoff timestamp. The queue
  // enforces the actual retry delay, but the server persists this on the
  // step entity (premature-delivery pacing + observability); dropping it
  // here would silently disable both.
  if (eventData.retryAfter instanceof Date) {
    meta.retryAfter = eventData.retryAfter;
  } else if (typeof eventData.retryAfter === 'string') {
    const parsed = new Date(eventData.retryAfter);
    if (!Number.isNaN(parsed.getTime())) meta.retryAfter = parsed;
  }
  // Runtime emits hook_created / hook_received / hook_disposed with the
  // hook token in `eventData.token` (matches the world contract in
  // packages/world/src/events.ts). The v4 wire encoding still calls it
  // `hookToken` in the frame meta, so do the rename here.
  if (typeof eventData.token === 'string') {
    meta.hookToken = eventData.token;
  }
  // This new World field is Date-only; unlike legacy date fields above, it
  // does not need an ISO string fallback.
  if (eventData.tokenRetentionUntil instanceof Date) {
    meta.hookTokenRetentionUntil = eventData.tokenRetentionUntil;
  }
  if (typeof eventData.isWebhook === 'boolean') {
    meta.hookIsWebhook = eventData.isWebhook;
  }
  if (typeof eventData.isSystem === 'boolean') {
    meta.hookIsSystem = eventData.isSystem;
  }
  // hook_created only. `forceClaimedFrom` is the server's own annotation on
  // the persisted row and is never part of a request.
  if (eventData.force === true) {
    meta.hookForce = true;
  }
  if (typeof eventData.errorCode === 'string') {
    meta.errorCode = eventData.errorCode;
  }
  // run_cancelled optionally carries a free-text cancellation reason. Small
  // plaintext metadata, so it rides in the frame meta like errorCode.
  if (typeof eventData.cancelReason === 'string') {
    meta.cancelReason = eventData.cancelReason;
  }
  // step_started's inline-ownership stamp: the queue message ID of the
  // invocation running this step's body inline. The backend persists it on
  // the step_started event row and re-emits it on event lists so wake
  // replays can observe the active owner; dropping it here would silently
  // disable ownership (replays would requeue in-flight inline steps again).
  if (typeof eventData.ownerMessageId === 'string') {
    meta.ownerMessageId = eventData.ownerMessageId;
  }
  if (
    eventData.executionContext !== undefined &&
    eventData.executionContext !== null &&
    typeof eventData.executionContext === 'object'
  ) {
    meta.executionContext = eventData.executionContext as Record<
      string,
      unknown
    >;
  }
  // Native run attributes (spec v4): initial attributes ride on
  // run_created (and run_started for resilient start); attr_set carries
  // the change list + writer provenance. All of these are structured
  // metadata, not user payloads: they ride in the frame meta and the
  // server validates them against the attribute caps before
  // materializing run.attributes.
  if (
    eventData.attributes !== undefined &&
    eventData.attributes !== null &&
    typeof eventData.attributes === 'object'
  ) {
    meta.attributes = eventData.attributes as Record<string, string>;
  }
  if (Array.isArray(eventData.changes)) {
    meta.changes = eventData.changes as Array<Record<string, unknown>>;
  }
  if (
    eventData.writer !== undefined &&
    eventData.writer !== null &&
    typeof eventData.writer === 'object'
  ) {
    meta.writer = eventData.writer as Record<string, unknown>;
  }
  if (typeof eventData.allowReservedAttributes === 'boolean') {
    meta.allowReservedAttributes = eventData.allowReservedAttributes;
  }
  if (typeof eventData.encryptionPublicKey === 'string') {
    meta.encryptionPublicKey = eventData.encryptionPublicKey;
  }
  // Dynamic workflow code arrives one of two ways and never both: the bytes
  // inline for a small definition, or a ref to an earlier upload for a large
  // one. Both are metadata as far as the frame is concerned — the single body
  // slot on run_created/run_started is the run's input.
  if (eventData.dynamicWorkflowCode instanceof Uint8Array) {
    meta.dynamicWorkflowCode = eventData.dynamicWorkflowCode;
  }
  if (typeof eventData.dynamicWorkflowCodeRef === 'string') {
    meta.dynamicWorkflowCodeRef = eventData.dynamicWorkflowCodeRef;
  }
  // Atomic start Hook admission. The server drops meta keys it does not
  // know, so this adapter only advertises `atomicStartHook` once the backend
  // admits it (see `index.ts`); otherwise the start Hook would vanish here
  // without an error and the run would start without it.
  if (
    eventData.startHook !== undefined &&
    eventData.startHook !== null &&
    typeof eventData.startHook === 'object'
  ) {
    const startHook = eventData.startHook as StartHook;
    meta.startHook = {
      token: startHook.token,
      ...(startHook.tokenRetentionUntil instanceof Date
        ? { tokenRetentionUntil: startHook.tokenRetentionUntil }
        : {}),
      // The serialized metadata bytes, exactly what `hook_created` would
      // carry as its payload; a CBOR byte string in the meta.
      ...(startHook.metadata instanceof Uint8Array
        ? { metadata: startHook.metadata }
        : {}),
    };
  }
  // Client-measured latency telemetry on step terminal events (TTFS / STSO).
  // The server consumes these for metrics; they are not read back.
  if (typeof eventData.ttfs === 'number') {
    meta.ttfs = eventData.ttfs;
  }
  if (typeof eventData.stso === 'number') {
    meta.stso = eventData.stso;
  }
  if (
    typeof eventData.stepCount === 'number' &&
    Number.isSafeInteger(eventData.stepCount) &&
    eventData.stepCount > 0
  ) {
    meta.stepCount = eventData.stepCount;
  }
  if (
    typeof eventData.eventCount === 'number' &&
    Number.isSafeInteger(eventData.eventCount) &&
    eventData.eventCount > 0
  ) {
    meta.eventCount = eventData.eventCount;
  }
  if (typeof eventData.rsfs === 'number') {
    meta.rsfs = eventData.rsfs;
  }
  if (typeof eventData.finalSchedulingReplay === 'number') {
    meta.finalSchedulingReplay = eventData.finalSchedulingReplay;
  }
  if (
    Array.isArray(eventData.optimizations) &&
    eventData.optimizations.every((o) => typeof o === 'string')
  ) {
    meta.optimizations = eventData.optimizations as string[];
  }
  // Single-orchestrator (spec >= 9) step and wait bookkeeping. The backend
  // persists both into the stored eventData, so a log reader sees the
  // step's execution mode and which delivery created it.
  if (typeof eventData.inline === 'boolean') {
    meta.inline = eventData.inline;
  }
  if (typeof eventData.creatorMessageId === 'string') {
    meta.creatorMessageId = eventData.creatorMessageId;
  }
  // Rate limit calls (spec >= 10). Only these two event types carry them:
  // `key`, `limit` and the rest are generic names.
  if (data.eventType === 'rate_created') {
    meta.rateKey = eventData.key as string;
    meta.rateLimit = eventData.limit as number;
    meta.ratePeriodMs = eventData.periodMs as number;
    if (typeof eventData.burst === 'number') {
      meta.rateBurst = eventData.burst;
    }
    if (eventData.allowReservedKey === true) {
      meta.rateAllowReservedKey = true;
    }
    const expiresAt = eventData.expiresAt;
    meta.rateExpiresAt =
      expiresAt instanceof Date ? expiresAt : new Date(expiresAt as string);
  } else if (
    data.eventType === 'rate_acquired' &&
    typeof eventData.createdSlot === 'number'
  ) {
    meta.rateCreatedSlot = eventData.createdSlot;
  } else if (data.eventType === 'lock_created') {
    // Concurrency lock calls (spec >= 11), likewise only on their own event
    // types. `creatorMessageId` rides as on every create, above.
    meta.lockKey = eventData.key as string;
    meta.lockConcurrency = eventData.concurrency as number;
    meta.lockLeaseTtlMs = eventData.leaseTtlMs as number;
    if (eventData.lockTicks === true) meta.lockTicks = true;
    if (eventData.allowReservedKey === true) meta.lockAllowReservedKey = true;
    if (typeof eventData.priority === 'number' && eventData.priority !== 0) {
      meta.lockPriority = eventData.priority;
    }
  } else if (
    data.eventType === 'lock_acquired' &&
    typeof eventData.createdSlot === 'number'
  ) {
    meta.lockCreatedSlot = eventData.createdSlot;
    // A claim marks it too: the World ORs it with the call's lock_created.
    if (eventData.lockTicks === true) meta.lockTicks = true;
  } else if (data.eventType === 'lock_released') {
    meta.lockFencingToken = eventData.fencingToken as number;
    if (typeof eventData.acquiredSlot === 'number') {
      meta.lockAcquiredSlot = eventData.acquiredSlot;
    }
  }

  let payload: Uint8Array | undefined;
  if (payloadField && payloadField in eventData) {
    const value = eventData[payloadField];
    if (value !== undefined) {
      // Payload fields (input / output / result / error / payload /
      // metadata) reach this layer already serialized as Uint8Array: the
      // runtime calls dehydrateRunError / dehydrateStepReturnValue / etc.
      // before invoking events.create. Pass the bytes through unchanged
      // so runs.get and the events stream return the same raw form that
      // hydrateRunError / hydrateStepIO expect. CBOR-encoding here would
      // double-wrap on write and (since runs.get bypasses the v4 frame
      // decode) leave the consumer with cbor(Uint8Array) rather than the
      // devalue blob it was looking for.
      if (!(value instanceof Uint8Array)) {
        // Surface non-Uint8Array values loudly: current SDK callers go
        // through the dehydrate helpers, so anything else is either a
        // legacy caller or a bug.
        throw new TypeError(
          `world-vercel v4: eventData.${payloadField} for ${data.eventType} ` +
            `must be a Uint8Array (the runtime's dehydrated wire form); ` +
            `got ${typeof value === 'object' ? (value === null ? 'null' : ((value as object).constructor?.name ?? typeof value)) : typeof value}.`
        );
      }
      payload = value;
    }
  }

  return { payload, meta };
}

// =============================================================================
// Public API
// =============================================================================

export async function getEvent(
  runId: string,
  eventId: string,
  params?: GetEventParams,
  config?: APIConfig
): Promise<Event> {
  return getEventV4(
    runId,
    eventId,
    params?.resolveData === 'none' ? 'lazy' : 'resolve',
    config,
    params?.specVersion
  );
}

export async function getWorkflowRunEvents(
  params: ListEventsParams | ListEventsByCorrelationIdParams,
  config?: APIConfig
): Promise<EventListResponse> {
  const { pagination, resolveData = DEFAULT_RESOLVE_DATA_OPTION } = params;
  const signal = 'signal' in params ? params.signal : undefined;
  // `resolveData: 'none'` leaves payload refs unresolved, so the backend can
  // skip reading and streaming their contents. The validated lazy descriptors
  // remain on the returned events.
  const listParams: ListEventsV4Params = {
    ...pagination,
    remoteRefBehavior:
      resolveData === 'none'
        ? 'lazy'
        : resolveData === 'skip-step-inputs'
          ? 'skip-step-inputs'
          : 'resolve',
    ...(signal ? { signal } : {}),
    // Picks the route: a spec 9 run's own reads take v5, whose list carries
    // the snapshot the orchestrator fences with (see `eventsApiVersion`).
    ...('specVersion' in params && params.specVersion !== undefined
      ? { specVersion: params.specVersion }
      : {}),
  };

  const result = await ('correlationId' in params
    ? getEventsByCorrelationIdV4(
        params.correlationId,
        params.runId,
        listParams,
        config
      )
    : getWorkflowRunEventsV4(params.runId, listParams, config));

  // A correlation id is unique per run, not globally: a slot-numbered run
  // numbers its own steps, so `step_…001` names the first step of every such
  // run. The run id scopes the backend query; the filter also protects against
  // an older backend that ignores that parameter.
  // `hasMore`/`cursor` stay the backend's, so a page that filters down to
  // nothing is still followed by the next one.
  return {
    data:
      'correlationId' in params
        ? result.events.filter((event) => event.runId === params.runId)
        : result.events,
    // The cursor is present even on the final page because it is also the
    // incremental-load resume point. `hasMore` is the pagination signal.
    cursor: result.cursor,
    hasMore: result.hasMore,
    // The in-band fence's counters, read before the listing, when the
    // backend reports them (see `capabilities.inBandFence` in index.ts).
    ...(result.snapshot ? { snapshot: result.snapshot } : {}),
    // The run's event ceiling, when the backend reports it on a list.
    ...(result.maxEvents !== undefined ? { maxEvents: result.maxEvents } : {}),
  };
}

/**
 * Batch write: append an ordered list of events to the run's log in one
 * request with per-event outcomes: the world-vercel implementation of
 * `Storage['events']['createBatch']`.
 *
 * The whole POST retries transient transport failures and 429s like a single
 * event write does, and is safe to: every batchable event is guarded by its
 * own entity condition server-side, so a retry of a batch that (partially)
 * committed converges to per-event 409 results with nothing written twice.
 */
/**
 * The frame meta's `stepCreatedAt`: the creation time of the step a
 * background step's first-attempt `step_started` starts, for a step start
 * latency metric the backend reports. Sent only where the backend reads it
 * (a bodyless `step_started` with `attempt: 1`), and only as a finite epoch
 * ms value; anything else is left off rather than sent for the backend to
 * discard.
 */
function stepCreatedAtMeta(
  event: AnyEventRequest,
  stepCreatedAt: number | undefined
): { stepCreatedAt?: number } {
  if (stepCreatedAt === undefined || !Number.isFinite(stepCreatedAt)) {
    return {};
  }
  if (event.eventType !== 'step_started') return {};
  const data = event.eventData as
    | { attempt?: unknown; input?: unknown }
    | undefined;
  if (data?.attempt !== 1 || data.input !== undefined) return {};
  return { stepCreatedAt };
}

export async function createWorkflowRunEventBatch(
  runId: string,
  events: BatchEventRequest[],
  params?: CreateEventBatchParams,
  config?: APIConfig
): Promise<EventBatchResult> {
  // The backend allocates a fenced batch in one step from the first frame's
  // `expectedSeqInBand` and `maxSlot`, and refuses a batch whose frames
  // disagree on `inBand`, so every frame carries the same values.
  const fence = params;
  if (events.length === 0) {
    throw new WorkflowWorldError(
      'world-vercel: createBatch requires at least one event',
      { status: 400 }
    );
  }
  // Advisory `hook_received` has no entity condition: the server appends a
  // fresh row on every attempt, so a retried batch would deliver the hook
  // payload twice, and the atomic lazy-resume shape (the one dedupable
  // form) is rejected by the batch route anyway. Nothing batches hook
  // deliveries today; reject them here so the retry contract below stays
  // honest instead of silently double-appending.
  if (events.some(({ event }) => event.eventType === 'hook_received')) {
    throw new WorkflowWorldError(
      'world-vercel: hook_received cannot be batched (it has no entity ' +
        'condition, so a batch retry would append the delivery twice); ' +
        'send it through the single-event path',
      { status: 400 }
    );
  }
  // Lock events go one at a time: a batch decides rate events
  // (`rateEventsInBatch`) but not lock events, and the runtime never batches
  // them. Refuse one here rather than send a batch that cannot be decided.
  const lockEvent = events.find(({ event }) =>
    isLockEventType(event.eventType)
  );
  if (lockEvent) {
    throw new WorkflowWorldError(
      `world-vercel: ${lockEvent.event.eventType} cannot be batched; ` +
        'send it through the single-event path',
      { status: 400 }
    );
  }
  const frames = events.map((request) => ({
    request,
    ...splitEventDataForV4(request.event),
  }));
  // The backend stores a frame's payload under the run's workflow name, and
  // for a batch it takes that name from the frames alone, read in order: it
  // refuses a payload frame (400 `v4-missing-workflow-name`) unless that
  // frame or one before it names the workflow. A batch is one run's, so a
  // payload frame that does not name the workflow takes the name of any frame
  // that does, and the batch is accepted whatever order its events are in.
  const batchWorkflowName = frames.find(
    ({ meta }) => meta.workflowName !== undefined
  )?.meta.workflowName;
  const inputs = frames.map(
    ({
      request: {
        event,
        occurredAt,
        consumedThrough,
        computeInstanceId,
        stepCreatedAt,
      },
      payload,
      meta,
    }) => {
      return {
        runId,
        eventType: event.eventType,
        specVersion: event.specVersion ?? 2,
        ...(event.correlationId ? { correlationId: event.correlationId } : {}),
        // Under slot identity this is the source of the durable createdAt, so
        // the caller's logical time is what every replay observes.
        occurredAt: occurredAt ?? new Date(),
        // How far the workflow had consumed the log when it consumed this
        // event ahead of its commit; stored on the event for replay.
        ...(consumedThrough !== undefined ? { consumedThrough } : {}),
        // Per-event compute attribution (pre-claimed inline starts); rides the
        // frame meta exactly like the single POST's CreateEventParams field.
        ...(computeInstanceId !== undefined ? { computeInstanceId } : {}),
        ...stepCreatedAtMeta(event, stepCreatedAt),
        // Batch responses carry entities for bookkeeping, not payload reads, so
        // default to lazy refs unless the caller explicitly asks for resolved
        // data (the same `resolveData` mapping the read paths use).
        remoteRefBehavior:
          params?.resolveData === 'all'
            ? ('resolve' as const)
            : ('lazy' as const),
        // Per-write request attribution, exactly like the single POST's
        // `params.requestId` → `vercelId` threading, stamped per frame so
        // batched usage facts carry the same attribution.
        ...(params?.requestId ? { vercelId: params.requestId } : {}),
        ...(fence?.inBand !== undefined ? { inBand: fence.inBand } : {}),
        ...(fence?.expectedSeqInBand !== undefined
          ? { expectedSeqInBand: fence.expectedSeqInBand }
          : {}),
        ...(fence?.eventCount !== undefined
          ? { maxSlot: fence.eventCount }
          : {}),
        payload,
        ...meta,
        ...(payload !== undefined &&
        meta.workflowName === undefined &&
        batchWorkflowName !== undefined
          ? { workflowName: batchWorkflowName }
          : {}),
        // The batch is one fenced allocation: the backend requires every frame
        // to carry the same fence. Spread after `meta` so nothing derived from
        // the event data can override it.
        ...(params?.inBand !== undefined ? { inBand: params.inBand } : {}),
        ...(params?.expectedSeqInBand !== undefined
          ? { expectedSeqInBand: params.expectedSeqInBand }
          : {}),
      };
    }
  );

  // In-process transient retry is safe only when EVERY event in the batch
  // converges on a retry of a committed attempt AND the caller can act on the
  // converged answer. Entity-conditioned events (creates, terminal
  // transitions) re-reject with 409, which their callers already treat as
  // "someone got here first", so no information lost.
  //
  // A `step_started` is excluded on both counts. A standalone bare start
  // re-patches a running step (attempt++) and `step_retrying` re-patches a
  // pending one, so neither converges at all. The born-running
  // `step_created` + `step_started` pair DOES converge (the pair's
  // create-claim fences it), but its 409 is ambiguous in a way the caller
  // cannot resolve: the pre-claim caller reads a pair 409 as "a concurrent
  // writer owns this step" and skips the body, and on a retry that answer is
  // indistinguishable from "my own first attempt committed the pair, and I
  // own it". Skipping there strands a `running` step stamped with this
  // invocation's own message id until its ownership lease expires. This is
  // the same reason `EVENT_RETRY_ELIGIBILITY` marks the single-POST
  // `step_started` non-retryable: fail the delivery, let redelivery recover
  // it through owned-recovery, which re-executes in seconds.
  const retryConvergent = events.every(
    ({ event }) =>
      event.eventType !== 'step_started' && event.eventType !== 'step_retrying'
  );

  const wire = await withEventPostRetry(
    () => createWorkflowRunEventsBatchV4({ runId, events: inputs }, config),
    events[0].event.eventType,
    { batchIdempotent: retryConvergent, inBand: params?.inBand === true }
  );

  // A fenced batch is allocated in one step, so a refusal refuses every event
  // in it and allocates nothing. Surface it as the same error a single write
  // gets rather than as per-event failures a caller could mistake for
  // conflicts.
  const superseded = wire.results.find(
    (item) => item.error === IN_BAND_SUPERSEDED_CODE && item.status === 412
  );
  if (superseded?.error !== undefined) {
    throw new InBandSupersededError(superseded.message);
  }

  // The skipped-slot report of an in-band batch, and the positions the
  // backend allocated for it (`allocated` is not declared on
  // `EventBatchResult`; it rides along under that name).
  // The backend's `reportIncomplete` is the World contract's `hasMore`: the
  // writer reloads before it consumes what the batch resolves.
  const report = {
    ...(wire.events !== undefined ? { events: wire.events } : {}),
    ...(wire.reportIncomplete === true || wire.hasMore === true
      ? { hasMore: true }
      : {}),
    ...(wire.allocated !== undefined ? { allocated: wire.allocated } : {}),
  };

  return {
    ...report,
    results: wire.results.map((item): BatchEventItemResult => {
      if (item.error !== undefined) {
        return {
          status: item.status,
          error: item.error,
          message: item.message,
        };
      }
      return {
        status: 200,
        event: item.event,
        ...(item.run ? { run: item.run } : {}),
        ...(item.step ? { step: item.step } : {}),
        ...(item.wait ? { wait: item.wait } : {}),
      };
    }),
  };
}

export async function createWorkflowRunEvent<T extends AnyEventRequest>(
  id: string | null,
  data: T,
  params?: CreateEventParams,
  config?: APIConfig
): Promise<EventResult<T['eventType']>> {
  try {
    // Retry transient transport failures (UND_ERR_REQ_RETRY, ECONNRESET,
    // socket/headers timeouts, transient 5xx) in-process for event types that
    // are idempotent-on-retry. A write that landed but whose response was lost
    // re-surfaces as a 409 (or plain success for run_started/attr_set) the
    // callers already handle, so this avoids a needless step re-execution on
    // the next queue delivery. Non-retryable
    // types (step_started, step_retrying, hook_received) run once. See
    // ./event-retry for the validated per-event classification.
    const result = await withEventPostRetry(
      () => createWorkflowRunEventInner(id, data, params, config),
      data.eventType,
      {
        // The atomic lazy-resume shape is deduplicated server-side by the
        // (runId, resumeId) claim, so its POST is idempotent-on-retry even
        // though plain hook_received is not; see EVENT_RETRY_ELIGIBILITY.
        // Resolved-route writes run once: a rollback after a lost response
        // must not turn a committed first attempt into a seemingly safe 404.
        idempotentHookResume:
          data.eventType === 'hook_received' &&
          params?.requireHookResumeDedup !== true &&
          params?.resumeId !== undefined &&
          params?.resumePayloadDigest !== undefined,
        afterStepBody: params?.afterStepBody === true,
        inBand: params?.inBand === true,
        resolvedHookResume: params?.requireHookResumeDedup === true,
      }
    );
    if (data.eventType === 'run_created' && !result.run) {
      throw new WorkflowWorldError(
        `${data.eventType} response is missing the run entity`,
        { code: 'SCHEMA_VALIDATION' }
      );
    }
    if (data.eventType === 'run_started' && !result.run?.startedAt) {
      throw new WorkflowWorldError(
        'run_started response is missing run.startedAt',
        { code: 'SCHEMA_VALIDATION' }
      );
    }
    return result as EventResult<T['eventType']>;
  } catch (err) {
    if (err instanceof ReplayEventObserverError) throw err.error;
    if (err instanceof AfterCommitError) throw err.error;
    // 409 hook-force-claimed on hook_received: the hook's token was taken
    // over by another run and the server has already re-pointed it. Re-key
    // with the token this write carried so `resumeHook()` can follow it.
    if (HookForceClaimedError.is(err) && data.eventType === 'hook_received') {
      const token = (data.eventData as { token?: unknown } | undefined)?.token;
      throw new HookForceClaimedError(
        typeof token === 'string' ? token : err.token,
        err.claimedByRunId,
        err.claimedByHookId
      );
    }
    // 404 on hook_disposed / hook_received → already-disposed hook. Only a
    // 404 the backend answered for the entity counts: it carries an error
    // code. A 404 without one is a route the backend does not serve (an
    // older backend, or a wrong base URL), and saying the hook does not
    // exist would hide that.
    if (
      params?.requireHookResumeDedup !== true &&
      isHookEventRequiringExistence(data.eventType) &&
      WorkflowWorldError.is(err) &&
      err.status === 404 &&
      err.code !== undefined &&
      data.correlationId
    ) {
      throw new HookNotFoundError(data.correlationId);
    }
    throw err;
  }
}

async function createWorkflowRunEventInner(
  id: string | null,
  data: AnyEventRequest,
  params?: CreateEventParams,
  config?: APIConfig
): Promise<EventResult> {
  // v1Compat: caller wants the legacy entity-mutation endpoints (used
  // for legacy spec-version runs that predate event sourcing). Keep all
  // of this on v1 routes, since the v4 protocol does not cover legacy runs.
  if (params?.v1Compat) {
    if (data.eventType === 'run_cancelled' && id) {
      const run = await cancelWorkflowRunV1(
        id,
        { ...params, resolveData: entityResolveData(params.resolveData) },
        config
      );
      return { run: run as WorkflowRun };
    }
    if (data.eventType === 'run_created') {
      const run = await createWorkflowRunV1(data.eventData, config);
      return { run };
    }
    if (id === null) {
      throw new WorkflowWorldError(
        `world-vercel: v1Compat=true requires a runId for ${data.eventType}`,
        { status: 400 }
      );
    }
    // Catch-all for the remaining event types the runtime still emits
    // against legacy runs (hook_received via resumeHook, wait_completed
    // via wakeUpRun): POST to the legacy v1 events endpoint, same as the
    // pre-v4 client did.
    const wireResult = await makeRequest({
      endpoint: `/v1/runs/${encodeURIComponent(id)}/events`,
      options: { method: 'POST' },
      data,
      config,
      // Match the v4 sites: parse legacy event responses with the
      // omitted-payload-tolerant wire schema. A `hook_received` response can
      // omit the required `payload` key (e.g. a resume with an `undefined`
      // payload the server never echoes back), which bare `EventSchema.parse`
      // now rejects under Zod 4.5.
      schema: VercelEventWireSchema,
    });
    return { event: wireResult };
  }

  if (id === null) {
    throw new WorkflowWorldError(
      'world-vercel v4: createWorkflowRunEvent requires a client-generated ' +
        'runId for run_created (the runId is part of the payload storage ' +
        'ref key). Generate a wrun_ ULID before calling.',
      { status: 400 }
    );
  }

  // Defensive check for client-generated run_created IDs that ride too
  // far ahead of wall-clock time, same threshold the v3 path enforced.
  if (data.eventType === 'run_created') {
    const validationError = validateWorkflowRunIdTimestamp(id);
    if (validationError) {
      // A `start({ hook })` candidate gets the answer the backend gives it
      // (a permanent admission rejection), so its queued copy stops retrying.
      if ((data.eventData as { startHook?: unknown }).startHook) {
        throw new WorkflowWorldError(validationError, {
          status: 400,
          code: START_HOOK_ADMISSION_REJECTED,
          reason: validationError.includes('in the past')
            ? 'expired'
            : 'invalid',
        });
      }
      throw new WorkflowWorldError(validationError, { status: 400 });
    }
  }

  const remoteRefBehavior: 'resolve' | 'lazy' =
    eventNeedsResolve(data) ||
    // Concurrent hook reconciliation consumes the committed event directly.
    // Honor its explicit request for replay-ready metadata; other mutation
    // responses keep their existing lightweight entity-only behavior.
    (data.eventType === 'hook_created' && params?.resolveData === 'all')
      ? 'resolve'
      : 'lazy';

  const { payload, meta } = splitEventDataForV4(data);

  const input = {
    runId: id,
    specVersion: data.specVersion ?? 2,
    ...(data.eventType === 'run_started'
      ? {
          executorSpecVersion: executorSpecVersionFor(
            data.specVersion,
            config?.mintedSpecVersion ?? mintedSpecVersion()
          ),
        }
      : {}),
    ...(data.correlationId ? { correlationId: data.correlationId } : {}),
    ...(params?.requestId ? { vercelId: params.requestId } : {}),
    ...(params?.computeInstanceId
      ? { computeInstanceId: params.computeInstanceId }
      : {}),
    ...stepCreatedAtMeta(data, params?.stepCreatedAt),
    // Slot-identity snapshot: how much of the log the writer held. Rides as
    // `maxSlot` because the v4 meta already has an unrelated telemetry
    // `eventCount`.
    ...(params?.eventCount !== undefined ? { maxSlot: params.eventCount } : {}),
    // The in-band writer fence (spec >= 9). The backend requires `inBand` on
    // every write to a single-orchestrator run and ignores both on older runs.
    ...(params?.inBand !== undefined ? { inBand: params.inBand } : {}),
    ...(params?.expectedSeqInBand !== undefined
      ? { expectedSeqInBand: params.expectedSeqInBand }
      : {}),
    replayDivergenceCount: params?.replayDivergenceCount,
    replayDivergenceEventIds: params?.replayDivergenceEventIds,
    // In-band writer fence. The backend refuses a stale in-band write with
    // 412 `in-band-superseded` (InBandSupersededError).
    ...(params?.inBand !== undefined ? { inBand: params.inBand } : {}),
    ...(params?.expectedSeqInBand !== undefined
      ? { expectedSeqInBand: params.expectedSeqInBand }
      : {}),
    occurredAt: params?.occurredAt ?? new Date(),
    ...(params?.consumedThrough !== undefined
      ? { consumedThrough: params.consumedThrough }
      : {}),
    // Opt-in inline-delta: forward the cursor the runtime held before
    // this write so the server can return the authoritative event-log
    // delta on the response (events/cursor/hasMore), letting the caller
    // skip a follow-up events.list. Outside turbo the runtime sends this on
    // every write, but a server may act on only some event types (or none);
    // a response without a delta means the runtime keeps its cursor
    // and fetches when it next needs to.
    ...(params?.sinceCursor ? { sinceCursor: params.sinceCursor } : {}),
    ...(params?.resumeId ? { resumeId: params.resumeId } : {}),
    ...(params?.resumePayloadDigest
      ? { resumePayloadDigest: params.resumePayloadDigest }
      : {}),
    ...(params?.requireHookResumeDedup ? { requireHookResumeDedup: true } : {}),
    // Resilient step dispatch re-ensure marker (step_created only).
    // Advisory: the server MAY refuse it with 410 → RunExpiredError as
    // defense-in-depth when it recorded a 412 rejection for this correlation
    // id and no step entity exists.
    ...(params?.viaStepDispatch ? { viaStepDispatch: true } : {}),
    // The event-log page this POST returns (a preload or a `sinceCursor`
    // delta) may leave out step inputs; the created event and step entity
    // follow `remoteRefBehavior` and never do.
    ...(params?.resolveData === 'skip-step-inputs'
      ? { eventsRemoteRefBehavior: 'skip-step-inputs' as const }
      : {}),
    remoteRefBehavior,
    payload,
    ...meta,
  };

  // A single-orchestrator (spec >= 9) write, which always declares `inBand`,
  // is answered with a plain CBOR body: the runtime loads the log, and its
  // fence snapshot, before writing `run_started`, so there is no preload.
  if (
    data.eventType === 'run_started' &&
    !params?.skipPreload &&
    params?.inBand === undefined
  ) {
    const result = await createWorkflowRunStartedEventV4(
      input,
      config,
      params?.replayEventObserver
    );
    const replayRun = reconstructRunFromReplayEvents(result.events);
    if (!replayRun) {
      throw new WorkflowWorldError(
        'v4 createEvent: run_started stream is missing lifecycle events',
        { code: 'SCHEMA_VALIDATION' }
      );
    }

    return {
      event: replayRun.event,
      run: replayRun.run,
      events: result.events,
      cursor: result.cursor,
      hasMore: result.hasMore,
      maxEvents: result.maxEvents,
    };
  }

  if (
    data.eventType === 'hook_received' &&
    params?.preloadEvents === true &&
    params.resumeId !== undefined &&
    params.resumePayloadDigest !== undefined
  ) {
    // Lazy hook resume: the queue consumer's idempotent re-ensure doubles
    // as the invocation's setup request. A supporting server streams the
    // complete replay log back in this response with resolved frame bodies;
    // the SERVER owns that resolution (the preload contract requires
    // replay-ready bytes; v4 has no /refs endpoint to hydrate a lazy
    // descriptor during replay), so the request keeps hook_received's lazy
    // default. Against an older server this makes the CBOR fallback
    // lightweight: it answers the mutation without resolving and echoing
    // an S3-backed hook payload the runtime would discard anyway.
    const outcome = await createHookReceivedPreloadEventV4(
      { ...input, remoteRefBehavior: 'lazy' },
      config,
      params.replayEventObserver
    );
    if (outcome.kind === 'materialized') {
      // Older server (or optimization declined): the write still succeeded
      // and this is its normal materialized result. The runtime sees no
      // replay preload on it and falls back to the run_started setup.
      return outcome.result;
    }
    const { canonicalEventId, maxEvents, events, cursor, hasMore } = outcome;
    const canonicalEvent = events.find(
      (event) => event.eventId === canonicalEventId
    );
    // Unlike lifecycle streams, a preload missing run_created/run_started is
    // not fatal here: the write has already converged, so return the page
    // without a run and let the runtime take its safe fallback.
    const replayRun = reconstructRunFromReplayEvents(events);
    return {
      ...(canonicalEvent ? { event: canonicalEvent } : {}),
      ...(replayRun ? { run: replayRun.run } : {}),
      events,
      cursor,
      hasMore,
      ...(maxEvents !== undefined ? { maxEvents } : {}),
    };
  }

  const result = await createWorkflowRunEventV4(
    data.eventType === 'run_started'
      ? { ...input, eventType: 'run_started', skipPreload: true }
      : { ...input, eventType: data.eventType },
    config
  );
  // This cursor addresses the committed event, not a complete history page.
  // Construct it here, where the Vercel cursor format is owned, so the runtime
  // can reconcile concurrent responses without interpreting opaque cursors.
  return result.event
    ? { ...result, eventCursor: `eid:${result.event.eventId}` }
    : result;
}

/**
 * Reconstruct the run entity from a streamed replay log: identity and input
 * from the run's creation (`run_created`, or a creating `run_started`), start
 * time from `run_started`, later `attr_set` events folded into
 * `attributes`/`updatedAt`. Returns undefined when reconstruction
 * is incomplete so each caller can choose whether that is fatal. The
 * reconstructed status is always `running`: a terminal event
 * committed concurrently still rides in the log itself, and the runtime's
 * replay-time terminal detection handles it.
 */
type RunCreatedEventData = Extract<
  Event,
  { eventType: 'run_created' }
>['eventData'];

function reconstructRunFromReplayEvents(events: Event[]) {
  // The run's creation: its `run_created`, or on spec >= 9 the `run_started`
  // that created the run at the first slot, which carries the same fields.
  const creation = events.find(isRunCreationEvent);
  const runStarted = events.find((event) => event.eventType === 'run_started');
  if (!creation || !runStarted) return;
  const creationData = (
    'eventData' in creation ? creation.eventData : undefined
  ) as Partial<RunCreatedEventData> | undefined;
  if (!creationData?.deploymentId || !creationData.workflowName) return;
  const runCreated = {
    runId: creation.runId,
    specVersion: creation.specVersion,
    createdAt: creation.createdAt,
    eventData: creationData as RunCreatedEventData,
  };

  let attributes = runCreated.eventData.attributes ?? {};
  let updatedAt = runStarted.createdAt;
  for (const event of events) {
    if (event.eventType === 'attr_set') {
      attributes = applyAttributeChanges(attributes, event.eventData.changes);
      updatedAt = event.createdAt;
    }
  }

  return {
    event: runStarted,
    run: {
      runId: runCreated.runId,
      status: 'running' as const,
      deploymentId: runCreated.eventData.deploymentId,
      workflowName: runCreated.eventData.workflowName,
      specVersion: runCreated.specVersion,
      executionContext: runCreated.eventData.executionContext,
      input: runCreated.eventData.input,
      attributes,
      encryptionPublicKey: runCreated.eventData.encryptionPublicKey,
      // The start Hook echo (`start({ hook })`): the backend keeps it on
      // `run_created`, without its metadata.
      ...(runCreated.eventData.startHook
        ? { startHook: runCreated.eventData.startHook }
        : {}),
      startedAt: runStarted.createdAt,
      createdAt: runCreated.createdAt,
      updatedAt,
    },
  };
}

/**
 * The spec version a `run_started` attests for its executor: the newest
 * version the orchestrator writing it speaks, capped by what this World
 * mints.
 *
 * The runtime picks the orchestrator from the run's version, and
 * `run_started` carries that version: a run below
 * `SPEC_VERSION_SINGLE_ORCHESTRATOR` is driven by the spec 8 orchestrator,
 * which speaks up to `SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM`. Attesting the
 * World's minted version there would let the backend raise a freshly
 * created spec 8 run across the single-orchestrator version while the spec 8
 * orchestrator keeps driving it. Raises across capability-only versions
 * (for example 5 to 8) still happen as before.
 */
export function executorSpecVersionFor(
  runStartedSpecVersion: number | undefined,
  worldSpecVersion: number
): number {
  return (runStartedSpecVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ? worldSpecVersion
    : Math.min(worldSpecVersion, SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM);
}
