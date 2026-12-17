/**
 * v4 event endpoints: fully framed wire protocol.
 *
 * Both directions use the same length-prefixed binary frame layout:
 *
 *   frame := [u32_be meta_len][cbor_meta][u32_be body_len][body_bytes]
 *
 * - **POST**: request body is one frame. `cbor_meta` carries structured
 *   event metadata (eventType, specVersion, deploymentId, workflowName,
 *   …, executionContext); `body_bytes` is the opaque user payload that
 *   the server stores without ever decoding it.
 * - **GET single event**: response body is one frame.
 * - **LIST events**: response body is a stream of frames terminated by a
 *   sentinel frame (meta = `{_end: 1, next?: cursor, hasMore: boolean}`).
 *
 * Requests carry special HTTP response headers (eventId / runId / createdAt)
 * for client convenience, to allow metadata access without decoding the body.
 *
 * Higher-level callers (the world-vercel adapter) CBOR-encode their JS
 * values into the `payload` parameter and CBOR-decode returned `body`
 * bytes. This module stays at the wire-bytes layer.
 */

import assert from 'node:assert/strict';
import type { Span } from '@opentelemetry/api';
import {
  CorruptedEventLogError,
  IN_BAND_SUPERSEDED_CODE,
  StreamError,
  ThrottleError,
  WorkflowWorldError,
} from '@workflow/errors';
import { globalSingleton } from '@workflow/utils';
import {
  decodeLockTickRef,
  type Event,
  type EventLogSnapshot,
  type EventResult,
  EventSchema,
  type EventType,
  EventTypeSchema,
  getEventDataPayloadField,
  HookSchema,
  type PaginationOptions,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  START_HOOK_WIRE_CODES,
  type StartHook,
  StructuredErrorSchema,
  WaitSchema,
  WorkflowRunSchema,
} from '@workflow/world';
import { decode } from 'cbor-x';
import { z } from 'zod';
import {
  AfterCommitError,
  createThrottleWaiter,
  ReplayEventObserverError,
} from './event-retry.js';
import {
  type DecodedFrame,
  decodeFrames,
  encodeFrame,
  IncompleteFrameError,
  V4_FRAME_CONTENT_TYPE,
} from './frames.js';
import {
  getEventsDispatcher,
  noteEventsTransportOutcome,
} from './http-client.js';
import {
  decodeLockHandoffs,
  describeTransportFailure,
  errorForResponse,
  getRequestTimeoutMs,
  headersToRecord,
  httpLog,
  inBandCounter,
  instrumentedFetch,
  LOCK_NOT_GRANTED_CODE,
  parseRetryAfter,
  recordClientSpanStatus,
  recordInBandRefusal,
  withHttpClientSpan,
} from './http-core.js';
import { isDeadlineError, withDeadline } from './response-deadline.js';
import { hasSerializedDataFormatPrefix } from './serialized-data.js';
import { deserializeStep, StepWireSchema } from './steps.js';
import {
  ErrorType,
  type EventsTransportFallback,
  NetworkProtocolName,
  StepLatencyOptimizations,
  StepStsoMs,
  WorkflowClientVersion,
  WorkflowEventExpectedSeqInBand,
  WorkflowEventInBand,
  WorkflowEventsTransport,
  WorkflowEventsTransportFallback,
  WorkflowEventType,
  WorkflowStepStartMode,
  WorkflowStepStartOwnerStamped,
  WorkflowWsReplyParts,
  WorkflowWsRequestId,
  WorkflowWsRequestParts,
  WorkflowWsUrl,
} from './telemetry.js';
import { type APIConfig, getHttpConfig, getHttpUrl } from './utils.js';
import { version } from './version.js';
import type { WsFrameReply, WsTransportResolution } from './ws-transport.js';
import {
  isWsEventsTransportEnabled,
  isWsEventsTransportPossible,
  isWsEventsTransportStrict,
} from './ws-transport-enabled.js';

/**
 * Issue an instrumented v4 request through the global `fetch`, NOT undici's
 * `request`.
 *
 * Vercel's observability "outgoing requests" view instruments the global
 * `fetch`. Calling `undici.request()` directly bypasses that instrumentation,
 * so v4 event traffic disappeared from the log viewer while queue traffic
 * (which uses `fetch`) kept showing. `instrumentedFetch` routes through the
 * global `fetch` with the custom dispatcher, restoring visibility while also
 * opening the OpenTelemetry client span, injecting trace context, setting the
 * cache-bust header (see #618), and emitting `DEBUG` logs. This is the same
 * envelope the v3 `makeRequest` path has always had.
 *
 * The events API uses its own HTTP/2-enabled dispatcher
 * (`getEventsDispatcher`): these reads/writes are plain request/response (or a
 * streamed LIST response) and benefit from multiplexing. The default dispatcher
 * stays on HTTP/1.1 because H2 deadlocks the queue's webhook respondWith
 * mechanism. See http-client.ts.
 *
 * No whole-request timeout: a LIST response streams the full event-log page,
 * which for a large run can legitimately take a while to drain, so a deadline
 * on the whole request would abort it mid-stream. The wait for the response
 * itself is bounded instead (`responseTimeoutMs`), from the `fetch()` call to
 * the response headers.
 *
 * That bound is what covers a request the dispatcher never sends. The events
 * agent's `headersTimeout` starts once a request is on an HTTP/2 stream, so a
 * request held in undici's pool or client queue has no timer: in production an
 * event-log read at the start of a delivery sat there until the function's
 * `maxDuration`, and the run resumed only when the queue redelivered the
 * message about 18 minutes later. With the bound the read fails as a transport
 * error and the delivery fails, so the queue retries it.
 */
