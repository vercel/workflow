// A loopback Vercel API backed by the shipping SQLite World. For each
// accepted mutation, make the TypeScript Vercel client encode the same
// request and validate the same materialized response independently.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { decode, encode } from 'cbor-x';
import { getRun, setWorld, start } from '../../packages/core/dist/runtime.js';
import {
  FatalError,
  WorkflowRunFailedError,
} from '../../packages/errors/dist/index.js';
import { getEventDataPayloadField } from '../../packages/world/dist/index.js';
import { createWorld as createLocal } from '../../packages/world-local/dist/index.js';
import {
  decodeFrame,
  encodeFrame,
  V4_FRAME_CONTENT_TYPE,
} from '../../packages/world-vercel/dist/frames.js';
import { createWorld } from '../../packages/world-vercel/dist/index.js';
import { decode as decodeId } from '../../packages/world-vercel/dist/run-id/index.js';
import { withBundle } from './scenario-book.mjs';
import { queueFixture } from './vercel-queue.mjs';

const [directory, ...argv] = process.argv.slice(2);
const worker = argv[0] === '--worker';
const [command, ...args] = worker ? argv.slice(1) : argv;
const dataDir = resolve(directory);
mkdirSync(dataDir);
assert.ok(!process.env.WORKFLOW_EXPERIMENTAL_CORE);
process.env.WORKFLOW_TARGET_WORLD = 'local';
process.env.WORKFLOW_LOCAL_DATA_DIR = dataDir;
process.env.WORKFLOW_ORCHESTRATOR_LINGER_MS = '0';
process.env.WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS = '0';
process.env.WORKFLOW_MAX_INLINE_STEPS = '2';
process.env.WORKFLOW_QUICKJS_PARKED_CACHE_MAX_BYTES = '0';
process.env.PORT ??= '3000';
const spec = Number(process.env.WORKFLOW_SPEC_VERSION);
const encrypted = spec === 10;
const deploymentId = 'dpl_fixture';
const projectConfig = {
  projectId: 'prj_fixture',
  teamId: 'team_fixture',
  environment: 'preview',
};
const keyForRun = (id) => createHash('sha256').update(`fixture:${id}`).digest();
const local = createLocal({ dataDir, recoverActiveRuns: false });
local.getDeploymentId = async () => deploymentId;
if (encrypted)
  local.getEncryptionKeyForRun = async (id) =>
    keyForRun(typeof id === 'string' ? id : id.runId);
// SQLite validates ordinary ULID timestamps. Only its storage key loses
// the Vercel tag bit. The API, guest seed, transport and KDF all see the
// original tagged ID, as they would when deployed.
function storageId(id) {
  return `wrun_${decodeId(id.slice(5)).ulid}`;
}
function restore(result, runId) {
  for (const record of [
    result.run,
    result.event,
    result.step,
    ...(result.events ?? []),
  ]) {
    if (record) record.runId = runId;
  }
  return result;
}
const backend = {
  ...local,
  runs: {
    ...local.runs,
    async get(id, options) {
      return { ...(await local.runs.get(storageId(id), options)), runId: id };
    },
    async waitForTerminalStatus(id, options) {
      return {
        ...(await local.runs.waitForTerminalStatus(storageId(id), options)),
        runId: id,
      };
    },
  },
  events: {
    async create(id, event, params) {
      return restore(
        await local.events.create(storageId(id), event, params),
        id
      );
    },
    async list({ runId, ...params }) {
      const page = await local.events.list({
        ...params,
        runId: storageId(runId),
      });
      for (const event of page.data) event.runId = runId;
      return page;
    },
    async get(id, eventId, params) {
      return {
        ...(await local.events.get(storageId(id), eventId, params)),
        runId: id,
      };
    },
  },
};
setWorld(backend);
const broker = queueFixture({
  deploymentId,
  backend,
  encrypted,
  keyForRun,
  spec,
});
const creations = new Map();
const echoes = new Map();
const deliveries = new Map();
const writes = new Map();
const recoveredRanges = new Set();
const hookFrames = new Map();
const tokenOwners = new Map();
let peer;
let failure;

