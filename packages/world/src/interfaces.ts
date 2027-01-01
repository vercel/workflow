import type { Analytics } from './analytics.js';
import type {
  AttributeChange,
  ExperimentalSetAttributesResult,
} from './attributes.js';
import type {
  BatchEventRequest,
  CreateEventBatchParams,
  CreateEventParams,
  CreateEventRequest,
  Event,
  EventBatchResult,
  EventListResponse,
  EventResult,
  EventsSubscribeOptions,
  GetEventParams,
  ListEventsByCorrelationIdParams,
  ListEventsParams,
  RunCreatedEventRequest,
} from './events.js';
import type { GetHookParams, Hook, ListHooksParams } from './hooks.js';
import type { WorldLocks } from './lock-ticks.js';
import type { Queue } from './queue.js';
import type {
  BulkCancelWorkflowRunsRequest,
  BulkCancelWorkflowRunsResult,
  DeleteRunsDataRequest,
  DeleteRunsDataResult,
  GetWorkflowRunParams,
  ListWorkflowRunsParams,
  WaitForTerminalRunStatusParams,
  WorkflowRun,
  WorkflowRunWithoutData,
} from './runs.js';
import type {
  GetChunksOptions,
  PaginatedResponse,
  StreamChunksResponse,
  StreamInfoResponse,
} from './shared.js';
import type { SnapshotMetadata } from './snapshots.js';
import type {
  GetStepParams,
  ListWorkflowRunStepsParams,
  Step,
  StepWithoutData,
} from './steps.js';
import type { RunUsage } from './usage.js';

export interface StreamWriteSession {
  /**
   * Write one ordered group from this in-memory writer lifetime.
   * `chunkSeq` is writer-local and identifies the first chunk in `chunks`.
   */
  write(chunkSeq: number, chunks: (string | Uint8Array)[]): Promise<void>;

  /** Close this writer lifetime after all prior writes are durable. */
  close(): Promise<void>;

  /**
   * Release an idle transport after accepted writes are durable, without
   * closing the stream or invalidating this writer. Later writes and close
   * must remain usable (for example, over stateless HTTP).
   */
  release?(): Promise<void> | void;

  /** Release transport resources without semantically closing the stream. */
  dispose?(): Promise<void> | void;
}

export interface CreateStreamWriteSessionOptions {
  /** Stable observational id for this in-memory writer lifetime. */
  writerId: `wrtr_${string}`;
}

export interface Streamer {
  /**
   * Number of milliseconds a stream waits for additional chunks to arrive
   * before flushing to the underlying transport.
   *
   * Default `0`: the first chunk dispatches immediately, and chunks
   * arriving while a request is in flight coalesce into the next group.
   * Setting this to > 0 trades first-chunk latency for fewer requests.
   *
   * The `WORKFLOW_STREAM_FLUSH_INTERVAL_MS` environment variable, when
   * set, overrides this option.
   *
   * Not supported by all worlds.
   */
  streamFlushIntervalMs?: number;

  streams: {
    /**
     * Optionally create a stateful writer session. Core creates at most one
     * session per in-memory WritableStream and otherwise uses the stateless
     * write/writeMulti/close methods below unchanged.
     */
    createWriteSession?(
      runId: string,
      name: string,
      options: CreateStreamWriteSessionOptions
    ): StreamWriteSession;

    write(
      runId: string,
      name: string,
      chunk: string | Uint8Array
    ): Promise<void>;

    /**
     * Write multiple chunks to a stream in a single operation.
     * This is an optional optimization for world implementations that can
     * batch multiple writes efficiently (e.g., single HTTP request for world-vercel).
     *
     * If not implemented, the caller should fall back to sequential write() calls.
     *
     * @param runId - The run ID
     * @param name - The stream name
     * @param chunks - Array of chunks to write, in order
     */
    writeMulti?(
      runId: string,
      name: string,
      chunks: (string | Uint8Array)[]
    ): Promise<void>;

    /**
     * End the stream. Idempotent. Adds no chunk: an end-of-stream marker is
     * never delivered as data or counted by `getInfo`. A write after close is
     * rejected or ignored, never delivered or counted.
     */
    close(runId: string, name: string): Promise<void>;

    /**
     * Read from a stream starting at the given chunk index.
     * Positive values skip that many chunks from the start (0-based).
     * Negative values start that many chunks before the current end
     * (e.g. -3 on a 10-chunk stream starts at chunk 7), resolved once when
     * the read starts. Clamped to 0. The stream ends once the stream is
     * closed and every chunk from the start index has been delivered,
     * including at once when the start index is at or past the end of a
     * closed stream.
     */
    get(
      runId: string,
      name: string,
      startIndex?: number
    ): Promise<ReadableStream<Uint8Array>>;

    list(runId: string): Promise<string[]>;

    /**
     * Fetch stream chunks with cursor-based pagination.
     *
     * Unlike `get` (which returns a live `ReadableStream` that waits
     * for new chunks in real-time), `getChunks` returns a snapshot of currently
     * available chunks in a standard paginated response.
     *
     * @param runId - The workflow run ID that owns the stream
     * @param name - The stream name/ID
     * @param options - Pagination options (limit defaults to 100, max 1000)
     * @returns Paginated chunks with a `done` flag indicating stream completion
     */
    getChunks(
      runId: string,
      name: string,
      options?: GetChunksOptions
    ): Promise<StreamChunksResponse>;

    /**
     * Retrieve lightweight metadata about a stream.
     *
     * Returns the tail index (index of the last data chunk, 0-based, or `-1`
     * when there is none; the end-of-stream marker never counts) and whether
     * the stream is closed. The runtime's reconnecting reader treats a read
     * as complete only when `done && startIndex + chunksDelivered > tailIndex`.
     * `test-support/streams-conformance.js` checks this contract.
     *
     * @param runId - The workflow run ID that owns the stream
     * @param name - The stream name/ID
     */
    getInfo(runId: string, name: string): Promise<StreamInfoResponse>;
  };
}

/**
 * Storage interface for workflow data.
 *
 * Workflow storage models an append-only event log, so all state changes are handled through `events.create()`.
 * Run/Step/Hook entities provide materialized views into the current state, but entities can't be modified directly.
 *
 * User-originated state changes are also handled via events:
 * - run_cancelled event for run cancellation
 * - hook_disposed event for explicit hook disposal (optional)
 *
 * When a workflow reaches a terminal state, its Hooks can no longer be resumed.
 * Worlds normally remove them and release their tokens. A Hook with minimum
 * retention remains readable and keeps its token unavailable until its retention
 * ends. A hook_disposed event always removes the Hook and releases its token.
 */
