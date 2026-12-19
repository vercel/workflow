// Opt-in preview test: the shipping SDK admits the run and reads the
// result. Only the installed Python wheel polls this random namespace.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { getRun, setWorld, start } from '../../packages/core/dist/runtime.js';
import { createWorld } from '../../packages/world-vercel/dist/index.js';

const [wheel, region = 'iad1'] = process.argv.slice(2);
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
const workflowId = 'workflow//./workflows/rust//previewSmoke';
const { runId } = await start({ workflowId }, [], {
  deploymentId,
  namespace,
  region,
  runtime: 'quickjs',
  specVersion: 11,
});
console.log(`namespace=${namespace} region=${region} run_id=${runId}`);
execFileSync(
  'uv',
  [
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
    '--renew',
  ],
  { stdio: 'inherit', timeout: 150000 }
);

const run = getRun(runId);
assert.equal(await run.status, 'completed');
assert.equal(await run.returnValue, 42);
const { data, snapshot } = await world.events.list({
  runId,
  specVersion: 11,
  resolveData: 'all',
  pagination: { sortOrder: 'asc' },
});
assert.equal(snapshot.seq, 13);
assert.equal(snapshot.seqInBand, 11);
const context = data[0].eventData.executionContext;
assert.equal(context.queueNamespace, namespace);
assert.equal(context.workflowVm, 'quickjs');
assert.equal(context.features.encryption, true);
const starts = data.filter((e) => e.eventType === 'step_started');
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