function cbor(res, value) {
  res.setHeader('content-type', 'application/cbor');
  res.end(encode(value));
}

function eventFrame(event) {
  const field = getEventDataPayloadField(event.eventType);
  const meta = { ...event };
  const bytes = event.eventData?.[field];
  if (bytes instanceof Uint8Array) {
    meta.eventData = { ...event.eventData };
    delete meta.eventData[field];
  }
  return encodeFrame(meta, bytes ?? new Uint8Array());
}

function outcomeRange(page, mode, runId, cursor, limit) {
  assert.ok(mode.startsWith('hook-join-'));
  assert.match(cursor, /^eid:evnt_\d{26}$/);
  const after = Number(cursor.slice(9));
  const data = page.data.slice(after, after + limit);
  assert.equal(limit, 3);
  assert.deepEqual(
    data.slice(0, 2).map((e) => e.eventType),
    ['hook_received', 'hook_received']
  );
  assert.ok(
    ['step_completed', 'step_failed', 'step_retrying'].includes(
      data[2].eventType
    )
  );
  if (mode === 'hook-join-bad') data[0].eventData.token = 'unrelated';
  if (mode === 'hook-join-corrupt') data[2].eventData.stepName = 'changed';
  if (mode === 'hook-join-position') page.snapshot.seqInBand++;
  assert.ok(!recoveredRanges.has(runId));
  recoveredRanges.add(runId);
  return data;
}

async function lookupHook(res, url, mode) {
  const token = url.searchParams.get('token');
  const hook = await local.hooks.getByToken(token);
  const runId = tokenOwners.get(token);
  assert.equal(hook.runId, storageId(runId));
  const run = await backend.runs.get(runId, { resolveData: 'none' });
  const record = {
    ...hook,
    runId,
    projectId: projectConfig.projectId,
    environment: projectConfig.environment,
    resumeContext: {
      workflowName: run.workflowName,
      deploymentId,
      runSpecVersion: spec,
      encryptionPublicKey: run.encryptionPublicKey,
    },
    resumeCapabilities: { hookResumeDedupVersion: 1 },
  };
  if (mode === 'send-no-dedup') delete record.resumeCapabilities;
  if (mode === 'send-other') record.projectId = 'prj_other';
  if (mode === 'send-webhook') record.isWebhook = true;
  if (mode === 'send-changed') record.resumeContext.workflowName = 'other';
  if (mode === 'send-wrong-token') record.token += 'other';
  if (mode === 'send-no-key') delete record.resumeContext.encryptionPublicKey;
  if (mode === 'send-lost') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(record));
  }
  return cbor(res, record);
}

async function get(res, path, url, mode) {
  if (path.join('/') === 'v2/hooks/by-token') return lookupHook(res, url, mode);
  if (path[0] === 'run-key') {
    assert.ok(!mode.startsWith('send-'), 'sender fetched private run key');
    assert.equal(path[1], deploymentId);
    assert.equal(url.searchParams.get('teamId'), projectConfig.teamId);
    assert.equal(url.searchParams.get('projectId'), projectConfig.projectId);
    const id = url.searchParams.get('runId');
    res.setHeader('content-type', 'application/json');
    if (mode === 'bad-key') return res.end('{"key":"bad","key":null}');
    if (mode === 'missing-key') return res.end('{}');
    res.end(
      JSON.stringify({
        key: encrypted ? keyForRun(id).toString('base64') : null,
      })
    );
    return;
  }
  const [version, runs, runId] = path;
  assert.equal(runs, 'runs');
  if (version === 'v2') {
    const run = await backend.runs.get(runId, { resolveData: 'none' });
    if (mode === 'send-no-key') {
      delete run.encryptionPublicKey;
      run.executionContext.features.encryption = true;
    }
    if (run.status === 'completed')
      run.expiredAt = new Date(Date.now() + 86400000);
    return cbor(res, run);
  }
  assert.equal(version, 'v5');
  const page = await backend.events.list({
    runId,
    resolveData: 'all',
    specVersion: spec,
    pagination: { sortOrder: 'asc' },
  });
  assert.ok(page.snapshot);
  const cursor = url.searchParams.get('cursor');
  const data = cursor
    ? outcomeRange(
        page,
        mode,
        runId,
        cursor,
        Number(url.searchParams.get('limit'))
      )
    : page.data;
  const frames = data.map(eventFrame);
  frames.push(
    encodeFrame(
      { _end: 1, hasMore: false, snapshot: page.snapshot },
      new Uint8Array()
    )
  );
  res.setHeader('content-type', V4_FRAME_CONTENT_TYPE);
  res.setHeader('x-wf-max-events', mode === 'limit' ? '4' : '25000');
  res.end(Buffer.concat(frames));
}

