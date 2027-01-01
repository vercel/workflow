import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as mockSetTimeout } from 'node:timers/promises';
import { WorkflowInvokePayloadSchema } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorld } from './index.js';
import { realmBoot } from './orphaned-steps.js';
import {
  createRun,
  createStep,
  createWait,
  updateRun,
  updateStep,
} from './test-helpers.js';

// Mock node:timers/promises so the queue's setTimeout resolves immediately
vi.mock('node:timers/promises', () => ({
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

describe('re-enqueue active runs on start', () => {
  let dataDir: string;

  beforeEach(() => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', undefined);
    dataDir = path.join(os.tmpdir(), `wf-reenqueue-${Date.now()}`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('re-enqueues pending and running runs after restart', async () => {
    // Phase 1: create a world and populate it with runs in various states
    const world1 = createWorld({ dataDir });
    await world1.start();

    const pendingRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([1]),
    });

    const runningRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'otherWorkflow',
      input: new Uint8Array([2]),
    });
    await updateRun(world1, runningRun.runId, 'run_started');

    const completedRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([3]),
    });
    await updateRun(world1, completedRun.runId, 'run_started');
    await updateRun(world1, completedRun.runId, 'run_completed', {
      output: new Uint8Array([4]),
    });

    const failedRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([5]),
    });
    await updateRun(world1, failedRun.runId, 'run_started');
    await updateRun(world1, failedRun.runId, 'run_failed', {
      error: { message: 'boom' },
    });

    await world1.close();

    // Phase 2: create a new world (simulating restart), register a handler
    // to capture enqueued messages
    const world2 = createWorld({ dataDir });
    const receivedRunIds: string[] = [];
    world2.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await world2.start();

    // Wait for async queue processing to complete
    await vi.waitFor(
      () => {
        expect(receivedRunIds).toHaveLength(2);
      },
      { timeout: 20_000 }
    );

    expect(receivedRunIds).toContain(pendingRun.runId);
    expect(receivedRunIds).toContain(runningRun.runId);
    expect(receivedRunIds).not.toContain(completedRun.runId);
    expect(receivedRunIds).not.toContain(failedRun.runId);

    await world2.close();
  });

  it('re-enqueues runs to the active queue namespace', async () => {
    vi.stubEnv('WORKFLOW_QUEUE_NAMESPACE', 'custom');

    const world1 = createWorld({ dataDir });
    await world1.start();

    const pendingRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([1]),
    });

    await world1.close();

    const world2 = createWorld({ dataDir });
    const namespacedRunIds: string[] = [];
    const unnamespacedRunIds: string[] = [];
    const namespacedHandler = world2.createQueueHandler(
      '__custom_wkf_workflow_',
      async (message) => {
        const body = WorkflowInvokePayloadSchema.parse(message);
        namespacedRunIds.push(body.runId);
      }
    );
    world2.registerHandler('__custom_wkf_workflow_', namespacedHandler);
    // Capture an incorrectly reconstructed queue without allowing it to enter
    // the local queue's retry loop.
    world2.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      unnamespacedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await world2.start();

    await vi.waitFor(
      () => {
        expect(namespacedRunIds).toEqual([pendingRun.runId]);
      },
      { timeout: 20_000 }
    );
    expect(unnamespacedRunIds).toHaveLength(0);

    await world2.close();
  });

  it("re-enqueues a run to the namespace it recorded, not this process's", async () => {
    // A run of a queue consumer other than the Workflow SDK (namespace
    // `agent`), sharing the data directory with a Workflow app.
    const world1 = createWorld({ dataDir });
    await world1.start();
    const agentRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'workflow//agent//session',
      input: new Uint8Array([1]),
      executionContext: { queueNamespace: 'agent' },
    });
    await updateRun(world1, agentRun.runId, 'run_started');
    const workflowRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([2]),
    });
    await world1.close();

    const world2 = createWorld({ dataDir });
    const received: Record<string, string[]> = { agent: [], workflow: [] };
    const capture = (into: string[]) => async (req: Request) => {
      const body = await req.json();
      into.push(`${req.headers.get('x-vqs-queue-name')} ${body.runId}`);
      return Response.json({ ok: true });
    };
    world2.registerHandler('__agent_wkf_workflow_', capture(received.agent));
    world2.registerHandler('__wkf_workflow_', capture(received.workflow));

    await world2.start();

    await vi.waitFor(
      () => {
        expect(received.agent).toEqual([
          `__agent_wkf_workflow_workflow//agent//session ${agentRun.runId}`,
        ]);
        expect(received.workflow).toEqual([
          `__wkf_workflow_myWorkflow ${workflowRun.runId}`,
        ]);
      },
      { timeout: 20_000 }
    );

    await world2.close();
  });

  it('does nothing when there are no active runs', async () => {
    // Create a world with only completed runs
    const world1 = createWorld({ dataDir });
    await world1.start();

    const run = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([1]),
    });
    await updateRun(world1, run.runId, 'run_started');
    await updateRun(world1, run.runId, 'run_completed', {
      output: new Uint8Array([2]),
    });

    await world1.close();

    // Restart — handler should not be called
    const world2 = createWorld({ dataDir });
    const receivedRunIds: string[] = [];
    world2.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await world2.start();

    // Give the queue a tick to process (it shouldn't have anything)
    await new Promise((r) => globalThis.setTimeout(r, 50));
    expect(receivedRunIds).toHaveLength(0);

    await world2.close();
  });

  it('only re-enqueues runs for the matching tag', async () => {
    const world0 = createWorld({ dataDir, tag: 'vitest-0' });
    await world0.start();

    const run0 = await createRun(world0, {
      deploymentId: 'dpl_1',
      workflowName: 'taggedWorkflow0',
      input: new Uint8Array([1]),
    });

    const world1 = createWorld({ dataDir, tag: 'vitest-1' });
    const run1 = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'taggedWorkflow1',
      input: new Uint8Array([2]),
    });

    await world0.close();
    await world1.close();

    const restartedWorld0 = createWorld({ dataDir, tag: 'vitest-0' });
    const receivedRunIds: string[] = [];
    restartedWorld0.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await restartedWorld0.start();

    await vi.waitFor(
      () => {
        expect(receivedRunIds).toEqual([run0.runId]);
      },
      { timeout: 20_000 }
    );

    expect(receivedRunIds).not.toContain(run1.runId);

    await restartedWorld0.close();
  });

  it('untagged recovery skips tagged runs sharing the data dir', async () => {
    // A vitest harness (tagged world) leaves an active run in the shared
    // data directory. createRun leaves the run in `pending`, which recovery
    // would otherwise pick up.
    const taggedWorld = createWorld({ dataDir, tag: 'vitest-0' });
    const taggedRun = await createRun(taggedWorld, {
      deploymentId: 'dpl_1',
      workflowName: 'taggedWorkflow',
      input: new Uint8Array([1]),
    });
    await taggedWorld.close();

    // An untagged run that recovery SHOULD pick up, to prove the filter
    // isn't simply dropping everything.
    const untaggedWorld = createWorld({ dataDir });
    const untaggedRun = await createRun(untaggedWorld, {
      deploymentId: 'dpl_1',
      workflowName: 'untaggedWorkflow',
      input: new Uint8Array([2]),
    });
    await untaggedWorld.close();

    // A normal dev server boots untagged on the same data dir.
    const devWorld = createWorld({ dataDir });
    const receivedRunIds: string[] = [];
    devWorld.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await devWorld.start();

    await vi.waitFor(
      () => {
        expect(receivedRunIds).toEqual([untaggedRun.runId]);
      },
      { timeout: 20_000 }
    );
    // The tagged run must never be re-enqueued: the untagged world cannot read
    // it back, so run_started would fail with "did not return the run entity".
    expect(receivedRunIds).not.toContain(taggedRun.runId);

    await devWorld.close();
  });

  it('keeps tag filtering when recovery paginates across multiple pages', async () => {
    const world0 = createWorld({ dataDir, tag: 'vitest-0' });
    const world1 = createWorld({ dataDir, tag: 'vitest-1' });
    const untaggedWorld = createWorld({ dataDir });

    await world0.start();
    await world1.start();
    await untaggedWorld.start();

    const taggedRunIds: string[] = [];
    const otherRunIds: string[] = [];

    for (let i = 0; i < 25; i++) {
      const run = await createRun(world0, {
        deploymentId: 'dpl_1',
        workflowName: `taggedWorkflow${i}`,
        input: new Uint8Array([i]),
      });
      taggedRunIds.push(run.runId);
    }

    for (let i = 0; i < 5; i++) {
      const run = await createRun(world1, {
        deploymentId: 'dpl_1',
        workflowName: `otherTaggedWorkflow${i}`,
        input: new Uint8Array([i]),
      });
      otherRunIds.push(run.runId);
    }

    for (let i = 0; i < 5; i++) {
      const run = await createRun(untaggedWorld, {
        deploymentId: 'dpl_1',
        workflowName: `untaggedWorkflow${i}`,
        input: new Uint8Array([i]),
      });
      otherRunIds.push(run.runId);
    }

    await world0.close();
    await world1.close();
    await untaggedWorld.close();

    const restartedWorld0 = createWorld({ dataDir, tag: 'vitest-0' });
    const receivedRunIds: string[] = [];
    restartedWorld0.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await restartedWorld0.start();

    await vi.waitFor(
      () => {
        expect(receivedRunIds).toHaveLength(taggedRunIds.length);
      },
      { timeout: 20_000 }
    );

    expect(new Set(receivedRunIds)).toEqual(new Set(taggedRunIds));
    for (const runId of otherRunIds) {
      expect(receivedRunIds).not.toContain(runId);
    }

    await restartedWorld0.close();
  });

  it('skips startup recovery when recoverActiveRuns is false', async () => {
    const world1 = createWorld({ dataDir });
    await world1.start();

    const run = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([1]),
    });

    await world1.close();

    const world2 = createWorld({ dataDir, recoverActiveRuns: false });
    const receivedRunIds: string[] = [];
    world2.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    await world2.start();

    await new Promise((r) => globalThis.setTimeout(r, 50));
    expect(receivedRunIds).toHaveLength(0);
    expect(receivedRunIds).not.toContain(run.runId);

    await world2.close();
  });

  it('does nothing on first start with empty data dir', async () => {
    const world = createWorld({ dataDir });
    const receivedRunIds: string[] = [];
    world.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedRunIds.push(body.runId);
      return Response.json({ ok: true });
    });

    // start() initializes the data dir and should not fail or enqueue anything
    await world.start();

    await new Promise((r) => globalThis.setTimeout(r, 50));
    expect(receivedRunIds).toHaveLength(0);

    await world.close();
  });

  it('skips opted-out runs without releasing orphaned steps, waking waits, or delivering messages', async () => {
    const world1 = createWorld({ dataDir });
    await world1.start();

    const optedOutRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'actor/session',
      input: new Uint8Array([1]),
      executionContext: { skipStartupRecovery: true },
    });
    await updateRun(world1, optedOutRun.runId, 'run_started');
    await createStep(world1, optedOutRun.runId, {
      stepId: 'step_opted_out',
      stepName: 'optedOutStep',
      input: new Uint8Array([1]),
    });
    await updateStep(
      world1,
      optedOutRun.runId,
      'step_opted_out',
      'step_started',
      { ownerMessageId: 'msg_previous_process' }
    );
    await createWait(world1, optedOutRun.runId, {
      waitId: 'wait_opted_out',
      resumeAt: new Date(Date.now() + 10_000),
    });

    const normalRun = await createRun(world1, {
      deploymentId: 'dpl_1',
      workflowName: 'myWorkflow',
      input: new Uint8Array([2]),
    });
    await updateRun(world1, normalRun.runId, 'run_started');
    await createStep(world1, normalRun.runId, {
      stepId: 'step_normal',
      stepName: 'normalStep',
      input: new Uint8Array([2]),
    });
    await updateStep(world1, normalRun.runId, 'step_normal', 'step_started', {
      ownerMessageId: 'msg_previous_process',
    });
    await createWait(world1, normalRun.runId, {
      waitId: 'wait_normal',
      resumeAt: new Date(Date.now() + 5_000),
    });

    // runs.list({ resolveData: 'none' }) must preserve executionContext so
    // recovery sees skipStartupRecovery.
    const listed = await world1.runs.list({
      status: ['pending', 'running'],
      resolveData: 'none',
    });
    const listedOptedOut = listed.data.find(
      (run) => run.runId === optedOutRun.runId
    );
    expect(listedOptedOut?.executionContext).toEqual({
      skipStartupRecovery: true,
    });

    await world1.close();

    // Advance realmBoot so inline steps started before restart qualify as
    // orphaned and would be released unless the run is skipped.
    await new Promise((resolve) => globalThis.setTimeout(resolve, 2));
    realmBoot.bootedAt = Date.now();

    const world2 = createWorld({ dataDir });
    const receivedMessages: Array<{
      runId: string;
      recovery?: boolean;
      requestedAt?: string;
    }> = [];
    world2.registerHandler('__wkf_workflow_', async (req) => {
      const body = await req.json();
      receivedMessages.push(body);
      return Response.json({ ok: true });
    });

    vi.mocked(mockSetTimeout).mockClear();
    await world2.start();

    // The normal run is recovered and its open wait backstop is scheduled.
    await vi.waitFor(
      () => {
        expect(
          receivedMessages.some(
            (msg) => msg.runId === normalRun.runId && msg.recovery === true
          )
        ).toBe(true);
        expect(vi.mocked(mockSetTimeout)).toHaveBeenCalledTimes(1);
      },
      { timeout: 20_000 }
    );

    // Give any stray background work a tick to settle before negative checks.
    await new Promise((r) => globalThis.setTimeout(r, 50));

    // No queue message (recovery or wait wake) is delivered for the opted-out run.
    expect(
      receivedMessages.filter((msg) => msg.runId === optedOutRun.runId)
    ).toHaveLength(0);

    // Only the normal run's ~5s wait wake was scheduled (not the opted-out run's ~10s wait).
    const scheduledDelaysMs = vi
      .mocked(mockSetTimeout)
      .mock.calls.map(([ms]) => ms);
    expect(scheduledDelaysMs).toHaveLength(1);
    expect(scheduledDelaysMs[0]).toBeLessThanOrEqual(6_000);

    // No step_retrying event is written for the opted-out run's orphaned step.
    const optedOutStepEvents = (
      await world2.events.list({
        runId: optedOutRun.runId,
        pagination: { sortOrder: 'asc' },
      })
    ).data.filter((e) => e.correlationId === 'step_opted_out');
    expect(optedOutStepEvents.map((e) => e.eventType)).toEqual([
      'step_created',
      'step_started',
    ]);
    expect(
      (await world2.steps.get(optedOutRun.runId, 'step_opted_out')).status
    ).toBe('running');

    // The normal run's orphaned step IS released as usual.
    const normalStepEvents = (
      await world2.events.list({
        runId: normalRun.runId,
        pagination: { sortOrder: 'asc' },
      })
    ).data.filter((e) => e.correlationId === 'step_normal');
    expect(normalStepEvents.map((e) => e.eventType)).toEqual([
      'step_created',
      'step_started',
      'step_retrying',
    ]);
    expect(
      (await world2.steps.get(normalRun.runId, 'step_normal')).status
    ).toBe('pending');

    await world2.close();
  });
});
