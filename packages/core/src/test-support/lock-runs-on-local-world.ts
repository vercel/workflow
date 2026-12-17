/**
 * Several runs sharing a lock key on the Local World, for tests of what one
 * run's lock calls do to the others: the real runtime, lock store and queue,
 * on a virtual clock. `Date` is faked and delayed queue messages (timers) are
 * held until the test moves the clock to them, so a 1h sleep costs nothing
 * and a grace or a backstop passes only when a test says so.
 *
 * From the review of #6109 ("Make the call experimental_lock() returns
 * disposable").
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SPEC_VERSION_LOCKS, type World } from '@workflow/world';
import { createWorld, type LocalWorld } from '@workflow/world-local';
import { afterEach, beforeEach, vi } from 'vitest';
import { registerStepFunction } from '../private.js';
import { setWorld } from '../runtime/world.js';
import { workflowEntrypoint } from '../runtime.js';
import { dehydrateWorkflowArguments } from '../serialization.js';

/** A step that runs until the test opens its gate. */
const gates = new Map<string, { opened: Promise<void>; open: () => void }>();
export function gate(name: string) {
  let found = gates.get(name);
  if (!found) {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    found = { opened, open };
    gates.set(name, found);
  }
  return found;
}
/** The gates a step is waiting at right now. */
export const waitingAtGate = new Set<string>();
registerStepFunction('lock_runs_gate', async (name: string) => {
  waitingAtGate.add(name);
  try {
    await gate(name).opened;
  } finally {
    waitingAtGate.delete(name);
  }
  return name;
});

/**
 * One workflow, a role per run. `giveUp()` is the pattern #6109 documents:
 * race the call against a sleep inside an `await using` block.
 */
const CODE = `
  const experimental_lock = globalThis[Symbol.for("WORKFLOW_LOCK")];
  const sleep = globalThis[Symbol.for("WORKFLOW_SLEEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const gate = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("lock_runs_gate");

  async function giveUp(key, options) {
    await using acquiring = experimental_lock(key, options);
    const slot = await Promise.race([acquiring, sleep("1s").then(() => null)]);
    return slot === null ? "gave up" : "held";
  }

  async function workflow(key, role, o = {}) {
    const options = { concurrency: o.concurrency ?? 1, lease: o.lease ?? "1h" };
    switch (role) {
      case "holder": {
        // Holds the key until its gate opens.
        const slot = await experimental_lock(key, options);
        await gate(o.gate);
        await slot.release();
        return "released";
      }
      case "waiter": {
        const slot = await experimental_lock(key, options);
        await slot.release();
        return slot.fencingToken;
      }
      case "gives-up": {
        // Gives up o.times times (once by default), then goes on to o.after.
        for (let i = 0; i < (o.times ?? 1); i++) await giveUp(key, options);
        if (o.after === "sleep 1h") await sleep("1h");
        if (o.after === "hook") await createHook({ token: o.token });
        if (o.after === "sleep 10s") await sleep("10s");
        if (o.after === "sleep 10s and fail") {
          await sleep("10s");
          throw new Error("failed after giving up");
        }
        return "done";
      }
      case "old-workaround": {
        // What the docs recommended before #6109.
        const acquiring = experimental_lock(key, options);
        const slot = await Promise.race([acquiring, sleep("1s").then(() => null)]);
        if (slot === null) acquiring.then((late) => late.release());
        await sleep("1h");
        return "done";
      }
      case "retries": {
        // Gives up o.times times, then makes the call it waits for.
        for (let i = 0; i < o.times; i++) await giveUp(key, options);
        await gate(o.gate);
        const slot = await experimental_lock(key, options);
        await slot.release();
        return slot.fencingToken;
      }
      case "holds-and-gives-up": {
        // Holds the key and gives up on a second call for it.
        const first = await experimental_lock(key, options);
        await giveUp(key, options);
        await gate(o.gate);
        await first.release();
        await sleep("1h");
        return "done";
      }
    }
    throw new Error("unknown role " + role);
  }
  globalThis.__private_workflows = new Map([["workflow", workflow]]);`;

/** The roles of {@link CODE}'s workflow. */
export type LockRunRole =
  | 'holder'
  | 'waiter'
  | 'gives-up'
  | 'old-workaround'
  | 'retries'
  | 'holds-and-gives-up';

/** Something a run did, in the order it happened. */
export interface LockRunEntry {
  /** The run's label ("A", "B", ...). */
  run: string;
  /**
   * A committed event's type; `<type>:refused` for a lock write the World
   * refused; `delivery`, `wake` or `wake:dropped` for the queue.
   */
  type: string;
  /** The runs the write handed a slot to. */
  handoffs: string[];
  /** The committed event's data. */
  data: Record<string, unknown>;
  /** The virtual clock when it happened. */
  at: number;
}

/** The virtual clock never goes back: the engines keep forward-only clocks. */
let nextEpoch = Date.now();