function checkHookFrame(id, frame, resolved, raw) {
  const { eventType, hookToken, correlationId, resumeId } = frame.meta;
  assert.equal(resolved, worker && eventType === 'hook_received');
  if (eventType === 'hook_created') tokenOwners.set(hookToken, id);
  if (!resolved) return;
  assert.equal(`hook_${resumeId}`, correlationId);
  if (hookFrames.has(id)) assert.deepEqual(raw, hookFrames.get(id));
  else hookFrames.set(id, raw);
}

function requestFor({ meta, body }, resolved) {
  const {
    eventType,
    specVersion,
    correlationId,
    occurredAt,
    inBand,
    expectedSeqInBand,
    maxSlot,
    remoteRefBehavior,
    skipPreload,
    executorSpecVersion,
    resumeId,
    resumePayloadDigest,
    ...eventData
  } = meta;
  assert.ok(occurredAt instanceof Date);
  if (!worker || !eventType.startsWith('step_')) {
    assert.equal(inBand, !['run_created', 'hook_received'].includes(eventType));
  }
  assert.equal(typeof expectedSeqInBand, inBand ? 'number' : 'undefined');
  assert.equal(typeof maxSlot, inBand ? 'number' : 'undefined');
  assert.equal(skipPreload, eventType === 'run_started' ? true : undefined);
  assert.equal(
    executorSpecVersion,
    eventType === 'run_started' ? spec : undefined
  );
  assert.equal(
    remoteRefBehavior,
    ['run_created', 'run_started'].includes(eventType) ? 'resolve' : 'lazy'
  );
  if (eventType === 'hook_created') {
    eventData.token = eventData.hookToken;
    eventData.isWebhook = eventData.hookIsWebhook;
    delete eventData.hookToken;
    delete eventData.hookIsWebhook;
  }
  if (eventType === 'hook_received') {
    eventData.token = eventData.hookToken;
    delete eventData.hookToken;
    assert.equal(
      resumePayloadDigest,
      createHash('sha256').update(body).digest('hex')
    );
  }
  const field = getEventDataPayloadField(eventType);
  if (body.length) {
    const marker = resolved ? 'encp' : 'encr';
    assert.equal(
      Buffer.from(body).toString('ascii', 0, 4),
      encrypted ? marker : 'devl'
    );
    eventData[field] = new Uint8Array(body);
  }
  return [
    { eventType, specVersion, correlationId, eventData },
    {
      occurredAt,
      inBand,
      expectedSeqInBand,
      eventCount: maxSlot,
      resumeId,
      resumePayloadDigest,
      requireHookResumeDedup: resolved,
    },
  ];
}

function refuse(mode, res) {
  if (mode === 'throttled') {
    res.writeHead(429, { 'retry-after': '120.1' });
    res.end();
    return true;
  }
  if (!['superseded', 'precondition', 'superseded-json'].includes(mode))
    return false;
  res.statusCode = 412;
  const data = {
    error:
      mode === 'precondition' ? 'precondition-failed' : 'in-band-superseded',
    seq: 4,
    seqInBand: 3,
    message: 'private response',
  };
  if (mode === 'superseded-json') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(data));
  } else cbor(res, data);
  return true;
}

