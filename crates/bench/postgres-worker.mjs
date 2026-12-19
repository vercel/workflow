// The shipping SDK as producer, hook sender and independent consumer.
// Only the fixture bootstrap runs migrations. No Rust JS binding is loaded.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { importKey } from '../../packages/core/dist/encryption.js';
import {
  getRun,
  resumeHook,
  setWorld,
  start,
} from '../../packages/core/dist/runtime.js';
import { hydrateStepError } from '../../packages/core/dist/serialization.js';
import {
  FatalError,
  RetryableError,
  WorkflowRunFailedError,
} from '../../packages/errors/dist/index.js';
import { createWorld } from '../../packages/world-postgres/dist/index.js';
import { migrateDatabase } from '../../packages/world-postgres/dist/migrate-database.js';
import { withBundle } from './scenario-book.mjs';

const [command = '', directory] = process.argv.slice(2);
const parallel = command.startsWith('parallel-');
const failures = command.startsWith('failures-');
const retries = command.startsWith('retries-');
const mode = command.replace(/^(parallel|failures|retries)-/, '');
const connectionString = process.env.WORKFLOW_TEST_POSTGRES_URL;
const modes = parallel
  ? ['start', 'dispatch', 'cancel', 'finish']
  : [
      'start',
      'resume',
      'join-left',
      'join-right',
      'join-both',
      'park',
      'park-mixed',
      'cancel',
      'finish',
    ];
assert.ok(connectionString && directory && modes.includes(mode));
assert.ok(!process.env.WORKFLOW_EXPERIMENTAL_CORE);
process.env.WORKFLOW_TARGET_WORLD = '@workflow/world-postgres';
process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_WAIT_LINGER_MS = '0';
const encrypted = process.argv.includes('--encrypted');
const manifest = join(directory, 'queue.json');
if (mode === 'start') {
  mkdirSync(directory);
  await migrateDatabase(connectionString);
  writeFileSync(
    manifest,
    JSON.stringify({
      jobPrefix: `native_${randomUUID()}_`,
      deploymentId: 'worker-v1',
    })
  );
}
const ids = JSON.parse(readFileSync(manifest, 'utf8'));
const ready = createServer((socket) => socket.end());
await new Promise((resolve) => ready.listen(0, '127.0.0.1', resolve));
process.env.PORT = String(ready.address().port);
process.env.WORKFLOW_LOCAL_BASE_URL = `http://127.0.0.1:${process.env.PORT}`;
const keyForRun = (id) => createHash('sha256').update(`fixture:${id}`).digest();
const world = createWorld({
  connectionString,
  jobPrefix: ids.jobPrefix,
  deploymentId: ids.deploymentId,
  skipWorkers:
    !failures &&
    !(retries && mode === 'start') &&
    mode !== 'park' &&
    mode !== 'park-mixed' &&
    mode !== 'finish',
  queueConcurrency: 2,
  pollInterval: 50,
  ...(encrypted && {
    getEncryptionKeyForRun: async (id) => keyForRun(id),
  }),
});
setWorld(world);
const timeout = setTimeout(() => {
  throw Error('Postgres worker timed out');
}, 60_000);

function verifyDecline(error) {
  assert.ok(FatalError.is(error));
  assert.equal(error.message, 'card declined');
  assert.ok(error.cause instanceof TypeError);
  assert.equal(error.cause.message, 'invalid card');
}

async function verifyFailure(runId, scenario) {
  const run = getRun(runId);
  if (scenario === 'catch') {
    assert.deepEqual(await run.returnValue, [
      'FatalError',
      'card declined',
      'TypeError',
      'invalid card',
    ]);
  } else {
    await assert.rejects(run.returnValue, (error) => {
      assert.ok(WorkflowRunFailedError.is(error));
      assert.equal(error.errorCode, 'USER_ERROR');
      if (scenario === 'workflow') {
        assert.ok(error.cause instanceof TypeError);
        assert.equal(error.cause.message, 'invalid order');
      } else {
        verifyDecline(error.cause);
      }
      return true;
    });
  }
  const events = (
    await world.events.list({
      runId,
      resolveData: 'all',
      pagination: { sortOrder: 'asc' },
    })
  ).data;
  assert.deepEqual(
    events.map((e) => e.eventType),
    [
      'run_created',
      'run_started',
      ...(scenario === 'workflow' ? [] : ['step_started', 'step_failed']),
      scenario === 'catch' ? 'run_completed' : 'run_failed',
    ]
  );
  if (scenario === 'workflow') return;
  const [step] = (await world.steps.list({ runId, resolveData: 'all' })).data;
  assert.equal(step.status, 'failed');
  assert.equal(step.attempt, 1);
  assert.equal(events[3].eventData.attempt, step.attempt);
  assert.equal(events[3].correlationId, step.stepId);
  assert.deepEqual(step.error, events[3].eventData.error);
  const key = encrypted ? await importKey(keyForRun(runId)) : undefined;
  verifyDecline(await hydrateStepError(step.error, runId, key));
}