async function fetchV4(
  url: string,
  init: {
    method: string;
    headers: Headers;
    body?: Uint8Array;
    signal?: AbortSignal;
  },
  config: APIConfig | undefined,
  opName: string,
  attributes?: Record<string, string | number | boolean | string[]>
): Promise<Response> {
  const dispatcher = getEventsDispatcher(config);
  const response = await instrumentedFetch({
    method: init.method,
    url,
    headers: init.headers,
    body: init.body,
    dispatcher,
    attributes,
    // Repeated transport failures retire the shared events pool and the next
    // request builds a fresh one. undici keeps a black-holed HTTP/2 session in
    // service indefinitely, so without this every request routed onto it fails
    // until the compute instance is recycled. See noteEventsTransportOutcome.
    onTransportOutcome: (error) =>
      noteEventsTransportOutcome(dispatcher, error),
    deferTransportSuccessUntilBody: true,
    timeoutMs: null,
    responseTimeoutMs: getRequestTimeoutMs(),
    signal: init.signal,
    transportErrorCode: 'STREAM_ERROR',
    logLabel: opName,
    // Read the body as bytes, not text: a CBOR error body (the fence 412
    // carries event payloads back) does not survive a UTF-8 decode.
    buildError: async (response) =>
      errorFromV4Response(
        response.status,
        headersToRecord(response.headers),
        new Uint8Array(await response.arrayBuffer()),
        opName,
        url
      ),
  });

  if (!response.body) {
    noteEventsTransportOutcome(dispatcher);
    return response;
  }
  const reader = response.body.getReader();
  // The longest silence allowed between body chunks. The events agent arms
  // the same bound on the socket (EVENTS_REQUEST_TIMEOUT_MS), but that timer
  // and the caller's abort both depend on the transport ending the stream.
  // Racing each read ends the wait even when neither does. It bounds
  // silence, not the body: a large page that keeps streaming is unaffected.
  const bodyIdleMs = getRequestTimeoutMs();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await withDeadline(
          reader.read(),
          bodyIdleMs,
          `v4 ${opName}: no response body data within the ${bodyIdleMs}ms body deadline`
        );
        if (chunk.done) {
          noteEventsTransportOutcome(dispatcher);
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (cause) {
        if (isDeadlineError(cause)) {
          // Only now, with the wait already ended: cancelling first would
          // settle the pending read as a clean end of stream. Best effort,
          // since the stream may be as unresponsive as its request.
          void reader.cancel(cause).catch(() => undefined);
        }
        noteEventsTransportOutcome(dispatcher, cause);
        // A body read can fail after response headers have arrived. Classify
        // every such failure as transport unless it has the shape of a
        // permanent request-construction fault, just like the pre-header path.
        const transportCode = describeTransportFailure(cause);
        controller.error(
          transportCode
            ? new StreamError(
                `v4 ${opName}: response stream transport failure (${transportCode})`,
                { cause, url }
              )
            : cause
        );
      }
    },
    cancel(reason) {
      noteEventsTransportOutcome(dispatcher);
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

const EVENT_ID_HEADER = 'x-wf-event-id';

/**
 * API version of the run-scoped event routes (create, batch, list, get) for a
 * run of `specVersion`: v5 for a single-orchestrator run (spec >= 9), v4 for
 * every other run.
 *
 * v5 serves every spec version: runs below the single-orchestrator version get
 * exactly the v4 behavior, a single-orchestrator run can only be written
 * through v5, and a v5 list carries the log-load `snapshot` the spec 9
 * orchestrator fences its writes with. Every other run stays on v4, the route
 * earlier releases use, so a run that is not spec 9 sees no wire change. The
 * wire format is the v4 one on both (CBOR meta frame plus opaque body), so
 * everything in this module that says "v4" describes the framing, not the
 * route.
 *
 * The route follows the run, never the `WORKFLOW_SPEC_VERSION` setting:
 * - a write passes the version it stamps on its event, which is the run's
 *   (`run_created` carries the version the run is created with, and
 *   `run_started` may also attest a spec 9 executor);
 * - a read passes the run's version when the caller knows it
 *   (`ListEventsParams.specVersion`), and otherwise reads v4, which serves
 *   every run.
 *
 * The by-correlation-id read stays on v4 for every run.
 */
export function eventsApiVersion(
  specVersion: number | undefined,
  executorSpecVersion?: number
): 'v4' | 'v5' {
  return (specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR ||
    (executorSpecVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ? 'v5'
    : 'v4';
}
const MAX_EVENTS_HEADER = 'x-wf-max-events';

/**
 * The v4 endpoint one event write targets.
 *
 * Shared with the WS path, which never requests it but reports it as the
 * `url.full` of its synthetic client span: the server forwards a frame into
 * this exact route, so naming it is what lets a trace or a dashboard compare
 * the two transports write-for-write. Drift between the two would silently
 * split that comparison in half.
 */
function eventsV4Url(
  baseUrl: string,
  input: {
    runId: string;
    eventType: string;
    specVersion?: number;
    executorSpecVersion?: number;
  }
): string {
  const apiVersion = eventsApiVersion(
    input.specVersion,
    input.executorSpecVersion
  );
  return `${baseUrl}/${apiVersion}/runs/${encodeURIComponent(input.runId)}/events/${encodeURIComponent(input.eventType)}`;
}

/**
 * `remoteRefBehavior` for event-log reads. `skip-step-inputs` resolves like
 * `resolve` but leaves `input` out of `step_created` / `step_started`: workflow
 * replay recomputes step arguments and never reads the recorded ones.
 */
export type EventsRemoteRefBehavior = 'resolve' | 'lazy' | 'skip-step-inputs';

interface CreateEventV4InputBase {
  requireHookResumeDedup?: boolean;
  // runId is required even for run_created, because the payload is keyed under the runId
  runId: string;
  /** Opaque payload bytes. Pass undefined for events that don't carry
   *  user data (e.g. step_started). */
  payload?: Uint8Array;
  specVersion: number;
  /**
   * `run_started` only: the spec version this SDK runs. `specVersion` on
   * `run_started` repeats the version the caller of `start()` stamped, which
   * can be older when the run was started from another deployment. The server
   * uses this to raise such a run to the version this runtime runs.
   */
  executorSpecVersion?: number;
  correlationId?: string;
  vercelId?: string;
  /** Compute instance that wrote this event; rides the frame meta by `vercelId`. */
  computeInstanceId?: string;
  /** `step_started` of a background step's first attempt: epoch ms of the
   *  step's `step_created`, as the server answered it. Telemetry for a step
   *  start latency metric; the server never persists it. */
  stepCreatedAt?: number;
  /** Client-side time at which the event occurred. */
  occurredAt?: Date;
  /**
   * An in-band write the workflow consumed before it committed: the highest
   * slot of a committed event the workflow had consumed by then. The backend
   * stores it with the event (in `eventData`) and returns it on every read;
   * see `CreateEventParams.consumedThrough` in @workflow/world.
   */
  consumedThrough?: number;
  remoteRefBehavior?: 'resolve' | 'lazy';
  /** How the event-log page this POST returns (a replay preload or a
   *  `sinceCursor` delta) resolves its payloads; `remoteRefBehavior` covers
   *  the created event and entities. Omitted: the server's default. */
  eventsRemoteRefBehavior?: EventsRemoteRefBehavior;
  deploymentId?: string;
  workflowName?: string;
  stepName?: string;
  attempt?: number;
  /** cbor-x encodes Date as CBOR tag 1 (epoch) and the server decodes it
   *  back to a Date. The round-trip is symmetric, so wait_created /
   *  step_retrying / etc. see a Date in eventData.resumeAt on the read
   *  side. */
  resumeAt?: Date;
  /** step_retrying's custom backoff timestamp (RetryableError.retryAfter).
   *  The queue enforces the actual delay, but the backend persists this on
   *  the step entity for premature-delivery pacing and observability. */
  retryAfter?: Date;
  hookToken?: string;
  /**
   * Earliest time another Hook can use the token after the owning run ends.
   * An active run always retains its token beyond this time.
   */
  hookTokenRetentionUntil?: Date;
  hookIsWebhook?: boolean;
  hookIsSystem?: boolean;
  /** hook_created: `createHook({ experimental_force })`. */
  hookForce?: boolean;
  /** Lazy hook resume idempotency key. Set only on a `hook_received` written
   *  from a queue message's `hookInput`; routes the event through the
   *  server's `(runId, resumeId)` constraint so repeated deliveries of one
   *  resume converge on one event. Older servers ignore it (the resume then
   *  falls to the sequential path, which writes the event eagerly). */
  resumeId?: string;
  errorCode?: string;
  /** run_cancelled's optional free-text cancellation reason. Small plaintext
   *  metadata, capped at 512 chars by the @workflow/world schema. */
  cancelReason?: string;
  /** step_started's inline-ownership stamp: the queue message ID of the
   *  invocation running this step's body inline. Persisted on the event row
   *  so wake replays can observe the active owner. */
  ownerMessageId?: string;
  /** Arbitrary structured map; rides as a native CBOR object in the
   *  frame meta. Bounded by the server at 2 KB encoded. */
  executionContext?: Record<string, unknown>;
  /** Initial run attributes (run_created, and run_started on the
   *  resilient-start path). Validated server-side against the attribute
   *  key/value/count caps. */
  attributes?: Record<string, string>;
  /** Atomic start Hook admission (run_created / resilient run_started).
   *  Rides the frame meta as `startHook: { token, tokenRetentionUntil? }`. */
  startHook?: StartHook;
  /** attr_set's attribute change list ({key, value|null} entries). */
  changes?: Array<Record<string, unknown>>;
  /** attr_set's writer provenance ({type:'workflow'} or
   *  {type:'step', stepId, attempt}). */
  writer?: Record<string, unknown>;
  /** Opt-in for framework-level callers to write `$`-prefixed reserved
   *  attribute keys (attr_set / run_created / run_started). */
  allowReservedAttributes?: boolean;
  /** The run's X25519 public key, base64 (run_created / resilient-start
   *  run_started). Plaintext metadata, not a payload: the server stores it on
   *  the run entity so cross-run writers can seal to it without holding the
   *  run's symmetric key. */
  encryptionPublicKey?: string;
  /** A dynamic run's serialized workflow VM code, inline on run_created (and
   *  run_started for resilient start). Rides the frame meta as a CBOR byte
   *  string — the body slot on those events already carries the run's input.
   *  The backend stores it behind a ref on the run and never decodes it. */
  dynamicWorkflowCode?: Uint8Array;
  /** Ref key of dynamic workflow code uploaded ahead of this write, for
   *  definitions too large to ride the meta inline. */
  dynamicWorkflowCodeRef?: string;
  /** Client-measured time-to-first-step ms, riding on the run's first
   *  step_completed / step_failed. Consumed server-side for latency
   *  metrics; not read back. */
  ttfs?: number;
  /** Client-measured step-to-step overhead ms (previous step's terminal
   *  event → this step's body starting), riding on step_completed /
   *  step_failed. Consumed server-side for latency metrics. */
  stso?: number;
  /** Progress counters taken when the STSO gap began. */
  stepCount?: number;
  eventCount?: number;
  /** Client-measured run_started-to-first-step ms (the `run_started`
   *  response landing → this step's start POST being issued), riding on the
   *  run's first step_completed / step_failed. Consumed server-side for
   *  latency metrics. */
  rsfs?: number;
  /** Client-measured synchronous replay-compute ms of only the FINAL replay
   *  pass within the rsfs window (the pass that scheduled the first step),
   *  excluding awaited network I/O, not accumulated across earlier
   *  pre-first-step passes, so it is not "the replay portion of rsfs".
   *  Only present alongside rsfs, and only for the run's first step. */
  finalSchedulingReplay?: number;
  /** Runtime optimizations active for the ttfs/stso measurement
   *  (e.g. 'turbo', 'lazyStepStart', 'optimisticStart'). */
  optimizations?: string[];
  /** Opt-in inline-delta request. On a step-terminal write
   *  (step_completed / step_failed) the inline loop passes the cursor it
   *  held before the write so the server can return the authoritative
   *  event-log delta on the response `events`/`cursor`/`hasMore`, letting
   *  the runtime skip a follow-up events.list. Ignored by the server for
   *  other event types; older servers ignore it entirely (the runtime then
   *  falls back to events.list). */
  sinceCursor?: string;
  /**
   * Highest event slot the writer had loaded, i.e. the length of its loaded
   * log under slot identity. Named `maxSlot` on the wire because the meta
   * already carries an unrelated telemetry `eventCount`.
   *
   * Sent by every replay-context create on a slot-identity run. The server
   * allocates from the tail regardless, and uses this only to report which
   * slots the write skipped over (returned on the success response as
   * `events`/`cursor`/`hasMore`). Older servers ignore it.
   */
  maxSlot?: number;
  /** Number of consecutive replay divergences resolved by this write. */
  replayDivergenceCount?: number;
  /** The events those replays diverged at, oldest first. Telemetry only. */
  replayDivergenceEventIds?: readonly string[];
  /**
   * Whether the run's orchestrator made this write (spec >= 9). Required by
   * the backend on every write to a single-orchestrator run; ignored for
   * older runs. See `CreateEventParams.inBand` in @workflow/world.
   */
  inBand?: boolean;
  /**
   * The orchestrator's in-band position count, required with `inBand: true`.
   * The backend allocates for the write only when this equals its own count,
   * and otherwise answers 412 `in-band-superseded`.
   */
  expectedSeqInBand?: number;
  /** step_created: whether the orchestrator may run the step in-process. */
  inline?: boolean;
  /** step_created / wait_created / rate_created / lock_created: queue
   *  message id of the orchestrator delivery that wrote the event. */
  creatorMessageId?: string;
  /** rate_created (spec >= 10): the call's key, limit, period and deadline. */
  rateKey?: string;
  rateLimit?: number;
  ratePeriodMs?: number;
  /** rate_created: how many calls may go at once. Absent for no burst. */
  rateBurst?: number;
  rateExpiresAt?: Date;
  /** rate_acquired after a wait: the log slot of the call's rate_created. */
  rateCreatedSlot?: number;
  /** rate_created: the call opted in to a reserved `$` key. */
  rateAllowReservedKey?: boolean;
  /** lock_created (spec >= 11): the call's key, concurrency and lease. */
  lockKey?: string;
  lockConcurrency?: number;
  lockLeaseTtlMs?: number;
  /** lock_created: the call opted in to a reserved `$` key. */
  lockAllowReservedKey?: boolean;
  /** lock_created, and a lock_acquired claim: the runtime arms the lock
   *  ticks the World names. */
  lockTicks?: boolean;
  /** lock_acquired after a wait: the log slot of the call's lock_created. */
  lockCreatedSlot?: number;
  /** lock_released: the fencing token of the slot given back. */
  lockFencingToken?: number;
  /** lock_released: the log slot of the call's lock_acquired, when known. */
  lockAcquiredSlot?: number;
  /** Content digest of the serialized resume payload. Forwarded alongside
   *  `resumeId` so the direct write and the queue re-ensure record an identical
   *  digest on the server's `(runId, resumeId)` constraint (the v4 payload ref
   *  is not content-stable server-side). Older servers ignore it. */
  resumePayloadDigest?: string;
  /** Marks a `step_created` as the queue consumer's re-ensure of a resilient
   *  step dispatch (`stepInput`-carrying step message). Advisory. See
   *  CreateEventParams.viaStepDispatch in @workflow/world: the server MAY
   *  refuse it with 410 (`step-dispatch-revoked` → RunExpiredError) as
   *  defense-in-depth when it recorded a 412 rejection for this correlation
   *  id and no step entity exists. Older servers ignore it. */
  viaStepDispatch?: boolean;
}

export type CreateEventV4Input = CreateEventV4InputBase &
  (
    | { eventType: Exclude<EventType, 'run_started'> }
    | { eventType: 'run_started'; skipPreload: true }
  );

/**
 * Shape the v4 client attaches to `PreconditionFailedError.details` when a
 * rejecting server returned the missing events inline. `@workflow/errors`
 * types `details` as `unknown` (it cannot depend on the event type), so
 * consumers narrow structurally; this interface is the contract they narrow
 * to.
 */
export interface PreconditionFailureDetails {
  /** The events the client's snapshot was missing, in server order. */
  events: Event[];
  /** Cursor positioned after the returned events, when the server sent one. */
  cursor?: string;
}

/**
 * Event responses may omit an unresolved payload field entirely. Zod <=4.3
 * treated an object property backed by `z.any()` as optional, so EventSchema
 * historically accepted that wire shape even though the property was not
 * explicitly optional. Zod 4.5 correctly distinguishes a missing property
 * from a present `undefined` value.
 *
 * Keep CreateEventSchema strict while preserving the Vercel response contract:
 * temporarily materialize an omitted payload with a private sentinel for
 * EventSchema, then remove only that synthesized value from the parsed response.
 *
 * Exported so the legacy `/v1/runs/:id/events` path (see `events.ts`
 * `createWorkflowRunEventInner` v1Compat catch-all) can parse its event
 * responses with the same omitted-payload tolerance the v4 sites use.
 */
const OMITTED_EVENT_PAYLOAD = Symbol('omitted event payload');
function withConsumedThroughLifted(
  event: Record<string, unknown>
): Record<string, unknown> {
  const stored = event.eventData as Record<string, unknown> | undefined;
  return event.consumedThrough === undefined &&
    typeof stored === 'object' &&
    stored !== null &&
    !Array.isArray(stored) &&
    typeof stored.consumedThrough === 'number'
    ? { ...event, consumedThrough: stored.consumedThrough }
    : event;
}
export const VercelEventWireSchema = z
  .preprocess((wire) => {
    if (typeof wire !== 'object' || wire === null || Array.isArray(wire)) {
      return wire;
    }

    // The backend keeps `consumedThrough` in the event's stored `eventData`;
    // the World's `Event` carries it at the top level.
    const value = withConsumedThroughLifted(wire as Record<string, unknown>);
    const event = value;
    const payloadField =
      typeof event.eventType === 'string'
        ? getEventDataPayloadField(event.eventType)
        : undefined;
    const eventData = event.eventData as Record<string, unknown> | undefined;
    if (
      !payloadField ||
      typeof eventData !== 'object' ||
      eventData === null ||
      Array.isArray(eventData) ||
      Object.hasOwn(eventData, payloadField)
    ) {
      return value;
    }

    return {
      ...event,
      eventData: {
        ...eventData,
        [payloadField]: OMITTED_EVENT_PAYLOAD,
      },
    };
  }, EventSchema)
  .transform((event) => {
    const payloadField = getEventDataPayloadField(event.eventType);
    if (!payloadField || !('eventData' in event)) return event;

    const eventData = event.eventData as Record<string, unknown> | undefined;
    if (
      typeof eventData !== 'object' ||
      eventData === null ||
      Array.isArray(eventData) ||
      eventData[payloadField] !== OMITTED_EVENT_PAYLOAD
    ) {
      return event;
    }

    const parsedEventData = { ...eventData };
    delete parsedEventData[payloadField];
    return { ...event, eventData: parsedEventData } as Event;
  });

const CreateEventV4BodyBaseSchema = z.object({
  event: VercelEventWireSchema,
  run: WorkflowRunSchema.optional(),
  step: StepWireSchema.transform(deserializeStep).optional(),
  hook: HookSchema.optional(),
  wait: WaitSchema.optional(),
  stepCreated: z.literal(true).optional(),
  maxEvents: z.number().int().positive().optional(),
  // Single-orchestrator in-band writes: the skipped-slot report in
  // `events` could not be completed within the backend's request budget.
  reportIncomplete: z.boolean().optional(),
  // Positions the backend allocated for this write, when it reports them
  // (`EventResult.allocated`): what an in-band writer advances its count by.
  // Passed on for a single create answered with this body. A batch's item
  // results reuse this schema, but a batch is one allocation for the whole
  // block and its count is not passed on, nor is one on the streamed
  // `run_started` and `hook_received` preload responses.
  allocated: z.number().int().nonnegative().optional(),
  // The waiting lock calls this write handed a slot to (a release, a run's
  // terminal write reclaiming its calls, or any write's housekeeping): the
  // runtime wakes their runs (`EventResult.lockHandoffs`). Absent when none.
  // Read leniently: the write committed, so a malformed entry is dropped
  // (its waiter still has its backstop) rather than failing the answer.
  lockHandoffs: z.unknown().transform(decodeLockHandoffs).optional(),
  // On a lock answer, from a World that runs lock ticks: the tick serving
  // the key's queue, which the runtime arms (`EventResult.lockTick`). Read
  // leniently, like the handoffs: a malformed tick is dropped, as if the
  // World named none.
  lockTick: z.unknown().transform(decodeLockTickRef).optional(),
});

const CreateEventV4PageSchema = z.union([
  z.object({
    events: z.array(VercelEventWireSchema),
    cursor: z.string().nullable(),
    hasMore: z.boolean(),
  }),
  // This schema is always intersected with CreateEventV4BodyBaseSchema.
  // Keep it non-strict so the base response fields remain valid here.
  z.object({
    events: z.undefined().optional(),
    cursor: z.undefined().optional(),
    hasMore: z.undefined().optional(),
  }),
]);

const CreateEventV4BodySchema = CreateEventV4BodyBaseSchema.and(
  CreateEventV4PageSchema
);

const CreateEventV4BodySchemas: {
  [T in EventType]: z.ZodType<EventResult<T> & { event: Event }>;
} = {
  run_created: CreateEventV4BodyBaseSchema.extend({
    run: WorkflowRunSchema,
  }).and(CreateEventV4PageSchema),
  run_started: CreateEventV4BodyBaseSchema.extend({
    run: WorkflowRunSchema.and(z.object({ startedAt: z.coerce.date() })),
  }).and(CreateEventV4PageSchema),
  // A single-orchestrator run keeps no step entity, so its `step_started`
  // response carries none. When one is present (an older run), it is a
  // started step and must say when it started.
  step_started: CreateEventV4BodyBaseSchema.extend({
    step: StepWireSchema.extend({
      startedAt: z.coerce.date(),
    })
      .transform((step) => ({
        ...deserializeStep(step),
        startedAt: step.startedAt,
      }))
      .optional(),
  }).and(CreateEventV4PageSchema),
  run_completed: CreateEventV4BodySchema,
  run_failed: CreateEventV4BodySchema,
  run_cancelled: CreateEventV4BodySchema,
  attr_set: CreateEventV4BodySchema,
  step_created: CreateEventV4BodySchema,
  step_completed: CreateEventV4BodySchema,
  step_failed: CreateEventV4BodySchema,
  step_retrying: CreateEventV4BodySchema,
  hook_created: CreateEventV4BodySchema,
  hook_received: CreateEventV4BodySchema,
  hook_disposed: CreateEventV4BodySchema,
  hook_conflict: CreateEventV4BodySchema,
  wait_created: CreateEventV4BodySchema,
  wait_completed: CreateEventV4BodySchema,
  rate_created: CreateEventV4BodySchema,
  rate_acquired: CreateEventV4BodySchema,
  rate_failed: CreateEventV4BodySchema,
  lock_created: CreateEventV4BodySchema,
  lock_acquired: CreateEventV4BodySchema,
  lock_released: CreateEventV4BodySchema,
  // Server-originated: committed in place of a lock_created or lock_acquired.
  lock_failed: CreateEventV4BodySchema,
  // Never POSTed by the SDK (server-originated sealed-log filler); present
  // only because the map is exhaustive over EventType.
  noop: CreateEventV4BodySchema,
};

const MaxEventsHeaderSchema = z.coerce.number().int().positive();

/**
 * The run's event ceiling from a list response's header. `undefined` when the
 * header is absent or malformed: a list is read the same either way, and the
 * runtime keeps whatever ceiling it already has.
 */
function maxEventsFromHeaders(headers: {
  get(name: string): string | null;
}): number | undefined {
  const raw = headers.get(MAX_EVENTS_HEADER);
  if (raw === null || !DECIMAL_COUNTER.test(raw)) return undefined;
  const parsed = MaxEventsHeaderSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The in-band fence's counters as a list response carries them
 * (`EventListResponse.snapshot`), in slot units: read by the backend before
 * the listing began, so a load that follows the cursor to the end covers
 * every slot up to `seq`. Sent by a backend that reads them; absent
 * otherwise.
 */
const EventLogSnapshotWireSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    seqInBand: z.number().int().nonnegative(),
  })
  // In-band positions are a subset of all positions.
  .refine(({ seq, seqInBand }) => seqInBand <= seq);

const SNAPSHOT_SEQ_HEADER = 'x-wf-snapshot-seq';
const SNAPSHOT_SEQ_IN_BAND_HEADER = 'x-wf-snapshot-seq-in-band';

/** A header counter: decimal digits only, so `''`, `'0x2'` or `'1e1'` are not read as one. */
const DECIMAL_COUNTER = /^\d+$/;

/**
 * The snapshot from a list response's headers, for a response whose end
 * frame carries none. `undefined` unless both headers parse.
 */
function snapshotFromHeaders(headers: {
  get(name: string): string | null;
}): EventLogSnapshot | undefined {
  const seq = headers.get(SNAPSHOT_SEQ_HEADER);
  const seqInBand = headers.get(SNAPSHOT_SEQ_IN_BAND_HEADER);
  if (
    seq === null ||
    seqInBand === null ||
    !DECIMAL_COUNTER.test(seq) ||
    !DECIMAL_COUNTER.test(seqInBand)
  ) {
    return undefined;
  }
  const parsed = EventLogSnapshotWireSchema.safeParse({
    seq: Number(seq),
    seqInBand: Number(seqInBand),
  });
  return parsed.success ? parsed.data : undefined;
}

/** The snapshot an end frame carries, `undefined` when absent or malformed. */
function snapshotFromEnd(snapshot: unknown): EventLogSnapshot | undefined {
  if (snapshot === undefined) return undefined;
  const parsed = EventLogSnapshotWireSchema.safeParse(snapshot);
  return parsed.success ? parsed.data : undefined;
}

const EventStreamEndSchema = z.object({
  _end: z.literal(1),
  next: z.string().optional(),
  hasMore: z.boolean(),
  // Read on its own (`snapshotFromEnd`): a malformed snapshot lists none
  // rather than failing the page.
  snapshot: z.unknown().optional(),
});

/**
 * Terminal error frame. The backend sends this when it cannot finish a frame
 * stream and retrying will not help — the response already committed to `200`
 * with its first byte, so there is no status code left to carry the failure.
 */
const EventStreamErrorSchema = z.object({
  _error: z.literal(1),
  code: z.string(),
  message: z.string().optional(),
});

/**
 * An event's payload object is gone from the backend's blob storage. The
 * event row still references it, so every later read of this log fails the
 * same way.
 */
const PAYLOAD_MISSING_ERROR_CODE = 'payload-missing';

// Stable runtimes stored these errors as CBOR StructuredError objects rather
// than the format-prefixed serialized bytes emitted by current runtimes.
const legacyStructuredErrorEventTypes = new Set<EventType>([
  'run_failed',
  'step_failed',
  'step_retrying',
]);

function decodeLegacyStructuredError(payload: Uint8Array): unknown {
  if (hasSerializedDataFormatPrefix(payload)) return payload;

  try {
    const parsed = StructuredErrorSchema.safeParse(decode(payload.slice()));
    return parsed.success ? parsed.data : payload;
  } catch {
    return payload;
  }
}

/** Decode one event frame (meta plus payload body). Shared with the live
 *  feed, whose pushed events use the list frame's encoding. */
export function decodeEventFrame({ meta, body }: DecodedFrame): Event {
  const eventType = EventTypeSchema.parse(meta.eventType);
  if (body.byteLength === 0) return VercelEventWireSchema.parse(meta);

  const payloadField = getEventDataPayloadField(eventType);
  assert(payloadField, `Event type ${eventType} cannot carry a payload body`);
  assert(meta.eventData && typeof meta.eventData === 'object');

  return VercelEventWireSchema.parse({
    ...meta,
    eventData: {
      ...meta.eventData,
      [payloadField]: legacyStructuredErrorEventTypes.has(eventType)
        ? decodeLegacyStructuredError(body)
        : body,
    },
  });
}

/** Build the CBOR meta map for a v4 POST frame. Drops undefined entries
 *  so the wire shape matches what the server expects to see. */
function buildPostFrameMeta(
  input: CreateEventV4InputBase & {
    eventType: EventType;
    skipPreload?: true;
  }
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    eventType: input.eventType,
    specVersion: input.specVersion,
  };
  if (input.executorSpecVersion !== undefined) {
    meta.executorSpecVersion = input.executorSpecVersion;
  }
  if (input.correlationId !== undefined)
    meta.correlationId = input.correlationId;
  if (input.vercelId !== undefined) meta.vercelId = input.vercelId;
  if (input.computeInstanceId !== undefined)
    meta.computeInstanceId = input.computeInstanceId;
  if (input.stepCreatedAt !== undefined) {
    meta.stepCreatedAt = input.stepCreatedAt;
  }
  if (input.occurredAt !== undefined) meta.occurredAt = input.occurredAt;
  if (input.consumedThrough !== undefined) {
    meta.consumedThrough = input.consumedThrough;
  }
  if (input.remoteRefBehavior !== undefined) {
    meta.remoteRefBehavior = input.remoteRefBehavior;
  }
  if (input.eventsRemoteRefBehavior !== undefined) {
    meta.eventsRemoteRefBehavior = input.eventsRemoteRefBehavior;
  }
  if (input.deploymentId !== undefined) meta.deploymentId = input.deploymentId;
  if (input.workflowName !== undefined) meta.workflowName = input.workflowName;
  if (input.stepName !== undefined) meta.stepName = input.stepName;
  if (input.attempt !== undefined) meta.attempt = input.attempt;
  if (input.resumeAt !== undefined) meta.resumeAt = input.resumeAt;
  if (input.retryAfter !== undefined) meta.retryAfter = input.retryAfter;
  if (input.hookToken !== undefined) meta.hookToken = input.hookToken;
  if (input.hookTokenRetentionUntil !== undefined) {
    meta.hookTokenRetentionUntil = input.hookTokenRetentionUntil;
  }
  if (input.hookIsWebhook !== undefined)
    meta.hookIsWebhook = input.hookIsWebhook;
  if (input.hookIsSystem !== undefined) meta.hookIsSystem = input.hookIsSystem;
  if (input.hookForce !== undefined) meta.hookForce = input.hookForce;
  if (input.resumeId !== undefined) meta.resumeId = input.resumeId;
  if (input.errorCode !== undefined) meta.errorCode = input.errorCode;
  if (input.cancelReason !== undefined) meta.cancelReason = input.cancelReason;
  if (input.ownerMessageId !== undefined) {
    meta.ownerMessageId = input.ownerMessageId;
  }
  if (input.executionContext !== undefined) {
    meta.executionContext = input.executionContext;
  }
  if (input.attributes !== undefined) meta.attributes = input.attributes;
  if (input.startHook !== undefined) meta.startHook = input.startHook;
  if (input.changes !== undefined) meta.changes = input.changes;
  if (input.writer !== undefined) meta.writer = input.writer;
  if (input.allowReservedAttributes !== undefined) {
    meta.allowReservedAttributes = input.allowReservedAttributes;
  }
  if (input.encryptionPublicKey !== undefined) {
    meta.encryptionPublicKey = input.encryptionPublicKey;
  }
  if (input.dynamicWorkflowCode !== undefined) {
    meta.dynamicWorkflowCode = input.dynamicWorkflowCode;
  }
  if (input.dynamicWorkflowCodeRef !== undefined) {
    meta.dynamicWorkflowCodeRef = input.dynamicWorkflowCodeRef;
  }
  if (input.ttfs !== undefined) meta.ttfs = input.ttfs;
  if (input.stso !== undefined) meta.stso = input.stso;
  if (input.stepCount !== undefined) meta.stepCount = input.stepCount;
  if (input.eventCount !== undefined) meta.eventCount = input.eventCount;
  if (input.rsfs !== undefined) meta.rsfs = input.rsfs;
  if (input.finalSchedulingReplay !== undefined) {
    meta.finalSchedulingReplay = input.finalSchedulingReplay;
  }
  if (input.optimizations !== undefined) {
    meta.optimizations = input.optimizations;
  }
  if (input.sinceCursor !== undefined) meta.sinceCursor = input.sinceCursor;
  if (input.skipPreload) meta.skipPreload = true;
  if (input.maxSlot !== undefined) meta.maxSlot = input.maxSlot;
  if (input.replayDivergenceCount !== undefined) {
    meta.replayDivergenceCount = input.replayDivergenceCount;
  }
  if (input.replayDivergenceEventIds !== undefined) {
    meta.replayDivergenceEventIds = input.replayDivergenceEventIds;
  }
  if (input.resumePayloadDigest !== undefined) {
    meta.resumePayloadDigest = input.resumePayloadDigest;
  }
  if (input.viaStepDispatch !== undefined) {
    meta.viaStepDispatch = input.viaStepDispatch;
  }
  if (input.inBand !== undefined) meta.inBand = input.inBand;
  if (input.expectedSeqInBand !== undefined) {
    meta.expectedSeqInBand = input.expectedSeqInBand;
  }
  if (input.inline !== undefined) meta.inline = input.inline;
  if (input.creatorMessageId !== undefined) {
    meta.creatorMessageId = input.creatorMessageId;
  }
  if (input.rateKey !== undefined) meta.rateKey = input.rateKey;
  if (input.rateLimit !== undefined) meta.rateLimit = input.rateLimit;
  if (input.ratePeriodMs !== undefined) meta.ratePeriodMs = input.ratePeriodMs;
  if (input.rateBurst !== undefined) meta.rateBurst = input.rateBurst;
  if (input.rateExpiresAt !== undefined) {
    meta.rateExpiresAt = input.rateExpiresAt;
  }
  if (input.rateCreatedSlot !== undefined) {
    meta.rateCreatedSlot = input.rateCreatedSlot;
  }
  if (input.rateAllowReservedKey !== undefined) {
    meta.rateAllowReservedKey = input.rateAllowReservedKey;
  }
  if (input.lockKey !== undefined) meta.lockKey = input.lockKey;
  if (input.lockConcurrency !== undefined) {
    meta.lockConcurrency = input.lockConcurrency;
  }
  if (input.lockLeaseTtlMs !== undefined) {
    meta.lockLeaseTtlMs = input.lockLeaseTtlMs;
  }
  if (input.lockTicks === true) meta.lockTicks = true;
  if (input.lockAllowReservedKey === true) meta.lockAllowReservedKey = true;
  if (input.lockCreatedSlot !== undefined) {
    meta.lockCreatedSlot = input.lockCreatedSlot;
  }
  if (input.lockFencingToken !== undefined) {
    meta.lockFencingToken = input.lockFencingToken;
  }
  if (input.lockAcquiredSlot !== undefined) {
    meta.lockAcquiredSlot = input.lockAcquiredSlot;
  }
  return meta;
}

/** Span attributes for a write's in-band fence; empty when it carries none. */
function inBandFenceAttributes(input: {
  inBand?: boolean;
  expectedSeqInBand?: number;
}): Record<string, boolean | number> {
  return {
    ...(input.inBand !== undefined ? WorkflowEventInBand(input.inBand) : {}),
    ...(input.expectedSeqInBand !== undefined
      ? WorkflowEventExpectedSeqInBand(input.expectedSeqInBand)
      : {}),
  };
}

/**
 * Build the typed error for a non-2xx v4 response. Reuses the shared
 * `errorForResponse` status → error-type contract (409→EntityConflictError,
 * 410→RunExpiredError, 412→PreconditionFailedError, 425→TooEarlyError,
 * 429→ThrottleError, else →WorkflowWorldError) so v3 and v4 stay in lockstep.
 * only the message *string* is v4-specific (`v4 {opName} failed: HTTP …`,
 * which the runtime and log tooling key on; the hook 404 →
 * HookNotFoundError translation in events.ts keys off status === 404).
 */
function errorFromV4Response(
  statusCode: number,
  responseHeaders: Record<string, string | string[] | undefined>,
  errorBody: string | Uint8Array,
  opName: string,
  url: string
): Error {
  let message = `v4 ${opName} failed: HTTP ${statusCode}`;
  let code: string | undefined;
  let details: unknown;
  const { record, text } = parseV4ErrorBody(
    errorBody,
    readHeader(responseHeaders, 'content-type')
  );
  if (record) {
    if (typeof record.message === 'string') message = record.message;
    if (typeof record.code === 'string') code = record.code;
    // The server's generic error responder names the code `error`.
    else if (typeof record.error === 'string') code = record.error;
    if (statusCode === 412) {
      details =
        code === IN_BAND_SUPERSEDED_CODE
          ? decodeInBandSupersededDetails(record)
          : decodePreconditionDetails(record);
    }
    if (statusCode === 409 && code === 'hook-force-claimed') {
      details = { claimedBy: record.claimedBy };
    }
    if (
      statusCode === 400 &&
      code === START_HOOK_WIRE_CODES.admissionRejected
    ) {
      // `{ reason }`, as on the v3 path.
      details = record.details;
    }
    if (statusCode === 409 && code === START_HOOK_WIRE_CODES.conflict) {
      details = {
        token: record.token,
        conflictingRunId: record.conflictingRunId,
      };
    }
    if (statusCode === 425 && code === LOCK_NOT_GRANTED_CODE) {
      // `retryAt` is in the body's `details`, the handoffs beside it.
      const lockDetails =
        typeof record.details === 'object' && record.details !== null
          ? (record.details as { retryAt?: unknown; lockTick?: unknown })
          : undefined;
      details = {
        retryAt: lockDetails?.retryAt,
        lockHandoffs: record.lockHandoffs,
        // Beside the handoffs, at the top level; read from `details` too.
        lockTick: record.lockTick ?? lockDetails?.lockTick,
      };
    }
  } else if (text) {
    // body wasn't a structured object, so keep the default message and append
    // whatever the server did send
    message += ` ${text}`;
  }

  const retryAfter = parseRetryAfter(
    readHeader(responseHeaders, 'retry-after')
  );
  // A firewall-challenge 429 is routed to the retryable transport path (not
  // ThrottleError) so step_started writes back off + cap rather than looping.
  return errorForResponse(statusCode, message, {
    retryAfter,
    code,
    url,
    mitigated: readHeader(responseHeaders, 'x-vercel-mitigated'),
    ...(details !== undefined ? { details } : {}),
  });
}

/** The fields `errorFromV4Response` reads off a structured error body. */
interface V4ErrorBody {
  message?: unknown;
  code?: unknown;
  error?: unknown;
  /** 409 hook-force-claimed: the run and hook the token now belongs to. */
  claimedBy?: unknown;
  /** 409 start-hook-conflict: the refused token and the run that owns it. */
  token?: unknown;
  conflictingRunId?: unknown;
  /** 400 start-hook-admission-rejected: `{ reason }`. */
  details?: unknown;
  events?: unknown;
  cursor?: unknown;
  /** 412 in-band-superseded: the backend's counters at the refusal. */
  seq?: unknown;
  seqInBand?: unknown;
  /** 425 lock-not-granted: the waiting calls the refused write handed a
   *  slot to (its `details` carry `{ retryAt, waitMs }`). */
  lockHandoffs?: unknown;
  /** 425 lock-not-granted: the tick serving the still-waiting call's
   *  queue, from a World that runs lock ticks. */
  lockTick?: unknown;
}

/**
 * Counters a 412 `in-band-superseded` body reports, for diagnostics only. A
 * value that is not a nonnegative integer is dropped.
 */
function decodeInBandSupersededDetails(json: V4ErrorBody): {
  seq?: number;
  seqInBand?: number;
} {
  const seq = inBandCounter(json.seq);
  const seqInBand = inBandCounter(json.seqInBand);
  return {
    ...(seq !== undefined ? { seq } : {}),
    ...(seqInBand !== undefined ? { seqInBand } : {}),
  };
}

/**
 * Decode an error body into the record the error builder reads, or into the
 * raw text to append when it is not structured.
 *
 * Two encodings reach this. The default is JSON: the v4 request sends no
 * `Accept: application/cbor`, so the server's generic error responder
 * negotiates JSON. Responses that need to carry event payloads back are
 * hand-encoded as CBOR by the server and say so in `content-type`, because
 * JSON cannot round-trip a `Uint8Array` (see `hasUnusablePayload`). Reading
 * the body as bytes and branching on the header serves both; decoding bytes as
 * text first would corrupt CBOR beyond recovery.
 */
function parseV4ErrorBody(
  body: string | Uint8Array,
  contentType: string | undefined
): { record?: V4ErrorBody; text?: string } {
  if (typeof body !== 'string' && contentType?.includes('application/cbor')) {
    try {
      // cbor-x caches decode state on its input; decode a copy so a shared
      // buffer is never mutated under an unrelated reader.
      const decoded = decode(body.slice()) as unknown;
      if (typeof decoded === 'object' && decoded !== null) {
        return { record: decoded as V4ErrorBody };
      }
    } catch {
      // undecodable CBOR: appending its bytes as text would be noise
    }
    return {};
  }
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  try {
    const json = JSON.parse(text) as unknown;
    if (typeof json === 'object' && json !== null) {
      return { record: json as V4ErrorBody };
    }
  } catch {
    // not JSON; a WS reply has no content type, so its body may be CBOR
  }
  if (typeof body !== 'string' && contentType === undefined) {
    try {
      const decoded = decode(body.slice()) as unknown;
      if (typeof decoded === 'object' && decoded !== null) {
        return { record: decoded as V4ErrorBody };
      }
    } catch {
      // not CBOR either; fall through to the raw text
    }
  }
  return { text };
}

/**
 * Pick the inline event delta off a 412 body.
 *
 * A rejecting server MAY attach the events the client's snapshot was missing,
 * so the runtime can correct its event log without a follow-up events.list.
 * The *presence* of `events` is the server's completeness signal: it omits
 * them entirely when it cannot prove the set accounts for the whole
 * discrepancy, which also means an older or non-supporting server produces
 * the same "no delta" shape as one that declined to prove it, and the client
 * needs a single fallback path for both.
 *
 * Anything unexpected in the payload is dropped rather than repaired: this is
 * untrusted-shaped data on a failure path, and the fallback (a full reload) is
 * always correct.
 */
function decodePreconditionDetails(
  json: V4ErrorBody
): PreconditionFailureDetails | undefined {
  if (!Array.isArray(json.events) || json.events.length === 0) return undefined;
  const events: Event[] = [];
  for (const raw of json.events) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.eventId !== 'string') return undefined;
    if (hasUnusablePayload(candidate)) return undefined;
    const event = VercelEventWireSchema.safeParse(candidate);
    if (!event.success) return undefined;
    events.push(event.data);
  }
  return {
    events,
    ...(typeof json.cursor === 'string' ? { cursor: json.cursor } : {}),
  };
}