function perturbClaim(mode, answer) {
  if (mode === 'incomplete') answer.reportIncomplete = true;
  if (mode === 'duplicate') answer.allocated = 0;
  if (mode === 'displaced')
    answer.event.eventId = 'evnt_00000000000000000000000004';
  if (mode === 'wrong-id') answer.event.runId = 'wrun_other';
  if (mode === 'wrong-attempt') answer.event.eventData.attempt = 2;
  if (mode === 'wrong-owner')
    answer.event.eventData.ownerMessageId = 'msg_other';
}

function checkCreation(id, mode, event) {
  const tag = decodeId(id.slice(5));
  assert.ok(tag.tagged && tag.version === 1);
  assert.equal(tag.region, mode === 'execute' ? 'sfo1' : 'fra1');
  assert.equal(event.eventData.deploymentId, deploymentId);
  assert.equal(event.eventData.executionContext.features.encryption, encrypted);
  assert.equal(Boolean(event.eventData.encryptionPublicKey), encrypted);
  assert.equal(
    event.eventData.executionContext.workflowVm,
    process.env.WORKFLOW_VM
  );
  assert.equal(
    event.eventData.executionContext.queueNamespace,
    mode === 'deferred' || mode === 'namespaced' ? 'billing' : undefined
  );
  creations.set(id, event.eventData);
}

async function create(res, path, mode, raw) {
  const [version, runs, id, events, type] = path;
  assert.equal(`${version}/${runs}/${events}`, 'v5/runs/events');
  const frame = decodeFrame(new Uint8Array(raw));
  assert.equal(type, frame.meta.eventType);
  const slot = `${id}:${type}`;
  const resolved = path[5] === 'resolved';
  if (mode === 'peer') {
    const { expected, answer } = echoes.get(slot);
    assert.deepEqual(frame, expected);
    assert.equal(resolved, worker && type === 'hook_received');
    echoes.delete(slot);
    return cbor(res, answer);
  }
  checkHookFrame(id, frame, resolved, raw);
  const [event, params] = requestFor(frame, resolved);
  writes.set(slot, (writes.get(slot) ?? 0) + 1);
  await broker.beforeOutcome(mode, id, type, writes.get(slot));
  if (type === 'run_created') {
    assert.equal(writes.get(slot), 1);
    checkCreation(id, mode, event);
  }
  if (
    type === 'step_started' &&
    (!worker || writes.get(slot) === 1) &&
    refuse(mode, res)
  )
    return;
  let answer;
  try {
    const stored =
      mode === 'clock'
        ? { ...params, occurredAt: new Date(params.occurredAt.getTime() + 200) }
        : params;
    answer = await backend.events.create(id, event, stored);
    // The hosted API materializes the implicit run correlation. Keep
    // the manual path on the SQLite form to exercise both wire shapes.
    if (worker && type.startsWith('run_')) answer.event.correlationId = id;
  } catch (error) {
    if (error.name !== 'InBandSupersededError') throw error;
    refuse('superseded', res);
    return;
  }
  echoes.set(slot, { expected: frame, answer });
  await peer.events.create(id, event, params);
  assert.ok(!echoes.has(slot));
  return replyToWrite(res, mode, type, answer, writes.get(slot));
}

function replyToWrite(res, mode, type, answer, count) {
  if (mode === 'send-lost' && type === 'hook_received') {
    if (count === 1) return res.destroy();
    answer.allocated = 0;
  }
  if (type === 'run_created' && mode === 'lost-create') return res.destroy();
  if (type === 'step_started') perturbClaim(mode, answer);
  if (type === 'step_completed' && mode === 'lost-result') return res.destroy();
  if (mode === 'lost-arm' && type === 'wait_created' && count === 1)
    return res.destroy();
  cbor(res, answer);
}