async function failureCases(POST, workflowId) {
  world.registerHandler('__wkf_workflow_', POST);
  if (mode === 'start') {
    await world.start();
    for (const scenario of ['catch', 'uncaught', 'workflow']) {
      const run = await start({ workflowId }, [scenario]);
      ids[scenario] = run.runId;
      await verifyFailure(run.runId, scenario);
    }
    writeFileSync(manifest, JSON.stringify(ids));
  } else {
    // Start the shipping queue without a recovery scan. Its only live
    // message is the Rust continuation following a committed rejection.
    await world.queue(`__wkf_workflow_${workflowId}`, {
      runId: ids.python,
      runSpecVersion: Number(process.env.WORKFLOW_SPEC_VERSION),
    });
    await verifyFailure(ids.resume, 'catch');
    await verifyFailure(ids.python, 'uncaught');
    await verifyFailure(ids.direct, 'workflow');
    await verifyFailure(ids.recovered, 'uncaught');
  }
}

async function park(POST, workflowId) {
  const mixed = mode === 'park-mixed';
  const delivered = Promise.withResolvers();
  world.registerHandler('__wkf_workflow_', async (req) => {
    const response = await POST(req);
    delivered.resolve(response.status);
    return response;
  });
  const run = await start({ workflowId }, mixed ? [2200, 1100] : [1, true]);
  assert.equal(await delivered.promise, 200);
  assert.equal(await run.status, 'running');
  ids[mixed ? 'tsMixed' : 'tsTimer'] = run.runId;
  writeFileSync(manifest, JSON.stringify(ids));
}

async function retryCases(POST, workflowId) {
  const delivered = Promise.withResolvers();
  const messages = new Set();
  world.registerHandler('__wkf_workflow_', async (request) => {
    messages.add(request.headers.get('x-vqs-message-id'));
    const response = await POST(request);
    delivered.resolve(response.status);
    return response;
  });
  if (mode === 'start') {
    await world.start();
    const run = await start({ workflowId }, ['typescript']);
    assert.equal(await delivered.promise, 200);
    assert.equal(await run.status, 'running');
    ids.fromTs = run.runId;
    writeFileSync(manifest, JSON.stringify(ids));
    return;
  }
  await world.queue(`__wkf_workflow_${workflowId}`, {
    runId: ids.fromTs,
    runSpecVersion: Number(process.env.WORKFLOW_SPEC_VERSION),
  });
  for (const [runId, label] of [
    [ids.fromTs, 'typescript'],
    [ids.fromPython, 'python'],
  ]) {
    assert.equal(await getRun(runId).returnValue, `${label}:ok-on-attempt-3`);
    const events = (
      await world.events.list({
        runId,
        resolveData: 'all',
        pagination: { sortOrder: 'asc' },
      })
    ).data;
    assert.deepEqual(
      events.map((e) => e.eventType),
      [
        'run_created',
        'run_started',
        'step_started',
        'step_retrying',
        'step_started',
        'step_retrying',
        'step_started',
        'step_completed',
        'run_completed',
      ]
    );
    const steps = events.slice(2, -1);
    assert.equal(new Set(steps.map((e) => e.correlationId)).size, 1);
    assert.match(steps[1].eventData.creatorMessageId, /^msg_/);
    assert.equal(steps[3].eventData.creatorMessageId, undefined);
    const key = encrypted ? await importKey(keyForRun(runId)) : undefined;
    for (const index of [1, 3]) {
      const data = steps[index].eventData;
      assert.equal(data.attempt, (index + 1) / 2);
      assert.equal(steps[index + 1].eventData.attempt, data.attempt + 1);
      assert.ok(steps[index + 1].createdAt >= data.retryAfter);
      const error = await hydrateStepError(data.error, runId, key);
      assert.ok(RetryableError.is(error));
      assert.equal(error.message, `${label} failed on attempt ${data.attempt}`);
      assert.equal(error.retryAfter.getTime(), data.retryAfter.getTime());
    }
  }
  assert.ok(messages.has(ids.messageId), 'missing Rust retry message');
  await assert.rejects(getRun(ids.exhausted).returnValue, (error) => {
    assert.ok(WorkflowRunFailedError.is(error) && FatalError.is(error.cause));
    assert.ok(RetryableError.is(error.cause.cause));
    assert.equal(error.cause.cause.message, 'exhausted failed on attempt 3');
    return true;
  });
}