/**
 * True when an event carries a user payload that this JSON body cannot
 * represent, which disqualifies the whole delta.
 *
 * Payload fields (input / output / result / error / payload / metadata) are
 * `Uint8Array` everywhere else in this client. The runtime dehydrates before
 * writing and rehydrates after reading, and the write path throws on anything
 * else. A JSON 412 body cannot hold that: resolved bytes serialize to
 * `{"type":"Buffer","data":[…]}` or an index-keyed object depending on the
 * backend's serializer. `EventSchema` accepts either. Its payload fields are
 * unions that bottom out in `z.any()`, so nothing downstream would flag the
 * mangled value; the runtime would hydrate garbage from it instead. A CBOR
 * body round-trips the bytes intact and passes this check on its own merits,
 * which is why a backend that attaches an event delta to a 412 encodes it that
 * way.
 *
 * Refusing the delta is one-sided safe: the fallback full reload goes over a
 * frame-encoded path that returns real bytes. Deltas made only of
 * payload-less events (waits, hook disposal, attribute writes) keep the fast
 * path whatever the encoding.
 */
function hasUnusablePayload(candidate: Record<string, unknown>): boolean {
  const eventType = candidate.eventType;
  if (typeof eventType !== 'string') return false;
  const payloadField = getEventDataPayloadField(eventType);
  if (!payloadField) return false;
  const eventData = candidate.eventData;
  if (typeof eventData !== 'object' || eventData === null) return false;
  const value = (eventData as Record<string, unknown>)[payloadField];
  // An absent/undefined payload is legitimate (a void step result, a workflow
  // returning nothing) and needs no bytes to be correct.
  if (value === undefined) return false;
  return !(value instanceof Uint8Array);
}

