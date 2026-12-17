import { QuickJS } from 'quickjs-wasi';
import { assert, describe, expect, it, vi } from 'vitest';
import { deserialize, serialize } from '../serialization/workflow-vm.js';
import { loadCompactTestEngine } from './quickjs-compact-test-engine.js';
import {
  __clearBaselineSnapshotCacheForTests,
  __peekBaselineEntryForTests,
  BASELINE_BUNDLE_FILENAME,
  incrementUlidRandom,
  runQuickJSWorkflow,
  startQuickJSWorkflow,
} from './quickjs-runtime.js';

/** Helper to deserialize the format-prefixed result bytes */
function unwrapResult(result: Uint8Array): unknown {
  return deserialize(result);
}

/**
 * A realistic full event log always begins with run_created (carrying the
 * serialized workflow arguments). Replay invocations require it — the
 * runtime fails loud when other events are present without it.
 */
function runCreatedEvent(run: { runId: string }, args: unknown[] = []) {
  return {
    eventId: 'evnt_run_created',
    runId: run.runId,
    eventType: 'run_created' as const,
    eventData: { input: serialize(args) },
    // Must not be later than any other event in the log — event
    // timestamps drive the VM's monotonic deterministic clock.
    createdAt: new Date('2025-01-01T00:00:00Z'),
  };
}

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    runId: 'wrun_test123',
    deploymentId: 'dpl_test',
    workflowName: 'test-workflow',
    input: undefined,
    status: 'running' as const,
    output: undefined,
    error: undefined,
    completedAt: undefined,
    startedAt: new Date('2025-01-01T00:00:00Z'),
    createdAt: new Date('2025-01-01T00:00:00Z'),
    updatedAt: new Date('2025-01-01T00:00:00Z'),
    specVersion: 2,
    ...overrides,
  };
}

