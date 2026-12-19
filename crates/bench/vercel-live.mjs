// Opt-in preview test: the shipping SDK admits the run and reads the
// result. Only the installed Python wheel polls this random namespace.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  getRun,
  resumeHook,
  setWorld,
  start,
} from '../../packages/core/dist/runtime.js';
import { createWorld } from '../../packages/world-vercel/dist/index.js';

const args = process.argv.slice(2);
const background = args.includes('--background');
const mixed = args.includes('--mixed');
const hooks = args.includes('--hooks');
assert.ok(
  [mixed, background, hooks].filter(Boolean).length <= 1,
  'Choose one join scenario'
);
const [wheel, region = 'iad1'] = args.filter((arg) => !arg.startsWith('--'));
assert.ok(
  wheel?.endsWith('.whl') && existsSync(wheel),
  'Expected a path to one Python wheel'
);
const {
  WORKFLOW_VERCEL_ENV: environment,
  WORKFLOW_VERCEL_PROJECT: projectId,
  WORKFLOW_VERCEL_TEAM: teamId,
  WORKFLOW_VERCEL_AUTH_TOKEN: token,
  VERCEL_DEPLOYMENT_ID: deploymentId,
} = process.env;
assert.equal(environment, 'preview');
assert.ok(
  projectId && teamId && token && deploymentId,
  'Missing Vercel preview configuration'
);
const world = createWorld({
  token,
  projectConfig: { projectId, teamId, environment },
});
setWorld(world);
const namespace = `rust${randomBytes(8).toString('hex')}`;
const options = {
  deploymentId,
  namespace,
  region,
  runtime: 'quickjs',
  specVersion: 11,
};

// Run just the first orchestrator in this process. The hosted World
// stores all events and sends the step messages to the preview queue.
async function dispatchSteps() {
  const { createWorld: createLocal } = await import(
    '../../packages/world-local/dist/index.js'
  );
  const { withBundle } = await import('./scenario-book.mjs');
  const dataDir = mkdtempSync(join(tmpdir(), 'workflow-dispatch-'));
  process.env.WORKFLOW_LOCAL_DATA_DIR = dataDir;
  process.env.WORKFLOW_QUEUE_NAMESPACE = namespace;
  process.env.WORKFLOW_MAX_INLINE_STEPS = '0';
  process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
  process.env.PORT ??= '3000';
  const local = createLocal({ dataDir, recoverActiveRuns: false });
  const prefix = `__${namespace}_wkf_workflow_`;
  setWorld({
    ...world,
    createQueueHandler: local.createQueueHandler,
    queueAuthMode: local.queueAuthMode,
    // A deployed handler can resolve a run ID locally. This external
    // handler needs the preview deployment ID for the same API lookup.
    getEncryptionKeyForRun: (run, context) =>
      world.getEncryptionKeyForRun(run, { deploymentId, ...context }),
    queue: (name, payload, opts) =>
      payload.runInput
        ? local.queue(name, payload, opts)
        : world.queue(name, payload, opts),
  });
  try {
    return await withBundle(
      new URL('./end-to-end-workflows.ts', import.meta.url),
      async ({ workflowIds, flowBundlePath }) => {
        const { POST } = await import(pathToFileURL(flowBundlePath).href);
        const ready = Promise.withResolvers();
        local.registerHandler(prefix, async (req) => {
          try {
            const response = await POST(req);
            ready.resolve(response.status);
            return response;
          } catch (error) {
            ready.reject(error);
            throw error;
          }
        });
        await local.start();
        const run = await start(
          { workflowId: workflowIds.orderedParallel },
          [2],
          options
        );
        console.log(`Dispatched ${run.runId} on ${namespace}`);
        assert.equal(await ready.promise, 200);
        assert.equal(await run.status, 'running');
        return run;
      }
    );
  } finally {
    setWorld(world);
    await local.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function admit() {
  if (background) return dispatchSteps();
  if (hooks)
    return start(
      { workflowId: 'workflow//./workflows/rust//hookJoin' },
      [namespace],
      options
    );
  if (mixed)
    return start(
      { workflowId: 'workflow//./workflows/queue//mixedJoin' },
      [6000, 2500],
      options
    );
  return start(
    { workflowId: 'workflow//./workflows/rust//previewSmoke' },
    [],
    options
  );
}
const { runId } = await admit();
console.log(`namespace=${namespace} region=${region} run_id=${runId}`);
const workerArgs = [
  'run',
  '--no-project',
  '--isolated',
  '--python',
  '3.14',
  '--with',
  wheel,
  'python',
  '-I',
  'crates/python/check_vercel_live.py',
  '--region',
  region,
  '--resume',
  namespace,
  runId,
];
if (hooks) {
  process.env.WORKFLOW_QUEUE_NAMESPACE = namespace;
  const child = spawn('uv', [...workerArgs, '--hooks'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 150000,
  });
  const stopped = once(child, 'close');
  let sent = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line !== 'step-ready') continue;
      assert.ok(!sent, 'repeated step body');
      sent = true;
      // Register both before entering the body, then resolve in the
      // opposite order while the result is still outstanding.
      const resumed = await resumeHook(`${namespace}:right`, 2);
      assert.equal(resumed.runId, runId);
      execFileSync('uv', [...workerArgs, '--send-hook'], {
        stdio: 'inherit',
        timeout: 60000,
      });
      child.stdin.end('resumed\n');
    }
    assert.equal((await stopped)[0], 0);
    assert.ok(sent);
  } finally {
    child.stdin.end();
  }
} else {
  execFileSync(
    'uv',
    [
      ...workerArgs,
      background ? '--background' : mixed ? '--mixed' : '--renew',
    ],
    { stdio: 'inherit', timeout: 150000 }
  );
}

