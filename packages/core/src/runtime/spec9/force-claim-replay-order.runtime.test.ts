/**
 * A force-claimed hook's rejection is delivered in event-log order.
 *
 * When another run takes a hook's token (`createHook({ experimental_force })`,
 * as an Eve session handoff does), the World writes `hook_disposed` with
 * `forceClaimedBy` into this run's log, out of band. Awaiters of the hook then
 * reject with `HookForceClaimedError`. That rejection decides branches (a
 * `Promise.race` against a step, a `try`/`catch` around the await), so a cold
 * replay must deliver it behind every earlier step result, exactly where the
 * live run saw it. Otherwise the replay takes a different branch than the run
 * that wrote the log, and fails with `CORRUPTED_EVENT_LOG`.
 *
 * Each case injects the takeover at a different point of a live run, then
 * checks the live result and a cold replay of the final log agree.
 */
import { HookNotFoundError } from '@workflow/errors';
import {
  type Event,
  type Hook,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  type WorkflowRun,
  type World,
} from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerStepFunction } from '../../private.js';
import { workflowEntrypoint } from '../../runtime.js';
import {
  dehydrateWorkflowArguments,
  hydrateWorkflowReturnValue,
} from '../../serialization.js';
import { AppendOnlyWorld } from '../../test-support/append-only-world.js';
import { setWorld } from '../world.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const QUEUE = '__wkf_workflow_workflow';
const transform = (name: string) =>
  `;globalThis.__private_workflows = new Map([[${JSON.stringify(name)}, ${name}]]);`;

/** Runs inside a step body, before it returns: lets a case inject mid-step. */
let duringStep: ((label: string) => void) | undefined;
registerStepFunction('fcro_work', async (label: string) => {
  duringStep?.(label);
  await new Promise((resolve) => setTimeout(resolve, 5));
  return `work:${label}`;
});
registerStepFunction('fcro_slow', async (label: string) => {
  duringStep?.(`slow-${label}`);
  await new Promise((resolve) => setTimeout(resolve, 40));
  return `slow:${label}`;
});
registerStepFunction('fcro_handover', async (label: string) => {
  duringStep?.(`handover-${label}`);
  await new Promise((resolve) => setTimeout(resolve, 5));
  return `part${label}`;
});

const HANDOVER = `catch (e) {
      if (!e || e.name !== "HookForceClaimedError") throw e;
      const parts = await Promise.all([handover("1"), handover("2"), handover("3")]);
      log.push("handover:" + parts.join(","));
    }
    return log.join("|");
  }${transform('workflow')}`;

const PRELUDE = `const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const work = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("fcro_work");
  const handover = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("fcro_handover");
  const slow = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("fcro_slow");
  async function workflow() {
    const inbox = createHook({ token: "fcro-inbox" });
    const ctrl = createHook({ token: "fcro-ctrl" });
    const log = [];`;

// A session-style loop: the hooks race a step, so the takeover's rejection
// competes with a step result for the same branch.
const RACE_WORKFLOW = `${PRELUDE}
    try {
      log.push(await work("a"));
      log.push(await Promise.race([
        inbox.then(() => "msg"),
        ctrl.then(() => "ctrl"),
        work("b"),
      ]));
      log.push(await work("c"));
      await inbox;
      log.push("msg");
    } ${HANDOVER}`;

const SEQUENTIAL_WORKFLOW = `${PRELUDE}
    try {
      log.push(await work("a"));
      log.push(await work("b"));
      log.push(await work("c"));
      await inbox;
      log.push("msg");
    } ${HANDOVER}`;

// The hook is first awaited only after the takeover has been read: a step
// result that races it must still win on replay when it came first in the log.
const LATE_AWAIT_WORKFLOW = `${PRELUDE}
    try {
      log.push(await work("a"));
      log.push(await Promise.race([
        slow("b"),
        (async () => { await work("x"); await inbox; return "msg"; })(),
      ]));
      log.push(await work("c"));
    } ${HANDOVER}`;

// Two steps start together; the hook is awaited, against the second one,
// only once the first has finished.
const LATE_RACE_WORKFLOW = `${PRELUDE}
    try {
      const pa = work("a");
      const pb = work("b");
      log.push(await pa);
      log.push(await Promise.race([inbox.then(() => "msg"), pb]));
      log.push(await work("c"));
    } ${HANDOVER}`;

let engine: 'node' | 'quickjs' = 'node';

/** A World view over `world` with `hooks.getByToken` and a pre-create hook. */
function view(
  world: AppendOnlyWorld,
  runId: string,
  beforeCreate?: () => void
): World {
  const base = world.asWorld();
  const create = base.events.create.bind(base.events);
  base.events.create = (async (...args: Parameters<typeof create>) => {
    beforeCreate?.();
    return create(...args);
  }) as typeof create;
  const createBatch = base.events.createBatch?.bind(base.events);
  if (createBatch) {
    base.events.createBatch = async (...args) => {
      for (const _ of args[1]) beforeCreate?.();
      return createBatch(...args);
    };
  }
  (base as { hooks: unknown }).hooks = {
    async getByToken(token: string): Promise<Hook> {
      const created = world.events.find(
        (e) =>
          e.eventType === 'hook_created' &&
          (e as { eventData?: { token?: string } }).eventData?.token === token
      );
      if (!created) throw new HookNotFoundError(token);
      return {
        runId,
        hookId: created.correlationId as string,
        token,
        specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      } as Hook;
    },
  };
  return base;
}