/**
 * Throwing wrapper around `errorFromV4Response`. Exported for unit tests; the
 * request paths throw via `instrumentedFetch`'s `buildError`.
 */
export function throwForErrorResponse(
  statusCode: number,
  responseHeaders: Record<string, string | string[] | undefined>,
  errorBody: string | Uint8Array,
  opName: string,
  url: string
): never {
  throw errorFromV4Response(
    statusCode,
    responseHeaders,
    errorBody,
    opName,
    url
  );
}

/**
 * POST /api/v4/runs/:runId/events/:eventType
 *
 * Sends the full request as a single v4 frame and validates the materialized
 * CBOR response.
 *
 * The trailing `:eventType` path segment is an alias of the canonical
 * `/events` route: it exists purely so the event type is visible in
 * access logs / traces / route metrics without decoding the frame body.
 * The frame meta's `eventType` remains authoritative, and the backend
 * cross-checks the two and logs (but does not reject) a mismatch.
 */
async function postWorkflowRunEventV4(
  input: CreateEventV4InputBase & {
    eventType: EventType;
    skipPreload?: true;
  },
  responseType: 'materialized' | 'event-stream',
  config?: APIConfig,
  /** Why the write tried the socket first and did not take it. */
  fallback?: EventsTransportFallback
) {
  const { baseUrl, headers: baseHeaders } = await getHttpConfig(config);
  const headers = new Headers(baseHeaders);
  headers.set('Content-Type', 'application/octet-stream');
  if (responseType === 'event-stream') {
    headers.set('Accept', V4_FRAME_CONTENT_TYPE);
  }

  const frame = encodeFrame(
    buildPostFrameMeta(input),
    input.payload ?? new Uint8Array(0)
  );

  const url =
    eventsV4Url(baseUrl, input) +
    (input.requireHookResumeDedup ? '/resolved' : '');
  return fetchV4(
    url,
    { method: 'POST', headers, body: frame },
    config,
    'createEvent',
    {
      ...WorkflowEventsTransport('http'),
      ...(fallback ? WorkflowEventsTransportFallback(fallback) : {}),
      ...WorkflowEventType(input.eventType),
      ...WorkflowClientVersion(`@workflow/world-vercel/${version}`),
      ...inBandFenceAttributes(input),
      ...(input.eventType === 'step_started'
        ? {
            ...WorkflowStepStartMode(
              input.payload === undefined
                ? input.ownerMessageId !== undefined
                  ? 'single_owned_recovery'
                  : 'single_bare'
                : 'single_lazy_create_claim'
            ),
            ...WorkflowStepStartOwnerStamped(
              input.ownerMessageId !== undefined
            ),
          }
        : {}),
      ...(input.stso !== undefined ? StepStsoMs(input.stso) : {}),
      ...(input.optimizations !== undefined
        ? StepLatencyOptimizations(input.optimizations)
        : {}),
    }
  );
}

/**
 * The WS transport carries this materialized POST and only this one. The
 * `event-stream` writes below answer with a sentinel-terminated sequence of
 * frames, which has no representation in a protocol that pairs one reply frame
 * with one request frame.
 */
/**
 * Event types that must never reach HTTP once the gate is on, and so are worth
 * failing a run over when `WORKFLOW_INTERNAL_EVENTS_TRANSPORT_STRICT` is set.
 *
 * Only `step_completed`, and the narrowness is the point. Most fallback is
 * legitimate and routine:
 *
 * - `run_created` is written by `start()` from a request handler that never
 *   opens a channel, so it is always HTTP.
 * - `run_started` is the runtime's first write and frequently lands before the
 *   channel is registered; measured at 34% HTTP on a healthy deployment.
 * - `step_created` and `wait_created` mostly fold into `events.createBatch`,
 *   which is not wired to the socket at all, so they rarely take this path.
 * - Any write after the invocation released its claim falls back by design.
 *
 * `step_completed` is issued after a step body has run, by which point the
 * channel has long been registered and the socket is up. It was 100% ws across
 * every WS-enabled deployment measured, on two SDK versions. If one of these
 * goes over HTTP while the gate is on, a socket that should be carrying traffic
 * is not — which is exactly the failure that stayed invisible for days, because
 * an event written over HTTP produces the same run outcome as one written over
 * the socket.
 */
const STRICT_WS_EVENT_TYPES: ReadonlySet<string> = new Set(['step_completed']);

/**
 * Deliberately a plain `Error`: `isRetryableEventPostError` only treats errors
 * carrying a transient marker as retryable, so this fails the write outright
 * rather than burning the retry budget on a condition no retry can fix.
 */
function assertWsFallbackAllowed(eventType: EventType): void {
  // Only the deployment-wide gate promises a socket for every run. Under a
  // per-workflow override, most runs have no channel by design.
  if (!isWsEventsTransportStrict() || !isWsEventsTransportEnabled()) return;
  if (!STRICT_WS_EVENT_TYPES.has(eventType)) return;
  throw new Error(
    `world-vercel: ${eventType} fell back to the HTTP events transport while ` +
      'the WS gate was on. WORKFLOW_INTERNAL_EVENTS_TRANSPORT_STRICT is set, ' +
      'so this is a failure rather than a silent demotion: no channel was ' +
      'resolvable for this run at write time.'
  );
}