async function dispatchSteps(POST, workflowId) {
  process.env.WORKFLOW_MAX_INLINE_STEPS = '0';
  await world.start();
  const run = await start({ workflowId }, [3]);
  // Drive one ordinary wake through the shipping handler while Graphile
  // is paused. Leave the original start and each keyed job for Python.
  const response = await POST(
    new Request('http://localhost/.well-known/workflow/v1/flow', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vqs-queue-name': `__wkf_workflow_${workflowId}`,
        'x-vqs-message-id': `msg_${randomUUID()}`,
        'x-vqs-message-attempt': '1',
        'x-vqs-message-delivery-count': '1',
      },
      body: JSON.stringify({
        runId: run.runId,
        runSpecVersion: Number(process.env.WORKFLOW_SPEC_VERSION),
      }),
    })
  );
  assert.equal(response.status, 200);
  const { data } = await world.events.list({
    runId: run.runId,
    pagination: { sortOrder: 'asc' },
  });
  assert.deepEqual(
    data.map((e) => e.eventType),
    ['run_created', 'run_started', ...Array(3).fill('step_created')]
  );
  ids.background = run.runId;
  writeFileSync(manifest, JSON.stringify(ids));
}

function verifyCompletions(name, expected, events) {
  if (name === 'sent') {
    const receipts = events.filter((e) => e.eventType === 'hook_received');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].correlationId, events[2].correlationId);
    assert.equal(
      Buffer.from(receipts[0].eventData.payload).toString('ascii', 0, 4),
      encrypted ? 'encp' : 'devl'
    );
    return;
  }
  if (name === 'tsTimer' || name === 'pythonTimer') {
    verifyTimer(events);
    return;
  }
  const completed = events.filter((e) => e.eventType === 'step_completed');
  if (name === 'tsMixed' || name === 'pythonMixed') {
    assert.equal(completed.length, 2);
    const opened = events.filter((e) => e.eventType === 'wait_created');
    const closed = events.filter((e) => e.eventType === 'wait_completed');
    assert.equal(opened.length, 2);
    assert.equal(closed.length, 2);
    for (const wait of opened) {
      const result = closed.find(
        (event) => event.correlationId === wait.correlationId
      );
      assert.ok(
        result &&
          result.createdAt.getTime() >= wait.eventData.resumeAt.getTime()
      );
    }
    return;
  }
  const count = parallel
    ? expected.length
    : ({ hook: 0, crash: 1, stolen: 1, joined: 1, overlap: 2 }[name] ?? 3);
  assert.equal(completed.length, count);
  assert.equal(new Set(completed.map((e) => e.correlationId)).size, count);
}

function verifyTimer(events) {
  assert.deepEqual(
    events.map((e) => e.eventType),
    [
      'run_created',
      'run_started',
      'step_started',
      'step_completed',
      'wait_created',
      'wait_completed',
      'step_started',
      'step_completed',
      'run_completed',
    ]
  );
  const [, , , , created, completed] = events;
  assert.equal(created.correlationId, completed.correlationId);
  const due = created.eventData.resumeAt.getTime();
  assert.equal(completed.eventData.resumeAt.getTime(), due);
  assert.ok(completed.createdAt.getTime() >= due);
}