/** Another run takes every hook this run created. */
function forceClaimAll(world: AppendOnlyWorld): void {
  for (const created of world.events.filter(
    (e) => e.eventType === 'hook_created'
  )) {
    const token = (created as { eventData?: { token?: string } }).eventData
      ?.token;
    world.appendOutOfBand({
      eventType: 'hook_disposed',
      correlationId: created.correlationId,
      eventData: {
        token,
        forceClaimedBy: {
          runId: 'wrun_successor',
          hookId: `hook_successor_${token}`,
        },
      },
    } as Partial<Event>);
  }
}

async function outcome(world: AppendOnlyWorld, runId: string) {
  const completed = world.events.find((e) => e.eventType === 'run_completed');
  if (completed) {
    return {
      status: 'completed',
      value: await hydrateWorkflowReturnValue(
        (completed as { eventData?: { output?: Uint8Array } }).eventData
          ?.output as Uint8Array,
        runId,
        undefined,
        []
      ),
    };
  }
  const failed = world.events.find((e) => e.eventType === 'run_failed');
  return {
    status: failed ? 'failed' : 'unfinished',
    value: (failed as { eventData?: { errorCode?: string } } | undefined)
      ?.eventData?.errorCode,
  };
}

type Injection = { beforeWrite: number } | { insideStep: string };

async function liveRun(code: string, injection: Injection) {
  const runId = `wrun_fcro_${Math.random().toString(36).slice(2)}`;
  const world = new AppendOnlyWorld({});
  world.seedRun({
    runId,
    workflowName: 'workflow',
    deploymentId: 'dpl_test',
    status: 'pending',
    executionContext: { workflowVm: engine },
    input: await dehydrateWorkflowArguments([], runId, undefined, []),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as WorkflowRun);
  let injected = false;
  const inject = () => {
    if (injected) return;
    if (!world.events.some((e) => e.eventType === 'hook_created')) return;
    injected = true;
    forceClaimAll(world);
  };
  let writes = 0;
  setWorld(
    view(world, runId, () => {
      writes++;
      if ('beforeWrite' in injection && writes === injection.beforeWrite) {
        inject();
      }
    })
  );
  duringStep = (label) => {
    if ('insideStep' in injection && label === injection.insideStep) inject();
  };
  await workflowEntrypoint(code)(new Request('https://example.test'));
  world.enqueue(QUEUE, { runId, requestedAt: new Date() });
  await world.runUntilIdle(200);
  duringStep = undefined;
  return { world, runId, injected };
}

/** Replay `world`'s log, minus its terminal event, from scratch. */
async function coldReplay(world: AppendOnlyWorld, runId: string, code: string) {
  const cold = new AppendOnlyWorld({});
  const run = await world.asWorld().runs.get(runId);
  cold.seedRun({ ...run, status: 'running' } as WorkflowRun);
  const terminal = world.events.findIndex(
    (e) => e.eventType === 'run_completed' || e.eventType === 'run_failed'
  );
  cold.events.length = 0;
  cold.events.push(...world.events.slice(0, terminal));
  cold.seq = cold.events.length;
  cold.seqInBand = cold.seq;
  setWorld(view(cold, runId));
  await workflowEntrypoint(code)(new Request('https://example.test'));
  await cold.deliver(cold.enqueue(QUEUE, { runId }));
  await cold.runUntilIdle(200);
  return outcome(cold, runId);
}

afterEach(() => {
  setWorld(undefined);
  duringStep = undefined;
  vi.restoreAllMocks();
});

const injections: Injection[] = [
  // Writes 1-2 come before any hook exists.
  ...Array.from({ length: 10 }, (_, i) => ({ beforeWrite: i + 3 })),
  ...['a', 'b', 'c', 'x', 'slow-b'].map((insideStep) => ({ insideStep })),
];

describe.each([
  'node',
  'quickjs',
] as const)('a force-claimed hook replays in log order (%s engine)', (vm) => {
  beforeEach(() => {
    engine = vm;
  });

  describe.each([
    ['racing a step', RACE_WORKFLOW],
    ['awaited after steps', SEQUENTIAL_WORKFLOW],
    ['first awaited after the takeover', LATE_AWAIT_WORKFLOW],
    [
      'first awaited after the takeover, racing a running step',
      LATE_RACE_WORKFLOW,
    ],
  ] as const)('hook %s', (_name, code) => {
    it.for(injections)('takeover at %o', async (injection, { skip }) => {
      const live = await liveRun(code, injection);
      // No hook existed yet, or the run had ended: nothing to take over.
      if (!live.injected) skip();
      const result = await outcome(live.world, live.runId);
      expect(result.status).toBe('completed');
      expect(await coldReplay(live.world, live.runId, code)).toEqual(result);
    });
  });

  it('delivers the rejection behind the step result logged just before it', async () => {
    // The shape a session handoff produced in production: the step wins the
    // race live, and the takeover lands after its result and before the next
    // step starts. Before the fix, a cold replay let the rejection overtake
    // the step result and took the handover branch at once.
    const live = await liveRun(RACE_WORKFLOW, { beforeWrite: 8 });
    expect(live.injected).toBe(true);
    const types = live.world.events.map((e) => e.eventType);
    const disposed = types.indexOf('hook_disposed');
    expect(types.slice(disposed - 1, disposed + 3)).toEqual([
      'step_completed',
      'hook_disposed',
      'hook_disposed',
      'step_started',
    ]);
    const result = await outcome(live.world, live.runId);
    expect(result).toEqual({
      status: 'completed',
      value: 'work:a|work:b|work:c|handover:part1,part2,part3',
    });
    expect(await coldReplay(live.world, live.runId, RACE_WORKFLOW)).toEqual(
      result
    );
  });
});