export async function createWorkflowRunEventV4<T extends EventType>(
  input: CreateEventV4Input & { eventType: T },
  config?: APIConfig
): Promise<EventResult<T> & { event: Event }> {
  let fallback: EventsTransportFallback | undefined;
  if (!input.requireHookResumeDedup && isWsEventsTransportPossible()) {
    // Anything but a reply means no socket was taken for this write, not that
    // the write failed, so fall through to HTTP. Under a per-workflow override
    // that is every run of a workflow that isn't listed.
    const overWs = await postEventFrameOverWs(input, config, {
      requireOpenSocket: input.eventType === 'run_started',
    });
    if (overWs.kind === 'reply') {
      return decodeCreateEventResponse(overWs.reply, input.eventType);
    }
    fallback = fallbackReasonOf(overWs);
    assertWsFallbackAllowed(input.eventType);
  }

  const response = await postWorkflowRunEventV4(
    input,
    'materialized',
    config,
    fallback
  );

  const contentType = response.headers.get('content-type');
  if (contentType?.startsWith(V4_FRAME_CONTENT_TYPE)) {
    throw new WorkflowWorldError('v4 createEvent: unexpected event page', {
      code: 'SCHEMA_VALIDATION',
    });
  }

  return decodeCreateEventResponse(response, input.eventType);
}

// Workflow SDK schema cache for v4 create-event responses. Every consumer of
// @workflow/world-vercel uses it.
//
// One schema per event type, per module copy, built on first decode. Several
// event types share a base schema but the refinement differs, so the cache key
// is the event type. The map stores schemas only, never response bodies or
// request data.
// per-copy-ok: each bundler layer builds an event type's schema once.
const createEventResponseSchemas = new Map<
  EventType,
  z.ZodType<EventResult & { event: Event }>
>();

/**
 * Whether a write of `requested` may commit `committed` in its place: the
 * event type itself, or what the World decides instead of the request.
 * Shared by the single write and the batch, so both accept the same answers.
 */
export function commitsInPlaceOf(
  requested: EventType,
  committed: string
): boolean {
  return (
    committed === requested ||
    (requested === 'hook_created' && committed === 'hook_conflict') ||
    // The World commits what a rate_created's reservation decided in its
    // place (see the rate events in @workflow/world).
    (requested === 'rate_created' &&
      (committed === 'rate_acquired' || committed === 'rate_failed')) ||
    // A rate_acquired woken past its grace window is reserved again, and
    // what that decided is committed in its place: a new rate_created (the
    // call waits again) or rate_failed (past its deadline).
    (requested === 'rate_acquired' &&
      (committed === 'rate_created' || committed === 'rate_failed')) ||
    // A lock_created is answered with what the key's lock decided: held now
    // (lock_acquired), queued (lock_created), or refused (lock_failed).
    (requested === 'lock_created' &&
      (committed === 'lock_acquired' || committed === 'lock_failed')) ||
    // A lock_acquired whose call ended before it claimed commits lock_failed.
    (requested === 'lock_acquired' && committed === 'lock_failed')
  );
}

export function createEventResponseSchema<T extends EventType>(
  eventType: T
): z.ZodType<EventResult<T> & { event: Event }> {
  return CreateEventV4BodySchemas[eventType].refine(
    ({ event }) => commitsInPlaceOf(eventType, event.eventType),
    { path: ['event', 'eventType'] }
  );
}

export function getCreateEventResponseSchema<T extends EventType>(
  eventType: T
): z.ZodType<EventResult<T> & { event: Event }> {
  const cached = createEventResponseSchemas.get(eventType) as
    | z.ZodType<EventResult<T> & { event: Event }>
    | undefined;
  if (cached) return cached;

  const schema: z.ZodType<EventResult<T> & { event: Event }> =
    createEventResponseSchema(eventType);
  createEventResponseSchemas.set(eventType, schema);
  return schema;
}

/** Takes `FrameResponseLike` rather than `Response` because the WS branch has
 *  none to hand over; it synthesizes one. A real `Response` satisfies the
 *  interface, so the HTTP callers are unaffected. */
async function decodeCreateEventResponse<T extends EventType>(
  response: FrameResponseLike,
  eventType: T
): Promise<EventResult<T> & { event: Event }> {
  let bodyBytes: Uint8Array;
  try {
    bodyBytes = new Uint8Array(await response.arrayBuffer());
  } catch (cause) {
    if (StreamError.is(cause)) throw cause;
    throw new WorkflowWorldError(
      'v4 createEvent: failed to read response body',
      { code: 'TRANSPORT', cause }
    );
  }
  if (bodyBytes.byteLength === 0) {
    throw new WorkflowWorldError('v4 createEvent: empty response body', {
      code: 'PARSE_ERROR',
    });
  }
  const schema = getCreateEventResponseSchema(eventType);
  let decoded: unknown;
  try {
    decoded = decode(bodyBytes);
  } catch (cause) {
    throw new WorkflowWorldError('v4 createEvent: invalid CBOR response body', {
      code: 'PARSE_ERROR',
      cause,
    });
  }
  const parsedBody = schema.safeParse(decoded);
  if (!parsedBody.success) {
    throw new WorkflowWorldError(
      `v4 createEvent: invalid response body (${eventType}: ${describeIssuePaths(parsedBody.error)})`,
      { code: 'SCHEMA_VALIDATION', cause: parsedBody.error }
    );
  }
  return foldReportIncomplete(parsedBody.data);
}

/**
 * The backend's `reportIncomplete` (an in-band write whose skipped-slot
 * report it could not complete) as the World contract says it: `hasMore:
 * true` on the report page, which the writer reads as "reload before
 * consuming what this write resolves".
 */
function foldReportIncomplete<R extends EventResult & { event: Event }>(
  result: R
): R {
  const { reportIncomplete, ...rest } = result as R & {
    reportIncomplete?: boolean;
  };
  if (reportIncomplete !== true) return rest as R;
  return {
    ...rest,
    events: rest.events ?? [],
    cursor: rest.cursor ?? null,
    hasMore: true,
  } as R;
}

/**
 * Where a response failed its schema, without the values: a setup failure is
 * logged with only the error's message, so the paths are what makes it
 * diagnosable. Capped, since a union's issues can multiply.
 */
function describeIssuePaths(error: z.ZodError): string {
  const MAX = 5;
  const described = error.issues
    .slice(0, MAX)
    .map(
      (issue) => `${issue.path.map(String).join('.') || '<root>'} ${issue.code}`
    );
  if (error.issues.length > MAX) {
    described.push(`+${error.issues.length - MAX} more`);
  }
  return described.join(', ');
}

export async function createWorkflowRunStartedEventV4(
  input: CreateEventV4InputBase,
  config?: APIConfig,
  replayEventObserver?: (event: Event) => void
) {
  const response = await postWorkflowRunEventV4(
    { ...input, eventType: 'run_started' },
    'event-stream',
    config
  );
  const page = await consumeReplayLogResponse(
    response,
    input,
    config,
    replayEventObserver
  );
  if (!page.cursor) {
    throw new WorkflowWorldError(
      'v4 createEvent: event stream missing cursor',
      { code: 'SCHEMA_VALIDATION' }
    );
  }
  const maxEvents = MaxEventsHeaderSchema.safeParse(
    response.headers.get(MAX_EVENTS_HEADER)
  );
  if (!maxEvents.success) {
    throw new WorkflowWorldError('v4 createEvent: invalid max-events header', {
      code: 'SCHEMA_VALIDATION',
      cause: maxEvents.error,
    });
  }

  return { ...page, maxEvents: maxEvents.data };
}

/** One event of a v4 batch POST, index-aligned with the response results. */
export type CreateEventBatchV4Event = CreateEventV4InputBase & {
  eventType: EventType;
};

export interface CreateEventBatchV4Input {
  runId: string;
  /** Events in request order: the order they land in the run's log. */
  events: CreateEventBatchV4Event[];
}

/**
 * One event's outcome in a batch response. `error === undefined`
 * discriminates success; a success item carries the same materialized body
 * its single-event POST would have returned (validated against the same
 * per-type schema).
 */
export type CreateEventBatchV4ItemResult =
  | ({ status: 200; error?: undefined; message?: undefined } & EventResult &
      Record<'event', Event>)
  | { status: number; error: string; message: string; event?: undefined };

export interface CreateEventBatchV4Result {
  results: CreateEventBatchV4ItemResult[];
  /**
   * The skipped-slot report of an in-band batch on a single-orchestrator run:
   * the events between the writer's `maxSlot` and the batch's block, in
   * position order. Rides at the top level of the response.
   */
  events?: Event[];
  cursor?: string | null;
  hasMore?: boolean;
  /** The report could not be completed; the writer reloads before consuming. */
  reportIncomplete?: boolean;
  /** Positions the backend allocated for the batch, when it says. */
  allocated?: number;
}

const BatchReportSchema = z.object({
  events: z.array(VercelEventWireSchema).optional(),
  cursor: z.string().nullable().optional(),
  hasMore: z.boolean().optional(),
  reportIncomplete: z.boolean().optional(),
  allocated: z.number().int().nonnegative().optional(),
});

const BatchItemFailureSchema = z.object({
  status: z.number().int(),
  error: z.string(),
  message: z.string(),
});

/**
 * POST /api/v4/runs/:runId/events/batch
 *
 * Appends an ordered batch of events to one run's log in a single durable
 * write with per-event outcomes. The body is the events' single-POST frames
 * back-to-back (byte-identical framing, no batch-level meta); the response is
 * HTTP 200 CBOR `{ results }` whenever the batch was processed, one entry per
 * frame in request order.
 *
 * Slot-identity runs only: an older server 404s the route and a pre-slot
 * run is rejected with a 400. There is NO automatic fallback to single-event
 * posts on either: the runtime never sends a batch for a pre-slot run (it
 * gates on the run's spec version), and against a backend without the route
 * the batch fails and the suspension redelivers. Ambiguous failures (timeouts,
 * resets, 5xx, malformed responses) never convert to single posts either;
 * the wrapper either re-sends the SAME batch (only when its shape is
 * retry-convergent; see `createWorkflowRunEventBatch`) or surfaces the error
 * for queue redelivery, whose replay re-derives an idempotent batch.
 *
 * Transport: a single-orchestrator (spec >= 9) run's batch goes over the
 * run's socket as one `event_batch` frame when the WS event transport is on
 * and a socket is resolvable, and over HTTP otherwise. Every other run's
 * batch goes over HTTP, as on earlier releases, whatever the transport
 * setting (its single-event writes keep their configured transport).
 */
