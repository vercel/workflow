import { type Event, eventIdToSlot, type World } from '@workflow/world';
import { afterEach, assert, expect, it, vi } from 'vitest';
import { runtimeLogger } from '../../logger.js';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import { dehydrateStepReturnValue } from '../../serialization.js';
import { getStepMetadata } from '../../step/get-step-metadata.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import {
  eventsOf,
  ORCHESTRATOR_QUEUE,
  registerWorkflow,
  runResult,
  setupOrchestratorRun,
} from '../../test-support/orchestrator-harness.js';
import { runWorkflowWithQuickJS } from '../../test-support/quickjs-host.js';
import * as background from '../wait-until.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

/**
 * A workflow that counts the payloads of its inbox hook and returns the
 * count after its last step. With `stoppable`, a payload for a second hook
 * ends it as well, whichever the workflow consumes first.
 */
const workflowCodeFor = (
  stoppable: boolean
): string => `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const warm = step("checkpoint_warm"), finish = step("checkpoint_finish");
  async function workflow() {
    const inbox = createHook({ token: "checkpoint-inbox" });
    ${stoppable ? 'const stop = createHook({ token: "checkpoint-stop" });' : ''}
    let received = 0;
    (async () => { for await (const message of inbox) received++; })();
    for (let i = 0; i < 3; i++) await warm();
    await ${stoppable ? 'Promise.race([finish(), stop.then(() => 0)])' : 'finish()'};
    return received;
  }${registerWorkflow()}`;

/**
 * `world` with its log read in pages: one that ends at `lastOfPage`, then
 * one that holds nothing and says more follows, then the rest.
 */
function withEmptyPageAfter(world: World, lastOfPage: string): World {
  const continuation = `after:${lastOfPage}`;
  return {
    ...world,
    events: {
      ...world.events,
      async list(params) {
        const cursor = params.pagination?.cursor;
        if (cursor === lastOfPage) {
          return { data: [], cursor: continuation, hasMore: true };
        }
        if (cursor === continuation) {
          return world.events.list({
            ...params,
            pagination: { ...params.pagination, cursor: lastOfPage },
          });
        }
        const page = await world.events.list(params);
        const last = page.data.findIndex((e) => e.eventId === lastOfPage);
        if (last === -1 || last === page.data.length - 1) return page;
        return {
          ...page,
          data: page.data.slice(0, last + 1),
          cursor: lastOfPage,
          hasMore: true,
        };
      },
    },
  };
}

/** What the runtime logs when it leaves a stored heap for a full replay. */
const DROPPED_FOR_REPLAY = 'ordered before the snapshot cursor';
/** What it logs when it resumes from a stored heap. */
const RESTORED = 'restored VM snapshot';
/** What it logs when a delivery starts over from a fresh load. */
const RESTARTED = 'continuing in place from a fresh load';

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * A run whose first delivery committed its last step's outcome above a hook
 * payload it had not seen, and a second delivery that read the log up to
 * that payload and saved its heap.
 */