function checkQueueRoute(req, path, mode, wrapped) {
  const { queueName, payload } = wrapped;
  const id = payload.runId;
  if (payload.wakeEventId) {
    assert.equal(payload.wakeEventId, 'evnt_00000000000000000000000004');
    assert.ok(!payload.hookInput && !payload.runInput);
    assert.ok(hookFrames.has(id));
  }
  if (mode === 'producer') {
    assert.ok(payload.runInput || payload.stepId);
    const stepMode = payload.stepAttempt > 1 ? 'ts-retry' : 'ts-background';
    broker.add(payload.stepId ? stepMode : mode, wrapped, req.headers);
  }
  if (mode === 'deferred')
    assert.ok(queueName.startsWith('__billing_wkf_workflow_'));
  assert.equal(wrapped.deploymentId, deploymentId);
  assert.equal(
    path.join('/'),
    `queues-proxy/api/v3/topic/${queueName.replace(/[^A-Za-z0-9_-]/g, '-')}`
  );
  assert.equal(req.headers['content-type'], 'application/cbor');
  assert.equal(req.headers['vqs-deployment-id'], deploymentId);
  const independent = payload.stepId || payload.waitContinuation?.resumeAtMs;
  assert.equal(
    req.headers['vqs-experimental-concurrency-key'],
    independent ? undefined : id
  );
  assert.equal(req.headers['x-vercel-workflow-run-id'], id);
  assert.equal(
    req.headers['x-vercel-queue-region'],
    decodeId(id.slice(5)).region
  );
}

function refuseSend(mode, payload, count) {
  if (mode === 'send-lost') return count === 1;
  if (mode === 'lost-queue') return Boolean(payload.runInput);
  if (mode === 'lost-timer')
    return Boolean(payload.waitContinuation) && count === 2;
  if (mode === 'lost-retry') return Boolean(payload.stepId) && count === 2;
  if (mode === 'lost-wake') return count === 3;
  if (mode === 'lost-successor')
    return Boolean(payload.waitContinuation) && count === 3;
  return false;
}

async function deliver(mode, wrapped, headers) {
  const { queueName, payload } = wrapped;
  if (
    ['execute', 'guide', 'lost-create', 'lost-queue', 'send-lost'].includes(
      mode
    )
  ) {
    await local.queue(queueName, payload, { deploymentId, specVersion: spec });
    assert.equal(
      await getRun(payload.runId).returnValue,
      mode === 'send-lost' ? true : 3
    );
  } else if (worker) broker.add(mode, wrapped, headers);
}

async function publish(req, res, path, mode, raw) {
  const wrapped = decode(raw);
  const { queueName, payload } = wrapped;
  const id = payload.runId;
  checkQueueRoute(req, path, mode, wrapped);
  if (mode === 'peer') {
    assert.deepEqual(wrapped, echoes.get(id));
    echoes.delete(id);
  } else if (mode !== 'producer') {
    deliveries.set(id, (deliveries.get(id) ?? 0) + 1);
    const input = creations.get(id);
    assert.ok(input || mode.startsWith('ts-') || mode === 'send-lost');
    if (payload.runInput) {
      assert.deepEqual(payload.runInput, {
        ...input,
        specVersion: spec,
        environment: 'preview',
      });
    } else assert.equal(payload.runSpecVersion, spec);
    echoes.set(id, wrapped);
    await peer.queue(queueName, payload, {
      deploymentId,
      specVersion: spec,
      idempotencyKey: req.headers['vqs-idempotency-key'],
      delaySeconds: Number(req.headers['vqs-delay-seconds']) || undefined,
      retentionSeconds:
        Number(req.headers['vqs-retention-seconds']) || undefined,
    });
    assert.ok(!echoes.has(id));
    if (refuseSend(mode, payload, deliveries.get(id))) {
      res.writeHead(503);
      res.end('private queue response');
      return;
    }
    await deliver(mode, wrapped, req.headers);
  }
  if (mode === 'deferred') {
    res.writeHead(202);
    res.end();
    return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ messageId: `msg_${id.slice(5)}` }));
}