try {
  if (mode === 'cancel') {
    await world.start();
    await getRun(parallel || retries ? ids.cancelled : ids.longTimer).cancel();
  } else if (mode.startsWith('join-')) {
    await world.start();
    // Deliver in reverse registration order, through the shipping hook
    // sender, including sealed cross-run receipts in encrypted profiles.
    if (mode !== 'join-left') await resumeHook(`right:${ids.jobPrefix}`, 2);
    if (mode !== 'join-right') await resumeHook(`left:${ids.jobPrefix}`, 1);
  } else if (mode === 'resume') {
    await world.start();
    await resumeHook(`approval:${ids.jobPrefix}`, { approved: true });
    const events = (
      await world.events.list({ runId: ids.hook, resolveData: 'all' })
    ).data;
    const payload = events.find((e) => e.eventType === 'hook_received')
      .eventData.payload;
    assert.equal(
      Buffer.from(payload).toString('ascii', 0, 4),
      encrypted ? 'encp' : 'devl'
    );
  } else {
    await withBundle(
      new URL(
        failures ? './failure-workflows.ts' : './end-to-end-workflows.ts',
        import.meta.url
      ),
      async ({ workflowIds, flowBundlePath }) => {
        if (retries) {
          const { POST } = await import(pathToFileURL(flowBundlePath).href);
          return retryCases(POST, workflowIds.retryingWorkflow);
        }
        if (failures) {
          const { POST } = await import(pathToFileURL(flowBundlePath).href);
          return failureCases(POST, workflowIds.payment);
        }
        if (mode === 'start') {
          await world.start();
          const run = parallel
            ? await start({ workflowId: workflowIds.orderedParallel }, [5])
            : await start({ workflowId: workflowIds.sequence }, [3, false]);
          assert.equal(await run.status, 'pending');
          ids.fromTs = run.runId;
          writeFileSync(manifest, JSON.stringify(ids));
          return;
        }
        const { POST } = await import(pathToFileURL(flowBundlePath).href);
        if (mode === 'dispatch')
          return dispatchSteps(POST, workflowIds.orderedParallel);
        if (mode === 'park') return park(POST, workflowIds.sequence);
        if (mode === 'park-mixed') return park(POST, workflowIds.mixedJoin);
        const deliveries = new Set();
        world.registerHandler('__wkf_workflow_', (request) => {
          deliveries.add(request.headers.get('x-vqs-message-id'));
          return POST(request);
        });
        // Start Graphile without boot-time scanning of unfinished runs.
        const workflowId = parallel
          ? workflowIds.orderedParallel
          : workflowIds.sequence;
        await world.queue(`__wkf_workflow_${workflowId}`, {
          runId: ids.fromTs,
          runSpecVersion: Number(process.env.WORKFLOW_SPEC_VERSION),
        });
        const expectations = parallel
          ? {
              fromTs: [10, 11, 12, 13, 14],
              crash: [10, 11, 12, 13],
              partial: [10, 11, 12],
              yielded: [10, 11, 3],
              background: [10, 11, 12],
            }
          : {
              fromTs: 30,
              fromPython: 3,
              yielded: 12,
              hook: true,
              sent: true,
              joined: [1, 11, 2],
              overlap: [1, 11, 2, 12],
              crash: 10,
              stolen: 10,
              tsTimer: 11,
              pythonTimer: 11,
              tsMixed: [2, 3],
              pythonMixed: [11, 12],
            };
        for (const [name, expected] of Object.entries(expectations)) {
          const run = getRun(ids[name]);
          assert.deepEqual(await run.returnValue, expected, name);
          const events = (
            await world.events.list({
              runId: ids[name],
              resolveData: 'all',
              pagination: { sortOrder: 'asc' },
            })
          ).data;
          assert.deepEqual(
            events.slice(0, 2).map((e) => e.eventType),
            ['run_created', 'run_started']
          );
          assert.equal(events.at(-1).eventType, 'run_completed');
          assert.equal(
            events[0].eventData.executionContext.workflowVm,
            process.env.WORKFLOW_VM
          );
          assert.equal(
            events[0].specVersion,
            Number(process.env.WORKFLOW_SPEC_VERSION)
          );
          verifyCompletions(name, expected, events);
        }
        if (!parallel) {
          assert.ok(
            deliveries.has(ids.pythonTimerMessage),
            'missing Rust timer delivery'
          );
        }
      }
    );
  }
} finally {
  clearTimeout(timeout);
  await world.close();
  ready.close();
}
