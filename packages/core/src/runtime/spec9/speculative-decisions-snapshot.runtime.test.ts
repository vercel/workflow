import { type Event, eventIdToSlot, type World } from '@workflow/world';
import { afterEach, assert, expect, it, vi } from 'vitest';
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
import * as background from '../wait-until.js';
import { setWorld } from '../world.js';
import { runWorkflowWithQuickJS } from './quickjs-entrypoint.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

const workflowCode = `const step = globalThis[Symbol.for("WORKFLOW_USE_STEP")];
  const createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
  const warm = step("checkpoint_warm"), finish = step("checkpoint_finish");
  async function workflow() {
    const inbox = createHook({ token: "checkpoint-inbox" });
    let received = 0;
    (async () => { for await (const message of inbox) received++; })();
    for (let i = 0; i < 3; i++) await warm();
    await finish();
    return received;
  }${registerWorkflow()}`;

afterEach(() => {
  setWorld(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// @lat: [[testing#Testing#Speculative decisions#QuickJS snapshot cursor]]
it('restoring a QuickJS snapshot agrees with full replay when a later write crosses its cursor', async () => {
  vi.stubEnv('WORKFLOW_ALLOW_SPECULATIVE_DECISIONS', '1');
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
          const registration = eventsOf(world, 'hook_created')[0];
          assert(registration?.correlationId);
          world.appendOutOfBand({
            runId,
            eventType: 'hook_received',
            correlationId: registration.correlationId,
            eventData: {
              token: 'checkpoint-inbox',
              payload: await dehydrateStepReturnValue(
                'message',
                runId,
                undefined
              ),
            },
          });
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
      allowSpeculativeDecisions: true,
    },
  };
  await world.runUntilIdle();
  expect(await runResult(world)).toBe(0);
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
  ).toBe(true);

  type Snapshots = NonNullable<World['experimental_snapshots']>;
  let saved: Awaited<ReturnType<Snapshots['load']>> = null;
  const snapshots: Snapshots = {
    async save(_id, data, metadata) {
      saved = { data, metadata };
    },
    async load() {
      return saved;
    },
    async delete() {
      saved = null;
    },
  };
  function install(history: Event[]) {
    const backing = new AppendOnlyWorld({});
    backing.seedLog(run, history);
    setWorld({ ...backing.asWorld(), experimental_snapshots: snapshots });
    return backing;
  }
  // A second delivery sees only the prefix. Its handoff can persist the
  // suspended heap without advancing the in-band fence of the first delivery.
  const reader = install(prefix);
  const scheduled = vi.spyOn(background, 'safeWaitUntil');
  await runWorkflowWithQuickJS({
    workflowCode,
    workflowRun: run,
    workflowName: run.workflowName,
    preloadedEvents: prefix,
    preloadedEventsComplete: true,
    preloadedCursor: hook.eventId,
    inlineDeadlineMs: 0,
    continueInNextDelivery: async () => {},
  });
  await Promise.all(scheduled.mock.calls.map(([pending]) => pending));
  expect(reader.creates).toHaveLength(0);

  // The original delivery's marked outcome has now committed. Drive the
  // next delivery twice against exactly these durable events.
  async function finish() {
    const backing = install(history);
    await workflowEntrypoint(workflowCode)(new Request('https://example.test'));
    await backing.deliver(backing.enqueue(ORCHESTRATOR_QUEUE, { runId }));
    return runResult(backing);
  }
  const fromSnapshot = await finish();
  saved = null;
  const fromCold = await finish();
  expect(fromCold).toBe(0);
  expect(fromSnapshot).toBe(fromCold);
});