export interface Storage {
  runs: {
    get(
      id: string,
      params: GetWorkflowRunParams & { resolveData: 'none' }
    ): Promise<WorkflowRunWithoutData>;
    get(
      id: string,
      params?: GetWorkflowRunParams & { resolveData?: 'all' }
    ): Promise<WorkflowRun>;
    get(
      id: string,
      params?: GetWorkflowRunParams
    ): Promise<WorkflowRun | WorkflowRunWithoutData>;

    /**
     * Long poll for a run to reach a terminal status (`completed`, `failed`,
     * or `cancelled`), returning the same entity `get` returns.
     *
     * This is how a caller awaiting a run's outcome (`await run.returnValue`)
     * avoids paying interval-poll quantization for it: instead of asking
     * "is it done yet?" every second, it asks once and the World answers the
     * moment the run finishes.
     *
     * The contract:
     *
     * - **Resolve as soon as the run is terminal**, with the run entity in
     *   the shape `params.resolveData` asks for.
     * - **Resolve no later than roughly `params.timeoutMs`** with the latest
     *   snapshot, whatever its status. A timeout is a normal return, never an
     *   error: a run that is still running is a legitimate answer.
     * - **`timeoutMs` is an upper bound, not a lower one.** An
     *   implementation MAY resolve earlier with a non-terminal snapshot. For
     *   example, `@workflow/world-vercel` does when the backend it is talking
     *   to has no long-poll route and it degrades to a plain read. Callers
     *   must therefore pace their own retries rather than assume one call per
     *   `timeoutMs` (the runtime's `Run#pollReturnValue` keeps consecutive
     *   non-terminal observations at least one poll interval apart).
     * - **Fail exactly like `get`.** A missing run throws
     *   `WorkflowRunNotFoundError`; transport failures surface as they would
     *   on any other read.
     *
     * OPTIONAL. Omit it entirely when the World has no way to wait (a
     * deterministic simulator, a store with no change notification) and the
     * runtime keeps interval-polling `get` on
     * `WORKFLOW_RETURN_VALUE_POLL_INTERVAL_MS`. There is nothing to declare
     * beyond the method's presence, and no behavior degrades when it is
     * absent: the fast path is strictly additive.
     *
     * Implementations are free to satisfy this however their backend allows,
     * such as a server-side long poll (`world-vercel` holds
     * `GET /v2/runs/:runId/status` open), a change notification
     * (`world-postgres` uses `LISTEN`/`NOTIFY`, `world-local` an in-process
     * emitter), or a tight internal poll, as long as a lost or missing
     * notification degrades to returning a snapshot rather than hanging past
     * the budget.
     */
    waitForTerminalStatus?: {
      (
        id: string,
        params: WaitForTerminalRunStatusParams & { resolveData: 'none' }
      ): Promise<WorkflowRunWithoutData>;
      (
        id: string,
        params?: WaitForTerminalRunStatusParams & { resolveData?: 'all' }
      ): Promise<WorkflowRun>;
      (
        id: string,
        params?: WaitForTerminalRunStatusParams
      ): Promise<WorkflowRun | WorkflowRunWithoutData>;
    };

    /**
     * Retrieves several runs as one snapshot. The result preserves the input
     * order and contains `null` for run IDs that do not exist.
     */
    getMany?: {
      (
        ids: readonly string[],
        params: GetWorkflowRunParams & { resolveData: 'none' }
      ): Promise<(WorkflowRunWithoutData | null)[]>;
      (
        ids: readonly string[],
        params?: GetWorkflowRunParams & { resolveData?: 'all' }
      ): Promise<(WorkflowRun | null)[]>;
      (
        ids: readonly string[],
        params?: GetWorkflowRunParams
      ): Promise<(WorkflowRun | WorkflowRunWithoutData | null)[]>;
    };

    /**
     * Lists canonical workflow storage records.
     *
     * @remarks Observability and inspection usage of this method is
     * deprecated. Use `world.analytics?.runs.list()` for plan-aware
     * observability queries. This storage API remains available for
     * operational and payload-bearing callers.
     */
    list(
      params: ListWorkflowRunsParams & { resolveData: 'none' }
    ): Promise<PaginatedResponse<WorkflowRunWithoutData>>;
    list(
      params?: ListWorkflowRunsParams & { resolveData?: 'all' }
    ): Promise<PaginatedResponse<WorkflowRun>>;
    list(
      params?: ListWorkflowRunsParams
    ): Promise<PaginatedResponse<WorkflowRun | WorkflowRunWithoutData>>;

    /**
     * Apply a batch of attribute changes to a run. Merge semantics:
     * - `value: string` upserts the key
     * - `value: null` removes the key
     * - keys not listed in `changes` are untouched
     *
     * Returns the post-merge attribute snapshot on the run.
     *
     * Pass `options.allowReservedAttributes: true` to permit keys
     * starting with the reserved `$` prefix. Default behavior rejects
     * those keys so user code can't accidentally collide with
     * framework / tooling namespaces; framework callers that own a
     * sub-namespace flip this on.
     *
     * OPTIONAL. World implementations may omit this method; the SDK
     * helper (`setAttributes` in `@workflow/core`) feature-detects its
     * absence and no-ops with a one-time warning so third-party /
     * community worlds keep working without adopting the experimental
     * API.
     *
     * EXPERIMENTAL: this method exists as a stopgap until the
     * `attr_set` event type lands in a future spec version. When that
     * happens, `setAttributes` will dispatch through `events.create`
     * instead, and this method is expected to be removed. See the
     * `attributes-mvp` changelog entry for the migration shape.
     */
    experimentalSetAttributes?(
      runId: string,
      changes: AttributeChange[],
      options?: { allowReservedAttributes?: boolean }
    ): Promise<ExperimentalSetAttributesResult>;

    /**
     * Cancel many runs in a single operation, returning a per-run outcome
     * for each requested ID (order preserved) plus an aggregate summary.
     *
     * OPTIONAL. The SDK helper `cancelRuns` in `@workflow/core` falls back to
     * bounded-concurrency single-run cancellation when unavailable.
     */
    cancelMany?(
      request: BulkCancelWorkflowRunsRequest
    ): Promise<BulkCancelWorkflowRunsResult>;

    /**
     * Delete the stored data of many finished runs in a single operation,
     * including their inputs, outputs and errors, their steps' and events'
     * payloads, their hook payloads, and their stream contents. Metadata is
     * not deleted: the run, step, event and hook records stay listed with
     * their IDs, names, statuses, timestamps and the run's attributes, and
     * streams keep their names; only the payloads read back as expired.
     *
     * Only finished runs have their data deleted. A run that has not
     * finished is answered `skipped` and left untouched; the World must
     * never cancel it. Returns a per-run outcome for each requested ID
     * (order preserved) plus an aggregate summary. See
     * `DeleteRunDataResult` for the outcomes.
     *
     * OPTIONAL. There is no fallback: the SDK helper `deleteRuns` in
     * `@workflow/core` throws when the configured World does not implement
     * it.
     */
    deleteDataMany?(
      request: DeleteRunsDataRequest
    ): Promise<DeleteRunsDataResult>;
  };

  steps: {
    get(
      runId: string,
      stepId: string,
      params: GetStepParams & { resolveData: 'none' }
    ): Promise<StepWithoutData>;
    get(
      runId: string,
      stepId: string,
      params?: GetStepParams & { resolveData?: 'all' }
    ): Promise<Step>;
    get(
      runId: string,
      stepId: string,
      params?: GetStepParams
    ): Promise<Step | StepWithoutData>;

    list(
      params: ListWorkflowRunStepsParams & { resolveData: 'none' }
    ): Promise<PaginatedResponse<StepWithoutData>>;
    list(
      params: ListWorkflowRunStepsParams & { resolveData?: 'all' }
    ): Promise<PaginatedResponse<Step>>;
    list(
      params: ListWorkflowRunStepsParams
    ): Promise<PaginatedResponse<Step | StepWithoutData>>;
  };