async function serve(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const [, mode, v1, workflow, ...path] = url.pathname.split('/');
  if (worker && v1 === 'await-renewal') {
    broker.renewals.set(mode, res);
    return;
  }
  assert.equal(`${v1}/${workflow}`, 'v1/workflow');
  assert.equal(req.headers.authorization, 'Bearer fixture-token');
  if (
    mode !== 'peer' &&
    mode !== 'producer' &&
    !(mode === 'py-retry' && path[5] === 'consumer')
  ) {
    assert.equal(
      req.headers.traceparent,
      '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'
    );
    assert.match(req.headers['x-request-time'], /^\d+$/);
  }
  if (path[0] !== 'run-key') {
    assert.equal(req.headers['x-vercel-project-id'], projectConfig.projectId);
    assert.equal(req.headers['x-vercel-team-id'], projectConfig.teamId);
    assert.equal(req.headers['x-vercel-environment'], 'preview');
  }
  if (worker && path[0] === 'queues-proxy' && path[5] === 'consumer')
    return broker.consume(req, res, path, mode);
  if (req.method === 'GET') return get(res, path, url, mode);
  assert.equal(req.method, 'POST');
  const raw = await buffer(req);
  if (path[0] === 'queues-proxy') return publish(req, res, path, mode, raw);
  assert.equal(req.headers['content-type'], 'application/octet-stream');
  return create(res, path, mode, raw);
}