describe('runQuickJSWorkflow', () => {
  it('should run a simple workflow with no steps to completion', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        globalThis.__private_workflows = new Map();
        async function hello() { return 42; }
        hello.workflowId = "workflow//test//hello";
        globalThis.__private_workflows.set("workflow//test//hello", hello);
      `,
      workflowId: 'workflow//test//hello',
      workflowRun: makeRun(),
      events: [],
    });

    expect(result.completed).toBeDefined();
    expect(unwrapResult(result.completed!.result)).toBe(42);
  });

  it('should suspend on first step and return pending operations', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
        async function workflow() {
          var a = await add(10, 7);
          return a;
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });

    expect(result.suspended).toBeDefined();
    expect(result.suspended?.pendingOperations).toHaveLength(1);
    expect(result.suspended?.pendingOperations[0]).toMatchObject({
      type: 'step',
      stepId: 'step//test//add',
    });
    expect(result.suspended?.pendingOperations[0].correlationId).toMatch(
      /^step_[0-9A-Z]{26}$/
    );
  });

  it('preserves a Hook minimum-retention deadline across the VM boundary', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
            token: "retained",
            minRetention: 60000,
          });
          await hook.getConflict();
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      worldCapabilities: { hookRetention: { active: true } },
      events: [],
    });

    expect(result.suspended?.pendingOperations).toContainEqual(
      expect.objectContaining({
        type: 'hook',
        token: 'retained',
        tokenRetentionUntil:
          new Date('2025-01-01T00:00:00Z').getTime() + 60_000,
      })
    );
  });

  it('accepts the deprecated experimental_minRetention alias', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
            token: "retained-alias",
            experimental_minRetention: 60000,
          });
          await hook.getConflict();
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      worldCapabilities: { hookRetention: { active: true } },
      events: [],
    });

    expect(result.suspended?.pendingOperations).toContainEqual(
      expect.objectContaining({
        type: 'hook',
        token: 'retained-alias',
        tokenRetentionUntil:
          new Date('2025-01-01T00:00:00Z').getTime() + 60_000,
      })
    );
  });

  it('rejects both retention names when they disagree', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
            token: "retained-both",
            minRetention: 60000,
            experimental_minRetention: 1000,
          });
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      worldCapabilities: { hookRetention: { active: true } },
      events: [],
    });

    expect(result.failed?.message).toBe(
      '`createHook()` was called with both `minRetention` and `experimental_minRetention` set to different values. `experimental_minRetention` is a deprecated alias for `minRetention`; pass only `minRetention`.'
    );
  });

  it('rejects unsupported Hook retention inside the workflow', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          try {
            globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
              minRetention: 60000,
            });
            return "registered";
          } catch (error) {
            return { name: error.name, fatal: error.fatal };
          }
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });

    assert(result.completed);
    expect(unwrapResult(result.completed.result)).toEqual({
      name: 'FatalError',
      fatal: true,
    });
    expect(result.completed.drainOperations).toBeUndefined();
  });

  it('accepts a Date-like object (getTime only) for minimum retention', async () => {
    // Values that crossed the serde boundary may be Date-like rather than
    // realm-native Date instances — parseDurationToDate accepts them on
    // the node engine, so the VM shim must too.
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
            token: "retained-datelike",
            minRetention: { getTime: function() { return 1234567890; } },
          });
          await hook.getConflict();
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      worldCapabilities: { hookRetention: { active: true } },
      events: [],
    });

    expect(result.suspended?.pendingOperations).toContainEqual(
      expect.objectContaining({
        type: 'hook',
        token: 'retained-datelike',
        tokenRetentionUntil: 1234567890,
      })
    );
  });

  it('rejects minimum retention for webhook Hooks', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
            isWebhook: true,
            minRetention: 60000,
          });
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });

    expect(result.failed?.message).toBe(
      'Webhook hooks do not support `minRetention`. Use a non-webhook `createHook()` with `resumeHook()`.'
    );
  });

  it('should complete after step resolves via full event replay', async () => {
    const code = `
      var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
      async function workflow() { return await add(10, 7); }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    expect(r1.suspended).toBeDefined();
    const stepCid = r1.suspended!.pendingOperations[0].correlationId;

    // Resumption = fresh VM + FULL event log. The workflow re-executes
    // from the top, regenerates the same correlationId (seeded PRNG +
    // fixed ULID timestamp), and the recorded step_completed event
    // resolves the re-created pending promise.
    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'step_created',
          correlationId: stepCid,
          eventData: { stepName: 'step//test//add' },
          createdAt: new Date(),
        },
        {
          eventId: 'evnt_002',
          runId: run.runId,
          eventType: 'step_completed',
          correlationId: stepCid,
          eventData: { result: 17 },
          createdAt: new Date(),
        },
      ],
    });

    expect(unwrapResult(r2.completed!.result)).toBe(17);
  });

  it('should handle multi-step workflows across replay invocations', async () => {
    const code = `
      var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
      async function workflow() {
        var a = await add(10, 7);
        var b = await add(a, 8);
        return b;
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const step1Cid = r1.suspended?.pendingOperations[0]?.correlationId;
    expect(step1Cid).toMatch(/^step_[0-9A-Z]{26}$/);

    const step1Events = [
      runCreatedEvent(run),
      {
        eventId: 'evnt_001',
        runId: run.runId,
        eventType: 'step_created' as const,
        correlationId: step1Cid!,
        eventData: { stepName: 'step//test//add' },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_002',
        runId: run.runId,
        eventType: 'step_completed' as const,
        correlationId: step1Cid!,
        eventData: { result: 17 },
        createdAt: new Date(),
      },
    ];

    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: step1Events,
    });
    // The replayed step 1 is settled (its events exist); only the newly
    // reached step 2 is pending.
    expect(r2.suspended?.pendingOperations).toHaveLength(1);
    const step2Cid = r2.suspended?.pendingOperations[0]?.correlationId;
    expect(step2Cid).toMatch(/^step_[0-9A-Z]{26}$/);
    expect(step2Cid).not.toBe(step1Cid);

    const r3 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        ...step1Events,
        {
          eventId: 'evnt_003',
          runId: run.runId,
          eventType: 'step_created' as const,
          correlationId: step2Cid!,
          eventData: { stepName: 'step//test//add' },
          createdAt: new Date(),
        },
        {
          eventId: 'evnt_004',
          runId: run.runId,
          eventType: 'step_completed' as const,
          correlationId: step2Cid!,
          eventData: { result: 25 },
          createdAt: new Date(),
        },
      ],
    });
    expect(unwrapResult(r3.completed!.result)).toBe(25);
  });

  it('should handle sleep suspension and wake', async () => {
    const code = `
      async function workflow() {
        await globalThis[Symbol.for("WORKFLOW_SLEEP")]("5s");
        return "woke up";
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    expect(r1.suspended).toBeDefined();
    expect(r1.suspended?.pendingOperations[0]).toMatchObject({
      type: 'wait',
    });
    const waitCid = r1.suspended!.pendingOperations[0].correlationId;
    expect(waitCid).toMatch(/^wait_[0-9A-Z]{26}$/);

    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'wait_created',
          correlationId: waitCid,
          eventData: { resumeAt: new Date() },
          createdAt: new Date(),
        },
        {
          eventId: 'evnt_002',
          runId: run.runId,
          eventType: 'wait_completed',
          correlationId: waitCid,
          createdAt: new Date(),
        },
      ],
    });
    expect(unwrapResult(r2.completed!.result)).toBe('woke up');
  });

  it('should handle step failure with try/catch in workflow', async () => {
    const code = `
      var fail = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//fail");
      async function workflow() {
        try { await fail(); return "nope"; }
        catch (e) { return "caught: " + e.message; }
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    expect(r1.suspended).toBeDefined();

    const failStepCid = r1.suspended!.pendingOperations[0].correlationId;

    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'step_failed',
          correlationId: failStepCid,
          eventData: { error: { message: 'boom' } },
          createdAt: new Date(),
        },
      ],
    });
    expect(unwrapResult(r2.completed!.result)).toBe('caught: boom');
  });
});

describe('fresh attribute validation', () => {
  it.each([
    false,
    true,
  ])('keeps validation ahead of step results on replay (async wrapper: %s)', async (asyncWrapper) => {
    const run = makeRun();
    const options = {
      workflowCode: `
        var step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//race");
        var dispatcher = globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")];
        async function setAttributes(changes) { await dispatcher(changes); }
        async function workflow() {
          var pendingStep = step();
          var changes = Array.from({ length: 32 }, function(_, i) {
            return { key: "key" + i, value: "x".repeat(256) };
          });
          var attributePromise = ${asyncWrapper ? 'setAttributes' : 'dispatcher'}(changes);
          var winner;
          try { winner = await Promise.race([pendingStep, attributePromise]); }
          catch (error) { winner = { name: error.name, fatal: error.fatal }; }
          await pendingStep;
          return winner;
        }
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
    };
    const input = runCreatedEvent(run);
    const fresh = await startQuickJSWorkflow({ ...options, events: [input] });
    try {
      assert(fresh.result.suspended);
      expect(fresh.result.suspended.pendingOperations).toHaveLength(1);
      expect(fresh.result.suspended.pendingOperations[0].type).toBe('step');
      const stepCompleted = {
        eventId: 'evnt_race_step',
        runId: run.runId,
        eventType: 'step_completed' as const,
        correlationId:
          fresh.result.suspended.pendingOperations[0].correlationId,
        eventData: { result: serialize('step won') },
        createdAt: run.createdAt,
      };
      const continued = await fresh.continueWithEvents([stepCompleted]);
      const replayed = await runQuickJSWorkflow({
        ...options,
        events: [input, stepCompleted],
      });
      for (const result of [continued, replayed]) {
        assert(result.completed);
        expect(unwrapResult(result.completed.result)).toEqual({
          name: 'FatalError',
          fatal: true,
        });
        expect(result.completed.drainOperations).toBeUndefined();
      }
    } finally {
      fresh.dispose();
    }
  });

  it.each([
    false,
    true,
  ])('checks the exact UTF-8 eventData boundary (reserved flag: %s)', async (allowReservedAttributes) => {
    const changes = Array.from({ length: 29 }, (_, i) => ({
      key: `key${i}`,
      value: i === 28 ? '' : '\u00e9'.repeat(128),
    }));
    const eventData = {
      changes,
      writer: { type: 'workflow' },
      ...(allowReservedAttributes ? { allowReservedAttributes: true } : {}),
    };
    changes[28].value = 'x'.repeat(
      8192 - new TextEncoder().encode(JSON.stringify(eventData)).length
    );
    const run = makeRun();
    const options = {
      workflowCode: `
          async function workflow(changes) {
            try {
              await globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")](changes, {
                allowReservedAttributes: ${allowReservedAttributes},
              });
            } catch (error) {
              return { name: error.name, message: error.message, isError: error instanceof Error };
            }
          }
          globalThis.__private_workflows.set("workflow//test//workflow", workflow);
        `,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
    };
    const accepted = await runQuickJSWorkflow({
      ...options,
      events: [runCreatedEvent(run, [changes])],
    });
    expect(accepted.suspended?.pendingOperations).toHaveLength(1);
    expect(accepted.suspended?.pendingOperations[0]).toMatchObject({
      type: 'attribute',
      changes,
    });

    changes[28].value += 'x';
    const rejected = await runQuickJSWorkflow({
      ...options,
      events: [runCreatedEvent(run, [changes])],
    });
    assert(rejected.completed);
    expect(unwrapResult(rejected.completed.result)).toEqual({
      name: 'FatalError',
      message: expect.stringContaining('received 8193 bytes'),
      isError: true,
    });
    expect(rejected.completed.drainOperations).toBeUndefined();
  });

  it('preserves oversized history and IDs while rejecting fresh writes on replay and live continuation', async () => {
    const run = makeRun();
    const oversized = Array.from({ length: 32 }, (_, i) => ({
      key: `key${i}`,
      value: 'x'.repeat(256),
    }));
    const small = [{ key: 'status', value: 'ok' }];
    const options = {
      workflowCode: `
        var setAttributes = globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")];
        async function workflow(first, oversized) {
          var caught = 0;
          try { await setAttributes(first); } catch (error) { caught++; }
          await setAttributes([{ key: 'status', value: 'ok' }]);
          try { await setAttributes(oversized); } catch (error) { caught++; }
          return caught;
        }
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
    };
    const control = await runQuickJSWorkflow({
      ...options,
      events: [runCreatedEvent(run, [small, oversized])],
    });
    assert(control.suspended);
    const historical = {
      eventId: 'evnt_old_attr',
      runId: run.runId,
      eventType: 'attr_set' as const,
      correlationId: control.suspended.pendingOperations[0].correlationId,
      eventData: { changes: oversized, writer: { type: 'workflow' as const } },
      createdAt: run.createdAt,
    };
    const input = runCreatedEvent(run, [oversized, oversized]);
    const replayed = await runQuickJSWorkflow({
      ...options,
      events: [input, historical],
    });
    const fresh = await startQuickJSWorkflow({ ...options, events: [input] });
    try {
      assert(fresh.result.suspended);
      expect(fresh.result.suspended.pendingOperations).toHaveLength(1);
      expect(fresh.result.suspended).toEqual(replayed.suspended);
      const nextEvent = {
        ...historical,
        eventId: 'evnt_next_attr',
        correlationId:
          fresh.result.suspended.pendingOperations[0].correlationId,
        eventData: { changes: small, writer: { type: 'workflow' as const } },
      };
      expect(nextEvent.correlationId).not.toBe(historical.correlationId);
      const continued = await fresh.continueWithEvents([nextEvent]);
      assert(continued.completed);
      expect(unwrapResult(continued.completed.result)).toBe(2);
      expect(continued.completed.drainOperations).toBeUndefined();

      for (const history of [
        [input, nextEvent],
        [input, historical, nextEvent],
      ]) {
        const result = await runQuickJSWorkflow({
          ...options,
          events: history,
        });
        assert(result.completed);
        expect(unwrapResult(result.completed.result)).toBe(
          history.length === 2 ? 2 : 1
        );
        expect(result.completed.drainOperations).toBeUndefined();
      }
    } finally {
      fresh.dispose();
    }
  });
});

describe('correlationId determinism', () => {
  // Full event replay REQUIRES deterministic correlationIds: every
  // invocation re-executes the workflow from the top and must regenerate
  // the exact same ids so that pending operations re-created by replay
  // match the events recorded by earlier invocations. Identical ids
  // across CONCURRENT invocations of the same run are also load-bearing —
  // both produce the same ids, and the world's per-(runId, correlationId)
  // uniqueness turns the duplicate `events.create` into an
  // EntityConflictError that the entrypoint swallows.
  //
  // Mechanism: a deterministic `__ulidTimestamp` (workflowRun.startedAt)
  // pins the ULID timestamp portion, and the PRNG is seeded with
  // `runId:name:startedAt` so the random portion is identical across
  // invocations of the same run.

  const stepWorkflow = `
    var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
    async function workflow() { return await add(10, 7); }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  const twoStepWorkflow = `
    var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
    async function workflow() {
      var a = await add(10, 7);
      var b = await add(a, 8);
      return b;
    }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  it('produces identical correlationIds for two concurrent first-run invocations', async () => {
    const run = makeRun();
    const [r1, r2] = await Promise.all([
      runQuickJSWorkflow({
        workflowCode: stepWorkflow,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events: [],
      }),
      runQuickJSWorkflow({
        workflowCode: stepWorkflow,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events: [],
      }),
    ]);

    expect(r1.suspended!.pendingOperations[0].correlationId).toBe(
      r2.suspended!.pendingOperations[0].correlationId
    );
  });

  it('produces identical correlationIds for two concurrent replay invocations', async () => {
    const run = makeRun();

    // Drive the workflow to its first suspension to learn step 1's id.
    const r1 = await runQuickJSWorkflow({
      workflowCode: twoStepWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const step1Cid = r1.suspended!.pendingOperations[0].correlationId;

    const events = [
      runCreatedEvent(run),
      {
        eventId: 'evnt_001',
        runId: run.runId,
        eventType: 'step_created' as const,
        correlationId: step1Cid,
        eventData: { stepName: 'step//test//add' },
        createdAt: new Date(),
      },
      {
        eventId: 'evnt_002',
        runId: run.runId,
        eventType: 'step_completed' as const,
        correlationId: step1Cid,
        eventData: { result: 17 },
        createdAt: new Date(),
      },
    ];

    // Two concurrent replays of the same event log must both re-derive
    // the same id for the newly reached step 2.
    const [ra, rb] = await Promise.all([
      runQuickJSWorkflow({
        workflowCode: twoStepWorkflow,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events,
      }),
      runQuickJSWorkflow({
        workflowCode: twoStepWorkflow,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events,
      }),
    ]);

    expect(ra.suspended!.pendingOperations[0].correlationId).toBe(
      rb.suspended!.pendingOperations[0].correlationId
    );
    expect(ra.suspended!.pendingOperations[0].correlationId).not.toBe(step1Cid);
  });

  it('regenerates the same correlationId for an already-recorded step on replay', async () => {
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: stepWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const stepCid = r1.suspended!.pendingOperations[0].correlationId;

    // Replay with only the step_created event (step not yet completed).
    // The re-executed workflow must regenerate the SAME id so the
    // pending op is recognized as already created (hasCreatedEvent) and
    // is not re-dispatched by the entrypoint.
    const r2 = await runQuickJSWorkflow({
      workflowCode: stepWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'step_created',
          correlationId: stepCid,
          eventData: { stepName: 'step//test//add' },
          createdAt: new Date(),
        },
      ],
    });

    expect(r2.suspended).toBeDefined();
    const op = r2.suspended!.pendingOperations[0];
    expect(op.correlationId).toBe(stepCid);
    expect(op.hasCreatedEvent).toBe(true);
  });

  it('produces different correlationIds for different runs', async () => {
    const r1 = await runQuickJSWorkflow({
      workflowCode: stepWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun({ runId: 'wrun_aaa' }),
      events: [],
    });
    const r2 = await runQuickJSWorkflow({
      workflowCode: stepWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun({ runId: 'wrun_bbb' }),
      events: [],
    });

    expect(r1.suspended!.pendingOperations[0].correlationId).not.toBe(
      r2.suspended!.pendingOperations[0].correlationId
    );
  });
});

describe('deterministic replay clock', () => {
  it('moves to a buffered hook timestamp only when claimed, including across restore', async () => {
    const run = makeRun({ executionContext: { quickjsClock: 'delivery' } });
    const options = {
      workflowRun: run,
      workflowId: 'workflow//test//workflow',
      workflowCode: `
        async function workflow() {
          const hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({token:"clock"});
          await globalThis[Symbol.for("WORKFLOW_SLEEP")]("1s");
          const before = Date.now();
          await hook;
          return [before, Date.now()];
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set(workflow.workflowId, workflow);`,
    };
    const session = await startQuickJSWorkflow({
      ...options,
      events: [runCreatedEvent(run)],
    });
    const [hook, wait] = session.result.suspended!.pendingOperations;
    const payloadAt = +run.createdAt + 9000;
    const wakeAt = +run.createdAt + 1000;
    const wake = {
      eventType: 'wait_completed' as const,
      correlationId: wait.correlationId,
      eventId: 'wake',
      runId: run.runId,
      createdAt: new Date(wakeAt),
    };
    try {
      await session.continueWithEvents([
        {
          eventType: 'hook_received',
          correlationId: hook.correlationId,
          eventId: 'payload',
          runId: run.runId,
          createdAt: new Date(payloadAt),
          eventData: { token: 'clock', payload: 1 },
        },
      ]);
      const { data, ...metadata } = session.snapshot();
      expect(metadata.clockMs).toBe(+run.createdAt);
      const restored = await runQuickJSWorkflow({
        ...options,
        events: [wake],
        existingSnapshot: {
          data,
          metadata: {
            ...metadata,
            eventsCursor: 'payload',
            createdAt: new Date(),
          },
        },
      });
      expect(unwrapResult(restored.completed!.result)).toEqual([
        wakeAt,
        payloadAt,
      ]);
      const live = await session.continueWithEvents([wake]);
      expect(unwrapResult(live.completed!.result)).toEqual([wakeAt, payloadAt]);
    } finally {
      session.dispose();
    }
  });

  // Date.now() inside the VM is a host-controlled clock that starts at
  // the run's creation time and advances to each processed event's
  // createdAt — mirroring the node:vm engine. Replay re-executes the
  // workflow from the top, so real wall time would make time appear
  // frozen across sleeps (start == end) and diverge between invocations.

  const sleepTimingWorkflow = `
    async function workflow() {
      var startTime = Date.now();
      await globalThis[Symbol.for("WORKFLOW_SLEEP")]("10s");
      var endTime = Date.now();
      return { startTime: startTime, endTime: endTime };
    }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  it('advances Date.now() across a sleep according to event timestamps', async () => {
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: sleepTimingWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const waitCid = r1.suspended!.pendingOperations[0].correlationId;

    const waitCreatedAt = new Date('2025-01-01T00:00:01Z');
    const waitCompletedAt = new Date('2025-01-01T00:00:11Z');
    const events = [
      runCreatedEvent(run),
      {
        eventId: 'evnt_001',
        runId: run.runId,
        eventType: 'wait_created' as const,
        correlationId: waitCid,
        eventData: { resumeAt: waitCompletedAt },
        createdAt: waitCreatedAt,
      },
      {
        eventId: 'evnt_002',
        runId: run.runId,
        eventType: 'wait_completed' as const,
        correlationId: waitCid,
        createdAt: waitCompletedAt,
      },
    ];

    const r2 = await runQuickJSWorkflow({
      workflowCode: sleepTimingWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events,
    });
    const result = unwrapResult(r2.completed!.result) as {
      startTime: number;
      endTime: number;
    };

    // startTime is observed before any wait events are processed; endTime
    // after wait_completed. The 10s sleep must be visible in the VM clock.
    expect(result.endTime - result.startTime).toBeGreaterThanOrEqual(10_000);
    expect(result.endTime).toBe(+waitCompletedAt);

    // Replaying the identical log again yields identical timestamps.
    const r3 = await runQuickJSWorkflow({
      workflowCode: sleepTimingWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events,
    });
    expect(unwrapResult(r3.completed!.result)).toEqual(result);
  });

  it('does not let a sealed-log noop move the clock', async () => {
    // A noop's createdAt is the SEALER's wall clock, and a seal can happen
    // long after the events at higher positions committed. Feeding it to the
    // clock would make a log whose hole was sealed replay differently from
    // the same log whose hole its own writer filled — and, because the clock
    // is monotonic, would poison every later Date.now() in the run. The
    // node:vm engine gets this from EventsConsumer's noop skip; this pins the
    // same rule for the QuickJS event loop, which advances the clock in its
    // own pass over the log.
    const run = makeRun();

    const probe = await runQuickJSWorkflow({
      workflowCode: sleepTimingWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const waitCid = probe.suspended!.pendingOperations[0].correlationId;

    const waitCreatedAt = new Date('2025-01-01T00:00:01Z');
    const waitCompletedAt = new Date('2025-01-01T00:00:11Z');
    const sealedAt = new Date('2025-01-01T01:00:00Z');

    // The hole sits BETWEEN wait_created and wait_completed, which is where a
    // fanout leaves one: the position was handed out, its writer died, and the
    // events above it committed on their own clocks.
    const withSeal = [
      runCreatedEvent(run),
      {
        eventId: 'evnt_002',
        runId: run.runId,
        eventType: 'wait_created' as const,
        correlationId: waitCid,
        eventData: { resumeAt: waitCompletedAt },
        createdAt: waitCreatedAt,
      },
      {
        eventId: 'evnt_003',
        runId: run.runId,
        eventType: 'noop' as const,
        correlationId: 'noop_00000000000000000000000003',
        eventData: { sealed: true },
        createdAt: sealedAt,
      },
      {
        eventId: 'evnt_004',
        runId: run.runId,
        eventType: 'wait_completed' as const,
        correlationId: waitCid,
        createdAt: waitCompletedAt,
      },
    ];

    const sealed = await runQuickJSWorkflow({
      workflowCode: sleepTimingWorkflow,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: withSeal as never,
    });
    const result = unwrapResult(sealed.completed!.result) as {
      startTime: number;
      endTime: number;
    };

    // The wait completed at its own timestamp, not the seal's.
    expect(result.endTime).toBe(+waitCompletedAt);
    expect(result.endTime).toBeLessThan(+sealedAt);
  });
});

describe('AbortController (hook-backed)', () => {
  it('registers a system hook and surfaces abort requests at suspension', async () => {
    const run = makeRun();
    const result = await runQuickJSWorkflow({
      workflowCode: `
        var slowStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//slow");
        async function workflow() {
          var controller = new AbortController();
          var p = slowStep(controller.signal);
          controller.abort(new Error("stop it"));
          return await p;
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });

    expect(result.suspended).toBeDefined();
    const ops = result.suspended!.pendingOperations;
    const hookOp = ops.find((o) => o.type === 'hook') as any;
    expect(hookOp).toBeDefined();
    expect(hookOp.isSystem).toBe(true);
    expect(hookOp.token).toMatch(/^abrt_/);
    expect(hookOp.abortRequested).toBe(true);
    expect(hookOp.abortPayload).toBeInstanceOf(Uint8Array);
    // The aborted signal was serialized into the step input by symbol.
    const stepOp = ops.find((o) => o.type === 'step');
    expect(stepOp).toBeDefined();
  });

  it('delivers a recorded abort to the signal on replay', async () => {
    const code = `
      var checkStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//check");
      async function workflow() {
        var controller = new AbortController();
        var observed = [];
        controller.signal.addEventListener("abort", function() {
          observed.push("listener:" + (controller.signal.reason && controller.signal.reason.message));
        });
        await checkStep(1);
        // On replay, the recorded hook_received flips the signal during
        // event processing, so this abort() is a no-op.
        controller.abort(new Error("stop it"));
        return {
          aborted: controller.signal.aborted,
          reason: controller.signal.reason && controller.signal.reason.message,
          observed: observed,
        };
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const ops1 = r1.suspended!.pendingOperations;
    const hookOp = ops1.find((o) => o.type === 'hook') as any;
    const stepOp = ops1.find((o) => o.type === 'step') as any;

    // Simulate the entrypoint having recorded step completion, the hook
    // creation, and the abort (hook_received with serialized payload from
    // a prior invocation's abortPayload).
    const { serialize } = await import('../serialization/workflow-vm.js');
    const abortPayload = serialize({
      aborted: true,
      reason: new Error('stop it'),
    });

    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'hook_created',
          correlationId: hookOp.correlationId,
          eventData: { token: hookOp.token, isWebhook: false, isSystem: true },
          createdAt: new Date('2025-01-01T00:00:01Z'),
        },
        {
          eventId: 'evnt_002',
          runId: run.runId,
          eventType: 'step_created',
          correlationId: stepOp.correlationId,
          eventData: { stepName: 'step//test//check' },
          createdAt: new Date('2025-01-01T00:00:02Z'),
        },
        {
          eventId: 'evnt_003',
          runId: run.runId,
          eventType: 'step_completed',
          correlationId: stepOp.correlationId,
          eventData: { result: 1 },
          createdAt: new Date('2025-01-01T00:00:03Z'),
        },
        {
          eventId: 'evnt_004',
          runId: run.runId,
          eventType: 'hook_received',
          correlationId: hookOp.correlationId,
          eventData: { token: hookOp.token, payload: abortPayload },
          createdAt: new Date('2025-01-01T00:00:04Z'),
        },
      ],
    });

    const value = unwrapResult(r2.completed!.result) as {
      aborted: boolean;
      reason?: string;
      observed: string[];
    };
    expect(value.aborted).toBe(true);
    expect(value.reason).toBe('stop it');
    expect(value.observed).toEqual(['listener:stop it']);
  });

  it('leaves system-hook cleanup to run termination', async () => {
    const code = `
      var checkStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//check");
      async function workflow() {
        // Never aborted or explicitly disposed: run termination cleans it up.
        var controller = new AbortController();
        await checkStep(1);
        return controller.signal.aborted;
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const hookOp = r1.suspended!.pendingOperations.find(
      (o) => o.type === 'hook'
    ) as any;
    const stepOp = r1.suspended!.pendingOperations.find(
      (o) => o.type === 'step'
    ) as any;
    expect(hookOp.isSystem).toBe(true);
    expect(hookOp.token).toBeTruthy();

    // Replay with the hook durably created and the step done, so the workflow
    // returns and the drain runs.
    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'hook_created',
          correlationId: hookOp.correlationId,
          eventData: { token: hookOp.token, isWebhook: false, isSystem: true },
          createdAt: new Date('2025-01-01T00:00:01Z'),
        },
        {
          eventId: 'evnt_002',
          runId: run.runId,
          eventType: 'step_created',
          correlationId: stepOp.correlationId,
          eventData: { stepName: 'step//test//check' },
          createdAt: new Date('2025-01-01T00:00:02Z'),
        },
        {
          eventId: 'evnt_003',
          runId: run.runId,
          eventType: 'step_completed',
          correlationId: stepOp.correlationId,
          eventData: { output: serialize(1) },
          createdAt: new Date('2025-01-01T00:00:03Z'),
        },
      ],
    });

    expect(r2.completed).toBeDefined();
    expect(r2.completed!.drainOperations).toBeUndefined();
  });

  it('AbortSignal statics work in the VM', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          var pre = AbortSignal.abort(new Error("pre"));
          var composite = AbortSignal.any([pre]);
          var live = new AbortController();
          var mixed = AbortSignal.any([live.signal]);
          live.abort(new Error("live"));
          var timeoutThrew = false;
          try { AbortSignal.timeout(1000); } catch (e) { timeoutThrew = true; }
          return {
            pre: pre.aborted && pre.reason.message,
            composite: composite.aborted && composite.reason.message,
            mixed: mixed.aborted && mixed.reason.message,
            timeoutThrew: timeoutThrew,
          };
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });

    // The workflow aborts a live controller, so it suspends with the abort
    // request pending... unless it completes first — the return happens
    // synchronously after abort(), so the workflow completes and the
    // abort request is moot. Either outcome must expose the values.
    expect(result.completed).toBeDefined();
    const value = unwrapResult(result.completed!.result) as any;
    expect(value.pre).toBe('pre');
    expect(value.composite).toBe('pre');
    expect(value.mixed).toBe('live');
    expect(value.timeoutThrew).toBe(true);
  });

  it('supports instanceof AbortSignal for workflow signals', async () => {
    const result = await runQuickJSWorkflow({
      workflowCode: `
        async function workflow() {
          var local = new AbortController();
          var ctorError;
          try { new AbortSignal(); } catch (e) { ctorError = e; }
          var callError;
          try { AbortSignal(); } catch (e) { callError = e; }
          return {
            local: local.signal instanceof AbortSignal,
            abort: AbortSignal.abort() instanceof AbortSignal,
            any: AbortSignal.any([local.signal]) instanceof AbortSignal,
            plainObject: ({}) instanceof AbortSignal,
            ctorTypeError: ctorError instanceof TypeError,
            ctorMessage: ctorError && ctorError.message,
            callTypeError: callError instanceof TypeError,
            typeofAbortSignal: typeof AbortSignal,
          };
        }
        workflow.workflowId = "workflow//test//workflow";
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });

    expect(result.completed).toBeDefined();
    expect(unwrapResult(result.completed!.result)).toEqual({
      local: true,
      abort: true,
      any: true,
      plainObject: false,
      ctorTypeError: true,
      ctorMessage: 'Illegal constructor',
      callTypeError: true,
      typeofAbortSignal: 'function',
    });
  });
});

describe('hook payload buffering', () => {
  it('buffers payloads containing String.replace special patterns verbatim', async () => {
    // Regression: the buffered-payload path injects the JSON-serialized
    // payload via String.replace('%PAYLOAD%', ...). With a string
    // replacement, `$&`/`$'`/"$\`" sequences in the payload would be
    // expanded as replacement patterns, corrupting the injected code.
    const code = `
      var prime = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//prime");
      async function workflow() {
        var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "tok" });
        // Await a step first so the hook payload arrives with no resolver
        // registered and takes the buffered path.
        await prime(1);
        var payload = await hook;
        return payload;
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const ops = r1.suspended!.pendingOperations;
    const stepCid = ops.find((o) => o.type === 'step')!.correlationId;
    const hookCid = ops.find((o) => o.type === 'hook')!.correlationId;

    const trickyPayload = { msg: "$& $' $` $1 $$", nested: { v: '$&' } };
    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'hook_created',
          correlationId: hookCid,
          eventData: { token: 'tok', isWebhook: false },
          createdAt: new Date('2025-01-01T00:00:01Z'),
        },
        {
          eventId: 'evnt_002',
          runId: run.runId,
          eventType: 'step_created',
          correlationId: stepCid,
          eventData: { stepName: 'step//test//prime' },
          createdAt: new Date('2025-01-01T00:00:02Z'),
        },
        // The hook payload lands BEFORE the step completes, so no
        // resolver exists yet and the payload is buffered in the VM heap.
        {
          eventId: 'evnt_003',
          runId: run.runId,
          eventType: 'hook_received',
          correlationId: hookCid,
          eventData: { payload: trickyPayload },
          createdAt: new Date('2025-01-01T00:00:03Z'),
        },
        {
          eventId: 'evnt_004',
          runId: run.runId,
          eventType: 'step_completed',
          correlationId: stepCid,
          eventData: { result: 1 },
          createdAt: new Date('2025-01-01T00:00:04Z'),
        },
      ],
    });

    expect(r2.completed).toBeDefined();
    expect(unwrapResult(r2.completed!.result)).toEqual(trickyPayload);
  });

  it('marks a hook created from a payload processed before the hook existed', async () => {
    // A peer invocation already wrote h1's hook_created and payload while
    // this VM had not reached createHook. The payload is buffered on the
    // first scan and skipped as processed on the second, both before h1
    // exists; only the third scan, after h0's conflict unblocks the
    // workflow, can mark h1 created. A re-scan must not stop visiting the
    // payload before then, or the host would record h1's creation again.
    const code = `
      var s = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//s");
      var createHook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")];
      async function workflow() {
        await s("x");
        var h0 = createHook({ token: "t0" });
        try { await h0; } catch (e) {}
        var h1 = createHook({ token: "t1" });
        var v = await h1;
        await s("end");
        return v;
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();
    const session = await startQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)] as never,
    });
    try {
      assert(session.result.suspended);
      const stepCid =
        session.result.suspended.pendingOperations[0].correlationId;
      const h0 = `hook_${incrementUlidRandom(stepCid.slice('step_'.length))}`;
      const h1 = `hook_${incrementUlidRandom(h0.slice('hook_'.length))}`;
      let seconds = 0;
      const event = (
        eventType: string,
        correlationId: string,
        eventData: object
      ) => ({
        eventId: `evnt_${++seconds}`,
        runId: run.runId,
        eventType,
        correlationId,
        eventData,
        createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, seconds)),
      });
      await session.continueWithEvents([
        event('step_created', stepCid, { stepName: 'step//test//s' }),
        event('hook_created', h1, { token: 't1' }),
      ] as never);
      const result = await session.continueWithEvents([
        event('hook_received', h1, { payload: serialize('P') }),
        event('hook_conflict', h0, { token: 't0' }),
        event('step_completed', stepCid, { result: serialize('X') }),
      ] as never);
      assert(result.suspended);
      const hook = result.suspended.pendingOperations.find(
        (op) => op.correlationId === h1
      );
      // Created and payload consumed: the hook needs nothing from the host.
      expect(hook).toBeUndefined();
      expect(result.suspended.pendingOperations.map((op) => op.type)).toEqual([
        'step',
      ]);
    } finally {
      session.dispose();
    }
  });
});

describe('hook_conflict on a forced hook', () => {
  // The workflow forces a token and reports how its awaiter and getConflict()
  // settle. What the hook_conflict carries decides between a catchable
  // conflict and a fatal misconfiguration; mirrors the node:vm test in
  // workflow/hook.test.ts.
  const code = `
    async function workflow() {
      var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({
        token: "shared",
        experimental_force: true,
      });
      var awaited;
      try {
        await hook;
        awaited = "resolved";
      } catch (error) {
        awaited = { name: error.name, fatal: !!error.fatal, conflictingRunId: error.conflictingRunId };
      }
      var conflict;
      try {
        var run = await hook.getConflict();
        conflict = run ? { runId: run.runId } : null;
      } catch (error) {
        // Without the workflow class registry (not loaded in this bare VM)
        // there is no Run handle to resolve with, so getConflict() rejects
        // with the same error the awaiter got.
        conflict = { name: error.name, fatal: !!error.fatal };
      }
      return { awaited: awaited, conflict: conflict };
    }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  async function runWithConflict(eventData: Record<string, unknown>) {
    const run = makeRun();
    const first = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      worldCapabilities: { hookForceClaim: true },
      events: [],
    });
    const hookOp = first.suspended!.pendingOperations.find(
      (o) => o.type === 'hook'
    )!;
    expect(hookOp).toMatchObject({ token: 'shared', force: true });
    const second = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      worldCapabilities: { hookForceClaim: true },
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'hook_conflict',
          correlationId: hookOp.correlationId,
          eventData: { token: 'shared', ...eventData },
          createdAt: new Date('2025-01-01T00:00:01Z'),
        },
      ],
    });
    expect(second.completed).toBeDefined();
    return unwrapResult(second.completed!.result) as {
      awaited: unknown;
      conflict: unknown;
    };
  }

  it('is a FatalError when unmarked: the World does not implement forcing', async () => {
    const out = await runWithConflict({ conflictingRunId: 'wrun_victim' });
    expect(out.awaited).toEqual({
      name: 'FatalError',
      fatal: true,
      conflictingRunId: undefined,
    });
    expect(out.conflict).toEqual({ name: 'FatalError', fatal: true });
  });

  it.each([
    'victim-spec-version',
  ] as const)('stays an ordinary HookConflictError when the World declined on purpose (%s)', async (forceRefusedReason) => {
    // The run holding the token predates involuntary disposal, so the World
    // would not take it: the caller gets
    // the everyday conflict and the owning run's handle, exactly as without
    // `experimental_force`.
    const out = await runWithConflict({
      conflictingRunId: 'wrun_legacy_victim',
      forceRefusedReason,
    });
    expect(out.awaited).toEqual({
      name: 'HookConflictError',
      fatal: false,
      conflictingRunId: 'wrun_legacy_victim',
    });
    expect(out.conflict).toEqual({ name: 'HookConflictError', fatal: false });
  });
});