  /**
   * The event log, and the one part of this interface with a requirement the
   * types cannot express: **the World allocates every event id, and every id
   * is a slot**: `evnt_` followed by the event's dense, 1-based position in
   * its run's log, zero-padded to 26 characters. Use `slotToEventId()` to
   * format one.
   *
   * Not a capability to opt into. The runtime reads a position out of every id
   * it loads (`requireEventSlot`) and fails the run if it cannot, so a World
   * whose ids are not positions cannot replay anything at all. Two properties
   * are what the runtime actually relies on:
   *
   * - **Density.** A run's slots are contiguous from 1, so the number of
   *   events a reader holds *is* the position of the last one. That is what
   *   makes {@link CreateEventParams.eventCount} a complete statement of the
   *   writer's snapshot in a single integer, and what lets a reader tell a
   *   complete log from a truncated one by its length.
   * - **Bump and report.** A create never fails because its requested slot is
   *   taken. The World advances to the next free slot, commits there, and
   *   returns the events occupying the slots it skipped over on the success
   *   response (see {@link EventResult.events}). The writer learns its
   *   snapshot was stale without the write being rejected, which is why no
   *   World needs a precondition guard.
   *
   * Allocating at the commit is what makes a reader's log a *prefix* of the
   * run's log rather than a prefix with a hole in it. A World that hands a
   * position out earlier, and can therefore let an event land behind one a
   * reader has already passed, breaks the property every replay depends on.
   *
   * **Single-orchestrator runs (spec >= 9).** One orchestrator invocation
   * makes every decision for a run, and the runtime keeps every invariant of
   * the step and wait lifecycles itself:
   *
   * - Step and wait events (`step_created`, `step_started`, `step_retrying`,
   *   `step_completed`, `step_failed`, `wait_created`, `wait_completed`) are
   *   appends. A World MAY keep step and wait entities and MAY refuse writes
   *   that do not fit them (409, 404, 425), but the runtime never relies on a
   *   refusal for them: it decides from the log alone, so a World that
   *   accepts every such append is fully correct. Refusing a step or wait
   *   write on a terminal run (`step_created`, `step_started`,
   *   `step_retrying`, `wait_created`) is still expected; `step_completed`,
   *   `step_failed` and `wait_completed` must stay accepted after the run
   *   ended.
   * - Each write says whether the orchestrator made it
   *   ({@link CreateEventParams.inBand}). The **in-band fence** is required
   *   for these runs: `list` returns a `snapshot`, and a stale in-band write
   *   is refused with `InBandSupersededError` before anything is written,
   *   which keeps the run to one writer even when two orchestrator
   *   invocations overlap. The queue delivering a run's orchestrator
   *   messages one at a time (`WorldCapabilities.maxConcurrency`) makes such
   *   an overlap rare; the fence is what makes it safe. A World declares the
   *   fence with `WorldCapabilities.inBandFence`; the runtime refuses to
   *   create or drive a spec 9 run on a World that does not, and such a
   *   World creates spec 8 runs (see `mintedSpecVersion`).
   * - An in-band write's `createdAt` is the `occurredAt` it was sent with
   *   ({@link CreateEventParams.occurredAt}), on creates and on batch items
   *   alike. The runtime's run-ahead hands an inline step's outcome to the
   *   workflow before the write commits, and the workflow clock
   *   (`Date.now()`) moves to that event's `createdAt`; replay reads the
   *   stored one, so the two must be the same. The runtime checks every
   *   speculative write's stored time, and on a mismatch stops the delivery
   *   before anything else is written and turns run-ahead off for the World
   *   for the rest of the process.
   * - A `createBatch` on such a run is not atomic: an event of the batch may
   *   commit while another fails, and the runtime treats per-item results
   *   independently. It is ordered per entity: once the World refuses an
   *   item, it refuses every later item of the batch with the same
   *   `correlationId` too, so a step's outcome never commits behind its
   *   refused creation. The runtime relies on this to let one batch carry
   *   several writes for one step. A World without `createBatch` meets it
   *   trivially. A World that also orders an in-band batch at outcomes
   *   declares `WorldCapabilities.batchOutcomeBarrier`; the runtime sends
   *   writes of different steps that depend on each other in one batch only
   *   to a World that does.
   */
  events: {
    /**
     * Create a run_created event to start a new workflow run.
     * The runId may be provided by the client or left as null for the server to generate.
     *
     * A World declaring `capabilities.atomicStartHook` admits a
     * `run_created` (or resilient `run_started`) carrying
     * `eventData.startHook` under the contract in `start-hook.ts`: one
     * immutable decision per candidate `runId`, `HookConflictError` with
     * `conflictingRunId` for a refused candidate, `run.startHook` echoed for
     * an accepted one, and `WorkflowWorldError` with code
     * `START_HOOK_ADMISSION_REJECTED` for a request it will never admit.
     *
     * @param runId - Client-generated runId, or null for server-generated
     * @param data - The run_created event data
     * @param params - Optional parameters for event creation
     * @returns Promise resolving to the created event and run entity
     */
    create<T extends RunCreatedEventRequest>(
      runId: string | null,
      data: T,
      params?: CreateEventParams
    ): Promise<EventResult<T['eventType']>>;

    /**
     * Create an event for an existing workflow run and atomically update the entity.
     * Returns both the event and the affected entity (run/step/hook).
     *
     * @param runId - The workflow run ID (required for all events except run_created)
     * @param data - The event to create
     * @param params - Optional parameters for event creation
     * @returns Promise resolving to the created event and affected entity
     */
    create<T extends CreateEventRequest>(
      runId: string,
      data: T,
      params?: CreateEventParams
    ): Promise<EventResult<T['eventType']>>;

    /**
     * OPTIONAL batch write: append an ordered list of events to the run's
     * log in one durable, atomic-per-attempt write, with a per-event outcome
     * for each (see {@link BatchEventItemResult}). The events land in request
     * order at consecutive slots. A concurrent writer may push the whole
     * batch to slots above the caller's view of the log; no skipped-event
     * report accompanies the result, so a position-tracking caller compares
     * the committed slots against its expectation and reloads the log to
     * observe what landed in between. Its local view stays a strict PREFIX
     * of the log (never a hole), so replaying it stays correct and the
     * next reload self-corrects.
     *
     * Presence of the method IS the capability declaration: the core runtime
     * batches only when the World implements it (and the run's spec version
     * supports slot identity); absent, every write takes the single-event
     * `create` path unchanged. A World must implement it with real
     * atomicity per attempt (a lost race must leave nothing behind) or not
     * implement it at all.
     *
     * Size limits are the caller's problem: Worlds enforce their own caps
     * (world-vercel enforces an event-count cap and a byte budget over frame
     * meta plus inline-bound payloads) and reject an oversized batch with a
     * request-level error. The core fold sizes its chunks accordingly.
     *
     * Not expressible in a batch (Worlds reject the whole batch with a
     * request-level error): `run_created`, `run_started`, `run_cancelled`,
     * `hook_created`, `hook_disposed`, `attr_set`, and more events targeting
     * one entity than a single write can express (the one legal combination
     * is `step_created` followed by `step_started` for the same step, which
     * creates the step born-running: the step's input MUST ride the
     * `step_created`; a `step_started` carrying a payload rejects the whole
     * batch). Events outside this list keep their own ordering requirements:
     * a caller mixing a batch with single writes (hook or attribute events)
     * owns those barriers itself: the core runtime never batches a
     * suspension that carries attribute writes, and writes a suspension's
     * hook events through the single path concurrently with its batch.
     *
     * The design is described in
     * `packages/core/src/runtime/spec8/batched-event-writes.md` in the Workflow
     * SDK repository.
     */
    createBatch?(
      runId: string,
      events: BatchEventRequest[],
      params?: CreateEventBatchParams
    ): Promise<EventBatchResult>;

    get(
      runId: string,
      eventId: string,
      params?: GetEventParams
    ): Promise<Event>;

    list(params: ListEventsParams): Promise<EventListResponse>;
    listByCorrelationId(
      params: ListEventsByCorrelationIdParams
    ): Promise<PaginatedResponse<Event>>;

    /**
     * OPTIONAL live feed of a run's log. The runtime calls it while an
     * orchestrator invocation is alive and blocked (for example while it runs
     * a long inline step, or waits on a background step or a hook), so events
     * other writers commit reach the running workflow without a queue hop.
     *
     * Contract:
     *
     * - Calls `onEvent` for each event of `runId` whose slot is above
     *   `afterSlot`, in slot order, each slot at most once per subscription,
     *   with no gaps while the subscription is healthy. Events carry the same
     *   shape and data resolution as `list` with `resolveData: 'all'`.
     * - Best effort. A World may stop delivering at any time (a dropped
     *   connection, a shutdown), and should call `options.onError` when it
     *   does. It need not replay what it missed: the runtime also polls the
     *   log tail, and accepts a pushed event only when it is the next slot
     *   it expects, so a late, duplicated or out-of-order event is dropped
     *   rather than misapplied. Correctness never depends on this method.
     * - Returns an unsubscribe function. Calling it stops delivery promptly
     *   and is idempotent. `onEvent` must not be called after it returns.
     * - Must not throw synchronously for a transport failure; report it
     *   through `options.onError` instead.
     *
     * A World that omits it is fully supported: the runtime then polls the
     * log tail at `WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS`. While a
     * subscription is live, the poll runs at the slower
     * `WORKFLOW_ORCHESTRATOR_FEED_POLL_INTERVAL_MS`, so a World that offers
     * it must report a closed or ended subscription through `onError`.
     */
    subscribe?(
      runId: string,
      afterSlot: number,
      onEvent: (event: Event) => void,
      options?: EventsSubscribeOptions
    ): () => void;
  };