async function snapshotBelowMarkedOutcome(
  options: {
    cursorThrough?: number;
    /**
     * The run also awaits a stop hook, whose payload another writer commits
     * right after the inbox payload.
     */
    stoppable?: boolean;
    /**
     * The run was started with speculative decisions off, so no delivery of
     * it writes a mark, and the second delivery runs while the log already
     * holds the first one's last outcome, which its heap has not consumed.
     */
    neverSpeculative?: boolean;
  } = {}
) {
  const workflowCode = workflowCodeFor(options.stoppable === true);
  const speculative = options.neverSpeculative !== true;
  if (speculative) vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
  vi.stubEnv('WORKFLOW_ORCHESTRATOR_POLL_INTERVAL_MS', '0');
  vi.stubEnv('WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED', '1');
  let finishId: string | undefined;
  registerStepFunction('checkpoint_warm', async () => 1);
  registerStepFunction('checkpoint_finish', async () => {
    finishId = getStepMetadata().stepId;
    return 1;
  });

  // Commit a hook from another writer after the final step produced its
  // outcome, but before the World stores that outcome at the following slot.
  const { world, runId } = await setupOrchestratorRun(
    workflowCode,
    [],
    {
      async beforeCreate(event) {
        if (
          finishId &&
          event.correlationId === finishId &&
          event.eventType === 'step_completed'
        ) {
          const tokens = ['checkpoint-inbox'];
          if (options.stoppable) tokens.push('checkpoint-stop');
          for (const [index, token] of tokens.entries()) {
            const registration = eventsOf(world, 'hook_created')[index];
            assert(registration?.correlationId);
            world.appendOutOfBand({
              runId,
              eventType: 'hook_received',
              correlationId: registration.correlationId,
              eventData: {
                token,
                payload: await dehydrateStepReturnValue(
                  'message',
                  runId,
                  undefined
                ),
              },
            });
          }
        }
      },
    },
    'quickjs'
  );
  const initialRun = await world.asWorld().runs.get(runId);
  assert(initialRun.status === 'pending' || initialRun.status === 'running');
  const run = {
    ...initialRun,
    status: 'running' as const,
    executionContext: {
      workflowVm: 'quickjs',
      snapshotThreshold: 1,
      allowSpeculativeDecisions: speculative,
    },
  };
  await world.runUntilIdle();
  // The payload sits below the last step's outcome. A run that decides
  // ahead has returned by the time it could consume it; one that does not
  // consumes it first.
  const live = await runResult(world);
  expect(live).toBe(speculative ? 0 : 1);
  const history = world.events.slice(
    0,
    world.events.findIndex((e) => e.eventType === 'run_completed')
  );
  const cursor = history.findIndex((e) => e.eventType === 'hook_received');
  const prefix = history.slice(0, cursor + 1);
  const hook = prefix.at(-1);
  assert(hook?.eventType === 'hook_received');
  const hookSlot = eventIdToSlot(hook.eventId);
  assert(hookSlot !== null);
  expect(
    history
      .slice(prefix.length)
      .some(
        (e) => e.consumedThrough !== undefined && e.consumedThrough < hookSlot
      )
  ).toBe(speculative);
  expect(history.some((e) => e.consumedThrough !== undefined)).toBe(
    speculative
  );

  type Snapshots = NonNullable<World['experimental_snapshots']>;
  let saved: Awaited<ReturnType<Snapshots['load']>> = null;
  /** How many reads of the store returned a heap. */
  let heapsLoaded = 0;
  const snapshots: Snapshots = {
    async save(_id, data, metadata) {
      saved = { data, metadata };
    },
    async load() {
      if (saved) heapsLoaded++;
      return saved;
    },
    async delete() {
      saved = null;
    },
  };
  function install(
    history: Event[],
    options: ConstructorParameters<typeof AppendOnlyWorld>[0] = {},
    /** How the deliveries see the World, when not as it is. */
    seenAs: (world: World) => World = (world) => world
  ) {
    const backing = new AppendOnlyWorld(options);
    backing.seedLog(run, history);
    setWorld({
      ...seenAs(backing.asWorld()),
      experimental_snapshots: snapshots,
    });
    return backing;
  }
  // A second delivery sees only the prefix. Its handoff can persist the
  // suspended heap without advancing the in-band fence of the first delivery.
  /** Reads of the log that ask for no payloads: the save's position check. */
  let positionReads = 0;
  const reader = install(speculative ? prefix : history, {
    beforeList(params) {
      if (params.resolveData === 'none') positionReads++;
    },
  });
  const scheduled = vi.spyOn(background, 'safeWaitUntil');
  await runWorkflowWithQuickJS({
    workflowCode,
    workflowRun: run,
    workflowName: run.workflowName,
    preloadedEvents: prefix,
    preloadedEventsComplete: true,
    // The heap is given the whole prefix. With `cursorThrough`, the read
    // cursor handed over with it covers only that many of its events.
    preloadedCursor: (options.cursorThrough === undefined
      ? hook
      : prefix[options.cursorThrough - 1]
    )?.eventId,
    inlineDeadlineMs: 0,
    continueInNextDelivery: async () => {},
  });
  await Promise.all(scheduled.mock.calls.map(([pending]) => pending));
  expect(reader.creates).toHaveLength(0);
  const stored = saved as Awaited<ReturnType<Snapshots['load']>>;
  assert(stored && stored.data.byteLength > 0);
  if (speculative) {
    // The second delivery stored its heap at the end of what the heap
    // consumed, the hook payload, whatever read cursor it was handed.
    expect(stored.metadata.eventsCursor).toBe(hook.eventId);
    expect(stored.metadata.eventCount).toBe(prefix.length);
  } else {
    // It stored its heap at the read cursor it was handed, below events
    // the heap consumed.
    const through = options.cursorThrough ?? prefix.length;
    expect(stored.metadata.eventsCursor).toBe(prefix[through - 1]?.eventId);
  }
  const info = vi.spyOn(runtimeLogger, 'info');
  /** How many `info` lines of the runtime contain `text`. */
  const logged = (text: string): number =>
    info.mock.calls.filter(([message]) => String(message).includes(text))
      .length;

  /** Drives the next delivery of the run against `backing`'s log. */
  async function finish(backing: AppendOnlyWorld) {
    await workflowEntrypoint(workflowCode)(new Request('https://example.test'));
    await backing.deliver(backing.enqueue(ORCHESTRATOR_QUEUE, { runId }));
    await backing.runUntilIdle();
    return runResult(backing);
  }
  return {
    live,
    positionReads: () => positionReads,
    history,
    prefix,
    install,
    finish,
    dropSnapshot: () => {
      saved = null;
    },
    heapsLoaded: () => heapsLoaded,
    logged,
  };
}

// @lat: [[testing#Testing#Speculative decisions#QuickJS snapshot cursor]]
it('restoring a QuickJS snapshot agrees with full replay when a later write crosses its cursor', async () => {
  const { history, install, finish, dropSnapshot, heapsLoaded, logged } =
    await snapshotBelowMarkedOutcome();
  // The original delivery's marked outcome has now committed. Drive the
  // next delivery twice against exactly these durable events.
  const fromSnapshot = await finish(install(history));
  // The delivery read the stored heap and left it for a full replay.
  expect(heapsLoaded()).toBe(1);
  expect(logged(DROPPED_FOR_REPLAY)).toBe(1);
  expect(logged(RESTORED)).toBe(0);
  dropSnapshot();
  const fromCold = await finish(install(history));
  expect(fromCold).toBe(0);
  expect(fromSnapshot).toBe(fromCold);
});