describe('sealed (encp) hook payloads', () => {
  it('opens a payload sealed to the run public key, as cross-deployment resumeHook writes it', async () => {
    // Regression: on Vercel, `resumeHook()` seals hook payloads to the
    // target run's published X25519 public key (`encp`) instead of
    // symmetric `encr`. The QuickJS engine resolved only the bare
    // symmetric key, so the first sealed payload failed to open and the
    // run wedged right after hook_received (every hook e2e timed out).
    // The engine must resolve the run's FULL capability, like the
    // node:vm engine's memoizeEncryptionKey does.
    const { dehydrateStepReturnValue, sealTo } = await import(
      '../serialization.js'
    );
    const { deriveRunKeyPair } = await import('../sealed-box.js');
    const { deriveRunPayloadKeys } = await import(
      '../serialization/encryption.js'
    );

    const code = `
      async function workflow() {
        var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "tok" });
        var payload = await hook;
        return payload;
      }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();

    // First invocation: workflow suspends awaiting the hook.
    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const hookCid = r1.suspended!.pendingOperations.find(
      (o) => o.type === 'hook'
    )!.correlationId;

    // Seal the payload exactly as a cross-deployment resumeHook does:
    // dehydrate with a SealTarget built from the run's public key.
    const material = new Uint8Array(32).fill(7);
    const { publicKey } = await deriveRunKeyPair(material);
    const payload = { approved: true, note: 'sealed round-trip' };
    const sealedPayload = await dehydrateStepReturnValue(
      payload,
      run.runId,
      sealTo(publicKey),
      [],
      globalThis,
      false
    );
    expect(sealedPayload).toBeInstanceOf(Uint8Array);

    // Replay with the hook_received carrying the sealed payload. The
    // runtime holds the run's full capability derived from the same key
    // material — it must open the sealed envelope.
    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      encryptionKey: await deriveRunPayloadKeys(material),
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'hook_created',
          correlationId: hookCid,
          eventData: { token: 'tok', isWebhook: false },
          createdAt: new Date('2025-01-01T00:00:01Z'),
        },
        {
          eventId: 'evnt_002',
          runId: run.runId,
          eventType: 'hook_received',
          correlationId: hookCid,
          eventData: { payload: sealedPayload },
          createdAt: new Date('2025-01-01T00:00:02Z'),
        },
      ],
    });

    expect(r2.completed).toBeDefined();
    expect(unwrapResult(r2.completed!.result)).toEqual(payload);
  });
});

describe('global surface parity', () => {
  const runToCompletion = async (body: string) => {
    const code = `
      async function workflow() { ${body} }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();
    const result = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    return result;
  };

  it('crypto.randomUUID and getRandomValues are present and deterministic across invocations', async () => {
    const body = `
      var bytes = crypto.getRandomValues(new Uint8Array(8));
      return { uuid: crypto.randomUUID(), bytes: Array.from(bytes) };
    `;
    const r1 = await runToCompletion(body);
    const r2 = await runToCompletion(body);
    expect(r1.completed).toBeDefined();
    const v1 = unwrapResult(r1.completed!.result) as any;
    const v2 = unwrapResult(r2.completed!.result) as any;
    // Replay determinism: same seeded PRNG → identical values on every
    // invocation of the same run.
    expect(v1.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(v2.uuid).toBe(v1.uuid);
    expect(v2.bytes).toEqual(v1.bytes);
  });

  it('crypto.subtle methods throw with step-function guidance', async () => {
    const result = await runToCompletion(`
      try {
        await crypto.subtle.digest("SHA-256", new Uint8Array(1));
        return { threw: false };
      } catch (e) {
        return { threw: true, name: e.name, message: e.message };
      }
    `);
    const value = unwrapResult(result.completed!.result) as any;
    expect(value.threw).toBe(true);
    expect(value.message).toContain('step function');
  });

  it.each([
    ['getReader()', 'res.body.getReader();'],
    ['for await', 'for await (const _ of res.body) {}'],
  ])('reading response.body with %s throws', async (_label, read) => {
    const result = await runToCompletion(`
      const res = new Response("Hello, world!");
      try {
        ${read}
        return { threw: false };
      } catch (e) {
        return { threw: true, message: e.message };
      }
    `);
    const value = unwrapResult(result.completed!.result) as any;
    expect(value.threw).toBe(true);
    expect(value.message).toContain('not available inside a workflow function');
  });

  it('process.env is present (frozen copy, matching the node engine)', async () => {
    const result = await runToCompletion(`
      return {
        hasProcess: typeof process === "object",
        envIsObject: typeof process.env === "object",
        frozen: Object.isFrozen(process.env),
      };
    `);
    expect(unwrapResult(result.completed!.result)).toEqual({
      hasProcess: true,
      envIsObject: true,
      frozen: true,
    });
  });

  it('Intl constructors and explicit-locale toLocale* calls throw loudly instead of diverging silently', async () => {
    const result = await runToCompletion(`
      var out = {};
      try { new Intl.NumberFormat("de-DE"); out.intl = "no-throw"; }
      catch (e) { out.intl = e.message.indexOf("ICU") !== -1 ? "threw" : e.message; }
      try { (1234.5).toLocaleString("de-DE"); out.number = "no-throw"; }
      catch (e) { out.number = "threw"; }
      try { new Date(0).toLocaleDateString("de-DE"); out.date = "no-throw"; }
      catch (e) { out.date = "threw"; }
      try { "a".localeCompare("b", "de-DE"); out.compare = "no-throw"; }
      catch (e) { out.compare = "threw"; }
      // No-argument forms keep working with the engine default.
      out.plain = (1234.5).toLocaleString();
      out.plainCompare = "a".localeCompare("b");
      return out;
    `);
    const value = unwrapResult(result.completed!.result) as any;
    expect(value.intl).toBe('threw');
    expect(value.number).toBe('threw');
    expect(value.date).toBe('threw');
    expect(value.compare).toBe('threw');
    expect(typeof value.plain).toBe('string');
    expect(value.plainCompare).toBeLessThan(0);
  });
});

describe('QuickJS replay claims', () => {
  const workflowId = 'workflow//test//workflow';
  const workflowCode = `
    var step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
    globalThis.__private_workflows.set("${workflowId}", async function workflow() {
      return await step(1);
    });
  `;

  it.each([
    'initial',
    'continuation',
  ])('rejects the wrong step before delivering its result (%s)', async (mode) => {
    const run = makeRun();
    const initial = {
      workflowCode,
      workflowId,
      workflowRun: run,
      events: [runCreatedEvent(run)],
    };
    const session = await startQuickJSWorkflow(initial);
    try {
      const correlationId =
        session.result.suspended!.pendingOperations[0].correlationId;
      const events = [
        {
          eventType: 'step_created',
          eventId: 'wrong',
          eventData: { stepName: 'step//test//other' },
        },
        {
          eventType: 'step_completed',
          eventId: 'outcome',
          eventData: { result: 999 },
        },
      ].map((event) => ({
        ...event,
        runId: run.runId,
        correlationId,
        createdAt: new Date(),
      }));
      const replay =
        mode === 'initial'
          ? runQuickJSWorkflow({
              ...initial,
              events: [...initial.events, ...events] as never,
            })
          : session.continueWithEvents(events as never);
      await expect(replay).rejects.toMatchObject({
        name: 'ReplayDivergenceError',
        eventId: 'wrong',
      });
    } finally {
      session.dispose();
    }
  });

  it('validates a wait completion against the recorded creation across turns', async () => {
    const run = makeRun();
    const session = await startQuickJSWorkflow({
      workflowCode: `globalThis.__private_workflows.set("${workflowId}", async function workflow() {
        await globalThis[Symbol.for("WORKFLOW_SLEEP")]("1s");
      });`,
      workflowId,
      workflowRun: run,
      events: [runCreatedEvent(run)],
      requireEventClaims: true,
    });
    const correlationId =
      session.result.suspended!.pendingOperations[0].correlationId;
    const createdAt = new Date('2025-01-01T00:00:01Z');
    const resumeAt = new Date(+createdAt + 5000);
    const common = { correlationId, createdAt, runId: run.runId };
    try {
      const pending = await session.continueWithEvents([
        {
          ...common,
          eventType: 'wait_created',
          eventId: 'created',
          eventData: { resumeAt },
        },
      ]);
      expect(pending.suspended?.pendingOperations[0]).toMatchObject({
        resumeAt: resumeAt.toISOString(),
      });
      await expect(
        session.continueWithEvents([
          {
            ...common,
            eventType: 'wait_completed',
            eventId: 'wrong-time',
            eventData: { resumeAt: createdAt },
          },
        ])
      ).rejects.toMatchObject({
        name: 'ReplayDivergenceError',
        eventId: 'wrong-time',
      });
    } finally {
      session.dispose();
    }
  });

  it('checks a changed name even after a valid creation in the same batch', async () => {
    const run = makeRun();
    const session = await startQuickJSWorkflow({
      workflowCode,
      workflowId,
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    try {
      const correlationId =
        session.result.suspended!.pendingOperations[0].correlationId;
      const common = { correlationId, runId: run.runId, createdAt: new Date() };
      await expect(
        session.continueWithEvents([
          {
            ...common,
            eventType: 'step_created',
            eventId: 'valid',
            eventData: { stepName: 'step//test//add' },
          },
          {
            ...common,
            eventType: 'step_started',
            eventId: 'wrong',
            eventData: { stepName: 'step//test//other', attempt: 1 },
          },
        ] as never)
      ).rejects.toMatchObject({
        name: 'ReplayDivergenceError',
        eventId: 'wrong',
      });
    } finally {
      session.dispose();
    }
  });

  it('rejects a wait completion targeting a step resolver', async () => {
    const run = makeRun();
    const session = await startQuickJSWorkflow({
      workflowCode,
      workflowId,
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    try {
      const correlationId =
        session.result.suspended!.pendingOperations[0].correlationId;
      await expect(
        session.continueWithEvents([
          {
            eventType: 'wait_completed',
            eventId: 'wrong-family',
            runId: run.runId,
            correlationId,
            createdAt: new Date(),
          },
        ])
      ).rejects.toMatchObject({
        name: 'ReplayDivergenceError',
        eventId: 'wrong-family',
      });
    } finally {
      session.dispose();
    }
  });

  it('rejects a tracked event without a correlation id', async () => {
    const run = makeRun();
    await expect(
      runQuickJSWorkflow({
        workflowCode,
        workflowId,
        workflowRun: run,
        events: [
          runCreatedEvent(run),
          {
            eventId: 'missing',
            eventType: 'step_started',
            runId: run.runId,
            createdAt: new Date(),
            eventData: { attempt: 1 },
          },
        ] as never,
      })
    ).rejects.toMatchObject({
      name: 'ReplayDivergenceError',
      eventId: 'missing',
    });
  });

  it('does not let an orphan mask an already thrown workflow error', async () => {
    const run = makeRun();
    const result = await runQuickJSWorkflow({
      workflowCode: workflowCode.replace(
        'return await step(1);',
        'throw new Error("user failure");'
      ),
      workflowId,
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'orphan',
          eventType: 'step_created',
          correlationId: 'step_missing',
          runId: run.runId,
          createdAt: new Date(),
          eventData: { stepName: 'step//test//add' },
        },
      ] as never,
    });
    expect(result.failed?.message).toBe('user failure');
  });
});

describe('VM snapshot/restore', () => {
  const twoStepCode = `
    var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
    async function workflow() {
      var a = await add(10, 7);
      var b = await add(a, 8);
      return b;
    }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  async function suspendFresh(run: ReturnType<typeof makeRun>) {
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const session = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    expect(session.result.suspended).toBeDefined();
    return session;
  }

  function stepEvents(
    run: { runId: string },
    cid: string,
    result: number,
    idPrefix: string
  ) {
    return [
      {
        eventId: `${idPrefix}_created`,
        runId: run.runId,
        eventType: 'step_created' as const,
        correlationId: cid,
        eventData: { stepName: 'step//test//add' },
        createdAt: new Date('2025-01-01T00:00:01Z'),
      },
      {
        eventId: `${idPrefix}_completed`,
        runId: run.runId,
        eventType: 'step_completed' as const,
        correlationId: cid,
        eventData: { result },
        createdAt: new Date('2025-01-01T00:00:02Z'),
      },
    ];
  }

  it('inspects hooks, suspends again and drains to completion without compiling guest source', async () => {
    const run = makeRun();
    const session = await suspendFresh(run);
    const evaluate = vi.spyOn(QuickJS.prototype, 'evalCode');
    try {
      expect(session.openHooks()).toEqual([]);
      const first =
        session.result.suspended!.pendingOperations[0].correlationId;
      const next = await session.continueWithEvents(
        stepEvents(run, first, 17, 'first')
      );
      const second = next.suspended!.pendingOperations[0].correlationId;
      const final = await session.continueWithEvents(
        stepEvents(run, second, 25, 'second')
      );
      expect(unwrapResult(final.completed!.result)).toBe(25);
      expect(evaluate).not.toHaveBeenCalled();
    } finally {
      evaluate.mockRestore();
      session.dispose();
    }
  });

  it.each([
    'claim',
    'projectPending',
  ])('upgrades a snapshot missing the %s helper', async (missing) => {
    const run = makeRun();
    const session = await suspendFresh(run);
    const cid = session.result.suspended!.pendingOperations[0].correlationId;
    const snapshot = QuickJS.prototype.snapshotBytes;
    const capture = vi
      .spyOn(QuickJS.prototype, 'snapshotBytes')
      .mockImplementationOnce(function (this: QuickJS) {
        // Simulate an older guest table, preserving the other helper set.
        this.evalCode(`delete globalThis.__replayHelpers.sourceHash;
        delete globalThis.__replayHelpers.${missing};`).dispose();
        return snapshot.call(this);
      });
    let saved: ReturnType<typeof session.snapshot>;
    try {
      saved = session.snapshot();
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      capture.mockRestore();
      session.dispose();
    }
    const { data, ...metadata } = saved;
    const restored = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: stepEvents(run, cid, 17, 'first'),
      requireEventClaims: true,
      existingSnapshot: {
        data,
        metadata: {
          ...metadata,
          eventsCursor: 'cursor_1',
          createdAt: new Date(),
        },
      },
    });
    try {
      const second =
        restored.result.suspended!.pendingOperations[0].correlationId;
      const final = await restored.continueWithEvents(
        stepEvents(run, second, 25, 'second')
      );
      expect(unwrapResult(final.completed!.result)).toBe(25);
    } finally {
      restored.dispose();
    }
  });

  it('restores a snapshot and resumes at the suspension point', async () => {
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();
    const s1 = await suspendFresh(run);
    const step1Cid = s1.result.suspended!.pendingOperations[0].correlationId;
    const captured = s1.snapshot();
    s1.dispose();
    expect(captured.data).toBeInstanceOf(Uint8Array);
    expect(captured.data.byteLength).toBeGreaterThan(1000);
    expect(captured.rngDraws).toBeGreaterThan(0);
    // The capture carries everything a restore needs to stay
    // deterministic: the serde capture-root token, the ULID
    // continuation state, the clock high-water mark, and the exact
    // engine build the heap image came from.
    expect(captured.serdeRootPtr).toEqual(expect.any(Number));
    expect(captured.lastUlid).toMatch(/^[0-9A-Z]{26}$/);
    expect(captured.clockMs).toBeGreaterThan(0);
    expect(captured.engineVersion).toMatch(/^\d+\.\d+\.\d+/);

    // Restore in a "fresh process": only the delta events are supplied.
    // Persisted snapshots are views inside a frame, not standalone buffers.
    const frame = new Uint8Array(captured.data.byteLength + 31).fill(0xff);
    frame.set(captured.data, 17);
    const view = frame.subarray(17, 17 + captured.data.byteLength);
    const s2 = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: stepEvents(run, step1Cid, 17, 'evnt_s1'),
      existingSnapshot: {
        data: view,
        metadata: {
          eventsCursor: 'cursor_1',
          createdAt: new Date(),
          rngDraws: captured.rngDraws,
          lastUlid: captured.lastUlid,
          serdeRootPtr: captured.serdeRootPtr,
          clockMs: captured.clockMs,
          engineVersion: captured.engineVersion,
        },
      },
    });
    expect(s2.result.suspended).toBeDefined();
    const step2Cid = s2.result.suspended!.pendingOperations[0].correlationId;
    expect(step2Cid).toMatch(/^step_[0-9A-Z]{26}$/);
    expect(step2Cid).not.toBe(step1Cid);

    // Feed step 2's completion into the restored live VM.
    const final = await s2.continueWithEvents(
      stepEvents(run, step2Cid, 25, 'evnt_s2')
    );
    expect(unwrapResult(final.completed!.result)).toBe(25);
    s2.dispose();
    expect(Buffer.compare(view, captured.data)).toBe(0);
  });

  it('produces identical post-restore correlationIds for concurrent resumes from the same snapshot', async () => {
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();
    const s1 = await suspendFresh(run);
    const step1Cid = s1.result.suspended!.pendingOperations[0].correlationId;
    const captured = s1.snapshot();
    s1.dispose();

    const delta = stepEvents(run, step1Cid, 17, 'evnt_s1');
    const meta = {
      eventsCursor: 'cursor_1',
      createdAt: new Date(),
      rngDraws: captured.rngDraws,
      lastUlid: captured.lastUlid,
      serdeRootPtr: captured.serdeRootPtr,
      clockMs: captured.clockMs,
      engineVersion: captured.engineVersion,
    };
    const [ra, rb] = await Promise.all([
      startQuickJSWorkflow({
        workflowCode: twoStepCode,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events: delta,
        existingSnapshot: { data: captured.data, metadata: meta },
      }),
      startQuickJSWorkflow({
        workflowCode: twoStepCode,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events: delta,
        existingSnapshot: { data: captured.data, metadata: meta },
      }),
    ]);
    expect(ra.result.suspended!.pendingOperations[0].correlationId).toBe(
      rb.result.suspended!.pendingOperations[0].correlationId
    );
    ra.dispose();
    rb.dispose();
  });

  it('post-restore correlationIds equal the no-snapshot run (position-based fast-forward)', async () => {
    // The definitive dedup property: an invocation restored from a
    // snapshot and an invocation that full-replayed from scratch must
    // generate the SAME id for the same logical step — otherwise a queue
    // redelivery straddling a snapshot save double-executes the step.
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();

    // No-snapshot reference: full replay past step 1.
    const s1 = await suspendFresh(run);
    const step1Cid = s1.result.suspended!.pendingOperations[0].correlationId;
    const captured = s1.snapshot();
    s1.dispose();
    const reference = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        ...stepEvents(run, step1Cid, 17, 'evnt_s1'),
      ],
    });
    const referenceStep2Cid =
      reference.result.suspended!.pendingOperations[0].correlationId;
    reference.dispose();

    // Snapshot-restored invocation reaching the same logical step.
    const restored = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: stepEvents(run, step1Cid, 17, 'evnt_s1'),
      existingSnapshot: {
        data: captured.data,
        metadata: {
          eventsCursor: 'cursor_1',
          createdAt: new Date(),
          rngDraws: captured.rngDraws,
          lastUlid: captured.lastUlid,
          serdeRootPtr: captured.serdeRootPtr,
          clockMs: captured.clockMs,
          engineVersion: captured.engineVersion,
        },
      },
    });
    expect(restored.result.suspended!.pendingOperations[0].correlationId).toBe(
      referenceStep2Cid
    );
    restored.dispose();
  });

  it('supports restore from an OLDER snapshot with multi-suspension partial replay (threshold model)', async () => {
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();

    // Take a snapshot at suspension 1 only.
    const s1 = await suspendFresh(run);
    const step1Cid = s1.result.suspended!.pendingOperations[0].correlationId;
    const captured = s1.snapshot();
    s1.dispose();
    const meta = {
      eventsCursor: 'cursor_1',
      createdAt: new Date(),
      rngDraws: captured.rngDraws,
      lastUlid: captured.lastUlid,
      serdeRootPtr: captured.serdeRootPtr,
      clockMs: captured.clockMs,
      engineVersion: captured.engineVersion,
    };

    // Simulate a later invocation that resumed from that snapshot WITHOUT
    // saving a newer one: it consumed step 1's results and recorded step 2.
    const mid = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: stepEvents(run, step1Cid, 17, 'evnt_s1'),
      existingSnapshot: { data: captured.data, metadata: meta },
    });
    const step2Cid = mid.result.suspended!.pendingOperations[0].correlationId;
    mid.dispose();

    // A fresh resume still restores the OLD snapshot but the delta now
    // spans TWO suspensions (step 1 and step 2 events). The restored heap
    // must regenerate step 2's id identically to consume its events.
    const late = await startQuickJSWorkflow({
      workflowCode: twoStepCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        ...stepEvents(run, step1Cid, 17, 'evnt_s1'),
        ...stepEvents(run, step2Cid, 25, 'evnt_s2'),
      ],
      existingSnapshot: { data: captured.data, metadata: meta },
    });
    expect(late.result.completed).toBeDefined();
    expect(unwrapResult(late.result.completed!.result)).toBe(25);
    late.dispose();
  });

  it('keeps the heap flat across steps: consumed step results are not retained', async () => {
    // continueWithEvents re-scans a batch while it makes progress; a
    // re-scanned terminal whose resolver already settled must be dropped,
    // not buffered, or every step result stays in the heap (and in every
    // persisted snapshot) for the rest of the run.
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();
    const big = 'x'.repeat(20_000);
    const steps = 60;
    const session = await startQuickJSWorkflow({
      workflowCode: `
        var step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//big");
        async function workflow() {
          var retained = [];
          for (var i = 0; i < ${steps}; i++) {
            await step(i);
            retained.push(Object.keys(globalThis.__terminalBuffer).length);
          }
          return retained[retained.length - 1];
        }
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    try {
      let result = session.result;
      for (let i = 0; i < steps; i++) {
        assert(result.suspended);
        const cid = result.suspended.pendingOperations[0].correlationId;
        result = await session.continueWithEvents([
          {
            eventId: `evnt_${i}_created`,
            runId: run.runId,
            eventType: 'step_created' as const,
            correlationId: cid,
            eventData: { stepName: 'step//test//big' },
            createdAt: new Date('2025-01-01T00:00:01Z'),
          },
          {
            eventId: `evnt_${i}_completed`,
            runId: run.runId,
            eventType: 'step_completed' as const,
            correlationId: cid,
            eventData: { result: big },
            createdAt: new Date('2025-01-01T00:00:02Z'),
          },
        ] as never);
      }
      assert(result.completed);
      // Nothing buffered after any step: each result was consumed once.
      expect(unwrapResult(result.completed.result)).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it('exposes the current process.env after a restore, not the captured one', async () => {
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();
    const workflowCode = `
      var step = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
      async function workflow() {
        await step(1);
        return process.env.WF_SNAPSHOT_ENV_TEST;
      }
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const previous = process.env.WF_SNAPSHOT_ENV_TEST;
    try {
      process.env.WF_SNAPSHOT_ENV_TEST = 'before';
      const s1 = await startQuickJSWorkflow({
        workflowCode,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events: [runCreatedEvent(run)],
      });
      assert(s1.result.suspended);
      const cid = s1.result.suspended.pendingOperations[0].correlationId;
      const captured = s1.snapshot();
      s1.dispose();

      process.env.WF_SNAPSHOT_ENV_TEST = 'after';
      const restored = await startQuickJSWorkflow({
        workflowCode,
        workflowId: 'workflow//test//workflow',
        workflowRun: run,
        events: stepEvents(run, cid, 2, 'evnt_env'),
        existingSnapshot: {
          data: captured.data,
          metadata: {
            eventsCursor: 'cursor_1',
            createdAt: new Date(),
            rngDraws: captured.rngDraws,
            lastUlid: captured.lastUlid,
            serdeRootPtr: captured.serdeRootPtr,
            clockMs: captured.clockMs,
            engineVersion: captured.engineVersion,
          },
        },
      });
      try {
        assert(restored.result.completed);
        expect(unwrapResult(restored.result.completed.result)).toBe('after');
      } finally {
        restored.dispose();
      }
    } finally {
      if (previous === undefined) delete process.env.WF_SNAPSHOT_ENV_TEST;
      else process.env.WF_SNAPSHOT_ENV_TEST = previous;
    }
  });

  it('re-registers the attribute-write validator on restore', async () => {
    // Every host callback must come back after a restore (they're
    // referenced from the heap by name). A validator skipped on the
    // restore path would make the oversized write below hit a missing
    // host function instead of being rejected with the size error.
    const { startQuickJSWorkflow } = await import('./quickjs-runtime.js');
    const run = makeRun();
    const oversized = Array.from({ length: 32 }, (_, i) => ({
      key: `key${i}`,
      value: 'x'.repeat(256),
    }));
    const options = {
      workflowCode: `
        var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
        var setAttributes = globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")];
        async function workflow(oversized) {
          await add(1, 2);
          try {
            await setAttributes(oversized);
            return 'accepted';
          } catch (error) {
            return String(error && error.message);
          }
        }
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
    };
    const s1 = await startQuickJSWorkflow({
      ...options,
      events: [runCreatedEvent(run, [oversized])],
    });
    assert(s1.result.suspended);
    const stepCid = s1.result.suspended.pendingOperations[0].correlationId;
    const captured = s1.snapshot();
    s1.dispose();

    const restored = await startQuickJSWorkflow({
      ...options,
      events: stepEvents(run, stepCid, 3, 'evnt_s1'),
      existingSnapshot: {
        data: captured.data,
        metadata: {
          eventsCursor: 'cursor_1',
          createdAt: new Date(),
          rngDraws: captured.rngDraws,
          lastUlid: captured.lastUlid,
          serdeRootPtr: captured.serdeRootPtr,
          clockMs: captured.clockMs,
          engineVersion: captured.engineVersion,
        },
      },
    });
    try {
      assert(restored.result.completed);
      expect(unwrapResult(restored.result.completed.result)).toEqual(
        expect.stringContaining('received')
      );
    } finally {
      restored.dispose();
    }
  });
});

describe('incrementUlidRandom', () => {
  it('is byte-for-byte equivalent to the ulid package monotonic increment', async () => {
    const { incrementUlidRandom } = await import('./quickjs-runtime.js');
    const { monotonicFactory } = await import('ulid');
    // Deterministic prng so the first (fresh-randomness) draw is stable.
    let state = 42;
    const prng = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const factory = monotonicFactory(prng);
    const ts = 1735689600000;
    // First draw takes the package's fresh-randomness path; every
    // subsequent same-timestamp draw takes its increment path — which is
    // the step a snapshot restore re-applies via incrementUlidRandom.
    let expected = factory(ts);
    let continued = expected;
    for (let i = 0; i < 5000; i++) {
      expected = factory(ts);
      continued = incrementUlidRandom(continued);
      expect(continued).toBe(expected);
    }
  });

  it('carries across max base32 digits and preserves the time prefix', async () => {
    const { incrementUlidRandom } = await import('./quickjs-runtime.js');
    const time = '01JGJ00000';
    expect(incrementUlidRandom(`${time}000000000000000Z`)).toBe(
      `${time}0000000000000010`
    );
    expect(incrementUlidRandom(`${time}00000000000000ZZ`)).toBe(
      `${time}0000000000000100`
    );
    expect(incrementUlidRandom(`${time}0000000000000000`)).toBe(
      `${time}0000000000000001`
    );
    // All-max random part overflows, matching the package's error.
    expect(() => incrementUlidRandom(`${time}ZZZZZZZZZZZZZZZZ`)).toThrow(
      /Cannot increment/
    );
  });
});

describe('hook dispose then sleep replay', () => {
  const code = `
    async function workflow() {
      var hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "tok1" });
      var payload = await hook;
      hook.dispose();
      await globalThis[Symbol.for("WORKFLOW_SLEEP")]("5s");
      return { message: payload.message, disposed: true };
    }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  it('completes after full replay of hook+dispose+wait events', async () => {
    const run = makeRun();

    // Invocation 1: suspend on hook
    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    expect(r1.suspended).toBeDefined();
    const hookOp = r1.suspended!.pendingOperations.find(
      (o) => o.type === 'hook'
    ) as any;
    const hookCid = hookOp.correlationId;

    const baseEvents = [
      runCreatedEvent(run),
      {
        eventId: 'evnt_hc',
        runId: run.runId,
        eventType: 'hook_created' as const,
        correlationId: hookCid,
        eventData: { token: 'tok1' },
        createdAt: new Date('2025-01-01T00:00:01Z'),
      },
      {
        eventId: 'evnt_hr',
        runId: run.runId,
        eventType: 'hook_received' as const,
        correlationId: hookCid,
        eventData: { payload: serialize({ message: 'first-payload' }) },
        createdAt: new Date('2025-01-01T00:00:02Z'),
      },
    ];

    // Invocation 2: replay hook events -> dispose + sleep pending
    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: baseEvents,
    });
    expect(r2.suspended).toBeDefined();
    const disposeOp = r2.suspended!.pendingOperations.find(
      (o: any) => o.type === 'hook_dispose'
    );
    const waitOp = r2.suspended!.pendingOperations.find(
      (o: any) => o.type === 'wait'
    ) as any;
    expect(disposeOp).toBeDefined();
    expect(waitOp).toBeDefined();

    // Invocation 3: full log incl. hook_disposed + wait events -> complete
    const r3 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        ...baseEvents,
        {
          eventId: 'evnt_hd',
          runId: run.runId,
          eventType: 'hook_disposed' as const,
          correlationId: hookCid,
          createdAt: new Date('2025-01-01T00:00:03Z'),
        },
        {
          eventId: 'evnt_wc',
          runId: run.runId,
          eventType: 'wait_created' as const,
          correlationId: waitOp.correlationId,
          eventData: { resumeAt: new Date('2025-01-01T00:00:08Z') },
          createdAt: new Date('2025-01-01T00:00:03Z'),
        },
        {
          eventId: 'evnt_wd',
          runId: run.runId,
          eventType: 'wait_completed' as const,
          correlationId: waitOp.correlationId,
          createdAt: new Date('2025-01-01T00:00:08Z'),
        },
      ],
    });
    expect(r3.completed).toBeDefined();
    expect(deserialize(r3.completed!.result)).toMatchObject({
      message: 'first-payload',
      disposed: true,
    });
  }, 30000);
});

describe('baseline snapshot startup optimization', () => {
  const stepRaceCode = `
    var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
    async function workflow() {
      var a = await add(Math.random(), 7);
      await globalThis[Symbol.for("WORKFLOW_SLEEP")]("5s");
      return a;
    }
    workflow.workflowId = "workflow//test//workflow";
    globalThis.__private_workflows.set("workflow//test//workflow", workflow);
  `;

  it('restore path reproduces the fresh path byte-for-byte (correlationIds + serialized input)', async () => {
    // Fresh path: cache disabled.
    __clearBaselineSnapshotCacheForTests();
    const previousFlag = process.env.WORKFLOW_QUICKJS_BASELINE_SNAPSHOT;
    process.env.WORKFLOW_QUICKJS_BASELINE_SNAPSHOT = '0';
    let fresh: Awaited<ReturnType<typeof runQuickJSWorkflow>>;
    try {
      fresh = await runQuickJSWorkflow({
        workflowCode: stepRaceCode,
        workflowId: 'workflow//test//workflow',
        workflowRun: makeRun(),
        events: [],
      });
    } finally {
      if (previousFlag === undefined) {
        delete process.env.WORKFLOW_QUICKJS_BASELINE_SNAPSHOT;
      } else {
        process.env.WORKFLOW_QUICKJS_BASELINE_SNAPSHOT = previousFlag;
      }
    }

    // Snapshot path: first call hydrates + restores, second call restores
    // from cache. Both must match the fresh run exactly — the workflow
    // body draws Math.random() into the step INPUT, so any seed skew
    // between the paths shows up in the serialized bytes, and
    // correlationIds pin the interleaved ULID draw sequence.
    __clearBaselineSnapshotCacheForTests();
    const first = await runQuickJSWorkflow({
      workflowCode: stepRaceCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });
    const entry = await __peekBaselineEntryForTests(stepRaceCode);
    expect(entry?.state).toBe('ready');
    const second = await runQuickJSWorkflow({
      workflowCode: stepRaceCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });

    const shape = (r: typeof fresh) =>
      r.suspended?.pendingOperations.map((op) => ({
        type: op.type,
        correlationId: op.correlationId,
        input:
          'input' in op && op.input instanceof Uint8Array
            ? Buffer.from(op.input).toString('base64')
            : undefined,
      }));
    expect(shape(first)).toEqual(shape(fresh));
    expect(shape(second)).toEqual(shape(fresh));
    __clearBaselineSnapshotCacheForTests();
  });

  it('full replay to completion works through the restore path', async () => {
    __clearBaselineSnapshotCacheForTests();
    const code = `
      var add = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//add");
      async function workflow() { return await add(10, 7); }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();
    const r1 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const stepCid = r1.suspended!.pendingOperations[0].correlationId;
    const r2 = await runQuickJSWorkflow({
      workflowCode: code,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [
        runCreatedEvent(run),
        {
          eventId: 'evnt_001',
          runId: run.runId,
          eventType: 'step_completed',
          correlationId: stepCid,
          eventData: { result: serialize(17) },
          createdAt: new Date(),
        },
      ],
    });
    expect(deserialize(r2.completed!.result)).toBe(17);
    __clearBaselineSnapshotCacheForTests();
  });

  it('gates out bundles that draw randomness at module scope', async () => {
    __clearBaselineSnapshotCacheForTests();
    const drawingCode = `
      var moduleScopeDraw = Math.random();
      async function workflow() { return moduleScopeDraw; }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();
    const r = await runQuickJSWorkflow({
      workflowCode: drawingCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [],
    });
    const entry = await __peekBaselineEntryForTests(drawingCode);
    expect(entry?.state).toBe('ineligible');
    // The fresh fallback ran with the run-seeded PRNG — the completed
    // result must be replay-deterministic: a second invocation returns
    // the identical value.
    const r2 = await runQuickJSWorkflow({
      workflowCode: drawingCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    expect(deserialize(r2.completed!.result)).toBe(
      deserialize(r.completed!.result)
    );
    __clearBaselineSnapshotCacheForTests();
  });

  it('gates out bundles that read the clock at module scope', async () => {
    __clearBaselineSnapshotCacheForTests();
    const clockCode = `
      var moduleScopeTime = Date.now();
      async function workflow() { return moduleScopeTime; }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    await runQuickJSWorkflow({
      workflowCode: clockCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });
    const entry = await __peekBaselineEntryForTests(clockCode);
    expect(entry?.state).toBe('ineligible');
    __clearBaselineSnapshotCacheForTests();
  });

  it('gates out bundles that read the local timezone at module scope', async () => {
    // Local-date operations read the host's timezone without reading the
    // clock; a baseline built in one timezone (e.g. prebuilt at build time)
    // would hand another its values.
    __clearBaselineSnapshotCacheForTests();
    const timezoneCode = `
      var moduleScopeHours = new Date(2024, 0, 1).getHours();
      async function workflow() { return moduleScopeHours; }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    await runQuickJSWorkflow({
      workflowCode: timezoneCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });
    const entry = await __peekBaselineEntryForTests(timezoneCode);
    expect(entry?.state).toBe('ineligible');
    assert(entry?.state === 'ineligible');
    expect(entry.reason).toMatch(/[1-9]\d* timezone lookup/);
    __clearBaselineSnapshotCacheForTests();
  });

  it('serializes with pristine intrinsics on both paths when module scope patches one', async () => {
    __clearBaselineSnapshotCacheForTests();
    // A Date.prototype.toISOString polyfill is HARMLESS (not merely
    // detectable): the serde's capture root is created before the
    // bundle evaluates and re-adopted from the snapshot memory image,
    // so both the fresh and the restore path serialize through the
    // pristine intrinsic — the run stays eligible for the optimization
    // and the Date in the workflow result round-trips through the REAL
    // toISOString on every invocation.
    const patchingCode = `
      Date.prototype.toISOString = function () { return "patched"; };
      async function workflow() { return new Date(1700000000000); }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();
    const first = await runQuickJSWorkflow({
      workflowCode: patchingCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    expect((await __peekBaselineEntryForTests(patchingCode))?.state).toBe(
      'ready'
    );
    // Second invocation restores from the snapshot.
    const second = await runQuickJSWorkflow({
      workflowCode: patchingCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    for (const result of [first, second]) {
      const value = deserialize(result.completed!.result) as Date;
      expect(value.toISOString()).toBe('2023-11-14T22:13:20.000Z');
    }
    expect(Buffer.from(first.completed!.result).toString('base64')).toBe(
      Buffer.from(second.completed!.result).toString('base64')
    );
    __clearBaselineSnapshotCacheForTests();
  });

  it('a stateful wrapper around capture helpers observes identical state on both paths', async () => {
    __clearBaselineSnapshotCacheForTests();
    // Regression (review): module scope wraps
    // Object.getOwnPropertyDescriptor with a counting forwarder. The
    // previous post-eval identity probe (and post-restore serde capture)
    // executed the wrapper, baking its increments into the snapshot —
    // fresh returned 0 while restore returned the probe's call count.
    // With the capture root created pre-eval and re-adopted by pointer,
    // NO guest code runs between bundle eval and workflow start on
    // either path, so the counter must be identical (zero) on both.
    const wrapperCode = `
      var calls = 0;
      var original = Object.getOwnPropertyDescriptor;
      Object.getOwnPropertyDescriptor = function () {
        calls++;
        return original.apply(this, arguments);
      };
      async function workflow() { return calls; }
      workflow.workflowId = "workflow//test//workflow";
      globalThis.__private_workflows.set("workflow//test//workflow", workflow);
    `;
    const run = makeRun();
    const first = await runQuickJSWorkflow({
      workflowCode: wrapperCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    expect((await __peekBaselineEntryForTests(wrapperCode))?.state).toBe(
      'ready'
    );
    const second = await runQuickJSWorkflow({
      workflowCode: wrapperCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      events: [runCreatedEvent(run)],
    });
    const freshCount = deserialize(first.completed!.result);
    const restoreCount = deserialize(second.completed!.result);
    expect(restoreCount).toBe(freshCount);
    expect(freshCount).toBe(0);
    __clearBaselineSnapshotCacheForTests();
  });

  it('snapshot-path stack frames carry the workflow-independent bundle filename', async () => {
    // The baseline is shared by every workflow in the bundle, so the eval
    // filename baked into its compiled code must not be the first
    // hydrator's workflowId — other workflows' remapErrorStack matching
    // (by module specifier) would never match it. Frames must instead
    // reference BASELINE_BUNDLE_FILENAME, which the entrypoint remaps in
    // addition to the run's own filename.
    __clearBaselineSnapshotCacheForTests();
    const twoWorkflowBundle = `
      async function alpha() { return 1; }
      alpha.workflowId = "workflow//./workflows/mod_a//alpha";
      globalThis.__private_workflows.set("workflow//./workflows/mod_a//alpha", alpha);
      async function beta() { throw new Error("beta boom"); }
      beta.workflowId = "workflow//./workflows/mod_b//beta";
      globalThis.__private_workflows.set("workflow//./workflows/mod_b//beta", beta);
    `;
    // First hydrate happens under alpha's invocation...
    await runQuickJSWorkflow({
      workflowCode: twoWorkflowBundle,
      workflowId: 'workflow//./workflows/mod_a//alpha',
      workflowRun: makeRun(),
      events: [],
    });
    expect((await __peekBaselineEntryForTests(twoWorkflowBundle))?.state).toBe(
      'ready'
    );
    // ...then beta fails through the restored snapshot: its stack frames
    // must reference the constant bundle filename (NOT alpha's id), so
    // the entrypoint's dual remap can match them.
    const failed = await runQuickJSWorkflow({
      workflowCode: twoWorkflowBundle,
      workflowId: 'workflow//./workflows/mod_b//beta',
      workflowRun: makeRun(),
      events: [],
    });
    expect(failed.failed?.message).toBe('beta boom');
    expect(failed.failed?.stack).toContain(BASELINE_BUNDLE_FILENAME);
    expect(failed.failed?.stack).not.toContain('mod_a//alpha');
    __clearBaselineSnapshotCacheForTests();
  });

  it('gates out bundles whose module scope throws, and the fresh path surfaces the error', async () => {
    __clearBaselineSnapshotCacheForTests();
    const throwingCode = 'throw new Error("boom at module scope");';
    const r = await runQuickJSWorkflow({
      workflowCode: throwingCode,
      workflowId: 'workflow//test//workflow',
      workflowRun: makeRun(),
      events: [],
    });
    expect(r.failed?.message).toContain('boom at module scope');
    const entry = await __peekBaselineEntryForTests(throwingCode);
    expect(entry?.state).toBe('ineligible');
    __clearBaselineSnapshotCacheForTests();
  });
});

function stackLocations(value: unknown) {
  const traces = value as Record<string, string | undefined>;
  return Object.fromEntries(
    Object.entries(traces).map(([key, stack]) => [
      key,
      stack?.replace(
        /\(([^()]+):(\d+):(\d+)\)/g,
        (_, file: string, line: string) =>
          `(${file === BASELINE_BUNDLE_FILENAME ? 'workflow//test//workflow' : file}:${line})`
      ),
    ])
  );
}

describe('stack traces after QuickJS WASI snapshot restore', () => {
  const cases = [
    [
      'step',
      'await globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//test//probe")()',
    ],
    ['wait', 'await globalThis[Symbol.for("WORKFLOW_SLEEP")]("1s")'],
    [
      'hook',
      'await globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "probe" })',
    ],
    [
      'hook registration',
      'await globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "probe" }).getConflict()',
    ],
    [
      'webhook',
      'await globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "probe", isWebhook: true })',
    ],
    [
      'hook iterator',
      'for await (const value of globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "probe" })) { if (value) break; }',
    ],
    [
      'scoped webhook',
      '{ using hook = globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token: "probe", isWebhook: true }); await hook; }',
    ],
    [
      'rate',
      'await globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")]({ key: "probe", limit: 1, period: "1s" })',
    ],
    [
      'rate rejection',
      'try { await globalThis[Symbol.for("WORKFLOW_RATE_LIMIT")]({ key: "probe", limit: 1, period: "1s" }) } catch (error) { rejection = error.stack }',
    ],
    [
      'attribute',
      'await globalThis[Symbol.for("WORKFLOW_SET_ATTRIBUTES")]([{ key: "probe", value: "ok" }])',
    ],
  ] as const;

  it.each(
    (['heap', 'compact'] as const).flatMap((snapshots) =>
      cases.map(([kind, pause]) => [kind, snapshots, pause] as const)
    )
  )('%s matches full replay (%s)', async (kind, snapshots, pause) => {
    const run = makeRun({ specVersion: 10 });
    const input = runCreatedEvent(run);
    const options = {
      compactEngine:
        snapshots === 'compact' ? await loadCompactTestEngine() : undefined,
      workflowId: 'workflow//test//workflow',
      workflowRun: run,
      workflowCode: `
        function capture() { return new Error('before'); }
        async function inner() {
          const before = capture();
          let rejection;
          ${pause};
          try { throw new Error('after'); }
          catch (error) { return { before: before.stack, after: error.stack, rejection }; }
        }
        async function workflow() { return await inner(); }
        globalThis.__private_workflows.set("workflow//test//workflow", workflow);
      `,
    };
    const parked = await startQuickJSWorkflow({ ...options, events: [input] });
    const operation = parked.result.suspended?.pendingOperations[0];
    assert(operation);
    const { correlationId } = operation;
    const createdAt = new Date('2025-01-01T00:00:02Z');
    const base = { runId: run.runId, correlationId, createdAt };
    const acquired = { key: 'probe', acquireAt: createdAt };
    const stepCreated = {
      ...base,
      eventId: 'evnt_created',
      eventType: 'step_created' as const,
      eventData: { stepName: 'step//test//probe' },
    };
    const hookCreated = {
      ...base,
      eventId: 'evnt_created',
      eventType: 'hook_created' as const,
      eventData: {
        token: 'probe',
        isWebhook: kind === 'webhook' || kind === 'scoped webhook',
      },
    };
    const delta = (() => {
      switch (kind) {
        case 'step':
          return [
            stepCreated,
            {
              ...base,
              eventId: 'evnt_terminal',
              eventType: 'step_completed' as const,
              eventData: { result: serialize(1) },
            },
          ];
        case 'wait':
          return [
            {
              ...base,
              eventId: 'evnt_created',
              eventType: 'wait_created' as const,
              eventData: { resumeAt: createdAt },
            },
            {
              ...base,
              eventId: 'evnt_terminal',
              eventType: 'wait_completed' as const,
            },
          ];
        case 'hook registration':
          return [hookCreated];
        case 'hook':
        case 'hook iterator':
        case 'scoped webhook':
        case 'webhook':
          return [
            hookCreated,
            {
              ...base,
              eventId: 'evnt_terminal',
              eventType: 'hook_received' as const,
              eventData: { payload: serialize('payload') },
            },
          ];
        case 'rate':
          return [
            {
              ...base,
              eventId: 'evnt_created',
              eventType: 'rate_created' as const,
              eventData: acquired,
            },
            {
              ...base,
              eventId: 'evnt_terminal',
              eventType: 'rate_acquired' as const,
              eventData: acquired,
            },
          ];
        case 'rate rejection':
          return [
            {
              ...base,
              eventId: 'evnt_terminal',
              eventType: 'rate_failed' as const,
              eventData: acquired,
            },
          ];
        case 'attribute':
          return [
            {
              ...base,
              eventId: 'evnt_terminal',
              eventType: 'attr_set' as const,
              eventData: {
                changes: [{ key: 'probe', value: 'ok' }],
                writer: { type: 'workflow' as const },
              },
            },
          ];
      }
    })();
    const { data, ...metadata } = parked.snapshot();
    parked.dispose();
    const replay = await runQuickJSWorkflow({
      ...options,
      events: [input, ...delta],
    });
    const restored = await startQuickJSWorkflow({
      ...options,
      events: delta,
      existingSnapshot: {
        data,
        metadata: { ...metadata, eventsCursor: input.eventId, createdAt },
      },
    });
    try {
      assert(replay.completed);
      assert(restored.result.completed);
      const expected = unwrapResult(replay.completed.result);
      expect(expected).toMatchObject({
        before: expect.stringContaining('capture'),
        after: expect.stringContaining('inner'),
      });
      expect(unwrapResult(restored.result.completed.result)).toEqual(expected);
      if (options.compactEngine) {
        const stock = await runQuickJSWorkflow({
          ...options,
          compactEngine: undefined,
          events: [input, ...delta],
        });
        assert(stock.completed);
        // The engines point at different columns within the same expression.
        // Compare every frame, retaining its function, source and line. Within
        // one engine the earlier assertion still requires exact stack strings.
        expect(
          stackLocations(unwrapResult(restored.result.completed.result))
        ).toEqual(stackLocations(unwrapResult(stock.completed.result)));
      }
    } finally {
      restored.dispose();
    }
  });
});