  hooks: {
    /**
     * Returns a Hook by ID. A Hook kept by minimum retention remains readable
     * after its run ends, but cannot be resumed.
     */
    get(hookId: string, params?: GetHookParams): Promise<Hook>;
    /**
     * Returns the Hook that owns a token, including a Hook kept by minimum
     * retention after its run ends.
     */
    getByToken(token: string, params?: GetHookParams): Promise<Hook>;
    /**
     * Lists Hooks, including Hooks kept by minimum retention after their runs
     * end.
     */
    list(params: ListHooksParams): Promise<PaginatedResponse<Hook>>;
  };

  /**
   * VM snapshot storage for the QuickJS engine's VM-memory snapshotting.
   *
   * @experimental The shape of this interface and of `SnapshotMetadata`
   * may change without a major version bump. It is OPTIONAL and World
   * implementations do not need to provide it: a World that omits it
   * simply runs every invocation with full event replay, which is always
   * correct (snapshots are an optimization, never a correctness
   * requirement). Consumers must feature-detect
   * (`world.experimental_snapshots?.…`).
   *
   * Snapshots capture the state of the QuickJS WASM VM at a suspension
   * point, allowing workflow execution to resume from the exact point of
   * suspension instead of replaying the full event log.
   *
   * The metadata (including eventsCursor) is stored alongside the snapshot
   * data so that on restore, only events created after the snapshot need
   * to be fetched. Implementations MUST round-trip the metadata object
   * losslessly and atomically with the bytes it describes — a snapshot
   * paired with another suspension's metadata replays from the wrong log
   * position and silently diverges. The `encodeSnapshotEnvelope` /
   * `decodeSnapshotEnvelope` helpers pack both into one self-describing
   * blob so a plain blob store satisfies this with a single atomic
   * write; worlds with transactional metadata storage may store the
   * fields natively instead.
   */
  experimental_snapshots?: {
    /**
     * Save a VM snapshot for a workflow run.
     * Each save overwrites the previous snapshot for this run.
     *
     * @param runId - The workflow run ID
     * @param data - The serialized snapshot bytes (from QuickJS.serializeSnapshot())
     * @param metadata - Snapshot metadata including the events cursor
     */
    save(
      runId: string,
      data: Uint8Array,
      metadata: SnapshotMetadata
    ): Promise<void>;

    /**
     * Load the most recent VM snapshot for a workflow run.
     * Returns null if no snapshot exists (first invocation).
     *
     * @param runId - The workflow run ID
     * @returns The snapshot data and metadata, or null if not found
     */
    load(
      runId: string
    ): Promise<{ data: Uint8Array; metadata: SnapshotMetadata } | null>;

    /**
     * Delete the snapshot for a workflow run.
     * Called when the workflow reaches a terminal state (completed,
     * failed, cancelled). MUST be idempotent: terminal-state cleanup is
     * exactly the path most likely to retry or run for a run that never
     * snapshotted, so deleting a nonexistent snapshot resolves
     * successfully.
     *
     * @param runId - The workflow run ID
     */
    delete(runId: string): Promise<void>;
  };

  /**
   * Per-run usage, under its old name.
   *
   * @deprecated Use `world.analytics.usage.getRun()`. The Vercel and Local
   * Worlds keep this as an alias that calls it, and the CLI and the web UI
   * still read it from a World that has no `analytics.usage`, such as a
   * custom World written against the earlier interface. It will be removed
   * in a future release.
   */
  experimental_usage?: {
    /** @deprecated Use `world.analytics.usage.getRun()`. */
    getRun(runId: string): Promise<RunUsage>;
  };
}

/**
 * Feature capabilities a World implementation declares so the core runtime
 * can enable behavior that depends on the backend, instead of inferring
 * support from environment variables alone. Every capability defaults to
 * "unsupported" when absent: runtime fast paths that rely on one must fail
 * closed (keep their conservative behavior) unless the World explicitly
 * declares it.
 *
 * {@link inBandFence} is required for spec 9 runs: the runtime refuses to
 * create or drive one on a World that does not declare it. A World that
 * declares it creates spec 9 runs by default, or spec 10 runs if it also
 * declares {@link rateLimits} (`WORKFLOW_SPEC_VERSION=8` opts out); a World
 * without it creates spec 8 runs.
 */
export interface WorldCapabilities {
  /**
   * Enables invoke() and request/response processing through createQueueHandler.
   * Requires at most one active workflow runner per runId across all worker
   * processes. Different runs may execute concurrently.
   *
   * The active runner must process inputs while it awaits step work. A replacement
   * runner may take over after the previous runner stops, so process identity can
   * change over the run's lifetime.
   */
  invoke?: boolean;

  /**
   * Supports `minRetention` for Hooks. Missing or inactive means
   * the runtime rejects retained Hooks before registration.
   */
  hookRetention?: {
    active: boolean;
  };

  /**
   * Admits `start({ hook })`: `events.create` creates the start Hook
   * `startHookId(runId)` for `eventData.startHook.token` atomically with
   * creating the run on `run_created` and on a resilient `run_started`
   * (resumable at once, even while the run is pending), makes one immutable
   * accept-or-reject decision per candidate `runId`, and refuses a duplicate
   * with `HookConflictError` naming the owner. The full contract is in
   * `start-hook.ts`; `test-support/atomic-start-hook-conformance.ts` checks
   * it. Missing or inactive means `start({ hook })` fails before it publishes
   * anything. A start that also sets a retention requires `hookRetention`.
   *
   * Like every capability, this describes the complete World: a World whose
   * backend may not implement admission (for example an adapter that talks to
   * a remote service) must not declare it until the backend does, because a
   * backend that drops `startHook` would admit duplicates silently.
   */
  atomicStartHook?: {
    active: boolean;
  };