// @lat: [[testing#Testing#Speculative decisions#QuickJS snapshot cursor after restore]]
it('replays in full when the write that crosses a restored snapshot arrives after the restore', async () => {
  const {
    history,
    prefix,
    install,
    finish,
    dropSnapshot,
    heapsLoaded,
    logged,
  } = await snapshotBelowMarkedOutcome();
  const [outcome, ...rest] = history.slice(prefix.length);
  assert(outcome?.eventType === 'step_completed' && rest.length === 0);
  // The next delivery restores the heap with nothing above its cursor. It
  // awaits its writes (the deployment no longer allows speculative
  // decisions), and the original delivery's marked outcome commits ahead of
  // the first of them: the delivery reads the outcome into a live VM.
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '0');
  let arrived = false;
  const backing = install(prefix, {
    beforeCreate() {
      if (arrived) return;
      arrived = true;
      backing.appendOutOfBand(outcome);
    },
  });
  const fromSnapshot = await finish(backing);
  expect(arrived).toBe(true);
  // The delivery restored the heap, then restarted from a fresh load when
  // the outcome reached the live VM.
  expect(heapsLoaded()).toBeGreaterThan(0);
  expect(logged(RESTORED)).toBe(1);
  expect(logged(RESTARTED)).toBe(1);

  dropSnapshot();
  const committed = backing.events.slice(
    0,
    backing.events.findIndex((e) => e.eventType === 'run_completed')
  );
  const fromCold = await finish(install(committed));
  expect(fromCold).toBe(0);
  expect(fromSnapshot).toBe(fromCold);
});

// @lat: [[testing#Testing#Speculative decisions#QuickJS snapshot heap ahead of its cursor]]
it('restoring a QuickJS snapshot whose heap ran ahead of its read cursor agrees with full replay', async () => {
  const { history, install, finish, dropSnapshot, heapsLoaded, logged } =
    await snapshotBelowMarkedOutcome({ cursorThrough: 4 });
  const fromSnapshot = await finish(install(history));
  // Stored at the hook payload, the heap is one the marked outcome crosses:
  // the delivery read it and left it for a full replay.
  expect(heapsLoaded()).toBe(1);
  expect(logged(DROPPED_FOR_REPLAY)).toBe(1);
  expect(logged(RESTORED)).toBe(0);
  dropSnapshot();
  const fromCold = await finish(install(history));
  expect(fromCold).toBe(0);
  expect(fromSnapshot).toBe(fromCold);
});

// @lat: [[testing#Testing#Speculative decisions#QuickJS snapshot of a run that never writes a mark]]
it('stores the heap of a run that can never write a mark at its read cursor, without reading the log', async () => {
  const {
    live,
    positionReads,
    history,
    install,
    finish,
    dropSnapshot,
    heapsLoaded,
    logged,
  } = await snapshotBelowMarkedOutcome({
    cursorThrough: 4,
    neverSpeculative: true,
  });
  // The heap was stored although the log held an event it had not consumed,
  // and nothing read the log to place it.
  expect(positionReads()).toBe(0);
  const fromSnapshot = await finish(install(history));
  expect(heapsLoaded()).toBe(1);
  expect(logged(RESTORED)).toBe(1);
  expect(logged(DROPPED_FOR_REPLAY)).toBe(0);
  dropSnapshot();
  const fromCold = await finish(install(history));
  expect(fromCold).toBe(live);
  expect(fromSnapshot).toBe(fromCold);
});

// @lat: [[testing#Testing#Speculative decisions#QuickJS snapshot restore across an empty page]]
it('restoring a QuickJS snapshot reads past a page that holds nothing to a write that crosses its cursor', async () => {
  const {
    history,
    prefix,
    install,
    finish,
    dropSnapshot,
    heapsLoaded,
    logged,
  } = await snapshotBelowMarkedOutcome({ stoppable: true });
  // Above the stored heap the log holds the stop payload and then the marked
  // outcome. The first page of a read ends at the stop payload, which alone
  // would end the restored workflow after the inbox payload it counted.
  const [stop, outcome, ...rest] = history.slice(prefix.length);
  assert(stop?.eventType === 'hook_received');
  assert(outcome?.eventType === 'step_completed' && rest.length === 0);
  const paged = (world: World) => withEmptyPageAfter(world, stop.eventId);
  const fromSnapshot = await finish(install(history, {}, paged));
  expect(heapsLoaded()).toBe(1);
  expect(logged(DROPPED_FOR_REPLAY)).toBe(1);
  expect(logged(RESTORED)).toBe(0);
  dropSnapshot();
  const fromCold = await finish(install(history, {}, paged));
  expect(fromCold).toBe(0);
  expect(fromSnapshot).toBe(fromCold);
});