export async function createWorkflowRunEventsBatchV4(
  input: CreateEventBatchV4Input,
  config?: APIConfig
): Promise<CreateEventBatchV4Result> {
  assert(input.events.length > 0, 'v4 createEventBatch: empty batch');
  const { baseUrl, headers: baseHeaders } = await getHttpConfig(config);
  const headers = new Headers(baseHeaders);
  // Match the single-event POST content type: the batch route runs on the
  // same authed + v4 middleware chain and the frame bytes are identical.
  headers.set('Content-Type', 'application/octet-stream');

  const frames = input.events.map((event) =>
    encodeFrame(buildPostFrameMeta(event), event.payload ?? new Uint8Array(0))
  );
  let total = 0;
  for (const frame of frames) total += frame.byteLength;
  const body = new Uint8Array(total);
  let offset = 0;
  for (const frame of frames) {
    body.set(frame, offset);
    offset += frame.byteLength;
  }

  // Every event of a batch belongs to one run and carries its version. A
  // single spec 9 frame routes the batch to v5, where the backend refuses
  // any frame that does not match the run.
  const apiVersion = input.events.some(
    (event) =>
      eventsApiVersion(event.specVersion, event.executorSpecVersion) === 'v5'
  )
    ? 'v5'
    : 'v4';
  const url = `${baseUrl}/${apiVersion}/runs/${encodeURIComponent(input.runId)}/events/batch`;
  // A spec 9 run's socket carries its batches when it carries its single
  // writes; with no socket for the run, the batch goes over HTTP.
  const overWs =
    apiVersion === 'v5' && isWsEventsTransportPossible()
      ? await postEventBatchOverWs(input.runId, body, url, config)
      : undefined;
  const wsReply = overWs?.kind === 'reply' ? overWs.reply : undefined;
  const fallback = overWs ? fallbackReasonOf(overWs) : undefined;
  // Batch identity attributes (size, per-type shape) live on the
  // world.events.createBatch span (see instrumentObject); this transport
  // span carries only wire-level facts. workflow.event.type is deliberately
  // absent, since it names a single event write, and tagging a batch with its
  // first event's type misclassifies the traffic.
  const response: FrameResponseLike =
    wsReply ??
    (await fetchV4(
      url,
      { method: 'POST', headers, body },
      config,
      'createEventBatch',
      {
        ...WorkflowEventsTransport('http'),
        ...(fallback ? WorkflowEventsTransportFallback(fallback) : {}),
        'workflow.batch.bytes': body.byteLength,
        // Every frame of a batch carries the same fence.
        ...inBandFenceAttributes(input.events[0]),
        ...(input.events.some((event) => event.eventType === 'step_started')
          ? {
              ...WorkflowStepStartMode(
                input.events.some((event) => event.eventType === 'step_created')
                  ? 'batch_create_claim'
                  : 'batch_bare'
              ),
              ...WorkflowStepStartOwnerStamped(
                input.events.some((event) => event.ownerMessageId !== undefined)
              ),
            }
          : {}),
      }
    ));

  const bodyBytes = new Uint8Array(await response.arrayBuffer());
  const decoded =
    bodyBytes.byteLength > 0
      ? (decode(bodyBytes) as { results?: unknown[] } & Record<string, unknown>)
      : {};
  // A 200 MUST carry exactly one outcome per submitted frame, in request
  // order: callers index `results` positionally. A missing / non-array /
  // short `results` is a server protocol violation; silently coercing it
  // would masquerade as per-event failures and hide the server bug. The
  // batch POST is idempotent-on-retry (per-event entity conditions), so
  // failing loudly here is safe for the retry wrapper to re-send.
  if (
    !Array.isArray(decoded.results) ||
    decoded.results.length !== input.events.length
  ) {
    throw new WorkflowWorldError(
      `v4 createEventBatch: response \`results\` length ` +
        `(${Array.isArray(decoded.results) ? decoded.results.length : 'non-array'}) ` +
        `!= ${input.events.length} submitted frames`,
      { code: 'SCHEMA_VALIDATION' }
    );
  }

  const results = decoded.results.map(
    (raw, index): CreateEventBatchV4ItemResult => {
      const failure = BatchItemFailureSchema.safeParse(raw);
      if (failure.success && failure.data.status !== 200) {
        return failure.data;
      }
      // Success requires the LITERAL 200: an item with a non-200 status that
      // failed the failure schema (e.g. missing error/message) must not fall
      // through and be re-labeled a success by the body parse below.
      if ((raw as { status?: unknown } | null)?.status !== 200) {
        throw new WorkflowWorldError(
          `v4 createEventBatch: result at index ${index} is neither a ` +
            'success (status 200) nor a well-formed failure',
          { code: 'SCHEMA_VALIDATION' }
        );
      }
      // Success items validate against the SAME per-type schema the single
      // POST uses, so a batched write and its single-path twin return
      // byte-equivalent bodies to the caller.
      const eventType = input.events[index].eventType;
      const parsed = CreateEventV4BodySchemas[eventType].safeParse(raw);
      if (!parsed.success) {
        throw new WorkflowWorldError(
          `v4 createEventBatch: invalid result body at index ${index} (${eventType})`,
          { code: 'SCHEMA_VALIDATION', cause: parsed.error }
        );
      }
      // Results are consumed positionally; an item whose committed event is
      // of a different type than the frame submitted at this index is a
      // server protocol violation, same as a wrong-length results array,
      // unless the World commits it in the request's place (a rate event).
      if (!commitsInPlaceOf(eventType, parsed.data.event.eventType)) {
        throw new WorkflowWorldError(
          `v4 createEventBatch: result at index ${index} carries a ` +
            `${parsed.data.event.eventType} event, expected ${eventType}`,
          { code: 'SCHEMA_VALIDATION' }
        );
      }
      return { status: 200, ...parsed.data };
    }
  );

  const report = BatchReportSchema.safeParse(decoded);
  if (!report.success) {
    throw new WorkflowWorldError(
      'v4 createEventBatch: invalid skipped-slot report',
      { code: 'SCHEMA_VALIDATION', cause: report.error }
    );
  }
  const { events, cursor, hasMore, reportIncomplete, allocated } = report.data;
  return {
    results,
    ...(events !== undefined ? { events } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(reportIncomplete !== undefined ? { reportIncomplete } : {}),
    ...(allocated !== undefined ? { allocated } : {}),
  };
}

/** The only two members a decoded transport result is read for. `fetch`'s
 *  `Response` satisfies it structurally, so the HTTP branch returns one
 *  unchanged and the WS branch synthesizes the same shape. */
interface FrameResponseLike {
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Flatten a reply frame's meta into the header record `errorFromV4Response`
 *  already reads (retry-after, x-vercel-mitigated), so the WS path reuses the
 *  HTTP error mapping rather than growing its own. The materialized ids come
 *  out of the CBOR body, so no `x-wf-*` name is mapped here.
 *
 *  Left unmapped, deliberately: `meta.deprecated`, which the server copies from
 *  `X-API-Deprecated`. Inert while the v4 route's middleware chain has no
 *  deprecation middleware to set it, but this record is the only header source
 *  a WS reply has, so an unmapped key is gone rather than merely unread, which
 *  is not true of the real `Response` the HTTP path returns. */
function replyMetaToHeaderRecord(
  meta: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof meta.eventId === 'string') out[EVENT_ID_HEADER] = meta.eventId;
  if (typeof meta.retryAfter === 'string') out['retry-after'] = meta.retryAfter;
  if (typeof meta.mitigated === 'string')
    out['x-vercel-mitigated'] = meta.mitigated;
  return out;
}

/**
 * Retry is owned by `withEventPostRetry` (event-retry.ts) for both transports,
 * so there is deliberately no retry loop here: one would sit *inside*
 * `EVENT_RETRY_ELIGIBILITY` and replay the event types whose handlers have no
 * duplicate guard (a second `step_started` double-increments `attempt`), and
 * would multiply that policy's backoff. Note undici's `RetryAgent`
 * (http-client.ts) retries POSTs on neither transport; `RetryHandler`
 * defaults `methods` to GET/HEAD/OPTIONS/PUT/DELETE/TRACE, which is why
 * event-retry.ts exists at all. So `postEventFrameOverWs` makes exactly one
 * attempt and reports in that policy's vocabulary; a retry from it re-enters
 * `transport.request()`, which reconnects on the way through, or goes over HTTP
 * once a timeout has closed the channel.
 */

/** Part count for a write whose reply was split; see `ws-parts.ts`. Absent
 *  for the usual single-message reply. The request's own count is recorded
 *  before it is sent. */
function recordWsReplyParts(span: Span | undefined, reply: WsFrameReply): void {
  const { replyParts = 1 } = reply;
  if (replyParts > 1)
    span?.setAttributes({ ...WorkflowWsReplyParts(replyParts) });
}

/**
 * Read the status off a reply frame, failing closed when there isn't one:
 * defaulting to 200 would report success for any frame this client doesn't
 * understand, and the protocol is designed to grow new response variants (see
 * the server's docs/ws-protocol.md). `PARSE_ERROR` is the code `utils.ts` uses
 * for an unreadable HTTP body (the same situation), and unlike a bare `Error`
 * it satisfies `WorkflowWorldError.is()` instead of surfacing as a USER_ERROR.
 */
function wsReplyStatus(reply: WsFrameReply, endpoint: string): number {
  const { status } = reply.meta;
  if (typeof status !== 'number') {
    throw new WorkflowWorldError(
      `Failed to parse response body for POST ${endpoint}: reply frame ` +
        `carried no numeric status (type: ` +
        `${String(reply.meta.type ?? 'absent')}). Refusing to treat an ` +
        `unrecognized reply as success — the write may or may not have been ` +
        `applied.`,
      { url: endpoint, code: 'PARSE_ERROR' }
    );
  }
  return status;
}

/**
 * Sends an events batch over the run's socket as one `event_batch` frame (its
 * body is the HTTP batch route's body) and returns the reply as a response
 * the batch decoder reads exactly as it reads the HTTP one. `undefined` when
 * no socket is resolvable for the run, so the caller sends it over HTTP.
 */
/**
 * What a write's attempt over the run's events socket came to:
 *
 * - `reply`: the socket carried it.
 * - `http_by_config`: this World cannot hold a socket (a `projectConfig`
 *   World); HTTP is its transport, not a fallback.
 * - `fallback`: the socket was not taken, for `reason`, and the write goes
 *   over HTTP instead.
 */
type WsWriteAttempt =
  | { kind: 'reply'; reply: FrameResponseLike }
  | { kind: 'http_by_config' }
  | { kind: 'fallback'; reason: EventsTransportFallback };

/** A write's attempt for a run whose socket {@link resolveWsTransport} did not find open. */
function attemptWithoutSocket(
  resolved: Exclude<WsTransportResolution, { kind: 'open' }>
): WsWriteAttempt {
  switch (resolved.kind) {
    case 'proxy':
      return { kind: 'http_by_config' };
    case 'no_channel':
      return { kind: 'fallback', reason: 'no_channel' };
    default:
      return resolved satisfies never;
  }
}

/** The reason to put on the HTTP span, when the attempt fell back. */
function fallbackReasonOf(
  attempt: WsWriteAttempt
): EventsTransportFallback | undefined {
  return attempt.kind === 'fallback' ? attempt.reason : undefined;
}

async function postEventBatchOverWs(
  runId: string,
  body: Uint8Array,
  restUrl: string,
  config: APIConfig | undefined
): Promise<WsWriteAttempt> {
  const { resolveWsTransport } = await import('./ws-transport.js');
  const resolved = resolveWsTransport(runId, config);
  if (resolved.kind !== 'open') return attemptWithoutSocket(resolved);
  const { transport, wsUrl } = resolved;
  const endpoint = `${wsUrl}#runs/${encodeURIComponent(runId)}/events/batch`;
  const reply = await withHttpClientSpan(
    {
      method: 'POST',
      url: restUrl,
      attributes: {
        ...WorkflowEventsTransport('ws'),
        ...WorkflowClientVersion(`@workflow/world-vercel/${version}`),
        ...NetworkProtocolName('websocket'),
        ...WorkflowWsUrl(wsUrl),
        'workflow.batch.bytes': body.byteLength,
      },
    },
    async (span) => {
      const start = Date.now();
      let reply: WsFrameReply;
      try {
        reply = await transport.request(
          (reqId) => {
            span?.setAttributes({ ...WorkflowWsRequestId(reqId) });
            return encodeFrame({ reqId, type: 'event_batch' }, body);
          },
          {
            onMessages: (count) => {
              if (count > 1) {
                span?.setAttributes({ ...WorkflowWsRequestParts(count) });
              }
            },
          }
        );
      } catch (err) {
        // As for a single write: a frame that was never acked is a transport
        // failure, classified the way a failed `fetch` is.
        const error = new WorkflowWorldError(
          `POST ${endpoint} transport failure: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { url: wsUrl, code: 'TRANSPORT', cause: err }
        );
        span?.setAttributes({ ...ErrorType('TRANSPORT') });
        span?.recordException?.(error);
        throw error;
      }
      const ms = Date.now() - start;
      recordWsReplyParts(span, reply);
      const status = wsReplyStatus(reply, endpoint);
      const headerRecord = replyMetaToHeaderRecord(reply.meta);
      const headers = {
        get: (name: string) => headerRecord[name.toLowerCase()] ?? null,
      };
      httpLog('POST', 'createEventBatch', { status, headers }, ms);
      recordClientSpanStatus(span, status);
      if (status < 200 || status >= 300) {
        const error = errorFromV4Response(
          status,
          headerRecord,
          reply.body,
          'createEventBatch',
          endpoint
        );
        span?.recordException?.(error);
        throw error;
      }
      return {
        headers,
        arrayBuffer: async () => reply.body.slice().buffer as ArrayBuffer,
      };
    }
  );
  return { kind: 'reply', reply };
}

/**
 * Synthesize the per-write client span the WS path would otherwise not have.
 *
 * On HTTP every event write goes through `fetchV4` → `instrumentedFetch`, which
 * opens an `http POST` CLIENT span, times it, and stamps the response status on
 * it. A frame multiplexed onto a shared socket makes no `fetch` call and
 * produces no `Response`, so that span disappeared when the transport
 * flipped, and with it the per-event view of a run's writes, which is the
 * thing a trace of a step execution is mostly made of.
 *
 * Nothing about the request/response *semantics* changed, though: one frame out,
 * one correlated reply back, one status. So the span is synthesized here with
 * the same name, kind and attributes the fetch path emits, over the v4 REST
 * endpoint the server forwards the frame into. Two consequences that are the
 * point rather than a side effect:
 *
 *   - a trace looks the same either side of `WORKFLOW_EVENTS_TRANSPORT`, so the
 *     A/B the flag exists for compares like with like, and
 *   - dashboards keyed on `http POST` + `url.full` keep working unchanged.
 *
 * What is *not* elided: `workflow.events.transport: 'ws'`,
 * `network.protocol.name: 'websocket'` and `workflow.events.ws.url` say plainly
 * that no HTTP request was issued, and `workflow.events.ws.req_id` is the join
 * key to the server's log line for the same frame. A synthetic span that hid
 * which transport produced it would be a trap, not a convenience.
 *
 * Two things the HTTP envelope has that this one deliberately does not: the
 * cache-bust header (a frame is memoized by nothing) and a per-frame
 * `traceparent` (frames carry no headers; trace context rides the upgrade
 * instead, so the server parents to the connection's span, not to this one).
 *
 * One gap this cannot close: Vercel's observability *outgoing requests* view is
 * built by instrumenting the global `fetch`, not by reading OpenTelemetry spans,
 * so WS event writes stay absent from it however faithful the span is. Traces
 * get the writes back; that view needs a real request, which is the transport's
 * whole point to avoid.
 */
async function postEventFrameOverWs(
  input: CreateEventV4InputBase & {
    eventType: EventType;
    skipPreload?: true;
  },
  config: APIConfig | undefined,
  options: {
    /**
     * Take the socket only once its handshake is done; while it is still
     * connecting, answer `undefined` so the write goes over HTTP instead of
     * waiting for it. For `run_started`: a delivery writes it first, as the
     * flow route's unawaited `openWsChannel` is still connecting, and every
     * later write of the delivery waits for it (on spec 9 it is the in-band
     * writer's first write, and turbo's barrier). The pooled HTTP connection
     * is usually warm by then; the handshake keeps going for the writes after
     * it. The in-band writer sends one write at a time, so the two transports
     * never reorder its writes.
     */
    requireOpenSocket?: boolean;
  } = {}
): Promise<WsWriteAttempt> {
  // Dynamic so `ws` initializes only on a deployment that opted in. The gate
  // at the call site lives in its own import-free module for exactly this
  // reason. The module is cached after the first write, and on the queue path
  // the pre-warm has already paid for it.
  const { resolveWsTransport } = await import('./ws-transport.js');
  const { runId } = input;
  const resolved = resolveWsTransport(runId, config);
  // No span: without an open channel no write was attempted here at all. The
  // caller falls through to HTTP, which opens its own and says why.
  if (resolved.kind !== 'open') return attemptWithoutSocket(resolved);
  const { transport, wsUrl } = resolved;
  if (options.requireOpenSocket && !transport.isConnected()) {
    return { kind: 'fallback', reason: 'connecting' };
  }
  const endpoint = `${wsUrl}#runs/${encodeURIComponent(runId)}/events`;
  // Same helper the HTTP path builds its URL with. `resolveWsTransport` never
  // finds a channel open for the proxy World, so this is always the direct
  // backend origin the socket itself points at.
  const restUrl = eventsV4Url(getHttpUrl(config).baseUrl, input);

  const reply = await withHttpClientSpan(
    {
      method: 'POST',
      url: restUrl,
      attributes: {
        ...WorkflowEventsTransport('ws'),
        ...WorkflowEventType(input.eventType),
        ...WorkflowClientVersion(`@workflow/world-vercel/${version}`),
        ...inBandFenceAttributes(input),
        ...(input.stso !== undefined ? StepStsoMs(input.stso) : {}),
        ...(input.optimizations !== undefined
          ? StepLatencyOptimizations(input.optimizations)
          : {}),
        ...(input.eventType === 'step_started'
          ? {
              ...WorkflowStepStartMode(
                input.payload === undefined
                  ? input.ownerMessageId !== undefined
                    ? 'single_owned_recovery'
                    : 'single_bare'
                  : 'single_lazy_create_claim'
              ),
              ...WorkflowStepStartOwnerStamped(
                input.ownerMessageId !== undefined
              ),
            }
          : {}),
        ...NetworkProtocolName('websocket'),
        ...WorkflowWsUrl(wsUrl),
      },
    },
    async (span) => {
      const start = Date.now();
      let reply: WsFrameReply;
      try {
        // `runId` isn't repeated here, since it's already in `wsUrl`, one
        // connection per run. The server's request-frame schema is a
        // discriminated union on
        // `type` with each type's payload nested under its own name, so a future
        // request type is a new variant rather than a reshape of this one.
        reply = await transport.request(
          (reqId) => {
            // Recorded before the frame is sent so a request that fails, or
            // one that never gets a reply, still carries the id the server
            // logged it under. Assigned per attempt and per connection, so a
            // retry or a reconnect legitimately re-uses low numbers.
            span?.setAttributes({ ...WorkflowWsRequestId(reqId) });
            return encodeFrame(
              { reqId, type: 'event', event: buildPostFrameMeta(input) },
              input.payload ?? new Uint8Array(0)
            );
          },
          {
            // Also before sending, for the same reason: a split request that
            // ends in a close or a timeout is the case worth spotting.
            onMessages: (count) => {
              if (count > 1) {
                span?.setAttributes({ ...WorkflowWsRequestParts(count) });
              }
            },
          }
        );
      } catch (err) {
        // Anything `transport.request()` throws means the frame was never acked.
        // `code: 'TRANSPORT'` is the shape `utils.ts` gives a failed `fetch`, so
        // one classification drives both transports, with in-process retry
        // gated by event type, then queue redelivery. An unwrapped
        // `WsTransportError`
        // would fail `WorkflowWorldError.is()` and classify as a USER_ERROR.
        // Application errors are raised below, outside this try.
        const error = new WorkflowWorldError(
          `POST ${endpoint} transport failure: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { url: wsUrl, code: 'TRANSPORT', cause: err }
        );
        // `error.type: TRANSPORT` rather than an `HTTP <status>` value: there is
        // no status, and the fetch path marks its own no-response failures the
        // same way (`TIMEOUT`) instead of inventing one.
        span?.setAttributes({ ...ErrorType('TRANSPORT') });
        span?.recordException?.(error);
        throw error;
      }
      const ms = Date.now() - start;
      recordWsReplyParts(span, reply);

      const status = wsReplyStatus(reply, endpoint);
      const headerRecord = replyMetaToHeaderRecord(reply.meta);
      const headers = {
        get: (name: string) => headerRecord[name.toLowerCase()] ?? null,
      };

      // The same one-line `DEBUG` record the HTTP path emits, so a log grepped
      // for event writes reads identically on either transport.
      httpLog('POST', 'createEvent', { status, headers }, ms);
      recordClientSpanStatus(span, status);

      if (status < 200 || status >= 300) {
        // Bytes, not text: a reply frame has no content type, and its body is
        // JSON or CBOR depending on what the upgrade request negotiated.
        // `parseV4ErrorBody` tries both, so a CBOR 412 keeps its code.
        const error = errorFromV4Response(
          status,
          headerRecord,
          reply.body,
          'createEvent',
          endpoint
        );
        recordInBandRefusal(span, error);
        span?.recordException?.(error);
        throw error;
      }

      return {
        headers,
        arrayBuffer: async () => reply.body.slice().buffer as ArrayBuffer,
      };
    }
  );
  return { kind: 'reply', reply };
}

/**
 * Result of a `hook_received` POST that opted into the replay-log preload,
 * discriminated on `kind` (keyed on the response content type).
 */
export type HookReceivedPreloadV4Result =
  /** The server streamed the replay log back as v4 frames. */
  | (ListEventsV4Result & {
      kind: 'stream';
      /**
       * The canonical event this write created or converged on (the resume
       * claim winner's (ours or the producer's), named by the
       * event-id response header. Undefined when the server did not send it.
       */
      canonicalEventId: string | undefined;
      /** Per-run event ceiling from the response header, when present. */
      maxEvents: number | undefined;
    })
  /**
   * The server answered with the normal materialized CBOR body instead:
   * an older server, or one that declined the optimization. The
   * hook_received write itself has still succeeded; callers must not
   * re-post it.
   */
  | {
      kind: 'materialized';
      result: EventResult<'hook_received'> & { event: Event };
    };

/**
 * POST /api/v4/runs/:runId/events/hook_received with the v4-frame `Accept`,
 * consuming either response mode.
 *
 * A server that supports the lazy-hook replay stream answers the consumer's
 * idempotent re-ensure with the run's complete replay log as v4 frames:
 * the same event-frame sequence LIST uses, ending with the `_end` sentinel.
 * A truncated stream resumes after its last validated event. If it ends before
 * any event is available to form a cursor, the write is deduplicated by the
 * server's `(runId, resumeId)` constraint, so retrying the whole request is
 * still safe and converges on the same canonical event.
 */
export async function createHookReceivedPreloadEventV4(
  input: CreateEventV4InputBase,
  config?: APIConfig,
  replayEventObserver?: (event: Event) => void
): Promise<HookReceivedPreloadV4Result> {
  const response = await postWorkflowRunEventV4(
    { ...input, eventType: 'hook_received' },
    'event-stream',
    config
  );

  const contentType = response.headers.get('content-type');
  if (!contentType?.startsWith(V4_FRAME_CONTENT_TYPE)) {
    return {
      kind: 'materialized',
      result: await decodeCreateEventResponse(response, 'hook_received'),
    };
  }

  const page = await consumeReplayLogResponse(
    response,
    input,
    config,
    replayEventObserver
  );
  const maxEvents = MaxEventsHeaderSchema.safeParse(
    response.headers.get(MAX_EVENTS_HEADER)
  );
  return {
    kind: 'stream',
    ...page,
    canonicalEventId: response.headers.get(EVENT_ID_HEADER) ?? undefined,
    maxEvents: maxEvents.success ? maxEvents.data : undefined,
  };
}

function readHeader(
  responseHeaders: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const value = responseHeaders[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

/**
 * GET /api/v4/runs/:runId/events/:eventId
 *
 * Returns one validated event. The wire format is identical to a single LIST
 * frame so the server can stream the payload back without buffering.
 */
export async function getEventV4(
  runId: string,
  eventId: string,
  remoteRefBehavior: 'resolve' | 'lazy',
  config?: APIConfig,
  /** The run's spec version, when the caller knows it; see `eventsApiVersion`. */
  specVersion?: number
): Promise<Event> {
  const { baseUrl, headers } = await getHttpConfig(config);

  const url =
    `${baseUrl}/${eventsApiVersion(specVersion)}/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}` +
    `?remoteRefBehavior=${remoteRefBehavior}`;
  const response = await fetchV4(
    url,
    { method: 'GET', headers },
    config,
    'getEvent'
  );
  const contentType = response.headers.get('content-type');
  if (!contentType?.startsWith(V4_FRAME_CONTENT_TYPE)) {
    throw new Error(
      `v4 getEvent: expected ${V4_FRAME_CONTENT_TYPE}, got ${contentType ?? '(none)'}`
    );
  }

  // fetch's `Response.body` is a web ReadableStream, which is async-iterable
  // on Node (readableStream async iteration, since v16.5.0), so feed it straight
  // to decodeFrames. The cast is only because TS's lib `ReadableStream` type
  // omits the async iterator. Do NOT round-trip through `node:stream`
  // Readable.toWeb: a dynamic `import('node:stream')` resolves to an empty
  // module namespace in Next.js webpack server bundles and crashes.
  const chunks = response.body as unknown as AsyncIterable<Uint8Array>;

  // GET emits a single frame (no sentinel); decodeFrames returns at EOF
  // after yielding it.
  try {
    for await (const frame of decodeFrames(chunks)) {
      if (frame.meta._error === 1) {
        throw streamErrorFrameToError(frame.meta, 'getEvent');
      }
      if (Object.keys(frame.meta).some((key) => key.startsWith('_'))) {
        throw new Error('v4 getEvent: unexpected control frame');
      }
      return decodeEventFrame(frame);
    }
  } catch (cause) {
    if (cause instanceof IncompleteFrameError && StreamError.is(cause.cause)) {
      throw cause.cause;
    }
    throw cause;
  }
  throw new Error(`v4 getEvent: empty frame stream for ${eventId}`);
}

export interface ListEventsV4Params extends PaginationOptions {
  /**
   * Whether the backend resolves payload bytes into each frame body.
   * `resolve` (default) streams the bytes; `lazy` emits empty-body frames
   * (the ref descriptor stays in the frame meta), for metadata-only
   * listings that would otherwise download and discard every payload;
   * `skip-step-inputs` is `resolve` except that `step_created` /
   * `step_started` frames come without their `input` (replay never reads
   * them).
   */
  remoteRefBehavior?: EventsRemoteRefBehavior;
  /** Stops the read: the request is aborted and the call rejects. */
  signal?: AbortSignal;
  /**
   * The run's spec version, when the caller knows it. Picks the route (see
   * `eventsApiVersion`): a spec 9 run's list is read from v5, which carries
   * the log-load `snapshot`.
   */
  specVersion?: number;
}

export interface ListEventsV4Result {
  events: Event[];
  /** Trailing event-log cursor, or null when the stream contained no events. */
  cursor: string | null;
  /** Explicit "another page of results exists" flag from the sentinel. */
  hasMore: boolean;
  /**
   * The in-band fence's counters the backend read before listing, when it
   * reports them. For a read that resumed a truncated stream, those of the
   * response that reached its sentinel: it listed every slot up to its `seq`
   * above the resume cursor, and the earlier partial response covered the
   * slots below it.
   */
  snapshot?: EventLogSnapshot;
  /**
   * The run's event ceiling from the `x-wf-max-events` response header, when
   * the backend sends a valid one. Older backends do not send it on a list.
   */
  maxEvents?: number;
}

/**
 * Turn a terminal error frame into the error the runtime should act on.
 *
 * `payload-missing` means an event's stored payload is gone, so this run can
 * never replay: it must fail, not retry. That distinction is the whole point
 * of the frame. Without it a permanent failure arrived as a truncated body,
 * which is what a dropped socket looks like too, so the runtime kept
 * redelivering the same doomed replay (one production run re-read a single
 * missing payload 12,932 times in 26 minutes).
 *
 * `CorruptedEventLogError` is the right shape for it: the log references a
 * payload nothing can produce, `isRetryableWorldError` leaves it alone, and
 * `classifyRunError` already maps it to `CORRUPTED_EVENT_LOG`.
 *
 * An unrecognized code keeps the conservative reading — a `WorkflowWorldError`
 * with no retryable code, so it is terminal rather than a redelivery loop, and
 * a future code can be handled explicitly without a client release being
 * required first.
 */
function streamErrorFrameToError(
  meta: Record<string, unknown>,
  opName: string
): Error {
  const parsed = EventStreamErrorSchema.safeParse(meta);
  if (!parsed.success) {
    return new WorkflowWorldError(
      `v4 ${opName}: malformed terminal error frame`,
      { code: 'SCHEMA_VALIDATION', cause: parsed.error }
    );
  }
  const { code, message } = parsed.data;
  const detail = message ?? '(no detail)';
  if (code === PAYLOAD_MISSING_ERROR_CODE) {
    return new CorruptedEventLogError(
      `the event log references a payload that no longer exists in storage: ${detail}`
    );
  }
  return new WorkflowWorldError(
    `v4 ${opName}: stream ended with terminal error "${code}": ${detail}`,
    { code: 'WORLD_CONTRACT_ERROR' }
  );
}

type EventFrameStreamResult =
  | (ListEventsV4Result & { kind: 'complete' })
  | {
      kind: 'partial';
      events: Event[];
      cursor: string;
      hasMore: true;
      error: WorkflowWorldError;
    };

const MAX_PARTIAL_STREAM_RETRIES = 2;

function partialEventFrameStream(
  events: Event[],
  error: WorkflowWorldError
): EventFrameStreamResult {
  const eventId = events.at(-1)?.eventId;
  if (!eventId) throw error;
  return {
    kind: 'partial',
    events,
    cursor: `eid:${eventId}`,
    hasMore: true,
    error,
  };
}

async function consumeEventFrameStream(
  response: Response,
  opName: string,
  replayEventObserver?: (event: Event) => void
): Promise<EventFrameStreamResult> {
  const contentType = response.headers.get('content-type');
  if (!contentType?.startsWith(V4_FRAME_CONTENT_TYPE)) {
    throw new WorkflowWorldError(
      `v4 ${opName}: expected ${V4_FRAME_CONTENT_TYPE}, got ${contentType ?? '(none)'}`,
      { code: 'SCHEMA_VALIDATION' }
    );
  }
  if (!response.body) {
    throw new WorkflowWorldError(`v4 ${opName}: response body is missing`, {
      code: 'TRANSPORT',
    });
  }

  const events: Event[] = [];
  try {
    for await (const frame of decodeFrames(response.body)) {
      if (frame.meta._end === 1) {
        const end = EventStreamEndSchema.parse(frame.meta);
        const snapshot =
          snapshotFromEnd(end.snapshot) ??
          snapshotFromHeaders(response.headers);
        const maxEvents = maxEventsFromHeaders(response.headers);
        return {
          kind: 'complete',
          events,
          cursor: end.next ?? null,
          hasMore: end.hasMore,
          ...(snapshot ? { snapshot } : {}),
          ...(maxEvents !== undefined ? { maxEvents } : {}),
        };
      }
      if (frame.meta._error === 1) {
        throw streamErrorFrameToError(frame.meta, opName);
      }
      if (Object.keys(frame.meta).some((key) => key.startsWith('_'))) {
        throw new Error(`v4 ${opName}: unexpected control frame`);
      }
      const event = decodeEventFrame(frame);
      events.push(event);
      try {
        replayEventObserver?.(event);
      } catch (error) {
        throw new ReplayEventObserverError(error);
      }
    }
  } catch (cause) {
    if (
      cause instanceof ReplayEventObserverError ||
      CorruptedEventLogError.is(cause) ||
      WorkflowWorldError.is(cause)
    ) {
      throw cause;
    }
    if (cause instanceof IncompleteFrameError && StreamError.is(cause.cause)) {
      return partialEventFrameStream(events, cause.cause);
    }
    if (!(cause instanceof IncompleteFrameError)) {
      throw new WorkflowWorldError(`v4 ${opName}: invalid event frame stream`, {
        code: 'SCHEMA_VALIDATION',
        cause,
      });
    }
    return partialEventFrameStream(
      events,
      new WorkflowWorldError(`v4 ${opName}: incomplete event frame stream`, {
        code: 'TRANSPORT',
        cause,
      })
    );
  }

  return partialEventFrameStream(
    events,
    new WorkflowWorldError(
      `v4 ${opName}: frame stream ended without the end-of-stream sentinel ` +
        `(${events.length} events read)`,
      { code: 'TRANSPORT' }
    )
  );
}

/**
 * Finish a replay-log POST without throwing away frames that were already
 * validated. A graceful partial page and a transport-truncated body both
 * continue with the ordinary GET endpoint from the response's last cursor.
 */
async function consumeReplayLogResponse(
  response: Response,
  {
    runId,
    eventsRemoteRefBehavior,
    specVersion,
  }: Pick<
    CreateEventV4InputBase,
    'runId' | 'eventsRemoteRefBehavior' | 'specVersion'
  >,
  config?: APIConfig,
  replayEventObserver?: (event: Event) => void
): Promise<ListEventsV4Result> {
  const page = await consumeEventFrameStream(
    response,
    'createEvent',
    replayEventObserver
  );
  if (!page.hasMore) {
    return {
      events: page.events,
      cursor: page.cursor,
      hasMore: false,
    };
  }
  if (!page.cursor) {
    throw new WorkflowWorldError(
      'v4 createEvent: partial event stream missing cursor',
      { code: 'SCHEMA_VALIDATION' }
    );
  }

  let suffix: ListEventsV4Result;
  try {
    suffix = await getWorkflowRunEventsV4(
      runId,
      {
        cursor: page.cursor,
        // The suffix of a replay log is the same replay log.
        remoteRefBehavior:
          eventsRemoteRefBehavior === 'skip-step-inputs'
            ? 'skip-step-inputs'
            : 'resolve',
        // On the route the write itself took.
        specVersion,
      },
      config,
      replayEventObserver
    );
  } catch (err) {
    // The POST committed and the suffix GET already waited out its own
    // throttle budget. Re-sending the POST would only re-stream the prefix.
    if (ThrottleError.is(err)) throw new AfterCommitError(err);
    throw err;
  }
  return {
    events: [...page.events, ...suffix.events],
    cursor: suffix.cursor ?? page.cursor,
    hasMore: suffix.hasMore,
  };
}

/**
 * Drive a v4 frame-stream list response into an in-memory page. Used by
 * both the by-runId and by-correlationId list endpoints. The wire
 * shape is identical, only the URL differs.
 *
 * `headers` come from the caller's single getHttpConfig resolution (the
 * same call that produced the baseUrl in `url`) so each LIST resolves
 * auth exactly once.
 */
async function consumeListFrameStream(
  url: string,
  headers: Headers,
  config: APIConfig | undefined,
  opName: string,
  replayEventObserver?: (event: Event) => void,
  signal?: AbortSignal
): Promise<EventFrameStreamResult> {
  try {
    const response = await fetchV4(
      url,
      { method: 'GET', headers, signal },
      config,
      opName
    );
    return await consumeEventFrameStream(response, opName, replayEventObserver);
  } catch (error) {
    // A read the caller gave up on ends with the caller's reason, not with
    // whatever the cut-off body decoded to.
    signal?.throwIfAborted();
    throw error;
  }
}

/**
 * Backends (by base URL) found not to accept `remoteRefBehavior=
 * skip-step-inputs`, and when. One that predates it validates the value
 * against `resolve` / `lazy` and answers 400. Its rejection moves this process
 * to `resolve` for that backend, which returns the same events with their step
 * inputs: a replay read costs what it did before, instead of failing.
 *
 * Remembered for {@link SKIP_STEP_INPUTS_REPROBE_MS} only, so a long-lived
 * process that met an old instance during a rolling deploy goes back to the
 * cheaper read once the backend has upgraded.
 *
 * On `globalThis` (see `globalSingleton`) so that every bundled copy of this
 * module learns from one rejection instead of paying it once per copy.
 */
const skipStepInputsSupport = globalSingleton(
  '@workflow/world-vercel//skipStepInputsSupport',
  2,
  () => ({ unsupportedSince: new Map<string, number>() })
);

/** How long a backend's rejection of `skip-step-inputs` is remembered. */
export const SKIP_STEP_INPUTS_REPROBE_MS = 10 * 60_000;

function skipStepInputsKnownUnsupported(baseUrl: string): boolean {
  const since = skipStepInputsSupport.unsupportedSince.get(baseUrl);
  if (since === undefined) return false;
  if (Date.now() - since < SKIP_STEP_INPUTS_REPROBE_MS) return true;
  skipStepInputsSupport.unsupportedSince.delete(baseUrl);
  return false;
}

/** Test hook: forget which backends rejected `skip-step-inputs`. */
export function resetSkipStepInputsSupportForTests(): void {
  skipStepInputsSupport.unsupportedSince.clear();
}

/**
 * The shape of an older backend's rejection of the value: a 400 whose body is
 * `{ error: 'validation-error', details: [{ path: ['remoteRefBehavior'], … }] }`
 * (surfaced as `code`). Other validation failures share the code, which is why
 * a backend is only remembered once the `resolve` retry succeeds.
 */
function mayRejectSkipStepInputs(error: unknown): boolean {
  return (
    error instanceof WorkflowWorldError &&
    error.status === 400 &&
    error.code === 'validation-error'
  );
}

/**
 * Run a list request, degrading `skip-step-inputs` to `resolve` against a
 * backend that does not accept it. The 400 arrives before any frame, so
 * nothing has reached `replayEventObserver` when the request is retried. A
 * 400 that was about something else fails the `resolve` retry the same way,
 * and that error is what the caller sees.
 */
async function consumeListWithSkipFallback(
  baseUrl: string,
  requested: EventsRemoteRefBehavior | undefined,
  buildUrl: (remoteRefBehavior: EventsRemoteRefBehavior | undefined) => string,
  headers: Headers,
  config: APIConfig | undefined,
  opName: string,
  replayEventObserver?: (event: Event) => void,
  signal?: AbortSignal
): Promise<EventFrameStreamResult> {
  if (
    requested === 'skip-step-inputs' &&
    !skipStepInputsKnownUnsupported(baseUrl)
  ) {
    try {
      return await consumeListFrameStream(
        buildUrl(requested),
        headers,
        config,
        opName,
        replayEventObserver,
        signal
      );
    } catch (error) {
      if (!mayRejectSkipStepInputs(error)) throw error;
    }
    const result = await consumeListFrameStream(
      buildUrl('resolve'),
      headers,
      config,
      opName,
      replayEventObserver,
      signal
    );
    skipStepInputsSupport.unsupportedSince.set(baseUrl, Date.now());
    return result;
  }
  return consumeListFrameStream(
    buildUrl(requested === 'skip-step-inputs' ? 'resolve' : requested),
    headers,
    config,
    opName,
    replayEventObserver,
    signal
  );
}

/**
 * Append the shared list params (pagination + ref behavior) to `sp`.
 * Shared by the runId and correlationId list query builders so both send
 * `remoteRefBehavior` identically.
 */
function appendListParams(sp: URLSearchParams, params: ListEventsV4Params) {
  if (params.cursor) sp.set('cursor', params.cursor);
  if (params.limit !== undefined) sp.set('limit', String(params.limit));
  if (params.sortOrder) sp.set('sortOrder', params.sortOrder);
  if (params.remoteRefBehavior) {
    sp.set('remoteRefBehavior', params.remoteRefBehavior);
  }
}

function paginationToQuery(params: ListEventsV4Params): string {
  const sp = new URLSearchParams();
  // The World API uses an omitted limit for a complete event log.
  if (params.limit === undefined) sp.set('returnAll', 'true');
  appendListParams(sp, params);
  return `?${sp.toString()}`;
}

/**
 * GET /api/v4/runs/:runId/events
 *
 * Parses the binary-frame stream into validated events plus the pagination
 * cursor from the sentinel frame.
 *
 * Eagerly drains the stream into memory to match the existing
 * `getWorkflowRunEvents` contract. A truncated full response resumes after its
 * last validated event until the sentinel arrives, for up to two retries. A
 * forward-progress guard prevents retry loops. Explicitly paginated requests
 * retain their one-page contract and surface truncation to the caller.
 */
export async function getWorkflowRunEventsV4(
  runId: string,
  params: ListEventsV4Params = {},
  config?: APIConfig,
  replayEventObserver?: (event: Event) => void
): Promise<ListEventsV4Result> {
  const { baseUrl, headers } = await getHttpConfig(config);
  const events: Event[] = [];
  let cursor = params.cursor ?? null;
  let partialStreamRetries = 0;
  let consumed: EventFrameStreamResult;
  // A full-log read resends a throttled page from the cursor it asked for,
  // keeping the events already read, instead of failing the delivery and
  // reading the log again from the start on redelivery.
  const fullLog = params.limit === undefined;
  const waitOutThrottle = createThrottleWaiter('reading events', 'bounded');

  for (;;) {
    params.signal?.throwIfAborted();
    const pageCursor = cursor ?? undefined;
    try {
      consumed = await consumeListWithSkipFallback(
        baseUrl,
        params.remoteRefBehavior,
        (remoteRefBehavior) =>
          `${baseUrl}/${eventsApiVersion(params.specVersion)}/runs/${encodeURIComponent(runId)}/events` +
          paginationToQuery({
            ...params,
            remoteRefBehavior,
            cursor: pageCursor,
          }),
        headers,
        config,
        'listEvents',
        replayEventObserver,
        params.signal
      );
    } catch (err) {
      if (!fullLog || !ThrottleError.is(err)) throw err;
      await waitOutThrottle(err, params.signal);
      continue;
    }
    const cursorAdvanced = !!consumed.cursor && consumed.cursor !== cursor;
    if (consumed.kind === 'partial') {
      if (
        params.limit !== undefined ||
        !cursorAdvanced ||
        partialStreamRetries === MAX_PARTIAL_STREAM_RETRIES
      ) {
        throw consumed.error;
      }
      partialStreamRetries++;
      cursor = consumed.cursor;
    } else if (
      !cursorAdvanced &&
      (consumed.events.length > 0 || consumed.hasMore)
    ) {
      throw new WorkflowWorldError(
        'v4 listEvents: response did not advance cursor',
        { code: 'SCHEMA_VALIDATION' }
      );
    }
    for (const event of consumed.events) {
      events.push(event);
    }
    if (consumed.kind !== 'partial') break;
  }

  return {
    events,
    cursor: consumed.cursor || (partialStreamRetries > 0 ? cursor : null),
    hasMore: consumed.hasMore,
    // Only a complete response reaches its sentinel, and the loop ends on
    // the first one, so this is the first snapshot the read saw.
    ...(consumed.kind === 'complete' && consumed.snapshot
      ? { snapshot: consumed.snapshot }
      : {}),
    ...(consumed.kind === 'complete' && consumed.maxEvents !== undefined
      ? { maxEvents: consumed.maxEvents }
      : {}),
  };
}

/**
 * GET /api/v4/events?correlationId=...&runId=...
 *
 * Same frame stream as getWorkflowRunEventsV4 but selected by correlation id
 * instead of run id alone. Used by the storage adapter's
 * `events.listByCorrelationId` path. The v3 client used
 * `/v2/events?correlationId=...` for the equivalent query.
 *
 * `runId` scopes the lookup. A correlation id names a step, hook or wait
 * within *its* run, so the same one can appear in many runs; sending the run
 * is what lets the backend answer for one. A backend that predates the
 * parameter ignores it and answers across runs, so the caller still filters
 * the page by run id.
 */
export async function getEventsByCorrelationIdV4(
  correlationId: string,
  runId: string,
  params: ListEventsV4Params = {},
  config?: APIConfig
): Promise<ListEventsV4Result> {
  const { baseUrl, headers } = await getHttpConfig(config);
  const consumed = await consumeListWithSkipFallback(
    baseUrl,
    params.remoteRefBehavior,
    (remoteRefBehavior) => {
      const sp = new URLSearchParams();
      sp.set('correlationId', correlationId);
      sp.set('runId', runId);
      appendListParams(sp, { ...params, remoteRefBehavior });
      return `${baseUrl}/v4/events?${sp.toString()}`;
    },
    headers,
    config,
    'listEventsByCorrelationId'
  );
  if (consumed.kind === 'partial') throw consumed.error;
  return {
    events: consumed.events,
    cursor: consumed.cursor,
    hasMore: consumed.hasMore,
  };
}