  /**
   * The World's queue delivers a single-orchestrator run's orchestrator
   * messages one at a time (see `singleOrchestratorRunIdOf`): on Vercel
   * Queues, a concurrency key per run; an in-process per-run gate or a
   * per-run job queue elsewhere. Worlds whose queue cannot serialize a run's orchestrator
   * deliveries must leave this unset.
   *
   * Declares queue *support*, not deployed configuration. The runtime takes
   * no fast path from it: one orchestrator at a time is a frequency
   * mechanism, and the in-band fence ({@link inBandFence}) is what makes an
   * overlap safe.
   */
  maxConcurrency?: boolean;

  /**
   * **Experimental.** The World's queue can hold a message for its sender
   * (`QueueOptions.experimental_hold`): `queue()` may come back with
   * `experimental_hold.status: 'held'`, a claim the sender runs itself in
   * the request that sent it, with the queue as the crash backstop.
   * Declares *support*: a given send can still come back `not_held` (the
   * queue service has send-and-hold off, local development), and is then
   * delivered as usual.
   * A caller that runs work in process behind a delayed backstop message
   * where this is unset can send undelayed with a hold where it is set.
   *
   * @experimental
   */
  experimental_queueHold?: boolean;

  /**
   * The World's queue supports `QueueOptions.routing = 'follow'` (delivering
   * messages to whichever deployment is currently active for the environment
   * or preview branch rather than pinning to the sender's deployment).
   *
   * Declares adapter *support*, not deployed backend configuration: on
   * `@workflow/world-vercel`, Vercel Queues follow routing is early-access and
   * must be enabled on the project for `routing: 'follow'` sends to be
   * accepted by the queue service.
   */
  queueFollowRouting?: boolean;

  /**
   * The World implements the in-band writer fence on single-orchestrator runs
   * (spec >= 9). **Required for spec 9 runs**: `@workflow/core` refuses to
   * create one in `start()`, or to begin a spec 9 orchestrator delivery, on
   * a World that does not declare it, before it writes anything. A World
   * that declares this passes `{ inBandFence: true }` to `mintedSpecVersion`,
   * which then creates spec 9 runs by default, or spec 10 runs with
   * {@link rateLimits} too (`WORKFLOW_SPEC_VERSION=8` keeps them on spec 8).
   * A World without it creates spec 8 runs, which need no fence.
   *
   * Declaring it commits the World to all of:
   *
   * - **A per-run in-band count.** Next to the position counter its sequencer
   *   allocates from (`seq`), the World counts the positions allocated to
   *   in-band writes (`seqInBand`, see {@link CreateEventParams.inBand}). A
   *   new run's `run_created` counts as in-band and is never fenced itself,
   *   so a fresh run holds `seq = 1, seqInBand = IN_BAND_SEQ_AT_RUN_CREATION`.
   * - **A list snapshot.** `events.list` on a slot-numbered run returns
   *   `snapshot: { seq, seqInBand }` ({@link EventListResponse.snapshot}),
   *   read before the listing. A full load from the first page covers every
   *   position up to that `seq`, each one committed or sealed. Required on
   *   every page of a single-orchestrator run (spec >= 9). On earlier runs a
   *   World may list none (world-vercel lists one only where its backend
   *   reports it); its refusals then carry both counters, read together
   *   (`InBandSupersededError.seq` and `.seqInBand`).
   * - **Fenced in-band creates.** A create or batch with `inBand: true`
   *   carries {@link CreateEventParams.expectedSeqInBand}. The World checks it
   *   against `seqInBand` and advances both counters by the positions it
   *   allocates in one atomic step. On a mismatch it throws
   *   `InBandSupersededError` (HTTP 412, `in-band-superseded`) and writes and
   *   allocates nothing. An in-band write without an expected count is a 400.
   * - **Unfenced out-of-band creates.** Writes with `inBand: false` (or
   *   absent) move `seq` and never `seqInBand`, and are never refused by the
   *   fence.
   *
   * `@workflow/world`'s `test-support/in-band-fence-conformance.ts` checks
   * each of these against a World's `events` storage. "Implementing spec 9 in
   * a World" in `packages/core/src/runtime/spec9/README.md` (in the Workflow SDK
   * repository) is the full guide.
   */
  inBandFence?: boolean;

  /**
   * The World stores `consumedThrough` of an in-band write
   * (`CreateEventParams.consumedThrough`, and per item of a batch) on the
   * event and returns it unchanged on every path that returns the event: the
   * write's answer, its skipped-slot report, a list page, and
   * `events.subscribe`. It requires {@link inBandFence}.
   *
   * With it a run that allows speculative decisions
   * (`start({ allowSpeculativeDecisions })`, or
   * `WORKFLOW_ALLOW_SPECULATIVE_DECISIONS`) runs ahead while another writer
   * could still change its path (a payload for an awaited hook, a step in
   * another invocation), because a replay can then consume that writer's
   * event where the live run did. Without it such a run waits for its
   * writes there, like any other.
   */
  consumedThrough?: boolean;

  /**
   * The World's in-band `events.createBatch` is ordered at outcomes: once it
   * refuses an item that is an outcome
   * (`IN_BAND_BATCH_OUTCOME_EVENT_TYPES`: `step_completed`, `step_failed`,
   * `step_retrying`, `wait_completed`, `rate_acquired`), it refuses every
   * later item of the batch, whatever its `correlationId`, and writes none
   * of them. A batch that fails as a whole after committing some items must
   * have committed nothing above an outcome it did not commit. It requires
   * {@link inBandFence}.
   *
   * While it runs ahead of its writes, the runtime decides a step from the
   * outcome of the one before, with that outcome's write still in flight.
   * With this capability both go out in one batch. A later step's start
   * above an outcome the log lacks is a log no replay can consume, so
   * without the capability the runtime sends each run-ahead write in a
   * request of its own, behind the answer of the one before. Per-entity
   * ordering (see `Storage.events`) does not cover it: the two events belong
   * to different steps.
   */
  batchOutcomeBarrier?: boolean;

  /**
   * The World reserves rate limit slots for `experimental_rateLimit()`, and
   * so may mint runs at `SPEC_VERSION_RATE_LIMITS` (pass it to
   * `mintedSpecVersion`, which then creates spec 10 runs by default). It
   * requires {@link inBandFence}.
   *
   * What a World that declares this does with the rate events (see
   * `events.ts`):
   *
   * - **`rate_created`** (in-band only, on a run at spec 10 or later): reserve
   *   the call's slot on its key, scoped to the project, then commit what the
   *   reservation decided IN PLACE of the request: `rate_acquired` with
   *   `acquireAt` when the slot is now, `rate_created` with `acquireAt` when
   *   it is later, `rate_failed` (`reason: 'max_wait'`) when it is past
   *   `expiresAt`. Reserve nothing for a write the fence or the run's state
   *   would refuse. Refuse with `EntityConflictError` a `rate_created` whose
   *   correlation id already has an event, and with a 400 a key that starts
   *   with `$` unless the request sets `allowReservedKey: true`
   *   (`assertRateLimitKeyAllowed`); the opt-in is not kept on the committed
   *   event. `rateLimitIntervalUs` and `decideRateLimit` in
   *   `@workflow/world` are the algorithm.
   * - **`rate_acquired`** (in-band only): `eventData.createdSlot` names the
   *   call's `rate_created`. Refuse it with `EntityConflictError` on a run in
   *   a terminal state, when that slot holds no `rate_created` of the same
   *   correlation id, or when the call was already settled, and with
   *   `TooEarlyError` (`retryAfter` in seconds) before that event's
   *   `acquireAt` by the World's clock. Within the call's grace
   *   (`decideRateWake`), commit the recorded `acquireAt`, never one the
   *   request carries; past it, reserve the call again and commit what that
   *   decided in place of the request (`rate_acquired`, `rate_created` with
   *   `acquireAt` and `lateWakes`, or `rate_failed`).
   * - **`rate_failed`** is never accepted from a client.
   *
   * A World without it refuses every rate event, so a spec 10 run never
   * records one it did not decide.
   */
  rateLimits?: boolean;