const run = getRun(runId);
assert.equal(await run.status, 'completed');
const expected = hooks
  ? { output: [1, 21, 2], seq: 9, inBand: 7 }
  : mixed
    ? { output: [2, 3], seq: 11, inBand: 11 }
    : background
      ? { output: [1, 2], seq: 9, inBand: 5 }
      : { output: 42, seq: 13, inBand: 11 };
assert.deepEqual(await run.returnValue, expected.output);
const { data, snapshot } = await world.events.list({
  runId,
  specVersion: 11,
  resolveData: 'all',
  pagination: { sortOrder: 'asc' },
});
assert.equal(snapshot.seq, expected.seq);
assert.equal(snapshot.seqInBand, expected.inBand);
const context = data[0].eventData.executionContext;
assert.equal(context.queueNamespace, namespace);
assert.equal(context.workflowVm, 'quickjs');
assert.equal(context.features.encryption, true);
const starts = data.filter((e) => e.eventType === 'step_started');
if (hooks) {
  assert.deepEqual(
    data.map((e) => e.eventType),
    [
      'run_created',
      'run_started',
      'hook_created',
      'hook_created',
      'step_started',
      'hook_received',
      'hook_received',
      'step_completed',
      'run_completed',
    ]
  );
  assert.equal(data[5].correlationId, data[3].correlationId);
  assert.equal(data[6].correlationId, data[2].correlationId);
  for (const receipt of data.slice(5, 7)) {
    assert.equal(
      Buffer.from(receipt.eventData.payload).toString('ascii', 0, 4),
      'encp'
    );
  }
  console.log(
    'TypeScript verified both encrypted hook receipts before the single step result.'
  );
} else if (mixed) {
  const waits = data.filter((e) => e.eventType === 'wait_created');
  assert.equal(waits.length, 2);
  assert.equal(waits[0].eventData.resumeAt - waits[1].eventData.resumeAt, 3500);
  assert.equal(starts.length, 2);
  assert.ok(starts.every((e) => e.eventData.attempt === 1));
  for (const wait of waits) {
    const end = data.find(
      (e) =>
        e.eventType === 'wait_completed' &&
        e.correlationId === wait.correlationId
    );
    assert.ok(end && end.createdAt >= wait.eventData.resumeAt);
  }
  console.log(
    'TypeScript verified the encrypted mixed join and both recorded deadlines.'
  );
} else if (background) {
  const created = data.filter((e) => e.eventType === 'step_created');
  assert.equal(created.length, 2);
  assert.equal(starts.length, 2);
  assert.deepEqual(
    starts.map((e) => e.correlationId).sort(),
    created.map((e) => e.correlationId).sort()
  );
  assert.ok(
    starts.every(
      (e) => e.eventData.attempt === 1 && !e.eventData.ownerMessageId
    )
  );
  console.log(
    'TypeScript verified the encrypted join and two first-attempt background deliveries.'
  );
} else {
  assert.deepEqual(
    starts.map((e) => e.eventData.attempt),
    [1, 1, 1, 2]
  );
  const owner = starts[0].eventData.ownerMessageId;
  assert.ok(owner);
  // The third inline claim follows a handoff and still has the first
  // message ID. Only the retry attempt belongs to a background message.
  assert.deepEqual(
    starts.map((e) => e.eventData.ownerMessageId),
    [owner, owner, owner, undefined]
  );
  assert.equal(starts[2].correlationId, starts[3].correlationId);
  console.log(
    'TypeScript verified the encrypted result, retry, handoff and both counters.'
  );
}