/**
 * Sets up a fresh Local World before each test of the enclosing `describe`
 * and closes it after. Call it in a `describe`; use what it returns in the
 * tests.
 */
export function lockRunsOnLocalWorld(engine: 'node' | 'quickjs') {
  let dataDir: string;
  let world: LocalWorld;
  let log: LockRunEntry[] = [];
  const labels = new Map<string, string>();
  /** Delayed queue messages, held until the clock reaches them. */
  let timers: { run: string; dueAt: number; send: () => Promise<unknown> }[];
  let deliveriesRunning = 0;
  /** `world.events.create` without the `dead` and `beforeWrite` hooks. */
  let recordedCreate: World['events']['create'];

  const labelOf = (runId: string | null | undefined) =>
    (runId && labels.get(runId)) || String(runId);
  const record = (
    run: string,
    type: string,
    extra: Partial<LockRunEntry> = {}
  ) => {
    log.push({ run, type, handoffs: [], data: {}, at: Date.now(), ...extra });
  };

  const runs = {
    /** The World under test. */
    get world(): LocalWorld {
      return world;
    },
    /** Everything the runs did so far. */
    get log(): readonly LockRunEntry[] {
      return log;
    },
    /** Runs whose wakes are lost (not their timers). */
    wakesLostFor: new Set<string>(),
    /**
     * Runs that never run again and never end, as when a deployment is
     * deleted or a message dead-lettered: every message for them is dropped,
     * and a delivery already under way has its writes refused.
     */
    dead: new Set<string>(),
    /** Called before every event write of a delivery; may hold it back. */
    beforeWrite: undefined as
      | ((run: string, eventType: string) => Promise<void> | void)
      | undefined,

    labelOf,

    /** The entries of `type` that `run` made. */
    seen: (run: string, type: string) =>
      log.filter((entry) => entry.run === run && entry.type === type),

    deliveriesOf: (run: string) => runs.seen(run, 'delivery').length,

    /** The lock events of `ofRuns` in the order they were written. */
    lockEventsOf: (...ofRuns: string[]) =>
      log
        .filter(
          (entry) =>
            ofRuns.includes(entry.run) &&
            ['lock_acquired', 'lock_released'].includes(entry.type)
        )
        .map((entry) => `${entry.run} ${entry.type}`),

    /** Forgets the log and the labels, to observe a second scenario. */
    forget() {
      log = [];
      labels.clear();
    },

    /** Starts a run of `role` on `key`, known as `label` from here on. */
    async start(label: string, key: string, role: LockRunRole, o = {}) {
      const created = await recordedCreate(null, {
        eventType: 'run_created',
        specVersion: SPEC_VERSION_LOCKS,
        eventData: {
          deploymentId: 'dpl_lock_runs',
          workflowName: 'workflow',
          input: await dehydrateWorkflowArguments(
            [key, role, o],
            'wrun_',
            undefined,
            []
          ),
          executionContext: { workflowVm: engine },
        },
      });
      const runId = created.run?.runId as string;
      labels.set(runId, label);
      await world.queue('__wkf_workflow_workflow', { runId });
      return runId;
    },

    /**
     * Ends a run with a `run_cancelled` written straight to the World, as a
     * tool that publishes no wake would: answers the runs the write handed
     * a slot to, which nobody wakes.
     */
    async cancelWithNoWake(runId: string) {
      const written = await recordedCreate(
        runId,
        { eventType: 'run_cancelled', specVersion: SPEC_VERSION_LOCKS },
        { inBand: false }
      );
      return (written.lockHandoffs ?? []).map((to) => labelOf(to.runId));
    },

    statusOf: async (runId: string) => (await world.runs.get(runId)).status,

    /** Polls on the real clock, so the virtual one stays where it is. */
    async until(condition: () => boolean | Promise<boolean>) {
      const deadline = performance.now() + 15_000;
      while (!(await condition())) {
        if (performance.now() > deadline) {
          throw new Error(`timed out waiting until ${condition}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },

    /** Waits for the `count`th `type` of `run`. */
    wrote: (run: string, type: string, count = 1) =>
      runs.until(() => runs.seen(run, type).length >= count),

    /** Waits until no delivery runs, bar those waiting at a gate. */
    async settle() {
      for (let calm = 0; calm < 4; ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        calm = deliveriesRunning <= waitingAtGate.size ? calm + 1 : 0;
      }
    },

    /** Moves the clock by `ms` and sends the timers that came due. */
    async advance(ms: number) {
      vi.setSystemTime(Date.now() + ms);
      const due = timers
        .filter((timer) => timer.dueAt <= Date.now())
        .sort((a, b) => a.dueAt - b.dueAt);
      timers = timers.filter((timer) => timer.dueAt > Date.now());
      for (const timer of due) {
        if (!runs.dead.has(timer.run)) await timer.send();
      }
      await runs.settle();
    },

    /**
     * Moves the clock from one held timer to the next until `condition`,
     * and answers how far it moved. Nothing happens between timers: the
     * World decides only on writes. Throws once `maxMs` went by.
     */
    async advanceUntil(condition: () => boolean, maxMs: number) {
      await runs.settle();
      const from = Date.now();
      while (!condition()) {
        if (Date.now() - from >= maxMs) {
          throw new Error(`still not ${condition} after ${maxMs} ms`);
        }
        const next = Math.min(
          from + maxMs,
          ...timers
            .filter((timer) => !runs.dead.has(timer.run))
            .map((timer) => timer.dueAt)
        );
        await runs.advance(Math.max(1, next - Date.now()));
      }
      return Date.now() - from;
    },

    /**
     * A holds `key` until its gate (`<key>:a`) opens. B (in `bRole`) gives
     * up on its call after 1s, `b.times` times over, and goes on to
     * `b.after` (a 1h sleep by default). C then waits behind B's calls.
     */
    async aHoldsBGaveUpCWaits(
      key: string,
      b: {
        times?: number;
        after?: string;
        lease?: string;
        token?: string;
      } = {},
      bRole: LockRunRole = 'gives-up'
    ) {
      const times = b.times ?? 1;
      await runs.start('A', key, 'holder', { gate: `${key}:a` });
      await runs.wrote('A', 'lock_acquired');
      const bRunId = await runs.start('B', key, bRole, {
        after: 'sleep 1h',
        ...b,
      });
      await runs.wrote('B', 'lock_created');
      await runs.wrote('B', 'wait_created');
      await runs.advanceUntil(
        () => runs.seen('B', 'wait_completed').length >= times,
        60_000
      );
      const cRunId = await runs.start('C', key, 'waiter');
      await runs.wrote('C', 'lock_created');
      await runs.settle();
      if (runs.seen('B', 'lock_acquired').length > 0) {
        throw new Error('B should not have been granted the key yet');
      }
      return { bRunId, cRunId, releaseA: () => gate(`${key}:a`).open() };
    },
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: nextEpoch });
    dataDir = await mkdtemp(join(tmpdir(), 'wf-lock-runs-'));
    log = [];
    timers = [];
    labels.clear();
    runs.wakesLostFor.clear();
    runs.dead.clear();
    runs.beforeWrite = undefined;
    gates.clear();
    waitingAtGate.clear();
    deliveriesRunning = 0;

    world = createWorld({ dataDir });
    const handler = workflowEntrypoint(CODE);
    world.registerHandler('__wkf_workflow_', async (request) => {
      const { runId } = (await request.clone().json()) as { runId?: string };
      const run = labelOf(runId);
      if (runs.dead.has(run)) return new Response('dropped');
      record(run, 'delivery');
      deliveriesRunning++;
      try {
        return await handler(request);
      } finally {
        deliveriesRunning--;
      }
    });

    // Every event write goes to the log, with what the World answered.
    const create = world.events.create.bind(world.events) as (
      ...args: unknown[]
    ) => Promise<Awaited<ReturnType<World['events']['create']>>>;
    recordedCreate = (async (
      runId: string | null,
      data: { eventType: string },
      params: unknown
    ) => {
      const run = labelOf(runId);
      try {
        const result = await create(runId, data, params);
        record(run, result.event?.eventType ?? data.eventType, {
          handoffs: (result.lockHandoffs ?? []).map((to) => labelOf(to.runId)),
          data: { ...(result.event as { eventData?: object })?.eventData },
        });
        return result;
      } catch (error) {
        if (data.eventType.startsWith('lock_')) {
          record(run, `${data.eventType}:refused`);
        }
        throw error;
      }
    }) as World['events']['create'];
    world.events.create = (async (
      runId: string | null,
      data: { eventType: string },
      params: unknown
    ) => {
      const run = labelOf(runId);
      await runs.beforeWrite?.(run, data.eventType);
      if (runs.dead.has(run)) {
        throw new Error(`${run} never runs again: its write is lost`);
      }
      return (recordedCreate as (...args: unknown[]) => unknown)(
        runId,
        data,
        params
      );
    }) as World['events']['create'];

    // Timers are held for `advance()`; a wake goes out at once, or is lost.
    const send = world.queue.bind(world);
    world.queue = async (name, message, options) => {
      const run = labelOf((message as { runId?: string }).runId);
      const { delaySeconds, ...undelayed } = options ?? {};
      if (delaySeconds) {
        timers.push({
          run,
          dueAt: Date.now() + delaySeconds * 1000,
          send: () => send(name, message, undelayed),
        });
        return { messageId: null };
      }
      if (runs.wakesLostFor.has(run) || runs.dead.has(run)) {
        record(run, 'wake:dropped');
        return { messageId: null };
      }
      record(run, 'wake');
      return send(name, message, options);
    };

    setWorld(world);
    await world.start?.();
  });

  afterEach(async () => {
    for (const each of gates.values()) each.open();
    runs.beforeWrite = undefined;
    nextEpoch = Date.now() + 24 * 60 * 60_000;
    setWorld(undefined);
    await world.close?.();
    vi.useRealTimers();
    await rm(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  return runs;
}