  /**
   * The World's `events.createBatch` takes in-band `rate_created` and
   * `rate_acquired` items, at the end of a batch and several at once, and
   * decides each one exactly as the single-event write does (see
   * {@link rateLimits}), in request order: it reserves only once the fence
   * was accepted, and the item's result carries the event committed in its
   * place (`rate_acquired`, `rate_created` with `acquireAt`, or
   * `rate_failed`). A refused item is answered with the status the single
   * write would have had (400, 409, 425) and its position is sealed like any
   * refused item's, or the batch reports `allocated`. An item refused with
   * `rate-batch-deferred` or `rate-decision-failed` (503) had nothing
   * committed, and the runtime sends it again; a slot the World reserved for
   * it before failing is wasted, never admitted twice. The runtime sends
   * the writes of calls made at once in one batch. To a World that also
   * declares {@link batchOutcomeBarrier}, it sends a call's write in the
   * same batch as the speculative step outcomes queued before it, which
   * saves the call a round trip. Requires {@link rateLimits}.
   */
  rateEventsInBatch?: boolean;

  /**
   * The World keeps concurrency locks for `experimental_lock()`, and so may
   * mint runs at `SPEC_VERSION_LOCKS` (pass `{ locks: true }` to
   * `mintedSpecVersion` with {@link rateLimits}, which then creates spec 11
   * runs by default). It requires {@link inBandFence} and {@link rateLimits}.
   *
   * What a World that declares this does with the lock events (see
   * `events.ts`; `decideLockAcquire`, `decideLockRelease` and
   * `decideLockClose` in `@workflow/world` are the decisions, on one key's
   * whole state):
   *
   * - **`lock_created`** (in-band only, on a run at spec 11 or later): ask
   *   the key's lock for a slot, scoped to the project, then commit what it
   *   decided IN PLACE of the request: `lock_acquired` with `fencingToken`,
   *   `heldAt` and `leaseExpiresAt` when held now, `lock_created` with
   *   `retryAt` when the call waits, `lock_failed` (`reason`) when the
   *   waitlist is full (`waitlist_full`), the call asks for more concurrency
   *   than the World accepts (`concurrency_too_high`, with
   *   `maxConcurrency`; the SDK sets no maximum, so a World may), or the
   *   call already ended. Touch no lock for a write
   *   the fence or the run's state would refuse. A retry of the same call
   *   converges on its own entry and takes no second slot. Refuse with a 400
   *   a call `validateLockCall` refuses, which includes a key that starts
   *   with `$` unless the request sets `allowReservedKey: true`; the opt-in
   *   is not kept on the committed event.
   * - **`lock_acquired`** (in-band only): `eventData.createdSlot` names the
   *   call's `lock_created`. Ask again for the call: commit `lock_acquired`
   *   once it holds, `lock_failed` if its entry ended, or refuse with
   *   `TooEarlyError` (`retryAfter` in seconds) while it still waits. Refuse
   *   with `EntityConflictError` a call already acquired.
   * - **`lock_released`** (in-band only): release by `fencingToken`, and
   *   commit `released` and `leaseExpired`. Refuse a token the call never
   *   held. `eventData.acquiredSlot`, when sent, names the call's own
   *   `lock_acquired` in the log, so a World that no longer tracks the call
   *   can verify the release against that event.
   * - **`lock_failed`** is never accepted from a client.
   * - **Reclaim:** when a run ends, close every lock call it made, freeing
   *   its slots and its places in queues.
   *
   * Every write that hands a slot to a waiting call returns the handoffs
   * (`EventResult.lockHandoffs`), and the runtime wakes those runs.
   */
  locks?: boolean;

  /**
   * The World runs lock ticks for {@link locks} (see `lock-ticks.ts`), and
   * implements {@link World.locks}. The runtime then marks each
   * `lock_created` it writes with `lockTicks: true`, and the World may
   * answer any lock write with `lockTick` (`EventResult.lockTick`, or
   * `TooEarlyError.lockTick` on a claim that still waits): the tick that
   * serves the key's queue, named while the deployment has calls waiting on
   * it. A waiting call it answers without a `retryAt` has no timer of its
   * own: the tick and handoff wakes are what wake it. The runtime arms every
   * tick it is named before its delivery acknowledges, and fails the
   * delivery when the arm fails, so it is retried. The
   * runtime arms the tick on its deployment by sending a
   * `LockTickPayload` to `getLockTickQueueName()` with `Queue.queue`, keyed
   * by `lockTickMessageKeys` (the idempotency key in the options; a queue
   * with concurrency keys should give every message of a tick
   * `lockTickConcurrencyKey(id)`, so one delivery per tick runs at a time).
   * The flow route runs each tick: it asks the World which waiting calls it
   * owes a slot, wakes their runs, and re-arms the tick while the World
   * names a next one.
   *
   * A World that never names a tick (or does not declare this) behaves as
   * without it: every waiter keeps its own backstop timer.
   */
  lockTicks?: boolean;

  /**
   * The World orders each lock key's queue by the calls' `priority` (see
   * {@link locks}, and `lockQueueRank` in `locks.ts`). The runtime refuses an
   * `experimental_lock()` call with a nonzero `priority` on a World that does
   * not declare this, before anything is written: a World without it would
   * ignore the field and queue the call in plain arrival order.
   *
   * A World that declares it:
   *
   * - accepts `eventData.priority` on `lock_created`, a whole number of
   *   seconds from `MIN_LOCK_PRIORITY` to `MAX_LOCK_PRIORITY` (absent is 0),
   *   and refuses one out of range or not a whole number with a 400
   *   (`validateLockCall`);
   * - ranks a waiter at `arrival − priority` seconds and serves the lowest
   *   rank first, ties by arrival. Only waiters are reordered: a call that
   *   finds a free slot with nobody waiting holds it at once, whatever its
   *   priority, and a held or granted slot is never taken back. A grant sent
   *   back after its grace rejoins at `now − priority`;
   * - treats the priority as part of the call, like `concurrency` and
   *   `leaseTtlMs`: a repeat of the call with another priority (absent is 0)
   *   is refused with 422 `lock-request-mismatch`;
   * - echoes it, only when it is not 0, on every committed `lock_created`,
   *   `lock_acquired` and `lock_failed` that repeats the call.
   */
  lockPriority?: boolean;