const server = createServer((req, res) => {
  serve(req, res).catch((e) => {
    failure ??= e;
    res.writeHead(400);
    res.end();
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
peer = createWorld({
  token: 'fixture-token',
  projectConfig,
  vercelApiUrl: `${origin}/peer`,
});
const timeout = setTimeout(() => {
  throw Error('Vercel write fixture timed out');
}, 90000);

async function checkWorker(workflowIds, nextDelivery) {
  const producer = createWorld({
    token: 'fixture-token',
    projectConfig,
    vercelApiUrl: `${origin}/producer`,
  });
  setWorld({
    ...backend,
    createRunId: producer.createRunId,
    queue: producer.queue,
    getEnvironment: () => projectConfig.environment,
  });
  const run = await start({ workflowId: workflowIds.sequence }, [2, false], {
    deploymentId,
    region: 'fra1',
  });
  const original = await broker.handoff(origin, run.runId);
  // Let the stock SDK commit the inline attempt and publish the retry
  // through its Vercel queue adapter, then switch hosts at the message.
  setWorld({
    ...backend,
    createRunId: producer.createRunId,
    getEnvironment: () => projectConfig.environment,
    queueBatch: undefined,
    queue: (name, payload, options) =>
      payload.stepId
        ? producer.queue(name, payload, { ...options, deploymentId })
        : local.queue(name, payload, options),
  });
  const promoted = nextDelivery();
  const retry = await start(
    { workflowId: workflowIds.retryingWorkflow },
    ['typescript'],
    { deploymentId, region: 'fra1' }
  );
  const delivered = await promoted;
  if (failure) throw failure;
  assert.equal(delivered, 200);
  assert.equal(await retry.status, 'running');
  const dispatched = nextDelivery();
  process.env.WORKFLOW_MAX_INLINE_STEPS = '0';
  const background = await start(
    { workflowId: workflowIds.orderedParallel },
    [2],
    { deploymentId, region: 'fra1' }
  );
  const dispatchStatus = await dispatched;
  process.env.WORKFLOW_MAX_INLINE_STEPS = '2';
  if (failure) throw failure;
  assert.equal(dispatchStatus, 200);
  assert.equal(broker.counts.background, 2);
  const parked = nextDelivery();
  const document = 'native + /?&=✓';
  const approval = await start(
    { workflowId: workflowIds.blockedOnHookWorkflow },
    [document],
    { deploymentId, region: 'fra1' }
  );
  assert.equal(await parked, 200);
  assert.equal(await approval.status, 'running');
  tokenOwners.set(`approval:${document}`, approval.runId);
  setWorld(backend);
  const child = spawn(
    command,
    [...args, origin, run.runId, retry.runId, background.runId, approval.runId],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  );
  const text = buffer(child.stdout);
  const [status] = await once(child, 'exit');
  if (failure) throw failure;
  assert.equal(status, 0);
  const report = JSON.parse((await text).toString());
  assert.equal(await approval.returnValue, true);
  assert.equal(writes.get(`${approval.runId}:hook_received`), 2);
  assert.equal(deliveries.get(approval.runId), 2);
  const approved = await backend.events.list({
    runId: approval.runId,
    specVersion: spec,
    resolveData: 'all',
  });
  assert.equal(
    approved.data.filter((e) => e.eventType === 'hook_received').length,
    1
  );
  assert.equal(approved.snapshot.seq, approved.snapshot.seqInBand + 1);
  const { data } = await backend.events.list({
    runId: run.runId,
    resolveData: 'all',
    specVersion: spec,
  });
  const starts = data.filter((e) => e.eventType === 'step_started');
  assert.deepEqual(
    starts.map((e) => e.eventData.ownerMessageId),
    [original, original]
  );
  assert.equal(await getRun(run.runId).returnValue, 20);
  assert.equal(await getRun(report.completed).returnValue, 30);
  assert.equal(await retry.returnValue, 'typescript:ok-on-attempt-3');
  assert.deepEqual(await background.returnValue, [10, 11]);
  assert.equal(broker.counts.repaired_steps, 1);
  const backgroundLog = await backend.events.list({
    runId: background.runId,
    specVersion: spec,
    resolveData: 'all',
  });
  assert.deepEqual(backgroundLog.snapshot, { seq: 9, seqInBand: 5 });
  await broker.finishRetry(origin, report.retry, local);
  assert.equal(
    await getRun(report.retry).returnValue,
    'python:ok-on-attempt-3'
  );
  for (const runId of [retry.runId, report.retry]) {
    const { data, snapshot } = await backend.events.list({
      runId,
      specVersion: spec,
      resolveData: 'all',
      pagination: { sortOrder: 'asc' },
    });
    assert.equal(snapshot.seqInBand, 5);
    assert.deepEqual(
      data
        .filter((e) => e.eventType === 'step_started')
        .map((e) => e.eventData.attempt),
      [1, 2, 3]
    );
    assert.equal(
      new Set(data.slice(2, -1).map((e) => e.correlationId)).size,
      1
    );
  }
  assert.equal(broker.counts.coalesced, 2);
  assert.equal(recoveredRanges.size, 8);
  assert.equal(echoes.size, 0);
  console.log(
    JSON.stringify({
      guest: process.env.WORKFLOW_VM,
      spec,
      encrypted,
      ...broker.counts,
      ...report.stats,
    })
  );
}
try {
  await withBundle(
    new URL('./end-to-end-workflows.ts', import.meta.url),
    async ({ workflowIds, flowBundlePath }) => {
      const { POST } = await import(pathToFileURL(flowBundlePath).href);
      let parked;
      const nextDelivery = () => {
        parked = Promise.withResolvers();
        return parked.promise;
      };
      local.registerHandler('__wkf_workflow_', async (req) => {
        const result = await POST(req);
        parked.resolve(result.status);
        return result;
      });
      await local.start();
      if (worker) return checkWorker(workflowIds, nextDelivery);
      const delivered = nextDelivery();
      const run = await start(
        { workflowId: workflowIds.approvalWorkflow },
        ['pause'],
        { deploymentId }
      );
      assert.equal(await delivered, 200);
      const child = spawn(command, [...args, origin, run.runId], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const text = buffer(child.stdout);
      const [status] = await once(child, 'exit');
      if (failure) throw failure;
      assert.equal(status, 0);
      const report = JSON.parse((await text).toString());
      assert.equal(await getRun(report.completed).returnValue, 30);
      assert.deepEqual(await run.returnValue, {
        status: 'settled:reserved:pause',
        reviewer: 'ada',
      });
      await assert.rejects(
        getRun(report.failed).returnValue,
        (error) =>
          WorkflowRunFailedError.is(error) && FatalError.is(error.cause)
      );
      assert.equal(deliveries.get(report.lostCreate), 1);
      assert.equal(deliveries.get(report.lostQueue), 2);
      assert.equal(writes.get(`${report.lostResult}:step_completed`), 1);
      assert.equal(echoes.size, 0);
      console.log(
        JSON.stringify({
          guest: process.env.WORKFLOW_VM,
          spec,
          encrypted,
          runs: creations.size + 1,
          events: [...writes.values()].reduce((a, b) => a + b, 0),
          refusals: report.refusals,
          recoveries: 3,
        })
      );
    }
  );
} finally {
  clearTimeout(timeout);
  await local.close();
  server.close();
}