  /**
   * The World's `events.create` deduplicates concurrent `hook_received` writes
   * that carry the same `(runId, resumeId)`, collapsing them onto a single
   * committed event and returning the canonical one to every caller. Two
   * writers rely on it: `resumeHook()`'s durable write attaches a `resumeId` +
   * payload digest so transport-level retries of one write converge on exactly
   * one event, and legacy `hookInput` queue redeliveries (from older
   * producers) converge through the same constraint.
   *
   * The core runtime fails closed on this: a `resumeId` is attached ONLY when
   * the World declares `hookResumeDedup === true` (or the live backend attests
   * it per-lookup, below, or `resolvedHookResume` requires it for a cached
   * hook). A World that accepts a `resumeId` but does not
   * enforce the `(runId, resumeId)` constraint must leave this unset so the
   * runtime keeps the plain single-shot write.
   *
   * Declaring this also commits the World to ROUND-TRIPPING the key:
   * `events.list` must return `resumeId` on `hook_received` events it
   * persisted with one, because the legacy `hookInput` consumer path detects
   * an already-materialized resume by matching `resumeId` in the loaded log.
   *
   * Enabled statically for `world-local` (filesystem sidecar claim keyed on
   * `(runId, resumeId)`; the adapter and its backend ship together, so a static
   * capability can never drift from the backend). `world-vercel` deliberately
   * leaves this UNSET and instead attests support per-lookup via the
   * server-computed, response-only `Hook.resumeCapabilities.hookResumeDedupVersion`
   * (see `HookResumeCapabilitiesSchema`), so a server rollback or kill switch
   * degrades new resumes to plain writes immediately without redeploying
   * the adapter. `world-postgres` enforces resume identities transactionally
   * and declares the capability statically.
   *
   * The resume gate treats EITHER signal as backend support (see
   * `resume-hook.ts`): this static capability OR a current
   * `resumeCapabilities.hookResumeDedupVersion` on the by-token hook.
   */
  hookResumeDedup?: boolean;

  /**
   * Supports cached hook delivery with `requireHookResumeDedup`. The adapter
   * must enforce atomic resume deduplication or reject before writing, even
   * against an older backend or when dedup support is disabled. This is an
   * adapter contract, not a cached attestation of live backend support.
   * A definite refusal (HTTP 400/404) MUST guarantee nothing was written:
   * core may then resolve the token and deliver through the ordinary route.
   * Uncertain failures MUST NOT be retried or reported as definite refusals.
   */
  resolvedHookResume?: boolean;

  /**
   * Supports `createHook({ experimental_force: true })`: a `hook_created`
   * carrying `eventData.force` whose token is held by another live run takes
   * the token over instead of returning `hook_conflict`. The World must:
   *
   *   1. append `hook_disposed{forceClaimedBy: { runId, hookId }}` to the
   *      current owner's log — atomically with whatever that World uses to
   *      refuse later `hook_received` writes to it — BEFORE re-pointing the
   *      token, so a delivery that already resolved the old owner is refused
   *      rather than landing in a run that no longer holds the token;
   *   2. re-point the token to the claimer atomically, recording
   *      `Hook.claimedFrom` on the claimer's hook;
   *   3. journal the claimer's `hook_created{force, forceClaimedFrom}`,
   *      refusing it if the claimer's own hook was taken over in between;
   *   4. answer a `hook_received` refused by a takeover with
   *      `HookForceClaimedError` (not `HookNotFoundError`), after completing
   *      the re-pointing if the claimer had not, so `resumeHook()` can follow
   *      the token to its new owner and retry with the same `resumeId`.
   *
   * A World that
   * cannot give these guarantees must leave this unset; the runtime then
   * rejects `experimental_force` at `createHook()` time.
   */
  hookForceClaim?: boolean;

  /**
   * Deployments are atomic and immutable: a deployment id names one fixed
   * build for its whole lifetime, so a run pinned to one may only execute
   * there. Worlds that declare this get the runtime's deployment-affinity
   * guard, which re-routes a misrouted delivery to the run's own deployment
   * and ultimately fails the run with `DEPLOYMENT_MISMATCH`.
   *
   * Worlds whose deployment id is synthetic or version-tagged (e.g.
   * `dpl_local@<sdk-version>`, which legitimately differs across SDK versions
   * within one logical environment) must leave this unset: there a
   * "mismatch" is not a real cross-deployment delivery, and guarding would
   * fail ordinary runs after a version bump.
   */
  deploymentAffinity?: boolean;

  /**
   * Stores a dynamic run's workflow code with the run. The World must persist
   * `dynamicWorkflowCode` from `run_created` (and from a resilient
   * `run_started` that creates the run), echo it on the created run, and
   * return it from `runs.get` with `resolveData: 'all'` for the run's
   * lifetime, because every replay evaluates that code and it exists nowhere
   * else. `start()` refuses a dynamic start on a World that leaves this unset.
   *
   * Code too large for the creating write goes through
   * {@link World.uploadDynamicWorkflowCode} when the World implements it;
   * otherwise it is always sent inline.
   */
  dynamicWorkflowCode?: boolean;
}

/**
 * The "World" interface represents how Workflows are able to communicate with the outside world.
 */
export interface World extends Queue, Streamer, Storage {
  /**
   * Optional analytics read namespace for observability surfaces.
   *
   * These APIs return metadata-only rows intended for UI/CLI listing and
   * trace views. Payload-bearing fields remain on the canonical runtime
   * storage APIs (`runs`, `steps`, `events`, `hooks`) and their RemoteRef
   * resolution path.
   */
  analytics?: Analytics;

  /**
   * The Workflow protocol spec version this World implements, and the version
   * stamped on every run it creates.
   *
   * Declare `SPEC_VERSION_CURRENT` rather than a literal. The runtime checks
   * this against `[SPEC_VERSION_CURRENT, SPEC_VERSION_MAX_SUPPORTED]` before it
   * creates or replays anything, and refuses a World outside that range: below
   * the floor the World allocates event ids the runtime cannot read positions
   * out of (see the event log contract above), above the ceiling it speaks a
   * spec this runtime has not learned.
   */
  specVersion: number;

  /**
   * Feature capabilities this World implementation supports. See
   * {@link WorldCapabilities}. Absent (or absent members) means
   * "unsupported": runtime optimizations gated on a capability fail closed.
   */
  capabilities?: WorldCapabilities;

  /**
   * Validates a dynamic run's complete execution context against
   * World-specific limits. `start()` calls it only for dynamic starts, before
   * any durable start side effect, so implementations throw to refuse the
   * start.
   */
  validateRunExecutionContext?(value: Record<string, unknown>): void;

  /**
   * Absolute wall-clock time when the current function invocation will be
   * terminated by the hosting platform, if known. Used to optimize runtime behavior.
   */
  getRuntimeDeadline?(): Promise<Date | undefined>;

  /**
   * A function that will be called to start any background tasks needed by the World implementation.
   * For example, in the case of a queue backed World, this would start the queue processing.
   */
  start?(): Promise<void>;

  /**
   * Release any resources held by the World implementation (connection pools, listeners, etc.).
   * After calling `close()`, the World instance should not be used again.
   *
   * This is important for CLI commands and short-lived processes that need to exit cleanly
   * without relying on `process.exit()`.
   */
  close?(): Promise<void>;

  /**
   * Resolve the most recent deployment ID for the current deployment's environment.
   *
   * Used when `deploymentId: 'latest'` is passed to `start()`. The implementation
   * determines the latest deployment that shares the same environment (e.g., same
   * "production" target or same git branch for "preview" deployments) as the
   * current deployment.
   *
   * The CLI's `workflow start` uses it too, so a process that is not itself a
   * deployment resolves "latest" the same way `start()` does. Such a process
   * has no current deployment, so an implementation that supports it resolves
   * relative to the environment it was configured for.
   *
   * Not all World implementations support this: it is only implemented by
   * world-vercel where deployment routing is meaningful.
   */
  resolveLatestDeploymentId?(): Promise<string>;

  /**
   * Retrieve the AES-256 encryption key for a specific workflow run.
   *
   * The returned key is a ready-to-use 32-byte AES-256 key. The World
   * implementation handles all key retrieval and derivation internally
   * (e.g., HKDF from a deployment key). The core encryption module uses
   * this key directly for AES-GCM encrypt/decrypt operations.
   *
   * Two overloads:
   *
   * - `getEncryptionKeyForRun(run)`: Used when the runtime already holds
   *   the `WorkflowRun` entity. The World reads any context it needs (e.g.,
   *   `deploymentId`) directly from the run.
   *
   * - `getEncryptionKeyForRun(runId, context?)`: Used everywhere else: when
   *   the run does not exist yet (`start()` before run creation), and when
   *   the runtime has a run id but no reason to load the run's payloads
   *   (stream reads, forwarded writable streams, hook resumption). The
   *   `context` parameter carries opaque world-specific data (e.g.,
   *   `{ deploymentId }` for world-vercel) needed to resolve the correct key.
   *   When `context` is omitted, the World assumes the current deployment.
   *
   * Implementations must resolve the same key from either form.
   *
   * When not implemented, encryption is disabled: data is stored unencrypted.
   */
  getEncryptionKeyForRun?(run: WorkflowRun): Promise<Uint8Array | undefined>;
  getEncryptionKeyForRun?(
    runId: string,
    context?: Record<string, unknown>
  ): Promise<Uint8Array | undefined>;

  /**
   * Mint a new workflow run ID.
   *
   * Called by `start()` to generate the unique ID for a newly-created run.
   * The returned value is the "bare" ID (without any `wrun_` prefix); the
   * core attaches the prefix.
   *
   * Implementations are free to embed world-specific metadata in the ID
   * (e.g., a region identifier) as long as the returned string remains a
   * valid ULID. When omitted, `start()` falls back to generating a standard
   * monotonic ULID.
   *
   * @param options - The full options bag passed to `start()` (typed as
   *   `Record<string, unknown>` here to avoid a circular dependency with
   *   `@workflow/core`). Worlds should read only the fields they
   *   recognize. For example, `@workflow/world-vercel` reads
   *   `options.region` to embed a region identifier. Unrecognized keys
   *   must be ignored. `start()` always passes an object (an empty one
   *   when it was called with no options), but implementations should
   *   tolerate `undefined` for direct callers.
   */
  createRunId?(options?: Readonly<Record<string, unknown>>): string;

  /**
   * The region an existing run's data lives in, derived from its run ID
   * alone (no I/O, never throws).
   *
   * The counterpart of {@link createRunId} for worlds that embed a region in
   * the IDs they mint. Callers that create a run on behalf of an existing one
   * (e.g. `recreateRunFromExisting()`) pass the result to `start({ region })`
   * so the new run is placed where the original was, rather than wherever the
   * calling process happens to execute. Return `null` when the ID is not one
   * this world recognizes. Worlds without a regional dimension omit this.
   */
  regionForRunId?(runId: string): string | null;

  /**
   * Upload a dynamic run's serialized workflow VM code to the World's blob
   * storage ahead of `run_created`, returning the ref key to attach to the
   * run.
   *
   * The inline path — sending the bytes on `run_created` itself — is the
   * common case and needs nothing from this method: a generated orchestration
   * function is usually a couple of KB, and keeping it on the creating write
   * costs no extra round-trip. This exists for the tail: a definition too
   * large to ride the event wire, which has to be streamed separately and
   * referenced.
   *
   * Worlds that store run records whole (local, Postgres) have no size
   * pressure and leave this unset; `start()` then always sends inline, and a
   * definition over its own source limit is rejected client-side rather than
   * silently truncated.
   *
   * The upload necessarily precedes the run it belongs to, so implementations
   * must accept a `runId` that does not exist yet, and must scope the stored
   * object to the caller's tenant and that run so it is reclaimed with the
   * run's other storage.
   *
   * @param runId - The client-minted ID of the run being started.
   * @param params.workflowName - The run's generated dynamic workflow name.
   *   Worlds that embed it in the storage key need it passed in, because the
   *   run record does not exist yet to read it from.
   * @param params.code - Serialized (compressed + encrypted) workflow code.
   * @returns The ref key to send as `run_created`'s
   *   `eventData.dynamicWorkflowCodeRef`.
   */
  uploadDynamicWorkflowCode?(
    runId: string,
    params: { workflowName: string; code: Uint8Array }
  ): Promise<string>;

  /**
   * The environment this World's writes are attributed to by the backend
   * (`@workflow/world-vercel`: `'production' | 'preview' | 'development'`).
   *
   * Synchronous and side-effect free: implementations derive this from
   * configuration or environment variables they already hold, never from a
   * network call. Return `undefined` when the environment can't be determined.
   *
   * The value MUST match the attribution the backend will actually apply to
   * this client's writes: for `world-vercel` that means keeping it in lockstep
   * with the `x-vercel-environment` header (proxy path) and the OIDC token's
   * `environment` claim (in-deployment path). A value that merely looks
   * plausible is worse than `undefined`, because callers use it to detect
   * cross-tenant mismatches and a wrong answer manufactures a false one.
   *
   * `start()` stamps this into the queue message's `runInput` so the consuming
   * deployment can tell that a message it was handed was created against a
   * different environment than its own. Not all Worlds have an environment
   * dimension: local dev and Postgres have exactly one tenant, so they omit
   * this and the check is skipped.
   */
  getEnvironment?(): string | undefined;

  /**
   * World-specific display fields for a run.
   *
   * Tooling (e.g. the `workflow inspect` CLI) calls this to enrich a
   * run's listing row / detail output with fields only the world can
   * derive: a region decoded from the run ID, placement read off the
   * run's `executionContext`, a shard, a billing tier, etc. Consumers
   * render each returned key as an additional column/property; when the
   * hook is absent, no extra fields appear at all.
   *
   * The contract:
   * - **Cheap and pure.** Called once per displayed run, so avoid I/O.
   *   Prefer deriving fields from the entity you are given.
   * - **Read only what you recognize.** The argument is the run entity
   *   as the caller has it (a full storage run, or a leaner analytics
   *   row), typed loosely for the same reason as {@link createRunId}.
   *   Tolerate missing fields.
   * - **Must not throw.**
   * - A `null` field value means "applicable but undeterminable" and is
   *   preserved as `null` in structured output (vs. the hook being
   *   absent, where the key does not exist at all). Return `null` or an
   *   empty object to add nothing for a given run.
   */
  describeRun?(
    run: Readonly<Record<string, unknown>>
  ):
    | Record<string, string | null>
    | null
    | Promise<Record<string, string | null> | null>;

  /**
   * Lock ticks, for a World that declares
   * {@link WorldCapabilities.lockTicks}. See {@link WorldLocks}.
   */
  locks?: WorldLocks;

  /**
   * Optional telemetry write namespace for non-critical observability signals.
   */
  telemetry?: Telemetry;
}

export interface Telemetry {
  /**
   * Called immediately before a step's user code begins executing.
   *
   * Worlds may use this synchronous hook to correlate step execution with the
   * current platform invocation. Implementations must not throw.
   */
  recordStepExecution?(stepId: string): void;
}
